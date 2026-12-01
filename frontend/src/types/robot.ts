export type MecanumCommand = 'F' | 'B' | 'L' | 'R' | 'Q' | 'E' | 'G' | 'I' | 'H' | 'J' | 'S' | 'U' | 'D';
export type SpeedLevel = 1 | 2 | 3;

export interface BatteryState {
  voltage: number;   // e.g. 13.2 V
  percentage: number;// 0 - 100%
  temp: number;      // °C
  current: number;   // Amps
  isCharging: boolean;
}

export interface PTZState {
  pan: number;       // -180 to +180
  tilt: number;      // -30 to +60
  zoom: number;      // 1x to 5x
  mode: 'AUTO_CAMERA' | 'MANUAL';
}

export interface GPSState {
  latitude: number;
  longitude: number;
  altitude: number | null;
  accuracy: number | null; // meters
  speed: number | null;    // km/h
  heading: number | null;  // degrees
  timestamp: number;
  isReal: boolean;
  status: 'ONLINE' | 'SEARCHING' | 'DENIED' | 'UNAVAILABLE';
  error?: string;
}

export type PatrolMode = 'AUTONOMOUS' | 'MANUAL' | 'SENTRY_STATIONARY';

export interface SystemStatus {
  serialWarning: string | null;
}

/** Pi telemetriyasidagi masofaviy admin holati (raspberry_pi/remote_control.py) */
export interface RemoteEvent {
  t: number;
  src: 'admin' | 'local' | 'system';
  cmd: string;
  ok: boolean;
  reason?: string;
}

export interface RemoteStatus {
  /** Pi da admin token o'rnatilgan (masofaviy kirish yoqilgan) */
  enabled: boolean;
  /** Monitor kalit (kill-switch): false bo'lsa admin harakat buyruqlari rad etiladi */
  allowed: boolean;
  /** Oxirgi 2 soniyada admin buyrug'i kelgan */
  admin_active: boolean;
  /** Lokal operator yaqinda buyruq bergan: admin harakati vaqtincha to'xtatilgan */
  local_hold: boolean;
  lease_ms: number;
  max_speed: number;
  last: RemoteEvent | null;
  events: RemoteEvent[];
}

export interface PiPersistentConfig {
  robot_id: string;
  vps_url: string;
  vps_token: string;
  admin_token: string;
  default_speed: SpeedLevel;
  remote_allowed: boolean;
  remote_max_speed: SpeedLevel;
  ptz_host?: string;
}
