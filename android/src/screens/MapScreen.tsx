import React, { useEffect, useLayoutEffect, useMemo, useState, useRef } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, Alert, TouchableOpacity, Linking, ScrollView, Modal, useWindowDimensions, PanResponder } from 'react-native';
import { shareFile, saveToDownloads } from '../native/AmbitUsbModule';
import { getBdvAccount, fetchBdvSupports, uploadSessionToBdv, BdvSupport } from '../services/ApiBaseDeVitesse';
import { convertSmlFileToGpx } from '../services/SmlToGpx';
import { base64ToBytes, fitToGpx } from '../services/FitParser';
import { WebView, WebViewMessageEvent } from 'react-native-webview';
import { uploadFitToStrava, isAuthenticated as stravaIsAuthenticated } from '../services/ApiStrava';
import { getRunalyzeApiKey, uploadFitToRunalyze } from '../services/ApiRunalyze';
import { getIntervalsIcuCredentials, uploadFitToIntervalsIcu } from '../services/ApiIntervalsIcu';
import { pushGearToIntervals } from '../services/GearAutoAssign';
import { GearPicker } from '../components/GearPicker';
import { neighbors } from '../services/ActivityNav';
import { getAllGear, getActivityGears } from '../database/gearDb';
import { gearKindOf } from '../components/gearKinds';
import { getFitFile } from '../services/FitExport';
import { RouteProp, useNavigation, useRoute } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../App';
import RNFS from 'react-native-fs';
import { readGpxFile, smlPathForGpx } from '../services/GpxService';
import { requestSmlRegen } from '../services/SmlRegen';
import { loadSmlStatus } from '../services/SmlActivityNames';
import { parseTrackPoints, computeElevationStats, extractGpxMetadata, GpxMetadata, TrackPoint } from '../services/GpxParser';
import { t, fmtDate } from '../i18n';
import { useV3Theme } from '../theme/v3';
import { getMapProvider, setMapProvider, MapProvider } from '../services/MapProviderService';
import { mapTileLayersJs } from '../services/MapHtml';
import { TRACK_COLOR } from '../services/MapTile';
import { TILE_CACHE_DIR_URI, downloadRegion, DownloadRegionProgress } from '../services/TileCache';
import { LEAFLET_STYLE_TAG, LEAFLET_INJECT_JS } from '../services/leafletInline';
import { writeMapPage, mapWebViewFileProps } from '../services/mapWebView';
import { getCachedPois } from '../services/PoiService';
import Icon from '../components/ui/Icon';
import ActivityPanel from '../components/activity/ActivityPanel';
import SpeedStatsPanel from '../components/SpeedStatsPanel';
import { isFrench as __isFr } from '../i18n';
function L(fr: string, en: string): string { return __isFr ? fr : en; } // hoisted: safe to use at module level

type Route = RouteProp<RootStackParamList, 'Map'>;
type Nav   = NativeStackNavigationProp<RootStackParamList, 'Map'>;

// ─── Formatters ───────────────────────────────────────────────────────────────

function formatDurationMinSec(s: number) {
  if (isNaN(s) || s < 0) return '--:--';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const mStr = m.toString().padStart(2, '0');
  const sStr = sec.toString().padStart(2, '0');
  return h > 0 ? `${h}:${mStr}:${sStr}` : `${mStr}:${sStr}`;
}


