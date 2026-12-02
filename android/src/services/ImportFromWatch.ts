// Copyright (C) 2026 breizhvenum. Licensed under the GNU GPL v3 (see LICENSE).
import { mtpList, mtpCopy, mtpClose } from '../native/GarminMtp';
import { importFitFromPath } from './ImportFit';
import * as Garmin from '../native/GarminModule';
import * as Ble from '../native/GarminBle';
import { isFrench as __isFr } from '../i18n';
function L(fr: string, en: string): string { return __isFr ? fr : en; } // hoisted: safe at module level

const SEEN_KEY = 'garmin_mtp_seen_v1';
function store(): any { try { return require('@react-native-async-storage/async-storage').default; } catch (e) { return null; } }
async function loadSeen(): Promise<string[]> {
  try { const st = store(); const v = st ? await st.getItem(SEEN_KEY) : null; return v ? JSON.parse(v) : []; } catch (e) { return []; }
}
async function saveSeen(names: string[]): Promise<void> {
  try { const st = store(); if (st) await st.setItem(SEEN_KEY, JSON.stringify(names.slice(-500))); } catch (e) { /* not kept: files are re-checked next time */ }
}

// Every native step gets a time limit: a USB call that blocks on the watch must end in a message that says
// WHERE it blocked, not in an endless spinner.
let lastStep = '';
function step<T>(label: string, ms: number, p: Promise<T>): Promise<T> {
  lastStep = label;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(L(`${label} : pas de réponse de la montre après ${Math.round(ms / 1000)} s`, `${label}: no answer from the watch after ${Math.round(ms / 1000)} s`))), ms);
    p.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
  });
}
const quiet = (p: Promise<any>) => Promise.race([p.catch(() => {}), new Promise(r => setTimeout(r, 3000))]);   // never wait forever when closing

export interface WatchImportResult { onWatch: number; imported: number; exists: number; deleted: number; failed: number; skipped: number; more?: boolean }   // more: older activities remain on the watch

async function importFiles(
  names: string[], copy: (i: number) => Promise<string>, res: WatchImportResult,
): Promise<void> {
  res.onWatch = names.length;
  const seen = await loadSeen();
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (seen.includes(name)) { res.skipped++; continue; }
    try {
      const path = await copy(i);
      const r = await importFitFromPath(path);
      if (r.status === 'imported') res.imported++; else if (r.status === 'exists') res.exists++; else res.deleted++;
      seen.push(name); 
    } catch (e) { res.failed++; } 
  }
  await saveSeen(seen);
}


