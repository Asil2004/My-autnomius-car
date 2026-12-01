/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Shifrlangan MQTT buyruq kanali (T/cmd mavzusi):
 *   siren: robotda sirena ovozi (A/B/C/D yoki null = o'chirish)
 *   radio: operator ovozi yozuvi (ratsiya), robot dinamigida ijro etiladi
 *   ptz:   PTZ kamerani burish / to'xtatish
 */
import { camChannel, camLinkSettings, type CamChannel } from './camLinkSettings';
import { loadMqtt, MQTT_BROKER_URL } from './mqttLoader';

export type RobotCommand =
  | { type: 'siren'; tone: 'A' | 'B' | 'C' | 'D' | null }
  | { type: 'radio'; audio: string; mime: string; ms: number }
  | { type: 'ptz'; op: 'move'; pan: number; tilt: number }
  | { type: 'ptz'; op: 'stop' };

const rid = () => Math.random().toString(36).slice(2, 10);
const ID_RE = /^[A-Z0-9-]{1,24}$/;

async function connect(): Promise<any> {
  const mqtt = await loadMqtt();
  return mqtt.connect(MQTT_BROKER_URL, {
    clientId: `qalqon_cmd_${rid()}`,
    clean: true,
    reconnectPeriod: 3000,
    connectTimeout: 20000,
    keepalive: 30
  });
}

class RobotCommandReceiver {
  private client: any = null;
  private ch: CamChannel | null = null;
  private T = '';
  private gen = 0;
  private commandHandler: ((c: RobotCommand & { by?: string }) => void) | null = null;

  setCommandHandler(h: ((c: RobotCommand & { by?: string }) => void) | null) {
    this.commandHandler = h;
  }

  async start() {
    if (this.client) return;
    const g = ++this.gen;
    const s = camLinkSettings.get();
    const ch = await camChannel(s.key);
    if (g !== this.gen) return;
    const client = await connect();
    if (g !== this.gen) {
      client.end(true);
      return;
    }
    this.ch = ch;
    this.client = client;
    this.T = `${ch.topic}/r/${s.robotId}`;
    const cmdTopic = `${this.T}/cmd`;
    client.on('connect', () => {
      client.subscribe([cmdTopic], { qos: 1 });
    });
    client.on('message', (topic: string, payload: Uint8Array) => {
      if (topic === cmdTopic) void this.onCmd(new TextDecoder().decode(payload));
    });
  }

  stop() {
    this.gen++;
    this.client?.end(true);
    this.client = null;
    this.ch = null;
    this.T = '';
  }

  private async onCmd(text: string) {
    const ch = this.ch;
    if (!ch) return;
    const c = await ch.open<RobotCommand & { t: number; by?: string }>(text);
    if (!c || Math.abs(Date.now() - c.t) > 60_000) return;
    if (c.type === 'siren' && (c.tone === null || ['A', 'B', 'C', 'D'].includes(c.tone))) {
      this.commandHandler?.(c);
    } else if (c.type === 'radio' && typeof c.audio === 'string' && c.audio.length < 400_000) {
      this.commandHandler?.(c);
    } else if (c.type === 'ptz' && Math.abs(Date.now() - c.t) < 3000) {
      if (c.op === 'stop') this.commandHandler?.(c);
      else if (c.op === 'move' && isFinite(c.pan) && isFinite(c.tilt)) this.commandHandler?.(c);
    }
  }
}

export const robotCall = new RobotCommandReceiver();

class OperatorCommandSender {
  private client: any = null;
  private ch: CamChannel | null = null;
  private F = '';
  private gen = 0;

  async start() {
    if (this.client) return;
    const g = ++this.gen;
    const ch = await camChannel(camLinkSettings.get().key);
    if (g !== this.gen) return;
    const client = await connect();
    if (g !== this.gen) {
      client.end(true);
      return;
    }
    this.ch = ch;
    this.client = client;
    this.F = ch.topic;
  }

  stop() {
    this.gen++;
    this.client?.end(true);
    this.client = null;
    this.ch = null;
    this.F = '';
  }

  async sendCommand(robotId: string, cmd: RobotCommand): Promise<boolean> {
    if (!this.client?.connected || !this.ch || !ID_RE.test(robotId)) return false;
    const by = camLinkSettings.get().operatorName || 'Operator';
    const text = await this.ch.seal({ ...cmd, by, t: Date.now() });
    this.client.publish(`${this.F}/r/${robotId}/cmd`, text, { qos: 1 });
    return true;
  }
}

export const operatorCalls = new OperatorCommandSender();
