import React, { useEffect, useRef, useState, useCallback } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Crosshair, Layers, Navigation, Compass, Radio } from 'lucide-react';
import { useRobot } from '../context/RobotContext';
import { navigationService, type NavState } from '../services/navigationService';
import { camLinkSettings } from '../services/camLinkSettings';
import { fleetWatcher, selectedRobotStore, type FleetState } from '../services/robotCamLink';
import { mapFocus } from '../services/mapFocus';

class SmoothAngle {
  private deg = 0;
  private hasInit = false;
  private speedDegPerSec: number;
  constructor(speedDegPerSec = 120) {
    this.speedDegPerSec = speedDegPerSec;
  }
  step(targetDeg: number, dtMs: number): number {
    if (!this.hasInit) {
      this.deg = targetDeg;
      this.hasInit = true;
      return this.deg;
    }
    const diff = ((((targetDeg - this.deg + 540) % 360) + 360) % 360) - 180;
    const maxStep = (this.speedDegPerSec * Math.max(0, dtMs)) / 1000;
    this.deg += Math.abs(diff) <= maxStep ? diff : Math.sign(diff) * maxStep;
    return this.deg;
  }
}

const NAVOI_CENTER: [number, number] = [40.09985, 65.36835];

const ROBOT_SVG_CONTENT = `
  <div id="react-robot-marker-svg" style="width: 56px; height: 58px; transform: rotate(0deg); transform-origin: 28px 29px; will-change: transform; filter: drop-shadow(0 0 8px rgba(0, 229, 255, 0.6));">
    <svg viewBox="0 0 56 58" width="56" height="58">
      <circle cx="28" cy="29" r="26" fill="rgba(0, 229, 255, 0.15)" stroke="rgba(0, 229, 255, 0.5)" stroke-width="1.2" stroke-dasharray="3,2"/>
      <rect x="2" y="6" width="8" height="14" rx="2" fill="#0f172a" stroke="#38bdf8" stroke-width="1.2"/>
      <rect x="46" y="6" width="8" height="14" rx="2" fill="#0f172a" stroke="#38bdf8" stroke-width="1.2"/>
      <rect x="2" y="38" width="8" height="14" rx="2" fill="#0f172a" stroke="#38bdf8" stroke-width="1.2"/>
      <rect x="46" y="38" width="8" height="14" rx="2" fill="#0f172a" stroke="#38bdf8" stroke-width="1.2"/>
      <rect x="9" y="8" width="38" height="42" rx="4" fill="#1e293b" stroke="#64748b" stroke-width="1.5"/>
      <circle cx="28" cy="29" r="20" fill="#f8fafc" stroke="#0284c7" stroke-width="2.5"/>
      <path d="M 12 29 Q 28 32 44 29" stroke="#1e3a8a" stroke-width="3" fill="none"/>
      <rect x="21" y="11" width="14" height="6" rx="1.5" fill="#020617" stroke="#00e5ff" stroke-width="1"/>
      <circle cx="28" cy="29" r="6" fill="#ef4444" stroke="#ffffff" stroke-width="1.5"/>
      <circle cx="28" cy="29" r="2" fill="#ffffff"/>
      <polygon points="28,1 24,7 32,7" fill="#00e5ff"/>
    </svg>
  </div>
`;

