// Copyright (C) 2026 breizhvenum. Licensed under the GNU GPL v3 (see LICENSE).
// Part of rom1rv, derived from the Sommet project by skinnie (https://github.com/skinnie/sommet), also GPL v3.
import React, { useEffect, useRef, useState } from 'react';
import { WebView } from 'react-native-webview';
import Svg, { Path, Circle } from 'react-native-svg';
import { View, Text, ActivityIndicator, StyleSheet, TouchableOpacity, TextInput, ToastAndroid } from 'react-native';
import RNFS from 'react-native-fs';
import { useV3Theme } from '../theme/v3';
import { readSmlPoints, analyseSession, fetchMeteoVent, SpeedStats } from '../services/SpeedAnalysis';
import { base64ToBytes, fitToPoints, gpxToPoints, fitHeartRate, gpxHeartRate } from '../services/FitParser';
import { shareFile, saveToDownloads } from '../native/AmbitUsbModule';
import { captureTrack, buildCaptureHtml } from '../services/CaptureImage';
import { isFrench as __isFr } from '../i18n';
function L(fr: string, en: string): string { return __isFr ? fr : en; } // hoisted: safe to use at module level

// Stats of a session under the map, computed from the move's SML (rom1rv Speed method) - speeds in knots. Wind comes from the track, then from Open-Meteo
// when reachable (the figures are recomputed with it). No wind inversion / alpha verification here.

const cache = new Map<string, SpeedStats>();
const VMAX_DEFAULT = 40.0;   // kts - the Vmax ceiling, always shown as 0.0
const keyOf = (path: string, vmaxOn: boolean, vmaxKts: number, dopplerOn = true) =>
  path + (!vmaxOn ? '|novmax' : (vmaxKts === VMAX_DEFAULT ? '' : `|v${vmaxKts.toFixed(1)}`)) + (dopplerOn ? '' : '|nodop');