function formatDist(m: number) {
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`;
}

// ─── Carte Leaflet ────────────────────────────────────────────────────────────

// Real, 2026-08-10 ("choose a better color for the route, one that remains visible but not
// aggressive, and the trace a bit more thicker") - was a hardcoded, unthemed bright red
// (#ff2200) with an unrelated hardcoded blue (#3498db) for the replay position marker.
// desktop's own MapView.qml draws its track in Theme.primary with a white halo underneath
// (same real fix TrackPreview.tsx's own header comment documents) - reused here for both
// the track and the replay marker instead of two more one-off hardcoded colors.
// Real, 2026-08-10 ("let's go for the offline maps solution") - leaflet.js/leaflet.css
// (+ its default marker images) are now vendored under android/app/src/main/assets/leaflet/
// instead of fetched from unpkg.com on every map load: a real offline map needs the map
// library itself available with no network, not just the tile images. WebView's baseUrl
// below (file:///android_asset/) is what makes both this file:// script/link tag AND
// leaflet.css's own relative `images/marker-*.png` references resolve correctly.
function buildLeafletHtml(provider: MapProvider, trackColor: string): string {
  return `<!DOCTYPE html>
<html><head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
  ${LEAFLET_STYLE_TAG}
  <!-- Leaflet INLINE (same fix as OfflineMapsScreen, 2026-09-24): injectedJavaScriptBeforeContentLoaded
       does not run before the page script on Android's Chromium WebView -> "L is not defined" ->
       blank activity map (seen again on the tablet 2026-09-28, main and branch alike). -->
  <script>${LEAFLET_INJECT_JS}</script>
  <style>* { margin:0; padding:0; } html,body,#map { width:100%; height:100%; }</style>
</head><body>
<div id="map"></div>
<script>
  var map = L.map('map', { zoomControl: false });

  ${mapTileLayersJs(provider, TILE_CACHE_DIR_URI)}

  // POI overlay — pins for the watch's cached waypoints (RN injects them after load via
  // window.showPois). Works offline: the POI list is already stored on-device.
  var poiLayer = L.layerGroup().addTo(map);
  window.showPois = function(list) {
    poiLayer.clearLayers();
    (list || []).forEach(function(p) {
      var icon = L.divIcon({ className: '',
        html: '<div style="width:16px;height:16px;background:#f39c12;border:2px solid #fff;border-radius:50% 50% 50% 0;transform:rotate(-45deg);box-shadow:0 1px 3px rgba(0,0,0,.4)"></div>',
        iconAnchor: [8, 16] });
      L.marker([p.lat, p.lon], { icon: icon }).bindPopup(p.name || 'POI').addTo(poiLayer);
    });
  };

  var line = null;
  var startMarker = null;
  var endMarker = null;

  var dot = function(color) {
    return L.divIcon({ className: '',
      html: '<div style="width:14px;height:14px;background:' + color +
            ';border:2px solid #fff;border-radius:50%;box-shadow:0 1px 3px rgba(0,0,0,.4)"></div>',
      iconAnchor: [7, 7] });
  };
  
  var playerIcon = L.divIcon({ className: '',
      html: '<div style="width:18px;height:18px;background:${trackColor};border:3px solid #fff;border-radius:50%;box-shadow:0 0 8px rgba(0,0,0,.6);"></div>',
      iconAnchor: [9, 9] });

  window.Replay = {
    state: {
      playing: false,
      speed: 1,
      currentVal: 0,
      maxVal: 0,
      mode: 'time',
      lastTime: 0,
      lastTick: 0,
    },
    points: [],
    marker: null,

    init: function(payload) {
      window.Replay.points = payload.points;
      window.Replay.state.mode = payload.mode;
      window.Replay.state.maxVal = payload.maxVal;
      window.Replay.state.currentVal = 0;
      window.Replay.state.playing = false;

      var lls = window.Replay.points.map(function(p){ return [p.lat, p.lon]; });
      
      if (line) map.removeLayer(line);
      if (startMarker) map.removeLayer(startMarker);
      if (endMarker) map.removeLayer(endMarker);
      if (window.Replay.marker) map.removeLayer(window.Replay.marker);

      if (lls.length > 0) {
        // The map sits in a fixed box laid out after the page loads, and Leaflet may have cached
        // its size as 0x0 before that; invalidateSize() is a no-op until the map has a view, so
        // give it a provisional one first, then re-measure, then fit. Without this the fit ran on
        // a 0x0 box: max zoom, tiles in one corner, no track (tablet, 2026-09-28, ~1 run in 3).
        if (!map._loaded) { window.__progMove = true; map.setView(lls[0], 13, { animate: false }); }
        window.__progMove = true;
        map.invalidateSize(false);
        line = L.polyline(lls, { color: '${trackColor}', weight: 1.75, opacity: 0.95 }).addTo(map);
        // Zone colours may have arrived first: keep the plain track hidden under them.
        if ((ovl.segs && ovl.segs.getLayers().length) || ovl.pending) line.setStyle({ opacity: 0 });
        startMarker = L.marker(lls[0], { icon: dot('#2ecc71') }).addTo(map);
        endMarker = L.marker(lls[lls.length - 1], { icon: dot('#e74c3c') }).addTo(map);
        window.__progMove = true;
        map.fitBounds(line.getBounds(), { padding: [30, 30] });

        window.Replay.marker = L.marker(lls[0], { icon: playerIcon, zIndexOffset: 1000 }).addTo(map);
        if (ovl.pending) {
          var p = ovl.pending; ovl.pending = null;
          setTimeout(function() { window.ActivityOverlay.setColoured(p[0], p[1]); }, 0);
        }
      }
    },

    play: function(speed) {
      if (window.Replay.state.currentVal >= window.Replay.state.maxVal) {
        window.Replay.state.currentVal = 0;
      }
      window.Replay.state.speed = speed;
      window.Replay.state.playing = true;
      window.Replay.state.lastTime = Date.now();
      requestAnimationFrame(window.Replay.loop);
    },

    pause: function() {
      window.Replay.state.playing = false;
    },

    setSpeed: function(speed) {
      window.Replay.state.speed = speed;
    },

    seek: function(val) {
      window.Replay.state.currentVal = Math.max(0, Math.min(val, window.Replay.state.maxVal));
      window.Replay.renderCurrent();
    },

    loop: function() {
      if (!window.Replay.state.playing) return;
      
      var now = Date.now();
      var dt = (now - window.Replay.state.lastTime) / 1000;
      window.Replay.state.lastTime = now;
      
      window.Replay.state.currentVal += (dt * window.Replay.state.speed);
      
      if (window.Replay.state.currentVal >= window.Replay.state.maxVal) {
         window.Replay.state.currentVal = window.Replay.state.maxVal;
         window.Replay.renderCurrent();
         window.Replay.pause();
         window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'REPLAY_END' }));
         return;
      }
      
      window.Replay.renderCurrent();
      
      // Tick to RN (~10 FPS max)
      if (now - window.Replay.state.lastTick > 100) {
         window.Replay.state.lastTick = now;
         window.ReactNativeWebView.postMessage(JSON.stringify({ 
           type: 'REPLAY_TICK', 
           payload: { val: window.Replay.state.currentVal, dist: window.Replay.state.currentDist } 
         }));
      }
      
      requestAnimationFrame(window.Replay.loop);
    },

    renderCurrent: function() {
      var pts = window.Replay.points;
      if (pts.length < 2) return;
      
      var val = window.Replay.state.currentVal;
      var mode = window.Replay.state.mode;
      
      // Binary search
      var low = 0, high = pts.length - 1;
      while (low <= high) {
        var mid = (low + high) >> 1;
        var mVal = mode === 'time' ? pts[mid].t : pts[mid].d;
        if (mVal < val) low = mid + 1;
        else if (mVal > val) high = mid - 1;
        else { low = mid; break; }
      }
      
      var idx = Math.max(0, Math.min(low, pts.length - 1));
      
      var p1 = pts[idx > 0 ? idx - 1 : 0];
      var p2 = pts[idx];
      var v1 = mode === 'time' ? p1.t : p1.d;
      var v2 = mode === 'time' ? p2.t : p2.d;
      
      var ratio = (v2 > v1) ? (val - v1) / (v2 - v1) : 0;
      var lat = p1.lat + (p2.lat - p1.lat) * ratio;
      var lon = p1.lon + (p2.lon - p1.lon) * ratio;
      
      // Store currentDistance for RN
      window.Replay.state.currentDist = p1.d + (p2.d - p1.d) * ratio;
      
      var newPos = [lat, lon];
      window.Replay.marker.setLatLng(newPos);
      
      if (!map.getBounds().pad(-0.1).contains(newPos)) {
        window.__progMove = true;
        map.panTo(newPos, { animate: true, duration: 0.5 });
      }
    }
  };

  // Activity screen (André, 2026-09-27; desktop parity): zone-coloured route, the chart's cursor
  // dot, the stretch selected in the chart, fitting the map to it, and "the map moved" back to RN
  // so the chart can follow the part of the route on screen.
  // Nothing is drawn before the map has a view: Leaflet queues such layers and adds them in the
  // middle of the first fitBounds, before its renderer has bounds -> "reading 'min'" thrown out of
  // Replay.init (seen on the tablet 2026-09-28: no track, no markers). Colours that arrive early
  // wait in ovl.pending and are drawn right after Replay.init has fitted the track.
  var ovl = { segs: null, hl: null, cur: null, pending: null };
  window.ActivityOverlay = {
    setColoured: function(segs, casing) {
      if (!map._loaded) { ovl.pending = [segs, casing]; return; }
      if (!ovl.segs) ovl.segs = L.layerGroup().addTo(map);
      ovl.segs.clearLayers();
      if (line) line.setStyle({ opacity: segs && segs.length ? 0 : 0.95 });
      (segs || []).forEach(function(s) { L.polyline(s.coords, { color: casing, weight: 2.75, opacity: 0.9, interactive: false }).addTo(ovl.segs); });
      (segs || []).forEach(function(s) { L.polyline(s.coords, { color: s.color, weight: 1.6, opacity: 1, interactive: false }).addTo(ovl.segs); });
    },
    setCursor: function(p) {
      if (!map._loaded) return;
      if (ovl.cur) { map.removeLayer(ovl.cur); ovl.cur = null; }
      if (p) ovl.cur = L.circleMarker([p.lat, p.lon], { radius: 8, color: '#ffffff', weight: 3, fillColor: '#B5652F', fillOpacity: 1 }).addTo(map);
    },
    setHighlight: function(coords) {
      if (!map._loaded) return;
      if (ovl.hl) { map.removeLayer(ovl.hl); ovl.hl = null; }
      if (coords && coords.length > 1) { ovl.hl = L.polyline(coords, { color: '#1a1d22', opacity: 0.3, weight: 8, interactive: false }).addTo(map); ovl.hl.bringToBack(); }
    },
    // Best-speed stretch (V100m...): bright line(s) + a dot on a single point, then the view fits them.
    // parts = [ [[lat,lon],...], ... ]; null clears.
    setBest: function(parts, labels) {
      if (!map._loaded) return;
      if (ovl.best) { map.removeLayer(ovl.best); ovl.best = null; }
      if (!parts || !parts.length) return;
      var g = L.featureGroup(), all = [];
      var PAL = ['#ff6a00', '#e6194b', '#9b30ff', '#00a86b', '#0070ff'];
      parts.forEach(function(c, idx) {
        if (!c || !c.length) return;
        all = all.concat(c);
        var col = labels ? PAL[idx % PAL.length] : '#ff6a00';
        if (c.length > 1) {
          L.polyline(c, { color: '#ffffff', opacity: 0.95, weight: 10, interactive: false }).addTo(g);
          L.polyline(c, { color: col, opacity: 1, weight: 6, interactive: false }).addTo(g);
        } else {
          L.circleMarker(c[0], { radius: 9, color: '#ffffff', weight: 3, fillColor: col, fillOpacity: 1, interactive: false }).addTo(g);
        }
        if (labels && labels[idx]) {
          var mid = c[Math.floor(c.length / 2)];
          L.marker(mid, { interactive: false, icon: L.divIcon({ className: '', iconSize: [22, 22], iconAnchor: [11, 30],
            html: '<div style="width:22px;height:22px;border-radius:11px;background:' + col + ';color:#fff;font:700 13px/22px sans-serif;text-align:center;border:2px solid #fff">' + labels[idx] + '</div>' }) }).addTo(g);
        }
      });
      if (!all.length) return;
      ovl.best = g.addTo(map);
      window.__progMove = true;
      if (all.length > 1) map.fitBounds(L.latLngBounds(all), { padding: [40, 40], maxZoom: 18 });
      else map.setView(all[0], Math.max(map.getZoom(), 16));
    },
    fitCoords: function(coords) {
      if (!coords || coords.length < 2) return;
      window.__progMove = true;
      map.fitBounds(L.latLngBounds(coords), { padding: [24, 24] });
    },
    resetView: function() {
      if (!line) return;
      window.__progMove = true;
      map.fitBounds(line.getBounds(), { padding: [30, 30] });
    }
  };
  // The box can still change size after the replay is fitted (layout settling, rotation): follow
  // it and fit the route again, unless the user has already moved the map.
  var _userMoved = false;
  window.addEventListener('resize', function() {
    map.invalidateSize(false);
    if (line && !_userMoved) { window.__progMove = true; map.fitBounds(line.getBounds(), { padding: [30, 30] }); }
  });
  map.on('moveend', function() {
    if (window.__progMove) { window.__progMove = false; return; }
    _userMoved = true;
    var b = map.getBounds();
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'MAP_VIEW',
      payload: { minLat: b.getSouth(), maxLat: b.getNorth(), minLon: b.getWest(), maxLon: b.getEast() } }));
  });
