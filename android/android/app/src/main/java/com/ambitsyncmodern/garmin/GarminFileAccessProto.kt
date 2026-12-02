package com.ambitsyncmodern.garmin

import java.io.ByteArrayOutputStream

/*
 * Minimal protobuf codec for the Garmin "FileAccess" service carried inside GFDI messages 5043 (phone ->
 * watch) and 5044 (watch -> phone), used by recent watches to list and pull their files (activities
 * included). Own implementation written from the protocol facts: a 5043/5044 payload is a "Smart"
 * message whose field 43 wraps the FileAccess service; inside it field 9 = list request, 10 = list
 * response, 1 = pull request, 2 = pull response. Read-only: no delete / flag-modifying message exists here.
 * NOT tested on a phone when this was written.
 */
internal object GarminFileAccessProto {
    private const val SMART_FILE_ACCESS = 43
    const val SYNCED_FLAG_MOST = 42405L
    const val SYNCED_FLAG_LEAST = 42405L

    // ---- writing ------------------------------------------------------------------------------------
    private class W {
        val o = ByteArrayOutputStream()
        fun varint(value: Long) {
            var v = value
            while ((v and 0x7FL.inv()) != 0L) { o.write(((v and 0x7F) or 0x80).toInt()); v = v ushr 7 }
            o.write(v.toInt())
        }
        fun tag(f: Int, wt: Int) = varint(((f shl 3) or wt).toLong())
        fun uint(f: Int, v: Long) { tag(f, 0); varint(v) }
        fun fixed64(f: Int, v: Long) { tag(f, 1); for (i in 0 until 8) o.write(((v ushr (8 * i)) and 0xFF).toInt()) }
        fun bytes(f: Int, d: ByteArray) { tag(f, 2); varint(d.size.toLong()); o.write(d, 0, d.size) }
        fun result(): ByteArray = o.toByteArray()
    }

    private fun uid(most: Long, least: Long): ByteArray { val w = W(); w.fixed64(1, most); w.fixed64(2, least); return w.result() }
    private fun smart(serviceField: Int, inner: ByteArray): ByteArray {
        val s = W(); s.bytes(serviceField, inner)
        val m = W(); m.bytes(SMART_FILE_ACCESS, s.result())
        return m.result()
    }

    /** List request. The first page has no session id; the watch answers with one while more pages remain. */
    fun listRequest(sessionId: Long?): ByteArray {
        val w = W()
        if (sessionId != null) w.uint(1, sessionId)
        w.bytes(5, uid(SYNCED_FLAG_MOST, SYNCED_FLAG_LEAST))
        return smart(9, w.result())
    }

    /** Pull request for an item, given as the raw reference bytes the watch itself sent in the list. */
    fun pullRequest(itemRaw: ByteArray): ByteArray {
        val w = W()
        w.bytes(1, itemRaw)
        w.uint(2, 24)      // priority
        w.uint(3, 0)       // transport: multi-link pipe
        w.uint(4, 0)       // offset
        w.uint(5, 15)      // zlib window size
        return smart(1, w.result())
    }

    // ---- reading ------------------------------------------------------------------------------------
    private class Field(val num: Int, val wire: Int, val value: Long, val data: ByteArray?)

    private fun parse(d: ByteArray): List<Field>? {
        val out = ArrayList<Field>()
        var i = 0
        fun varint(): Long? {
            var r = 0L; var shift = 0
            while (i < d.size && shift < 64) {
                val b = d[i++].toInt() and 0xFF
                r = r or ((b and 0x7F).toLong() shl shift)
                if (b and 0x80 == 0) return r
                shift += 7
            }
            return null
        }
        while (i < d.size) {
            val key = varint() ?: return null
            val num = (key ushr 3).toInt()
            if (num <= 0) return null
            when ((key and 7).toInt()) {
                0 -> out.add(Field(num, 0, varint() ?: return null, null))
                1 -> { if (i + 8 > d.size) return null; var v = 0L; for (k in 0 until 8) v = v or ((d[i + k].toLong() and 0xFF) shl (8 * k)); i += 8; out.add(Field(num, 1, v, null)) }
                2 -> { val n = varint() ?: return null; if (n < 0 || n > d.size - i) return null; out.add(Field(num, 2, 0, d.copyOfRange(i, i + n.toInt()))); i += n.toInt() }
                5 -> { if (i + 4 > d.size) return null; var v = 0L; for (k in 0 until 4) v = v or ((d[i + k].toLong() and 0xFF) shl (8 * k)); i += 4; out.add(Field(num, 5, v, null)) }
                else -> return null
            }
        }
        return out
    }

    class Item(
        val raw: ByteArray,
        val uidMost: Long, val uidLeast: Long,
        val typeName: String?, val typeKey: Long?, val format: Long?,
        val size: Long, val modified: Long,
    )

    sealed class Response {
        class List(val status: Long?, val sessionId: Long?, val items: kotlin.collections.List<Item>) : Response()
        class Pull(val result: Long?, val transport: Long?, val handle: Long?, val error: Long?) : Response()
        class Other(val field: Int) : Response()
    }

    private fun item(raw: ByteArray): Item? {
        val f = parse(raw) ?: return null
        var most = 0L; var least = 0L; var name: String? = null; var key: Long? = null; var fmt: Long? = null
        var size = 0L; var mod = 0L
        for (x in f) when (x.num) {
            1 -> x.data?.let { u -> parse(u)?.forEach { if (it.num == 1) most = it.value else if (it.num == 2) least = it.value } }
            2 -> x.data?.let { t -> parse(t)?.forEach {
                when (it.num) { 1 -> fmt = it.value; 2 -> name = it.data?.toString(Charsets.UTF_8); 3 -> key = it.value }
            } }
            3 -> size = x.value
            7 -> mod = x.value and 0xFFFFFFFFL
        }
        return Item(raw, most, least, name, key, fmt, size, mod)
    }

    /** Decodes a complete 5044 payload; null when it is not a FileAccess answer. */
    fun decode(smart: ByteArray): Response? {
        val top = parse(smart) ?: return null
        val svc = top.lastOrNull { it.num == SMART_FILE_ACCESS }?.data ?: return null
        val first = parse(svc)?.firstOrNull() ?: return null
        val body = first.data ?: return null
        val f = parse(body) ?: return null
        return when (first.num) {
            10 -> {
                var status: Long? = null; var session: Long? = null
                val items = ArrayList<Item>()
                for (x in f) when (x.num) {
                    1 -> status = x.value
                    2 -> session = x.value and 0xFFFFFFFFL
                    4 -> x.data?.let { d -> item(d)?.let { items.add(it) } }
                }
                Response.List(status, session, items)
            }
            2 -> {
                var result: Long? = null; var transport: Long? = null; var handle: Long? = null; var err: Long? = null
                for (x in f) when (x.num) {
                    1 -> result = x.value and 0xFFFFFFFFL
                    2 -> transport = x.value and 0xFFFFFFFFL
                    3 -> handle = x.value and 0xFFFFFFFFL
                    5 -> err = x.value
                }
                Response.Pull(result, transport, handle, err)
            }
            else -> Response.Other(first.num)
        }
    }
}
