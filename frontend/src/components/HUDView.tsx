import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useRobot } from '../context/RobotContext';
import type { MecanumCommand } from '../types/robot';
import { FloatingPanel } from './FloatingPanel';
import { PtzLensView } from './PtzLensView';
import { PanoramaLensView } from './PanoramaLensView';
import { ptzCameraService, LENS, CAMERA_ROTATED_180, type PtzLens } from '../services/ptzCameraService';
import { remoteLens } from '../services/ptzRelay';
import { camLinkSettings } from '../services/camLinkSettings';
import {
  robotCamBroadcaster,
  watchRobotCamera,
  fleetWatcher,
  selectedRobotStore,
  type FleetState,
  type RobotTelemetry,
  type BroadcastStatus,
  type ViewerState
} from '../services/robotCamLink';
import {
  Activity,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Compass,
  Gauge,
  SlidersHorizontal,
  ShieldCheck,
  ScrollText,
  VideoOff,
  ChevronsUp,
  ChevronsDown,
  Camera,
  MapPin,
  RefreshCw,
  AlertTriangle,
  Maximize2,
  Minimize2,
  ZoomIn,
  ZoomOut,
  Radio,
  Volume2,
  Lightbulb,
  Square
} from 'lucide-react';

type PanelId = 'sensors' | 'log';
type CamId = 'face' | 'ptz' | 'right' | 'left' | 'panorama';
const MODULE_LENS: Partial<Record<CamId, PtzLens>> = { ptz: LENS.ptz, right: LENS.right, left: LENS.left };

const ZOOM_MIN = 1;
const ZOOM_MAX = 8;

const ALL_CAMERAS: { id: CamId; short: string; long: string }[] = [
  { id: 'face', short: 'Planshet', long: 'Planshet Kamerasi' },
  { id: 'panorama', short: '360°', long: "360° Panorama (chap + PTZ + o'ng)" },
  { id: 'ptz', short: 'PTZ', long: 'PTZ kamera' },
  { id: 'right', short: "O'ng", long: "O'ng kamera" },
  { id: 'left', short: 'Chap', long: 'Chap kamera' }
];

const OPEN_KEY = 'qalqon.hud.open.v1';

const REMOTE_CMD_NAMES: Record<string, string> = {
  F: 'Oldinga',
  B: 'Orqaga',
  L: 'Chapga burilish',
  R: "O'ngga burilish",
  Q: 'Chapga siljish',
  E: "O'ngga siljish",
  S: "To'xtatish",
  U: 'Minora yuqoriga',
  D: 'Minora pastga'
};