</script>
</body></html>`;
}

// ─── Composant ────────────────────────────────────────────────────────────────

export default function MapScreen() {
  const theme = useV3Theme();
  const styles = createStyles(theme);
  const route      = useRoute<Route>();
  const navigation = useNavigation<Nav>();
  const { activity } = route.params;

  // Previous / next activity of the journal: arrows in the header + a horizontal swipe under the map.
  const nav = neighbors(activity.id);
  const navRef = useRef(nav); navRef.current = nav;
  const goTo = (a: any) => { if (a) navigation.replace('Map', { activity: a }); };
  useLayoutEffect(() => {
    if (!nav.prev && !nav.next) { navigation.setOptions({ headerRight: undefined }); return; }
    const arrow = (a: any, ch: string) => (
      <TouchableOpacity disabled={!a} onPress={() => goTo(a)} hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
        style={{ paddingHorizontal: 10, opacity: a ? 1 : 0.25 }}>
        <Text style={{ color: theme.text, fontSize: 30, lineHeight: 32 }}>{ch}</Text>
      </TouchableOpacity>
    );
    navigation.setOptions({ headerRight: () => (<View style={{ flexDirection: 'row' }}>{arrow(nav.prev, '‹')}{arrow(nav.next, '›')}</View>) });
  }, [activity.id, nav.prev, nav.next, theme.text]);
  const swipe = useRef(PanResponder.create({
    // only a clearly horizontal, long gesture that does not start at the screen edge (Android "back" gesture)
    onMoveShouldSetPanResponder: (e, g) => {
      const x0 = e.nativeEvent.pageX - g.dx;
      return Math.abs(g.dx) > 40 && Math.abs(g.dx) > 2 * Math.abs(g.dy) && x0 > 28;
    },
    onPanResponderRelease: (_e, g) => {
      if (g.dx > 80) goTo(navRef.current.prev);
      else if (g.dx < -80) goTo(navRef.current.next);
    },
  })).current;

  const [points, setPoints] = useState<TrackPoint[]>([]);
  const [meta, setMeta] = useState<GpxMetadata | null>(null);   // summary (used for no-GPS moves)
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [bdvPicker, setBdvPicker] = useState<{ idUser: string; supports: BdvSupport[] } | null>(null);
  const [bdvSending, setBdvSending] = useState(false);
  // The Moveslink2-style .sml written at sync time next to the GPX (only moves read from an Ambit
  // have one) - the two SML entries in the export menu show only when it exists.
  const [smlPath, setSmlPath] = useState<string | null>(null);
  const [smlResolved, setSmlResolved] = useState(false);
  const [statsFailed, setStatsFailed] = useState(false);   // the SML could not be analysed -> the usual panel
  useEffect(() => {
    let alive = true;
    smlPathForGpx(activity.gpx_path).then(p => { if (alive) { setSmlPath(p); setSmlResolved(true); } }).catch(() => { if (alive) { setSmlPath(null); setSmlResolved(true); } });
    return () => { alive = false; };
  }, [activity.gpx_path]);
  const [showGearPicker, setShowGearPicker] = useState(false);
  // Gear used for this activity (shown under the map; refreshed when the picker closes).
  const [usedGear, setUsedGear] = useState<string[]>([]);
  useEffect(() => {
    if (showGearPicker) return;
    let alive = true;
    (async () => {
      try {
        const ids = await getActivityGears(activity.id);
        const all = await getAllGear();
        const names = ids.map(id => all.find(g => g.id === id)).filter((g): g is NonNullable<typeof g> => !!g && !g.deleted)
          .map(g => `${gearKindOf(g.type)?.single ?? g.type} · ${g.name}`);
        if (alive) setUsedGear(names);
      } catch { if (alive) setUsedGear([]); }
    })();
    return () => { alive = false; };
  }, [activity.id, showGearPicker]);
  const [downloadProgress, setDownloadProgress] = useState<DownloadRegionProgress | null>(null);

  // ── Replay State
  const webViewRef = useRef<WebView>(null);
  // Activity panel <-> map (desktop parity: chart hover dot, selected stretch, zone colours, and
  // the chart following the part of the route the user pans/zooms to).
  const [mapView, setMapView] = useState<{ minLat: number; maxLat: number; minLon: number; maxLon: number } | null>(null);
  const mapJs = (js: string) => webViewRef.current?.injectJavaScript(`window.ActivityOverlay && (${js}); true;`);
  const onPanelHover = (p: { lat: number; lon: number } | null) => mapJs(`window.ActivityOverlay.setCursor(${JSON.stringify(p)})`);
  const onPanelStretch = (coords: [number, number][] | null) => {
    if (!coords) { mapJs('window.ActivityOverlay.setHighlight(null)'); return; }
    mapJs(`window.ActivityOverlay.setHighlight(${JSON.stringify(coords)}), window.ActivityOverlay.fitCoords(${JSON.stringify(coords)})`);
  };
  // Speed card tile tapped (V100m...): show where that result was made.
  const onShowBest = (parts: [number, number][][] | null, labels?: string[]) => mapJs(`window.ActivityOverlay.setBest(${JSON.stringify(parts)}, ${JSON.stringify(labels ?? null)})`);
  // Remembered so the colours survive the map page loading after the panel computed them.
  const colouredRef = useRef<string | null>(null);
  const onPanelColoured = (segs: { color: string; coords: [number, number][] }[], casing: string) => {
    colouredRef.current = `window.ActivityOverlay.setColoured(${JSON.stringify(segs)}, ${JSON.stringify(casing)})`;
    mapJs(colouredRef.current);
  };
  const win = useWindowDimensions();
  const sideBySide = win.width > win.height && win.width >= 900;   // tablet landscape: map left, panel right
  
  const [isPlaying, setIsPlaying] = useState(false);
  const [replaySpeed, setReplaySpeed] = useState(1);
  const [currentReplayVal, setCurrentReplayVal] = useState(0);
  const [isReady, setIsReady] = useState(false);

  // Real, 2026-08-09 ("no button to change provider, nor in the settings like the desktop
  // version") - starts on the persisted default (getMapProvider()'s own 'ign' fallback) and
  // rebuilds once the real stored value loads; picking a different layer inside the map
  // itself (see onMessage's MAP_PROVIDER_CHANGE) writes back to the same storage.
  const [mapProvider, setMapProviderState] = useState<MapProvider>('ign');
  useEffect(() => { getMapProvider().then(setMapProviderState); }, []);
  // TRACK_COLOR, not theme.primary - see MapTile.ts's own header comment ("it is grey, not
  // very visible" - Android's own primary is a deliberately muted slate grey, wrong for a
  // map overlay that needs to read against arbitrary tile colors).
  const leafletHtml = useMemo(() => buildLeafletHtml(mapProvider, TRACK_COLOR), [mapProvider]);

  // Write the map page to the caches dir and load it by file:// URL (mapWebView.ts) so the
  // WebView can read cached tiles off disk on both platforms. Rewritten when the provider changes.
  const [mapUri, setMapUri] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setIsReady(false);
    writeMapPage(leafletHtml, 'sommet_activity_map.html')
      .then(uri => { if (alive) setMapUri(uri); })
      .catch(() => { if (alive) setMapUri(null); });
    return () => { alive = false; };
  }, [leafletHtml]);

  useEffect(() => {
    // No GPX at all (an intervals.icu import without a track): nothing to read - the activity
    // panel shows it from its FIT. Reading '' only raised a "Cannot read GPX file" alert.
    if (!activity.gpx_path) { setLoading(false); return; }
    readGpxFile(activity.gpx_path)
      .then(xml => { const pts = parseTrackPoints(xml); setPoints(pts); setMeta(extractGpxMetadata(xml, pts)); })
      .catch(e => Alert.alert(t.error, t.readError + e?.message))
      .finally(() => setLoading(false));
  }, [activity.gpx_path]);

  const stats = useMemo(() => computeElevationStats(points), [points]);

  // Determine mode (time vs distance) based on whether timestamps exist
  const replayMode = useMemo(() => {
    if (points.length < 2) return 'time';
    return points[points.length - 1].cumTime > 0 ? 'time' : 'distance';
  }, [points]);

  const maxReplayVal = replayMode === 'time' ? activity.duration_s : stats.totalDistance;

  // Initialize Replay when WebView is ready
  useEffect(() => {
    if (isReady && points.length > 0) {
      const lightweightPoints = points.map(p => ({
        lat: p.latitude,
        lon: p.longitude,
        t: p.cumTime,
        d: p.cumDist,
      }));
      const payload = {
        points: lightweightPoints,
        mode: replayMode,
        maxVal: maxReplayVal,
      };
      webViewRef.current?.injectJavaScript(`window.Replay.init(${JSON.stringify(payload)}); true;`);
    }
  }, [isReady, points, replayMode, maxReplayVal]);

  const togglePlay = () => {
    if (isPlaying) {
      setIsPlaying(false);
      webViewRef.current?.injectJavaScript(`window.Replay.pause(); true;`);
    } else {
      setIsPlaying(true);
      webViewRef.current?.injectJavaScript(`window.Replay.play(${replaySpeed}); true;`);
    }
  };

  const cycleSpeed = () => {
    const nextSpeed = replaySpeed === 1 ? 10 : replaySpeed === 10 ? 60 : replaySpeed === 60 ? 120 : 1;
    setReplaySpeed(nextSpeed);
    if (isPlaying) {
      webViewRef.current?.injectJavaScript(`window.Replay.setSpeed(${nextSpeed}); true;`);
    }
  };

  const seekRelative = (delta: number) => {
    let d = delta;
    if (replayMode === 'distance') {
      if (activity.duration_s > 0) {
        const avgSpeedMps = stats.totalDistance / activity.duration_s;
        d = delta * avgSpeedMps;
      } else {
        d = (stats.totalDistance * 0.02) * Math.sign(delta);
      }
    }
    const newVal = Math.max(0, Math.min(currentReplayVal + d, maxReplayVal));
    setCurrentReplayVal(newVal);
    webViewRef.current?.injectJavaScript(`window.Replay.seek(${newVal}); true;`);
  };

  const onWebViewLoad = () => {
    setIsReady(true);
    if (colouredRef.current) mapJs(colouredRef.current);
    // Overlay the watch's cached POIs (available offline). Best-effort — no POIs is fine.
    getCachedPois().then(pois => {
      if (!pois || pois.length === 0) return;
      const list = pois.map(p => ({ lat: p.latitude, lon: p.longitude, name: p.name }));
      webViewRef.current?.injectJavaScript(`window.showPois && window.showPois(${JSON.stringify(list)}); true;`);
    }).catch(() => {});
  };

  const onMessage = (event: WebViewMessageEvent) => {
    try {
      const data = JSON.parse(event.nativeEvent.data);
      if (data.type === 'REPLAY_TICK') {
        setCurrentReplayVal(data.payload.val);
      } else if (data.type === 'REPLAY_END') {
        setIsPlaying(false);
        setCurrentReplayVal(maxReplayVal);
      } else if (data.type === 'MAP_PROVIDER_CHANGE') {
        setMapProviderState(data.provider);
        setMapProvider(data.provider);
      } else if (data.type === 'MAP_VIEW') {
        setMapView(data.payload);
      }
    } catch (e) {}
  };

  // ─── Offline map download ───
  // Real, 2026-08-10 ("let's go for the offline maps solution") - z13-16: wide enough to
  // still see the surrounding area at the low end, close enough to read trail detail at the
  // high end, the same practical range general-purpose hiking map apps default an offline
  // download to. Re-running this after it already succeeded is cheap (TileCache.ts's own
  // ensureTileCached() is a no-op past the first RNFS.exists() check per tile).
  const OFFLINE_ZOOMS = [13, 14, 15, 16];

  async function handleDownloadOffline() {
    if (downloadProgress && downloadProgress.done < downloadProgress.total) return;
    setDownloadProgress({ done: 0, total: 0, failed: 0 });
    try {
      const result = await downloadRegion(
        mapProvider,
        points.map(p => ({ lat: p.latitude, lon: p.longitude })),
        OFFLINE_ZOOMS,
        setDownloadProgress,
      );
      if (result.failed > 0) {
        Alert.alert(t.offlineMapTitle, t.offlineMapPartial(result.total - result.failed, result.total));
      } else {
        Alert.alert(t.offlineMapTitle, t.offlineMapDone(result.total));
      }
    } catch (e: any) {
      Alert.alert(t.offlineMapTitle, e?.message ?? String(e));
    } finally {
      setTimeout(() => setDownloadProgress(null), 1500);
    }
  }

  // ─── Exports ───

  async function handleUploadRunalyze() {
    setShowExportMenu(false);
    const apiKey = await getRunalyzeApiKey();
    if (!apiKey) {
      Alert.alert(
        t.noApiKey,
        t.noApiKeyMsg,
        [
          { text: t.cancel, style: 'cancel' },
          { text: t.settings, onPress: () => navigation.navigate('Settings') },
        ]
      );
      return;
    }
    setExporting(true);
    try {
      const fitPath = await getFitFile(activity.gpx_path, activity);
      const result  = await uploadFitToRunalyze(fitPath, apiKey);
      Alert.alert('Runalyze ✓', t.runalyzeOk(result.activityId));
    } catch (e: any) {
      Alert.alert(t.runalyzeError, e?.message);
    } finally {
      setExporting(false);
    }
  }

  async function handleUploadIntervals() {
    setShowExportMenu(false);
    const creds = await getIntervalsIcuCredentials();
    if (!creds) {
      Alert.alert(
        t.noCreds,
        t.noCredsMsg,
        [
          { text: t.cancel, style: 'cancel' },
          { text: t.settings, onPress: () => navigation.navigate('Settings') },
        ]
      );
      return;
    }
    setExporting(true);
    try {
      const fitPath = await getFitFile(activity.gpx_path, activity);
      // activity_type holds the watch's real activity name (custom mode names included), so the
      // upload titles the activity with it rather than the .fit filename.
      const result  = await uploadFitToIntervalsIcu(fitPath, creds.athleteId, creds.apiKey, activity.activity_type);
      // Auto-assign the default bike/shoes for this sport type (best-effort, non-fatal).
      const assignedGear = await pushGearToIntervals(result.activityId, activity.activity_type);
      Alert.alert(
        'Intervals.icu ✓',
        assignedGear ? `${t.intervalsSuccess}\n${t.gearAssignedTo(assignedGear)}` : t.intervalsSuccess,
        [
          { text: t.close, style: 'cancel' },
          { text: t.viewOnIntervals, onPress: () => Linking.openURL(result.viewerUrl) },
        ]
      );
    } catch (e: any) {
      Alert.alert(t.intervalsError, e?.message ?? String(e));
    } finally {
      setExporting(false);
    }
  }

  async function handleUploadStrava() {
    setShowExportMenu(false);
    try {
      const auth = await stravaIsAuthenticated();
      if (!auth) {
        Alert.alert(
          'Strava',
          t.stravaNotConnected,
          [
            { text: t.cancel, style: 'cancel' },
            { text: t.settings, onPress: () => navigation.navigate('Settings') },
          ]
        );
        return;
      }
      setExporting(true);
      try {
        // Upload the FIT (correct sport + indoor moves), not the GPX. getFitFile prefers the
        // native FIT and falls back to converting the GPX for older outdoor moves.
        const fitPath = await getFitFile(activity.gpx_path, activity);
        const result = await uploadFitToStrava(fitPath, activity.activity_type);
        Alert.alert(
          'Strava',
          t.stravaSuccess,
          [
            { text: t.close, style: 'cancel' },
            { text: t.viewOnStrava, onPress: () => Linking.openURL(result.stravaUrl) },
          ]
        );
      } catch (e: any) {
        Alert.alert(t.stravaError, e?.message ?? String(e));
      } finally {
        setExporting(false);
      }
    } catch (e: any) {
      Alert.alert(t.stravaError, e?.message ?? String(e));
    }
  }

  async function handleShareGpx() {
    setShowExportMenu(false);
    try {
      await shareFile(activity.gpx_path);
    } catch (e: any) {
      Alert.alert(t.error, t.shareError + e?.message);
    }
  }

  async function handleSaveToDownloads() {
    setShowExportMenu(false);
    try {
      const fileName = activity.gpx_path.split('/').pop() ?? `${activity.id}.gpx`;
      await saveToDownloads(activity.gpx_path, fileName);
      Alert.alert(t.savedOk, t.savedMsg(fileName));
    } catch (e: any) {
      Alert.alert(t.error, t.saveError + e?.message);
    }
  }

  async function handleShareFit() {
    setShowExportMenu(false);
    setExporting(true);
    try {
      const fitPath = await getFitFile(activity.gpx_path, activity);
      await shareFile(fitPath, 'application/vnd.ant.fit');
    } catch (e: any) {
      Alert.alert(t.error, t.shareError + e?.message);
    } finally {
      setExporting(false);
    }
  }

  async function handleSaveFitToDownloads() {
    setShowExportMenu(false);
    setExporting(true);
    try {
      const fitPath  = await getFitFile(activity.gpx_path, activity);
      const fileName = fitPath.split('/').pop() ?? `${activity.id}.fit`;
      await saveToDownloads(fitPath, fileName, 'application/vnd.ant.fit');
      Alert.alert(t.savedOk, t.savedMsg(fileName));
    } catch (e: any) {
      Alert.alert(t.error, t.saveError + e?.message);
    } finally {
      setExporting(false);
    }
  }

  // No .sml on disk for this move: say why (what the last sync's SML step did) instead of hiding the entry.
  async function explainNoSml() {
    Alert.alert(L('Fichier de la session', 'Session file'),
      L('Aucun fichier FIT ou GPX n’existe pour cette activité.\n\nImporte-le depuis Réglages (Importer un fichier), ou recharge tes activités depuis l’accueil avec la montre branchée.', 'There is no FIT or GPX file for this activity.\n\nImport it from Settings (Import a file), or reload your activities from the home screen with the watch plugged in.'));
  }

  // GPX built from the activity's SML (the app's own GPX/FIT exports were removed from the menu).
  async function makeGpxFromSml(): Promise<{ path: string; fileName: string } | null> {
    if (!smlPath) { await explainNoSml(); return null; }
    const base = (smlPath.split('/').pop() ?? `${activity.id}.sml`).replace(/\.(sml|fit|gpx)$/i, '');
    let tmp: string;
    if (/\.gpx$/i.test(smlPath)) {
      tmp = smlPath;   // imported GPX: already a GPX
    } else if (/\.fit$/i.test(smlPath)) {
      // Garmin: GPX built from the watch's FIT, the Doppler speed kept in <gpxtpx:speed>
      tmp = `${RNFS.CachesDirectoryPath}/${base}_from_fit.gpx`;
      await RNFS.writeFile(tmp, fitToGpx(base64ToBytes(await RNFS.readFile(smlPath, 'base64')), base), 'utf8');
    } else {
      tmp = (await convertSmlFileToGpx(smlPath, base)).path;
    }
    // The share sheet (mail, etc.) can only read files from the app's FileProvider folders
    // (files/activities and files/exports), not from the cache folder the converter writes to.
    const dir = `${RNFS.DocumentDirectoryPath}/exports`;
    await RNFS.mkdir(dir);
    const path = `${dir}/${base}.gpx`;
    if (await RNFS.exists(path)) await RNFS.unlink(path);
    await RNFS.copyFile(tmp, path);
    return { path, fileName: `${base}.gpx` };
  }

  async function handleShareGpxFromSml() {
    setShowExportMenu(false);
    try {
      const g = await makeGpxFromSml();
      if (g) await shareFile(g.path, 'application/gpx+xml');
    } catch (e: any) {
      Alert.alert(t.error, t.shareError + e?.message);
    }
  }

  async function handleSaveGpxFromSmlToDownloads() {
    setShowExportMenu(false);
    try {
      const g = await makeGpxFromSml();
      if (!g) return;
      await saveToDownloads(g.path, g.fileName, 'application/gpx+xml');
      Alert.alert(t.savedOk, t.savedMsg(g.fileName));
    } catch (e: any) {
      Alert.alert(t.error, t.saveError + e?.message);
    }
  }

  async function handleShareSml() {
    setShowExportMenu(false);
    if (!smlPath) { await explainNoSml(); return; }
    try {
      await shareFile(smlPath, /\.gpx$/i.test(smlPath) ? 'application/gpx+xml' : /\.fit$/i.test(smlPath) ? 'application/octet-stream' : 'application/xml');
    } catch (e: any) {
      Alert.alert(t.error, t.shareError + e?.message);
    }
  }

  async function handleSaveSmlToDownloads() {
    setShowExportMenu(false);
    if (!smlPath) { await explainNoSml(); return; }
    try {
      const fileName = smlPath.split('/').pop() ?? `${activity.id}.sml`;
      // octet-stream, not application/xml: MediaStore appends ".xml" to the name for an XML type (.sml.xml)
      await saveToDownloads(smlPath, fileName, 'application/octet-stream');
      Alert.alert(t.savedOk, t.savedMsg(fileName));
    } catch (e: any) {
      Alert.alert(t.error, t.saveError + e?.message);
    }
  }

  async function handleUploadBdv() {
    if (!smlPath) { setShowExportMenu(false); await explainNoSml(); return; }
    try {
      const acc = await getBdvAccount();
      if (!acc) { setShowExportMenu(false); Alert.alert('basedevitesse.com', L('Connecte-toi d\'abord dans Réglages → basedevitesse.com.', 'Sign in first in Settings → basedevitesse.com.')); return; }
      if (!acc.key) { setShowExportMenu(false); Alert.alert('basedevitesse.com', L('Clé de l\'appli absente de cette version.', 'App key missing from this build.')); return; }
      setBdvSending(true);
      // The support list replaces the menu entries INSIDE the same sheet (a second Modal opened while
      // the first one closes is silently dropped on Android).
      setBdvPicker({ idUser: acc.idUser, supports: await fetchBdvSupports(acc.key, acc.idUser) });
    } catch (e: any) {
      setShowExportMenu(false);
      Alert.alert('basedevitesse.com', e?.message ?? String(e));
    } finally { setBdvSending(false); }
  }

  async function sendToBdv(supportId: number) {
    const picker = bdvPicker;
    setBdvPicker(null);
    setShowExportMenu(false);
    if (!picker || !smlPath) return;
    try {
      setBdvSending(true);
      const acc = await getBdvAccount();
      if (!acc || !acc.key) return;
      const r = await uploadSessionToBdv(acc.key, picker.idUser, supportId, smlPath);
      Alert.alert('basedevitesse.com', r.summary);
    } catch (e: any) {
      Alert.alert('basedevitesse.com', e?.message ?? String(e));
    } finally { setBdvSending(false); }
  }

  // The export menu as a full-screen sheet over the screen (a Modal): it used to pop up inside the
  // map area, which is shorter than the 10 entries, so the top ones were cut off. Scrolls if the
  // screen is short; a tap outside closes it.
  const exportSheet = (
    <Modal transparent visible animationType="fade" onRequestClose={() => { setShowExportMenu(false); setBdvPicker(null); }}>
      <TouchableOpacity
        activeOpacity={1}
        style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end' }}
        onPress={() => { setShowExportMenu(false); setBdvPicker(null); }}
      >
        <View style={{ backgroundColor: theme.card, borderTopLeftRadius: 16, borderTopRightRadius: 16, maxHeight: Math.round(win.height * 0.85), overflow: 'hidden' }}>
          {bdvPicker ? (
            <ScrollView>
              <Text style={{ color: theme.text, fontWeight: '600', padding: 16 }}>{L('Support utilisé', 'Gear used')}</Text>
              {bdvPicker.supports.map(sp => (
                <ExportMenuItem key={sp.id} styles={styles} label={sp.name} onPress={() => sendToBdv(sp.id)} />
              ))}
            </ScrollView>
          ) : (
          <ScrollView>
            {(() => {
              // Garmin rom1rv: the session's source file is the watch's FIT (or an imported GPX).
              const gpxSrc = !!smlPath && /\.gpx$/i.test(smlPath);
              const fitSrc = !gpxSrc;
              return (
                <>
                  <ExportSection styles={styles} title={L("Envoyer", "Send")} />
                  <ExportMenuItem styles={styles} icon="upload" highlight label={L("Envoyer à basedevitesse.com", "Send to basedevitesse.com")} sub={fitSrc ? L('Le fichier FIT de la montre', 'The watch\'s FIT file') : L('Le fichier GPX', 'The GPX file')} onPress={handleUploadBdv} />
                  <ExportSection styles={styles} title={L("Partager", "Share")} />
                  {fitSrc && <ExportMenuItem styles={styles} icon="upload" label={L("Fichier FIT d’origine", "Original FIT file")} onPress={handleShareSml} />}
                  <ExportMenuItem styles={styles} icon="upload" label={fitSrc ? L('GPX avec vitesse Doppler', 'GPX with Doppler speed') : L('Fichier GPX', 'GPX file')} sub={fitSrc ? L('Converti du FIT', 'Converted from the FIT') : undefined} onPress={handleShareGpxFromSml} />
                  <ExportSection styles={styles} title={L("Enregistrer dans Téléchargements", "Save to Downloads")} />
                  {fitSrc && <ExportMenuItem styles={styles} icon="download" label={L("Fichier FIT d’origine", "Original FIT file")} onPress={handleSaveSmlToDownloads} />}
                  <ExportMenuItem styles={styles} icon="download" label={fitSrc ? L('GPX avec vitesse Doppler', 'GPX with Doppler speed') : L('Fichier GPX', 'GPX file')} onPress={handleSaveGpxFromSmlToDownloads} />
                </>
              );
            })()}
            <ExportSection styles={styles} title={L("Autres", "Other")} />
            <ExportMenuItem styles={styles} label={t.uploadStrava}   onPress={handleUploadStrava} />
            <ExportMenuItem styles={styles} label={t.gearSetForActivity} onPress={() => { setShowExportMenu(false); setShowGearPicker(true); }} />
          </ScrollView>
          )}
        </View>
      </TouchableOpacity>
    </Modal>
  );

  if (loading) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator size="large" color={theme.text} />
        <Text style={styles.loadingText}>{t.loading}</Text>
      </View>
    );
  }

  // No GPS track (indoor / home-trainer move). Instead of a dead "No GPS" screen, show the
  // activity's summary and the SAME export controls - an indoor move is still a real move to
  // export (its FIT carries hr/cadence/power/etc. once it's been synced by a build that writes
  // the native FIT). Heart rate / cadence / energy show when the GPX carries them.
  if (points.length === 0) {
    return (
      <View style={styles.container}>
        <ScrollView contentContainerStyle={{ paddingBottom: 96 }}>
          <View style={[styles.noGpsContent, { paddingBottom: 0 }]}>
            {/* Sport and date are the screen's header (App.tsx); only what is new goes here. */}
            <Text style={styles.noGpsSub}>{t.noTrack}</Text>
          </View>
          {/* Overview / Charts / Laps - the same panel as the map view (desktop parity). */}
          <ActivityPanel activity={activity} meta={meta} hasMap={false} mapView={null}
            onHover={() => undefined} onStretch={() => undefined} onColoured={() => undefined} />
        </ScrollView>

        {/* Same export FAB + menu as the map view, so an indoor move is exportable too. */}
        <TouchableOpacity
          style={[styles.exportFab, exporting && styles.btnDisabled]}
          onPress={() => setShowExportMenu(v => !v)}
          disabled={exporting}
        >
          {exporting
            ? <Text style={styles.exportFabText}>…</Text>
            : <><Icon name="upload" size={20} color="#fff" /><Text style={styles.exportFabLabel}>{L('Exporter / Partager', 'Export / Share')}</Text></>}
        </TouchableOpacity>

        {(showExportMenu || !!bdvPicker) && exportSheet}
        {bdvSending && <ActivityIndicator style={{ position: 'absolute', top: 12, alignSelf: 'center' }} color={theme.text} />}

        <GearPicker
          visible={showGearPicker}
          activityId={activity.id}
          distanceM={activity.distance_m}
          timeS={activity.duration_s}
          date={activity.date}
          onClose={() => setShowGearPicker(false)}
        />
      </View>
    );
  }

  return (
    <View style={[styles.container, sideBySide && { flexDirection: 'row' }]}>
      {/* ── Carte Leaflet ── (a fixed box now: the activity panel scrolls below, or beside it on a
          landscape tablet) */}
      <View style={sideBySide ? { flex: 1 } : { height: Math.round(win.height * 0.42) }}>
      {/* Loaded from a caches-dir file:// page (mapWebView.ts) with Leaflet bundled inline — no
          more android_asset dependency, so this renders on iOS too, and cached tiles read off
          disk for offline use (mapWebViewFileProps grants the read access per platform). */}
      {mapUri && (
      <WebView
        ref={webViewRef}
        style={styles.map}
        source={{ uri: mapUri }}
        originWhitelist={['*']}
        javaScriptEnabled
        domStorageEnabled={false}
        {...mapWebViewFileProps()}
        // tile.openstreetmap.org's usage policy requires an identifying User-Agent on every tile
        // request, or it's treated as bulk/anonymous traffic (same as desktop's main.cpp).
        userAgent="rom1rv/2.0"
        onLoad={onWebViewLoad}
        onMessage={onMessage}
      />)}

      {/* ── Weather overlay ── (the numbers moved into the activity panel's Overview) */}
      {/* The weather banner over the map was removed (it hid the track); the figures stay in the Overview. */}

      {/* ── Bouton téléchargement hors-ligne ── */}
      <TouchableOpacity
        style={[styles.offlineFab, downloadProgress && styles.btnDisabled]}
        onPress={handleDownloadOffline}
        disabled={!!downloadProgress}
      >
        {downloadProgress ? (
          <Text style={styles.exportFabText}>
            {downloadProgress.total > 0
              ? `${Math.round((downloadProgress.done / downloadProgress.total) * 100)}%`
              : '…'}
          </Text>
        ) : (
          <>
            <Icon name="map" size={18} color={theme.primary} />
            <Text style={styles.offlineFabLabel}>{'Cartes\nhors ligne'}</Text>
          </>
        )}
      </TouchableOpacity>

      {/* ── Bouton export flottant ── */}
      <TouchableOpacity
        style={[styles.exportFab, exporting && styles.btnDisabled]}
        onPress={() => setShowExportMenu(v => !v)}
        disabled={exporting}
      >
        {exporting
          ? <Text style={styles.exportFabText}>…</Text>
          : <><Icon name="upload" size={20} color="#fff" /><Text style={styles.exportFabLabel}>{L('Exporter / Partager', 'Export / Share')}</Text></>}
      </TouchableOpacity>

      {/* ── Menu d'export ── */}
      {(showExportMenu || !!bdvPicker) && exportSheet}
      </View>

      <GearPicker
        visible={showGearPicker}
        activityId={activity.id}
        distanceM={activity.distance_m}
        timeS={activity.duration_s}
        date={activity.date}
        onClose={() => setShowGearPicker(false)}
      />

      <ScrollView style={sideBySide ? { width: Math.min(560, Math.round(win.width * 0.45)) } : { flex: 1 }}>
      {/* ── Barre de Replay ── */}
      <View style={styles.replayBar}>
        <Text style={styles.replayModeText}>{replayMode === 'time' ? t.replayTime : t.replayDist}</Text>
        
        <View style={styles.replayControls}>
          <TouchableOpacity onPress={() => seekRelative(-15)} style={styles.replayBtn}>
            <Icon name="skipBack" size={18} color={theme.text} />
          </TouchableOpacity>
          
          <TouchableOpacity onPress={togglePlay} style={styles.replayBtnMain}>
            <Icon name={isPlaying ? 'pause' : 'play'} size={20} color={theme.card} />
          </TouchableOpacity>
          
          <TouchableOpacity onPress={() => seekRelative(15)} style={styles.replayBtn}>
            <Icon name="skipForward" size={18} color={theme.text} />
          </TouchableOpacity>
        </View>

        <View style={styles.replayRight}>
          <Text style={styles.replayTimeText}>
            {replayMode === 'time' 
              ? `${formatDurationMinSec(currentReplayVal)} / ${formatDurationMinSec(maxReplayVal)}`
              : `${formatDist(currentReplayVal)} / ${formatDist(maxReplayVal)}`}
          </Text>
          <TouchableOpacity onPress={cycleSpeed} style={styles.speedBtn}>
            <Text style={styles.speedText}>x{replaySpeed}</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* (The old altitude profile / replay scrubber is gone, André 2026-09-29: the activity
          panel's own chart shows altitude now; the replay keeps its play/rewind/forward buttons.) */}
      {/* ── Overview / Charts / Laps ── (desktop parity: ActivityDetail.qml) */}
      {/* Under the map: the analyzer-style stats from the SML (knots); the usual panel when the move has no SML */}
      <View {...swipe.panHandlers}>
      {usedGear.length > 0 && (
        <View style={{ marginHorizontal: 12, marginTop: 12, padding: 12, borderRadius: 14, borderWidth: 1, borderColor: theme.border, backgroundColor: theme.card }}>
          {/* Same title style as the "Speed" card below (SpeedStatsPanel `h`) */}
          <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 4 }}>
            <Icon name="windsurf" size={14} color={theme.mutedText} />
            <Text style={{ color: theme.mutedText, fontSize: 12, fontWeight: '700', letterSpacing: 0.6, marginLeft: 6 }}>{t.gearSetForActivity.toUpperCase()}</Text>
          </View>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
            {usedGear.map(n => (
              <View key={n} style={{ borderWidth: 1, borderColor: theme.primary, backgroundColor: theme.primary + '22', borderRadius: 14, paddingHorizontal: 10, paddingVertical: 4, marginRight: 6, marginTop: 6 }}>
                <Text style={{ color: theme.text, fontSize: 12 }}>{n}</Text>
              </View>
            ))}
          </View>
        </View>
      )}
      {smlPath && !statsFailed ? (
        <SpeedStatsPanel smlPath={smlPath} onFailed={() => setStatsFailed(true)} title={activity.activity_type} onShowRange={onShowBest} />
      ) : smlResolved ? (
        <>
        {!smlPath && (
          <View style={{ margin: 12, padding: 14, borderRadius: 14, borderWidth: 1, borderColor: theme.border, backgroundColor: theme.card }}>
            <Text style={{ color: theme.text, fontSize: 15, fontWeight: '700' }}>{L('Pas de fichier FIT ou GPX pour cette activité', 'No FIT or GPX file for this activity')}</Text>
            <Text style={{ color: theme.mutedText, fontSize: 13, marginTop: 6 }}>
              {L('Les statistiques rom1rv Speed et l’envoi à basedevitesse.com ont besoin du fichier de la session. Importe-le depuis Réglages, ou recharge tes activités depuis l’accueil avec la montre branchée.', 'The rom1rv Speed statistics and sending to basedevitesse.com need the session file. Import it from Settings, or reload your activities from the home screen with the watch plugged in.')}
            </Text>
            <TouchableOpacity activeOpacity={0.8} onPress={() => { navigation.navigate('Home' as any); }}
              style={{ marginTop: 10, backgroundColor: theme.primary, borderRadius: 12, paddingVertical: 12, alignItems: 'center' }}>
              <Text style={{ color: '#fff', fontWeight: '700' }}>{L('Aller à l’accueil', 'Go to home')}</Text>
            </TouchableOpacity>
          </View>
        )}
        <ActivityPanel activity={activity} meta={meta} hasMap mapView={mapView}
          onHover={onPanelHover} onStretch={onPanelStretch} onColoured={onPanelColoured} />
        </>
      ) : null}
      {/* Extra room at the bottom (~2 lines) so the Vmax field of the speed stats isn't tucked against the screen edge */}
      <View style={{ height: 72 }} />
      </View>
      </ScrollView>
    </View>
  );
}

// ─── Helpers Components ───────────────────────────────────────────────────────



function ExportMenuItem({ styles, label, sub, icon, highlight, onPress }: { styles: ReturnType<typeof createStyles>; label: string; sub?: string; icon?: 'upload' | 'download'; highlight?: boolean; onPress: () => void }) {
  const theme = useV3Theme();
  return (
    <TouchableOpacity style={[styles.exportItem, { flexDirection: 'row', alignItems: 'center' }, highlight && { backgroundColor: theme.primary + '22' }]} onPress={onPress}>
      {icon ? <View style={{ width: 30 }}><Icon name={icon} size={18} color={theme.primary} /></View> : null}
      <View style={{ flex: 1 }}>
        <Text style={styles.exportItemText}>{label}</Text>
        {!!sub && <Text style={styles.exportItemSub}>{sub}</Text>}
      </View>
    </TouchableOpacity>
  );
}
function ExportSection({ styles, title }: { styles: ReturnType<typeof createStyles>; title: string }) {
  return <Text style={styles.exportSection}>{title}</Text>;
}


// ─── Styles ───────────────────────────────────────────────────────────────────

function createStyles(t: ReturnType<typeof useV3Theme>) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: t.background },
    map: { flex: 1 },
    centered: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: t.background },
    loadingText: { color: t.mutedText, marginTop: 12 },
    errorText: { color: t.error, fontSize: 15 },
    overlay: {
      position: 'absolute',
      top: 12,
      left: 12,
      right: 12,
      backgroundColor: t.card,
      borderColor: t.mutedText + '33',
      borderWidth: 1,
      borderRadius: 14,
      paddingVertical: 8,
      paddingHorizontal: 8,
      gap: 8,
    },
    statsRow: {
      flexDirection: 'row',
      justifyContent: 'space-around',
    },
    chip: { alignItems: 'center', flex: 1 },
    chipLabel: { fontSize: 10, color: t.mutedText, marginBottom: 2 },
    chipValue: { fontSize: 13, fontWeight: '700', color: t.text },
    weatherLine: { fontSize: 11, color: t.mutedText, textAlign: 'center' },
    // No-GPS (indoor) detail: a plain summary + the same export controls, instead of a map.
    noGpsContent: { flex: 1, padding: 16, gap: 16 },
    noGpsTitle: { fontSize: 20, fontWeight: '700', color: t.text },
    noGpsSub: { fontSize: 13, color: t.mutedText, marginTop: 2 },
    noGpsCard: {
      backgroundColor: t.card,
      borderColor: t.mutedText + '33',
      borderWidth: 1,
      borderRadius: 14,
      paddingVertical: 12,
      paddingHorizontal: 8,
      gap: 12,
    },
    exportFab: {
      position: 'absolute',
      bottom: 12,
      right: 16,
      height: 48,
      paddingHorizontal: 18,
      borderRadius: 24,
      backgroundColor: t.primary,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      elevation: 4,
    },
    exportFabLabel: { color: '#fff', fontSize: 15, fontWeight: '700' },
    // Offline maps: a labelled pill just to the left of the export pill (the export pill is ~210 wide),
    // so nobody mistakes it for "download my track".
    offlineFab: {
      position: 'absolute',
      bottom: 12,
      right: 236,
      height: 48,
      paddingHorizontal: 12,
      borderRadius: 24,
      backgroundColor: t.card,
      borderColor: t.primary,
      borderWidth: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
    },
    offlineFabLabel: { color: t.primary, fontSize: 12, fontWeight: '600', lineHeight: 14 },
    btnDisabled: { opacity: 0.5 },
    exportFabText: { fontSize: 20, color: t.primary },
    exportMenu: {
      position: 'absolute',
      bottom: 68,
      right: 16,
      backgroundColor: t.card,
      borderColor: t.mutedText + '33',
      borderWidth: 1,
      borderRadius: 14,
      overflow: 'hidden',
      minWidth: 200,
    },
    exportItem: {
      paddingVertical: 12,
      paddingHorizontal: 16,
      borderBottomWidth: 1,
      borderBottomColor: t.mutedText + '33',
    },
    exportItemText: { color: t.text, fontSize: 15 },
    exportItemSub: { color: t.mutedText, fontSize: 12, marginTop: 1 },
    exportSection: { color: t.mutedText, fontSize: 11, fontWeight: '700', letterSpacing: 0.8, textTransform: 'uppercase', paddingHorizontal: 18, paddingTop: 14, paddingBottom: 6 },

    // Replay bar
    replayBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: t.card,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderTopWidth: 1,
      borderTopColor: t.mutedText + '33',
    },
    replayModeText: {
      fontSize: 10,
      color: t.mutedText,
      width: 50,
    },
    replayControls: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 16,
    },
    replayBtn: {
      padding: 8,
    },
    // Real, 2026-08-09 ("change the buttons to match the colors... of our new theme") -
    // the main play/pause control is the one real primary action on this bar, so it stays a
    // solid Theme.primary circle (fg Theme.card) rather than blending into the bar with a
    // plain t.card fill. This is a media control with no desktop counterpart (track replay is
    // Android-only), so it keeps the solid-primary affordance even though labeled action
    // buttons (primitives.tsx Button) are bordered to match desktop as of the 2026-08-15
    // parity audit - a round icon play button reads as its own thing, not an action button.
    replayBtnMain: {
      padding: 8,
      backgroundColor: t.primary,
      borderRadius: 20,
    },
    replayIcon: { fontSize: 16, color: t.text },
    replayIconMain: { fontSize: 20, color: t.card },
    replayRight: {
      alignItems: 'flex-end',
      width: 80,
    },
    replayTimeText: {
      color: t.text,
      fontSize: 10,
      fontWeight: '600',
    },
    // Tinted-primary pill, same convention as RouteScreen/PoiScreen's own exportBtn -
    // a real secondary action (not the main play button, not neutral bar chrome either).
    speedBtn: {
      marginTop: 4,
      backgroundColor: t.primary + '1F',
      borderWidth: 1,
      borderColor: t.primary,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
    },
    speedText: {
      color: t.primary,
      fontSize: 10,
      fontWeight: 'bold',
    },
  });
}
