/* eslint-disable @typescript-eslint/no-explicit-any */
import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import type {
  MecanumCommand,
  SpeedLevel,
  BatteryState,
  PTZState,
  PatrolMode,
  SystemStatus,
  GPSState,
  RemoteStatus
} from '../types/robot';
import { tacticalAudio, SIREN_TONE_NAMES, type SirenTone } from '../services/audioService';
import { robotCall, operatorCalls, type RobotCommand } from '../services/voiceCall';
import { ptzCameraService } from '../services/ptzCameraService';
import { playRadio } from '../services/radioVoice';
import { camLinkSettings } from '../services/camLinkSettings';
import { fleetWatcher, selectedRobotStore } from '../services/robotCamLink';
import { navigationService } from '../services/navigationService';
import { esp32Service } from '../services/esp32Service';
import { gatewayWsService } from '../services/gatewayWsService';
import mqtt from 'mqtt';

/** Operator kuzatayotgan robot: tanlangani (onlayn bo'lsa), aks holda birinchi onlayn robot */
export function watchedRobotId(): string {
  const robots = fleetWatcher.getState().robots;
  const chosen = selectedRobotStore.get();
  if (chosen && robots.some((r) => r.id === chosen && r.online)) return chosen;
  return robots.find((r) => r.online)?.id || chosen || '';
}

export interface LogMessage {
  id: string;
  time: string;
  source: 'SERIAL' | 'RPI' | 'SYSTEM' | 'GPS';
  level: 'info' | 'warn' | 'error' | 'success';
  text: string;
}

interface RobotContextType {
  activeTab: 'hud' | 'maps' | 'settings';
  setActiveTab: (tab: 'hud' | 'maps' | 'settings') => void;

  // Motion & Mecanum
  lastCommand: MecanumCommand;
  speedLevel: SpeedLevel;
  setSpeedLevel: (lvl: SpeedLevel) => void;
  sendMecanumCommand: (cmd: MecanumCommand) => void;
  sendJoystickCoordinates: (x: number, y: number) => void;
  esp32Ip: string;
  setEsp32Ip: (ip: string) => void;
  esp32Enabled: boolean;
  setEsp32Enabled: (enabled: boolean) => void;
  isMoving: boolean;

  // Masofaviy admin (Pi remote_control.py) & Gateway
  remote: RemoteStatus | null;
  setRemoteAllowed: (allowed: boolean) => void;
  getGatewayBase: () => string;

  /** Haqiqiy batareya ma'lumoti hali kelmagan bo'lsa null */
  battery: BatteryState | null;

  // Camera & PTZ
  ptz: PTZState;
  setPTZ: React.Dispatch<React.SetStateAction<PTZState>>;

  // Police Strobe, Siren & Pi 5 Radio
  strobeActive: boolean;
  sirenActive: boolean;
  sirenTone: SirenTone | null;
  setSirenTone: (tone: SirenTone | null) => void;
  toggleStrobe: () => void;
  toggleSiren: () => void;
  sendRadioAudio: (audio: string, mime: string, ms: number) => Promise<boolean>;

  // Modes
  patrolMode: PatrolMode;
  setPatrolMode: (mode: PatrolMode) => void;

  // System & Logs
  system: SystemStatus;
  logs: LogMessage[];
  addLog: (source: LogMessage['source'], level: LogMessage['level'], text: string) => void;

  // Audio & Settings
  isMuted: boolean;
  toggleMute: () => void;

  // Qurilmaning haqiqiy GPS i
  gps: GPSState;
  startRealGPS: () => void;

  // ESP32 Connection & Aux
  esp32Status: string;
  esp32Connected: boolean;
  hornActive: boolean;
  lightActive: boolean;
  toggleHorn: () => void;
  toggleLight: () => void;
}

const RobotContext = createContext<RobotContextType | null>(null);

