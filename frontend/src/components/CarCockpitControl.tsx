import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from 'lucide-react';
import type { MecanumCommand } from '../types/robot';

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

function computeDrive(
  steer: number,
  fwd: boolean,
  back: boolean
): { x: number; y: number; cmd: MecanumCommand } {
  if (fwd && back) {
    return { x: 0, y: 0, cmd: 'S' };
  }
  const s = Math.abs(steer) < STEER_DEADZONE ? 0 : Math.round(Math.max(-100, Math.min(100, steer)));

  if (fwd) {
    const cmd: MecanumCommand = s <= -25 ? 'G' : s >= 25 ? 'I' : 'F';
    return { x: s, y: 100, cmd };
  }
  if (back) {
    const cmd: MecanumCommand = s <= -25 ? 'H' : s >= 25 ? 'J' : 'B';
    return { x: s, y: -100, cmd };
  }
  if (s !== 0) {
    return { x: s, y: 0, cmd: s < 0 ? 'L' : 'R' };
  }
  return { x: 0, y: 0, cmd: 'S' };
}

function getMotionText(cmd: MecanumCommand): string {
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
      return "TO'XTAB TURIBDI";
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
  const [steer, setSteer] = useState<number>(0); // -100..+100
  const [fwd, setFwd] = useState<boolean>(false);
  const [back, setBack] = useState<boolean>(false);
  const [draggingWheel, setDraggingWheel] = useState<boolean>(false);
  const [activeCmd, setActiveCmd] = useState<MecanumCommand>('S');

  const steerRef = useRef<number>(0);
  const fwdRef = useRef<boolean>(false);
  const backRef = useRef<boolean>(false);
  const heartbeatRef = useRef<number | null>(null);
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

  const clearHeartbeat = useCallback(() => {
    if (heartbeatRef.current !== null) {
      window.clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
  }, []);

  const syncDrive = useCallback(
    (forceStopIfIdle = false) => {
      const next = computeDrive(steerRef.current, fwdRef.current, backRef.current);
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

  // OLDINGA pedali
  const onFwdDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    fwdRef.current = true;
    setFwd(true);
    syncDrive(false);
  };

  const onFwdUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!fwdRef.current) return;
    fwdRef.current = false;
    setFwd(false);
    syncDrive(true);
  };

  // ORQAGA pedali
  const onBackDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    backRef.current = true;
    setBack(true);
    syncDrive(false);
  };

  const onBackUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!backRef.current) return;
    backRef.current = false;
    setBack(false);
    syncDrive(true);
  };

  // Oyna fokusdan chiqqanda yoki komponent yopilganda xavfsiz to'xtash
  useEffect(() => {
    const handleBlur = () => {
      wheelPointerIdRef.current = null;
      setDraggingWheel(false);
      steerRef.current = 0;
      wheelAngleDegRef.current = 0;
      fwdRef.current = false;
      backRef.current = false;
      setSteer(0);
      setFwd(false);
      setBack(false);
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
      if (lastDriveRef.current.cmd !== 'S') {
        onStopRef.current();
      }
    };
  }, [clearHeartbeat]);

  const degDisplay = Math.round((steer / 100) * MAX_ANGLE);
  const steerLabel =
    Math.abs(steer) < STEER_DEADZONE
      ? `TO'G'RI 0°`
      : steer < 0
      ? `CHAP ${Math.abs(steer)}% (${degDisplay}°)`
      : `O'NG ${steer}% (+${degDisplay}°)`;

  const hubGlyph = fwd && !back ? '▲' : back && !fwd ? '▼' : `${degDisplay}°`;
  const wheelSizeCls = layout === 'fullscreen' ? 'w-56 h-56 sm:w-64 sm:h-64' : 'w-40 h-40 sm:w-44 sm:h-44';

  const steeringWheelEl = (
    <div className="flex flex-col items-center gap-2 w-full">
      <div className="text-[10px] font-mono font-bold tracking-wider px-2.5 py-0.5 rounded-full bg-tactical-950/90 border border-tactical-700 text-police-cyan">
        {steerLabel}
      </div>

      <div className="flex items-center justify-center gap-2.5 w-full">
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
            layout === 'fullscreen' ? 'w-12 h-24' : 'w-8 h-16'
          } ${
            steer <= -80
              ? 'bg-police-cyan/30 border-police-cyan text-white shadow-[0_0_12px_rgba(0,229,255,0.4)]'
              : 'bg-tactical-850 border-tactical-700 text-slate-300 hover:text-white hover:border-police-cyan/60'
          }`}
        >
          <ChevronLeft className={layout === 'fullscreen' ? 'w-7 h-7' : 'w-5 h-5'} />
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
          className={`relative ${wheelSizeCls} rounded-full flex items-center justify-center select-none cursor-grab active:cursor-grabbing`}
          aria-label="Rulni chapga yoki o'ngga burang"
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
                fill={fwd && !back ? '#34d399' : back && !fwd ? '#fbbf24' : '#94a3b8'}
                fontSize="9"
                fontWeight="700"
                fontFamily="monospace"
                className="select-none pointer-events-none"
              >
                {hubGlyph}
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
            layout === 'fullscreen' ? 'w-12 h-24' : 'w-8 h-16'
          } ${
            steer >= 80
              ? 'bg-police-cyan/30 border-police-cyan text-white shadow-[0_0_12px_rgba(0,229,255,0.4)]'
              : 'bg-tactical-850 border-tactical-700 text-slate-300 hover:text-white hover:border-police-cyan/60'
          }`}
        >
          <ChevronRight className={layout === 'fullscreen' ? 'w-7 h-7' : 'w-5 h-5'} />
        </button>
      </div>
    </div>
  );

  const pedalsEl = (
    <div
      className={`grid grid-cols-2 gap-3 w-full items-stretch ${
        layout === 'fullscreen' ? 'flex-1 min-h-[200px] max-w-[400px] mx-auto' : ''
      }`}
    >
      {/* ORQAGA pedali */}
      <button
        type="button"
        draggable={false}
        onContextMenu={blockContextMenu}
        onDragStart={blockContextMenu}
        onPointerDown={onBackDown}
        onPointerUp={onBackUp}
        onPointerCancel={onBackUp}
        style={noCalloutStyle}
        aria-label="Orqaga"
        className={`relative rounded-xl border-2 font-mono font-black flex flex-col items-center justify-center gap-1.5 p-3 select-none touch-none transition-all ${
          layout === 'fullscreen' ? 'min-h-[200px]' : 'h-28'
        } ${
          back && !fwd
            ? 'bg-amber-500 border-amber-200 text-slate-950 scale-95 shadow-[0_0_24px_rgba(245,158,11,0.8)]'
            : 'bg-gradient-to-b from-slate-800 to-slate-950 border-amber-500/75 text-amber-300 hover:border-amber-400 shadow-lg'
        }`}
      >
        <ArrowDown className={layout === 'fullscreen' ? 'w-10 h-10 pointer-events-none' : 'w-6 h-6 pointer-events-none'} />
        <span className={layout === 'fullscreen' ? 'text-base tracking-widest pointer-events-none' : 'text-xs tracking-wider pointer-events-none'}>
          ORQAGA
        </span>
      </button>

      {/* OLDINGA pedali */}
      <button
        type="button"
        draggable={false}
        onContextMenu={blockContextMenu}
        onDragStart={blockContextMenu}
        onPointerDown={onFwdDown}
        onPointerUp={onFwdUp}
        onPointerCancel={onFwdUp}
        style={noCalloutStyle}
        aria-label="Oldinga"
        className={`relative rounded-xl border-2 font-mono font-black flex flex-col items-center justify-center gap-1.5 p-3 select-none touch-none transition-all ${
          layout === 'fullscreen' ? 'min-h-[200px]' : 'h-28'
        } ${
          fwd && !back
            ? 'bg-emerald-500 border-emerald-200 text-slate-950 scale-95 shadow-[0_0_24px_rgba(16,185,129,0.8)]'
            : 'bg-gradient-to-b from-slate-800 to-slate-950 border-emerald-500/75 text-emerald-300 hover:border-emerald-400 shadow-lg'
        }`}
      >
        <ArrowUp className={layout === 'fullscreen' ? 'w-10 h-10 pointer-events-none' : 'w-6 h-6 pointer-events-none'} />
        <span className={layout === 'fullscreen' ? 'text-base tracking-widest pointer-events-none' : 'text-xs tracking-wider pointer-events-none'}>
          OLDINGA
        </span>
      </button>
    </div>
  );

  const motionLabel = getMotionText(activeCmd);

  if (layout === 'fullscreen') {
    return (
      <div
        onContextMenu={blockContextMenu}
        onDragStart={blockContextMenu}
        style={containerNoCalloutStyle}
        className="flex-1 grid grid-cols-1 md:grid-cols-2 gap-4 p-4 select-none overflow-hidden"
      >
        {/* CHAP USTUN: KATTA RUL */}
        <div className="bg-slate-900/75 border border-slate-700/80 rounded-2xl p-5 flex flex-col items-center justify-center shadow-inner">
          <div className="text-[11px] font-mono text-slate-400 uppercase tracking-widest mb-3">
            Rul Boshqaruvi
          </div>
          {steeringWheelEl}
        </div>

        {/* O'NG USTUN: TEZLIK + HOLAT + ORQAGA / OLDINGA */}
        <div className="bg-slate-900/75 border border-slate-700/80 rounded-2xl p-5 flex flex-col items-center justify-between gap-4 shadow-inner">
          <div className="w-full max-w-[400px] space-y-2.5">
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
              <div
                className={`text-sm font-black tracking-wider ${
                  fwd && !back
                    ? 'text-emerald-300'
                    : back && !fwd
                    ? 'text-amber-300'
                    : 'text-police-cyan'
                }`}
              >
                {motionLabel}
              </div>
            </div>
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
      className="w-full flex-1 flex flex-col items-center justify-between gap-2.5 select-none"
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

      {/* Interaktiv Rul */}
      <div className="w-full my-1">{steeringWheelEl}</div>

      {/* Jonli holat */}
      <div
        className={`w-full text-center text-[10px] font-mono font-bold py-1.5 px-2 rounded-lg border transition-colors ${
          fwd && !back
            ? 'bg-emerald-950/50 border-emerald-500/50 text-emerald-300'
            : back && !fwd
            ? 'bg-amber-950/50 border-amber-500/50 text-amber-300'
            : activeCmd !== 'S'
            ? 'bg-cyan-950/50 border-police-cyan/50 text-police-cyan'
            : 'bg-tactical-950/80 border-tactical-700 text-slate-400'
        }`}
      >
        {motionLabel}
      </div>

      {/* ORQAGA va OLDINGA pedallari */}
      {pedalsEl}
    </div>
  );
};