// The result is also kept on the phone (reading the SML takes ~5 s, so it is done once per activity).
// Bump the version when the calculation changes so old figures are not shown.
const STORE_PREFIX = 'speedstats_v5:';
function store(): any { try { return require('@react-native-async-storage/async-storage').default; } catch (e) { return null; } }
async function loadStored(path: string): Promise<SpeedStats | null> {
  try { const st = store(); if (!st) return null; const v = await st.getItem(STORE_PREFIX + path); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
async function saveStored(path: string, r: SpeedStats): Promise<void> {
  try { const st = store(); if (st) await st.setItem(STORE_PREFIX + path, JSON.stringify(r)); } catch (e) { /* not kept: recomputed next time */ }
}

const kts = (v: number | null | undefined, d = 2) => (v !== null && v !== undefined && v > 0 ? v.toFixed(d) : '--');
const hms = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
};
const CARD = L('N,NNE,NE,ENE,E,ESE,SE,SSE,S,SSO,SO,OSO,O,ONO,NO,NNO', 'N,NNE,NE,ENE,E,ESE,SE,SSE,S,SSW,SW,WSW,W,WNW,NW,NNW').split(',');
const card = (deg: number | null) => deg === null ? '--' : `${CARD[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16]} (${Math.round(deg)}°)`;

export default function SpeedStatsPanel({ smlPath, onFailed, title, onShowRange }: { smlPath: string; onFailed: () => void; title?: string; onShowRange?: (parts: [number, number][][] | null, labels?: string[]) => void }) {
  const theme = useV3Theme();
  // The acceleration filter (1.8) is always on. The Vmax filter ("filter an aberrant Vmax", ceiling in kts,
  // format 0.0, default 40.0) is ALWAYS on when an activity opens; the box / value only change the current
  // view (not remembered), so the default result is the filtered one.
  const [vmaxOn, setVmaxOn] = useState(true);
  const [vmaxKts, setVmaxKts] = useState(VMAX_DEFAULT);          // applied value
  const [vmaxTxt, setVmaxTxt] = useState(VMAX_DEFAULT.toFixed(1)); // what is being typed
  // Doppler (the watch's own speed) is ticked by default; unticked = positions only. Not remembered between activities.
  const [dopplerOn, setDopplerOn] = useState(true);
  const isFit = /\.fit$/i.test(smlPath);
  const isGpx = /\.gpx$/i.test(smlPath);
  const dopplerCapable = isFit || isGpx;
  const k = keyOf(smlPath, vmaxOn, vmaxKts, dopplerOn);
  const [stats, setStats] = useState<SpeedStats | null>(cache.get(keyOf(smlPath, true, VMAX_DEFAULT, true)) ?? null);
  // The result says the file has no Doppler speed at all: the box is greyed and unticked, speeds come from the positions.
  const noDoppler = !!(stats && stats.dopplerAvailable === false);
  const [busy, setBusy] = useState(false);
  const [meteo, setMeteo] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  function toggleFilters() { setVmaxOn(v => !v); }
  function applyVmaxTxt() {
    const n = parseFloat(vmaxTxt.replace(',', '.'));
    const v = isFinite(n) ? Math.min(100, Math.max(20, n)) : VMAX_DEFAULT;
    setVmaxKts(Math.round(v * 10) / 10); setVmaxTxt((Math.round(v * 10) / 10).toFixed(1));
  }
  // A new activity (new smlPath) always starts with the Vmax filter on, at 40.0.
  useEffect(() => { setVmaxOn(true); setVmaxKts(VMAX_DEFAULT); setVmaxTxt(VMAX_DEFAULT.toFixed(1)); setDopplerOn(true); }, [smlPath]);
  useEffect(() => {
    setStats(cache.get(k) ?? null); setMeteo(''); setBusy(false);
    if (cache.has(k)) return;
    loadStored(k).then(r => {
      if (r && alive.current && !cache.has(k)) { cache.set(k, r); setStats(r); setMeteo(L('résultat enregistré', 'saved result')); }
    });
  }, [smlPath, vmaxOn, vmaxKts, dopplerOn]);

  async function readRaw(): Promise<{ raw: any[]; hr: { avg: number; max: number } | null }> {
    if (isFit) {
      const bytes = base64ToBytes(await RNFS.readFile(smlPath, 'base64'));
      return { raw: fitToPoints(bytes), hr: fitHeartRate(bytes) };
    }
    if (isGpx) {
      const xml = await RNFS.readFile(smlPath, 'utf8');
      return { raw: gpxToPoints(xml), hr: gpxHeartRate(xml) };
    }
    return { raw: readSmlPoints(await RNFS.readFile(smlPath, 'utf8')), hr: null };
  }

  // Tap a tile (V100m...): the stretch where that result was made is drawn on the map. Tap again to clear.
  // The 5 x 10 s tile draws its 5 stretches, numbered, and lists them below; a row isolates one stretch.
  const [shown, setShown] = useState<string | null>(null);
  const [only, setOnly] = useState<number | null>(null);
  const rawCache = useRef<{ path: string; raw: any[] } | null>(null);
  useEffect(() => { setShown(null); setOnly(null); if (onShowRange) onShowRange(null); }, [smlPath, vmaxOn, vmaxKts, dopplerOn]);
  async function showOnMap(key: string, pick: number | null = null, keep = false) {
    if (!onShowRange || !stats) return;
    if (pick === null && !keep && shown === key) { setShown(null); setOnly(null); onShowRange(null); return; }
    const ranges = (stats.ranges && stats.ranges[key]) || [];
    if (!ranges.length) { ToastAndroid.show(L('Position indisponible pour ce résultat', 'Position not available for this result'), ToastAndroid.SHORT); return; }
    try {
      if (!rawCache.current || rawCache.current.path !== smlPath) rawCache.current = { path: smlPath, raw: (await readRaw()).raw };
      const pts = rawCache.current.raw.filter(p => isFinite(p.lat) && isFinite(p.lon) && isFinite(p.time));
      const parts: [number, number][][] = [];
      const labels: string[] = [];
      ranges.forEach((r, idx) => {
        if (pick !== null && idx !== pick) return;
        let c = pts.filter(p => p.time >= r.tStart - 500 && p.time <= r.tEnd + 500).map(p => [p.lat, p.lon] as [number, number]);
        if (c.length === 0 && pts.length) {   // no point inside the window: nearest one
          let b = pts[0]; for (const p of pts) if (Math.abs(p.time - r.tStart) < Math.abs(b.time - r.tStart)) b = p;
          c = [[b.lat, b.lon]];
        }
        if (c.length) { parts.push(c); labels.push(String(idx + 1)); }
      });
      if (!alive.current) return;
      if (!parts.length) { ToastAndroid.show(L('Position indisponible pour ce résultat', 'Position not available for this result'), ToastAndroid.SHORT); return; }
      setShown(key); setOnly(pick);
      onShowRange(parts, key === 'top5x10s' ? labels : undefined);
    } catch (e) { ToastAndroid.show(L('Impossible de lire la trace', 'Could not read the track'), ToastAndroid.SHORT); }
  }

  // Capture image of the session (no heart rate): built in a hidden WebView, then shared as a PNG.
  const [capHtml, setCapHtml] = useState<string | null>(null);
  const [capBusy, setCapBusy] = useState(false);
  async function startCapture() {
    if (capBusy || !stats) return;
    setCapBusy(true);
    try {
      const { raw } = await readRaw();
      // full figures (Alpha 250 included), same settings as the view
      const full = analyseSession(raw, stats.windDir, false, dopplerCapable && dopplerOn, vmaxOn ? vmaxKts : null) || stats;
      const html = buildCaptureHtml(full, captureTrack(raw), title || '');
      if (alive.current) setCapHtml(html);
      setTimeout(() => { if (alive.current) { setCapHtml(null); setCapBusy(false); } }, 30000);   // safety net
    } catch (e) { if (alive.current) { setCapBusy(false); setCapHtml(null); } }
  }
  async function onCaptureMsg(msg: string) {
    setCapHtml(null);
    try {
      if (msg.startsWith('PNG:')) {
        const d = new Date(stats ? stats.date : Date.now());
        const p2 = (n: number) => String(n).padStart(2, '0');
        const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`;
        const fileName = `rom1rv_speed_${stamp}.png`;
        const path = `${RNFS.CachesDirectoryPath}/${fileName}`;
        await RNFS.writeFile(path, msg.slice(4), 'base64');
        // kept in the phone's Downloads folder, then the share sheet opens
        try { await saveToDownloads(path, fileName, 'image/png'); ToastAndroid.show(L(`Image enregistrée dans Téléchargements : ${fileName}`, `Image saved to Downloads: ${fileName}`), ToastAndroid.LONG); } catch (e) { /* share anyway */ }
        await shareFile(path, 'image/png');
      }
    } catch (e) { /* share cancelled or failed: nothing else to do */ }
    if (alive.current) setCapBusy(false);
  }

  // Nothing is computed when the activity opens (it is slow on a phone): the button starts it.
  function compute() {
    if (busy) return;
    setBusy(true);
    // let "please wait..." draw first: the computation below is synchronous
    setTimeout(async () => {
      try {
        const T0 = Date.now();
        const { raw, hr } = await readRaw();
        const T1 = Date.now();
        // wind of the day first (5 s at most), so the alpha is computed only once
        const m = await Promise.race([fetchMeteoVent(raw), new Promise<null>(r => setTimeout(() => r(null), 5000))]);
        const T2 = Date.now();
        if (!alive.current) return;
        const res = analyseSession(raw, m ? m.dir : null, true, dopplerCapable && dopplerOn, vmaxOn ? vmaxKts : null);   // FIT: Doppler ticked by default; SML keeps positions only
        if (!res) { setBusy(false); onFailed(); return; }
        const T3 = Date.now();
        res.hrAvg = hr ? hr.avg : null; res.hrMax = hr ? hr.max : null;
        const secs = (a: number, b: number) => ((b - a) / 1000).toFixed(1);
        const timing = L(` · lecture ${secs(T0, T1)} s, météo ${secs(T1, T2)} s, calcul ${secs(T2, T3)} s`, ` · reading ${secs(T0, T1)} s, weather ${secs(T1, T2)} s, computing ${secs(T2, T3)} s`);
        cache.set(k, res);
        saveStored(k, res);
        setStats(res); setBusy(false);
        setMeteo((m ? L(`météo ${card(m.dir)}, ${Math.round(m.vitesse / 1.852)} kts`, `weather ${card(m.dir)}, ${Math.round(m.vitesse / 1.852)} kts`) : L('météo indisponible', 'weather unavailable')) + timing);
      } catch (e) {
        if (alive.current) { setBusy(false); onFailed(); }
      }
    }, 80);
  }

  const s = StyleSheet.create({
    wrap: { padding: 12 },
    card: { backgroundColor: theme.card, borderRadius: 14, borderWidth: 1, borderColor: theme.border, padding: 12, marginBottom: 12 },
    h: { color: theme.mutedText, fontSize: 12, fontWeight: '700', letterSpacing: 0.6, textTransform: 'uppercase', marginBottom: 8 },
    grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -4 },
    tile: { width: '50%', padding: 4 },
    tileIn: { backgroundColor: theme.cardNested, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 10 },
    label: { color: theme.mutedText, fontSize: 12 },
    value: { color: theme.text, fontSize: 22, fontWeight: '700' },
    big: { color: theme.primary },
    sub: { color: theme.mutedText, fontSize: 11, marginTop: 1 },
    note: { color: theme.mutedText, fontSize: 12, marginTop: 6 },
  });
  const Tile = ({ label, value, unit, big, sub, rk }: { label: string; value: string; unit?: string; big?: boolean; sub?: string; rk?: string }) => {
    const can = !!rk && !!onShowRange && value !== '--';
    const on = can && shown === rk;
    const body = (
      <View style={[s.tileIn, on && { borderWidth: 2, borderColor: '#ff6a00' }]}>
        <Text style={s.label}>{label}{can ? (on ? '  ◉' : '  ⌖') : ''}</Text>
        <Text style={[s.value, big && s.big]}>{value}{unit && value !== '--' ? <Text style={s.label}> {unit}</Text> : null}</Text>
        {!!sub && <Text style={s.sub}>{sub}</Text>}
      </View>
    );
    return <View style={s.tile}>{can ? <TouchableOpacity activeOpacity={0.7} onPress={() => showOnMap(rk!)}>{body}</TouchableOpacity> : body}</View>;
  };

  const FilterBox = (
    <View style={{ marginTop: 12, paddingHorizontal: 4 }}>
      <TouchableOpacity onPress={toggleFilters} activeOpacity={0.7} style={{ flexDirection: 'row', alignItems: 'center' }}>
        <View style={{ width: 22, height: 22, borderRadius: 5, borderWidth: 2, borderColor: theme.primary, alignItems: 'center', justifyContent: 'center', backgroundColor: vmaxOn ? theme.primary : 'transparent' }}>
          {vmaxOn ? <Text style={{ color: '#fff', fontWeight: '800', lineHeight: 18 }}>✓</Text> : null}
        </View>
        <Text style={{ color: theme.text, fontSize: 13, marginLeft: 10, flexShrink: 1 }}>{L('Filtrer une Vmax aberrante', 'Filter an outlier Vmax')}</Text>
      </TouchableOpacity>
      {/* Last line: "Plafond à [40.0] kts", all on one row, lined up under the label (22 box + 10 gap) */}
      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8, marginLeft: 32 }}>
        <Text style={{ color: theme.text, fontSize: 13 }}>{L('avec un plafond à', 'with a ceiling of')}</Text>
        <TextInput
          value={vmaxTxt} onChangeText={setVmaxTxt} onBlur={applyVmaxTxt} onSubmitEditing={applyVmaxTxt}
          editable={vmaxOn} keyboardType="decimal-pad" selectTextOnFocus maxLength={5}
          style={{ marginLeft: 8, width: 62, paddingVertical: 4, paddingHorizontal: 8, borderRadius: 8, borderWidth: 1, borderColor: theme.border,
            color: vmaxOn ? theme.text : theme.mutedText, textAlign: 'center', fontSize: 14, opacity: vmaxOn ? 1 : 0.5 }} />
        <Text style={{ color: theme.text, fontSize: 13, marginLeft: 6 }}>kts</Text>
      </View>
      {dopplerCapable ? (
        <TouchableOpacity onPress={() => { if (!noDoppler) setDopplerOn(v => !v); }} disabled={noDoppler} activeOpacity={0.7} style={{ flexDirection: 'row', alignItems: 'center', marginTop: 12, opacity: noDoppler ? 0.4 : 1 }}>
          <View style={{ width: 22, height: 22, borderRadius: 5, borderWidth: 2, borderColor: theme.primary, alignItems: 'center', justifyContent: 'center', backgroundColor: (dopplerOn && !noDoppler) ? theme.primary : 'transparent' }}>
            {(dopplerOn && !noDoppler) ? <Text style={{ color: '#fff', fontWeight: '800', lineHeight: 18 }}>✓</Text> : null}
          </View>
          <Text style={{ color: theme.text, fontSize: 13, marginLeft: 10, flexShrink: 1 }}>Doppler</Text>
        </TouchableOpacity>
      ) : null}
      {dopplerCapable && stats && (noDoppler || (dopplerOn && !stats.useDoppler)) ? (
        <Text style={{ color: theme.mutedText, fontSize: 12, marginTop: 6, marginLeft: 32 }}>{L('Pas de Doppler dans ce fichier : vitesses calculées à partir des positions.', 'No Doppler in this file: speeds computed from the positions.')}</Text>
      ) : null}
    </View>
  );

  if (!stats) {
    return (
      <View style={[s.wrap, { alignItems: 'center', paddingVertical: 24 }]}>
        <TouchableOpacity onPress={compute} disabled={busy} activeOpacity={0.8}
          style={{ backgroundColor: theme.primary, borderRadius: 12, paddingVertical: 14, paddingHorizontal: 20, opacity: busy ? 0.7 : 1 }}>
          {busy
            ? <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <ActivityIndicator color="#fff" />
                <Text style={{ color: '#fff', fontWeight: '700', marginLeft: 10 }}>(please wait...)</Text>
              </View>
            : <Text style={{ color: '#fff', fontWeight: '700', textAlign: 'center' }}>{L('Calculer les statistiques by rom1rv Speed', 'Compute the statistics by rom1rv Speed')}</Text>}
        </TouchableOpacity>
        {FilterBox}
      </View>
    );
  }
  const d = new Date(stats.date);
  const date = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  return (
    <View style={s.wrap}>
      <View style={s.card}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' }}>
          <Text style={s.h}>Speed · {date}</Text>
          <TouchableOpacity onPress={startCapture} disabled={capBusy} hitSlop={{ top: 10, bottom: 10, left: 12, right: 6 }} activeOpacity={0.6} style={{ marginTop: -2, opacity: capBusy ? 0.4 : 0.85 }}>
            {capBusy
              ? <ActivityIndicator size="small" color={theme.mutedText} />
              : <Svg width={20} height={20} viewBox="0 0 24 24">
                  <Path d="M4 8h3l1.6-2.2h6.8L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" fill="none" stroke={theme.mutedText} strokeWidth={1.8} strokeLinejoin="round" />
                  <Circle cx={12} cy={13.2} r={3.4} fill="none" stroke={theme.mutedText} strokeWidth={1.8} />
                </Svg>}
          </TouchableOpacity>
        </View>
        <View style={s.grid}>
          <Tile label={L("Distance totale", "Total distance")} value={(stats.distanceM / 1000).toFixed(2)} unit="km" />
          <Tile label="Vmax" value={kts(stats.vmax)} rk="vmax" unit="kts" big />
          <Tile label="V10s" value={kts(stats.v10s)} rk="v10s" unit="kts" big />
          <Tile label={L("Top 5 × 10s", "Top 5 × 10s")} value={kts(stats.top5x10s)} unit="kts" big rk="top5x10s" />
          {shown === 'top5x10s' && stats.ranges.top5x10s && stats.ranges.top5x10s.length > 0 ? (
          <View style={{ width: '100%', paddingHorizontal: 4, paddingTop: 4, paddingBottom: 4 }}>
            <Text style={[s.label, { marginBottom: 4 }]}>{L('Détail des 5 × 10 s (touche une ligne pour la voir seule)', 'The 5 × 10 s in detail (tap a row to see it alone)')}</Text>
            {stats.ranges.top5x10s.map((r, idx) => {
              const d0 = new Date(r.tStart), p2 = (n: number) => String(n).padStart(2, '0');
              const COL = ['#ff6a00', '#e6194b', '#9b30ff', '#00a86b', '#0070ff'][idx % 5];
              return (
                <TouchableOpacity key={idx} activeOpacity={0.7} onPress={() => showOnMap('top5x10s', only === idx ? null : idx, true)}
                  style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 6, paddingHorizontal: 8, marginBottom: 4, borderRadius: 8, backgroundColor: theme.cardNested, borderWidth: only === idx ? 2 : 0, borderColor: COL }}>
                  <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: COL, alignItems: 'center', justifyContent: 'center' }}>
                    <Text style={{ color: '#fff', fontWeight: '800', fontSize: 12 }}>{idx + 1}</Text>
                  </View>
                  <Text style={{ color: theme.text, fontSize: 16, fontWeight: '700', marginLeft: 10 }}>{r.speed !== undefined ? r.speed.toFixed(2) : '--'} <Text style={s.label}>kts</Text></Text>
                  <Text style={[s.label, { marginLeft: 'auto' }]}>{`${p2(d0.getHours())}:${p2(d0.getMinutes())}:${p2(d0.getSeconds())}`}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        ) : null}
          <Tile label="V100m" value={kts(stats.v100m)} rk="v100m" unit="kts" />
          <Tile label="V500m" value={kts(stats.v500m)} rk="v500m" unit="kts" />
          <Tile label="V1000m" value={kts(stats.v1000m)} rk="v1000m" unit="kts" />
          <Tile label={L("V1852m (1 mille)", "V1852m (1 nautical mile)")} value={kts(stats.v1852m)} unit="kts" rk="v1852m" />
          <Tile label="V10km" value={kts(stats.v10000m)} rk="v10000m" unit="kts" />
          <Tile label="Alpha 500" value={kts(stats.a500)} rk="a500" unit="kts" big />
          {stats.hrAvg ? <Tile label={L("♥ FC moyenne", "♥ Avg HR")} value={String(stats.hrAvg)} unit="bpm" /> : null}
          {stats.hrMax ? <Tile label={L("♥ FC max", "♥ Max HR")} value={String(stats.hrMax)} unit="bpm" /> : null}
        </View>
        {onShowRange ? <Text style={s.note}>{L('⌖ Touche une vitesse pour voir où elle a été réalisée sur la carte.', '⌖ Tap a speed to see where it was made on the map.')}</Text> : null}
        <Text style={s.note}>{L('Vent : ', 'Wind: ')}{stats.windSource || '--'}{meteo ? ` · ${meteo}` : ''}{!vmaxOn ? L(' · Vmax non filtrée', ' · Vmax not filtered') : (vmaxKts !== VMAX_DEFAULT ? L(` · plafond ${vmaxKts.toFixed(1)} kts`, ` · ceiling ${vmaxKts.toFixed(1)} kts`) : '')}</Text>
        {FilterBox}
      </View>
      {capHtml ? (
        <View pointerEvents="none" style={{ position: 'absolute', width: 4, height: 4, opacity: 0, overflow: 'hidden' }}>
          <WebView originWhitelist={['*']} source={{ html: capHtml, baseUrl: 'https://www.windsurf77.fr/ambitrom1rv/' }} javaScriptEnabled
            onMessage={e => onCaptureMsg(e.nativeEvent.data)} onError={() => { setCapHtml(null); setCapBusy(false); }}
            style={{ width: 4, height: 4 }} />
        </View>
      ) : null}
    </View>
  );
}
