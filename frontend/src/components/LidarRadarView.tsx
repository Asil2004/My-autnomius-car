import React, { useEffect, useRef, useState, useCallback } from 'react';
import { useRobot } from '../context/RobotContext';
import {
  Radar,
  Battery,
  AlertTriangle,
  Cpu,
  Usb,
  CheckCircle2,
  XCircle,
  Wifi,
  Radio,
  RefreshCw,
  Search,
  ChevronDown,
  ChevronUp,
  Info,
  Check
} from 'lucide-react';
import { lidarSerialService, type LidarFrameData } from '../services/lidarSerialService';
import type { LidarPoint } from '../types/robot';

export const LidarRadarView: React.FC = () => {
  const { battery, addLog } = useRobot();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Nuqtalar faqat haqiqiy LiDAR dan (Web Serial yoki WebSocket). Port yopiq bo'lsa radar bo'sh
  const pointsRef = useRef<LidarPoint[]>([]);

  // Port Holati
  const [isPortOpen, setIsPortOpen] = useState(() => lidarSerialService.isOpen());
  const [isOpening, setIsOpening] = useState(false);
  const [portName, setPortName] = useState<string>(() => lidarSerialService.getPortName());
  const [portError, setPortError] = useState<string | null>(null);

  // Oldindan ruxsat berilgan apparat portlari ro'yxati
  const [knownPorts, setKnownPorts] = useState<Array<{ id: string; name: string; type: 'serial' | 'usb'; raw: any }>>([]);
  const [isScanningPorts, setIsScanningPorts] = useState(false);

  // Raspberry Pi 5 Ping tekshiruvi holati
  const [piPingStatus, setPiPingStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [isPingingPi, setIsPingingPi] = useState(false);
  const [showHelpGuide, setShowHelpGuide] = useState(false);

  // Brauzer imkoniyatlari
  const capabilities = useRef(lidarSerialService.getCapabilities()).current;

  // WebSocket URL (Cloudflare HTTPS Gateway yoki lokal Pi 5)
  const [wsUrl, setWsUrl] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const { hostname, host, search, protocol } = window.location;
      const isHttps = protocol === 'https:';

      // 0. URL parametri ?gw=...
      try {
        const sp = new URLSearchParams(search);
        const urlGw = sp.get('gw');
        if (urlGw) {
          const cleanGw = urlGw.trim().replace(/\/+$/, '');
          const prefix = cleanGw.startsWith('https://') ? 'wss://' : 'ws://';
          return cleanGw.replace(/^https?:\/\//i, prefix).replace(/:8000\/?.*$/i, '') + '/ws';
        }
      } catch {}

      // 1. nspi.uz domeni
      if (hostname.includes('nspi.uz')) {
        return `wss://${host}/ws`;
      }

      // 2. localStorage gateway
      const savedGw = localStorage.getItem('qalqon_gateway_url');
      if (savedGw && savedGw.trim().startsWith('http')) {
        const cleanGw = savedGw.trim().replace(/\/+$/, '');
        const prefix = cleanGw.startsWith('https://') ? 'wss://' : 'ws://';
        return cleanGw.replace(/^https?:\/\//i, prefix).replace(/:8000\/?.*$/i, '') + '/ws';
      }

      // 3. localStorage dan saqlangan WebSocket
      const savedWs = localStorage.getItem('qalqon_lidar_ws');
      if (savedWs && savedWs.trim()) {
        const cleanWs = savedWs.trim();
        // HTTPS sahifada faqat wss:// ruxsat etiladi (Mixed Content xatosini oldini olish)
        if (!isHttps || cleanWs.startsWith('wss://')) {
          return cleanWs;
        } else if (isHttps && cleanWs.startsWith('ws://')) {
          try { localStorage.removeItem('qalqon_lidar_ws'); } catch {}
        }
      }

      // 4. Lokal Wi-Fi IP (faqat HTTP bo'lsa)
      const piIp = localStorage.getItem('qalqon_pi_ip');
      if (piIp && !isHttps) return `ws://${piIp}:8000/ws`;

      // 5. GitHub Pages bo'lsa va hali gateway bo'lmasa
      if (hostname.endsWith('.github.io')) {
        return '';
      }

      return `${isHttps ? 'wss' : 'ws'}://${host}${host.includes(':') ? '' : ':8000'}/ws`;
    }
    return '';
  });

  // Gateway yangilanganda wsUrl ni avtomatik sinxronlash va ulash
  useEffect(() => {
    const syncWithGateway = () => {
      try {
        if (typeof window === 'undefined') return;
        if (window.location.hostname.includes('nspi.uz')) {
          const u = `wss://${window.location.host}/ws`;
          setWsUrl(u);
          if (!lidarSerialService.getIsWsConnected()) lidarSerialService.connectWebSocket(u).catch(() => {});
          return;
        }
        const savedGw = localStorage.getItem('qalqon_gateway_url');
        if (savedGw && savedGw.trim().startsWith('http')) {
          const cleanGw = savedGw.trim().replace(/\/+$/, '');
          const prefix = cleanGw.startsWith('https://') ? 'wss://' : 'ws://';
          const targetWs = cleanGw.replace(/^https?:\/\//i, prefix).replace(/:8000\/?.*$/i, '') + '/ws';
          setWsUrl(targetWs);
          if (!lidarSerialService.getIsWsConnected()) {
            lidarSerialService.connectWebSocket(targetWs).catch(() => {});
          }
        }
      } catch (_) {}
    };
    syncWithGateway();
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', syncWithGateway);
      window.addEventListener('qalqon_gateway_updated', syncWithGateway);
      return () => {
        window.removeEventListener('storage', syncWithGateway);
        window.removeEventListener('qalqon_gateway_updated', syncWithGateway);
      };
    }
  }, []);

  // Real-vaqt telemetriyasi
  const [liveRateHz, setLiveRateHz] = useState<number>(10.0);
  const [liveSpeedRpm, setLiveSpeedRpm] = useState<number>(600);
  const [livePackets, setLivePackets] = useState<number>(0);
  const [liveCrcErrors, setLiveCrcErrors] = useState<number>(0);
  const [stopCm, setStopCmState] = useState<number>(() => lidarSerialService.getStopCm());
  const stopCmRef = useRef(stopCm);
  stopCmRef.current = stopCm;
  const [hardwareSectors, setHardwareSectors] = useState<{ front: number; right: number; rear: number; left: number } | null>(null);
  const [evasionDir, setEvasionDir] = useState<'CLEAR' | 'LEFT' | 'RIGHT' | 'REVERSE'>('CLEAR');

  const handleStopCmChange = (nextCm: number) => {
    setStopCmState(nextCm);
    lidarSerialService.setStopCm(nextCm);
  };


  // Aniqlangan portlarni qayta skanerlash
  const refreshKnownPorts = useCallback(async () => {
    setIsScanningPorts(true);
    try {
      const list = await lidarSerialService.getKnownPorts();
      setKnownPorts(list);
    } catch (_) {}
    finally {
      setIsScanningPorts(false);
    }
  }, []);

  // Kadrlar kelganda qabul qilish listeneri
  useEffect(() => {
    const unsubFrame = lidarSerialService.subscribeFrame((data: LidarFrameData) => {
      pointsRef.current = data.points;
      setHardwareSectors(data.sectors);
      setLiveRateHz(data.rateHz);
      setLiveSpeedRpm(data.speedRpm);
      setLivePackets(data.packetsReceived);
      setLiveCrcErrors(data.crcErrors);
      setEvasionDir(lidarSerialService.getObstacleInfo().evasion);
      setIsPortOpen(true);
      setPortName(lidarSerialService.getPortName());
    });
    if (lidarSerialService.isOpen()) {
      setIsPortOpen(true);
      setPortName(lidarSerialService.getPortName());
    }

    refreshKnownPorts();

    // USB / Serial ulanish/uzilish hodisalarini kuzatish
    const nav = typeof navigator !== 'undefined' ? (navigator as any) : null;
    const onDeviceChange = () => {
      refreshKnownPorts();
      if (!lidarSerialService.isOpen()) {
        setIsPortOpen(false);
        setPortName('');
      }
    };

    if (nav?.serial?.addEventListener) {
      nav.serial.addEventListener('connect', onDeviceChange);
      nav.serial.addEventListener('disconnect', onDeviceChange);
    }
    if (nav?.usb?.addEventListener) {
      nav.usb.addEventListener('connect', onDeviceChange);
      nav.usb.addEventListener('disconnect', onDeviceChange);
    }

    return () => {
      unsubFrame();
      if (nav?.serial?.removeEventListener) {
        nav.serial.removeEventListener('connect', onDeviceChange);
        nav.serial.removeEventListener('disconnect', onDeviceChange);
      }
      if (nav?.usb?.removeEventListener) {
        nav.usb.removeEventListener('connect', onDeviceChange);
        nav.usb.removeEventListener('disconnect', onDeviceChange);
      }
    };
  }, [refreshKnownPorts]);

  // USB / OTG Portni ochish (Web Serial yoki WebUSB @ 230400 bps)
  const handleOpenPort = useCallback(async () => {
    try {
      setIsOpening(true);
      setPortError(null);

      const res = await lidarSerialService.openPort(230400);
      setIsPortOpen(true);
      setPortName(res.portName);
      addLog('SERIAL', 'success', `LiDAR porti ochildi: ${res.portName}`);
      refreshKnownPorts();
    } catch (err: any) {
      const msg = err?.message || 'LiDAR portini ochishda xatolik yuz berdi';
      setPortError(msg);
      addLog('SERIAL', 'error', `LiDAR xatosi: ${msg}`);
    } finally {
      setIsOpening(false);
    }
  }, [addLog, refreshKnownPorts]);

  // Mavjud aniqlangan portni ochish
  const handleOpenExistingPort = useCallback(async (item: { type: 'serial' | 'usb'; raw: any }) => {
    try {
      setIsOpening(true);
      setPortError(null);

      const res = await lidarSerialService.openExistingPort(item, 230400);
      setIsPortOpen(true);
      setPortName(res.portName);
      addLog('SERIAL', 'success', `LiDAR porti ochildi: ${res.portName}`);
    } catch (err: any) {
      const msg = err?.message || 'LiDAR portini ochishda xatolik yuz berdi';
      setPortError(msg);
      addLog('SERIAL', 'error', `LiDAR xatosi: ${msg}`);
    } finally {
      setIsOpening(false);
    }
  }, [addLog]);

  const sanitizeUrl = (input: string): string => {
    let clean = input.trim();
    if (clean.includes('.trycloudflare.com')) {
      clean = clean.replace(/:8000\/?.*$/i, '').replace(/^ws:\/\//i, 'wss://');
      if (!clean.startsWith('wss://') && !clean.startsWith('https://')) {
        clean = 'wss://' + clean.replace(/^\/+/, '');
      }
      if (!clean.endsWith('/ws')) {
        clean = clean.replace(/\/+$/, '') + '/ws';
      }
    }
    return clean;
  };

  // Raspberry Pi LiDAR Serverini tekshirish (Ping)
  const handlePingPi = useCallback(async () => {
    try {
      setIsPingingPi(true);
      setPiPingStatus(null);
      const cleanUrl = sanitizeUrl(wsUrl);
      if (cleanUrl !== wsUrl) setWsUrl(cleanUrl);
      const res = await lidarSerialService.pingPiStatus(cleanUrl);
      if (res.ok && res.status) {
        const s = res.status;
        const isRobotOnline = s.robot_online || s.status === 'ONLINE';
        if (isRobotOnline) {
          setPiPingStatus({
            ok: true,
            text: `✅ Pi 5 Aloqada! Sensor: ${s.port || '/dev/ttyUSB0'} (Rejim: ${s.mode || 'MANUAL'}, ${s.rate_hz || 10} Hz)`
          });
        } else if (s.cloud_relay) {
          setPiPingStatus({
            ok: false,
            text: `⚠️ Cloud Server (${cleanUrl}) faol, lekin Pi 5 hali ulanmagan. Pi 5 da 'sudo bash start_brain.sh' yoki vps_uplink ni ishga tushiring.`
          });
        } else {
          setPiPingStatus({
            ok: true,
            text: `Pi Aloqada! Holat: ${s.status || 'ONLINE'}`
          });
        }
      } else {
        const isCloudflare = cleanUrl.includes('.trycloudflare.com');
        const customHelp = isCloudflare
          ? " (Eslatma: Cloudflare tunnel har safar 'start_brain.sh' boshlanganda yangilanadi va :8000 porti kerak emas. Agar 'jarvis.nspi.uz' tizimida bo'lsangiz, quyidagi '🌐 Jarvis Cloud' tugmasini bosing!)"
          : '';
        setPiPingStatus({
          ok: false,
          text: `Pi 5 bilan aloqa yo'q: ${res.error || 'Ulanib bo‘lmadi'}.${customHelp} Server manzilini tekshiring yoki Pi 5 terminalida 'sudo bash start_brain.sh' ishga tushganligiga ishonch hosil qiling.`
        });
      }
    } catch (err: any) {
      setPiPingStatus({
        ok: false,
        text: `Xatolik: ${err?.message || 'Ulanib bo‘lmadi'}`
      });
    } finally {
      setIsPingingPi(false);
    }
  }, [wsUrl]);

  // WebSocket (Raspberry Pi / PC) orqali ulanish
  const handleConnectWs = useCallback(async () => {
    try {
      setIsOpening(true);
      setPortError(null);
      const cleanUrl = sanitizeUrl(wsUrl);
      if (cleanUrl !== wsUrl) setWsUrl(cleanUrl);

      const res = await lidarSerialService.connectWebSocket(cleanUrl);
      setIsPortOpen(true);
      setPortName(res.portName);
      addLog('SERIAL', 'success', `LiDAR WebSocket ko'prigiga ulandi: ${res.portName}`);
    } catch (err: any) {
      const msg = err?.message || 'WebSocket ko‘prigiga ulanishda xatolik';
      setPortError(msg);
      addLog('SERIAL', 'error', `LiDAR xatosi: ${msg}`);
    } finally {
      setIsOpening(false);
    }
  }, [wsUrl, addLog]);

  // Portni yopish
  const handleClosePort = useCallback(async () => {
    try {
      await lidarSerialService.closePort();
      setIsPortOpen(false);
      setPortName('');
      setHardwareSectors(null);
      pointsRef.current = [];
      addLog('SERIAL', 'info', 'LiDAR apparat ulanishi uzildi.');
    } catch (err: any) {
      console.warn('Portni yopishda xatolik:', err);
    }
  }, [addLog]);

  // HTML5 Canvas Radar render sikli (Barqaror 30 FPS)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    let animationId: number;
    let sweepAngle = 0;
    let lastTime = performance.now();
    const frameInterval = 1000 / 30;

    const render = (currentTime: number) => {
      animationId = requestAnimationFrame(render);

      if (document.hidden) return;

      const elapsed = currentTime - lastTime;
      if (elapsed < frameInterval - 1) return;
      lastTime = currentTime - (elapsed % frameInterval);

      const width = canvas.width;
      const height = canvas.height;
      const cx = width / 2;
      const cy = height / 2;
      const maxRadius = Math.min(cx, cy) - 20;

      // Fon
      ctx.fillStyle = '#070b12';
      ctx.fillRect(0, 0, width, height);

      // Masofa halqalari (1m..5m)
      const rings = 5;
      for (let i = 1; i <= rings; i++) {
        const r = (maxRadius / rings) * i;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        ctx.strokeStyle = i === rings ? 'rgba(0, 229, 255, 0.4)' : 'rgba(43, 60, 94, 0.4)';
        ctx.lineWidth = 1;
        ctx.setLineDash(i % 2 === 0 ? [4, 4] : []);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.font = '10px monospace';
        ctx.fillStyle = 'rgba(0, 229, 255, 0.6)';
        ctx.fillText(`${i}m`, cx + 6, cy - r + 12);
      }

      // O'q chiziqlari
      ctx.strokeStyle = 'rgba(43, 60, 94, 0.5)';
      ctx.beginPath();
      ctx.moveTo(cx, 15);
      ctx.lineTo(cx, height - 15);
      ctx.moveTo(15, cy);
      ctx.lineTo(width - 15, cy);
      ctx.stroke();

      // Burchaklar
      ctx.fillStyle = '#94a3b8';
      ctx.font = '10px monospace';
      ctx.fillText('0° (OLD)', cx - 22, 14);
      ctx.fillText('180° (ORQA)', cx - 30, height - 4);
      ctx.fillText('270° (CHAP)', 4, cy - 4);
      ctx.fillText('90° (O\'NG)', width - 60, cy - 4);

      // Radar nuri sweep gradienti
      sweepAngle = (sweepAngle + 0.05) % (2 * Math.PI);
      const sweepGradient = ctx.createRadialGradient(cx, cy, 10, cx, cy, maxRadius);
      sweepGradient.addColorStop(0, 'rgba(0, 229, 255, 0.25)');
      sweepGradient.addColorStop(1, 'rgba(0, 229, 255, 0.0)');

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, maxRadius, sweepAngle - 0.4, sweepAngle);
      ctx.closePath();
      ctx.fillStyle = sweepGradient;
      ctx.fill();

      // Nur chizig'i
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(
        cx + Math.cos(sweepAngle) * maxRadius,
        cy + Math.sin(sweepAngle) * maxRadius
      );
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();

      // Haqiqiy LiDAR nuqtalari (360 gradus)
      const currentPoints = pointsRef.current || [];
      for (let j = 0; j < currentPoints.length; j++) {
        const pt = currentPoints[j];
        if (!pt || pt.distance <= 0.02) continue;

        const rad = ((pt.angle - 90) * Math.PI) / 180;
        const distRatio = Math.min(pt.distance, 5.0) / 5.0;
        const px = cx + Math.cos(rad) * (distRatio * maxRadius);
        const py = cy + Math.sin(rad) * (distRatio * maxRadius);

        const stopM = stopCmRef.current / 100;
        ctx.beginPath();
        if (pt.distance <= stopM) {
          ctx.fillStyle = '#ff2238'; // Xavfli to'siq (<= stopCm)
          ctx.arc(px, py, 4, 0, 2 * Math.PI);
          ctx.fill();
        } else if (pt.distance < 1.2) {
          ctx.fillStyle = '#ffb300';
          ctx.arc(px, py, 3, 0, 2 * Math.PI);
          ctx.fill();
        } else {
          ctx.fillStyle = '#00e676';
          ctx.arc(px, py, 2, 0, 2 * Math.PI);
          ctx.fill();
        }
      }

      // Xavfsizlik tormoz doirasi (Stop Radius)
      const safetyR = (Math.min(stopCmRef.current / 100, 5.0) / 5.0) * maxRadius;
      ctx.beginPath();
      ctx.arc(cx, cy, safetyR, 0, 2 * Math.PI);
      ctx.strokeStyle = 'rgba(255, 34, 56, 0.45)';
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.setLineDash([]);

      // Markaziy robot korpusi
      ctx.fillStyle = '#1d63ff';
      ctx.fillRect(cx - 8, cy - 12, 16, 24);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1;
      ctx.strokeRect(cx - 8, cy - 12, 16, 24);

      // Shinalar
      ctx.fillStyle = '#64748b';
      ctx.fillRect(cx - 12, cy - 12, 3, 8);
      ctx.fillRect(cx + 9, cy - 12, 3, 8);
      ctx.fillRect(cx - 12, cy + 4, 3, 8);
      ctx.fillRect(cx + 9, cy + 4, 3, 8);
    };

    animationId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(animationId);
  }, []);

  const activeSectors = isPortOpen ? hardwareSectors : null;
  const stopM = stopCm / 100;
  const isDangerBlocked = !!activeSectors && activeSectors.front <= stopM;
  const fmtM = (v: number | undefined) => (v === undefined ? '—' : `${v.toFixed(2)} m`);

  return (
    <div className="flex-1 flex flex-col lg:flex-row gap-4 p-3 sm:p-5 overflow-y-auto max-w-6xl mx-auto w-full select-none">
      {/* CHAP USTUN: 360° LiDAR Radar va Port Boshqaruvi */}
      <div className="hud-panel rounded-xl p-4 flex-1 flex flex-col items-center justify-between">
        {/* Yuqori Panel: Skaner Nomi va Tezkor Port Ochish Tugmasi */}
        <div className="w-full flex flex-wrap items-center justify-between gap-2 pb-2 mb-2 border-b border-tactical-700/60 font-mono text-xs">
          <div className="flex items-center space-x-2">
            <Radar className="w-4 h-4 text-police-cyan animate-spin" />
            <span className="font-bold text-white tracking-wider">
              360° LDROBOT STL-19P LAZER SKANER
            </span>
          </div>

          {/* Port Boshqaruv Tugmalari */}
          <div className="flex items-center gap-2">
            {isPortOpen ? (
              <div className="flex items-center gap-1.5 bg-emerald-950/80 border border-emerald-500/80 px-2 py-1 rounded text-emerald-300 font-bold text-[11px] shadow-[0_0_12px_rgba(0,230,118,0.4)]">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>PORT OCHIQ ({portName || 'CP2102 @ 230400 bps'})</span>
                <button
                  onClick={handleClosePort}
                  className="ml-1 px-1.5 py-0.5 rounded bg-rose-900/80 hover:bg-rose-800 text-rose-200 text-[10px] transition-all"
                  title="LiDAR Portini Yopish"
                >
                  Yopish
                </button>
              </div>
            ) : (
              <button
                onClick={handleOpenPort}
                disabled={isOpening}
                className="flex items-center gap-1.5 bg-police-blue hover:bg-blue-600 text-white font-bold text-xs px-3 py-1.5 rounded-lg border border-police-cyan shadow-[0_0_14px_rgba(29,99,255,0.8)] transition-all active:scale-95 animate-pulse"
                title="Haqiqiy LiDAR USB/COM portini ochish"
              >
                <Usb className="w-4 h-4 text-white" />
                <span>{isOpening ? 'Port qidirilmoqda...' : '⚡ LIDAR PORTINI OCHISH'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Xatolik xabarnomasi */}
        {portError && (
          <div className="w-full mb-2 p-2 bg-rose-950/80 border border-rose-600 rounded text-rose-200 text-xs font-mono flex items-center justify-between">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{portError}</span>
            </div>
            <button
              onClick={() => setPortError(null)}
              className="text-rose-400 hover:text-white px-1"
            >
              ✕
            </button>
          </div>
        )}

        {/* Radar Dumaloq Kanvasi */}
        <div className="relative my-2 w-full max-w-[380px] sm:max-w-[420px] aspect-square flex items-center justify-center rounded-full bg-tactical-950 p-1 border-2 border-police-blue/30 shadow-[0_0_25px_rgba(0,229,255,0.15)]">
          <canvas
            ref={canvasRef}
            width={400}
            height={400}
            className="w-full h-full rounded-full"
          />

          {isDangerBlocked && (
            <div className="absolute top-4 left-1/2 -translate-x-1/2 bg-rose-950/90 text-rose-300 border border-rose-600 px-3 py-1 rounded-full font-mono text-[10px] font-bold flex items-center gap-1.5 shadow-lg animate-pulse whitespace-nowrap">
              <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
              <span>
                XAVF: OLD TO'SIQ ≤ {stopCm} sm · {evasionDir === 'LEFT' ? '⬅️ CHAP OCHIQ' : evasionDir === 'RIGHT' ? '➡️ O‘NG OCHIQ' : '⬇️ ORQAGA'}
              </span>
            </div>
          )}
        </div>

        {/* 4 Sektorli Masofa Kartochkalari */}
        <div className="w-full grid grid-cols-4 gap-2 my-2 font-mono text-center">
          <div className={`p-1.5 rounded border ${
            isDangerBlocked
              ? 'bg-rose-950/80 border-rose-600 text-rose-300 animate-pulse'
              : 'bg-tactical-950/80 border-tactical-800 text-police-cyan'
          }`}>
            <div className="text-[9px] text-slate-400 font-bold">OLD (0°)</div>
            <div className="text-xs font-bold mt-0.5">{fmtM(activeSectors?.front)}</div>
          </div>

          <div className="p-1.5 rounded bg-tactical-950/80 border border-tactical-800 text-police-cyan">
            <div className="text-[9px] text-slate-400 font-bold">O'NG (90°)</div>
            <div className="text-xs font-bold mt-0.5">{fmtM(activeSectors?.right)}</div>
          </div>

          <div className="p-1.5 rounded bg-tactical-950/80 border border-tactical-800 text-police-cyan">
            <div className="text-[9px] text-slate-400 font-bold">ORQA (180°)</div>
            <div className="text-xs font-bold mt-0.5">{fmtM(activeSectors?.rear)}</div>
          </div>

          <div className="p-1.5 rounded bg-tactical-950/80 border border-tactical-800 text-police-cyan">
            <div className="text-[9px] text-slate-400 font-bold">CHAP (270°)</div>
            <div className="text-xs font-bold mt-0.5">{fmtM(activeSectors?.left)}</div>
          </div>
        </div>

        <div className="w-full flex items-center justify-between text-[11px] font-mono text-slate-400 pt-2 border-t border-tactical-700/60">
          <span>RADIUS: 5.0 METR (Maks: 12m)</span>
          <span className="text-police-cyan">FOV: 360° TO'LIQ DOIRA</span>
          <span>Aniqlik: ±15 mm (DToF)</span>
        </div>
      </div>

      {/* O'NG USTUN: Port Boshqaruvi va Parametrlar */}
      <div className="w-full lg:w-96 flex flex-col gap-4">
        {/* Maxsus Apparat Porti Kartochkasi */}
        <div className="hud-panel rounded-xl p-4">
          <div className="flex items-center justify-between pb-2 mb-3 border-b border-tactical-700/60 font-mono text-xs">
            <span className="font-bold text-white flex items-center space-x-2">
              <Usb className="w-4 h-4 text-police-cyan" />
              <span>LIDAR PORTI VA ULASH</span>
            </span>
            <span
              className={`text-[10px] px-2 py-0.5 rounded font-bold ${
                isPortOpen
                  ? 'bg-emerald-950 text-emerald-400 border border-emerald-600 animate-pulse'
                  : 'bg-tactical-800 text-slate-400'
              }`}
            >
              {isPortOpen ? 'ULANGAN (ONLINE)' : 'PORT KUTILMOQDA'}
            </span>
          </div>

          {/* Port parametrlari holati */}
          <div className="space-y-2 font-mono text-xs mb-3">
            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">Faol Port:</span>
              <span className="text-police-cyan font-bold truncate max-w-[200px]" title={portName}>
                {portName || 'Port tanlanmagan'}
              </span>
            </div>

            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">Baudrate / Protokol:</span>
              <span className="text-amber-400 font-bold">230400 bps / STL-19P</span>
            </div>

            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">Jonli oqim tezligi:</span>
              <span className="text-emerald-400 font-bold">
                {isPortOpen ? `${liveRateHz.toFixed(1)} Hz (${liveSpeedRpm} RPM)` : 'Kutish'}
              </span>
            </div>

            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">Paketlar / CRC xato:</span>
              <span className="text-white font-bold">
                {livePackets} ta {liveCrcErrors > 0 ? <span className="text-amber-400">({liveCrcErrors} CRC)</span> : ''}
              </span>
            </div>

            {/* Avtotormoz chegarasi (Stop Radius) */}
            <div className="p-2 rounded bg-tactical-950 border border-tactical-800 space-y-1">
              <div className="flex justify-between text-[11px]">
                <span className="text-slate-400">Avtotormoz masofasi:</span>
                <span className="text-rose-400 font-bold">{stopCm} sm</span>
              </div>
              <input
                type="range"
                min={25}
                max={120}
                step={5}
                value={stopCm}
                onChange={(e) => handleStopCmChange(Number(e.target.value))}
                className="w-full accent-rose-500 cursor-pointer"
              />
            </div>
          </div>

          {/* Asosiy Portni Ochish / Yopish */}
          {isPortOpen ? (
            <button
              onClick={handleClosePort}
              className="w-full py-2.5 px-3 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-mono font-bold text-xs flex items-center justify-center gap-2 shadow-lg transition-all active:scale-95"
            >
              <XCircle className="w-4 h-4 text-white" />
              <span>LIDAR ALOQASINI UZISH (DISCONNECT)</span>
            </button>
          ) : (
            <div className="flex flex-col gap-3 font-mono">
              {/* 1. USB / OTG Datchik Portlari */}
              <div className="p-3 bg-tactical-950 rounded-lg border border-tactical-800 flex flex-col gap-2">
                <div className="flex items-center justify-between text-xs font-bold text-police-cyan">
                  <span className="flex items-center gap-1.5">
                    <Usb className="w-4 h-4" />
                    <span>USB / OTG PORT (PLANCHET / PC)</span>
                  </span>
                  <button
                    onClick={refreshKnownPorts}
                    disabled={isScanningPorts}
                    title="Portlarni qayta skanerlash"
                    className="p-1 rounded hover:bg-tactical-800 text-slate-400 hover:text-white transition-all"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isScanningPorts ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                {/* Mavjud / Avval juftlangan portlar ro'yxati */}
                {knownPorts.length > 0 && (
                  <div className="space-y-1.5 my-1">
                    <div className="text-[10px] text-slate-400">Juftlangan / Tayyor portlar:</div>
                    {knownPorts.map((kp) => (
                      <div
                        key={kp.id}
                        className="flex items-center justify-between p-2 rounded bg-tactical-900 border border-tactical-700/60"
                      >
                        <span className="text-[11px] text-emerald-300 font-bold truncate max-w-[170px]" title={kp.name}>
                          {kp.name}
                        </span>
                        <button
                          onClick={() => handleOpenExistingPort(kp)}
                          disabled={isOpening}
                          className="px-2 py-1 bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold rounded flex items-center gap-1 shadow transition-all active:scale-95"
                        >
                          <Check className="w-3 h-3" />
                          <span>Ulash</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Asosiy Port Tanlash Tugmasi */}
                <button
                  onClick={handleOpenPort}
                  disabled={isOpening}
                  className="w-full py-2.5 px-3 rounded-lg font-mono font-bold text-xs flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white border border-emerald-400 shadow-[0_0_15px_rgba(16,185,129,0.3)] transition-all active:scale-95 animate-pulse"
                >
                  <Search className="w-4 h-4 text-white" />
                  <span>{isOpening ? 'Port tanlanmoqda...' : '⚡ USB / OTG PORTNI TANLASH'}</span>
                </button>

                {/* Datchik imkoniyatlari belgisi */}
                <div className="grid grid-cols-2 gap-1 text-[10px] text-slate-400 pt-1">
                  <div className="flex items-center gap-1">
                    <span className={capabilities.hasSerial ? 'text-emerald-400' : 'text-slate-500'}>
                      {capabilities.hasSerial ? '● Web Serial: Faol' : '○ Web Serial: Flags kerak'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className={capabilities.hasUsb ? 'text-emerald-400' : 'text-slate-500'}>
                      {capabilities.hasUsb ? '● WebUSB: OTG tayyor' : '○ WebUSB: Yo\'q'}
                    </span>
                  </div>
                </div>
              </div>

              {/* 2. Raspberry Pi 5 LiDAR Ko'prigi (Wi-Fi / LAN) */}
              <div className="p-3 bg-tactical-950 rounded-lg border border-police-cyan/30 flex flex-col gap-2">
                <div className="text-xs font-bold text-police-cyan flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <Wifi className="w-4 h-4" />
                    <span>RASPBERRY PI 5 KO'PRIGI</span>
                  </span>
                  <span className="text-[10px] text-slate-400">Wi-Fi / LAN</span>
                </div>

                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={wsUrl}
                    onChange={(e) => setWsUrl(e.target.value)}
                    placeholder="ws://192.168.1.100:8000/ws"
                    className="flex-1 bg-tactical-900 border border-tactical-700 rounded px-2 py-1 text-xs text-slate-200 font-mono focus:outline-none focus:border-police-cyan"
                  />
                </div>

                {/* Tezkor ulanish rejim tugmalari */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const gw = typeof window !== 'undefined' ? localStorage.getItem('qalqon_gateway_url') : null;
                      if (gw && gw.trim().startsWith('http')) {
                        const cleanGw = gw.trim().replace(/\/+$/, '');
                        const u = cleanGw.replace(/^https?:\/\//i, cleanGw.startsWith('https://') ? 'wss://' : 'ws://') + '/ws';
                        setWsUrl(u);
                        if (typeof window !== 'undefined') localStorage.setItem('qalqon_lidar_ws', u);
                      } else {
                        const inputGw = window.prompt("Raspberry Pi Cloudflare Gateway URL kiriting (Masalan: https://xxx.trycloudflare.com):");
                        if (inputGw && inputGw.trim()) {
                          const cleanGw = inputGw.trim().replace(/\/+$/, '');
                          const u = cleanGw.replace(/^https?:\/\//i, cleanGw.startsWith('https://') ? 'wss://' : 'ws://') + '/ws';
                          setWsUrl(u);
                          if (typeof window !== 'undefined') {
                            localStorage.setItem('qalqon_gateway_url', cleanGw);
                            localStorage.setItem('qalqon_lidar_ws', u);
                            window.dispatchEvent(new CustomEvent('qalqon_gateway_updated', { detail: cleanGw }));
                          }
                        }
                      }
                    }}
                    className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/40 text-emerald-300 border border-emerald-500/40 flex items-center gap-1 transition-all"
                  >
                    ☁️ Cloud Gateway (WSS)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const piIp = typeof window !== 'undefined' ? localStorage.getItem('qalqon_pi_ip') : null;
                      const target = piIp ? `ws://${piIp}:8000/ws` : 'ws://localhost:8000/ws';
                      setWsUrl(target);
                      if (typeof window !== 'undefined') localStorage.setItem('qalqon_lidar_ws', target);
                    }}
                    className="text-[10px] font-mono px-2 py-0.5 rounded bg-tactical-800 hover:bg-tactical-700 text-slate-300 border border-tactical-600 flex items-center gap-1 transition-all"
                  >
                    📶 Pi Lokal (Wi-Fi)
                  </button>
                </div>

                <div className="flex gap-2">
                  <button
                    onClick={handlePingPi}
                    disabled={isPingingPi}
                    className="flex-1 py-1.5 bg-tactical-800 hover:bg-tactical-700 text-slate-200 text-xs font-bold rounded flex items-center justify-center gap-1 border border-tactical-600 transition-all active:scale-95"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isPingingPi ? 'animate-spin' : ''}`} />
                    <span>{isPingingPi ? 'Tekshirilmoqda...' : '🔍 Tekshirish (Ping)'}</span>
                  </button>

                  <button
                    onClick={handleConnectWs}
                    disabled={isOpening}
                    className="flex-1 py-1.5 bg-police-blue hover:bg-blue-600 text-white text-xs font-bold rounded flex items-center justify-center gap-1 shadow transition-all active:scale-95"
                  >
                    <Radio className="w-3.5 h-3.5" />
                    <span>⚡ Ulash</span>
                  </button>
                </div>

                {/* Pi Ping Natijasi */}
                {piPingStatus && (
                  <div
                    className={`p-2 rounded text-[11px] font-mono border ${
                      piPingStatus.ok
                        ? 'bg-emerald-950/80 border-emerald-600 text-emerald-300'
                        : 'bg-rose-950/80 border-rose-600 text-rose-300'
                    }`}
                  >
                    {piPingStatus.text}
                  </div>
                )}
              </div>

              {/* 3. Redmi Pad 2 Pro Planshetida Ishlatish Ko'rsatmasi */}
              <div className="rounded-lg border border-tactical-800 bg-tactical-950/60 overflow-hidden text-xs">
                <button
                  onClick={() => setShowHelpGuide(!showHelpGuide)}
                  className="w-full p-2.5 flex items-center justify-between text-slate-300 hover:text-white transition-all"
                >
                  <span className="flex items-center gap-1.5 font-bold text-amber-400">
                    <Info className="w-4 h-4" />
                    <span>Redmi Pad 2 Pro da portni chiqarish:</span>
                  </span>
                  {showHelpGuide ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                </button>

                {showHelpGuide && (
                  <div className="p-3 pt-0 border-t border-tactical-800/60 text-[11px] text-slate-300 space-y-2">
                    <div className="p-2 rounded bg-tactical-900 border border-tactical-800">
                      <b className="text-police-cyan">A) OTG kabel orqali planshetga ulanganda:</b>
                      <ol className="list-decimal list-inside mt-1 space-y-1 text-slate-400">
                        <li>Planshet <b>Sozlamalar &rarr; Qo'shimcha sozlamalar &rarr; OTG</b> ni yoqing (Xiaomi/HyperOS da kerak).</li>
                        <li><b>"⚡ USB / OTG PORTNI TANLASH"</b> tugmasini bosing — ekranda <i>"CP2102 USB to UART"</i> oynasi chiqadi.</li>
                        <li>Qurilmani belgilab <b>"Ruxsat berish"</b> (Connect) ni bosing.</li>
                      </ol>
                    </div>

                    <div className="p-2 rounded bg-tactical-900 border border-tactical-800">
                      <b className="text-police-cyan">B) Raspberry Pi 5 orqali simsiz (Tavsiya etiladi):</b>
                      <ol className="list-decimal list-inside mt-1 space-y-1 text-slate-400">
                        <li>LiDAR ni Pi 5 USB portiga ulang (CP2102 avtomatik <code>/dev/ttyUSB0</code> bo'ladi).</li>
                        <li>Pi 5 terminalida: <code>sudo bash start_brain.sh</code></li>
                        <li>Planshetda yuqoridagi maydonda <b>"Tekshirish"</b> va <b>"Ulash"</b> ni bosing.</li>
                      </ol>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* LDROBOT STL-19P Apparat Spetsifikatsiyasi */}
        <div className="hud-panel rounded-xl p-4">
          <div className="flex items-center justify-between pb-2 mb-3 border-b border-tactical-700/60 font-mono text-xs">
            <span className="font-bold text-white flex items-center space-x-2">
              <Cpu className="w-4 h-4 text-police-cyan" />
              <span>LDROBOT STL-19P PARAMETRLARI</span>
            </span>
            <span className="text-[10px] text-emerald-400">Class 1 Eye-Safe</span>
          </div>

          <div className="space-y-2 font-mono text-xs">
            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">Sensor Modeli:</span>
              <span className="text-white font-bold">LDROBOT STL-19P (LD19)</span>
            </div>

            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">O'lchash Texnologiyasi:</span>
              <span className="text-police-cyan font-bold">DToF (Time-of-Flight)</span>
            </div>

            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">Namuna Olish Tezligi:</span>
              <span className="text-white font-bold">4500 nuqta/sek (4.5 kHz)</span>
            </div>

            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">Masofa Diapazoni:</span>
              <span className="text-slate-300 font-bold">0.05 m — 12.00 m</span>
            </div>

            <div className="flex justify-between p-2 rounded bg-tactical-950 border border-tactical-800">
              <span className="text-slate-400">Ko'rish Burchagi (FOV):</span>
              <span className="text-police-cyan font-bold">360° Gorizontal</span>
            </div>
          </div>
        </div>

        {/* LiFePO4 12V Battery Station */}
        <div className="hud-panel rounded-xl p-4">
          <div className="flex items-center justify-between pb-2 mb-3 border-b border-tactical-700/60 font-mono text-xs">
            <span className="font-bold text-white flex items-center space-x-2">
              <Battery className="w-4 h-4 text-emerald-400" />
              <span>12V LiFePO4 AKKUMULYATOR</span>
            </span>
            <span className="text-[10px] text-slate-400">Pastki Og'irlik Markazi</span>
          </div>

          <div className="space-y-3 font-mono">
            <div>
              <div className="flex justify-between text-xs mb-1">
                <span className="text-slate-400">Zaryad Darajasi:</span>
                <span className="text-white font-bold">{battery ? `${battery.percentage}%` : "o'lchanmaydi"}</span>
              </div>
              <div className="w-full h-3 bg-tactical-950 rounded-full overflow-hidden border border-tactical-700">
                <div
                  className="h-full bg-gradient-to-r from-emerald-600 to-police-cyan transition-all duration-500"
                  style={{ width: `${battery?.percentage ?? 0}%` }}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs pt-1">
              <div className="p-2 rounded bg-tactical-950 border border-tactical-800">
                <div className="text-[10px] text-slate-400">Kuchlanish</div>
                <div className="text-sm font-bold text-police-cyan">{battery ? `${battery.voltage.toFixed(2)} V` : '—'}</div>
              </div>
              <div className="p-2 rounded bg-tactical-950 border border-tactical-800">
                <div className="text-[10px] text-slate-400">Tok Sarfi</div>
                <div className="text-sm font-bold text-emerald-400">{battery ? `${battery.current.toFixed(1)} A` : '—'}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
