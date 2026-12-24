import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Sliders,
  Settings,
  LogOut,
  ExternalLink,
  Shield
} from 'lucide-react';
import type { MecanumCommand } from '../types/robot';
import { CarCockpitControl } from './CarCockpitControl';
import { tacticalAudio } from '../services/audioService';

interface ESP32RemoteViewProps {
  onExit: () => void;
}

export const ESP32RemoteView: React.FC<ESP32RemoteViewProps> = ({ onExit }) => {
  // Sozlamalar holati
  const [connType, setConnType] = useState<'mqtt' | 'http'>(
    () => (localStorage.getItem('qalqon_conn_type') as 'mqtt' | 'http') || 'mqtt'
  );
  const [mqttTopic, setMqttTopic] = useState<string>(
    () => localStorage.getItem('qalqon_mqtt_topic') || 'qalqon/robot/cmd'
  );
  const [espIp, setEspIp] = useState<string>(
    () => localStorage.getItem('qalqon_esp_ip') || '192.168.43.50'
  );

  // Ulanish va holat
  const [connected, setConnected] = useState(false);
  const [statusText, setStatusText] = useState('ULANMOQDA...');
  const [speed, setSpeed] = useState<number>(100);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Ko'p tugmali (Multi-touch va klaviatura) holat registri
  const inputState = useRef({
    fwd: false,
    back: false,
    left: false,
    right: false
  });

  // MQTT Mijoz va heartbeat ref
  const mqttClientRef = useRef<any>(null);
  const heartbeatRef = useRef<number | null>(null);
  const currentCmdRef = useRef<string>('S');

  // ============================================================================
  // MQTT ULANTIRISH (Browser WebSocket orqali HiveMQ brokeriga)
  // ============================================================================
  useEffect(() => {
    if (connType !== 'mqtt') {
      setConnected(true);
      setStatusText('LOKAL (HTTP)');
      return;
    }

    let isMounted = true;
    setStatusText('ULANMOQDA...');
    setConnected(false);

    const initMqtt = async () => {
      try {
        if (!(window as any).mqtt) {
          await new Promise<void>((resolve, reject) => {
            const script = document.createElement('script');
            script.src = 'https://unpkg.com/mqtt@5.10.4/dist/mqtt.min.js';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('MQTT kutubxonasini yuklab bo\'lmadi'));
            document.head.appendChild(script);
          });
        }

        if (!isMounted) return;

        const mqttLib = (window as any).mqtt;
        const clientId = 'qalqon_web_' + Math.random().toString(16).substring(2, 10);

        const client = mqttLib.connect('wss://broker.hivemq.com:8884/mqtt', {
          clientId,
          clean: true,
          connectTimeout: 5000
        });

        mqttClientRef.current = client;

        client.on('connect', () => {
          if (!isMounted) return;
          setConnected(true);
          setStatusText('ONLINE (MQTT Bulut)');
        });

        client.on('error', (err: any) => {
          if (!isMounted) return;
          console.warn('[ESP32RemoteView] MQTT error:', err);
          setConnected(false);
          setStatusText('XATOLIK');
        });

        client.on('close', () => {
          if (!isMounted) return;
          setConnected(false);
          setStatusText('UZILDI');
        });
      } catch (e) {
        if (!isMounted) return;
        console.warn('MQTT ulanish xatosi:', e);
        setStatusText('KUTUBXONA XATOSI');
      }
    };

    initMqtt();

    return () => {
      isMounted = false;
      if (mqttClientRef.current) {
        mqttClientRef.current.end(true);
        mqttClientRef.current = null;
      }
    };
  }, [connType]);

  // ============================================================================
  // BUYRUQ YUBORISH
  // ============================================================================
  const sendRaw = useCallback(
    (cmd: string) => {
      if (connType === 'mqtt') {
        if (mqttClientRef.current && mqttClientRef.current.connected) {
          mqttClientRef.current.publish(mqttTopic, cmd);
        }
      } else {
        fetch(`http://${espIp}/move?dir=${cmd}`, { mode: 'no-cors' }).catch(() => {});
      }
    },
    [connType, mqttTopic, espIp]
  );

  // ============================================================================
  // DIFFERENSIAL BOG'LANGAN BUYRUQNI HISOBLASH (Multi-touch & Multi-key)
  // ============================================================================
  const evaluateMovement = useCallback(() => {
    const { fwd, back, left, right } = inputState.current;

    let nextCmd = 'S';

    if (fwd && !back) {
      if (left && !right) {
        nextCmd = 'G'; // Oldinga-chapga silliq egri burilish!
      } else if (right && !left) {
        nextCmd = 'I'; // Oldinga-o'ngga silliq egri burilish!
      } else {
        nextCmd = 'F'; // To'g'ri oldinga
      }
    } else if (back && !fwd) {
      if (left && !right) {
        nextCmd = 'H'; // Orqaga-chapga egri burilish!
      } else if (right && !left) {
        nextCmd = 'J'; // Orqaga-o'ngga egri burilish!
      } else {
        nextCmd = 'B'; // To'g'ri orqaga
      }
    } else if (left && !right) {
      nextCmd = 'L'; // Chapga burilish (Chap 50%, O'ng 100%)
    } else if (right && !left) {
      nextCmd = 'R'; // O'ngga burilish (Chap 100%, O'ng 50%)
    } else {
      nextCmd = 'S'; // To'xtash
    }

    if (nextCmd !== currentCmdRef.current) {
      currentCmdRef.current = nextCmd;

      if (nextCmd === 'S') {
        if (heartbeatRef.current) {
          window.clearInterval(heartbeatRef.current);
          heartbeatRef.current = null;
        }
        sendRaw('S');
      } else {
        tacticalAudio.playCommandBeep();
        sendRaw(nextCmd);

        // Keep-alive heartbeat (uzluksiz yuborib turish)
        if (heartbeatRef.current) window.clearInterval(heartbeatRef.current);
        heartbeatRef.current = window.setInterval(() => {
          if (currentCmdRef.current !== 'S') {
            sendRaw(currentCmdRef.current);
          }
        }, 250);
      }
    }
  }, [sendRaw]);

  // Alohida yo'nalishlarni o'zgartirish
  const setInput = useCallback(
    (key: 'fwd' | 'back' | 'left' | 'right', active: boolean) => {
      inputState.current[key] = active;
      evaluateMovement();
    },
    [evaluateMovement]
  );

  // Favqulodda to'xtatish
  const stopAll = useCallback(() => {
    inputState.current = { fwd: false, back: false, left: false, right: false };
    evaluateMovement();
  }, [evaluateMovement]);

  const handleCockpitDrive = useCallback(
    (x: number, y: number, cmd: MecanumCommand) => {
      currentCmdRef.current = cmd;
      if (connType === 'mqtt') {
        sendRaw(x === 0 && y === 0 ? 'S' : `J:${x},${y}`);
      } else {
        fetch(`http://${espIp}/move?x=${x}&y=${y}`, { mode: 'no-cors' }).catch(() => {});
      }
    },
    [connType, espIp, sendRaw]
  );

  const handleSpeedChange = (val: number) => {
    setSpeed(val);
    const pwm = Math.round((val / 100) * 255);
    if (connType === 'mqtt') {
      sendRaw(`V:${pwm}`);
    } else {
      fetch(`http://${espIp}/speed?val=${pwm}`, { mode: 'no-cors' }).catch(() => {});
    }
  };

  // ============================================================================
  // KLAVIATURA TINGLOVCHISI (W, A, S, D, ArrowKeys, Space)
  // ============================================================================
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement).tagName)) return;
      if (e.repeat) return;

      const key = e.key.toLowerCase();
      if (key === 'w' || key === 'arrowup') setInput('fwd', true);
      else if (key === 's' || key === 'arrowdown') setInput('back', true);
      else if (key === 'a' || key === 'arrowleft') setInput('left', true);
      else if (key === 'd' || key === 'arrowright') setInput('right', true);
      else if (key === ' ') stopAll();
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if (key === 'w' || key === 'arrowup') setInput('fwd', false);
      else if (key === 's' || key === 'arrowdown') setInput('back', false);
      else if (key === 'a' || key === 'arrowleft') setInput('left', false);
      else if (key === 'd' || key === 'arrowright') setInput('right', false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [setInput, stopAll]);

  // Sozlamalarni saqlash
  const handleSaveSettings = () => {
    localStorage.setItem('qalqon_conn_type', connType);
    localStorage.setItem('qalqon_mqtt_topic', mqttTopic);
    localStorage.setItem('qalqon_esp_ip', espIp);
    setSettingsOpen(false);
  };

  return (
    <div
      onContextMenu={(e) => e.preventDefault()}
      style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' }}
      className="flex flex-col h-full w-full bg-[#0b1320] text-slate-100 overflow-hidden select-none font-sans"
    >
      {/* Yuqori Panel */}
      <header className="h-13 bg-gradient-to-r from-teal-700 to-teal-900 px-4 flex items-center justify-between shadow-md border-b border-teal-600/40 z-10">
        <div className="flex items-center space-x-3">
          <button
            onClick={() => {
              tacticalAudio.playClick();
              onExit();
            }}
            title="Chiqish"
            className="p-1.5 rounded-lg bg-black/20 hover:bg-black/40 text-white transition-colors cursor-pointer"
          >
            <LogOut className="w-5 h-5" />
          </button>
          <div className="flex items-center space-x-2">
            <Shield className="w-5 h-5 text-teal-300" />
            <span className="font-bold text-sm tracking-wider">QALQON ESP32</span>
          </div>
          <span
            className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded-full transition-colors ${
              connected ? 'bg-emerald-500 text-black' : 'bg-rose-500 text-white'
            }`}
          >
            {statusText}
          </span>
        </div>

        <div className="flex items-center space-x-2">
          {/* Standalone HTML sahifasiga havola */}
          <a
            href="./controller.html"
            target="_blank"
            rel="noopener noreferrer"
            title="Alohida Pult Oynasida Ochish"
            className="p-2 rounded-lg bg-teal-800/60 hover:bg-teal-700 text-teal-200 transition-colors"
          >
            <ExternalLink className="w-4 h-4" />
          </a>

          <button
            onClick={() => setSettingsOpen(true)}
            title="Sozlamalar"
            className="p-2 rounded-lg bg-teal-800/60 hover:bg-teal-700 text-teal-200 transition-colors cursor-pointer"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Sozlamalar Modali */}
      {settingsOpen && (
        <div className="fixed inset-0 bg-black/75 z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl p-5 max-w-sm w-full shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-teal-400 flex items-center space-x-2">
              <Sliders className="w-5 h-5" />
              <span>Boshqaruv Sozlamalari</span>
            </h3>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-400 mb-1">Ulanish usuli:</label>
                <select
                  value={connType}
                  onChange={(e) => setConnType(e.target.value as 'mqtt' | 'http')}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg p-2 text-white outline-none"
                >
                  <option value="mqtt">Internet orqali (MQTT Cloud - Har qayerdan)</option>
                  <option value="http">Lokal Wi-Fi orqali (ESP32 HTTP)</option>
                </select>
              </div>

              {connType === 'mqtt' ? (
                <div>
                  <label className="block text-slate-400 mb-1">MQTT Mavzusi (Topic):</label>
                  <input
                    type="text"
                    value={mqttTopic}
                    onChange={(e) => setMqttTopic(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg p-2 text-white font-mono outline-none"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    ESP32 ham aynan shu mavzuga ulangan bo'lishi kerak.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setEspIp('192.168.4.1')}
                      className={`py-1.5 px-2 rounded-lg border text-[11px] font-mono font-bold ${
                        espIp === '192.168.4.1'
                          ? 'bg-emerald-700/40 border-emerald-400 text-emerald-200'
                          : 'bg-slate-950 border-slate-700 text-slate-300'
                      }`}
                    >
                      Planshet Direct (192.168.4.1)
                    </button>
                    <button
                      type="button"
                      onClick={() => setEspIp('192.168.43.50')}
                      className={`py-1.5 px-2 rounded-lg border text-[11px] font-mono font-bold ${
                        espIp === '192.168.43.50'
                          ? 'bg-teal-700/40 border-teal-400 text-teal-200'
                          : 'bg-slate-950 border-slate-700 text-slate-300'
                      }`}
                    >
                      Pi/Hotspot (192.168.43.50)
                    </button>
                  </div>
                  <label className="block text-slate-400 mb-1">ESP32 IP Manzili:</label>
                  <input
                    type="text"
                    value={espIp}
                    onChange={(e) => setEspIp(e.target.value.replace(/^https?:\/\//i, '').replace(/\/+$/, ''))}
                    placeholder="192.168.4.1"
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg p-2 text-white font-mono outline-none"
                  />
                  <p className="text-[10px] text-slate-400 leading-snug">
                    Raspberry Pi o'chiq bo'lganda planshetni <span className="text-emerald-300 font-semibold">QALQON-DIRECT</span> (parol: <span className="text-white">qalqon123</span>) Wi-Fi ga ulab <span className="text-teal-300">192.168.4.1</span> dan boshqaring.
                  </p>
                </div>
              )}
            </div>

            <div className="flex justify-end space-x-2 pt-2">
              <button
                onClick={() => setSettingsOpen(false)}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer"
              >
                Bekor qilish
              </button>
              <button
                onClick={handleSaveSettings}
                className="px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-bold cursor-pointer"
              >
                Saqlash
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Asosiy Mashina Kokpiti: Rul + PRND + GAZ/TORMOZ */}
      <div className="flex-1 flex flex-col max-w-5xl mx-auto w-full h-[calc(100dvh-52px)]">
        <CarCockpitControl
          layout="fullscreen"
          speedPercent={speed}
          onSpeedPercentChange={handleSpeedChange}
          onDriveVector={handleCockpitDrive}
          onStop={stopAll}
        />
      </div>
    </div>
  );
};
export default ESP32RemoteView;
