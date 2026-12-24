import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, OctagonAlert } from 'lucide-react';
import type { MecanumCommand } from '../types/robot';
import { tacticalAudio } from '../services/audioService';

export type GearMode = 'P' | 'R' | 'N' | 'D';

export interface CarCockpitControlProps {
  layout: 'sidebar' | 'fullscreen';
  speedLevel?: 1 | 2 | 3;
  onSpeedLevelChange?: (lvl: 1 | 2 | 3) => void;
  speedPercent?: number;
  onSpeedPercentChange?: (pct: number) => void;
  onDriveVector: (x: number, y: number, cmd: MecanumCommand) => void;
  onStop: () => void;
}

const MAX_ANGLE = 135; // -135° .. +135°
const STEER_DEADZONE = 12; // -12..+12 -> 0
const HEARTBEAT_MS = 200; // ESP32 800 ms watchdog ni to'ydirib turadi

const noCalloutStyle: React.CSSProperties = {
  touchAction: 'none',
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none'
};

const containerNoCalloutStyle: React.CSSProperties = {
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none'
};

const blockContextMenu = (e: React.SyntheticEvent) => {
  e.preventDefault();
};

const GEARS: { id: GearMode; title: string; activeCls: string; dotCls: string }[] = [
  {
    id: 'P',
    title: 'Park (Blok)',
    activeCls: 'bg-rose-600/30 border-rose-400 text-rose-200 shadow-[0_0_12px_rgba(244,63,94,0.45)]',
    dotCls: 'bg-rose-400'
  },
  {
    id: 'R',
    title: 'Orqaga (Reverse)',
    activeCls: 'bg-amber-500/30 border-amber-400 text-amber-200 shadow-[0_0_12px_rgba(245,158,11,0.45)]',
    dotCls: 'bg-amber-400'
  },
  {
    id: 'N',
    title: 'Neytral (Neutral)',
    activeCls: 'bg-slate-600/40 border-slate-300 text-white shadow-[0_0_10px_rgba(148,163,184,0.35)]',
    dotCls: 'bg-slate-300'
  },
  {
    id: 'D',
    title: 'Oldinga (Drive)',
    activeCls: 'bg-emerald-500/25 border-emerald-400 text-emerald-200 shadow-[0_0_12px_rgba(16,185,129,0.45)]',
    dotCls: 'bg-emerald-400'
  }
];

function computeDrive(
  gear: GearMode,
  steer: number,
  gas: boolean,
  brake: boolean
): { x: number; y: number; cmd: MecanumCommand } {
  if (brake || gear === 'P' || gear === 'N') {
    return { x: 0, y: 0, cmd: 'S' };
  }
  const s = Math.abs(steer) < STEER_DEADZONE ? 0 : Math.round(Math.max(-100, Math.min(100, steer)));

  if (gear === 'D') {
    if (gas) {
      const cmd: MecanumCommand = s <= -25 ? 'G' : s >= 25 ? 'I' : 'F';
      return { x: s, y: 100, cmd };
    }
    if (s !== 0) {
      return { x: s, y: 0, cmd: s < 0 ? 'L' : 'R' };
    }
    return { x: 0, y: 0, cmd: 'S' };
  }

  // gear === 'R'
  if (gas) {
    const cmd: MecanumCommand = s <= -25 ? 'H' : s >= 25 ? 'J' : 'B';
    return { x: s, y: -100, cmd };
  }
  if (s !== 0) {
    return { x: s, y: 0, cmd: s < 0 ? 'L' : 'R' };
  }
  return { x: 0, y: 0, cmd: 'S' };
}

function getMotionText(gear: GearMode, cmd: MecanumCommand, brake: boolean): string {
  if (brake) return 'TORMOZ (STOP)';
  if (gear === 'P') return 'PARK (QULFLANGAN)';
  if (gear === 'N') return 'NEYTRAL';
  switch (cmd) {
    case 'F':
      return 'OLDINGA';
    case 'G':
      return 'OLDINGA-CHAP';
    case 'I':
      return "OLDINGA-O'NG";
    case 'B':
      return 'ORQAGA';
    case 'H':
      return 'ORQAGA-CHAP';
    case 'J':
      return "ORQAGA-O'NG";
    case 'L':
      return 'CHAPGA BURILISH';
    case 'R':
      return "O'NGGA BURILISH";
    default:
      return gear === 'D' ? 'DRIVE — TAYYOR' : 'REVERSE — TAYYOR';
  }
}

