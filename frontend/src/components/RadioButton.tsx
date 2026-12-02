import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Radio } from 'lucide-react';
import { RadioRecorder, MAX_RADIO_MS } from '../services/radioVoice';
import { tacticalAudio } from '../services/audioService';
import { useRobot } from '../context/RobotContext';

/**
 * RATSIYA (operator): tugmani bosib turib gapiring, qo'yib yuborganda ovoz Pi 5 kalonkasida (Bluetooth) ratsiya ovozida chiqadi.
 */
export const RadioButton: React.FC = () => {
  const { addLog, sendRadioAudio } = useRobot();
  const recRef = useRef<RadioRecorder | null>(null);
  const [state, setState] = useState<'idle' | 'rec' | 'sending'>('idle');
  const [secs, setSecs] = useState(0);
  const [errHint, setErrHint] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const pressAtRef = useRef(0);
  const statusTimerRef = useRef<number | null>(null);

  const showStatus = useCallback((msg: string) => {
    setStatusMsg(msg);
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => setStatusMsg(null), 2500);
  }, []);

  const isInsecureHttp =
    typeof window !== 'undefined' && (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia);

  useEffect(() => {
    if (state !== 'rec') return;
    const t0 = Date.now();
    const t = window.setInterval(() => setSecs(Math.floor((Date.now() - t0) / 1000)), 250);
    return () => window.clearInterval(t);
  }, [state]);

  const finish = useCallback(async () => {
    const rec = recRef.current;
    if (!rec) return;
    recRef.current = null;
    setState('sending');
    const clip = await rec.stop().catch(() => null);
    if (!clip) {
      addLog('SYSTEM', 'warn', 'Ratsiya: juda qisqa (<0.5s), bosib turib gapiring');
      showStatus('Juda qisqa');
      setState('idle');
      return;
    }
    const ok = await sendRadioAudio(clip.audio, clip.mime, clip.ms);
    tacticalAudio.playClick();
    showStatus(ok ? 'YUBORILDI ✓' : 'YUBORILMADI');
    addLog('SYSTEM', ok ? 'success' : 'error', ok ? `Ratsiya Pi 5 ga yuborildi (${(clip.ms / 1000).toFixed(1)} s)` : "Ratsiya yuborilmadi (aloqa yo'q)");
    setState('idle');
  }, [addLog, sendRadioAudio, showStatus]);

  const begin = useCallback(async () => {
    if (recRef.current || state === 'sending') return;
    setErrHint(null);
    if (isInsecureHttp) {
      const { protocol, hostname, pathname, search } = window.location;
      const canOfferHttps = protocol === 'http:' && hostname !== 'localhost' && hostname !== '127.0.0.1';
      if (canOfferHttps) {
        const httpsUrl = `https://${hostname}:8443${pathname}${search}`;
        addLog('SYSTEM', 'warn', `Ratsiya (mikrofon) uchun HTTPS zarur: ${httpsUrl}`);
        if (
          window.confirm(
            `Ratsiya (mikrofon) HTTP sahifada brauzer tomonidan bloklanadi.\n\nHTTPS manzilga o'tilsinmi?\n${httpsUrl}\n\n(Eslatma: ogohlantirish chiqsa "Advanced / Qo'shimcha -> Proceed / Davom etish" ni bosing.)`
          )
        ) {
          window.location.href = httpsUrl;
        }
      } else {
        setErrHint('HTTPS zarur');
        addLog('SYSTEM', 'error', 'Ratsiya: brauzer xavfsiz (HTTPS) ulanishni talab qiladi');
      }
      return;
    }

    const rec = new RadioRecorder();
    recRef.current = rec;
    pressAtRef.current = Date.now();
    try {
      await rec.start(() => void finish());
      tacticalAudio.playCommandBeep();
      setSecs(0);
      setState('rec');
    } catch (err) {
      recRef.current = null;
      const errName = err instanceof Error ? err.name : '';
      const msg =
        errName === 'NotAllowedError'
          ? 'Mikrofonga ruxsat berilmadi (brauzer sozlamasidan ruxsat bering)'
          : errName === 'NotFoundError'
          ? 'Mikrofon qurilmasi topilmadi'
          : `Mikrofon xatosi${errName ? ` (${errName})` : ''}`;
      setErrHint(errName === 'NotFoundError' ? 'Mikrofon yoq' : 'Ruxsat yoq');
      addLog('SYSTEM', 'error', `Ratsiya: ${msg}`);
      setState('idle');
    }
  }, [addLog, finish, isInsecureHttp, state]);

  // Bosib turish: qo'yib yuborganda yuboriladi. Qisqa bosish (<350 ms): yozish davom etadi, keyingi bosishda yuboriladi
  const onDown = (e: React.PointerEvent) => {
    e.preventDefault();
    if (state === 'rec') {
      void finish();
      return;
    }
    void begin();
  };
  const onUp = () => {
    if (!recRef.current?.recording) return;
    if (Date.now() - pressAtRef.current > 350) void finish();
  };

  useEffect(
    () => () => {
      recRef.current?.cancel();
      if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    },
    []
  );

  return (
    <button
      onPointerDown={onDown}
      onPointerUp={onUp}
      onPointerLeave={(e) => {
        if (e.buttons) onUp();
      }}
      onContextMenu={(e) => e.preventDefault()}
      disabled={state === 'sending'}
      title={
        isInsecureHttp
          ? "Ratsiya uchun HTTPS (:8443) kerak — bosib o'tishingiz mumkin"
          : errHint
          ? `Ratsiya xato: ${errHint}`
          : `Ratsiya: bosib turib gapiring, qo'yib yuboring (maks. ${MAX_RADIO_MS / 1000} s). Ovoz robotda ratsiya ovozida chiqadi`
      }
      aria-label="Ratsiya: robotga ovoz yuborish"
      className={`px-2.5 py-1.5 rounded font-mono text-xs font-bold flex items-center gap-1.5 border transition-all select-none touch-none ${
        state === 'rec'
          ? 'bg-rose-600 text-white border-rose-300 animate-pulse shadow-[0_0_14px_rgba(244,63,94,0.7)]'
          : state === 'sending'
          ? 'bg-amber-600/40 text-amber-200 border-amber-500'
          : isInsecureHttp
          ? 'bg-amber-900/40 hover:bg-amber-800/60 text-amber-300 border-amber-500/60'
          : 'bg-emerald-900/40 hover:bg-emerald-800/60 text-emerald-300 border-emerald-500/60'
      }`}
    >
      <Radio className="w-4 h-4" />
      <span>
        {state === 'rec'
          ? `${secs}s · qo'yib yuboring`
          : state === 'sending'
          ? 'Yuborilmoqda…'
          : isInsecureHttp
          ? 'RATSIYA (HTTPS)'
          : statusMsg
          ? statusMsg
          : errHint
          ? `RATSIYA (${errHint})`
          : 'RATSIYA'}
      </span>
    </button>
  );
};
