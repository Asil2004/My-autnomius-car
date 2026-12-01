import React, { useState } from 'react';
import { useRobot } from '../context/RobotContext';
import { Sliders, Server, CheckCircle2, Volume2, Save, ShieldCheck } from 'lucide-react';
import { tacticalAudio } from '../services/audioService';
import { PtzCameraCard } from './PtzCameraCard';
import { CamLinkCard } from './CamLinkCard';
import { PiConfigCard } from './PiConfigCard';

export const SettingsView: React.FC = () => {
  const { esp32Ip, setEsp32Ip, esp32Enabled, setEsp32Enabled, getGatewayBase } = useRobot();
  const [espIpInput, setEspIpInput] = useState(esp32Ip);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [espTestResult, setEspTestResult] = useState<string | null>(null);
  const [rampUp, setRampUp] = useState<number>(4);
  const gatewayBase = getGatewayBase();

  const applyRampUp = async (up: number) => {
    setRampUp(up);
    tacticalAudio.playClick();
    const base = espIpInput.trim().startsWith('http') ? espIpInput.trim().replace(/\/+$/, '') : `http://${espIpInput.trim()}`;
    try {
      await fetch(`${base}/ramp?up=${up}`, { mode: 'no-cors' });
      setEspTestResult(`Yumshoq qo'zg'alish (Soft-Start = ${up}) ESP32 ga yuborildi.`);
      setTimeout(() => setEspTestResult(null), 3000);
    } catch {
      setEspTestResult('ESP32 ga ulanib bo‘lmadi (Soft-Start yuborilmadi).');
    }
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setEsp32Ip(espIpInput);
    setSaveSuccess(true);
    tacticalAudio.playClick();
    setTimeout(() => setSaveSuccess(false), 2500);
  };

  const handleTestEsp32 = async () => {
    setEspTestResult('Ulanmoqda...');
    try {
      await fetch(`${espIpInput}/move?dir=S`, { mode: 'no-cors' });
      setEspTestResult('Muvaffaqiyatli! STOP signali uzatildi.');
      setTimeout(() => setEspTestResult(null), 3000);
    } catch (e: unknown) {
      setEspTestResult('Xatolik: ' + (e instanceof Error ? e.message : "Ulanib bo'lmadi"));
      setTimeout(() => setEspTestResult(null), 4000);
    }
  };

  const testAudioTone = () => {
    tacticalAudio.playCommandBeep();
    setTimeout(() => tacticalAudio.playObstacleAlert(), 300);
  };

  return (
    <div className="flex-1 flex flex-col p-3 sm:p-5 overflow-y-auto max-w-5xl mx-auto w-full select-none space-y-4">
      <div className="hud-panel rounded-xl p-4 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center space-x-3">
          <div className="w-10 h-10 rounded-lg bg-police-blue/20 border border-police-cyan/40 flex items-center justify-center">
            <Sliders className="w-6 h-6 text-police-cyan" />
          </div>
          <div>
            <h2 className="text-base font-extrabold text-white font-mono tracking-wider">TIZIM VA USKUNALAR SOZLAMALARI</h2>
            <p className="text-xs font-mono text-slate-400">
              Raspberry Pi 5 (doimiy yadro) • CP-159-1 PTZ • ESP32 BTS7960
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            window.location.hash = '#admin';
          }}
          className="px-3 py-2 rounded-lg bg-police-blue/20 hover:bg-police-blue/40 border border-police-cyan/50 text-police-cyan font-mono text-xs font-bold flex items-center gap-1.5"
        >
          <ShieldCheck className="w-4 h-4" />
          Admin Panel (#admin)
        </button>
      </div>

      {/* Raspberry Pi 5 da 1 marta saqlanadigan doimiy sozlamalar */}
      <PiConfigCard gatewayBase={gatewayBase} />

      {/* Robotlar parki (WebRTC Planshet kamerasi va shifrlangan MQTT kanal) */}
      <CamLinkCard />

      {/* 3-linzali CP-159-1 PTZ Kamera */}
      <PtzCameraCard />

      {/* ESP32 motor moduli aloqasi */}
      <div className="hud-panel rounded-xl p-4 flex flex-col justify-between">
        <div>
          <h3 className="font-mono text-sm font-bold text-white mb-2 flex items-center space-x-2">
            <Server className="w-4 h-4 text-police-cyan" />
            <span>ESP32 BTS7960 MOTOR MODULI (2 XIL WI-FI: PI + PLANSHET DIRECT)</span>
          </h3>
          <p className="text-xs text-slate-400 mb-4 font-mono">
            ESP32 USB/Pi orqali ham, Wi-Fi orqali ham ishlaydi. Raspberry Pi o'chib qolganda planshetni{' '}
            <span className="text-emerald-300 font-bold">QALQON-DIRECT</span> (parol: <span className="text-white font-bold">qalqon123</span>) Wi-Fi ga ulab{' '}
            <span className="text-police-cyan font-bold">192.168.4.1</span> dan haydash mumkin.
          </p>

          <form onSubmit={handleSave} className="space-y-3 font-mono text-xs">
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-police-cyan font-bold">ESP32 Wi-Fi Motor Moduli:</label>
                <button
                  type="button"
                  onClick={() => setEsp32Enabled(!esp32Enabled)}
                  className={`px-2.5 py-0.5 rounded text-[10px] font-bold ${
                    esp32Enabled ? 'bg-emerald-600 text-white' : 'bg-tactical-800 text-slate-400'
                  }`}
                >
                  {esp32Enabled ? 'YOQILGAN' : "O'CHIRILGAN"}
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-2">
                <button
                  type="button"
                  onClick={() => {
                    tacticalAudio.playClick();
                    setEspIpInput('http://192.168.4.1');
                    setEsp32Ip('http://192.168.4.1');
                  }}
                  className={`px-3 py-2 rounded-lg border text-left transition-colors ${
                    espIpInput.includes('192.168.4.1')
                      ? 'bg-emerald-900/40 border-emerald-400 text-emerald-200'
                      : 'bg-tactical-950 border-tactical-700 text-slate-300 hover:border-police-cyan'
                  }`}
                >
                  <div className="font-bold">Planshet Direct AP (Pi siz)</div>
                  <div className="text-[10px] text-slate-400">http://192.168.4.1 (QALQON-DIRECT)</div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    tacticalAudio.playClick();
                    setEspIpInput('http://192.168.43.50');
                    setEsp32Ip('http://192.168.43.50');
                  }}
                  className={`px-3 py-2 rounded-lg border text-left transition-colors ${
                    espIpInput.includes('192.168.43.50')
                      ? 'bg-police-blue/25 border-police-cyan text-white'
                      : 'bg-tactical-950 border-tactical-700 text-slate-300 hover:border-police-cyan'
                  }`}
                >
                  <div className="font-bold">Pi / Hotspot Wi-Fi (STA)</div>
                  <div className="text-[10px] text-slate-400">http://192.168.43.50</div>
                </button>
              </div>
              <div className="flex space-x-2">
                <input
                  type="text"
                  value={espIpInput}
                  onChange={(e) => setEspIpInput(e.target.value)}
                  placeholder="http://192.168.4.1"
                  className="flex-1 bg-tactical-950 border border-tactical-700 rounded-lg px-3 py-2 text-white font-mono focus:outline-none focus:border-police-cyan text-xs"
                />
                <button
                  type="button"
                  onClick={handleTestEsp32}
                  className="px-3 py-2 rounded-lg bg-tactical-800 hover:bg-tactical-700 text-police-cyan border border-tactical-600 text-xs font-bold"
                >
                  Test
                </button>
              </div>
              {espTestResult && <p className="mt-1 text-[11px] text-emerald-400 font-mono">{espTestResult}</p>}
            </div>

            <div>
              <label className="block text-police-cyan font-bold mb-1.5">Yumshoq qo'zg'alish (Soft-Start Rampa):</label>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { up: 2, label: 'Juda yumshoq (2)' },
                  { up: 4, label: "O'rtacha · Tavsiya (4)" },
                  { up: 8, label: 'Tezroq (8)' }
                ].map((opt) => (
                  <button
                    key={opt.up}
                    type="button"
                    onClick={() => void applyRampUp(opt.up)}
                    className={`py-2 px-2 rounded-lg border text-[11px] font-bold transition-colors ${
                      rampUp === opt.up
                        ? 'bg-police-blue/30 border-police-cyan text-white'
                        : 'bg-tactical-950 border-tactical-700 text-slate-300 hover:border-tactical-500'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="pt-2">
              <button
                type="submit"
                className="w-full py-2.5 rounded-lg bg-police-blue hover:bg-blue-600 text-white font-mono font-bold flex items-center justify-center space-x-2 transition-all"
              >
                <Save className="w-4 h-4" />
                <span>ESP32 SOZLAMALARINI SAQLASH</span>
              </button>
            </div>

            {saveSuccess && (
              <div className="p-2 rounded bg-emerald-950 text-emerald-300 border border-emerald-700 flex items-center space-x-2 text-[11px]">
                <CheckCircle2 className="w-4 h-4" />
                <span>Konfiguratsiya yangilandi!</span>
              </div>
            )}
          </form>
        </div>

        <div className="mt-4 pt-3 border-t border-tactical-700/60 flex items-center justify-between text-xs font-mono">
          <span className="text-slate-400">Bluetooth kalonka / Audio signal testi:</span>
          <button
            onClick={testAudioTone}
            className="px-2.5 py-1 rounded bg-tactical-800 hover:bg-tactical-700 text-police-cyan border border-tactical-600 flex items-center space-x-1"
          >
            <Volume2 className="w-3.5 h-3.5" />
            <span>Sinov Tone</span>
          </button>
        </div>
      </div>
    </div>
  );
};
