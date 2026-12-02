package com.ambitsyncmodern.garmin

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.PermissionAwareActivity
import com.facebook.react.modules.core.PermissionListener
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

/*
 * Garmin watch over Bluetooth LE: read the activity FIT files WITHOUT the USB cable.
 *
 * The transport and message formats follow what the Gadgetbridge project has worked out for
 * Garmin watches ("Multi-Link" GATT service + GFDI messages, COBS framing, CRC-16). That code is
 * AGPL v3: this file is a Kotlin re-implementation of the small part needed here (handshake,
 * file directory, file download), see README / NOTICE. It only READS from the watch: no file
 * is created, archived or deleted on it.
 *
 * Flow driven from JS (src/native/GarminBle.ts):
 *   scan()                    -> candidate watches (already paired phone <-> watch, or advertising)
 *   connect(address)          -> GATT, Multi-Link, GFDI handshake; resolves when the watch is ready
 *   listActivities()          -> [{ index, name, size, date }] newest first
 *   download(index, name)     -> path of the .fit copied into the app cache
 *   disconnect()
 *
 * Everything protocol-related runs on ONE handler thread, so no locking is needed.
 * NOT compiled or tested on a phone when this was written.
 */
class GarminBleModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName() = "GarminBle"

    companion object {
        private const val TAG = "GarminBle"
        private const val PERMISSION_REQUEST_CODE = 4251
        private const val BASE_UUID = "6A4E%04X-667B-11E3-949A-0800200C9A66"
        private const val CLIENT_ID = 2L
        private const val CONNECT_TIMEOUT_MS = 60_000L
        private const val BOND_TIMEOUT_MS = 60_000L
        private const val IDLE_TIMEOUT_MS = 25_000L
        private val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
        private val V1_SEND: UUID = UUID.fromString("6A4E4C80-667B-11E3-949A-0800200C9A66")
        private val V1_RECV: UUID = UUID.fromString("6A4ECD28-667B-11E3-949A-0800200C9A66")
        private val V0_SEND: UUID = UUID.fromString("DF334C80-E6A7-D082-274D-78FC66F85E16")
        private val V0_RECV: UUID = UUID.fromString("4ACBCD28-7425-868E-F447-915C8F00D0CB")
        private val NAME_RE = Regex(
            "garmin|forerunner|fenix|fénix|v[ií]vo|venu|instinct|epix|enduro|tactix|quatix|descent|approach|marq|edge|lily|\\bfr ?\\d{2,3}\\b",
            RegexOption.IGNORE_CASE)

        // GFDI message types
        private const val T_RESPONSE = 5000
        private const val T_DOWNLOAD_REQUEST = 5002
        private const val T_FILE_TRANSFER_DATA = 5004
        private const val T_DEVICE_INFORMATION = 5024
        private const val T_SYSTEM_EVENT = 5030
        private const val T_SUPPORTED_FILE_TYPES = 5031
        private const val T_PROTOBUF_REQUEST = 5043
        private const val T_PROTOBUF_RESPONSE = 5044
        private const val T_CONFIGURATION = 5050
        private const val SERVICE_FILE_TRANSFER = 0x2018
        private const val T_CURRENT_TIME_REQUEST = 5052
        private const val T_AUTH_NEGOTIATION = 5101
        private const val GARMIN_EPOCH = 631065600L

        private const val EV_TIME_UPDATED = 16
        private const val EV_SYNC_READY = 8
    }

    private val ht = HandlerThread("garmin-ble").also { it.start() }
    private val h = Handler(ht.looper)
    private val main = Handler(Looper.getMainLooper())

    // ---- state: touched only on the handler thread -----------------------------------------------
    private var gatt: BluetoothGatt? = null
    private var sendChar: BluetoothGattCharacteristic? = null
    private var recvChar: BluetoothGattCharacteristic? = null
    private var multiLink = false
    private var gfdiHandle = 0
    private var mtu = 23
    private val cobs = CobsStream()
    private val writeQueue = ArrayDeque<ByteArray>()
    private var writing = false

    private var connectPromise: Promise? = null
    private var connectTimeout: Runnable? = null
    private var bondReceiver: BroadcastReceiver? = null
    private var ready = false              // handshake finished (Configuration exchanged, watch answers)
    private var configDone = false
    private var registerTries = 0
    private val trace = ArrayDeque<String>()
    private fun tr(s: String) { trace.addLast(s); while (trace.size > 40) trace.removeFirst() }
    private fun withTrace(msg: String) = if (trace.isEmpty()) msg else msg + " | " + trace.toList().takeLast(14).joinToString(", ")

    private var opPromise: Promise? = null // list or download in flight
    private var idleTimeout: Runnable? = null
    private var transfer: Transfer? = null
    private var transferIsDirectory = false
    private var transferName = ""
    private var lastDirSummary = ""
    private var faStatus = ""   // what the recent-watch (FileAccess) listing did, shown in the empty-list error

    // ---- FileAccess (recent watches: list + pull through protobuf and a Multi-Link pipe) ------------
    private enum class Fo { NONE, LIST, PULL, REG, PIPE }
    private var fo = Fo.NONE
    private var foMode = false
    private val foItems = ArrayList<GarminFileAccessProto.Item>()
    private val foNames = HashMap<Long, String>()
    private var foSession: Long? = null
    private var foReq = 0
    private var foNextId = 1
    private var foBuf: ByteArray? = null
    private var foPages = 0
    private var pipeHandle = -1
    private var pipeStarted = false
    private var pipeBuf = ByteArrayOutputStream()
    private var pipeThandle = 0
    private var pipeTimer: Runnable? = null
    private var curItem: GarminFileAccessProto.Item? = null

    private class Transfer(var size: Int = -1, var buf: ByteArray = ByteArray(0), var pos: Int = 0, var crc: Int = 0)

    // ---- permissions --------------------------------------------------------------------------------
    private var pendingPermission: (() -> Unit)? = null
    private var pendingPermissionPromise: Promise? = null

    private fun perms() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
        arrayOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
    else arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)

    private fun hasPermissions() = perms().all {
        ContextCompat.checkSelfPermission(reactContext, it) == PackageManager.PERMISSION_GRANTED
    }

    private fun withPermissions(promise: Promise, then: () -> Unit) {
        if (hasPermissions()) { then(); return }
        val activity = reactContext.currentActivity as? PermissionAwareActivity
            ?: run { promise.reject("NO_ACTIVITY", "Aucune activité active"); return }
        pendingPermission = then
        pendingPermissionPromise = promise
        activity.requestPermissions(perms(), PERMISSION_REQUEST_CODE, object : PermissionListener {
            override fun onRequestPermissionsResult(code: Int, p: Array<String>, results: IntArray): Boolean {
                if (code != PERMISSION_REQUEST_CODE) return false
                val ok = results.isNotEmpty() && results.all { it == PackageManager.PERMISSION_GRANTED }
                val cont = pendingPermission; val pr = pendingPermissionPromise
                pendingPermission = null; pendingPermissionPromise = null
                if (ok) cont?.invoke() else pr?.reject("PERMISSION_DENIED", "Autorisation Bluetooth refusée")
                return true
            }
        })
    }

    private fun adapter(): BluetoothAdapter? =
        (reactContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

    @SuppressLint("MissingPermission")
    private fun safeName(d: BluetoothDevice): String? = try { d.name } catch (_: SecurityException) { null }

    // ---- scan -------------------------------------------------------------------------------------
    // [{ address, name, bonded, garmin }]: watches already paired with this phone + advertising ones.
    @SuppressLint("MissingPermission")
    @ReactMethod
    fun scan(timeoutMs: Int, promise: Promise) = withPermissions(promise) {
        val ad = adapter()
        if (ad == null || !ad.isEnabled) { promise.reject("BLUETOOTH_OFF", "Le Bluetooth est désactivé"); return@withPermissions }
        val found = LinkedHashMap<String, Triple<String, Boolean, Boolean>>() // address -> name, bonded, garmin
        try {
            for (d in ad.bondedDevices ?: emptySet()) {
                val n = safeName(d) ?: ""
                found[d.address] = Triple(n, true, NAME_RE.containsMatchIn(n))
            }
        } catch (_: SecurityException) {}
        val scanner = ad.bluetoothLeScanner
        val cb = object : ScanCallback() {
            override fun onScanResult(type: Int, r: ScanResult) {
                val n = r.scanRecord?.deviceName ?: safeName(r.device) ?: ""
                val uuids = r.scanRecord?.serviceUuids?.map { it.uuid.toString().uppercase() } ?: emptyList()
                // Garmin: known model name, Garmin GATT service, or Garmin's Bluetooth company id (0x0087)
                val g = NAME_RE.containsMatchIn(n) || uuids.any { it.startsWith("6A4E") } ||
                    (r.scanRecord?.getManufacturerSpecificData(0x0087) != null)
                val old = found[r.device.address]
                if (!g && n.isEmpty() && old == null) return   // anonymous non-Garmin device: not worth listing
                found[r.device.address] = Triple(if (n.isNotEmpty()) n else (old?.first ?: ""), old?.second ?: false, g || (old?.third ?: false))
            }
            override fun onScanFailed(errorCode: Int) { Log.w(TAG, "scan failed $errorCode") }
        }
        try {
            scanner?.startScan(null, ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(), cb)
        } catch (e: SecurityException) { promise.reject("PERMISSION_DENIED", e.message); return@withPermissions }
        main.postDelayed({
            try { scanner?.stopScan(cb) } catch (_: SecurityException) {}
            val arr = Arguments.createArray()
            for ((addr, v) in found) {
                val m = Arguments.createMap()
                m.putString("address", addr); m.putString("name", v.first)
                m.putBoolean("bonded", v.second); m.putBoolean("garmin", v.third)
                arr.pushMap(m)
            }
            promise.resolve(arr)
        }, timeoutMs.coerceIn(2000, 30000).toLong())
    }

    // ---- connect ------------------------------------------------------------------------------------
    @SuppressLint("MissingPermission")
    @ReactMethod
    fun connect(address: String, promise: Promise) = withPermissions(promise) {
        h.post {
            if (connectPromise != null || opPromise != null) { promise.reject("BUSY", "Une opération Bluetooth est déjà en cours"); return@post }
            resetSession()
            val ad = adapter()
            if (ad == null || !ad.isEnabled) { promise.reject("BLUETOOTH_OFF", "Le Bluetooth est désactivé"); return@post }
            val dev = try { ad.getRemoteDevice(address) } catch (e: Exception) { promise.reject("BAD_ADDRESS", e.message); return@post }
            connectPromise = promise
            connectTimeout = Runnable { failConnect("TIMEOUT", "La montre ne répond pas en Bluetooth (délai dépassé). Garde-la tout près du téléphone.") }
            h.postDelayed(connectTimeout!!, CONNECT_TIMEOUT_MS + BOND_TIMEOUT_MS)
            val bonded = try { dev.bondState == BluetoothDevice.BOND_BONDED } catch (_: SecurityException) { false }
            if (bonded) openGatt(dev) else bondThenOpen(dev)
        }
    }

    // A watch that was never paired with this phone must be in its "pair phone" screen.
    @SuppressLint("MissingPermission")
    private fun bondThenOpen(dev: BluetoothDevice) {
        val rx = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                val d = i.getParcelableExtra<BluetoothDevice>(BluetoothDevice.EXTRA_DEVICE)
                if (d?.address != dev.address) return
                val s = i.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, BluetoothDevice.BOND_NONE)
                if (s == BluetoothDevice.BOND_BONDED) { h.post { unregisterBond(); openGatt(dev) } }
                else if (s == BluetoothDevice.BOND_NONE) {
                    h.post { unregisterBond(); failConnect("BOND_FAILED", "Association Bluetooth refusée : sur la montre, ouvre le menu d'association du téléphone, puis réessaie.") }
                }
            }
        }
        bondReceiver = rx
        ContextCompat.registerReceiver(reactContext, rx, IntentFilter(BluetoothDevice.ACTION_BOND_STATE_CHANGED), ContextCompat.RECEIVER_EXPORTED)
        val ok = try { dev.createBond() } catch (_: SecurityException) { false }
        if (!ok) { unregisterBond(); failConnect("BOND_FAILED", "Android n'a pas pu lancer l'association avec la montre.") }
    }

    private fun unregisterBond() {
        bondReceiver?.let { try { reactContext.unregisterReceiver(it) } catch (_: Exception) {} }
        bondReceiver = null
    }

    @SuppressLint("MissingPermission")
    private fun openGatt(dev: BluetoothDevice) {
        gatt = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) dev.connectGatt(reactContext, false, cb, BluetoothDevice.TRANSPORT_LE)
            else dev.connectGatt(reactContext, false, cb)
        } catch (e: SecurityException) { failConnect("PERMISSION_DENIED", e.message ?: ""); null }
    }

    private fun resetSession() {
        ready = false; configDone = false; registerTries = 0; trace.clear(); multiLink = false; gfdiHandle = 0; mtu = 23
        sendChar = null; recvChar = null
        cobs.reset(); writeQueue.clear(); writing = false
        transfer = null; opPromise = null
        fo = Fo.NONE; foMode = false; pipeHandle = -1; foItems.clear(); foNames.clear(); foBuf = null
        pipeTimer?.let { h.removeCallbacks(it) }; pipeTimer = null
        idleTimeout?.let { h.removeCallbacks(it) }; idleTimeout = null
    }

    private fun failConnect(code: String, msg: String) {
        connectTimeout?.let { h.removeCallbacks(it) }; connectTimeout = null
        val p = connectPromise; connectPromise = null
        closeGatt()
        p?.reject(code, withTrace(msg))
    }

    @SuppressLint("MissingPermission")
    private fun closeGatt() {
        unregisterBond()
        val g = gatt; gatt = null
        try { g?.disconnect() } catch (_: Exception) {}
        try { g?.close() } catch (_: Exception) {}
        ready = false
    }

    @ReactMethod
    fun disconnect(promise: Promise) {
        h.post {
            val p = opPromise; opPromise = null
            idleTimeout?.let { h.removeCallbacks(it) }; idleTimeout = null
            transfer = null
            p?.reject("CANCELLED", "Opération annulée")
            if (connectPromise != null) failConnect("CANCELLED", "Connexion annulée")
            closeGatt()
            promise.resolve(true)
        }
    }

    // ---- GATT callbacks (binder threads -> handler thread) ----------------------------------------
    private val cb = object : BluetoothGattCallback() {
        @SuppressLint("MissingPermission")
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            h.post {
                if (g !== gatt) return@post
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    try { g.discoverServices() } catch (_: SecurityException) {}
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    if (connectPromise != null) failConnect("DISCONNECTED", "La montre a coupé la connexion Bluetooth (code $status)")
                    else failOp("DISCONNECTED", "La montre a coupé la connexion Bluetooth")
                    closeGatt()
                }
            }
        }

        @SuppressLint("MissingPermission")
        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            h.post {
                if (g !== gatt) return@post
                val asked = try { g.requestMtu(515) } catch (_: SecurityException) { false }
                if (!asked) setupProtocol(g)
            }
        }

        override fun onMtuChanged(g: BluetoothGatt, newMtu: Int, status: Int) {
            h.post {
                if (g !== gatt) return@post
                if (status == BluetoothGatt.GATT_SUCCESS && newMtu >= 23) mtu = newMtu
                setupProtocol(g)
            }
        }

        override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
            h.post {
                if (g !== gatt || connectPromise == null) return@post
                if (status != BluetoothGatt.GATT_SUCCESS) { failConnect("NOTIFY_FAILED", "Impossible de s'abonner aux notifications de la montre (code $status)"); return@post }
                if (multiLink) enqueueRaw(mlCloseAll())   // the watch answers; we then register the GFDI service
                // Multi-link V1: nothing to register, the watch speaks first (DeviceInformation)
            }
        }

        override fun onCharacteristicWrite(g: BluetoothGatt, ch: BluetoothGattCharacteristic, status: Int) {
            h.post {
                writing = false
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    writeQueue.clear()
                    if (connectPromise != null) failConnect("WRITE_FAILED", "Écriture Bluetooth refusée (code $status)")
                    else failOp("WRITE_FAILED", "Écriture Bluetooth refusée (code $status)")
                } else pumpWrites()
            }
        }

        override fun onCharacteristicChanged(g: BluetoothGatt, ch: BluetoothGattCharacteristic, value: ByteArray) {
            h.post { onNotify(ch, value) }
        }

        @Deprecated("pre-33 path")
        override fun onCharacteristicChanged(g: BluetoothGatt, ch: BluetoothGattCharacteristic) {
            @Suppress("DEPRECATION") val v = ch.value ?: ByteArray(0)
            h.post { onNotify(ch, v) }
        }
    }

    // Find the Multi-Link (V2) characteristic pair, else the older single-pair services, subscribe.
    @SuppressLint("MissingPermission")
    private fun setupProtocol(g: BluetoothGatt) {
        if (sendChar != null) return
        fun find(u: UUID): BluetoothGattCharacteristic? = g.services.firstNotNullOfOrNull { it.getCharacteristic(u) }
        var s: BluetoothGattCharacteristic? = null; var r: BluetoothGattCharacteristic? = null
        for (i in 0x2810..0x2814) {
            val rr = find(UUID.fromString(String.format(BASE_UUID, i)))
            val ss = find(UUID.fromString(String.format(BASE_UUID, i + 0x10)))
            if (rr != null && ss != null) { r = rr; s = ss; multiLink = true; break }
        }
        if (s == null) {
            r = find(V1_RECV); s = find(V1_SEND)
            if (r == null || s == null) { r = find(V0_RECV); s = find(V0_SEND) }
            multiLink = false
        }
        if (s == null || r == null) { failConnect("NOT_GARMIN", "Cet appareil n'expose pas le service Garmin (est-ce bien une montre Garmin ?)"); return }
        sendChar = s; recvChar = r
        try {
            g.setCharacteristicNotification(r, true)
            val cccd = r.getDescriptor(CCCD) ?: run { failConnect("NOTIFY_FAILED", "Descripteur de notification introuvable"); return }
            val value = if (r.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0)
                BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE else BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
            val ok = if (Build.VERSION.SDK_INT >= 33) g.writeDescriptor(cccd, value) == BluetoothStatusCodes.SUCCESS
            else @Suppress("DEPRECATION") run { cccd.value = value; g.writeDescriptor(cccd) }
            if (!ok) failConnect("NOTIFY_FAILED", "Android a refusé l'abonnement aux notifications")
        } catch (e: SecurityException) { failConnect("PERMISSION_DENIED", e.message ?: "") }
    }

    // ---- Multi-Link layer --------------------------------------------------------------------------
    private fun mlRequest(type: Int, tail: ByteBuffer.() -> Unit): ByteArray {
        val b = ByteBuffer.allocate(13).order(ByteOrder.LITTLE_ENDIAN)
        b.put(0); b.put(type.toByte()); b.putLong(CLIENT_ID); b.tail()
        return b.array()
    }
    private fun mlCloseAll() = mlRequest(5) { putShort(0) }
    private fun mlRegisterGfdi() = mlRequest(0) { putShort(1); put(0) }

    private fun onNotify(ch: BluetoothGattCharacteristic, v: ByteArray) {
        if (ch.uuid != recvChar?.uuid || v.isEmpty()) return
        if (!multiLink) { feedCobs(v, 0); return }
        val handle = v[0].toInt() and 0xFF
        if (handle == 0) {
            val m = ByteBuffer.wrap(v).order(ByteOrder.LITTLE_ENDIAN); m.get()
            if (m.remaining() < 9) return
            val type = m.get().toInt(); val client = m.long
            if (client != CLIENT_ID) return
            when (type) {
                6 -> enqueueRaw(mlRegisterGfdi())                       // CLOSE_ALL_RESP -> open GFDI
                1 -> {                                                  // REGISTER_ML_RESP
                    val service = m.short.toInt(); val status = m.get().toInt()
                    tr("ML$service=$status")
                    if (service == SERVICE_FILE_TRANSFER) {
                        if (fo != Fo.REG) return
                        if (status != 0) { failOp("PIPE_REFUSED", "La montre refuse le canal de transfert de fichiers (code $status)"); return }
                        pipeHandle = m.get().toInt() and 0xFF
                        pipeStarted = false; pipeBuf = ByteArrayOutputStream(); fo = Fo.PIPE
                        enqueueRaw(byteArrayOf(pipeHandle.toByte(), 0, 0, (pipeThandle and 0xFF).toByte(), ((pipeThandle shr 8) and 0xFF).toByte(), 0, 0))
                        armIdle()
                        return
                    }
                    if (service == 1) {
                        if (status != 0) {
                            if (registerTries++ < 2) { h.postDelayed({ if (connectPromise != null) enqueueRaw(mlCloseAll()) }, 2000); return }
                            failConnect("REGISTER_FAILED", "La montre refuse la session de synchronisation (code $status). Ferme Garmin Connect et réessaie.")
                            return
                        }
                        gfdiHandle = m.get().toInt() and 0xFF
                    }
                }
                3, 2 -> {                                               // a handle was closed (by the watch when a pull ends)
                    val service = m.short.toInt() and 0xFFFF; val closed = m.get().toInt() and 0xFF
                    tr("MLclose$service/$closed")
                    if (service == SERVICE_FILE_TRANSFER && fo == Fo.PIPE && closed == pipeHandle) tryFinishPipe(true)
                }
            }
        } else if (handle == gfdiHandle) feedCobs(v, 1)
        else if (handle == pipeHandle && pipeHandle >= 0) onPipe(v)
    }

    private fun feedCobs(v: ByteArray, off: Int) {
        for (msg in cobs.feed(v, off)) onGfdi(msg)
    }

    // ---- writing --------------------------------------------------------------------------------------
    private fun enqueueRaw(data: ByteArray) { writeQueue.addLast(data); pumpWrites() }

    private fun sendGfdi(msg: ByteArray) {
        if (msg.size >= 6) {
            val t = (msg[2].toInt() and 0xFF) or ((msg[3].toInt() and 0xFF) shl 8)
            tr(if (t == T_RESPONSE) "->ack${(msg[4].toInt() and 0xFF) or ((msg[5].toInt() and 0xFF) shl 8)}" else "->$t")
        }
        val payload = cobs.encode(msg)
        val max = (mtu - 3 - (if (multiLink) 1 else 0)).coerceAtLeast(19)
        var pos = 0
        while (pos < payload.size) {
            val n = minOf(max, payload.size - pos)
            val frag = payload.copyOfRange(pos, pos + n)
            writeQueue.addLast(if (multiLink) byteArrayOf(gfdiHandle.toByte()) + frag else frag)
            pos += n
        }
        pumpWrites()
    }

    @SuppressLint("MissingPermission")
    private fun pumpWrites() {
        if (writing) return
        val data = writeQueue.removeFirstOrNull() ?: return
        val g = gatt; val c = sendChar
        if (g == null || c == null) return
        writing = true
        val ok = try {
            if (Build.VERSION.SDK_INT >= 33) g.writeCharacteristic(c, data, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) == BluetoothStatusCodes.SUCCESS
            else @Suppress("DEPRECATION") run { c.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT; c.value = data; g.writeCharacteristic(c) }
        } catch (_: SecurityException) { false }
        if (!ok) {
            writing = false; writeQueue.clear()
            if (connectPromise != null) failConnect("WRITE_FAILED", "Android a refusé l'écriture Bluetooth")
            else failOp("WRITE_FAILED", "Android a refusé l'écriture Bluetooth")
        }
    }

    // ---- GFDI messages -------------------------------------------------------------------------------
    private fun gfdi(type: Int, body: ByteBuffer.() -> Unit): ByteArray {
        val b = ByteBuffer.allocate(2048).order(ByteOrder.LITTLE_ENDIAN)
        b.putShort(0); b.putShort(type.toShort()); b.body()
        b.putShort(0, (b.position() + 2).toShort())
        b.putShort(crc16(0, b.array(), 0, b.position()).toShort())
        return b.array().copyOf(b.position())
    }
    private fun ByteBuffer.str(s: String) { val x = s.toByteArray(Charsets.UTF_8); put(x.size.coerceAtMost(255).toByte()); put(x, 0, x.size.coerceAtMost(255)) }
    private fun ack(origType: Int, status: Int = 0) = gfdi(T_RESPONSE) { putShort(origType.toShort()); put(status.toByte()) }

    @SuppressLint("MissingPermission")
    private fun onGfdi(m: ByteArray) {
        if (m.size < 6) return
        val bb = ByteBuffer.wrap(m).order(ByteOrder.LITTLE_ENDIAN)
        val size = bb.short.toInt() and 0xFFFF
        if (size != m.size) { Log.w(TAG, "bad GFDI length $size vs ${m.size}"); return }
        if ((bb.getShort(size - 2).toInt() and 0xFFFF) != crc16(0, m, 0, size - 2)) { Log.w(TAG, "bad GFDI CRC"); return }
        val raw = bb.short.toInt() and 0xFFFF
        // Recent watches send a "compact" type: bit 15 set, bits 8-14 = counter, low byte = type - 5000.
        val compact = raw and 0x8000 != 0
        val type = if (compact) (raw and 0xFF) + 5000 else raw
        tr((if (type == T_RESPONSE && size >= 9) "<-ack${(m[4].toInt() and 0xFF) or ((m[5].toInt() and 0xFF) shl 8)}/${m[6].toInt() and 0xFF}" else "<-$type") +
            (if (compact) "#${(raw shr 8) and 0x7F}" else ""))
        val p = ByteBuffer.wrap(m, 4, size - 6).slice().order(ByteOrder.LITTLE_ENDIAN)
        try {
            when (type) {
                T_RESPONSE -> onResponse(p)
                T_DEVICE_INFORMATION -> {
                    val protocol = p.short.toInt() and 0xFFFF
                    sendGfdi(ack(type))
                    val btName = try { adapter()?.name ?: "Android" } catch (_: Exception) { "Android" }
                    sendGfdi(gfdi(T_RESPONSE) {
                        putShort(type.toShort()); put(0)
                        putShort(150); putShort(-1); putInt(-1); putShort(7791); putShort(-1)
                        str(btName); str(Build.MANUFACTURER ?: "Android"); str(Build.DEVICE ?: "phone")
                        put(if (protocol / 100 == 1) 1 else 0)
                    })
                }
                T_CONFIGURATION -> {
                    sendGfdi(ack(type))
                    // Like Gadgetbridge: announce every capability bit (104 defined ones).
                    sendGfdi(gfdi(T_CONFIGURATION) { put(13); for (i in 0 until 13) put(0xFF.toByte()) })
                    afterConfiguration()
                }
                T_CURRENT_TIME_REQUEST -> {
                    val ref = p.int
                    val now = System.currentTimeMillis()
                    val tz = java.util.TimeZone.getDefault()
                    val offset = tz.getOffset(now) / 1000
                    sendGfdi(gfdi(T_RESPONSE) {
                        putShort(type.toShort()); put(0)
                        putInt(ref); putInt((now / 1000 - GARMIN_EPOCH).toInt()); putInt(offset); putInt(0); putInt(0)
                    })
                }
                T_AUTH_NEGOTIATION -> {
                    val unk = p.get().toInt(); val flags = p.int
                    sendGfdi(gfdi(T_RESPONSE) { putShort(type.toShort()); put(0); put(0); put(unk.toByte()); putInt(flags) })
                }
                T_FILE_TRANSFER_DATA -> onFileData(p)
                T_PROTOBUF_RESPONSE -> onProtoResponse(p)
                T_PROTOBUF_REQUEST -> {      // the watch asks us something: decline (we only read files)
                    val id = p.short.toInt() and 0xFFFF; val off = p.int
                    sendGfdi(gfdi(T_RESPONSE) { putShort(T_PROTOBUF_REQUEST.toShort()); put(0); putShort(id.toShort()); putInt(off); put(1); put(100) })
                }
                else -> sendGfdi(ack(type, 2))   // UNSUPPORTED: we only read files
            }
        } catch (e: Exception) {
            Log.w(TAG, "GFDI $type failed", e)
        }
    }

    private fun afterConfiguration() {
        if (configDone) return
        configDone = true
        sendGfdi(gfdi(T_SYSTEM_EVENT) { put(EV_TIME_UPDATED.toByte()); put(0) })
        sendGfdi(gfdi(T_SYSTEM_EVENT) { put(EV_SYNC_READY.toByte()); put(0) })
        sendGfdi(gfdi(T_SUPPORTED_FILE_TYPES) { })     // like Gadgetbridge: the answer shows the watch is ready
        h.postDelayed({ finishReady() }, 6000)           // fallback if it never answers
    }

    private fun finishReady() {
        if (ready || connectPromise == null) return
        ready = true
        tr("ready")
        connectTimeout?.let { h.removeCallbacks(it) }; connectTimeout = null
        val p = connectPromise; connectPromise = null
        p?.resolve(true)
    }

    // ---- file download ---------------------------------------------------------------------------------
    private fun onResponse(p: ByteBuffer) {
        var orig = p.short.toInt() and 0xFFFF
        if (orig and 0x8000 != 0) orig = (orig and 0xFF) + 5000
        if (orig == T_SUPPORTED_FILE_TYPES) { h.postDelayed({ finishReady() }, 800); return }
        if (orig != T_DOWNLOAD_REQUEST) return
        val status = p.get().toInt()
        if (status != 0) { failOp("DOWNLOAD_REFUSED", "La montre a refusé la demande (code $status)"); return }
        val dl = p.get().toInt()
        val size = p.int
        if (dl != 0) {
            val why = when (dl) { 1 -> "fichier inconnu"; 2 -> "fichier illisible"; 5 -> "montre pas prête (en activité ?)"; else -> "code $dl" }
            failOp("DOWNLOAD_REFUSED", "La montre ne peut pas envoyer ce fichier : $why")
            return
        }
        val t = transfer ?: return
        t.size = size; t.buf = ByteArray(size); t.pos = 0; t.crc = 0
        if (size == 0) finishTransfer() else armIdle()
    }

    private fun onFileData(p: ByteBuffer) {
        val t = transfer
        val flags = p.get(); val crc = p.short.toInt() and 0xFFFF; val offset = p.int
        val data = ByteArray(p.remaining()); p.get(data)
        tr("@$offset+${data.size}")
        // acknowledge with the chunk's offset (same as Gadgetbridge)
        sendGfdi(gfdi(T_RESPONSE) { putShort(T_FILE_TRANSFER_DATA.toShort()); put(0); put(0); putInt(offset) })
        if (t == null || t.size < 0) return
        if (offset != t.pos) { failOp("TRANSFER_ERROR", "Données reçues dans le désordre (attendu ${t.pos}, reçu $offset)"); return }
        val c = crc16(t.crc, data, 0, data.size)
        if (c != crc) { failOp("TRANSFER_ERROR", "Erreur de contrôle (CRC) pendant le transfert"); return }
        if (t.pos + data.size > t.buf.size) { failOp("TRANSFER_ERROR", "La montre envoie plus de données que prévu"); return }
        t.crc = c
        System.arraycopy(data, 0, t.buf, t.pos, data.size); t.pos += data.size
        if (t.pos >= t.size) finishTransfer() else armIdle()
    }

    private fun armIdle(ms: Long = IDLE_TIMEOUT_MS, onExpire: (() -> Unit)? = null) {
        idleTimeout?.let { h.removeCallbacks(it) }
        val r = Runnable { if (onExpire != null) onExpire() else failOp("TIMEOUT", "La montre n'envoie plus rien (délai de ${ms / 1000} s dépassé)") }
        idleTimeout = r; h.postDelayed(r, ms)
    }

    private fun failOp(code: String, msg: String) {
        idleTimeout?.let { h.removeCallbacks(it) }; idleTimeout = null
        pipeTimer?.let { h.removeCallbacks(it) }; pipeTimer = null
        if (pipeHandle >= 0) { enqueueRaw(mlRequest(2) { putShort(SERVICE_FILE_TRANSFER.toShort()); put(pipeHandle.toByte()) }); pipeHandle = -1 }
        fo = Fo.NONE; foBuf = null
        transfer = null
        val p = opPromise; opPromise = null
        p?.reject(code, withTrace(msg))
    }

    private fun finishTransfer() {
        idleTimeout?.let { h.removeCallbacks(it) }; idleTimeout = null
        val t = transfer ?: return
        transfer = null
        val p = opPromise ?: return
        opPromise = null
        try {
            if (transferIsDirectory) {
                val arr = parseDirectory(t.buf)
                tr("dir:" + lastDirSummary)
                if (arr.size() == 0) p.reject("EMPTY", withTrace("Aucune activit\u00e9 dans le r\u00e9pertoire de la montre (" + lastDirSummary + (if (faStatus.isNotEmpty()) "; $faStatus" else "") + ")"))
                else p.resolve(arr)
            }
            else {
                val dir = File(reactContext.cacheDir, "garmin_ble"); dir.mkdirs()
                val dest = File(dir, transferName.replace(Regex("[^A-Za-z0-9._-]"), "_"))
                dest.writeBytes(t.buf)
                p.resolve(dest.absolutePath)
            }
        } catch (e: Exception) { p.reject("TRANSFER_ERROR", e.message ?: e.toString()) }
    }

    private fun parseDirectory(b: ByteArray): com.facebook.react.bridge.WritableArray {
        val bb = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN)
        val fmt = SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.ROOT)
        class E(val index: Int, val size: Int, val date: Long)
        val list = ArrayList<E>()
        val counts = java.util.TreeMap<String, Int>()
        val actFlags = ArrayList<String>()
        var total = 0
        while (bb.remaining() >= 16) {
            val index = bb.short.toInt() and 0xFFFF
            val dataType = bb.get().toInt() and 0xFF
            val subType = bb.get().toInt() and 0xFF
            bb.short; bb.get()                                  // file number, specific flags
            val fflags = bb.get().toInt() and 0xFF
            val size = bb.int
            total++
            counts.merge("$dataType/$subType", 1, Int::plus)
            if (dataType == 128 && subType == 4 && actFlags.size < 6) actFlags.add("f${Integer.toHexString(fflags)}s$size")
            val date = (bb.int.toLong() and 0xFFFFFFFFL) + GARMIN_EPOCH
            if (dataType == 128 && subType == 4 && size > 0) list.add(E(index, size, date * 1000L))   // ACTIVITY
        }
        list.sortByDescending { it.date }
        lastDirSummary = "r\u00e9pertoire ${b.size} octets, $total entr\u00e9es [" + counts.entries.joinToString(" ") { "${it.key}x${it.value}" } + "]" +
            (if (actFlags.isNotEmpty()) " activit\u00e9s: " + actFlags.joinToString(",") else "")
        val arr = Arguments.createArray()
        for (e in list) {
            val m = Arguments.createMap()
            m.putInt("index", e.index)
            m.putString("name", "ACTIVITY_${fmt.format(Date(e.date))}_${e.index}.fit")
            m.putDouble("size", e.size.toDouble())
            m.putDouble("date", e.date.toDouble())
            arr.pushMap(m)
        }
        return arr
    }

    private fun startTransfer(index: Int, directory: Boolean, name: String, promise: Promise) {
        if (!ready) { promise.reject("NOT_CONNECTED", "Montre non connectée en Bluetooth"); return }
        if (opPromise != null) { promise.reject("BUSY", "Un transfert est déjà en cours"); return }
        opPromise = promise; transferIsDirectory = directory; transferName = name
        sendLegacyDownload(index)
    }

    private fun sendLegacyDownload(index: Int) {
        transfer = Transfer()
        armIdle()
        sendGfdi(gfdi(T_DOWNLOAD_REQUEST) {
            putShort(index.toShort()); putInt(0); put(1)    // index, offset 0, request type NEW
            putShort(0); putInt(0)                           // CRC seed 0, size 0 = whole file
        })
    }

    // ---- FileAccess flow ---------------------------------------------------------------------------
    private fun takeId(): Int { val id = foNextId; foNextId = if (foNextId >= 0xFFFF) 1 else foNextId + 1; return id }

    private fun sendProtobuf(id: Int, smart: ByteArray) =
        sendGfdi(gfdi(T_PROTOBUF_REQUEST) { putShort(id.toShort()); putInt(0); putInt(smart.size); putInt(smart.size); put(smart) })

    private fun startFoList(promise: Promise) {
        if (!ready) { promise.reject("NOT_CONNECTED", "Montre non connect\u00e9e en Bluetooth"); return }
        if (opPromise != null) { promise.reject("BUSY", "Un transfert est d\u00e9j\u00e0 en cours"); return }
        opPromise = promise; transferIsDirectory = true; transferName = ""
        foItems.clear(); foNames.clear(); foSession = null; foMode = false; foPages = 0; foBuf = null; faStatus = ""
        fo = Fo.LIST
        foReq = takeId(); sendProtobuf(foReq, GarminFileAccessProto.listRequest(null))
        armIdle(8000) {                       // no answer: an older watch, use the classic directory
            tr("fa-timeout"); faStatus = "FileAccess : pas de r\u00e9ponse (8 s)"; fo = Fo.NONE; foBuf = null; sendLegacyDownload(0)
        }
    }

    private fun nameOf(it: GarminFileAccessProto.Item): String? = it.typeName ?: it.typeKey?.let { k -> foNames[k] }

    private fun onProtoResponse(p: ByteBuffer) {
        val id = p.short.toInt() and 0xFFFF
        val off = p.int.toLong() and 0xFFFFFFFFL
        val total = p.int.toLong() and 0xFFFFFFFFL
        val len = p.int
        val data = ByteArray(minOf(maxOf(len, 0), p.remaining())); p.get(data)
        sendGfdi(gfdi(T_RESPONSE) { putShort(T_PROTOBUF_RESPONSE.toShort()); put(0); putShort(id.toShort()); putInt(off.toInt()); put(0); put(0) })
        if ((fo != Fo.LIST && fo != Fo.PULL) || id != foReq) return
        val cur = if (off == 0L) ByteArray(0) else (foBuf ?: ByteArray(0))
        if (cur.size.toLong() != off) { failOp("FILEACCESS", "R\u00e9ponse FileAccess dans le d\u00e9sordre"); return }
        val all = cur + data
        if (all.size < total) { foBuf = all; armIdle(); return }
        foBuf = null
        val r = GarminFileAccessProto.decode(all)
        if (r == null) { failOp("FILEACCESS", "R\u00e9ponse FileAccess illisible (${all.size} octets)"); return }
        onFoResponse(r)
    }

    private fun onFoResponse(r: GarminFileAccessProto.Response) {
        if (r is GarminFileAccessProto.Response.List && fo == Fo.LIST) {
            for (it in r.items) { val n = it.typeName; val k = it.typeKey; if (n != null && k != null) foNames[k] = n; foItems.add(it) }
            if (r.status != null && r.status != 0L) tr("list-status=${r.status}")
            if (r.sessionId != null && foPages++ < 40) {
                foSession = r.sessionId
                foReq = takeId(); sendProtobuf(foReq, GarminFileAccessProto.listRequest(foSession)); armIdle()
            } else finishFoList()
        } else if (r is GarminFileAccessProto.Response.Pull && fo == Fo.PULL) {
            val handle = r.handle
            if (!(r.result == null || r.result == 0L) || handle == null) {
                failOp("PULL_REFUSED", "La montre refuse d'envoyer ce fichier (r\u00e9sultat ${r.result}, erreur ${r.error})"); return
            }
            pipeThandle = (handle and 0xFFFF).toInt()
            fo = Fo.REG
            enqueueRaw(mlRequest(0) { putShort(SERVICE_FILE_TRANSFER.toShort()); put(0) })
            armIdle()
        } else tr("fa-unexpected")
    }

    private fun itemDate(it: GarminFileAccessProto.Item): Long {
        val ts = if (it.modified != 0L) it.modified else ((it.uidMost ushr 32) and 0xFFFFFFFFL)
        return (ts + GARMIN_EPOCH) * 1000L
    }

    private fun finishFoList() {
        idleTimeout?.let { h.removeCallbacks(it) }; idleTimeout = null
        fo = Fo.NONE
        val p = opPromise ?: return
        if (foItems.isEmpty()) { tr("fa-empty"); faStatus = "FileAccess : liste vide"; sendLegacyDownload(0); return }   // nothing there: try the classic directory
        foMode = true
        opPromise = null
        val counts = java.util.TreeMap<String, Int>()
        for (it in foItems) counts.merge(nameOf(it) ?: "?", 1, Int::plus)
        lastDirSummary = "FileAccess ${foItems.size} \u00e9l\u00e9ments [" + counts.entries.joinToString(" ") { "${it.key}x${it.value}" } + "]"
        tr("fa:" + lastDirSummary)
        val fmt = SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.ROOT)
        val acts = ArrayList<Pair<Int, GarminFileAccessProto.Item>>()
        foItems.forEachIndexed { i, it -> if (nameOf(it) == "FIT_TYPE_4" && it.size > 0) acts.add(i to it) }
        acts.sortByDescending { itemDate(it.second) }
        if (acts.isEmpty()) { p.reject("EMPTY", "Aucune activit\u00e9 dans la liste de la montre ($lastDirSummary)"); return }
        val arr = Arguments.createArray()
        for ((i, it) in acts) {
            val m = Arguments.createMap()
            m.putInt("index", i)
            m.putString("name", "ACTIVITY_${fmt.format(Date(itemDate(it)))}.fit")
            m.putDouble("size", it.size.toDouble())
            m.putDouble("date", itemDate(it).toDouble())
            arr.pushMap(m)
        }
        p.resolve(arr)
    }

    private fun startFoPull(index: Int, name: String, promise: Promise) {
        val item = foItems.getOrNull(index)
        if (!ready || item == null) { promise.reject("NOT_CONNECTED", "Fichier ou montre indisponible"); return }
        if (opPromise != null) { promise.reject("BUSY", "Un transfert est d\u00e9j\u00e0 en cours"); return }
        opPromise = promise; transferIsDirectory = false; transferName = name; curItem = item
        fo = Fo.PULL
        foReq = takeId(); sendProtobuf(foReq, GarminFileAccessProto.pullRequest(item.raw))
        armIdle()
    }

    private fun onPipe(v: ByteArray) {
        val payload = v.copyOfRange(1, v.size)
        if (!pipeStarted) {
            if (payload.size >= 3 && payload[0] == 0.toByte() && payload[1] == 0.toByte() && payload[2] == 0.toByte()) { pipeStarted = true; tr("pipe-ok"); armIdle() }
            else failOp("PIPE_REFUSED", "Le canal de transfert ne s'est pas ouvert (${payload.take(8).joinToString("") { "%02x".format(it) }})")
            return
        }
        pipeBuf.write(payload)
        armIdle()
        pipeTimer?.let { h.removeCallbacks(it) }
        val t = Runnable { tryFinishPipe(false) }
        pipeTimer = t; h.postDelayed(t, 1500)
    }

    // The pulled file is a zlib stream; done when it inflates completely.
    private fun tryFinishPipe(force: Boolean) {
        if (fo != Fo.PIPE) return
        val data = pipeBuf.toByteArray()
        val inf = java.util.zip.Inflater()
        val out = ByteArrayOutputStream()
        var done = false
        try {
            inf.setInput(data)
            val buf = ByteArray(8192)
            while (!inf.finished()) {
                val n = inf.inflate(buf)
                if (n == 0 && (inf.needsInput() || inf.needsDictionary())) break
                out.write(buf, 0, n)
            }
            done = inf.finished()
        } catch (e: java.util.zip.DataFormatException) {
            inf.end(); failOp("INFLATE", "Fichier re\u00e7u illisible (${data.size} octets)"); return
        }
        inf.end()
        if (!done) { if (force) failOp("INFLATE", "Fichier incomplet (${data.size} octets re\u00e7us)"); return }
        val p = opPromise
        idleTimeout?.let { h.removeCallbacks(it) }; idleTimeout = null
        pipeTimer?.let { h.removeCallbacks(it) }; pipeTimer = null
        if (pipeHandle >= 0) { enqueueRaw(mlRequest(2) { putShort(SERVICE_FILE_TRANSFER.toShort()); put(pipeHandle.toByte()) }); pipeHandle = -1 }
        fo = Fo.NONE; opPromise = null
        try {
            val dir = File(reactContext.cacheDir, "garmin_ble"); dir.mkdirs()
            val dest = File(dir, transferName.replace(Regex("[^A-Za-z0-9._-]"), "_"))
            dest.writeBytes(out.toByteArray())
            tr("got ${data.size}->${out.size()}")
            p?.resolve(dest.absolutePath)
        } catch (e: Exception) { p?.reject("TRANSFER_ERROR", e.message ?: e.toString()) }
    }

    // Directory of the watch (file index 0): the ACTIVITY entries, newest first.
    @ReactMethod
    fun listActivities(promise: Promise) { h.post { startFoList(promise) } }

    // One file: copied into the app cache, the path comes back.
    @ReactMethod
    fun download(index: Int, name: String, promise: Promise) { h.post { if (foMode) startFoPull(index, name, promise) else startTransfer(index, false, name, promise) } }

    @ReactMethod fun addListener(eventName: String) {}
    @ReactMethod fun removeListeners(count: Int) {}

    // ---- helpers ----------------------------------------------------------------------------------------
    private fun crc16(init: Int, data: ByteArray, off: Int, len: Int): Int {
        val k = intArrayOf(0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
            0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400)
        var crc = init
        for (i in off until off + len) {
            val b = data[i].toInt()
            crc = (((crc shr 4) and 4095) xor k[crc and 15]) xor k[b and 15]
            crc = (((crc shr 4) and 4095) xor k[crc and 15]) xor k[(b shr 4) and 15]
        }
        return crc and 0xFFFF
    }

    // COBS with a leading AND a trailing 0 byte per message (Garmin's variant).
    private class CobsStream {
        private var buf = ByteArrayOutputStream()
        private var last = 0L

        fun reset() { buf = ByteArrayOutputStream(); last = 0L }

        fun feed(v: ByteArray, off: Int): List<ByteArray> {
            val now = System.currentTimeMillis()
            if (now - last > 3000) buf = ByteArrayOutputStream()
            last = now
            buf.write(v, off, v.size - off)
            val data = buf.toByteArray()
            val out = ArrayList<ByteArray>()
            var i = 0
            while (true) {
                while (i < data.size && data[i].toInt() != 0) i++           // junk before a frame
                if (i >= data.size) { i = data.size; break }
                while (i + 1 < data.size && data[i + 1].toInt() == 0) i++   // keep the LAST zero before data
                var e = i + 1
                while (e < data.size && data[e].toInt() != 0) e++
                if (e >= data.size) break                                    // frame not complete yet
                if (e > i + 1) out.add(decode(data, i + 1, e))
                i = e + 1
                if (i >= data.size) break
            }
            buf = ByteArrayOutputStream()
            if (i < data.size) buf.write(data, i, data.size - i)
            return out
        }

        private fun decode(d: ByteArray, from: Int, to: Int): ByteArray {
            val o = ByteArrayOutputStream()
            var p = from
            while (p < to) {
                val code = d[p++].toInt() and 0xFF
                val n = code - 1
                if (n > 0) { o.write(d, p, minOf(n, to - p)); p += n }
                if (code != 0xFF && p < to) o.write(0)
            }
            return o.toByteArray()
        }

        fun encode(d: ByteArray): ByteArray {
            val o = ByteArrayOutputStream()
            o.write(0)
            var i = 0
            while (true) {
                var run = 0
                while (i + run < d.size && d[i + run].toInt() != 0 && run < 254) run++
                if (run == 254) { o.write(0xFF); o.write(d, i, 254); i += 254; continue }
                o.write(run + 1); o.write(d, i, run); i += run
                if (i < d.size) { i++; continue } else break
            }
            o.write(0)
            return o.toByteArray()
        }
    }
}