export const HUDView: React.FC = () => {
  const {
    lastCommand,
    sendMecanumCommand,
    sendJoystickCoordinates,
    ptz,
    setPTZ,
    logs,
    gps,
    startRealGPS,
    addLog,
    remote,
    setRemoteAllowed,
    speedLevel,
    setSpeedLevel,
    esp32Status,
    esp32Connected,
    hornActive,
    lightActive,
    toggleHorn,
    toggleLight
  } = useRobot();

  const stageRef = useRef<HTMLDivElement | null>(null);
  // Asosiy oyna: 'face' = Face ID (planshetning frontal kamerasi). Qolganlari robotning 4 tomonidagi kameralar
  // =========================================================================
  // NVR TIZIMI: ZOOM, FULLSCREEN, SANA-VAQT (DIFFERENCE), LIVE / PLAYBACK, 5S AUTO-HIDE
  // =========================================================================
  const [nowTime, setNowTime] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNowTime(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const formatNvrTimestamp = (d: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };


  // Zoom va Fullscreen holati
  // Zoom: s - masshtab (1x..8x), x/y - kadr siljishi (piksel)
  const [zoom, setZoom] = useState<{ s: number; x: number; y: number }>({ s: 1, x: 0, y: 0 });
  const zoomLevel = zoom.s;
  const [activeCam, setActiveCam] = useState<CamId>('face');
  const zoomFrameRef = useRef<HTMLDivElement | null>(null);
  const cameraAreaRef = useRef<HTMLDivElement | null>(null);
  const cameraOverlayRef = useRef<HTMLDivElement | null>(null);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  // 5 sekundlik Auto-Hide (Mishka harakatida chiqish, 5s qimirlamasa yashirinish, telefonda tap bilan almashtirish)
  const [showOverlay, setShowOverlay] = useState<boolean>(true);
  const overlayTimerRef = useRef<number | null>(null);

  const resetOverlayTimer = useCallback(() => {
    if (overlayTimerRef.current) clearTimeout(overlayTimerRef.current);
    setShowOverlay(true);
    overlayTimerRef.current = window.setTimeout(() => {
      setShowOverlay(false);
    }, 5000);
  }, []);

  // ---------------------------------------------------------------------------
  // KURSORGA BOG'LANGAN ZOOM: g'ildirak va ikki marta bosish kursor turgan nuqtani kattalashtiradi.
  // Kadr: transform-origin 0 0, transform = translate(x, y) scale(s). Kursor ostidagi nuqta joyida qoladi:
  //   p = (q - t) / s  ->  t' = q - s' * p   (q: kursor, kadr chap-yuqori burchagiga nisbatan)
  // Siljish kadr chetidan chiqib ketmasligi uchun cheklanadi; o'zgarish CSS transition bilan silliq.
  // ---------------------------------------------------------------------------
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  /** Hozir ko'rinib turgan (zoom qilinadigan) kadr ramkasi */
  const getZoomFrame = useCallback((): HTMLElement | null => {
    return activeCam === 'face' ? zoomFrameRef.current : cameraAreaRef.current;
  }, [activeCam]);

  const clampZoom = (s: number, x: number, y: number, w: number, h: number) => {
    const scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, s));
    // Kadr ramkani to'liq qoplab tursin: x  [w - s*w, 0]
    return {
      s: scale,
      x: Math.min(0, Math.max(w - scale * w, x)),
      y: Math.min(0, Math.max(h - scale * h, y))
    };
  };

  /** Kursor (clientX, clientY) atrofida zoom; nuqta berilmasa kadr markazi */
  const zoomAt = useCallback(
    (nextScale: number, clientX?: number, clientY?: number) => {
      const frame = getZoomFrame();
      const z = zoomRef.current;
      if (!frame) return;
      const r = frame.getBoundingClientRect();
      const qx = clientX === undefined ? r.width / 2 : Math.min(r.width, Math.max(0, clientX - r.left));
      const qy = clientY === undefined ? r.height / 2 : Math.min(r.height, Math.max(0, clientY - r.top));
      const s2 = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, nextScale));
      const px = (qx - z.x) / z.s;
      const py = (qy - z.y) / z.s;
      setZoom(clampZoom(s2, qx - s2 * px, qy - s2 * py, r.width, r.height));
    },
    [getZoomFrame]
  );

  const resetZoom = useCallback(() => setZoom({ s: 1, x: 0, y: 0 }), []);

  const handleZoomIn = () => {
    zoomAt(zoomRef.current.s * 1.5);
    resetOverlayTimer();
  };

  const handleZoomOut = () => {
    zoomAt(zoomRef.current.s / 1.5);
    resetOverlayTimer();
  };

  // Sichqoncha g'ildiragi: kursor ostidagi nuqtaga yaqinlashish/uzoqlashish (native listener: preventDefault uchun passive emas)
  useEffect(() => {
    const el = cameraOverlayRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // Tugmalar paneli ustida g'ildirak sahifani aylantirsin
      if ((e.target as HTMLElement).closest('button, input, [data-no-zoom]')) return;
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      zoomAt(zoomRef.current.s * Math.exp(-dy * 0.0015), e.clientX, e.clientY);
      resetOverlayTimer();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt, resetOverlayTimer]);

  // Ikki marta bosish: kursor nuqtasini 2 barobar yaqinlashtirish; maksimal zoomda esa 1x ga qaytish
  const handleCameraDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest('button, input, [data-no-zoom]')) return;
      const s = zoomRef.current.s;
      if (s >= ZOOM_MAX - 0.01) resetZoom();
      else zoomAt(s * 2, e.clientX, e.clientY);
    },
    [zoomAt, resetZoom]
  );

  // Kattalashtirilgan kadrni sichqoncha bilan sudrab surish (bosish emas, sudrash bo'lsa panel ochilmaydi)
  const dragRef = useRef<{ x: number; y: number; zx: number; zy: number; moved: boolean } | null>(null);
  const [isPanning, setIsPanning] = useState(false);
  const handleCameraPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0 || zoomRef.current.s <= 1) return;
    if ((e.target as HTMLElement).closest('button, input, [data-no-zoom]')) return;
    dragRef.current = { x: e.clientX, y: e.clientY, zx: zoomRef.current.x, zy: zoomRef.current.y, moved: false };
  }, []);
  const handleCameraPanMove = useCallback(
    (e: React.PointerEvent) => {
      const d = dragRef.current;
      const frame = getZoomFrame();
      if (!d || !frame || (e.buttons & 1) === 0) return;
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      if (!d.moved) {
        d.moved = true;
        setIsPanning(true);
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }
      const r = frame.getBoundingClientRect();
      setZoom(clampZoom(zoomRef.current.s, d.zx + dx, d.zy + dy, r.width, r.height));
    },
    [getZoomFrame]
  );
  const handleCameraPointerUp = useCallback(() => {
    setIsPanning(false);
    // Sudrash tugagach keladigan "click" panelni ochib-yopmasin
    if (dragRef.current?.moved) suppressClickRef.current = true;
    dragRef.current = null;
  }, []);
  const suppressClickRef = useRef(false);

  // Kamera almashganda zoom 1x ga qaytadi
  useEffect(() => {
    resetZoom();
  }, [activeCam, resetZoom]);

  /** Kadr va undagi ramkalar uchun umumiy transform */
  const zoomTransform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
  const zoomStyle: React.CSSProperties = {
    transform: zoomTransform,
    transformOrigin: '0 0',
    transition: isPanning ? 'none' : 'transform 160ms ease-out'
  };

  // FULLSCREEN: kamera konteyneri butun ekranni (100vw x 100vh) egallaydi.
  // 1) Brauzerning Fullscreen API si (element "top layer" ga chiqadi, boshqa UI umuman ko'rinmaydi);
  // 2) API ishlamasa (Android WebView / APK) yoki rad etilsa: fixed + eng yuqori z-index + qolgan UI yashiriladi.
  const fullscreenRef = useRef<HTMLDivElement | null>(null);
  const handleToggleFullscreen = () => {
    if (!isFullscreen) {
      setIsFullscreen(true);
      const el = fullscreenRef.current;
      if (el?.requestFullscreen && !document.fullscreenElement) {
        el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {
          // Ruxsat berilmadi: CSS (fixed) rejimi baribir butun ekranni egallaydi
        });
      }
    } else {
      setIsFullscreen(false);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    }
    resetOverlayTimer();
  };

  // Brauzer fullscreen dan Esc / orqaga tugmasi bilan chiqilsa, holat ham yangilanadi
  useEffect(() => {
    const onChange = () => {
      if (!document.fullscreenElement) setIsFullscreen(false);
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  // Fullscreen paytida sahifadagi boshqa panellar (navbar, pastki menyu, yon panellar) yashiriladi va sahifa aylanmaydi
  useEffect(() => {
    if (!isFullscreen) return;
    document.body.classList.add('qalqon-cam-fullscreen');
    return () => {
      document.body.classList.remove('qalqon-cam-fullscreen');
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, [isFullscreen]);

  const handleCameraClick = useCallback(() => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    setShowOverlay((prev) => {
      if (overlayTimerRef.current) clearTimeout(overlayTimerRef.current);
      if (!prev) {
        overlayTimerRef.current = window.setTimeout(() => {
          setShowOverlay(false);
        }, 5000);
        return true;
      } else {
        return false;
      }
    });
  }, []);

  const handleCameraPointerMove = useCallback(() => {
    resetOverlayTimer();
  }, [resetOverlayTimer]);

  useEffect(() => {
    resetOverlayTimer();
    return () => {
      if (overlayTimerRef.current) clearTimeout(overlayTimerRef.current);
    };
  }, [resetOverlayTimer]);

  // Esc bosilganda fullscreen rejimdan chiqish
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen) {
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isFullscreen]);

  // Ochiq suzuvchi panellar (oxirgisi eng ustida). Hech narsa ochiq bo'lmasa, kadr toza qoladi
  const [openPanels, setOpenPanels] = useState<PanelId[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(OPEN_KEY) || '[]') as PanelId[];
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(OPEN_KEY, JSON.stringify(openPanels));
    } catch {
      // saqlab bo'lmasa, panellar shu sessiyada ishlayveradi
    }
  }, [openPanels]);

  // Esc: eng ustidagi panelni yopadi (kiritish maydonida yozilayotganda tegmaydi)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      setOpenPanels((prev) => (prev.length ? prev.slice(0, -1) : prev));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Videoning haqiqiy eni/bo'yi nisbati (kamera 16:9 yoki 4:3 bo'lishi mumkin)
  const [videoAspect, setVideoAspect] = useState(16 / 9);
  // Video qutisi eni: panelning bo'sh joyiga nisbatni saqlagan holda sig'adigan eng katta o'lcham
  const viewportWrapRef = useRef<HTMLDivElement | null>(null);
  const [fitWidth, setFitWidth] = useState<number | null>(null);
  useEffect(() => {
    const el = viewportWrapRef.current;
    if (!el) return;
    const update = () => {
      const cw = el.clientWidth;
      const ch = el.clientHeight;
      if (!cw) return;
      // Balandlik aniq bo'lmasa (ustunli ko'rinish), faqat eniga qarab
      setFitWidth(Math.floor(ch > 0 ? Math.min(cw, ch * videoAspect) : cw));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [videoAspect]);
  // Old kamera (planshetning o'z kamerasi). Qolganlari robotning 3-linzali PTZ moduli
  const [cameraLoading, setCameraLoading] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  // Qurilma roli: robot planshet (kamera shu yerda) yoki operator (robot tasvirini masofadan ko'radi)
  const [camRole, setCamRole] = useState(() => camLinkSettings.get().role);
  useEffect(() => camLinkSettings.subscribe((s) => setCamRole(s.role)), []);
  const isViewer = camRole === 'operator';
  const [remoteState, setRemoteState] = useState<{ state: ViewerState; detail?: string }>({ state: 'connecting' });
  const [broadcast, setBroadcast] = useState<BroadcastStatus>(() => robotCamBroadcaster.getStatus());
  useEffect(() => robotCamBroadcaster.subscribe(setBroadcast), []);

  // OPERATOR: park (barcha robotlar) va tanlangan robot. Tanlanmagan bo'lsa birinchi onlayn robot
  const [fleet, setFleet] = useState<FleetState>(() => fleetWatcher.getState());
  useEffect(() => fleetWatcher.subscribe(setFleet), []);
  const [chosenRobot, setChosenRobot] = useState(() => selectedRobotStore.get());
  useEffect(() => selectedRobotStore.subscribe(setChosenRobot), []);
  const watchedRobot =
    (chosenRobot && fleet.robots.some((r) => r.id === chosenRobot) ? chosenRobot : '') ||
    fleet.robots.find((r) => r.online)?.id ||
    chosenRobot ||
    '';
  const [liveTel, setLiveTel] = useState<RobotTelemetry | null>(null);
  const liveTelAtRef = useRef(0);
  const onLiveTelemetry = useCallback((t: RobotTelemetry) => {
    const now = Date.now();
    if (now - liveTelAtRef.current < 250) return;
    liveTelAtRef.current = now;
    setLiveTel(t);
  }, []);
  const fleetTel = fleet.robots.find((r) => r.id === watchedRobot)?.tel ?? null;
  const watchedTel = liveTel && liveTel.id === watchedRobot && Date.now() - liveTel.t < 5000 ? liveTel : fleetTel;
  const mirrorVideo = camRole === 'robot';

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraRequestRef = useRef(0);

  // =========================================================================
  // 2. PLANSHET KAMERASI OQIMINI BOSHQARISH (WebRTC orqali operatorlarga uzatish)
  // =========================================================================
  const stopCameraStream = useCallback(() => {
    robotCamBroadcaster.clearSource(streamRef.current);
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const startFrontalCamera = useCallback(async () => {
    const requestId = ++cameraRequestRef.current;
    const isStale = () => requestId !== cameraRequestRef.current;

    stopCameraStream();
    setCameraLoading(true);
    setCameraError(null);

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Brauzerda kamera API mavjud emas (HTTPS talab qilinadi)');
      }
      const stream = await navigator.mediaDevices
        .getUserMedia({ video: { facingMode: 'environment' }, audio: false })
        .catch(() => navigator.mediaDevices.getUserMedia({ video: true, audio: false }));

      if (isStale()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      robotCamBroadcaster.setSource(stream);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      if (isStale()) return;
      setCameraLoading(false);
      addLog('SYSTEM', 'success', 'Planshet kamerasi oqimi ulandi.');
    } catch (err: unknown) {
      if (isStale()) return;
      setCameraLoading(false);
      const errorMsg = err instanceof Error ? err.message : 'Kameraga ruxsat berilmadi yoki kamera topilmadi';
      setCameraError(errorMsg);
      addLog('SYSTEM', 'error', `Planshet kamerasi xatosi: ${errorMsg}`);
    }
  }, [addLog, stopCameraStream]);

  // OPERATOR: o'z kamerasi ochilmaydi, robot planshetining tasviri WebRTC orqali keladi
  const startRemoteCamera = useCallback(
    (robotId: string) => {
      stopCameraStream();
      setCameraError(null);
      setCameraLoading(true);
      const stop = watchRobotCamera(robotId, {
        onTelemetry: onLiveTelemetry,
        onPtzStream: (stream) => remoteLens.setStream(stream),
        onStream: (stream) => {
          const v = videoRef.current;
          if (!stream || !v) {
            if (v) v.srcObject = null;
            setCameraLoading(true);
            return;
          }
          v.srcObject = stream;
          v.onresize = () => {
            if (v.videoWidth && v.videoHeight) {
              const a = v.videoWidth / v.videoHeight;
              setVideoAspect((prev) => (Math.abs(prev - a) > 0.01 ? a : prev));
            }
          };
          void v.play().catch(() => {});
          setCameraLoading(false);
          setCameraError(null);
        },
        onBoxes: () => {},
        onState: (state, detail) => {
          setRemoteState((prev) => (prev.state === state && prev.detail === detail ? prev : { state, detail }));
          if (state !== 'live') setCameraLoading(true);
        }
      });
      addLog('SYSTEM', 'info', `${robotId} robot kamerasiga masofadan ulanilmoqda...`);
      return () => {
        stop();
      };
    },
    [addLog, stopCameraStream, onLiveTelemetry]
  );

  useEffect(() => {
    if (isViewer) {
      if (!watchedRobot) {
        setRemoteState({ state: 'robot-offline' });
        setCameraLoading(true);
        return;
      }
      const stop = startRemoteCamera(watchedRobot);
      return () => {
        stop();
        stopCameraStream();
        setLiveTel(null);
      };
    }
    void startFrontalCamera();
    return () => {
      cameraRequestRef.current++;
      stopCameraStream();
    };
  }, [isViewer, watchedRobot, startFrontalCamera, startRemoteCamera, stopCameraStream]);

  // PTZ adjustments
  const adjustPTZ = (dPan: number, dTilt: number) => {
    setPTZ((prev) => ({
      ...prev,
      pan: Math.max(-180, Math.min(180, prev.pan + dPan)),
      tilt: Math.max(-30, Math.min(60, prev.tilt + dTilt))
    }));
  };

  const togglePanel = (id: PanelId) =>
    setOpenPanels((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const closePanel = (id: PanelId) => setOpenPanels((prev) => prev.filter((x) => x !== id));
  const isOpen = (id: PanelId) => openPanels.includes(id);

  const DOCK: { id: PanelId; label: string; icon: React.ReactNode }[] = [
    { id: 'sensors', label: 'Sensorlar', icon: <Activity className="w-4 h-4" /> },
    { id: 'log', label: 'Jurnal', icon: <ScrollText className="w-4 h-4" /> }
  ];

  // =========================================================================
  // VIRTUAL JOYSTIKLAR (O'ngda robot harakati, chapda PTZ kamera)
  // =========================================================================
  const [driveKnob, setDriveKnob] = useState({ x: 0, y: 0 });
  const [isDriving, setIsDriving] = useState(false);
  const driveBaseRef = useRef<HTMLDivElement | null>(null);

  const updateDrive = (e: React.PointerEvent<HTMLDivElement>) => {
    const base = driveBaseRef.current;
    if (!base) return;
    const rect = base.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = e.clientX - cx;
    const dy = e.clientY - cy;
    const dist = Math.hypot(dx, dy);
    const maxR = 48;
    const clampedDist = Math.min(dist, maxR);
    const angle = Math.atan2(dy, dx);
    const clampedX = Math.cos(angle) * clampedDist;
    const clampedY = Math.sin(angle) * clampedDist;
    setDriveKnob({ x: clampedX, y: clampedY });

    const normX = Math.round((clampedX / maxR) * 100);
    const normY = Math.round((-clampedY / maxR) * 100);
    sendJoystickCoordinates(normX, normY);

    if (clampedDist < 12) {
      sendMecanumCommand('S');
      return;
    }

    const deg = (angle * 180) / Math.PI;
    if (deg >= -112.5 && deg < -67.5) sendMecanumCommand('F');
    else if (deg >= -67.5 && deg < -22.5) sendMecanumCommand('I');
    else if (deg >= -22.5 && deg < 22.5) sendMecanumCommand('R');
    else if (deg >= 22.5 && deg < 67.5) sendMecanumCommand('J');
    else if (deg >= 67.5 && deg < 112.5) sendMecanumCommand('B');
    else if (deg >= 112.5 && deg < 157.5) sendMecanumCommand('H');
    else if (deg >= 157.5 || deg < -157.5) sendMecanumCommand('L');
    else if (deg >= -157.5 && deg < -112.5) sendMecanumCommand('G');
  };

  const handleDriveDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsDriving(true);
    updateDrive(e);
  };
  const handleDriveMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDriving) updateDrive(e);
  };
  const handleDriveUp = (e: React.PointerEvent<HTMLDivElement>) => {
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setIsDriving(false);
    setDriveKnob({ x: 0, y: 0 });
    sendJoystickCoordinates(0, 0);
    sendMecanumCommand('S');
  };

  const sendManualMecanum = (cmd: MecanumCommand) => {
    sendMecanumCommand(cmd);
  };

  const releaseManualMecanum = () => {
    sendMecanumCommand('S');
  };

  // 2. PTZ Kamera Joystigi (faqat PTZ kamera kattalashtirilganda chiqadi)
  const [ptzKnob, setPtzKnob] = useState({ x: 0, y: 0 });
  const [isPtzDragging, setIsPtzDragging] = useState(false);
  const ptzBaseRef = useRef<HTMLDivElement | null>(null);
  const ptzIntervalRef = useRef<number | null>(null);
  const ptzVecRef = useRef({ dx: 0, dy: 0 });

  const updatePtzVec = (e: React.PointerEvent<HTMLDivElement>) => {
    const base = ptzBaseRef.current;
    if (!base) return;
    const rect = base.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = e.clientX - cx;
    const dy = e.clientY - cy;
    const dist = Math.hypot(dx, dy);
    const maxR = 50;
    const clampedDist = Math.min(dist, maxR);
    const angle = Math.atan2(dy, dx);
    const clampedX = Math.cos(angle) * clampedDist;
    const clampedY = Math.sin(angle) * clampedDist;
    setPtzKnob({ x: clampedX, y: clampedY });
    ptzVecRef.current = { dx: clampedX, dy: clampedY };
  };

  const handlePtzDown = (e: React.PointerEvent<HTMLDivElement>) => {
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ba'zi qurilmalarda capture bo'lmasa ham joystik ishlayveradi */
    }
    setIsPtzDragging(true);
    updatePtzVec(e);
    if (ptzIntervalRef.current) clearInterval(ptzIntervalRef.current);
    ptzIntervalRef.current = window.setInterval(() => {
      const { dx, dy } = ptzVecRef.current;
      if (Math.hypot(dx, dy) > 8) {
        const dPan = Math.round((dx / 50) * 8);
        const dTilt = Math.round((-dy / 50) * 5);
        if (dPan !== 0 || dTilt !== 0) adjustPTZ(dPan, dTilt);
        // Haqiqiy PTZ kamera (camera_server): yo'nalish va tezlik = joystik og'ishi (markazdan uzoqroq = tezroq)
        // Kamera teskari o'rnatilgan va tasvir 180° aylantirib ko'rsatiladi: joystik ekrandagi tasvir bo'yicha
        // ishlashi uchun ikkala o'q kameraning o'z koordinatasida teskari (o'ngga -> pan manfiy, yuqoriga -> tilt manfiy)
        ptzCameraService.move(CAMERA_ROTATED_180 ? -dx / 50 : dx / 50, dy / 50);
      } else {
        ptzCameraService.stop(); // o'lik zona: kamera turadi
      }
    }, 90);
  };
  const handlePtzMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isPtzDragging) updatePtzVec(e);
  };
  const handlePtzUp = (e: React.PointerEvent<HTMLDivElement>) => {
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    setIsPtzDragging(false);
    setPtzKnob({ x: 0, y: 0 });
    ptzVecRef.current = { dx: 0, dy: 0 };
    if (ptzIntervalRef.current) {
      clearInterval(ptzIntervalRef.current);
      ptzIntervalRef.current = null;
    }
    ptzCameraService.stop();
  };

  useEffect(() => {
    return () => {
      if (ptzIntervalRef.current) clearInterval(ptzIntervalRef.current);
      ptzCameraService.stop();
    };
  }, []);

  // ============================================================================
  // VR & GAMEPAD BOSHQARUV TIZIMI (Meta Quest 2, VR Controller, Bluetooth Gamepad)
  // Chap joystik: Robot harakati (360° analog joystik)
  // O'ng joystik: PTZ kamera burilishi (Pan/Tilt)
  // ============================================================================
  useEffect(() => {
    let animId: number;
    let lastDriveSent = 0;
    let lastPtzSent = 0;
    let hadDrive = false;
    let hadPtz = false;

    const readStick = (gp: Gamepad, preferXrThumb: boolean): [number, number] => {
      if (preferXrThumb && gp.axes.length >= 4) {
        const ax2 = gp.axes[2] ?? 0;
        const ax3 = gp.axes[3] ?? 0;
        if (Math.abs(ax2) > 0.05 || Math.abs(ax3) > 0.05) return [ax2, ax3];
      }
      return [gp.axes[0] ?? 0, gp.axes[1] ?? 0];
    };

    const pollGamepads = () => {
      const list = typeof navigator.getGamepads === 'function' ? Array.from(navigator.getGamepads()).filter((g): g is Gamepad => Boolean(g && g.connected)) : [];

      if (list.length > 0) {
        const now = Date.now();
        const deadzone = 0.18;
        let rawX = 0;
        let rawY = 0;
        let ptzX = 0;
        let ptzY = 0;

        // Meta Quest 2 / ikki qo'lli VR kontrollerlari (har qo'l alohida gamepad)
        const leftGp = list.find((g) => /left/i.test(g.id));
        const rightGp = list.find((g) => /right/i.test(g.id));
        if (leftGp || rightGp) {
          if (leftGp) [rawX, rawY] = readStick(leftGp, true);
          if (rightGp) [ptzX, ptzY] = readStick(rightGp, true);
        } else {
          // Standart Xbox / PS / Bluetooth gamepad (1 ta pultda 2 ta stik)
          const gp = list[0];
          rawX = gp.axes[0] ?? 0;
          rawY = gp.axes[1] ?? 0;
          ptzX = gp.axes[2] ?? 0;
          ptzY = gp.axes[3] ?? 0;
        }

        // 1. Robot harakati
        const isDriveActive = Math.abs(rawX) > deadzone || Math.abs(rawY) > deadzone;
        if (isDriveActive) {
          hadDrive = true;
          if (now - lastDriveSent >= 50) {
            lastDriveSent = now;
            const x = Math.round(rawX * 100);
            const y = Math.round(-rawY * 100);
            sendJoystickCoordinates(x, y);
          }
        } else if (hadDrive) {
          hadDrive = false;
          sendJoystickCoordinates(0, 0);
        }

        // 2. PTZ kamera burilishi (180° teskari o'rnatish hisobga olingan)
        const isPtzActive = Math.abs(ptzX) > deadzone || Math.abs(ptzY) > deadzone;
        if (isPtzActive) {
          hadPtz = true;
          if (now - lastPtzSent >= 80) {
            lastPtzSent = now;
            ptzCameraService.move(CAMERA_ROTATED_180 ? -ptzX : ptzX, CAMERA_ROTATED_180 ? ptzY : -ptzY);
          }
        } else if (hadPtz) {
          hadPtz = false;
          ptzCameraService.stop();
        }
      }

      animId = requestAnimationFrame(pollGamepads);
    };

    animId = requestAnimationFrame(pollGamepads);
    return () => cancelAnimationFrame(animId);
  }, [sendJoystickCoordinates]);

  const smallCameras = ALL_CAMERAS.filter((c) => c.id !== activeCam);
  // PTZ aktiv bo'lganda (joystik chiqqanda) Face ID o'ng tomondagi bo'sh joyga o'tadi, O'ng va Chap chapda qoladi
  const leftCameras = activeCam === 'ptz' ? smallCameras.filter((c) => c.id !== 'face') : smallCameras;
  const rightCameras = activeCam === 'ptz' ? smallCameras.filter((c) => c.id === 'face') : [];

  const renderCameraTile = (cam: (typeof ALL_CAMERAS)[0], extraClass = '') => (
    <button
      key={cam.id}
      onClick={() => setActiveCam(cam.id)}
      title={`${cam.long} (kattalashtirish uchun bosing)`}
      className={`relative flex-none rounded-lg overflow-hidden bg-tactical-950 border-2 border-tactical-700 hover:border-police-cyan transition-all shadow-md group ${extraClass}`}
      style={{ aspectRatio: '16 / 9' }}
    >
      {cam.id === 'panorama' ? (
        // Uch linzani (chap/PTZ/o'ng) birlashtirgan keng ko'rinish
        <PanoramaLensView variant="tile" label={cam.long} className="absolute inset-0" />
      ) : MODULE_LENS[cam.id] !== undefined ? (
        // Kamera moduli linzalari (PTZ / o'ng / chap): jonli video
        <PtzLensView lens={MODULE_LENS[cam.id]!} variant="tile" label={cam.long} className="absolute inset-0" />
      ) : cam.id === 'face' ? (
        <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-police-blue/15 text-police-blue">
          <Camera className="w-5 h-5 text-police-cyan" />
          <span className="text-[10px] font-semibold text-slate-200">Planshet</span>
        </span>
      ) : (
        <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-slate-500">
          <VideoOff className="w-4 h-4" />
          <span className="text-[10px]">Signal yo'q</span>
        </span>
      )}
      <span className="absolute left-1.5 top-1 px-1.5 py-0.5 rounded bg-black/80 text-[10px] font-semibold text-white group-hover:bg-police-blue">
        {cam.short}
      </span>
    </button>
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col relative">
      {/* ===== Yuqori satr: kamera manbasi, aloqa, panellar doki ===== */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-tactical-900 border-b border-tactical-700">
        <button
          onClick={() => setActiveCam('face')}
          aria-pressed={activeCam === 'face'}
          title="Planshetning old/orqa kamerasi"
          className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors ${
            activeCam === 'face' ? 'bg-police-blue text-white' : 'text-slate-300 hover:bg-tactical-800'
          }`}
        >
          <Camera className="w-3.5 h-3.5" />
          Planshet kamerasi
        </button>

        {/* Kamera translyatsiyasi holati: robotda nechta operator kuzatyapti, operatorda robot bilan aloqa */}
        <div
          data-cam-link
          title={isViewer ? 'Tasvir robot planshetidan keladi' : "Bu qurilma robot planshet: tasvir operatorlarga uzatiladi"}
          className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border ${
            (isViewer ? remoteState.state === 'live' : broadcast.state === 'online')
              ? 'bg-police-green/10 text-police-green border-police-green/40'
              : 'bg-tactical-850 text-police-amber border-tactical-700'
          }`}
        >
          <Radio className="w-3.5 h-3.5" />
          {isViewer
            ? remoteState.state === 'live'
              ? 'Robot kamerasi: jonli'
              : remoteState.state === 'robot-offline'
              ? 'Robot oflayn'
              : remoteState.state === 'error'
              ? 'Aloqa xatosi'
              : 'Robotga ulanmoqda'
            : broadcast.duplicate
            ? `${broadcast.robotId}: ID takrorlangan!`
            : broadcast.state === 'online'
            ? `${broadcast.robotId} efirda: ${broadcast.viewers} operator`
            : broadcast.state === 'error'
            ? 'Translyatsiya xatosi'
            : 'Translyatsiya ulanmoqda'}
        </div>

        {/* OPERATOR: qaysi robotni kuzatish + uning navigatsiya telemetriyasi (bir manbadan, sinxron) */}
        {isViewer && (
          <div className="flex items-center gap-1.5" data-fleet>
            <select
              value={watchedRobot}
              onChange={(e) => selectedRobotStore.set(e.target.value)}
              title="Kuzatiladigan robot"
              className="px-2 py-1.5 rounded-lg bg-tactical-850 border border-tactical-700 text-[11px] font-semibold text-slate-100"
            >
              {fleet.robots.length === 0 && <option value="">Robotlar topilmadi</option>}
              {fleet.robots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.online ? '●' : '○'} {r.id}
                  {r.online ? '' : ' (oflayn)'}
                </option>
              ))}
            </select>
            {watchedTel?.nav && (
              <div
                data-robot-tel
                title={`Joylashuv: ${watchedTel.nav.lat.toFixed(6)}, ${watchedTel.nav.lon.toFixed(6)} (±${Math.round(watchedTel.nav.acc)} m)`}
                className={`px-2 py-1.5 rounded-lg border text-[11px] font-mono flex items-center gap-2 ${
                  watchedTel.nav.psrc === 'gps'
                    ? 'border-police-green/40 text-police-green'
                    : watchedTel.nav.psrc === 'dead-reckoning'
                    ? 'border-police-amber/50 text-police-amber'
                    : 'border-police-red/50 text-police-red'
                }`}
              >
                <span>{(watchedTel.nav.speed * 3.6).toFixed(1)} km/soat</span>
                <span>{Math.round(watchedTel.nav.heading)}°</span>
                <span>{watchedTel.nav.psrc === 'gps' ? 'GPS' : watchedTel.nav.psrc === 'dead-reckoning' ? 'DR' : 'eski'}</span>
                {watchedTel.battery?.pct !== undefined && <span className="text-slate-300">{Math.round(watchedTel.battery.pct)}%</span>}
              </div>
            )}
          </div>
        )}

        {/* Masofaviy admin: buyruq kelayotganda monitorda ko'rinadi (kim, nima buyruq berdi) */}
        {remote?.admin_active && remote.last && (
          <div
            data-remote-admin
            role="status"
            className="px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 border bg-police-blue/20 text-police-cyan border-police-blue/60"
          >
            <ShieldCheck className="w-4 h-4" />
            <span>Masofaviy admin: {REMOTE_CMD_NAMES[remote.last.cmd] ?? remote.last.cmd}</span>
          </div>
        )}

        <div className="flex items-center gap-1" role="group" aria-label="Panellar">
          {DOCK.map((d) => (
            <button
              key={d.id}
              onClick={() => togglePanel(d.id)}
              aria-pressed={isOpen(d.id)}
              title={`${d.label} paneli`}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 border transition-colors ${
                isOpen(d.id)
                  ? 'bg-tactical-700 text-white border-tactical-600'
                  : 'text-slate-300 border-transparent hover:bg-tactical-800'
              }`}
            >
              {d.icon}
              <span className="hidden md:inline">{d.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* ===== Sahna: Chap (4 ta kamera + PTZ joystik) | O'rta (Katta kamera chapga taqalgan) | O'ng (Virtual Joystik) ===== */}
      <div ref={stageRef} className="relative flex-1 min-h-0 flex flex-row bg-black overflow-hidden select-none">
        
        {/* ========================================================================= */}
        {/* CHAP TOMON: Kichik kameralar + Katta PTZ Joystigi (PTZ faol bo'lsa)        */}
        {/* ========================================================================= */}
        <div
          className={`flex flex-col ${
            activeCam === 'ptz' ? 'justify-start' : 'justify-center'
          } gap-2.5 p-2.5 bg-tactical-900/95 border-r border-tactical-700 z-10 shrink-0 overflow-y-auto transition-all`}
          role="group"
          aria-label="Kichik kameralar"
          style={{ width: activeCam === 'ptz' ? 'clamp(180px, 22vw, 260px)' : 'clamp(130px, 18vw, 210px)' }}
        >
          {leftCameras.map((cam) => renderCameraTile(cam, 'w-full max-w-[210px]'))}

          {/* PTZ KAMERA JOYSTIGI (Iloji boricha katta, o'ta qulay) */}
          {activeCam === 'ptz' && (
            <div className="mt-auto pt-3 border-t border-tactical-700/80 flex flex-col items-center gap-2 animate-in fade-in zoom-in-95 duration-200">
              <div className="w-full flex items-center justify-between text-xs font-mono text-police-cyan px-1">
                <span className="font-bold flex items-center gap-1.5">
                  <SlidersHorizontal className="w-3.5 h-3.5" /> PTZ JOYSTIK
                </span>
                <span className="bg-police-blue/20 px-1.5 py-0.5 rounded border border-police-cyan/30 text-[11px] font-bold">
                  {ptz.pan}° / {ptz.tilt}°
                </span>
              </div>

              {/* Katta Aylana PTZ Joystigi */}
              <div
                ref={ptzBaseRef}
                onPointerDown={handlePtzDown}
                onPointerMove={handlePtzMove}
                onPointerUp={handlePtzUp}
                onPointerCancel={handlePtzUp}
                className="relative w-36 h-36 sm:w-44 sm:h-44 rounded-full bg-tactical-950 border-2 border-police-cyan/50 shadow-[0_0_25px_rgba(0,229,255,0.2)] flex items-center justify-center cursor-grab active:cursor-grabbing touch-none select-none my-1"
              >
                {/* Yo'nalish ko'rsatkichlari */}
                <ArrowUp className="w-4 h-4 text-police-cyan/70 absolute top-2" />
                <ArrowDown className="w-4 h-4 text-police-cyan/70 absolute bottom-2" />
                <ArrowLeft className="w-4 h-4 text-police-cyan/70 absolute left-2" />
                <ArrowRight className="w-4 h-4 text-police-cyan/70 absolute right-2" />
                <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-full border border-police-cyan/25 absolute" />
                <div className="w-10 h-10 rounded-full border border-dashed border-police-cyan/30 absolute" />

                {/* Katta Joystik tutqichi (Knob) */}
                <div
                  className="w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-gradient-to-br from-police-blue to-police-blue/80 border-2 border-police-cyan shadow-lg shadow-police-cyan/50 flex items-center justify-center pointer-events-none transition-transform duration-75"
                  style={{
                    transform: `translate3d(${ptzKnob.x}px, ${ptzKnob.y}px, 0)`
                  }}
                >
                  <div className="w-4 h-4 rounded-full bg-police-cyan shadow-[0_0_10px_#00e5ff]" />
                </div>
              </div>

              {/* Markazga qaytarish tugmasi */}
              <button
                onClick={() => setPTZ((p) => ({ ...p, pan: 0, tilt: 15 }))}
                className="w-full py-1.5 rounded-lg bg-tactical-800 hover:bg-tactical-700 text-police-cyan text-xs font-mono font-semibold border border-tactical-600 transition-colors flex items-center justify-center gap-1.5"
                title="PTZ kamerani 0°, 15° markazga qaytarish"
              >
                <RefreshCw className="w-3 h-3" /> Markazga (0°, 15°)
              </button>
            </div>
          )}
        </div>

        {/* ========================================================================= */}
        {/* O'RTA: Katta ekranli kamera - NVR OSD, ZOOM, FULLSCREEN, LIVE / PLAYBACK, 5S AUTO-HIDE */}
        {/* ========================================================================= */}
        <div
          ref={fullscreenRef}
          data-cam-fullscreen={isFullscreen ? 'on' : undefined}
          // relative va fixed bir vaqtda berilmaydi (aks holda Tailwind tartibida relative yutib, fullscreen ishlamaydi)
          className={`${
            isFullscreen
              ? 'fixed inset-0 m-0 p-0 border-0 rounded-none'
              : 'relative flex-1 min-h-0 h-full'
          } flex flex-col bg-black overflow-hidden`}
          style={
            isFullscreen
              ? { width: '100vw', height: '100dvh', zIndex: 2147483647, margin: 0, padding: 0, border: 0 }
              : undefined
          }
        >
          <div className={`flex-1 min-h-0 w-full h-full flex flex-col ${activeCam === 'face' ? '' : 'invisible'}`}>
            {/* Viewport: oddiy rejimda kadr chapga taqalgan, fullscreen da markazda */}
            <div
              ref={viewportWrapRef}
              className={`bg-black flex-1 min-h-0 w-full h-full flex items-center overflow-hidden relative ${
                isFullscreen ? 'justify-center' : 'justify-start'
              }`}
            >
              <div
                ref={zoomFrameRef}
                className="relative bg-black flex items-center justify-center overflow-hidden"
                style={{
                  aspectRatio: String(videoAspect),
                  width: fitWidth ?? '100%',
                  maxWidth: '100%',
                  maxHeight: '100%'
                }}
              >


                {/* 1-REJIM: PLANSHET KAMERASI (WEBRTC TRANZLYATSIYA) */}
                <div className="absolute inset-0 bg-black" style={zoomStyle}>
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    className={`w-full h-full object-contain transition-transform ${mirrorVideo ? 'scale-x-[-1]' : ''}`}
                  />

                  {cameraLoading && !isViewer && (
                    <div className="absolute inset-0 bg-tactical-950/80 flex flex-col items-center justify-center space-y-2 z-10">
                      <RefreshCw className="w-8 h-8 text-police-cyan animate-spin" />
                      <span className="font-mono text-xs text-white">Planshet kamerasi ochilmoqda...</span>
                    </div>
                  )}

                  {/* OPERATOR: robot kamerasiga ulanish holati */}
                  {cameraLoading && isViewer && (
                    <div className="absolute inset-0 bg-tactical-950/90 flex flex-col items-center justify-center gap-2 p-4 text-center z-10">
                      {remoteState.state === 'robot-offline' ? (
                        <VideoOff className="w-9 h-9 text-slate-500" />
                      ) : remoteState.state === 'error' ? (
                        <AlertTriangle className="w-9 h-9 text-police-red" />
                      ) : (
                        <RefreshCw className="w-8 h-8 text-police-cyan animate-spin" />
                      )}
                      <span className="font-mono text-sm font-bold text-white">
                        {remoteState.state === 'robot-offline'
                          ? 'Robot planshet oflayn'
                          : remoteState.state === 'error'
                          ? "Robot kamerasiga ulanib bo'lmadi"
                          : 'Robot kamerasiga ulanilmoqda...'}
                      </span>
                      <span className="font-mono text-xs text-slate-400 max-w-md">
                        {remoteState.state === 'robot-offline'
                          ? 'Robot planshetida Qalqon ochiq va Sozlamalar > Robotlar parkida "Robot planshet" tanlangan bo\'lishi kerak.'
                          : remoteState.detail ?? 'Tasvir faqat robot planshetidan keladi, bu qurilmaning kamerasi ishlatilmaydi.'}
                      </span>
                    </div>
                  )}

                  {cameraError && (
                    <div className="absolute inset-0 bg-tactical-950/90 flex flex-col items-center justify-center p-4 text-center z-10">
                      <AlertTriangle className="w-10 h-10 text-police-red mb-2" />
                      <span className="font-mono text-sm font-bold text-white">Planshet kamerasiga ulanib bo'lmadi</span>
                      <span className="font-mono text-xs text-slate-400 mt-1 max-w-sm">{cameraError}</span>
                      <button
                        onClick={startFrontalCamera}
                        className="mt-3 px-3 py-1.5 bg-police-blue text-white rounded font-mono text-xs hover:bg-police-blue/80"
                      >
                        Kamerani qayta yuklash
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* AGAR ASOSIY OYNA PLANSHET KAMERASI BO'LMASA */}
          {activeCam !== 'face' && (
            <div
              ref={cameraAreaRef}
              className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-tactical-950 text-center overflow-hidden"
            >
              <div className="w-full h-full flex items-center justify-center px-6" style={zoomStyle}>
                {activeCam === 'panorama' ? (
                  <PanoramaLensView variant="main" label={ALL_CAMERAS.find((c) => c.id === activeCam)?.long ?? '360° Panorama'} />
                ) : MODULE_LENS[activeCam] !== undefined ? (
                  <div className="relative w-full h-full">
                    <PtzLensView
                      lens={MODULE_LENS[activeCam]!}
                      variant="main"
                      label={ALL_CAMERAS.find((c) => c.id === activeCam)?.long ?? 'Kamera'}
                    />
                    {activeCam === 'ptz' && (
                      <div className="absolute inset-4 flex items-center justify-center pointer-events-none">
                        <div className="w-16 h-0.5 bg-police-cyan/40" />
                        <div className="h-16 w-0.5 bg-police-cyan/40 absolute" />
                        <div className="w-32 h-32 rounded-full border border-police-cyan/20 absolute" />
                        {isPtzDragging && (
                          <span className="absolute bottom-2 left-1/2 -translate-x-1/2 text-[11px] font-mono font-bold text-police-cyan bg-black/60 px-2 py-0.5 rounded">
                            PTZ: {ptzKnob.x > 8 ? "O'ngga" : ptzKnob.x < -8 ? 'Chapga' : ''} {ptzKnob.y < -8 ? 'Yuqoriga' : ptzKnob.y > 8 ? 'Pastga' : ''}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-2">
                    <VideoOff className="w-10 h-10 text-slate-500" />
                    <div className="text-sm font-semibold text-slate-200">{ALL_CAMERAS.find((c) => c.id === activeCam)?.long} ulanmagan</div>
                    <div className="text-xs text-slate-400 max-w-xs">
                      Raspberry Pi dan shu tomonning oqimi ulanganda kadr shu yerda ko'rinadi.
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ========================================================================= */}
          {/* NVR KAMERA EKRANI ICHIDAGI HUD OVERLAY (5S AUTO-HIDE, TAP/MOVE BILAN BOSHQARILADI) */}
          {/* ========================================================================= */}
          <div
            ref={cameraOverlayRef}
            onPointerMove={(e) => {
              handleCameraPointerMove();
              handleCameraPanMove(e);
            }}
            onPointerDown={handleCameraPointerDown}
            onPointerUp={handleCameraPointerUp}
            onPointerCancel={handleCameraPointerUp}
            onClick={handleCameraClick}
            onDoubleClick={handleCameraDoubleClick}
            title="G'ildirak yoki ikki marta bosish: kursor nuqtasini yaqinlashtirish. Kattalashtirilganda sudrab suring"
            className={`absolute inset-0 z-30 flex flex-col justify-between p-3 pointer-events-auto select-none ${
              zoom.s > 1 ? (isPanning ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
            }`}
          >
            {/* YUQORI QATOR: NVR SANA-VAQT (DIFFERENCE REJIMI) + REJIMLAR + ZOOM + FULLSCREEN */}
            <div
              onClick={(e) => { e.stopPropagation(); resetOverlayTimer(); }}
              className={`flex flex-wrap items-center justify-between gap-2 transition-all duration-300 ${
                showOverlay ? 'opacity-100 translate-y-0 pointer-events-auto' : 'opacity-0 -translate-y-2 pointer-events-none'
              }`}
            >
              {/* NVR SANA VA VAQT: Orqasidagi rangga qarab har bir harf avtomatik oq yoki qoraga o'zgaradi */}
              <div
                className="font-mono text-xs sm:text-sm font-black tracking-widest uppercase select-none px-2 py-1 rounded bg-black/30 backdrop-blur-xs border border-white/20"
                style={{
                  mixBlendMode: 'difference',
                  color: '#ffffff',
                  textShadow: '0 0 2px rgba(0,0,0,0.9)'
                }}
              >
                CAM-{activeCam.toUpperCase()} • {formatNvrTimestamp(nowTime)}
              </div>

              {/* LIVE INDIKATOR */}
              <div className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-police-red/20 border border-police-red/50 text-police-red text-xs font-bold font-mono">
                <span className="w-2 h-2 rounded-full bg-police-red animate-pulse" />
                JONLI (LIVE)
              </div>

              {/* ZOOM VA FULLSCREEN BUTTONLARI */}
              <div className="flex items-center gap-1 bg-tactical-900/90 p-1 rounded-lg border border-tactical-700 shadow-lg backdrop-blur-md">
                {/* Zoom Out */}
                <button
                  onClick={handleZoomOut}
                  title="Kichraytirish (-)"
                  className="p-1.5 rounded hover:bg-tactical-800 text-slate-300 hover:text-white transition-colors"
                >
                  <ZoomOut className="w-4 h-4" />
                </button>
                {/* Zoom darajasi */}
                <span className="font-mono text-xs text-police-cyan px-1 font-bold">
                  {zoomLevel.toFixed(1)}x
                </span>
                {/* Zoom In */}
                <button
                  onClick={handleZoomIn}
                  title="Kattalashtirish (+)"
                  className="p-1.5 rounded hover:bg-tactical-800 text-slate-300 hover:text-white transition-colors"
                >
                  <ZoomIn className="w-4 h-4" />
                </button>
                {/* Reset Zoom */}
                {zoomLevel > 1 && (
                  <button
                    onClick={() => { resetZoom(); resetOverlayTimer(); }}
                    title="1x ga qaytarish"
                    className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-tactical-800 text-police-cyan hover:bg-tactical-700"
                  >
                    1x
                  </button>
                )}

                <div className="w-[1px] h-4 bg-tactical-700 mx-1" />

                {/* Butun ekranga kattalashtirish (Fullscreen) */}
                <button
                  onClick={handleToggleFullscreen}
                  title={isFullscreen ? "Fullscreen rejimidan chiqish" : "Butun ekranga kattalashtirish"}
                  className="p-1.5 rounded bg-police-blue/20 hover:bg-police-blue/40 text-police-cyan transition-colors"
                >
                  {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {/* LIVE REJIMDA: PASTKI STATISTIKA */}
            <div
              onClick={(e) => { e.stopPropagation(); resetOverlayTimer(); }}
              className={`flex items-center justify-between text-[11px] font-mono px-3 py-1.5 rounded-lg bg-black/60 backdrop-blur-md border border-white/10 transition-all duration-300 ${
                showOverlay ? 'opacity-100 translate-y-0 pointer-events-auto' : 'opacity-0 translate-y-2 pointer-events-none'
              }`}
            >
              <div className="flex items-center gap-2 text-police-cyan">
                <span className="w-2 h-2 rounded-full bg-police-green animate-pulse" />
                <span className="font-bold">JONLI OQIM: {activeCam.toUpperCase()}</span>
                <span className="text-slate-400">| QALQON IIV PATRUL</span>
              </div>
              {activeCam !== 'face' && (
                <button
                  onClick={() => setActiveCam('face')}
                  className="px-2 py-0.5 rounded bg-police-blue text-white text-[10px] font-bold"
                >
                  Planshetga qaytish
                </button>
              )}
            </div>
          </div>
        </div>

        {/* ========================================================================= */}
        {/* O'NG TOMON: PTZ aktiv bo'lganda planshet kamerasi + ROBOT HARAKAT JOYSTIGI */}
        {/* ========================================================================= */}
        <div className="flex-none w-64 sm:w-72 md:w-80 h-full flex flex-col items-center justify-between p-3 bg-tactical-900/95 border-l border-tactical-700 z-10 shrink-0 select-none overflow-y-auto">
          {rightCameras.length > 0 && (
            <div className="w-full flex flex-col gap-2 mb-2 pb-2 border-b border-tactical-700/80 animate-in fade-in zoom-in-95 duration-200">
              <div className="text-[10px] font-mono text-slate-400 flex items-center justify-between px-0.5">
                <span className="font-semibold text-police-cyan">PLANSHET KAMERA</span>
              </div>
              <div className="flex flex-col gap-2 w-full">
                {rightCameras.map((cam) => renderCameraTile(cam, 'w-full shadow-md'))}
              </div>
            </div>
          )}

          {/* Sarlavha, ESP32 statusi va oxirgi komanda */}
          <div className="w-full flex flex-col gap-1.5 mb-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-white flex items-center gap-1.5">
                <Gauge className="w-4 h-4 text-police-cyan" /> Robot Harakati
              </span>
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded font-bold border transition-colors ${
                  lastCommand === 'S'
                    ? 'bg-police-red/15 border-police-red/50 text-police-red'
                    : 'bg-police-blue/30 border-police-cyan/60 text-police-cyan animate-pulse'
                }`}
              >
                {lastCommand === 'S' ? 'STOP' : `CMD: ${lastCommand}`}
              </span>
            </div>

            {/* ESP32 Sim-siz aloqa statusi */}
            <div className="flex items-center justify-between text-[11px] bg-tactical-950/80 px-2 py-1 rounded border border-tactical-700 font-mono">
              <div className="flex items-center gap-1.5">
                <span className={`w-2 h-2 rounded-full ${esp32Connected ? 'bg-police-green animate-pulse' : 'bg-police-amber'}`} />
                <span className="text-slate-300">ESP32:</span>
              </div>
              <span className={`font-bold ${esp32Connected ? 'text-police-green' : 'text-police-amber'}`}>
                {esp32Status}
              </span>
            </div>

            {/* Tezlik darajalari: 1 (50%), 2 (75%), 3 (100%) */}
            <div className="grid grid-cols-3 gap-1 mt-0.5">
              {[
                { lvl: 1 as const, label: '1 (50%)' },
                { lvl: 2 as const, label: '2 (75%)' },
                { lvl: 3 as const, label: '3 (100%)' }
              ].map(({ lvl, label }) => (
                <button
                  key={lvl}
                  type="button"
                  onClick={() => setSpeedLevel(lvl)}
                  className={`py-1 rounded text-[10px] font-bold font-mono transition-colors border ${
                    speedLevel === lvl
                      ? 'bg-police-cyan/20 border-police-cyan text-police-cyan shadow-[0_0_8px_rgba(0,229,255,0.3)]'
                      : 'bg-tactical-850 border-tactical-700 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* VIRTUAL HARAKAT JOYSTIGI */}
          <div className="relative my-1 flex flex-col items-center">
            <div
              ref={driveBaseRef}
              onPointerDown={handleDriveDown}
              onPointerMove={handleDriveMove}
              onPointerUp={handleDriveUp}
              onPointerCancel={handleDriveUp}
              className="relative w-32 h-32 sm:w-36 sm:h-36 rounded-full bg-tactical-950 border-2 border-police-cyan/50 shadow-[0_0_20px_rgba(0,229,255,0.2)] flex items-center justify-center cursor-grab active:cursor-grabbing touch-none select-none"
            >
              {/* Yo'nalish belgilari */}
              <div className="absolute top-1 text-[9px] font-bold text-slate-400 flex flex-col items-center">
                <ArrowUp className="w-3 h-3 text-police-cyan" />
                <span className="text-[7px] font-mono">F</span>
              </div>
              <div className="absolute bottom-1 text-[9px] font-bold text-slate-400 flex flex-col items-center">
                <span className="text-[7px] font-mono">B</span>
                <ArrowDown className="w-3 h-3 text-slate-400" />
              </div>
              <div className="absolute left-1 text-[9px] font-bold text-slate-400 flex items-center gap-0.5">
                <ArrowLeft className="w-3 h-3 text-slate-400" />
                <span className="text-[7px] font-mono">L</span>
              </div>
              <div className="absolute right-1 text-[9px] font-bold text-slate-400 flex items-center gap-0.5">
                <span className="text-[7px] font-mono">R</span>
                <ArrowRight className="w-3 h-3 text-slate-400" />
              </div>

              {/* Diagonal ko'rsatkichlar */}
              <span className="absolute top-2 left-2 text-[8px] text-slate-500 font-mono font-bold">G</span>
              <span className="absolute top-2 right-2 text-[8px] text-slate-500 font-mono font-bold">I</span>
              <span className="absolute bottom-2 left-2 text-[8px] text-slate-500 font-mono font-bold">H</span>
              <span className="absolute bottom-2 right-2 text-[8px] text-slate-500 font-mono font-bold">J</span>

              {/* Ichki markaz halqalari */}
              <div className="w-20 h-20 rounded-full border border-police-cyan/20 absolute" />
              <div className="w-8 h-8 rounded-full border border-dashed border-police-cyan/35 absolute" />

              {/* Joystik tutqichi (Knob) */}
              <div
                className="w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-gradient-to-br from-police-blue to-police-blue/80 border-2 border-police-cyan shadow-lg shadow-police-cyan/50 flex items-center justify-center pointer-events-none transition-transform duration-75"
                style={{
                  transform: `translate3d(${driveKnob.x}px, ${driveKnob.y}px, 0)`
                }}
              >
                <div className="w-3 h-3 rounded-full bg-police-cyan shadow-[0_0_8px_#00e5ff]" />
              </div>
            </div>

            <p className="text-[9px] text-slate-400 mt-0.5 text-center font-mono">
              Joystik yoki: <span className="text-police-cyan">W A S D Q E</span>
            </p>
          </div>

          {/* SENSORLI TUGMALAR (Tezkor bosish: Oldinga, Orqaga, Egri burilishlar va Katta STOP) */}
          <div className="w-full flex flex-col gap-1 my-1">
            <div className="grid grid-cols-3 gap-1">
              <button
                type="button"
                onPointerDown={(e) => { e.preventDefault(); sendManualMecanum('G'); }}
                onPointerUp={(e) => { e.preventDefault(); releaseManualMecanum(); }}
                onPointerLeave={releaseManualMecanum}
                onPointerCancel={releaseManualMecanum}
                title="Oldinga-chapga egri burilish (G)"
                className="py-1.5 px-1 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 active:bg-police-cyan/30 text-police-cyan text-xs font-bold font-mono flex flex-col items-center justify-center select-none touch-none"
              >
                <span>↖️ G</span>
              </button>
              <button
                type="button"
                onPointerDown={(e) => { e.preventDefault(); sendManualMecanum('F'); }}
                onPointerUp={(e) => { e.preventDefault(); releaseManualMecanum(); }}
                onPointerLeave={releaseManualMecanum}
                onPointerCancel={releaseManualMecanum}
                title="To'g'ri oldinga (W / F)"
                className="py-1.5 px-1 rounded-lg border border-police-cyan/40 bg-tactical-850 hover:bg-police-blue/40 active:bg-police-cyan/30 text-white text-xs font-bold font-mono flex flex-col items-center justify-center select-none touch-none shadow-[0_0_10px_rgba(0,229,255,0.15)]"
              >
                <ArrowUp className="w-4 h-4 text-police-cyan" />
              </button>
              <button
                type="button"
                onPointerDown={(e) => { e.preventDefault(); sendManualMecanum('I'); }}
                onPointerUp={(e) => { e.preventDefault(); releaseManualMecanum(); }}
                onPointerLeave={releaseManualMecanum}
                onPointerCancel={releaseManualMecanum}
                title="Oldinga-o'ngga egri burilish (I)"
                className="py-1.5 px-1 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 active:bg-police-cyan/30 text-police-cyan text-xs font-bold font-mono flex flex-col items-center justify-center select-none touch-none"
              >
                <span>I ↗️</span>
              </button>
            </div>

            <div className="grid grid-cols-3 gap-1">
              <button
                type="button"
                onPointerDown={(e) => { e.preventDefault(); sendManualMecanum('L'); }}
                onPointerUp={(e) => { e.preventDefault(); releaseManualMecanum(); }}
                onPointerLeave={releaseManualMecanum}
                onPointerCancel={releaseManualMecanum}
                title="Chapga burilish (Chap 50%, O'ng 100%) (A / L)"
                className="py-1.5 px-1 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 active:bg-police-cyan/30 text-white text-xs font-bold font-mono flex items-center justify-center select-none touch-none"
              >
                <ArrowLeft className="w-4 h-4 text-police-cyan" />
              </button>
              <button
                type="button"
                onClick={() => sendManualMecanum('S')}
                title="Favqulodda to'xtash (STOP)"
                className="py-1.5 px-1 rounded-lg border border-police-red bg-police-red/20 hover:bg-police-red/35 active:bg-police-red text-police-red hover:text-white font-extrabold text-xs flex items-center justify-center gap-1 select-none shadow-[0_0_12px_rgba(255,23,68,0.3)] transition-all"
              >
                <Square className="w-3.5 h-3.5 fill-current" /> STOP
              </button>
              <button
                type="button"
                onPointerDown={(e) => { e.preventDefault(); sendManualMecanum('R'); }}
                onPointerUp={(e) => { e.preventDefault(); releaseManualMecanum(); }}
                onPointerLeave={releaseManualMecanum}
                onPointerCancel={releaseManualMecanum}
                title="O'ngga burilish (Chap 100%, O'ng 50%) (D / R)"
                className="py-1.5 px-1 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 active:bg-police-cyan/30 text-white text-xs font-bold font-mono flex items-center justify-center select-none touch-none"
              >
                <ArrowRight className="w-4 h-4 text-police-cyan" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-1">
              <button
                type="button"
                onPointerDown={(e) => { e.preventDefault(); sendManualMecanum('H'); }}
                onPointerUp={(e) => { e.preventDefault(); releaseManualMecanum(); }}
                onPointerLeave={releaseManualMecanum}
                onPointerCancel={releaseManualMecanum}
                title="Orqaga-chapga burilish (H)"
                className="py-1.5 px-1 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 active:bg-police-cyan/30 text-slate-300 text-xs font-bold font-mono flex flex-col items-center justify-center select-none touch-none"
              >
                <span>↙️ H</span>
              </button>
              <button
                type="button"
                onPointerDown={(e) => { e.preventDefault(); sendManualMecanum('B'); }}
                onPointerUp={(e) => { e.preventDefault(); releaseManualMecanum(); }}
                onPointerLeave={releaseManualMecanum}
                onPointerCancel={releaseManualMecanum}
                title="To'g'ri orqaga (S / B)"
                className="py-1.5 px-1 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 active:bg-police-cyan/30 text-white text-xs font-bold font-mono flex items-center justify-center select-none touch-none"
              >
                <ArrowDown className="w-4 h-4 text-police-cyan" />
              </button>
              <button
                type="button"
                onPointerDown={(e) => { e.preventDefault(); sendManualMecanum('J'); }}
                onPointerUp={(e) => { e.preventDefault(); releaseManualMecanum(); }}
                onPointerLeave={releaseManualMecanum}
                onPointerCancel={releaseManualMecanum}
                title="Orqaga-o'ngga burilish (J)"
                className="py-1.5 px-1 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 active:bg-police-cyan/30 text-slate-300 text-xs font-bold font-mono flex flex-col items-center justify-center select-none touch-none"
              >
                <span>J ↘️</span>
              </button>
            </div>
          </div>

          {/* Qo'shimcha tugmalar: Signal, Fara, Minora U/D */}
          <div className="w-full flex flex-col gap-1 mt-auto pt-1 border-t border-tactical-800">
            <div className="grid grid-cols-2 gap-1">
              <button
                type="button"
                onClick={toggleHorn}
                title="Signal berish"
                className={`py-1.5 px-2 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                  hornActive
                    ? 'bg-police-amber text-tactical-950 border-police-amber font-bold shadow-[0_0_8px_rgba(255,171,0,0.5)]'
                    : 'bg-tactical-850 border-tactical-700 hover:bg-tactical-800 text-slate-200'
                }`}
              >
                <Volume2 className="w-3.5 h-3.5" /> Signal
              </button>
              <button
                type="button"
                onClick={toggleLight}
                title="Fara chirog'ini yoqish/o'chirish"
                className={`py-1.5 px-2 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                  lightActive
                    ? 'bg-police-cyan text-tactical-950 border-police-cyan font-bold shadow-[0_0_8px_rgba(0,229,255,0.5)]'
                    : 'bg-tactical-850 border-tactical-700 hover:bg-tactical-800 text-slate-200'
                }`}
              >
                <Lightbulb className="w-3.5 h-3.5" /> Fara
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1">
              <button
                type="button"
                onClick={() => sendMecanumCommand('U')}
                title="Teleskopik minorani ko'tarish (U)"
                className="py-1 px-2 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 text-slate-300 text-[11px] font-semibold flex items-center justify-center gap-1 transition-colors"
              >
                <ChevronsUp className="w-3.5 h-3.5 text-police-cyan" /> Minora (U)
              </button>
              <button
                type="button"
                onClick={() => sendMecanumCommand('D')}
                title="Teleskopik minorani tushirish (D)"
                className="py-1 px-2 rounded-lg border border-tactical-700 bg-tactical-850 hover:bg-tactical-800 text-slate-300 text-[11px] font-semibold flex items-center justify-center gap-1 transition-colors"
              >
                <ChevronsDown className="w-3.5 h-3.5 text-police-cyan" /> Minora (D)
              </button>
            </div>
          </div>
        </div>

        {/* ===== Suzuvchi panellar (video ustida, sudrab surish mumkin) ===== */}
        <div className="absolute inset-0 pointer-events-none">
          <FloatingPanel id="sensors" title="Sensorlar & Holat" icon={<Activity className="w-4 h-4" />} open={isOpen('sensors')} onClose={() => closePanel('sensors')} anchor="bl" width={320}>
            <div className="flex flex-col gap-3">
              {/* Masofaviy admin kaliti: robot yonidagi operator internet orqali boshqaruvni o'chira oladi (STOP baribir ishlaydi) */}
              <div className="rounded-lg border border-tactical-700 bg-tactical-850 px-3 py-2 text-xs flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold text-slate-100">Masofaviy admin</div>
                  <div className="text-[11px] text-slate-400">
                    {!remote
                      ? 'Pi ga ulanilmagan'
                      : !remote.enabled
                      ? "Pi da token o'rnatilmagan, masofaviy kirish o'chiq"
                      : remote.allowed
                      ? 'Internet orqali boshqarishga ruxsat berilgan'
                      : 'Taqiqlangan, faqat STOP ishlaydi'}
                  </div>
                </div>
                <button
                  disabled={!remote || !remote.enabled}
                  onClick={() => setRemoteAllowed(!remote?.allowed)}
                  aria-pressed={!!remote?.allowed}
                  data-remote-toggle
                  className={`shrink-0 px-3 py-1.5 rounded-lg border font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                    remote?.allowed
                      ? 'bg-police-blue border-police-blue text-white'
                      : 'bg-tactical-900 border-tactical-600 text-slate-300'
                  }`}
                >
                  {remote?.allowed ? 'Ruxsat' : 'Taqiq'}
                </button>
              </div>

              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                <dt className="text-slate-400 flex items-center gap-1"><Compass className="w-3 h-3" /> Yo'nalish</dt>
                <dd className="text-right text-slate-100">{gps.isReal && gps.heading !== null ? `${String(gps.heading).padStart(3, '0')}°` : '—'}</dd>
                <dt className="text-slate-400">Komanda</dt>
                <dd className="text-right text-police-cyan font-semibold">{lastCommand}</dd>
                <dt className="text-slate-400 flex items-center gap-1"><MapPin className="w-3 h-3" /> GPS</dt>
                <dd className="text-right text-slate-100">{gps.isReal ? `${gps.latitude.toFixed(5)}, ${gps.longitude.toFixed(5)}` : gps.status === 'SEARCHING' ? 'qidirilmoqda…' : gps.error || "GPS yo'q"}</dd>
                <dt className="text-slate-400">Aniqlik</dt>
                <dd className="text-right text-slate-100">{gps.isReal && gps.accuracy ? `±${gps.accuracy} m` : '—'}</dd>
              </dl>

              <button
                onClick={startRealGPS}
                className="w-full px-3 py-1.5 rounded-lg border border-tactical-700 bg-tactical-850 text-xs font-medium text-slate-200 hover:bg-tactical-800 flex items-center justify-center gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${gps.status === 'SEARCHING' ? 'animate-spin' : ''}`} />
                GPS ni qayta ulash
              </button>
            </div>
          </FloatingPanel>
          <FloatingPanel id="log" title="Serial jurnal" icon={<ScrollText className="w-4 h-4" />} open={isOpen('log')} onClose={() => closePanel('log')} anchor="tr" width={380}>
            <div className="flex flex-col gap-2 text-[11px]">
              <div className="rounded-lg bg-tactical-950 border border-tactical-800 p-2 overflow-y-auto max-h-64 space-y-1">
                {logs.slice(0, 15).map((log) => (
                  <div key={log.id} className="flex items-start gap-1.5">
                    <span className="text-slate-500 shrink-0">{log.time}</span>
                    <span
                      className={`px-1 rounded text-[9px] font-semibold shrink-0 ${
                        log.level === 'error'
                          ? 'bg-police-red/15 text-police-red'
                          : log.level === 'warn'
                          ? 'bg-police-amber/15 text-police-amber'
                          : log.level === 'success'
                          ? 'bg-police-green/15 text-police-green'
                          : 'bg-tactical-800 text-slate-300'
                      }`}
                    >
                      {log.source}
                    </span>
                    <span
                      className={`break-words min-w-0 ${
                        log.level === 'error' ? 'text-police-red' : log.level === 'warn' ? 'text-police-amber' : log.level === 'success' ? 'text-police-green' : 'text-slate-300'
                      }`}
                    >
                      {log.text}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </FloatingPanel>
        </div>
      </div>
    </div>
  );
};