export const RobotProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [activeTab, setActiveTab] = useState<'hud' | 'maps' | 'settings'>('hud');

  const [lastCommand, setLastCommand] = useState<MecanumCommand>('S');
  const [remote, setRemote] = useState<RemoteStatus | null>(null);
  const [speedLevel, setSpeedLevelState] = useState<SpeedLevel>(2);
  const [isMoving, setIsMoving] = useState<boolean>(false);

  const prevCmdRef = useRef<MecanumCommand>('S');
  useEffect(() => {
    if (lastCommand === prevCmdRef.current) return;
    prevCmdRef.current = lastCommand;
    navigationService.setMoving(lastCommand !== 'S');
  }, [lastCommand]);

  const [esp32Connected, setEsp32Connected] = useState<boolean>(false);
  const [esp32Status, setEsp32Status] = useState<string>('ULANMOQDA...');
  const [hornActive, setHornActive] = useState<boolean>(false);
  const [lightActive, setLightActive] = useState<boolean>(false);
  const mqttClientRef = useRef<any>(null);
  const strobeRef = useRef(false);
  const strobeCmdAtRef = useRef(0);
  const setStrobeFromRobotRef = useRef<(on: boolean) => void>(() => {});
  const setSirenFromRobotRef = useRef<(siren: boolean, tone?: string | null) => void>(() => {});
  const heartbeatRef = useRef<number | null>(null);
  const currentCmdRef = useRef<MecanumCommand>('S');
  const pressedKeysRef = useRef<{ [key: string]: boolean }>({});

  const [logs, setLogs] = useState<LogMessage[]>(() => [
    { id: '1', time: new Date().toTimeString().slice(0, 8), source: 'SYSTEM', level: 'info', text: 'Qalqon ishga tushdi.' }
  ]);
  const addLogRef = useRef<(source: LogMessage['source'], level: LogMessage['level'], text: string) => void>(() => undefined);
  const addLog = useCallback((source: LogMessage['source'], level: LogMessage['level'], text: string) => {
    const timeStr = new Date().toTimeString().slice(0, 8);
    const newLog: LogMessage = {
      id: Math.random().toString(36).substring(2, 9),
      time: timeStr,
      source,
      level,
      text
    };
    setLogs((prev) => [newLog, ...prev.slice(0, 49)]);
  }, []);
  useEffect(() => {
    addLogRef.current = addLog;
  }, [addLog]);

  // ESP32 MQTT Ulanishi (HiveMQ broker orqali zaxira aloqa)
  useEffect(() => {
    let isMounted = true;
    const topic = localStorage.getItem('qalqon_mqtt_topic') || 'qalqon/robot/cmd';

    const initMqtt = () => {
      try {
        if (!isMounted) return;
        const clientId = 'qalqon_hud_' + Math.random().toString(16).substring(2, 10);
        const client = mqtt.connect('wss://broker.hivemq.com:8884/mqtt', {
          clientId,
          clean: true,
          connectTimeout: 5000,
          reconnectPeriod: 3000
        });
        mqttClientRef.current = client;

        client.on('connect', () => {
          if (!isMounted) return;
          setEsp32Connected(true);
          setEsp32Status('ONLINE (MQTT)');
          addLogRef.current('SYSTEM', 'success', `ESP32 MQTT brokerga ulandi (${topic})`);
          try {
            client.subscribe('qalqon/robot/telemetry');
            client.subscribe('qalqon/robot/ip');
            client.subscribe('qalqon/robot/local_url');
          } catch {
            /* ignore */
          }
        });

        client.on('message', (incomingTopic: string, payload: any) => {
          if (incomingTopic === 'qalqon/robot/ip' || incomingTopic === 'qalqon/robot/local_url') {
            try {
              const str = payload.toString().trim();
              const ip = str.replace(/^https?:\/\//i, '').replace(/:\d+.*$/, '');
              if (ip) {
                localStorage.setItem('qalqon_pi_ip', ip);
                const pref = localStorage.getItem('qalqon_link_pref');
                if (pref === 'local' || (typeof window !== 'undefined' && window.location.protocol === 'http:')) {
                  const localGw = `http://${ip}:8000`;
                  localStorage.setItem('qalqon_gateway_url', localGw);
                  ptzCameraService.setBase(`${localGw}/camera`);
                  void gatewayWsService.connectWebSocket(localGw);
                  addLogRef.current('SYSTEM', 'success', `Raspberry Pi 5 Lokal IP ulandi: ${localGw}`);
                }
              }
            } catch {
              /* ignore */
            }
          } else if (incomingTopic === 'qalqon/robot/telemetry') {
            try {
              const data = JSON.parse(payload.toString());
              if (typeof data.strobe === 'boolean') setStrobeFromRobotRef.current(data.strobe);
              if (typeof data.siren === 'boolean') setSirenFromRobotRef.current(data.siren, data.siren_tone);
            } catch {
              /* ignore */
            }
          }
        });

        client.on('error', () => {
          if (!isMounted) return;
          setEsp32Connected(false);
          setEsp32Status('XATOLIK');
        });

        client.on('close', () => {
          if (!isMounted) return;
          setEsp32Connected(false);
          setEsp32Status('UZILDI');
        });
      } catch {
        if (!isMounted) return;
        setEsp32Connected(false);
        setEsp32Status('ULANMADI');
      }
    };

    initMqtt();
    return () => {
      isMounted = false;
      try {
        mqttClientRef.current?.end();
      } catch {
        /* ignore */
      }
      if (heartbeatRef.current) clearInterval(heartbeatRef.current);
    };
  }, []);

  const [esp32Ip, setEsp32IpState] = useState<string>(() => esp32Service.getIp());
  const [esp32Enabled, setEsp32EnabledState] = useState<boolean>(() => esp32Service.getEnabled());

  const setEsp32Ip = (ip: string) => {
    esp32Service.setIp(ip);
    setEsp32IpState(esp32Service.getIp());
    addLog('SERIAL', 'info', `ESP32 IP manzili yangilandi: ${esp32Service.getIp()}`);
  };

  const setEsp32Enabled = (enabled: boolean) => {
    esp32Service.setEnabled(enabled);
    setEsp32EnabledState(enabled);
    addLog('SERIAL', 'info', `ESP32 to'g'ridan-to'g'ri aloqa: ${enabled ? 'YOQILDI' : "O'CHIRILDI"}`);
  };

  // VPS (jarvis.nspi.uz) / Pi 5 Gateway bazasini aniqlash
  const getGatewayBase = useCallback((): string => {
    if (typeof window === 'undefined') return '';
    const { protocol, hostname, port, origin, search } = window.location;

    if (hostname.includes('nspi.uz')) {
      try {
        localStorage.setItem('qalqon_gateway_url', origin);
      } catch {
        /* ignore */
      }
      ptzCameraService.setBase(`${origin}/camera`);
      return origin;
    }

    try {
      const sp = new URLSearchParams(search);
      const urlIp = sp.get('ip') || sp.get('gw');
      if (urlIp) {
        let clean = urlIp.trim();
        if (!/^https?:\/\//i.test(clean)) clean = `http://${clean}`;
        if (!clean.includes('.trycloudflare.com') && !clean.includes(':', 7)) clean = `${clean}:8000`;
        clean = clean.replace(/\/+$/, '');
        const rawIp = clean.replace(/^https?:\/\//, '').split(':')[0];
        localStorage.setItem('qalqon_pi_ip', rawIp);
        localStorage.setItem('qalqon_gateway_url', clean);
        ptzCameraService.setBase(`${clean}/camera`);
        return clean;
      }
    } catch {
      /* ignore */
    }

    try {
      const savedGw = localStorage.getItem('qalqon_gateway_url');
      if (savedGw && savedGw.trim().startsWith('http')) {
        const cleanGw = savedGw.trim().replace(/\/+$/, '');
        if (!(protocol === 'https:' && cleanGw.startsWith('http://'))) {
          ptzCameraService.setBase(`${cleanGw}/camera`);
          return cleanGw;
        }
      }
      const savedIp = localStorage.getItem('qalqon_pi_ip');
      if (savedIp && savedIp.trim() && !protocol.startsWith('https')) {
        return `http://${savedIp.trim()}:8000`;
      }
    } catch {
      /* ignore */
    }

    if (hostname.endsWith('.github.io')) return '';
    if (port === '5173' || port === '4173') return `http://${hostname}:8000`;
    if (protocol === 'https:' || protocol === 'http:') return origin;
    return '';
  }, []);

  // VPS Cloud Hub / Pi 5 WebSocket (/ws) ga avtomatik ulanish
  useEffect(() => {
    const base = getGatewayBase();
    if (!base) return;
    let cancelled = false;

    const ensureWs = async () => {
      if (cancelled || gatewayWsService.hasDirectLink()) return;
      const gw = getGatewayBase();
      if (gw) await gatewayWsService.connectWebSocket(gw);
    };
    void ensureWs();
    const timer = window.setInterval(() => void ensureWs(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [getGatewayBase]);

  // Lokal / VPS (/api/status) holatini kuzatish
  useEffect(() => {
    let active = true;
    const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
    const interval = setInterval(async () => {
      if (!active) return;

      const gw = getGatewayBase();
      if (gw) {
        try {
          const r = await fetch(`${gw}/api/status`, { signal: AbortSignal.timeout(2500), cache: 'no-store' });
          if (r.ok && active) {
            const j = await r.json();
            if (j?.cloud_relay && j?.robot_online) {
              setEsp32Connected(true);
              setEsp32Status(`VPS ONLINE (${j.robot_id || 'QALQON-01'})`);
            } else if (!j?.cloud_relay && (j?.esp32?.serial_connected || j?.status === 'ONLINE')) {
              setEsp32Connected(true);
              setEsp32Status(j?.esp32?.serial_connected ? 'ONLINE (PI USB)' : 'ONLINE (PI)');
            }
            if (j?.mode && typeof j.mode === 'string') {
              setPatrolModeState(j.mode.toUpperCase() as PatrolMode);
            }
            if (typeof j?.strobe === 'boolean') {
              strobeRef.current = j.strobe;
              setStrobeActive(j.strobe);
            }
            if (typeof j?.siren === 'boolean') {
              setSirenActive(j.siren);
              const tVal = j?.siren_tone;
              const nextTone = j.siren && ['A', 'B', 'C', 'D'].includes(tVal) ? (tVal as SirenTone) : j.siren ? 'A' : null;
              sirenToneRef.current = nextTone;
              setSirenToneState(nextTone);
            }
            if (j?.remote && typeof j.remote === 'object') {
              setRemote(j.remote as RemoteStatus);
            }
          }
        } catch {
          /* ignore */
        }
      }

      if (!esp32Enabled) return;
      const ip = esp32Service.getIp();
      if (isHttpsPage && ip.startsWith('http://')) return;
      try {
        const data = await esp32Service.fetchStatus();
        if (data && active && !esp32Connected) {
          setEsp32Connected(true);
          setEsp32Status('ONLINE (HTTP)');
        }
      } catch {
        /* ignore */
      }
    }, 2000);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [esp32Enabled, esp32Connected, getGatewayBase]);

  // 360° Analog Joystik koordinatalari (-100 dan +100 gacha)
  const sendJoystickCoordinates = useCallback(
    (x: number, y: number) => {
      const rx = Math.round(Math.max(-100, Math.min(100, x)));
      const ry = Math.round(Math.max(-100, Math.min(100, y)));
      if (rx === 0 && ry === 0) {
        setIsMoving(false);
        setLastCommand('S');
      } else {
        setIsMoving(true);
      }

      const sentWs = gatewayWsService.sendWsJson({ type: 'joystick', x: rx, y: ry });
      if (!sentWs) {
        const gw = getGatewayBase();
        if (gw) {
          fetch(`${gw}/api/esp32/joystick`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ x: rx, y: ry })
          }).catch(() => {});
        }
      }

      const topic = localStorage.getItem('qalqon_mqtt_topic') || 'qalqon/robot/cmd';
      if (mqttClientRef.current && mqttClientRef.current.connected) {
        try {
          mqttClientRef.current.publish(topic, rx === 0 && ry === 0 ? 'S' : `J:${rx},${ry}`);
        } catch {
          /* ignore */
        }
      }

      const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
      if (!isHttpsPage || esp32Service.getIp().startsWith('https://')) {
        esp32Service.sendJoystick(rx, ry);
      }
    },
    [getGatewayBase]
  );

  const sendRawToESP32 = useCallback(
    (cmdStr: string) => {
      const sentWs = gatewayWsService.sendWsJson({ type: 'cmd', cmd: cmdStr });
      if (!sentWs) {
        const gw = getGatewayBase();
        if (gw) {
          fetch(`${gw}/api/esp32/cmd`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cmd: cmdStr })
          }).catch(() => {});
        }
      }

      const topic = localStorage.getItem('qalqon_mqtt_topic') || 'qalqon/robot/cmd';
      if (mqttClientRef.current && mqttClientRef.current.connected) {
        try {
          mqttClientRef.current.publish(topic, cmdStr);
        } catch {
          /* ignore */
        }
      }

      const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
      if (esp32Service.getEnabled()) {
        const base = esp32Service.getIp();
        if (base && /^https?:\/\//i.test(base) && (!isHttpsPage || base.startsWith('https://'))) {
          fetch(`${base}/move?dir=${encodeURIComponent(cmdStr)}`, { mode: 'no-cors' }).catch(() => {});
        }
      }
    },
    [getGatewayBase]
  );

  const toggleHorn = useCallback(() => {
    setHornActive((prev) => {
      const next = !prev;
      sendRawToESP32(next ? 'HORN_ON' : 'HORN_OFF');
      addLogRef.current('SYSTEM', 'info', `Signal (Horn): ${next ? 'YOQILDI' : "O'CHIRILDI"}`);
      return next;
    });
  }, [sendRawToESP32]);

  const toggleLight = useCallback(() => {
    setLightActive((prev) => {
      const next = !prev;
      sendRawToESP32(next ? 'LIGHT_ON' : 'LIGHT_OFF');
      addLogRef.current('SYSTEM', 'info', `Fara (Light): ${next ? 'YOQILDI' : "O'CHIRILDI"}`);
      return next;
    });
  }, [sendRawToESP32]);

  const [battery] = useState<BatteryState | null>(null);
  const [ptz, setPTZ] = useState<PTZState>({ pan: 0, tilt: 15, zoom: 1, mode: 'AUTO_CAMERA' });
  const [strobeActive, setStrobeActive] = useState<boolean>(false);
  const [sirenActive, setSirenActive] = useState<boolean>(false);
  const [sirenTone, setSirenToneState] = useState<SirenTone | null>(null);
  const sirenToneRef = useRef<SirenTone | null>(null);
  const sirenCmdAtRef = useRef(0);
  const [patrolMode, setPatrolModeState] = useState<PatrolMode>('MANUAL');
  const patrolModeRef = useRef<PatrolMode>('MANUAL');
  patrolModeRef.current = patrolMode;

  const setPatrolMode = useCallback(
    (mode: PatrolMode) => {
      setPatrolModeState(mode);
      patrolModeRef.current = mode;
      addLogRef.current('SYSTEM', 'info', `Patrul rejimi: ${mode}`);
      gatewayWsService.sendWsJson({ type: 'patrol_mode', mode });
      const gw = getGatewayBase();
      if (gw) {
        fetch(`${gw}/api/patrol/mode?mode=${mode}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode })
        }).catch(() => {});
      }
    },
    [getGatewayBase]
  );

  const [gps, setGps] = useState<GPSState>({
    latitude: 40.09985,
    longitude: 65.36835,
    altitude: 348,
    accuracy: 3.5,
    speed: 0,
    heading: 135,
    timestamp: Date.now(),
    isReal: false,
    status: 'SEARCHING'
  });

  const [system] = useState<SystemStatus>({ serialWarning: null });
  const [isMuted, setIsMuted] = useState<boolean>(false);

  const watchIdRef = useRef<number | null>(null);
  const isLocalGpsActiveRef = useRef<boolean>(false);

  const startRealGPS = useCallback(() => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      setGps((prev) => ({
        ...prev,
        isReal: false,
        status: 'UNAVAILABLE',
        error: "Qurilmangizda GPS / Geolocation qo'llab-quvvatlanmaydi"
      }));
      addLog('GPS', 'error', 'GPS xatosi: Qurilmada geolokatsiya datchigi topilmadi');
      return;
    }

    setGps((prev) => ({ ...prev, status: 'SEARCHING' }));
    if (watchIdRef.current !== null) navigator.geolocation.clearWatch(watchIdRef.current);

    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        isLocalGpsActiveRef.current = true;
        const speedKmH =
          pos.coords.speed !== null && pos.coords.speed !== undefined ? +(pos.coords.speed * 3.6).toFixed(1) : 0;
        navigationService.pushGps({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracyM: pos.coords.accuracy,
          speedKmh: pos.coords.speed !== null && pos.coords.speed !== undefined ? speedKmH : null,
          courseDeg: pos.coords.heading
        });

        const headingNow = navigationService.getState().heading;
        setGps({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          altitude: pos.coords.altitude !== null ? +pos.coords.altitude.toFixed(1) : 340,
          accuracy: pos.coords.accuracy ? +pos.coords.accuracy.toFixed(1) : 4.0,
          speed: speedKmH,
          heading: Math.round(headingNow),
          timestamp: pos.timestamp,
          isReal: true,
          status: 'ONLINE',
          error: undefined
        });

        const gw = getGatewayBase();
        if (gw) {
          fetch(`${gw}/api/gps`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              gps: {
                lat: pos.coords.latitude,
                lon: pos.coords.longitude,
                speed: speedKmH,
                heading: headingNow,
                accuracy: pos.coords.accuracy ?? 5.0
              }
            })
          }).catch(() => {});
        }
      },
      (err) => {
        let msg = 'GPS ulanishida xatolik';
        if (err.code === 1) msg = 'GPS ruxsati berilmadi';
        else if (err.code === 2) msg = "GPS koordinatalarini aniqlab bo'lmadi";
        else if (err.code === 3) msg = 'GPS vaqti tugadi (Timeout)';

        if (!isLocalGpsActiveRef.current) {
          setGps((prev) => ({ ...prev, status: err.code === 1 ? 'DENIED' : 'UNAVAILABLE', error: msg }));
        }
      },
      { enableHighAccuracy: true, maximumAge: 1500, timeout: 10000 }
    );
  }, [addLog, getGatewayBase]);

  useEffect(() => {
    startRealGPS();
  }, [startRealGPS]);

  // Planshet GPS ni WebSocket orqali serverga uzatish
  useEffect(() => {
    const syncTimer = setInterval(() => {
      if (isLocalGpsActiveRef.current && gps.isReal) {
        const nav = navigationService.getState();
        gatewayWsService.sendWsJson({
          type: 'tablet_telemetry',
          gps: {
            lat: gps.latitude,
            lon: gps.longitude,
            alt: gps.altitude,
            acc: gps.accuracy,
            speed: gps.speed,
            heading: nav.heading ?? gps.heading,
            t: gps.timestamp,
            isReal: true
          }
        });
      }
    }, 500);
    return () => clearInterval(syncTimer);
  }, [gps]);

  // WebSocket orqali serverdan remote status & GPS qabul qilish
  useEffect(() => {
    gatewayWsService.setOnRemoteTelemetry((data: any) => {
      if (!data) return;
      if (data.remote && typeof data.remote === 'object') {
        setRemote(data.remote as RemoteStatus);
      }
      if (!isLocalGpsActiveRef.current && data.gps && typeof data.gps.lat === 'number' && typeof data.gps.lon === 'number') {
        const g = data.gps;
        navigationService.pushRemote({
          lat: g.lat,
          lon: g.lon,
          heading: g.heading || 0,
          speed: (g.speed || 0) / 3.6,
          hsrc: 'course',
          psrc: 'gps',
          acc: g.acc || 4.0,
          gpsAgeS: 0
        });
        setGps({
          latitude: g.lat,
          longitude: g.lon,
          altitude: g.alt ?? 340,
          accuracy: g.acc ?? 4.0,
          speed: g.speed ?? 0,
          heading: Math.round(g.heading ?? 0),
          timestamp: g.t || Date.now(),
          isReal: true,
          status: 'ONLINE',
          error: undefined
        });
      }
    });
    return () => gatewayWsService.setOnRemoteTelemetry(null);
  }, []);

  // Operator vs Robot GPS manbai
  useEffect(() => {
    let unsubFleet: (() => void) | null = null;
    let lastTelT = 0;
    const stopLocal = () => {
      if (watchIdRef.current !== null) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
    const apply = (role: string) => {
      unsubFleet?.();
      unsubFleet = null;
      if (role === 'robot' || isLocalGpsActiveRef.current) {
        navigationService.setRemoteMode(false);
        startRealGPS();
        return;
      }
      navigationService.setRemoteMode(true);
      lastTelT = 0;
      setGps((prev) => ({ ...prev, isReal: false, status: 'SEARCHING', error: 'Robot planshetining GPS i kutilmoqda...' }));
      unsubFleet = fleetWatcher.subscribe((f) => {
        const id = watchedRobotId();
        const robot = f.robots.find((r) => r.id === id);
        const tel = robot?.tel;
        const n = tel?.nav;
        if (!tel || !n || tel.t === lastTelT) return;
        lastTelT = tel.t;
        navigationService.pushRemote(n);
        setGps({
          latitude: n.lat,
          longitude: n.lon,
          altitude: null,
          accuracy: n.acc,
          speed: +(n.speed * 3.6).toFixed(1),
          heading: Math.round(n.heading),
          timestamp: tel.t,
          isReal: true,
          status: robot?.online ? 'ONLINE' : 'UNAVAILABLE',
          error: robot?.online ? undefined : `${id} oflayn: oxirgi ma'lum joylashuv`
        });
      });
    };
    let role = camLinkSettings.get().role;
    apply(role);
    const unsubRole = camLinkSettings.subscribe((s) => {
      if (s.role !== role) {
        role = s.role;
        apply(role);
      }
    });
    return () => {
      unsubRole();
      unsubFleet?.();
      stopLocal();
    };
  }, [startRealGPS]);

  const toggleMute = () => {
    const next = !isMuted;
    setIsMuted(next);
    tacticalAudio.setMuted(next);
  };

  setStrobeFromRobotRef.current = (on: boolean) => {
    if (on === strobeRef.current || Date.now() - strobeCmdAtRef.current < 3000) return;
    strobeRef.current = on;
    setStrobeActive(on);
  };

  setSirenFromRobotRef.current = (siren: boolean, tone?: string | null) => {
    if (Date.now() - sirenCmdAtRef.current < 3000) return;
    const tVal = typeof tone === 'string' ? tone.toUpperCase() : '';
    const nextTone = siren && ['A', 'B', 'C', 'D'].includes(tVal) ? (tVal as SirenTone) : siren ? 'A' : null;
    if (nextTone !== sirenToneRef.current) {
      sirenToneRef.current = nextTone;
      setSirenToneState(nextTone);
      setSirenActive(!!nextTone);
    }
  };

  const toggleStrobe = () => {
    const next = !strobeRef.current;
    strobeRef.current = next;
    strobeCmdAtRef.current = Date.now();
    setStrobeActive(next);
    tacticalAudio.playClick();
    sendRawToESP32(next ? 'STROBE_ON' : 'STROBE_OFF');
    gatewayWsService.sendWsJson({ type: 'strobe', state: next });
    const gw = getGatewayBase();
    if (gw) fetch(`${gw}/strobe?state=${next ? '1' : '0'}`, { method: 'POST' }).catch(() => {});
    addLog('SYSTEM', next ? 'warn' : 'info', `Migalka (stroboskop): ${next ? 'YOQILDI' : "O'CHIRILDI"}`);
  };

  const applySiren = useCallback(
    (next: SirenTone | null, by?: string) => {
      sirenToneRef.current = next;
      setSirenToneState(next);
      setSirenActive(!!next);
      const who = by ? ` (${by})` : '';
      if (next) {
        tacticalAudio.startSiren(next);
        addLog('SYSTEM', 'warn', `Politsiya sirenasi FAOL: ${next} — ${SIREN_TONE_NAMES[next]}${who}`);
      } else {
        tacticalAudio.stopSiren();
        addLog('SYSTEM', 'info', `Politsiya sirenasi o'chirildi${who}`);
      }
    },
    [addLog]
  );

  const setSirenTone = useCallback(
    (tone: SirenTone | null) => {
      const next = tone && tone !== sirenToneRef.current ? tone : null;
      sirenToneRef.current = next;
      setSirenToneState(next);
      setSirenActive(!!next);
      sirenCmdAtRef.current = Date.now();

      // 1. To'g'ridan-to'g'ri Pi 5 / VPS hub ga (planshet jarvis.nspi.uz da turganda ham 24/7 ishlaydi)
      const wsSent = gatewayWsService.sendWsJson({ type: 'siren', state: !!next, tone: next });
      const gw = getGatewayBase();
      if (!wsSent && gw) {
        fetch(`${gw}/siren`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: !!next, tone: next })
        }).catch(() => {});
      }

      // 2. Zaxira: MQTT orqali ham yuborish (github.io / broker.hivemq.com -> Pi 5)
      let mqttSent = false;
      if (!wsSent && !gw && mqttClientRef.current && mqttClientRef.current.connected) {
        try {
          const topic = localStorage.getItem('qalqon_mqtt_topic') || 'qalqon/robot/cmd';
          mqttClientRef.current.publish(topic, next ? `SIREN_${next}` : 'SIREN_OFF');
          mqttSent = true;
        } catch {
          /* ignore */
        }
      }

      const robotId = watchedRobotId();
      if (robotId) {
        void operatorCalls.sendCommand(robotId, { type: 'siren', tone: next });
      } else if (!gw && !wsSent && !mqttSent) {
        // Gateway ham, MQTT ham, fleet ham bo'lmasa lokal brauzerda chalish
        applySiren(next);
        return;
      }

      addLog(
        'SYSTEM',
        next ? 'warn' : 'info',
        next ? `Sirena (Pi 5): ${next} — ${SIREN_TONE_NAMES[next]}` : "Sirena (Pi 5): o'chirildi"
      );
    },
    [addLog, applySiren, getGatewayBase]
  );
  const toggleSiren = () => setSirenTone(sirenToneRef.current ? null : 'A');

  const sendRadioAudio = useCallback(
    async (audio: string, mime: string, ms: number): Promise<boolean> => {
      let delivered = false;
      const gw = getGatewayBase();
      if (gw) {
        try {
          const resp = await fetch(`${gw}/api/radio`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audio, mime, ms })
          });
          if (resp.ok) {
            const j = (await resp.json().catch(() => null)) as { ok?: boolean } | null;
            if (!j || j.ok !== false) delivered = true;
          }
        } catch {
          /* ignore */
        }
      }
      if (!delivered) {
        delivered = gatewayWsService.sendWsJson({ type: 'radio', audio, mime, ms });
      }
      if (!delivered && mqttClientRef.current && mqttClientRef.current.connected) {
        try {
          mqttClientRef.current.publish('qalqon/robot/radio', JSON.stringify({ audio, mime, ms, t: Date.now() }), { qos: 1 });
          delivered = true;
        } catch {
          /* ignore */
        }
      }
      const robotId = watchedRobotId();
      if (robotId) {
        const mqttOk = await operatorCalls.sendCommand(robotId, { type: 'radio', audio, mime, ms });
        if (mqttOk) delivered = true;
      }
      return delivered;
    },
    [getGatewayBase]
  );

  useEffect(() => {
    robotCall.setCommandHandler((c) => {
      if (c.type === 'siren') applySiren(c.tone, c.by);
      else if (c.type === 'ptz') {
        if (c.op === 'move') ptzCameraService.moveLocal(c.pan, c.tilt);
        else ptzCameraService.stopLocal();
      } else if (c.type === 'radio') {
        addLog('SYSTEM', 'warn', `Ratsiya: ${c.by || 'operator'} (${(c.ms / 1000).toFixed(1)} s)`);
        void playRadio(c.audio).catch((e) =>
          addLog('SYSTEM', 'error', `Ratsiya ovozi ijro etilmadi: ${e instanceof Error ? e.message : e}`)
        );
      }
    });
    return () => robotCall.setCommandHandler(null);
  }, [applySiren, addLog]);

  useEffect(() => {
    const apply = (role: string) =>
      ptzCameraService.setRemote(
        role === 'operator'
          ? (cmd) => {
              const id = watchedRobotId();
              if (id) void operatorCalls.sendCommand(id, { type: 'ptz', ...cmd } as RobotCommand);
            }
          : null
      );
    apply(camLinkSettings.get().role);
    const unsub = camLinkSettings.subscribe((s) => apply(s.role));
    return () => {
      unsub();
      ptzCameraService.setRemote(null);
    };
  }, []);

  useEffect(
    () =>
      fleetWatcher.subscribe((f) => {
        if (camLinkSettings.get().role !== 'operator') return;
        const id = watchedRobotId();
        const tel = f.robots.find((r) => r.id === id)?.tel;
        if (!tel || tel.siren === undefined || Date.now() - tel.t > 5000 || Date.now() - sirenCmdAtRef.current < 3000) return;
        if (tel.siren !== sirenToneRef.current) {
          sirenToneRef.current = tel.siren;
          setSirenToneState(tel.siren);
          setSirenActive(!!tel.siren);
        }
      }),
    []
  );

  const setSpeedLevel = useCallback(
    (lvl: SpeedLevel) => {
      setSpeedLevelState(lvl);
      tacticalAudio.playClick();
      const pwmMap: Record<SpeedLevel, number> = { 1: 130, 2: 190, 3: 250 };
      const pwm = pwmMap[lvl];
      addLog('SERIAL', 'info', `Tezlik rejimiga o'tildi: ${lvl} (${pwm} PWM)`);
      gatewayWsService.sendWsJson({ type: 'speed', speed: lvl });
      sendRawToESP32(`V:${pwm}`);
      if (esp32Service.getEnabled()) {
        const base = esp32Service.getIp();
        if (base && /^https?:\/\//i.test(base)) {
          fetch(`${base}/speed?val=${pwm}`, { mode: 'no-cors' }).catch(() => {});
        }
      }
    },
    [sendRawToESP32, addLog]
  );

  const sendMecanumCommand = useCallback(
    (cmd: MecanumCommand) => {
      if (cmd !== 'S' && patrolModeRef.current !== 'MANUAL') {
        setPatrolMode('MANUAL');
      }

      setLastCommand(cmd);
      setIsMoving(cmd !== 'S');
      if (cmd === 'S') {
        tacticalAudio.playClick();
      } else {
        tacticalAudio.playCommandBeep();
      }

      if (heartbeatRef.current) {
        clearInterval(heartbeatRef.current);
        heartbeatRef.current = null;
      }

      currentCmdRef.current = cmd;
      let espCmd: string = cmd;
      if (cmd === 'Q') espCmd = 'G';
      if (cmd === 'E') espCmd = 'I';

      esp32Service.sendCommand(cmd, true);
      sendRawToESP32(espCmd);

      if (cmd !== 'S') {
        heartbeatRef.current = window.setInterval(() => {
          sendRawToESP32(espCmd);
        }, 250);
      }
    },
    [sendRawToESP32, setPatrolMode]
  );

  // Keyboard navigation listener (WASDQE / Arrows / Space / 1-2-3)
  useEffect(() => {
    const evaluateKeys = (): MecanumCommand => {
      const p = pressedKeysRef.current;
      const fwd = !!(p['W'] || p['ARROWUP']);
      const back = !!(p['S'] || p['ARROWDOWN']);
      const left = !!(p['A'] || p['ARROWLEFT']);
      const right = !!(p['D'] || p['ARROWRIGHT']);
      const q = !!p['Q'];
      const e = !!p['E'];

      if (fwd && !back) {
        if (left && !right) return 'G';
        if (right && !left) return 'I';
        return 'F';
      }
      if (back && !fwd) {
        if (left && !right) return 'H';
        if (right && !left) return 'J';
        return 'B';
      }
      if (left && !right) return 'L';
      if (right && !left) return 'R';
      if (q) return 'G';
      if (e) return 'I';
      return 'S';
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement).tagName)) return;
      const key = e.key.toUpperCase();
      if (['W', 'A', 'S', 'D', 'Q', 'E', 'ARROWUP', 'ARROWDOWN', 'ARROWLEFT', 'ARROWRIGHT'].includes(key)) {
        if (pressedKeysRef.current[key]) return;
        pressedKeysRef.current[key] = true;
        const nextCmd = evaluateKeys();
        if (nextCmd !== currentCmdRef.current) sendMecanumCommand(nextCmd);
      } else if (key === ' ' || key === 'ESCAPE') {
        e.preventDefault();
        pressedKeysRef.current = {};
        sendMecanumCommand('S');
      } else if (key === '1') setSpeedLevel(1);
      else if (key === '2') setSpeedLevel(2);
      else if (key === '3') setSpeedLevel(3);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement).tagName)) return;
      const key = e.key.toUpperCase();
      if (['W', 'A', 'S', 'D', 'Q', 'E', 'ARROWUP', 'ARROWDOWN', 'ARROWLEFT', 'ARROWRIGHT'].includes(key)) {
        pressedKeysRef.current[key] = false;
        const nextCmd = evaluateKeys();
        if (nextCmd !== currentCmdRef.current) sendMecanumCommand(nextCmd);
      }
    };

    const handleBlur = () => {
      pressedKeysRef.current = {};
      if (currentCmdRef.current !== 'S') sendMecanumCommand('S');
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [sendMecanumCommand, setSpeedLevel]);

  const setRemoteAllowed = useCallback(
    (allowed: boolean) => {
      const gw = getGatewayBase();
      if (!gw) {
        addLog('SYSTEM', 'warn', 'Pi Gateway topilmadi');
        return;
      }
      fetch(`${gw}/api/remote/allow?on=${allowed ? 1 : 0}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((st) => {
          if (st) setRemote(st as RemoteStatus);
          addLog('SYSTEM', 'info', `Masofaviy admin ruxsati: ${allowed ? 'YOQILDI' : "O'CHIRILDI"}`);
        })
        .catch(() => addLog('SYSTEM', 'error', "Pi ga masofaviy ruxsat buyrug'i bormadi"));
    },
    [addLog, getGatewayBase]
  );

  return (
    <RobotContext.Provider
      value={{
        activeTab,
        setActiveTab,
        lastCommand,
        speedLevel,
        setSpeedLevel,
        sendMecanumCommand,
        sendJoystickCoordinates,
        esp32Ip,
        setEsp32Ip,
        esp32Enabled,
        setEsp32Enabled,
        remote,
        setRemoteAllowed,
        getGatewayBase,
        isMoving,
        battery,
        ptz,
        setPTZ,
        strobeActive,
        sirenActive,
        sirenTone,
        setSirenTone,
        toggleStrobe,
        toggleSiren,
        sendRadioAudio,
        patrolMode,
        setPatrolMode,
        system,
        logs,
        addLog,
        isMuted,
        toggleMute,
        gps,
        startRealGPS,
        esp32Status,
        esp32Connected,
        hornActive,
        lightActive,
        toggleHorn,
        toggleLight
      }}
    >
      {children}
    </RobotContext.Provider>
  );
};

export const useRobot = () => {
  const ctx = useContext(RobotContext);
  if (!ctx) throw new Error('useRobot must be used within RobotProvider');
  return ctx;
};