function shortestDeltaDeg(prev: number, next: number): number {
  let d = next - prev;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

export const CarCockpitControl: React.FC<CarCockpitControlProps> = ({
  layout,
  speedLevel,
  onSpeedLevelChange,
  speedPercent,
  onSpeedPercentChange,
  onDriveVector,
  onStop
}) => {
  const [gear, setGear] = useState<GearMode>('P');
  const [steer, setSteer] = useState<number>(0); // -100..+100
  const [gas, setGas] = useState<boolean>(false);
  const [brake, setBrake] = useState<boolean>(false);
  const [draggingWheel, setDraggingWheel] = useState<boolean>(false);
  const [hint, setHint] = useState<string>('');
  const [activeCmd, setActiveCmd] = useState<MecanumCommand>('S');

  const gearRef = useRef<GearMode>('P');
  const steerRef = useRef<number>(0);
  const gasRef = useRef<boolean>(false);
  const brakeRef = useRef<boolean>(false);
  const heartbeatRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const lastDriveRef = useRef<{ x: number; y: number; cmd: MecanumCommand }>({ x: 0, y: 0, cmd: 'S' });

  const onDriveRef = useRef(onDriveVector);
  const onStopRef = useRef(onStop);
  onDriveRef.current = onDriveVector;
  onStopRef.current = onStop;

  // Rul pointer holati
  const wheelRef = useRef<HTMLDivElement | null>(null);
  const wheelPointerIdRef = useRef<number | null>(null);
  const wheelLastAngleRef = useRef<number>(0);
  const wheelAngleDegRef = useRef<number>(0);
  const wheelStartClientXRef = useRef<number>(0);
  const wheelStartDegRef = useRef<number>(0);

  const showHint = useCallback((msg: string) => {
    setHint(msg);
    if (hintTimerRef.current) window.clearTimeout(hintTimerRef.current);
    hintTimerRef.current = window.setTimeout(() => setHint(''), 2200);
  }, []);

  const clearHeartbeat = useCallback(() => {
    if (heartbeatRef.current !== null) {
      window.clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
  }, []);

  const syncDrive = useCallback(
    (forceStopIfIdle = false) => {
      const next = computeDrive(gearRef.current, steerRef.current, gasRef.current, brakeRef.current);
      const prev = lastDriveRef.current;
      const changed = next.x !== prev.x || next.y !== prev.y || next.cmd !== prev.cmd;
      lastDriveRef.current = next;
      setActiveCmd(next.cmd);

      if (next.cmd === 'S') {
        clearHeartbeat();
        if (changed || forceStopIfIdle) {
          onStopRef.current();
        }
        return;
      }

      if (changed) {
        onDriveRef.current(next.x, next.y, next.cmd);
      }

      if (heartbeatRef.current === null) {
        heartbeatRef.current = window.setInterval(() => {
          const cur = lastDriveRef.current;
          if (cur.cmd === 'S') {
            clearHeartbeat();
            return;
          }
          onDriveRef.current(cur.x, cur.y, cur.cmd);
        }, HEARTBEAT_MS);
      }
    },
    [clearHeartbeat]
  );

  const applyGear = useCallback(
    (nextGear: GearMode) => {
      if (gearRef.current === nextGear) return;
      tacticalAudio.playClick();
      gearRef.current = nextGear;
      setGear(nextGear);
      if (nextGear === 'P' || nextGear === 'N') {
        gasRef.current = false;
        setGas(false);
        steerRef.current = 0;
        wheelAngleDegRef.current = 0;
        setSteer(0);
        syncDrive(true);
      } else {
        setHint('');
        syncDrive(false);
      }
    },
    [syncDrive]
  );

  const setSteerValue = useCallback(
    (pct: number) => {
      const clamped = Math.round(Math.max(-100, Math.min(100, pct)));
      wheelAngleDegRef.current = (clamped / 100) * MAX_ANGLE;
      steerRef.current = clamped;
      setSteer(clamped);
      syncDrive(false);
    },
    [syncDrive]
  );

  // Rul pointer hodisalari (aylana burchak + markazga yaqin joyda gorizontal surish fallback)
  const onWheelDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (wheelPointerIdRef.current !== null) return;
    if (gearRef.current === 'P' || gearRef.current === 'N') {
      showHint('Burish uchun D yoki R ni tanlang');
      return;
    }
    const el = wheelRef.current;
    if (!el) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    wheelPointerIdRef.current = e.pointerId;
    wheelLastAngleRef.current = (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI;
    wheelStartClientXRef.current = e.clientX;
    wheelStartDegRef.current = wheelAngleDegRef.current;
    setDraggingWheel(true);
  };

  const onWheelMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (wheelPointerIdRef.current !== e.pointerId) return;
    const el = wheelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = e.clientX - cx;
    const dy = e.clientY - cy;
    const dist = Math.hypot(dx, dy);

    let nextDeg = wheelAngleDegRef.current;
    if (dist > rect.width * 0.16) {
      const curAngle = (Math.atan2(dy, dx) * 180) / Math.PI;
      const delta = shortestDeltaDeg(wheelLastAngleRef.current, curAngle);
      wheelLastAngleRef.current = curAngle;
      nextDeg = Math.max(-MAX_ANGLE, Math.min(MAX_ANGLE, wheelAngleDegRef.current + delta));
    } else {
      const dragDx = e.clientX - wheelStartClientXRef.current;
      nextDeg = Math.max(-MAX_ANGLE, Math.min(MAX_ANGLE, wheelStartDegRef.current + dragDx * 2.2));
      wheelLastAngleRef.current = (Math.atan2(dy, dx) * 180) / Math.PI;
    }

    wheelAngleDegRef.current = nextDeg;
    const pct = Math.round((nextDeg / MAX_ANGLE) * 100);
    if (pct !== steerRef.current) {
      steerRef.current = pct;
      setSteer(pct);
      syncDrive(false);
    }
  };

  const onWheelUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (wheelPointerIdRef.current !== e.pointerId) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    wheelPointerIdRef.current = null;
    setDraggingWheel(false);
    setSteerValue(0);
  };

  // Tezkor chap/o'ng tugmalari
  const nudgeDown = (e: React.PointerEvent<HTMLButtonElement>, dir: -100 | 100) => {
    e.preventDefault();
    if (gearRef.current === 'P' || gearRef.current === 'N') {
      showHint('Burish uchun D yoki R ni tanlang');
      return;
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setDraggingWheel(true);
    setSteerValue(dir);
  };

  const nudgeUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setDraggingWheel(false);
    setSteerValue(0);
  };

  // GAZ pedali
  const onGasDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (gearRef.current === 'P' || gearRef.current === 'N') {
      showHint('Yurish uchun D yoki R ni tanlang');
      return;
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    gasRef.current = true;
    setGas(true);
    syncDrive(false);
  };

  const onGasUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!gasRef.current) return;
    gasRef.current = false;
    setGas(false);
    syncDrive(false);
  };

  // TORMOZ pedali
  const onBrakeDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    brakeRef.current = true;
    setBrake(true);
    gasRef.current = false;
    setGas(false);
    syncDrive(true);
  };

  const onBrakeUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!brakeRef.current) return;
    brakeRef.current = false;
    setBrake(false);
    syncDrive(false);
  };

  // Oyna fokusdan chiqqanda yoki komponent yopilganda xavfsiz to'xtash
  useEffect(() => {
    const handleBlur = () => {
      wheelPointerIdRef.current = null;
      setDraggingWheel(false);
      steerRef.current = 0;
      wheelAngleDegRef.current = 0;
      gasRef.current = false;
      brakeRef.current = false;
      setSteer(0);
      setGas(false);
      setBrake(false);
      clearHeartbeat();
      if (lastDriveRef.current.cmd !== 'S') {
        lastDriveRef.current = { x: 0, y: 0, cmd: 'S' };
        setActiveCmd('S');
        onStopRef.current();
      }
    };
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('blur', handleBlur);
      clearHeartbeat();
      if (hintTimerRef.current) window.clearTimeout(hintTimerRef.current);
      if (lastDriveRef.current.cmd !== 'S') {
        onStopRef.current();
      }
    };
  }, [clearHeartbeat]);

  const degDisplay = Math.round((steer / 100) * MAX_ANGLE);
  const locked = gear === 'P' || gear === 'N';
  const steerLabel =
    Math.abs(steer) < STEER_DEADZONE
      ? `TO'G'RI 0°`
      : steer < 0
      ? `CHAP ${Math.abs(steer)}% (${degDisplay}°)`
      : `O'NG ${steer}% (+${degDisplay}°)`;

  const wheelSizeCls = layout === 'fullscreen' ? 'w-52 h-52 sm:w-60 sm:h-60' : 'w-36 h-36 sm:w-40 sm:h-40';

  const steeringWheelEl = (
    <div className="flex flex-col items-center gap-1.5 w-full">
      <div className="text-[10px] font-mono font-bold tracking-wider px-2.5 py-0.5 rounded-full bg-tactical-950/90 border border-tactical-700 text-police-cyan">
        {steerLabel}
      </div>

      <div className="flex items-center justify-center gap-2 w-full">
        <button
          type="button"
          draggable={false}
          onContextMenu={blockContextMenu}
          onDragStart={blockContextMenu}
          onPointerDown={(e) => nudgeDown(e, -100)}
          onPointerUp={nudgeUp}
          onPointerCancel={nudgeUp}
          style={noCalloutStyle}
          aria-label="To'liq chapga"
          className={`shrink-0 rounded-xl border font-bold flex items-center justify-center select-none touch-none transition-colors ${
            layout === 'fullscreen' ? 'w-11 h-20' : 'w-8 h-14'
          } ${
            steer <= -80
              ? 'bg-police-cyan/30 border-police-cyan text-white shadow-[0_0_12px_rgba(0,229,255,0.4)]'
              : 'bg-tactical-850 border-tactical-700 text-slate-300 hover:text-white hover:border-police-cyan/60'
          }`}
        >
          <ChevronLeft className={layout === 'fullscreen' ? 'w-6 h-6' : 'w-5 h-5'} />
        </button>

        <div
          ref={wheelRef}
          draggable={false}
          onContextMenu={blockContextMenu}
          onDragStart={blockContextMenu}
          onPointerDown={onWheelDown}
          onPointerMove={onWheelMove}
          onPointerUp={onWheelUp}
          onPointerCancel={onWheelUp}
          style={noCalloutStyle}
          className={`relative ${wheelSizeCls} rounded-full flex items-center justify-center select-none ${
            locked ? 'opacity-55 cursor-not-allowed' : 'cursor-grab active:cursor-grabbing'
          }`}
          aria-label={locked ? 'Yurish uchun D yoki R ni tanlang' : "Rulni chapga yoki o'ngga burang"}
        >
          {/* Tashqi yo'nalish shkalasi */}
          <div className="absolute inset-0 rounded-full border border-police-cyan/20 bg-tactical-950/60 shadow-inner pointer-events-none" />
          <div className="absolute -top-1 w-1.5 h-3 rounded-full bg-police-cyan shadow-[0_0_8px_#00e5ff] pointer-events-none" />

          {/* Aylanuvchi 3-spitsali SVG Rul */}
          <div
            className={`w-[92%] h-[92%] pointer-events-none ${
              draggingWheel ? 'transition-none' : 'transition-transform duration-150 ease-out'
            }`}
            style={{ transform: `rotate(${degDisplay}deg)` }}
          >
            <svg viewBox="0 0 200 200" className="w-full h-full drop-shadow-[0_6px_14px_rgba(0,0,0,0.75)]">
              <defs>
                <radialGradient id={`rimGrad-${layout}`} cx="50%" cy="35%" r="65%">
                  <stop offset="0%" stopColor="#334155" />
                  <stop offset="65%" stopColor="#0f172a" />
                  <stop offset="100%" stopColor="#020617" />
                </radialGradient>
                <linearGradient id={`spokeGrad-${layout}`} x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stopColor="#64748b" />
                  <stop offset="50%" stopColor="#334155" />
                  <stop offset="100%" stopColor="#1e293b" />
                </linearGradient>
              </defs>

              {/* Tashqi halqa */}
              <circle
                cx="100"
                cy="100"
                r="82"
                fill="none"
                stroke={`url(#rimGrad-${layout})`}
                strokeWidth="20"
              />
              <circle
                cx="100"
                cy="100"
                r="92"
                fill="none"
                stroke={Math.abs(steer) >= STEER_DEADZONE ? '#00e5ff' : '#334155'}
                strokeWidth="2"
              />
              <circle cx="100" cy="100" r="72" fill="none" stroke="#1e293b" strokeWidth="1.5" />

              {/* 12 soatdagi yorqin markaz belgisi */}
              <rect x="93" y="8" width="14" height="22" rx="3" fill="#00e5ff" />

              {/* Chap va O'ng qo'l tutqich releflari (9 & 3 soat) */}
              <path d="M 22 76 Q 14 100 22 124" fill="none" stroke="#475569" strokeWidth="5" strokeLinecap="round" />
              <path d="M 178 76 Q 186 100 178 124" fill="none" stroke="#475569" strokeWidth="5" strokeLinecap="round" />

              {/* 3 ta metall spitsa */}
              <path d="M 24 94 L 84 94 L 84 112 L 24 108 Z" fill={`url(#spokeGrad-${layout})`} stroke="#475569" strokeWidth="1" />
              <path d="M 176 94 L 116 94 L 116 112 L 176 108 Z" fill={`url(#spokeGrad-${layout})`} stroke="#475569" strokeWidth="1" />
              <path d="M 88 118 L 112 118 L 108 176 L 92 176 Z" fill={`url(#spokeGrad-${layout})`} stroke="#475569" strokeWidth="1" />

              {/* Markaziy QALQON qopqog'i */}
              <circle cx="100" cy="100" r="28" fill="#0f172a" stroke="#475569" strokeWidth="2.5" />
              <circle cx="100" cy="100" r="22" fill="none" stroke="#00e5ff" strokeWidth="1" strokeOpacity="0.6" />
              <text
                x="100"
                y="98"
                textAnchor="middle"
                fill="#00e5ff"
                fontSize="8.5"
                fontWeight="800"
                fontFamily="monospace"
                letterSpacing="1"
                className="select-none pointer-events-none"
              >
                QALQON
              </text>
              <text
                x="100"
                y="110"
                textAnchor="middle"
                fill="#94a3b8"
                fontSize="9"
                fontWeight="700"
                fontFamily="monospace"
                className="select-none pointer-events-none"
              >
                {gear}
              </text>
            </svg>
          </div>
        </div>

        <button
          type="button"
          draggable={false}
          onContextMenu={blockContextMenu}
          onDragStart={blockContextMenu}
          onPointerDown={(e) => nudgeDown(e, 100)}
          onPointerUp={nudgeUp}
          onPointerCancel={nudgeUp}
          style={noCalloutStyle}
          aria-label="To'liq o'ngga"
          className={`shrink-0 rounded-xl border font-bold flex items-center justify-center select-none touch-none transition-colors ${
            layout === 'fullscreen' ? 'w-11 h-20' : 'w-8 h-14'
          } ${
            steer >= 80
              ? 'bg-police-cyan/30 border-police-cyan text-white shadow-[0_0_12px_rgba(0,229,255,0.4)]'
              : 'bg-tactical-850 border-tactical-700 text-slate-300 hover:text-white hover:border-police-cyan/60'
          }`}
        >
          <ChevronRight className={layout === 'fullscreen' ? 'w-6 h-6' : 'w-5 h-5'} />
        </button>
      </div>
    </div>
  );

  const pedalsEl = (
    <div
      className={`grid grid-cols-2 gap-2.5 w-full items-end ${
        layout === 'fullscreen' ? 'h-full min-h-[220px] max-w-[340px] mx-auto' : ''
      }`}
    >
      {/* TORMOZ (Brake / STOP) */}
      <button
        type="button"
        draggable={false}
        onContextMenu={blockContextMenu}
        onDragStart={blockContextMenu}
        onPointerDown={onBrakeDown}
        onPointerUp={onBrakeUp}
        onPointerCancel={onBrakeUp}
        style={noCalloutStyle}
        className={`relative rounded-xl border-2 font-mono font-black flex flex-col items-center justify-between p-2.5 select-none touch-none transition-all ${
          layout === 'fullscreen' ? 'h-48 sm:h-56' : 'h-24'
        } ${
          brake
            ? 'bg-rose-600 border-rose-200 text-white scale-95 shadow-[0_0_24px_rgba(244,63,94,0.75)]'
            : 'bg-gradient-to-b from-slate-800 to-slate-950 border-rose-500/70 text-rose-300 hover:border-rose-400 shadow-lg'
        }`}
      >
        <div className="w-full flex flex-col gap-1.5 opacity-80 pointer-events-none">
          <div className={`h-1.5 rounded-full ${brake ? 'bg-white/80' : 'bg-rose-500/60'}`} />
          <div className={`h-1.5 rounded-full ${brake ? 'bg-white/80' : 'bg-rose-500/60'}`} />
          {layout === 'fullscreen' && (
            <>
              <div className={`h-1.5 rounded-full ${brake ? 'bg-white/80' : 'bg-rose-500/60'}`} />
              <div className={`h-1.5 rounded-full ${brake ? 'bg-white/80' : 'bg-rose-500/60'}`} />
            </>
          )}
        </div>
        <div className="flex flex-col items-center pointer-events-none">
          <OctagonAlert className={layout === 'fullscreen' ? 'w-7 h-7 mb-1' : 'w-4 h-4 mb-0.5'} />
          <span className={layout === 'fullscreen' ? 'text-sm tracking-widest' : 'text-[11px] tracking-wider'}>
            TORMOZ
          </span>
        </div>
      </button>

      {/* GAZ (Accelerator) */}
      <button
        type="button"
        draggable={false}
        onContextMenu={blockContextMenu}
        onDragStart={blockContextMenu}
        onPointerDown={onGasDown}
        onPointerUp={onGasUp}
        onPointerCancel={onGasUp}
        style={noCalloutStyle}
        className={`relative rounded-xl border-2 font-mono font-black flex flex-col items-center justify-between p-2.5 select-none touch-none transition-all ${
          layout === 'fullscreen' ? 'h-60 sm:h-64' : 'h-28'
        } ${
          locked
            ? 'bg-slate-900/70 border-slate-700 text-slate-500 opacity-50 cursor-not-allowed'
            : gas
            ? gear === 'R'
              ? 'bg-amber-500 border-amber-200 text-slate-950 scale-95 shadow-[0_0_24px_rgba(245,158,11,0.8)]'
              : 'bg-emerald-500 border-emerald-200 text-slate-950 scale-95 shadow-[0_0_24px_rgba(16,185,129,0.8)]'
            : gear === 'R'
            ? 'bg-gradient-to-b from-slate-800 to-slate-950 border-amber-500/70 text-amber-300 hover:border-amber-400 shadow-lg'
            : 'bg-gradient-to-b from-slate-800 to-slate-950 border-emerald-500/70 text-emerald-300 hover:border-emerald-400 shadow-lg'
        }`}
      >
        <div className="w-full flex flex-col gap-1.5 opacity-80 pointer-events-none">
          <div className={`h-1.5 rounded-full ${gas ? 'bg-slate-950/60' : gear === 'R' ? 'bg-amber-400/60' : 'bg-emerald-400/60'}`} />
          <div className={`h-1.5 rounded-full ${gas ? 'bg-slate-950/60' : gear === 'R' ? 'bg-amber-400/60' : 'bg-emerald-400/60'}`} />
          <div className={`h-1.5 rounded-full ${gas ? 'bg-slate-950/60' : gear === 'R' ? 'bg-amber-400/60' : 'bg-emerald-400/60'}`} />
          {layout === 'fullscreen' && (
            <>
              <div className={`h-1.5 rounded-full ${gas ? 'bg-slate-950/60' : gear === 'R' ? 'bg-amber-400/60' : 'bg-emerald-400/60'}`} />
              <div className={`h-1.5 rounded-full ${gas ? 'bg-slate-950/60' : gear === 'R' ? 'bg-amber-400/60' : 'bg-emerald-400/60'}`} />
            </>
          )}
        </div>
        <div className="flex flex-col items-center pointer-events-none">
          <span className={layout === 'fullscreen' ? 'text-base tracking-widest' : 'text-xs tracking-wider'}>
            GAZ
          </span>
          <span className="text-[9px] font-bold opacity-80">
            {locked ? 'BLOK' : gear === 'R' ? 'ORQAGA' : 'OLDINGA'}
          </span>
        </div>
      </button>
    </div>
  );

  const motionLabel = getMotionText(gear, activeCmd, brake);

  if (layout === 'fullscreen') {
    return (
      <div
        onContextMenu={blockContextMenu}
        onDragStart={blockContextMenu}
        style={containerNoCalloutStyle}
        className="flex-1 grid grid-cols-1 md:grid-cols-3 gap-4 p-4 select-none overflow-hidden"
      >
        {/* CHAP USTUN: KATTA RUL */}
        <div className="bg-slate-900/75 border border-slate-700/80 rounded-2xl p-4 flex flex-col items-center justify-center shadow-inner">
          <div className="text-[11px] font-mono text-slate-400 uppercase tracking-widest mb-2">
            Rul Boshqaruvi
          </div>
          {steeringWheelEl}
        </div>

        {/* O'RTA USTUN: VERTIKAL P R N D + TEZLIK + STATUS */}
        <div className="bg-slate-900/75 border border-slate-700/80 rounded-2xl p-4 flex flex-col justify-between items-center gap-3 shadow-inner">
          <div className="w-full">
            <div className="text-[10px] font-mono text-slate-400 uppercase tracking-widest text-center mb-2">
              Uzatmalar Qutisi (PRND)
            </div>
            <div className="flex flex-col gap-2 w-full max-w-[200px] mx-auto bg-slate-950 p-2 rounded-2xl border border-slate-700">
              {GEARS.map((g) => {
                const isAct = gear === g.id;
                return (
                  <button
                    key={g.id}
                    type="button"
                    draggable={false}
                    onContextMenu={blockContextMenu}
                    onDragStart={blockContextMenu}
                    onClick={() => applyGear(g.id)}
                    style={noCalloutStyle}
                    aria-label={g.title}
                    className={`py-2.5 px-4 rounded-xl border-2 font-mono font-black flex items-center justify-between select-none touch-none transition-all ${
                      isAct
                        ? g.activeCls
                        : 'bg-slate-900 border-slate-800 text-slate-500 hover:text-slate-200 hover:border-slate-600'
                    }`}
                  >
                    <span className="text-xl leading-none">{g.id}</span>
                    <span className="text-[10px] tracking-wider flex items-center gap-1.5">
                      {g.id === 'P' ? 'PARK' : g.id === 'R' ? 'REVERSE' : g.id === 'N' ? 'NEUTRAL' : 'DRIVE'}
                      <span className={`w-2 h-2 rounded-full ${isAct ? `${g.dotCls} animate-pulse` : 'bg-slate-700'}`} />
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {typeof speedPercent === 'number' && onSpeedPercentChange && (
            <div className="w-full bg-slate-950/90 border border-slate-700 rounded-xl p-2.5 text-center">
              <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 mb-1">
                <span>TEZLIK QUVVATI</span>
                <span className="text-police-cyan font-bold">{speedPercent}%</span>
              </div>
              <input
                type="range"
                min={25}
                max={100}
                value={speedPercent}
                onChange={(e) => onSpeedPercentChange(Number(e.target.value))}
                className="w-full accent-cyan-400 cursor-pointer h-2 bg-slate-800 rounded-lg"
              />
            </div>
          )}

          <div className="w-full bg-slate-950/90 border border-police-cyan/40 rounded-xl p-2 text-center font-mono">
            <div className="text-[10px] text-slate-400">HOLAT</div>
            <div className={`text-sm font-black tracking-wider ${hint ? 'text-amber-300' : 'text-police-cyan'}`}>
              {hint || motionLabel}
            </div>
          </div>
        </div>

        {/* O'NG USTUN: KATTA TORMOZ VA GAZ PEDALLARI */}
        <div className="bg-slate-900/75 border border-slate-700/80 rounded-2xl p-4 flex flex-col items-center justify-between shadow-inner">
          <div className="text-[11px] font-mono text-slate-400 uppercase tracking-widest">
            Pedallar (Multi-Touch)
          </div>
          {pedalsEl}
        </div>
      </div>
    );
  }

  // layout === 'sidebar' (HUDView o'ng paneli)
  return (
    <div
      onContextMenu={blockContextMenu}
      onDragStart={blockContextMenu}
      style={containerNoCalloutStyle}
      className="w-full flex-1 flex flex-col items-center justify-between gap-2 select-none"
    >
      {/* Tezlik darajalari: 1 (50%), 2 (75%), 3 (100%) */}
      {speedLevel && onSpeedLevelChange && (
        <div className="grid grid-cols-3 gap-1 w-full">
          {[
            { lvl: 1 as const, label: '1 (50%)' },
            { lvl: 2 as const, label: '2 (75%)' },
            { lvl: 3 as const, label: '3 (100%)' }
          ].map(({ lvl, label }) => (
            <button
              key={lvl}
              type="button"
              draggable={false}
              onContextMenu={blockContextMenu}
              onDragStart={blockContextMenu}
              onClick={() => onSpeedLevelChange(lvl)}
              style={noCalloutStyle}
              className={`py-1 rounded text-[10px] font-bold font-mono select-none touch-none transition-colors border ${
                speedLevel === lvl
                  ? 'bg-police-cyan/20 border-police-cyan text-police-cyan shadow-[0_0_8px_rgba(0,229,255,0.3)]'
                  : 'bg-tactical-850 border-tactical-700 text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {/* Gorizontal P R N D selektori */}
      <div className="w-full bg-tactical-950/95 border border-tactical-700 rounded-xl p-1 grid grid-cols-4 gap-1">
        {GEARS.map((g) => {
          const isAct = gear === g.id;
          return (
            <button
              key={g.id}
              type="button"
              draggable={false}
              onContextMenu={blockContextMenu}
              onDragStart={blockContextMenu}
              onClick={() => applyGear(g.id)}
              style={noCalloutStyle}
              aria-label={g.title}
              className={`py-1.5 rounded-lg border font-mono font-black text-base select-none touch-none transition-all ${
                isAct
                  ? g.activeCls
                  : 'bg-tactical-900 border-transparent text-slate-500 hover:text-slate-200 hover:border-tactical-600'
              }`}
            >
              {g.id}
            </button>
          );
        })}
      </div>

      {/* Interaktiv Rul */}
      <div className="w-full my-0.5">{steeringWheelEl}</div>

      {/* Jonli holat / maslahat */}
      <div
        className={`w-full text-center text-[10px] font-mono font-bold py-1 px-2 rounded-lg border transition-colors ${
          hint
            ? 'bg-amber-950/60 border-amber-500/60 text-amber-300'
            : brake
            ? 'bg-rose-950/60 border-rose-500/60 text-rose-300'
            : gear === 'D' && activeCmd !== 'S'
            ? 'bg-emerald-950/50 border-emerald-500/50 text-emerald-300'
            : gear === 'R' && activeCmd !== 'S'
            ? 'bg-amber-950/50 border-amber-500/50 text-amber-300'
            : 'bg-tactical-950/80 border-tactical-700 text-slate-400'
        }`}
      >
        {hint || motionLabel}
      </div>

      {/* TORMOZ va GAZ pedallari */}
      {pedalsEl}
    </div>
  );
};
