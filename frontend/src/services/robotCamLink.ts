/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * QALQON PARKI: ko'p robot va ko'p operator GPS / telemetriya aloqasi (MQTT orqali).
 *
 *   Robot planshet / Pi (ID: QALQON-01, ...) ──MQTT (shifrlangan)──▶ Operatorlar (ro'yxat, xarita)
 *   Kamera oqimi esa to'g'ridan-to'g'ri Pi 5 (:8090) -> VPS (/camera/*) orqali keladi (WebRTC old kamera olib tashlandi).
 */
import { camChannel, camLinkSettings, type CamChannel } from './camLinkSettings';
import { loadMqtt, MQTT_BROKER_URL } from './mqttLoader';
import { navigationService, type NavState } from './navigationService';

export interface RobotTelemetry {
  id: string;
  t: number;
  nav?: {
    lat: number;
    lon: number;
    speed: number;
    heading: number;
    hsrc: NavState['headingSource'];
    psrc: NavState['positionSource'];
    acc: number;
    gpsAgeS: number;
    hr?: number;
  };
  battery?: { v?: number; pct?: number };
  cmd?: string;
  viewers?: number;
  siren?: 'A' | 'B' | 'C' | 'D' | null;
  ptz?: boolean;
}

const TEL_MQTT_MS = 1000;
const NAV_MQTT_MS = 250;

const rid = () => Math.random().toString(36).slice(2, 10);
const ID_RE = /^[A-Z0-9-]{1,24}$/;

async function connectMqtt(will?: { topic: string; payload: string }): Promise<any> {
  const mqtt = await loadMqtt();
  return mqtt.connect(MQTT_BROKER_URL, {
    clientId: `qalqon_${rid()}`,
    clean: true,
    reconnectPeriod: 3000,
    connectTimeout: 20000,
    keepalive: 30,
    will: will ? { topic: will.topic, payload: will.payload, qos: 1, retain: true } : undefined
  });
}

const navToWire = (s: NavState): RobotTelemetry['nav'] | undefined =>
  s.initialized
    ? {
        lat: +s.lat.toFixed(7),
        lon: +s.lon.toFixed(7),
        speed: s.speed,
        heading: Math.round(s.heading * 10) / 10,
        hr: 0,
        hsrc: s.headingSource,
        psrc: s.positionSource,
        acc: s.accuracy,
        gpsAgeS: isFinite(s.gpsAgeMs) ? Math.round(s.gpsAgeMs / 100) / 10 : -1
      }
    : undefined;

// =============================================================================
// ROBOT: GPS & telemetriya uzatuvchi (videokamerasiz)
// =============================================================================
export interface BroadcastStatus {
  state: 'off' | 'connecting' | 'online' | 'error';
  robotId: string;
  viewers: number;
  viewerNames: string[];
  duplicate: boolean;
  error?: string;
}

class RobotCamBroadcaster {
  private client: any = null;
  private instanceId = rid();
  private running = false;
  private gen = 0;
  private telTimer: number | null = null;
  private navTimer: number | null = null;
  private navSentAt = 0;
  private unsubNav: (() => void) | null = null;
  private extra: Partial<RobotTelemetry> = {};
  private listeners = new Set<(s: BroadcastStatus) => void>();
  private status: BroadcastStatus = { state: 'off', robotId: '', viewers: 0, viewerNames: [], duplicate: false };

  getStatus() {
    return this.status;
  }

  subscribe(cb: (s: BroadcastStatus) => void) {
    this.listeners.add(cb);
    cb(this.status);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private setStatus(p: Partial<BroadcastStatus>) {
    this.status = { ...this.status, ...p };
    this.listeners.forEach((cb) => cb(this.status));
  }

  setTelemetryExtra(extra: Partial<RobotTelemetry>) {
    this.extra = { ...this.extra, ...extra };
  }

  private collectTelemetry(): RobotTelemetry {
    const nav = navToWire(navigationService.getState());
    return {
      ...this.extra,
      id: camLinkSettings.get().robotId,
      t: Date.now(),
      viewers: 0,
      ...(nav ? { nav } : {})
    };
  }

  private async publishNav(ch: CamChannel, T: string) {
    if (!this.client?.connected) return;
    const nav = navToWire(navigationService.getState());
    if (!nav) return;
    this.navSentAt = Date.now();
    this.client.publish(`${T}/nav`, await ch.seal({ id: camLinkSettings.get().robotId, t: this.navSentAt, nav }), { qos: 0 });
  }

  async start() {
    if (this.running) return;
    this.running = true;
    const g = ++this.gen;
    const s = camLinkSettings.get();
    this.setStatus({ state: 'connecting', robotId: s.robotId, duplicate: false, error: undefined, viewers: 0, viewerNames: [] });

    let ch: CamChannel;
    try {
      ch = await camChannel(s.key);
    } catch (e) {
      if (g === this.gen) {
        this.running = false;
        this.setStatus({ state: 'error', error: e instanceof Error ? e.message : 'Kalit xatosi' });
      }
      return;
    }
    if (g !== this.gen) return;

    const T = `${ch.topic}/r/${s.robotId}`;
    let client: any;
    try {
      client = await connectMqtt({ topic: `${T}/status`, payload: 'offline' });
    } catch (e) {
      if (g === this.gen) {
        this.running = false;
        this.setStatus({ state: 'error', error: e instanceof Error ? e.message : 'Broker ulanmadi' });
      }
      return;
    }
    if (g !== this.gen) {
      client.end(true);
      return;
    }
    this.client = client;

    client.on('connect', async () => {
      if (g !== this.gen) return;
      this.setStatus({ state: 'online', error: undefined });
      client.subscribe([`${T}/status`], { qos: 1 });
      const statusMsg = await ch.seal({ online: true, id: s.robotId, inst: this.instanceId, t: Date.now() });
      client.publish(`${T}/status`, statusMsg, { qos: 1, retain: true });
      const telMsg = await ch.seal(this.collectTelemetry());
      client.publish(`${T}/tel`, telMsg, { qos: 0, retain: true });
    });

    client.on('message', async (topic: string, payload: Uint8Array) => {
      if (g !== this.gen) return;
      const text = new TextDecoder().decode(payload);
      if (topic === `${T}/status` && text !== 'offline') {
        const m = await ch.open<{ online: boolean; inst: string }>(text);
        if (m?.online && m.inst && m.inst !== this.instanceId) {
          this.setStatus({
            duplicate: true,
            error: `Diqqat: ${s.robotId} nomli boshqa robot hozir tarmoqda. Sozlamalarda Robot ID ni o'zgartiring.`
          });
        }
      }
    });

    client.on('error', (err: Error) => {
      if (g === this.gen) this.setStatus({ state: 'error', error: err.message });
    });

    this.telTimer = window.setInterval(async () => {
      if (!this.client?.connected) return;
      this.client.publish(`${T}/tel`, await ch.seal(this.collectTelemetry()), { qos: 0, retain: true });
    }, TEL_MQTT_MS);

    this.unsubNav = navigationService.subscribe(() => {
      if (Date.now() - this.navSentAt < NAV_MQTT_MS || this.navTimer) return;
      this.navTimer = window.setTimeout(() => {
        this.navTimer = null;
        void this.publishNav(ch, T);
      }, NAV_MQTT_MS);
    });
  }

  stop() {
    this.gen++;
    this.running = false;
    if (this.telTimer) clearInterval(this.telTimer);
    if (this.navTimer) clearTimeout(this.navTimer);
    this.telTimer = this.navTimer = null;
    this.unsubNav?.();
    this.unsubNav = null;
    try {
      this.client?.end(true);
    } catch {
      /* ignore */
    }
    this.client = null;
    this.setStatus({ state: 'off', viewers: 0, viewerNames: [], duplicate: false });
  }
}

export const robotCamBroadcaster = new RobotCamBroadcaster();

// =============================================================================
// PARK KUZATUVCHISI (operator): barcha robotlar ro'yxati va GPS telemetriyasi
// =============================================================================
export interface FleetRobot {
  id: string;
  online: boolean;
  lastSeen: number;
  tel: RobotTelemetry | null;
}

export interface FleetState {
  connected: boolean;
  robots: FleetRobot[];
  error?: string;
}

const OFFLINE_AFTER_MS = 15_000;

class FleetWatcher {
  private client: any = null;
  private robots = new Map<string, FleetRobot>();
  private listeners = new Set<(s: FleetState) => void>();
  private state: FleetState = { connected: false, robots: [] };
  private sweep: number | null = null;
  private generation = 0;

  getState() {
    return this.state;
  }

  subscribe(cb: (s: FleetState) => void) {
    this.listeners.add(cb);
    cb(this.state);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emit(p?: Partial<FleetState>) {
    const robots = [...this.robots.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
    this.state = { ...this.state, ...p, robots };
    this.listeners.forEach((cb) => cb(this.state));
  }

  async start() {
    if (this.client) return;
    const g = ++this.generation;
    this.robots.clear();
    this.emit({ connected: false, error: undefined });

    let ch: CamChannel;
    try {
      ch = await camChannel(camLinkSettings.get().key);
    } catch (e) {
      if (g === this.generation) this.emit({ error: e instanceof Error ? e.message : 'Kalit xatosi' });
      return;
    }
    if (g !== this.generation) return;

    let client: any;
    try {
      client = await connectMqtt();
    } catch (e) {
      if (g === this.generation) this.emit({ error: e instanceof Error ? e.message : 'Broker ulanmadi' });
      return;
    }
    if (g !== this.generation) {
      client.end(true);
      return;
    }
    this.client = client;

    client.on('connect', () => {
      if (g !== this.generation) return;
      this.emit({ connected: true, error: undefined });
      client.subscribe([`${ch.topic}/r/+/status`, `${ch.topic}/r/+/tel`, `${ch.topic}/r/+/nav`], { qos: 0 });
    });

    client.on('message', async (topic: string, payload: Uint8Array) => {
      if (g !== this.generation) return;
      const prefix = `${ch.topic}/r/`;
      if (!topic.startsWith(prefix)) return;
      const rest = topic.slice(prefix.length).split('/');
      if (rest.length !== 2) return;
      const [id, kind] = rest;
      if (!ID_RE.test(id)) return;
      const text = new TextDecoder().decode(payload);
      const cur = this.robots.get(id) ?? { id, online: false, lastSeen: 0, tel: null };

      if (kind === 'status') {
        if (text === 'offline') {
          cur.online = false;
        } else {
          const m = await ch.open<{ online: boolean; t: number }>(text);
          if (!m) return;
          cur.online = !!m.online;
          cur.lastSeen = Date.now();
        }
        this.robots.set(id, cur);
        this.emit();
      } else if (kind === 'tel') {
        const tel = await ch.open<RobotTelemetry>(text);
        if (!tel) return;
        cur.tel = tel;
        if (Date.now() - tel.t < OFFLINE_AFTER_MS) {
          cur.online = true;
          cur.lastSeen = Date.now();
        }
        this.robots.set(id, cur);
        this.emit();
      } else if (kind === 'nav') {
        const msg = await ch.open<{ id: string; t: number; nav: RobotTelemetry['nav'] }>(text);
        if (!msg?.nav) return;
        cur.tel = { ...(cur.tel ?? { id, t: msg.t }), id, t: msg.t, nav: msg.nav };
        if (Date.now() - msg.t < OFFLINE_AFTER_MS) {
          cur.online = true;
          cur.lastSeen = Date.now();
        }
        this.robots.set(id, cur);
        this.emit();
      }
    });

    client.on('error', (err: Error) => {
      if (g === this.generation) this.emit({ error: err.message });
    });

    this.sweep = window.setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const r of this.robots.values()) {
        if (r.online && r.lastSeen && now - r.lastSeen > OFFLINE_AFTER_MS) {
          r.online = false;
          changed = true;
        }
      }
      if (changed) this.emit();
    }, 5000);
  }

  stop() {
    this.generation++;
    if (this.sweep) clearInterval(this.sweep);
    this.sweep = null;
    try {
      this.client?.end(true);
    } catch {
      /* ignore */
    }
    this.client = null;
    this.robots.clear();
    this.emit({ connected: false });
  }
}

export const fleetWatcher = new FleetWatcher();

const SELECTED_KEY = 'qalqon.selectedRobot.v1';
export const selectedRobotStore = {
  get(): string {
    try {
      return localStorage.getItem(SELECTED_KEY) || '';
    } catch {
      return '';
    }
  },
  set(id: string) {
    try {
      localStorage.setItem(SELECTED_KEY, id);
    } catch {
      /* saqlanmasa ham ishlaydi */
    }
    window.dispatchEvent(new CustomEvent('qalqon-selected-robot', { detail: id }));
  },
  subscribe(cb: (id: string) => void) {
    const h = (e: Event) => cb((e as CustomEvent<string>).detail);
    window.addEventListener('qalqon-selected-robot', h);
    return () => window.removeEventListener('qalqon-selected-robot', h);
  }
};
