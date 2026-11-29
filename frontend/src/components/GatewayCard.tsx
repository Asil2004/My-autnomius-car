import React, { useEffect, useState } from 'react';
import { Cloud, Check, Copy, RefreshCw, ShieldCheck, Wifi } from 'lucide-react';
import { faceCameraSettings } from '../services/faceCameraSettings';
import { ptzCameraService } from '../services/ptzCameraService';
import { lidarSerialService } from '../services/lidarSerialService';

/**
 * 🛡️ QALQON — Cloudflare HTTPS Gateway & MQTT Aloqa Kartochkasi
 * GitHub Pages (https://asil2004.github.io/My-autnomius-car/) da kamera,
 * LiDAR va boshqaruv kanallarining xavfsiz va uzluksiz ishlashini ta'minlaydi.
 */
export const GatewayCard: React.FC = () => {
  const [gwUrl, setGwUrl] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('qalqon_gateway_url') || '';
    }
    return '';
  });
  const [inputVal, setInputVal] = useState(gwUrl);
  const [testing, setTesting] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const handleUpdate = () => {
      const cur = localStorage.getItem('qalqon_gateway_url') || '';
      setGwUrl(cur);
      setInputVal(cur);
    };
    window.addEventListener('storage', handleUpdate);
    window.addEventListener('qalqon_gateway_updated', handleUpdate);
    return () => {
      window.removeEventListener('storage', handleUpdate);
      window.removeEventListener('qalqon_gateway_updated', handleUpdate);
    };
  }, []);

  const switchToPiLocal = () => {
    const piIp = (typeof window !== 'undefined' ? localStorage.getItem('qalqon_pi_ip') : null) || '10.37.195.132';
    const localGw = `http://${piIp}:8000`;
    localStorage.setItem('qalqon_link_pref', 'local');
    localStorage.setItem('qalqon_pi_ip', piIp);
    localStorage.setItem('qalqon_gateway_url', localGw);
    faceCameraSettings.setPiWebcamBase(localGw);
    ptzCameraService.setBase(`${localGw}/camera`);
    const localWs = `ws://${piIp}:8000/ws`;
    localStorage.setItem('qalqon_lidar_ws', localWs);
    lidarSerialService.connectWebSocket(localWs).catch(() => {});
    window.dispatchEvent(new CustomEvent('qalqon_gateway_updated', { detail: localGw }));
    setGwUrl(localGw);
    setInputVal(localGw);
    setStatus({ ok: true, msg: `✅ Barcha aloqalar Raspberry Pi 5 lokal manziliga (${localGw}) o'tkazildi!` });
    setTimeout(() => setStatus(null), 4000);
  };

  const switchToCloudTunnel = () => {
    localStorage.setItem('qalqon_link_pref', 'cloud');
    setStatus({ ok: true, msg: "Bulutli HTTPS tunnel rejimi tanlandi." });
    setTimeout(() => setStatus(null), 3000);
  };

  const handleSave = () => {
    const clean = inputVal.trim().replace(/\/+$/, '');
    if (clean) {
      localStorage.setItem('qalqon_gateway_url', clean);
      faceCameraSettings.setPiWebcamBase(clean);
      ptzCameraService.setBase(`${clean}/camera`);
      const wsGw = clean.replace(/^https?:\/\//i, clean.startsWith('https://') ? 'wss://' : 'ws://') + '/ws';
      localStorage.setItem('qalqon_lidar_ws', wsGw);
      lidarSerialService.connectWebSocket(wsGw).catch(() => {});
      window.dispatchEvent(new CustomEvent('qalqon_gateway_updated', { detail: clean }));
      setGwUrl(clean);
      setStatus({ ok: true, msg: 'Gateway muvaffaqiyatli saqlandi va ulandi!' });
    } else {
      localStorage.removeItem('qalqon_gateway_url');
      setGwUrl('');
      setStatus({ ok: false, msg: 'Gateway tozalandi.' });
    }
    setTimeout(() => setStatus(null), 3000);
  };

  const handleTest = async () => {
    const target = (inputVal || gwUrl).trim().replace(/\/+$/, '');
    if (!target) {
      setStatus({ ok: false, msg: 'Gateway manzili kiritilmagan.' });
      return;
    }
    setTesting(true);
    setStatus(null);
    try {
      const res = await fetch(`${target}/api/status`, {
        signal: AbortSignal.timeout(3500),
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        const mode = data.mode || 'MANUAL';
        const uptime = data.uptime_sec ? `${Math.floor(data.uptime_sec / 60)} daq` : 'Faol';
        setStatus({
          ok: true,
          msg: `✅ Pi 5 Aloqada! Rejim: ${mode}, Uptime: ${uptime}`
        });
      } else {
        setStatus({ ok: false, msg: `HTTP Xatolik: ${res.status}` });
      }
    } catch (err: any) {
      setStatus({ ok: false, msg: `Ulanib bo‘lmadi: ${err?.message || 'Server javob bermadi'}` });
    } finally {
      setTesting(false);
    }
  };

  const copyRobotLink = () => {
    const base = window.location.origin + window.location.pathname;
    const link = gwUrl ? `${base}?gw=${encodeURIComponent(gwUrl)}#robot` : `${base}#robot`;
    navigator.clipboard?.writeText?.(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  return (
    <div className="hud-panel rounded-xl p-4 space-y-3 font-mono border border-police-cyan/30 bg-police-blue/5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h3 className="text-sm font-bold text-white flex items-center gap-2">
          <Cloud className="w-4 h-4 text-police-cyan animate-pulse" />
          <span>CLOUDFLARE HTTPS GATEWAY (GITHUB PAGES UCHUN)</span>
        </h3>
        <span className={`text-xs font-bold px-2 py-0.5 rounded flex items-center gap-1.5 ${
          gwUrl
            ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
            : 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
        }`}>
          <span className={`w-2 h-2 rounded-full ${gwUrl ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'}`} />
          {gwUrl ? 'XAVFSIZ ALOQA FAOL (HTTPS)' : 'MQTT ORQALI KUTILMOQDA'}
        </span>
      </div>

      <p className="text-xs text-slate-400 leading-relaxed">
        GitHub Pages (<span className="text-police-cyan">https://</span>) xavfsiz protokoli ostida Pi 5 veb-kamerasi,
        LiDAR radari va boshqaruv kanallarining xavfsiz (Mixed Content siz) ishlashi uchun Cloudflare Tunnel manzilidan foydalaniladi.
        Pi 5 yoqilganda ushbu havola HiveMQ MQTT (<span className="text-police-cyan">qalqon/robot/gateway</span>) orqali avtomatik keladi.
      </p>

      <div className="flex gap-2 flex-wrap items-center pt-1">
        <button
          type="button"
          onClick={switchToPiLocal}
          className={`px-3 py-1.5 rounded-lg font-bold text-xs flex items-center gap-1.5 transition-all shadow ${
            inputVal.includes('10.37.195.132') || inputVal.startsWith('http://10.') || inputVal.startsWith('http://192.')
              ? 'bg-emerald-500 text-slate-950 shadow-emerald-500/30'
              : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/50 hover:bg-emerald-500/30'
          }`}
        >
          📶 Raspberry Pi 5 Lokal Manzili (10.37.195.132)
        </button>

        <button
          type="button"
          onClick={switchToCloudTunnel}
          className={`px-3 py-1.5 rounded-lg font-bold text-xs flex items-center gap-1.5 transition-all shadow ${
            inputVal.includes('.trycloudflare.com')
              ? 'bg-police-blue text-white shadow-blue-500/30'
              : 'bg-tactical-800 text-slate-300 border border-tactical-700 hover:bg-tactical-700'
          }`}
        >
          ☁️ Cloudflare HTTPS Tunnel
        </button>
      </div>

      <div className="flex gap-2 flex-wrap items-center">
        <div className="relative flex-1 min-w-[240px]">
          <input
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            spellCheck={false}
            placeholder="https://nom.trycloudflare.com"
            className="w-full bg-tactical-900 border border-tactical-700 rounded-lg px-3 py-2 text-white text-xs font-mono focus:outline-none focus:border-police-cyan placeholder:text-slate-600"
          />
        </div>

        {inputVal.trim() !== gwUrl && (
          <button
            type="button"
            onClick={handleSave}
            className="px-3 py-2 rounded-lg bg-police-blue hover:bg-blue-600 text-white text-xs font-bold transition-all shadow"
          >
            Saqlash
          </button>
        )}

        <button
          type="button"
          onClick={handleTest}
          disabled={testing}
          className="px-3 py-2 rounded-lg bg-tactical-800 hover:bg-tactical-700 text-slate-200 text-xs font-bold border border-tactical-600 flex items-center gap-1.5 transition-all"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin text-police-cyan' : ''}`} />
          <span>{testing ? 'Tekshirilmoqda...' : 'Tekshirish'}</span>
        </button>

        <button
          type="button"
          onClick={copyRobotLink}
          className="px-3 py-2 rounded-lg bg-tactical-800 hover:bg-tactical-700 text-police-cyan text-xs font-bold border border-police-cyan/40 flex items-center gap-1.5 transition-all"
          title="Ushbu robotga doimiy kirish havolasidan nusxa olish"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copied ? 'Nusxalandi!' : 'Havolani nusxalash'}</span>
        </button>
      </div>

      {status && (
        <div className={`p-2 rounded text-xs flex items-center gap-2 ${
          status.ok
            ? 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-300'
            : 'bg-rose-500/10 border border-rose-500/30 text-rose-300'
        }`}>
          {status.ok ? <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" /> : <Wifi className="w-4 h-4 text-rose-400 shrink-0" />}
          <span>{status.msg}</span>
        </div>
      )}
    </div>
  );
};
