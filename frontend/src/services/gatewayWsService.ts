/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Past kechikishli WebSocket (/ws) shlyuzi:
 * Raspberry Pi 5 yoki VPS Cloud Hub bilan real-time JSON buyruqlar
 * (joystik, motor, tezlik, migalka, sirena, PTZ, planshet GPS telemetriyasi) almashish.
 */
class GatewayWsService {
  private ws: WebSocket | null = null;
  private wsUrl = '';
  private closed = true;
  private reconnectTimer: number | null = null;
  private onTelemetryCb: ((data: any) => void) | null = null;

  public resolveWsUrl(customBase?: string): string {
    if (customBase && (customBase.startsWith('ws://') || customBase.startsWith('wss://'))) {
      return customBase;
    }
    if (customBase && (customBase.startsWith('http://') || customBase.startsWith('https://'))) {
      return customBase.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/ws';
    }
    if (typeof window === 'undefined') return '';
    try {
      const savedGw =
        localStorage.getItem('qalqon_gateway_url') ||
        localStorage.getItem('qalqon_esp32_gateway') ||
        '';
      if (savedGw && /^https?:\/\//i.test(savedGw)) {
        const cleanSaved = savedGw.trim().replace(/\/+$/, '');
        if (!(window.location.protocol === 'https:' && cleanSaved.startsWith('http://'))) {
          return cleanSaved.replace(/^http/i, 'ws') + '/ws';
        }
      }
    } catch {
      /* ignore storage errors */
    }
    const { protocol, hostname, port, origin } = window.location;
    if (hostname.endsWith('.github.io')) return '';
    if (port === '5173' || port === '4173') return `ws://${hostname}:8000/ws`;
    if (protocol === 'http:' || protocol === 'https:') {
      return origin.replace(/^http/i, 'ws') + '/ws';
    }
    return '';
  }

  public async connectWebSocket(customBase?: string): Promise<void> {
    const target = this.resolveWsUrl(customBase);
    if (!target) return;
    if (this.ws && this.wsUrl === target && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.disconnect();
    this.closed = false;
    this.wsUrl = target;

    return new Promise((resolve) => {
      try {
        const socket = new WebSocket(target);
        this.ws = socket;

        socket.onopen = () => {
          resolve();
        };

        socket.onmessage = (ev) => {
          if (!this.onTelemetryCb || typeof ev.data !== 'string') return;
          try {
            const parsed = JSON.parse(ev.data);
            this.onTelemetryCb(parsed);
          } catch {
            /* ignore malformed JSON frame */
          }
        };

        socket.onclose = () => {
          if (this.ws === socket) this.ws = null;
          if (!this.closed && !this.reconnectTimer) {
            this.reconnectTimer = window.setTimeout(() => {
              this.reconnectTimer = null;
              if (!this.closed) void this.connectWebSocket(this.wsUrl);
            }, 2500);
          }
          resolve();
        };

        socket.onerror = () => {
          try {
            socket.close();
          } catch {
            /* ignore */
          }
          resolve();
        };
      } catch {
        resolve();
      }
    });
  }

  public disconnect() {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }

  public hasDirectLink(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public sendWsJson(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  public setOnRemoteTelemetry(cb: ((data: any) => void) | null) {
    this.onTelemetryCb = cb;
  }
}

export const gatewayWsService = new GatewayWsService();