const BLE_DEVICE_KEY = 'garmin_ble_device_v1';
export interface BleWatch { address: string; name: string }
export async function getSavedBleWatch(): Promise<BleWatch | null> {
  try { const st = store(); const v = st ? await st.getItem(BLE_DEVICE_KEY) : null; return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
export async function saveBleWatch(w: BleWatch | null): Promise<void> {
  try { const st = store(); if (!st) return; if (w) await st.setItem(BLE_DEVICE_KEY, JSON.stringify(w)); else await st.removeItem(BLE_DEVICE_KEY); } catch (e) { /* not kept: the watch is searched again next time */ }
}
/** Garmin watches the phone can see right now (paired ones first). */
let lastBleScan: Ble.BleCandidate[] = [];
/** Every named Bluetooth device seen by the last scan (Garmin first, then paired ones): lets the user pick the watch by hand. */
export function getLastBleDevices(): BleWatch[] {
  return [...lastBleScan].sort((a, b) => (Number(b.garmin) - Number(a.garmin)) || (Number(b.bonded) - Number(a.bonded)) || a.name.localeCompare(b.name))
    .filter(c => c.name).map(c => ({ address: c.address, name: c.name }));
}

export async function findBleWatches(): Promise<BleWatch[]> {
  const list = await step('scanBluetooth', 20000, Ble.bleScan(8000));
  lastBleScan = list;
  const pool = list.filter(c => c.garmin);   // Garmin watches only: never speakers, cars...
  pool.sort((a, b) => Number(b.bonded) - Number(a.bonded));
  return pool.map(c => ({ address: c.address, name: c.name || c.address }));
}

/** Same import as the cable, over Bluetooth LE. Read-only: nothing is written to the watch. */
export async function importFromBluetooth(address: string, limit = 10): Promise<WatchImportResult> {
  const res: WatchImportResult = { onWatch: 0, imported: 0, exists: 0, deleted: 0, failed: 0, skipped: 0 };
  lastStep = '';
  try {
    await step('connexion Bluetooth', 90000, Ble.bleConnect(address));
    const all = await step('liste des activités', 60000, Ble.bleList());
    const files = limit > 0 ? all.slice(0, limit) : all;
    res.more = limit > 0 && all.length > limit;
    await importFiles(files.map(f => f.name), i => step('téléchargement', 120000, Ble.bleDownload(files[i].index, files[i].name)), res);
    if (all.length === 0) throw new Error(L('Aucune activité trouvée sur la montre.', 'No activity found on the watch.'));
  } catch (e: any) {
    throw new Error(`${e?.message ?? e} [${L('étape', 'step')}: ${lastStep || '-'}]`);
  } finally {
    await quiet(Ble.bleDisconnect());
  }
  return res;
}

async function importFromMassStorage(limit: number): Promise<WatchImportResult> {
  const res: WatchImportResult = { onWatch: 0, imported: 0, exists: 0, deleted: 0, failed: 0, skipped: 0 };
  try {
    await step('connect (USB)', 180000, Garmin.connect());
    const listed = await step('listFitFiles', 30000, Garmin.listFitFiles(limit + 1));   // one extra: tells whether more remain
    const files = listed.slice(0, limit);
    res.more = listed.length > limit;
    await importFiles(files.map(f => f.name), i => step('copyFitToCache', 30000, Garmin.copyFitToCache(files[i].volumeIndex, files[i].name)), res);
    if (files.length === 0) {
      throw new Error(L('Aucun fichier .fit trouvé dans GARMIN/Activity de la montre.', 'No .fit file found in the watch\'s GARMIN/Activity folder.'));
    }
  } finally {
    await quiet(Garmin.disconnect());
  }
  return res;
}

async function importFromMtp(limit: number): Promise<WatchImportResult> {
  const res: WatchImportResult = { onWatch: 0, imported: 0, exists: 0, deleted: 0, failed: 0, skipped: 0 };
  
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const listed = await step('mtpList', 45000, mtpList(limit + 1));   // one extra: tells whether more remain
      const files = listed.slice(0, limit);
      res.more = listed.length > limit;
      await importFiles(files.map(f => f.name), i => step('mtpCopy', 30000, mtpCopy(files[i].handle, files[i].name)), res);
      return res;
    } catch (e: any) {
      console.log(`MTP attempt ${attempt} failed:`, e.message);
      if (attempt < 3) {
        await new Promise(resolve => setTimeout(resolve, 2000));
      } else {
        throw e;
      }
    } finally {
      await quiet(mtpClose());
    }
  }
  return res;
}

async function importFromWatchInner(limit: number): Promise<WatchImportResult> {
  let mode = 'other';
  try {
    mode = await Garmin.usbMode();
  } catch (e) {
    // Si usbMode échoue, on ne sait pas, on fera le fallback classique
  }

  if (mode === 'mass') {
    return await importFromMassStorage(limit);
  } else {
    try {
      return await importFromMtp(limit);
    } catch (e) {
      console.log("MTP import failed, falling back to Mass Storage:", e);
      return await importFromMassStorage(limit);
    }
  }
}
export async function importFromWatch(limit = 10): Promise<WatchImportResult> {
  lastStep = '';
  try {
    return await importFromWatchInner(limit);
  } catch (e: any) {
    let info = '';
    try { info = await step('usbInfo', 3000, Garmin.usbInfo()); } catch (e2) { info = '?'; }
    let mode = '?';
    try { mode = await step('usbMode', 3000, Garmin.usbMode()); } catch (e2) { /* keep ? */ }
    throw new Error(`${e?.message ?? e} [${L('étape', 'step')}: ${lastStep || '-'}; mode: ${mode}; USB: ${info}]`);
  }
}