export const GoogleMapsPatrolView: React.FC = () => {
  const { gps, startRealGPS } = useRobot();

  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const robotMarkerRef = useRef<L.Marker | null>(null);
  const accuracyCircleRef = useRef<L.Circle | null>(null);
  const currentLayerRef = useRef<L.TileLayer | null>(null);

  const [mapLayerType, setMapLayerType] = useState<'hybrid' | 'roadmap'>('hybrid');
  const [followRobot, setFollowRobot] = useState(true);
  const followRobotRef = useRef(true);
  followRobotRef.current = followRobot;

  const [nav, setNav] = useState<NavState | null>(null);
  const [telemetry, setTelemetry] = useState({
    lat: gps.latitude || NAVOI_CENTER[0],
    lon: gps.longitude || NAVOI_CENTER[1],
    speed: 0,
    heading: gps.heading || 0
  });

  const headingSmoothRef = useRef(new SmoothAngle(120));
  const targetHeadingRef = useRef(0);
  const lastFrameRef = useRef(0);

  useEffect(() => {
    let raf = 0;
    const tick = (now: number) => {
      const dt = lastFrameRef.current ? now - lastFrameRef.current : 16;
      lastFrameRef.current = now;
      const deg = headingSmoothRef.current.step(targetHeadingRef.current, dt);
      const svgEl = document.getElementById('react-robot-marker-svg');
      if (svgEl) svgEl.style.transform = `rotate(${deg.toFixed(1)}deg)`;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  const setRobotVisual = useCallback((lat: number, lon: number, heading: number) => {
    if (!isFinite(lat) || !isFinite(lon)) return;
    targetHeadingRef.current = heading;
    robotMarkerRef.current?.setLatLng([lat, lon]);
    if (followRobotRef.current && mapRef.current) {
      mapRef.current.panTo([lat, lon], { animate: true, duration: 0.4 });
    }
  }, []);

  const lastNavUiRef = useRef(0);
  const applyNav = useCallback(
    (s: NavState) => {
      setRobotVisual(s.lat, s.lon, s.heading);
      const map = mapRef.current;
      if (map) {
        const r = Math.min(500, Math.max(2, s.accuracy));
        const color = s.positionSource === 'gps' ? '#22c55e' : s.positionSource === 'dead-reckoning' ? '#f59e0b' : '#ef4444';
        if (!accuracyCircleRef.current) {
          accuracyCircleRef.current = L.circle([s.lat, s.lon], {
            radius: r,
            color,
            weight: 1,
            fillOpacity: 0.08,
            interactive: false
          }).addTo(map);
        } else {
          accuracyCircleRef.current.setLatLng([s.lat, s.lon]).setRadius(r).setStyle({ color });
        }
      }
      const now = Date.now();
      if (now - lastNavUiRef.current > 250) {
        lastNavUiRef.current = now;
        setNav(s);
        setTelemetry({ lat: s.lat, lon: s.lon, speed: s.speed, heading: s.heading });
      }
    },
    [setRobotVisual]
  );

  const [isOperator, setIsOperator] = useState(() => camLinkSettings.get().role === 'operator');
  useEffect(() => camLinkSettings.subscribe((s) => setIsOperator(s.role === 'operator')), []);

  useEffect(() => {
    if (isOperator) return;
    return navigationService.subscribe((s) => {
      if (!s.initialized) return;
      applyNav(s);
    });
  }, [isOperator, applyNav]);

  // Pi 5 / VPS orqali kelgan GPS koordinatani ham xaritada ko'rsatish (planshet jarvis.nspi.uz da bo'lsa ham)
  useEffect(() => {
    if (!gps.isReal || !isFinite(gps.latitude) || !isFinite(gps.longitude)) return;
    setRobotVisual(gps.latitude, gps.longitude, gps.heading || 0);
    setTelemetry({
      lat: gps.latitude,
      lon: gps.longitude,
      speed: +((gps.speed ?? 0) / 3.6).toFixed(2),
      heading: gps.heading || 0
    });
  }, [gps.isReal, gps.latitude, gps.longitude, gps.speed, gps.heading, setRobotVisual]);

  const [fleet, setFleet] = useState<FleetState>(() => fleetWatcher.getState());
  const [chosenRobot, setChosenRobot] = useState(() => selectedRobotStore.get());
  useEffect(() => fleetWatcher.subscribe(setFleet), []);
  useEffect(() => selectedRobotStore.subscribe(setChosenRobot), []);
  const watchedRobot =
    (chosenRobot && fleet.robots.some((r) => r.id === chosenRobot) ? chosenRobot : '') ||
    fleet.robots.find((r) => r.online)?.id ||
    '';

  const otherRobotMarkersRef = useRef(new Map<string, L.CircleMarker>());
  useEffect(() => {
    if (!isOperator) return;
    const map = mapRef.current;
    const seen = new Set<string>();
    for (const r of fleet.robots) {
      const n = r.tel?.nav;
      if (!n) continue;
      if (r.id === watchedRobot) {
        applyNav({
          lat: n.lat,
          lon: n.lon,
          speed: n.speed,
          heading: n.heading,
          headingSource: n.hsrc,
          positionSource: r.online ? n.psrc : 'stale',
          accuracy: n.acc,
          gpsAgeMs: n.gpsAgeS < 0 ? Infinity : n.gpsAgeS * 1000,
          t: r.tel!.t,
          initialized: true
        });
        continue;
      }
      if (!map) continue;
      seen.add(r.id);
      let m = otherRobotMarkersRef.current.get(r.id);
      if (!m) {
        m = L.circleMarker([n.lat, n.lon], { radius: 8, weight: 2, fillOpacity: 0.7 })
          .bindTooltip(r.id, { permanent: true, direction: 'top', offset: [0, -8] })
          .on('click', () => selectedRobotStore.set(r.id))
          .addTo(map);
        otherRobotMarkersRef.current.set(r.id, m);
      }
      m.setLatLng([n.lat, n.lon]).setStyle({ color: r.online ? '#38bdf8' : '#64748b', fillColor: r.online ? '#0ea5e9' : '#334155' });
    }
    otherRobotMarkersRef.current.forEach((m, id) => {
      if (!seen.has(id)) {
        m.remove();
        otherRobotMarkersRef.current.delete(id);
      }
    });
  }, [isOperator, fleet, watchedRobot, applyNav]);

  // Teleport / focus support
  const attentionRef = useRef<{ marker: L.Marker; timer: number } | null>(null);
  const teleport = useCallback((lat: number, lon: number, opts: { label?: string; alert?: boolean } = {}) => {
    const map = mapRef.current;
    if (!map || !isFinite(lat) || !isFinite(lon)) return;
    map.flyTo([lat, lon], 19, { duration: 1.2 });
    if (attentionRef.current) {
      window.clearTimeout(attentionRef.current.timer);
      attentionRef.current.marker.remove();
    }
    const color = opts.alert ? '#ef4444' : '#22d3ee';
    const icon = L.divIcon({
      className: '',
      iconSize: [0, 0],
      html: `<div class="qalqon-attention" style="--c:${color}"><span></span><span></span><span></span>${
        opts.label ? `<b>${opts.label.replace(/[<>&"]/g, '')}</b>` : ''
      }</div>`
    });
    const marker = L.marker([lat, lon], { icon, interactive: false, zIndexOffset: 2000 }).addTo(map);
    const timer = window.setTimeout(() => {
      marker.remove();
      if (attentionRef.current?.marker === marker) attentionRef.current = null;
    }, opts.alert ? 30_000 : 5000);
    attentionRef.current = { marker, timer };
  }, []);

  useEffect(() => {
    return mapFocus.subscribe((req) => teleport(req.lat, req.lon, req));
  }, [teleport]);

  const switchMapLayer = useCallback((type: 'hybrid' | 'roadmap') => {
    if (!mapRef.current) return;
    setMapLayerType(type);
    if (currentLayerRef.current) {
      mapRef.current.removeLayer(currentLayerRef.current);
    }
    const url =
      type === 'hybrid'
        ? 'https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}'
        : 'https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}';
    currentLayerRef.current = L.tileLayer(url, { maxZoom: 21, attribution: '© Google' }).addTo(mapRef.current);
  }, []);

  const centerMap = useCallback(() => {
    if (!mapRef.current) return;
    const pos: [number, number] = isFinite(telemetry.lat) && isFinite(telemetry.lon) ? [telemetry.lat, telemetry.lon] : NAVOI_CENTER;
    mapRef.current.flyTo(pos, 18, { duration: 0.8 });
  }, [telemetry.lat, telemetry.lon]);

  useEffect(() => {
    if (!mapContainerRef.current) return;
    const initCenter: [number, number] =
      gps.isReal && isFinite(gps.latitude) && isFinite(gps.longitude) ? [gps.latitude, gps.longitude] : NAVOI_CENTER;

    const map = L.map(mapContainerRef.current, {
      center: initCenter,
      zoom: 17,
      zoomControl: false,
      attributionControl: false
    });
    L.control.zoom({ position: 'topright' }).addTo(map);

    currentLayerRef.current = L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
      maxZoom: 21,
      attribution: '© Google'
    }).addTo(map);

    const robotIcon = L.divIcon({
      html: ROBOT_SVG_CONTENT,
      className: 'custom-robot-icon',
      iconSize: [56, 58],
      iconAnchor: [28, 29]
    });

    robotMarkerRef.current = L.marker(initCenter, { icon: robotIcon }).addTo(map);
    mapRef.current = map;

    setTimeout(() => map.invalidateSize(), 200);

    const markersMap = otherRobotMarkersRef.current;
    return () => {
      markersMap.forEach((m) => m.remove());
      markersMap.clear();
      accuracyCircleRef.current?.remove();
      accuracyCircleRef.current = null;
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="flex-1 flex w-full h-full relative overflow-hidden bg-[#06090e] select-none">
      {/* XARITA */}
      <div ref={mapContainerRef} className="flex-1 h-full w-full z-0 bg-[#070c14]" />

      {/* YUQORI STATUS PANELI */}
      <div className="absolute top-3 left-3 right-16 z-20 pointer-events-none flex items-center justify-between gap-2 flex-wrap">
        <div className="pointer-events-auto flex items-center gap-2 bg-tactical-950/90 border border-tactical-700/80 backdrop-blur-md px-3 py-1.5 rounded-lg shadow-xl flex-wrap">
          <span className="px-2 py-0.5 rounded bg-police-cyan/20 border border-police-cyan text-police-cyan font-mono text-xs font-bold tracking-wider">
            JONLI GPS XARITA
          </span>
          <div className="flex items-center gap-1.5 ml-1 pl-2 border-l border-tactical-700">
            <span
              className={`w-2.5 h-2.5 rounded-full ${
                gps.isReal ? 'bg-emerald-400 shadow-[0_0_8px_#10b981]' : 'bg-amber-400 shadow-[0_0_8px_#f59e0b]'
              }`}
            />
            <span className="text-[11px] font-mono font-bold text-slate-300">
              {gps.isReal ? `GPS: ±${Math.round(gps.accuracy || 10)} m` : 'GPS QIDIRILMOQDA'}
            </span>
          </div>
        </div>

        <div className="pointer-events-auto flex items-center gap-1 bg-tactical-950/90 border border-tactical-700/80 backdrop-blur-md p-1 rounded-lg shadow-xl">
          <button
            type="button"
            onClick={() => switchMapLayer('hybrid')}
            className={`px-2.5 py-1 text-[11px] font-mono rounded transition-all flex items-center gap-1 ${
              mapLayerType === 'hybrid'
                ? 'bg-police-blue text-white font-bold shadow-[0_0_8px_rgba(29,99,255,0.5)]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            Sun'iy yo'ldosh
          </button>
          <button
            type="button"
            onClick={() => switchMapLayer('roadmap')}
            className={`px-2.5 py-1 text-[11px] font-mono rounded transition-all flex items-center gap-1 ${
              mapLayerType === 'roadmap'
                ? 'bg-police-blue text-white font-bold shadow-[0_0_8px_rgba(29,99,255,0.5)]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Navigation className="w-3.5 h-3.5" />
            Ko'cha
          </button>
          <button
            type="button"
            onClick={() => setFollowRobot((f) => !f)}
            title="Robotni avtomatik kuzatish"
            className={`px-2 py-1 text-[11px] font-mono rounded transition-all ${
              followRobot ? 'bg-emerald-600/30 text-emerald-300 border border-emerald-500/40' : 'text-slate-400 hover:text-white'
            }`}
          >
            {followRobot ? 'Kuzatuv: ON' : 'Kuzatuv: OFF'}
          </button>
          <button
            type="button"
            onClick={centerMap}
            title="Robot turgan joyga qaratish"
            className="p-1 rounded text-slate-400 hover:text-police-cyan transition-all"
          >
            <Crosshair className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* CHAP: JONLI GPS TELEMETRIYA & ROBOT TANLASH */}
      <div className="absolute left-3 top-16 z-20 w-[270px] flex flex-col gap-2 pointer-events-auto">
        {isOperator && fleet.robots.length > 0 && (
          <div className="bg-tactical-950/90 border border-tactical-800/80 backdrop-blur-md rounded-xl p-3 shadow-xl flex flex-col gap-1.5">
            <div className="text-[10px] font-mono font-bold text-police-cyan uppercase">Parkdagi Robotlar</div>
            <select
              value={watchedRobot}
              onChange={(e) => selectedRobotStore.set(e.target.value)}
              className="bg-tactical-900 border border-tactical-700 rounded px-2 py-1.5 text-xs font-mono text-white"
            >
              {fleet.robots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.online ? '●' : '○'} {r.id} {r.online ? '' : '(oflayn)'}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="bg-tactical-950/90 border border-tactical-800/80 backdrop-blur-md rounded-xl p-3 shadow-xl flex flex-col gap-2">
          <div className="text-[10px] font-mono font-bold text-police-cyan uppercase tracking-wider flex items-center justify-between">
            <span className="flex items-center gap-1">
              <Radio className="w-3 h-3 text-police-cyan animate-pulse" />
              Jonli GPS Lokatsiya
            </span>
          </div>

          <div className="bg-tactical-900/90 border border-tactical-700/60 p-1.5 rounded flex items-center justify-between text-xs font-mono">
            <div className="flex items-center space-x-1.5">
              <span className={`w-2 h-2 rounded-full ${gps.isReal ? 'bg-emerald-400 animate-ping' : 'bg-amber-400'}`} />
              <span className="text-[10px] text-slate-300">
                {gps.isReal ? 'GPS Faol' : gps.status === 'SEARCHING' ? 'Qidirilmoqda…' : gps.error || "GPS yo'q"}
              </span>
            </div>
            <button
              type="button"
              onClick={startRealGPS}
              className="text-[10px] px-2 py-0.5 rounded bg-police-blue/30 text-police-cyan border border-police-cyan/50 hover:bg-police-blue/60"
            >
              Qayta ulash
            </button>
          </div>

          {nav && (
            <div
              data-nav-status
              className={`px-2 py-1 rounded border text-[11px] font-mono flex items-center justify-between gap-2 ${
                nav.positionSource === 'gps'
                  ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300'
                  : nav.positionSource === 'dead-reckoning'
                  ? 'bg-amber-500/10 border-amber-500/40 text-amber-300'
                  : 'bg-rose-500/10 border-rose-500/40 text-rose-300'
              }`}
            >
              <span className="font-bold">
                {nav.positionSource === 'gps' ? 'GPS' : nav.positionSource === 'dead-reckoning' ? 'DR' : 'Eski'}
              </span>
              <span className="text-slate-300">±{Math.round(nav.accuracy)} m</span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-1.5 text-[11px] font-mono">
            <div className="bg-tactical-900/80 border border-tactical-800 rounded p-2">
              <div className="text-[9px] text-slate-400">Kenglik (Lat)</div>
              <div className="text-white font-bold">{telemetry.lat.toFixed(6)}</div>
            </div>
            <div className="bg-tactical-900/80 border border-tactical-800 rounded p-2">
              <div className="text-[9px] text-slate-400">Uzunlik (Lon)</div>
              <div className="text-white font-bold">{telemetry.lon.toFixed(6)}</div>
            </div>
            <div className="bg-tactical-900/80 border border-tactical-800 rounded p-2">
              <div className="text-[9px] text-slate-400">Tezlik</div>
              <div className="text-police-cyan font-bold">{(telemetry.speed * 3.6).toFixed(1)} km/soat</div>
            </div>
            <div className="bg-tactical-900/80 border border-tactical-800 rounded p-2">
              <div className="text-[9px] text-slate-400 flex items-center gap-1">
                <Compass className="w-3 h-3" /> Yo'nalish
              </div>
              <div className="text-white font-bold">{Math.round(telemetry.heading)}°</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
