import React, { useEffect, useState } from 'react';
import { Cpu, RefreshCw, Save, CheckCircle2, AlertTriangle } from 'lucide-react';
import type { PiPersistentConfig, SpeedLevel } from '../types/robot';
import type { RemoteLink } from '../services/remoteClient';
import { tacticalAudio } from '../services/audioService';

interface PiConfigCardProps {
  link?: RemoteLink;
  gatewayBase?: string;
}

const DEFAULT_CFG: PiPersistentConfig = {
  robot_id: 'QALQON-01',
  vps_url: 'https://jarvis.nspi.uz',
  vps_token: '',
  admin_token: '',
  default_speed: 2,
  remote_allowed: true,
  remote_max_speed: 2,
  ptz_host: '192.168.1.100'
};

export const PiConfigCard: React.FC<PiConfigCardProps> = ({ link, gatewayBase }) => {
  const [cfg, setCfg] = useState<PiPersistentConfig>(DEFAULT_CFG);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const loadConfig = async () => {
    setLoading(true);
    setStatus(null);
    try {
      let data: PiPersistentConfig | null = null;
      if (link) {
        data = await link.getPiConfig();
      } else if (gatewayBase) {
        const res = await fetch(`${gatewayBase}/api/pi/config`, { cache: 'no-store' });
        if (res.ok) data = (await res.json()) as PiPersistentConfig;
      }
      if (data) {
        setCfg({
          robot_id: data.robot_id || 'QALQON-01',
          vps_url: data.vps_url || 'https://jarvis.nspi.uz',
          vps_token: data.vps_token || '',
          admin_token: data.admin_token || '',
          default_speed: ([1, 2, 3].includes(Number(data.default_speed)) ? Number(data.default_speed) : 2) as SpeedLevel,
          remote_allowed: data.remote_allowed !== false,
          remote_max_speed: ([1, 2, 3].includes(Number(data.remote_max_speed)) ? Number(data.remote_max_speed) : 2) as SpeedLevel,
          ptz_host: data.ptz_host || '192.168.1.100'
        });
      }
    } catch {
      /* Pi hali ulanmagan bo'lishi mumkin */
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link, gatewayBase]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatus(null);
    tacticalAudio.playClick();
    try {
      if (link) {
        const res = await link.savePiConfig(cfg);
        setStatus({ ok: res.ok, text: res.message || (res.ok ? 'Saqlandi!' : 'Xatolik') });
      } else if (gatewayBase) {
        const res = await fetch(`${gatewayBase}/api/pi/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cfg)
        });
        if (res.ok) {
          setStatus({ ok: true, text: 'Raspberry Pi 5 xotirasiga doimiy saqlandi! Qayta yoqilganda ham o‘zi ishlayveradi.' });
        } else {
          const body = await res.json().catch(() => ({}));
          setStatus({ ok: false, text: body?.detail || body?.message || `Pi javobi: ${res.status}` });
        }
      } else {
        setStatus({ ok: false, text: 'Pi Gateway manzili topilmadi' });
      }
    } catch {
      setStatus({ ok: false, text: "Pi ga ulanib bo'lmadi. Robot bilan tarmoq aloqasini tekshiring." });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="hud-panel rounded-xl p-4 space-y-3 border border-emerald-500/30">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Cpu className="w-4 h-4 text-emerald-400" />
          <h3 className="font-mono text-sm font-bold text-white">RASPBERRY PI 5 DOIMIY SOZLAMALARI (24/7)</h3>
        </div>
        <button
          type="button"
          onClick={() => void loadConfig()}
          disabled={loading}
          className="px-2.5 py-1 rounded bg-tactical-850 hover:bg-tactical-800 border border-tactical-700 text-xs font-mono text-police-cyan flex items-center gap-1"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Yangilash
        </button>
      </div>
      <p className="text-xs font-mono text-slate-400">
        Bu sozlamalarni planshetdan 1 marta saqlaysiz — Raspberry Pi 5 ularni diskka (pi_config.json / vps.env) yozib oladi va tokdan qayta yoqilganda ham planshetsiz 24/7 ishlayveradi.
      </p>

      <form onSubmit={handleSave} className="grid grid-cols-1 sm:grid-cols-2 gap-3 font-mono text-xs">
        <label className="flex flex-col gap-1">
          <span className="text-slate-300 font-semibold">Robot ID</span>
          <input
            type="text"
            value={cfg.robot_id}
            onChange={(e) => setCfg({ ...cfg, robot_id: e.target.value.toUpperCase() })}
            className="bg-tactical-950 border border-tactical-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-police-cyan"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-slate-300 font-semibold">VPS Server (Uplink URL)</span>
          <input
            type="url"
            value={cfg.vps_url}
            onChange={(e) => setCfg({ ...cfg, vps_url: e.target.value })}
            placeholder="https://jarvis.nspi.uz"
            className="bg-tactical-950 border border-tactical-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-police-cyan"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-slate-300 font-semibold">VPS Robot Token (ixtiyoriy)</span>
          <input
            type="password"
            value={cfg.vps_token}
            onChange={(e) => setCfg({ ...cfg, vps_token: e.target.value })}
            placeholder="Bo'sh bo'lsa o'zgarmaydi"
            className="bg-tactical-950 border border-tactical-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-police-cyan"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-slate-300 font-semibold">Admin Kirish Tokeni</span>
          <input
            type="password"
            value={cfg.admin_token}
            onChange={(e) => setCfg({ ...cfg, admin_token: e.target.value })}
            placeholder="Admin panel paroli/tokeni"
            className="bg-tactical-950 border border-tactical-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-police-cyan"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-slate-300 font-semibold">Boshlang'ich Tezlik (1–3)</span>
          <select
            value={cfg.default_speed}
            onChange={(e) => setCfg({ ...cfg, default_speed: Number(e.target.value) as SpeedLevel })}
            className="bg-tactical-950 border border-tactical-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-police-cyan"
          >
            <option value={1}>1 (50% Sekin)</option>
            <option value={2}>2 (75% O'rtacha)</option>
            <option value={3}>3 (100% Tez)</option>
          </select>
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-slate-300 font-semibold">Masofadan Maks. Tezlik</span>
          <select
            value={cfg.remote_max_speed}
            onChange={(e) => setCfg({ ...cfg, remote_max_speed: Number(e.target.value) as SpeedLevel })}
            className="bg-tactical-950 border border-tactical-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-police-cyan"
          >
            <option value={1}>1 (50%)</option>
            <option value={2}>2 (75%)</option>
            <option value={3}>3 (100%)</option>
          </select>
        </label>

        <label className="sm:col-span-2 flex items-center gap-2 text-slate-200 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={cfg.remote_allowed}
            onChange={(e) => setCfg({ ...cfg, remote_allowed: e.target.checked })}
            className="accent-emerald-500"
          />
          <span>Masofaviy boshqaruv (Admin / VR / jarvis.nspi.uz) ruxsati doim yoqilgan tursin</span>
        </label>

        <div className="sm:col-span-2">
          <button
            type="submit"
            disabled={saving}
            className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white font-bold flex items-center justify-center gap-2 transition-all"
          >
            <Save className="w-4 h-4" />
            <span>{saving ? 'Raspberry Pi ga yozilmoqda...' : 'RASPBERRY PI 5 GA DOIMIY SAQLASH'}</span>
          </button>
        </div>
      </form>

      {status && (
        <div
          className={`p-2.5 rounded-lg border text-xs font-mono flex items-center gap-2 ${
            status.ok
              ? 'bg-emerald-950/70 border-emerald-600 text-emerald-300'
              : 'bg-rose-950/70 border-rose-600 text-rose-300'
          }`}
        >
          {status.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{status.text}</span>
        </div>
      )}
    </div>
  );
};
