/**
 * ROBOT YO'NALISHI (giroskop / IMU / kompas): xaritadagi robot markeri uchun yagona heading manbai.
 *
 * Manbalar (ustuvorlik tartibida, "avto" rejimda):
 *   1. 'imu'    : robotdan kelgan IMU/giroskop (Pi yoki ESP32 telemetriyasi: imu.yaw / yaw / heading / compass)
 *   2. 'device' : robot yuzidagi planshetning giroskop+kompasi (deviceorientationabsolute, sensor fusion)
 *   3. 'gps'    : GPS harakat yo'nalishi (faqat robot yurayotganda ishonchli)
 *
 * Kiruvchi qiymat shovqinli va 0/360 chegarasida sakraydi, shuning uchun:
 *   - aylanma o'rtacha (sin/cos EMA) bilan past chastotali filtr;
 *   - ekranda chizish uchun "o'ralmagan" (unwrapped) burchak: 359° -> 1° o'tish +2° bo'ladi, -358° emas.
 */

export type HeadingSource = 'imu' | 'device' | 'gps' | 'none';
export type HeadingMode = 'auto' | 'imu' | 'device' | 'gps' | 'off';

export interface HeadingState {
  /** 0..360, shimoldan soat yo'nalishida (kalibrlangan va filtrlangan) */
  heading: number;
  /** Datchikdan olingan xom (offsetsiz) burchak */
  rawHeading?: number;
  source: HeadingSource;
  /** Burilish tezligi, °/s (musbat = o'ngga) */
  rate: number;
  /** Oxirgi o'lchov vaqti (ms) */
  t: number;
  /** Kalibrlash ofseti (gradus) */
  offset?: number;
  /** Vertikal egilish (Pitch, beta) */
  pitch?: number;
  /** Gorizontal egilish (Roll, gamma) */
  roll?: number;
  /** Yo'nalish teskarisiga o'girilganmi (Invert / Qarama-qarshi) */
  inverted?: boolean;
  /** Datchik montaj burchagi (0, 90, 180, 270) */
  mountingAngle?: number;
  pitchOffset?: number;
  rollOffset?: number;
  invertPitch?: boolean;
  invertRoll?: boolean;
}

const MODE_KEY = 'qalqon.headingMode.v1';
const OFFSET_KEY = 'qalqon.gyroOffset.v1';
const INVERT_KEY = 'qalqon.gyroInverted.v1';
const MOUNT_KEY = 'qalqon.gyroMountAngle.v1';
const PITCH_INV_KEY = 'qalqon.gyroPitchInv.v1';
const ROLL_INV_KEY = 'qalqon.gyroRollInv.v1';
const PITCH_OFF_KEY = 'qalqon.gyroPitchOff.v1';
const ROLL_OFF_KEY = 'qalqon.gyroRollOff.v1';
// Planshet kompasi (Chrome) hodisani FAQAT qiymat o'zgarganda yuboradi: robot turganda 20 s da bitta hodisa bo'lishi mumkin.
// Avval 1.5 s dan keyin kompas "eskirgan" deb, yo'nalish boshqa manbaga (aks-sado / GPS) sakrab ketardi
const FRESH_MS: Record<Exclude<HeadingSource, 'none'>, number> = { imu: 2000, device: 60_000, gps: 5000 };
// Filtr vaqt doimiysi: kichik = tezroq javob, katta = silliqroq. Planshet kompasi ±2-3° titraydi: 350 ms silliqlaydi
const TAU_MS: Record<Exclude<HeadingSource, 'none'>, number> = { imu: 80, device: 350, gps: 600 };
/** Bir martalik o'tish: eski (MPU-6050 va xato formula uchun saqlangan) invert/montaj/ofset sozlamalari tozalanadi */
const MIGRATION_KEY = 'qalqon.headingFix.v2';

/**
 * Planshet yo'nalishi (shimoldan soat yo'nalishida) aylanish matritsasidan (W3C: alpha Z, beta X', gamma Y'').
 * Planshet robot "yuzida" TIK turadi: ekran normali (ekrandan tashqariga) = robotning oldi. Tik qurilmada alpha
 * burchagining o'zi beqaror (gimbal lock, 180° gacha sakraydi) va ekran burilsa 90° ga siljiydi; ekran normali esa
 * barqaror va ekran yo'nalishiga (portret/landshaft) bog'liq emas. Qurilma yotiq bo'lsa yuqori qirra ishlatiladi.
 */
function deviceHeading(alpha: number, beta: number, gamma: number, upright: boolean): { heading: number; horiz: number } {
  const r = Math.PI / 180;
  const cA = Math.cos(alpha * r), sA = Math.sin(alpha * r);
  const cB = Math.cos(beta * r), sB = Math.sin(beta * r);
  const cG = Math.cos(gamma * r), sG = Math.sin(gamma * r);
  // Ekran normali (qurilma Z o'qi) Yer koordinatalarida: x = sharq, y = shimol
  const zx = cG * sA * sB + cA * sG;
  const zy = sA * sG - cA * cG * sB;
  const horiz = Math.hypot(zx, zy);
  if (upright) return { heading: norm((Math.atan2(zx, zy) * 180) / Math.PI), horiz };
  // Yuqori qirra (qurilma Y o'qi)
  const yx = -cB * sA;
  const yy = cA * cB;
  return { heading: norm((Math.atan2(yx, yy) * 180) / Math.PI), horiz };
}

const norm = (d: number) => ((d % 360) + 360) % 360;
/** a dan b ga eng qisqa yo'l (-180..180) */
export const angleDelta = (a: number, b: number) => ((b - a + 540) % 360) - 180;

interface Channel {
  sin: number;
  cos: number;
  t: number;
  init: boolean;
  last: number;
  rate: number;
  /** Oxirgi xom o'lchov (filtr shunga qarab yaqinlashadi) */
  raw: number;
}

const newChannel = (): Channel => ({ sin: 0, cos: 1, t: 0, init: false, last: 0, rate: 0, raw: 0 });

class HeadingService {
  private ch: Record<Exclude<HeadingSource, 'none'>, Channel> = { imu: newChannel(), device: newChannel(), gps: newChannel() };
  private listeners = new Set<(s: HeadingState) => void>();
  private mode: HeadingMode = 'auto';
  private calibrationOffset = 0;
  private inverted = false;
  private mountingAngle = 0; // 0, 90, 180, 270
  private invertPitch = false;
  private invertRoll = false;
  private pitchOffset = 0;
  private rollOffset = 0;
  private lastPitch = 0;
  private lastRoll = 0;
  private gyroAlphaRate = 0;
  private deviceListening = false;
  private deviceHandler: ((e: DeviceOrientationEvent) => void) | null = null;
  private motionHandler: ((e: DeviceMotionEvent) => void) | null = null;

  constructor() {
    try {
      const m = localStorage.getItem(MODE_KEY) as HeadingMode | null;
      if (m && ['auto', 'imu', 'device', 'gps', 'off'].includes(m)) this.mode = m;
    } catch {
      /* standart: auto */
    }

    try {
      const savedOffset = localStorage.getItem(OFFSET_KEY);
      if (savedOffset !== null) {
        const parsed = parseFloat(savedOffset);
        if (isFinite(parsed)) this.calibrationOffset = parsed;
      }
    } catch {
      /* standart: 0 */
    }

    try {
      const savedInverted = localStorage.getItem(INVERT_KEY);
      if (savedInverted !== null) {
        this.inverted = savedInverted === 'true';
      } else {
        // Planshetning o'z kompasi standart holatda to'g'ri (soat yo'nalishida): teskarilash kerak emas
        this.inverted = false;
      }
    } catch {
      this.inverted = false;
    }

    try {
      const ma = localStorage.getItem(MOUNT_KEY);
      if (ma !== null) {
        const p = parseFloat(ma);
        if (isFinite(p)) this.mountingAngle = norm(p);
      }
    } catch {}

    try {
      const pi = localStorage.getItem(PITCH_INV_KEY);
      if (pi !== null) this.invertPitch = pi === 'true';
    } catch {}

    try {
      const ri = localStorage.getItem(ROLL_INV_KEY);
      if (ri !== null) this.invertRoll = ri === 'true';
    } catch {}

    try {
      const po = localStorage.getItem(PITCH_OFF_KEY);
      if (po !== null) {
        const p = parseFloat(po);
        if (isFinite(p)) this.pitchOffset = p;
      }
    } catch {}

    try {
      const ro = localStorage.getItem(ROLL_OFF_KEY);
      if (ro !== null) {
        const p = parseFloat(ro);
        if (isFinite(p)) this.rollOffset = p;
      }
    } catch {}

    // Bir martalik: eski sozlamalar xato formula (tik planshetda alpha) va olib tashlangan MPU-6050 uchun saqlangan edi.
    // Yangi hisoblashda planshet kompasi to'g'ridan-to'g'ri haqiqiy azimutni beradi: ofset 0, invert/montaj yo'q
    try {
      if (!localStorage.getItem(MIGRATION_KEY)) {
        this.calibrationOffset = 0;
        this.inverted = false;
        this.mountingAngle = 0;
        localStorage.setItem(OFFSET_KEY, '0');
        localStorage.setItem(INVERT_KEY, 'false');
        localStorage.setItem(MOUNT_KEY, '0');
        localStorage.setItem(MIGRATION_KEY, '1');
      }
    } catch {
      /* saqlanmasa ham ishlaydi */
    }

    // Planshet saytni ochishi bilanoq giroskop va kompas tinglovchisini avtomatik ishga tushirish
    this.syncDeviceListener();
  }

  /**
   * Manbaning kalibrlanmagan qiymatidan foydalanuvchiga ko'rinadigan burchak.
   *  - imu (robotdagi alohida datchik): montaj burchagi va invert qo'llanadi;
   *  - device (planshet kompasi) va gps: allaqachon haqiqiy azimut, invert/montaj QO'LLANMAYDI (avval GPS kursi ham
   *    teskari aylantirilardi);
   *  - masofadan kelgan (boshqa qurilmada kalibrlangan) yo'nalish shu holicha.
   */
  private effectiveRaw(src: Exclude<HeadingSource, 'none'>, raw: number): number {
    if (src === 'imu' && !this.imuIsRemote) {
      const mounted = norm(raw + this.mountingAngle);
      return this.inverted ? norm(360 - mounted) : mounted;
    }
    return norm(raw);
  }

  /** Ofset faqat shu qurilma sensoriga (device / imu) qo'llanadi */
  private applyOffset(src: Exclude<HeadingSource, 'none'>, v: number): number {
    if (src === 'gps' || (src === 'imu' && this.imuIsRemote)) return v;
    return norm(v - this.calibrationOffset);
  }

  /** imu kanalidagi qiymat boshqa qurilmadan (robot planshetidan) kelgan, allaqachon kalibrlangan yo'nalishmi */
  private imuIsRemote = false;

  /** Shu qurilmada haqiqiy kompas bor (mutlaq yo'nalish hodisasi kelgan): bunday qurilma aks-sadoni hech qachon olmaydi */
  private hasDeviceSensor = false;

  private deviceFresh() {
    return this.hasDeviceSensor || (this.ch.device.init && performance.now() - this.ch.device.t < FRESH_MS.device);
  }

  /**
   * Boshqa qurilmadan (robot planshetidan relay / Pi orqali) kelgan yo'nalish: shu holicha ko'rsatiladi.
   * Shu qurilmaning o'z kompasi ishlayotgan bo'lsa E'TIBORSIZ: aks holda planshet o'z yo'nalishining aks-sadosini
   * qabul qilib, ofset va invertni ikkinchi marta qo'llardi (yo'nalish 90° / 180° ga sakrab, titrardi).
   */
  pushRemoteHeading(deg: number) {
    if (!isFinite(deg) || this.deviceFresh()) return;
    this.imuIsRemote = true;
    this.push('imu', deg);
  }

  getMode() {
    return this.mode;
  }

  setMode(m: HeadingMode) {
    this.mode = m;
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      /* saqlanmasa ham ishlaydi */
    }
    this.syncDeviceListener();
    this.emit();
  }

  /** Yo'nalish teskariligini (invert) olish */
  getInverted(): boolean {
    return this.inverted;
  }

  /** Yo'nalish teskariligini (invert) o'rnatish */
  setInverted(inv: boolean) {
    this.inverted = inv;
    try {
      localStorage.setItem(INVERT_KEY, String(inv));
    } catch {}
    this.emit();
  }

  /** Yo'nalish teskariligini almashtirish (toggle) */
  toggleInverted(): boolean {
    this.setInverted(!this.inverted);
    return this.inverted;
  }

  /** Datchik montaj burchagini olish (0, 90, 180, 270) */
  getMountingAngle(): number {
    return this.mountingAngle;
  }

  /** Datchik montaj burchagini o'rnatish */
  setMountingAngle(deg: number) {
    this.mountingAngle = norm(deg);
    try {
      localStorage.setItem(MOUNT_KEY, String(this.mountingAngle));
    } catch {}
    this.emit();
  }

  /** Pitch (Old-Orqa) inversiyasini olish va o'rnatish */
  getInvertPitch(): boolean {
    return this.invertPitch;
  }

  setInvertPitch(inv: boolean) {
    this.invertPitch = inv;
    try {
      localStorage.setItem(PITCH_INV_KEY, String(inv));
    } catch {}
    this.emit();
  }

  toggleInvertPitch(): boolean {
    this.setInvertPitch(!this.invertPitch);
    return this.invertPitch;
  }

  /** Roll (Chap-O'ng) inversiyasini olish va o'rnatish */
  getInvertRoll(): boolean {
    return this.invertRoll;
  }

  setInvertRoll(inv: boolean) {
    this.invertRoll = inv;
    try {
      localStorage.setItem(ROLL_INV_KEY, String(inv));
    } catch {}
    this.emit();
  }

  toggleInvertRoll(): boolean {
    this.setInvertRoll(!this.invertRoll);
    return this.invertRoll;
  }

  getPitchOffset(): number {
    return this.pitchOffset;
  }

  getRollOffset(): number {
    return this.rollOffset;
  }

  /** Gorizontni nolga tekislash (Level TARA: Pitch & Roll ni 0.0° ga keltirish) */
  zeroLevel() {
    const rawP = this.invertPitch ? -this.lastPitch : this.lastPitch;
    const rawR = this.invertRoll ? -this.lastRoll : this.lastRoll;
    this.pitchOffset = Math.round(rawP * 10) / 10;
    this.rollOffset = Math.round(rawR * 10) / 10;
    try {
      localStorage.setItem(PITCH_OFF_KEY, String(this.pitchOffset));
      localStorage.setItem(ROLL_OFF_KEY, String(this.rollOffset));
    } catch {}
    this.emit();
  }

  /** Gorizont tekislash ofsetini tozalash */
  resetLevel() {
    this.pitchOffset = 0;
    this.rollOffset = 0;
    try {
      localStorage.setItem(PITCH_OFF_KEY, '0');
      localStorage.setItem(ROLL_OFF_KEY, '0');
    } catch {}
    this.emit();
  }

  /** Kalibrlash ofsetini olish */
  getOffset(): number {
    return this.calibrationOffset;
  }

  /** Kalibrlash ofsetini belgilash */
  setOffset(deg: number) {
    this.calibrationOffset = norm(Math.round(deg * 10) / 10);
    try {
      localStorage.setItem(OFFSET_KEY, this.calibrationOffset.toString());
    } catch {}
    this.emit();
  }

  /**
   * Joriy turgan yo'nalishni 0° (Robotning to'g'ri oldi) deb belgilash (TARA)
   */
  zeroCurrentHeading(): number {
    const src = this.pick();
    const effective = src !== 'none' ? this.effectiveRaw(src, this.ch[src].last) : 0;
    this.setOffset(effective);
    return this.calibrationOffset;
  }

  /**
   * Ma'lum kompas burchagiga (masalan 0° Shimol, 90° Sharq) nisbatan kalibrlash
   */
  calibrateTo(targetDeg: number): number {
    const src = this.pick();
    const effective = src !== 'none' ? this.effectiveRaw(src, this.ch[src].last) : 0;
    const newOffset = norm(effective - targetDeg);
    this.setOffset(newOffset);
    return newOffset;
  }

  /**
   * Kalibrlashni zavod holatiga qaytarish (ofset = 0°)
   */
  resetCalibration() {
    this.setOffset(0);
  }

  /** To'liq telemetriya ma'lumotlarini olish */
  getDetails(): {
    heading: number;
    rawHeading: number;
    offset: number;
    pitch: number;
    roll: number;
    rate: number;
    source: HeadingSource;
    mode: HeadingMode;
    gyroAlphaRate: number;
    inverted: boolean;
    mountingAngle: number;
    pitchOffset: number;
    rollOffset: number;
    invertPitch: boolean;
    invertRoll: boolean;
  } {
    const st = this.getState();
    const src = this.pick();
    const effective = src !== 'none' ? this.effectiveRaw(src, this.ch[src].last) : 0;
    const rawP = this.invertPitch ? -this.lastPitch : this.lastPitch;
    const effP = Math.round((rawP - this.pitchOffset) * 10) / 10;
    const rawR = this.invertRoll ? -this.lastRoll : this.lastRoll;
    const effR = Math.round((rawR - this.rollOffset) * 10) / 10;
    return {
      heading: st ? st.heading : 0,
      rawHeading: Math.round(effective * 10) / 10,
      offset: this.calibrationOffset,
      pitch: effP,
      roll: effR,
      rate: st ? st.rate : 0,
      source: src,
      mode: this.mode,
      gyroAlphaRate: this.inverted ? -this.gyroAlphaRate : this.gyroAlphaRate,
      inverted: this.inverted,
      mountingAngle: this.mountingAngle,
      pitchOffset: this.pitchOffset,
      rollOffset: this.rollOffset,
      invertPitch: this.invertPitch,
      invertRoll: this.invertRoll
    };
  }

  /** Robot IMU / giroskop qiymati (gradus, shimoldan soat yo'nalishida) */
  pushImu(deg: number) {
    this.imuIsRemote = false;
    this.push('imu', deg);
  }

  /** GPS harakat yo'nalishi. Robot deyarli turgan bo'lsa (tezlik < ~1 km/soat) e'tiborga olinmaydi */
  pushGps(deg: number | null | undefined, speedKmh: number | null | undefined) {
    if (deg === null || deg === undefined || !isFinite(deg)) return;
    if ((speedKmh ?? 0) < 1) return;
    this.push('gps', deg);
  }

  /**
   * Telemetriya JSON idan IMU yo'nalishini topish (Pi / ESP32 turli nomlar bilan yuborishi mumkin).
   * Topilsa true qaytaradi.
   */
  ingestTelemetry(d: unknown): boolean {
    if (!d || typeof d !== 'object') return false;
    const o = d as Record<string, unknown>;
    // Shu qurilmaning o'z kompasi ishlayapti: tashqi telemetriya (Pi / ESP32 / relay) yo'nalishni buzmasin.
    // Ayniqsa Pi telemetriyasidagi "gyro" - bu planshetning o'zi yuborgan yo'nalish (aks-sado)
    if (this.deviceFresh()) return false;
    // Pi / relay telemetriyasidagi "gyro" planshet yuborgan (allaqachon kalibrlangan) yo'nalish
    const echo = o.gyro as Record<string, unknown> | undefined;
    if (echo && typeof echo.heading === 'number' && !o.imu) {
      this.pushRemoteHeading(echo.heading);
      return true;
    }
    const imu = (o.imu ?? o.orientation) as Record<string, unknown> | undefined;

    // Pitch, Roll va aylanish tezligi (rate) ni qabul qilish
    const pRaw = imu?.pitch ?? o.pitch;
    const pNum = typeof pRaw === 'string' ? parseFloat(pRaw) : (pRaw as number);
    if (typeof pNum === 'number' && isFinite(pNum)) {
      this.lastPitch = Math.round(pNum * 10) / 10;
    }

    const rRaw = imu?.roll ?? o.roll;
    const rNum = typeof rRaw === 'string' ? parseFloat(rRaw) : (rRaw as number);
    if (typeof rNum === 'number' && isFinite(rNum)) {
      this.lastRoll = Math.round(rNum * 10) / 10;
    }

    const rateRaw = imu?.rate ?? imu?.gyroRateZ ?? o.rate;
    const rateNum = typeof rateRaw === 'string' ? parseFloat(rateRaw) : (rateRaw as number);
    if (typeof rateNum === 'number' && isFinite(rateNum)) {
      this.gyroAlphaRate = Math.round(rateNum * 10) / 10;
    }

    const candidates = [
      imu?.yaw,
      imu?.heading,
      imu?.azimuth,
      o.yaw,
      o.compass,
      o.azimuth,
      (o.motion as Record<string, unknown> | undefined)?.heading
    ];
    for (const v of candidates) {
      const n = typeof v === 'string' ? parseFloat(v) : (v as number);
      if (typeof n === 'number' && isFinite(n)) {
        this.pushImu(n);
        return true;
      }
    }
    return false;
  }

  private push(src: Exclude<HeadingSource, 'none'>, deg: number) {
    if (!isFinite(deg)) return;
    const c = this.ch[src];
    const now = performance.now();
    const rad = (norm(deg) * Math.PI) / 180;
    c.raw = norm(deg);
    if (!c.init || now - c.t > 3000) {
      c.sin = Math.sin(rad);
      c.cos = Math.cos(rad);
      c.init = true;
      c.rate = 0;
      c.last = norm(deg);
    } else {
      // Aylanma EMA: sin/cos alohida silliqlanadi, 0/360 chegarasida sakrash bo'lmaydi.
      // Avval oldingi o'lchovgacha vaqt bo'yicha yetkazamiz (hodisalar siyrak kelganda filtr orqada qolib ketmasin)
      this.settle(c, src, now);
      const dt = Math.max(1, now - c.t);
      const a = 1 - Math.exp(-dt / TAU_MS[src]);
      c.sin += (Math.sin(rad) - c.sin) * a;
      c.cos += (Math.cos(rad) - c.cos) * a;
      const filtered = norm((Math.atan2(c.sin, c.cos) * 180) / Math.PI);
      const instRate = (angleDelta(c.last, filtered) * 1000) / dt;
      c.rate += (instRate - c.rate) * Math.min(1, dt / 250);
      c.last = filtered;
    }
    c.t = now;
    this.settledAt[src] = now;
    this.emit();
    // Hodisa boshqa kelmasa ham filtr oxirgi o'lchovga yetib borishi va ekran yangilanishi uchun
    if (this.settleTimer) window.clearTimeout(this.settleTimer);
    this.settleTimer = window.setTimeout(() => {
      this.settleTimer = null;
      this.emit();
    }, TAU_MS[src] * 4);
  }

  private settleTimer: number | null = null;
  private settledAt: Record<Exclude<HeadingSource, 'none'>, number> = { imu: 0, device: 0, gps: 0 };

  /** Filtrni oxirgi xom o'lchovga, o'tgan vaqtga mos ravishda yaqinlashtirish (hodisa kelmay turganda ham) */
  private settle(c: Channel, src: Exclude<HeadingSource, 'none'>, now: number) {
    const from = this.settledAt[src] || c.t;
    const dt = now - from;
    if (dt <= 0) return;
    const a = 1 - Math.exp(-dt / TAU_MS[src]);
    const rad = (c.raw * Math.PI) / 180;
    c.sin += (Math.sin(rad) - c.sin) * a;
    c.cos += (Math.cos(rad) - c.cos) * a;
    c.last = norm((Math.atan2(c.sin, c.cos) * 180) / Math.PI);
    this.settledAt[src] = now;
  }

  private pick(): HeadingSource {
    const now = performance.now();
    // Planshet kompasi bor qurilmada oxirgi qiymat muddatsiz amal qiladi: Chrome hodisani faqat o'zgarishda yuboradi,
    // robot qimirlamay tursa daqiqalab hodisa kelmasligi mumkin (sinovda 40 s da 0 ta)
    const fresh = (s: Exclude<HeadingSource, 'none'>) =>
      this.ch[s].init && ((s === 'device' && this.hasDeviceSensor) || now - this.ch[s].t < FRESH_MS[s]);
    if (this.mode === 'off') return 'none';
    if (this.mode !== 'auto') return fresh(this.mode) ? this.mode : 'none';
    // Planshetning o'z kompasi birinchi (robotda alohida IMU yo'q); keyin tashqi IMU / masofadagi yo'nalish; keyin GPS
    if (fresh('device')) return 'device';
    if (fresh('imu')) return 'imu';
    if (fresh('gps')) return 'gps';
    return 'none';
  }

  getState(): HeadingState | null {
    const src = this.pick();
    if (src === 'none') return null;
    const c = this.ch[src];
    this.settle(c, src, performance.now());
    const effectiveRaw = this.effectiveRaw(src, c.last);
    const calibrated = this.applyOffset(src, effectiveRaw);
    const effectiveRate = src === 'imu' && !this.imuIsRemote && this.inverted ? -c.rate : c.rate;

    const rawP = this.invertPitch ? -this.lastPitch : this.lastPitch;
    const effP = Math.round((rawP - this.pitchOffset) * 10) / 10;
    const rawR = this.invertRoll ? -this.lastRoll : this.lastRoll;
    const effR = Math.round((rawR - this.rollOffset) * 10) / 10;

    return {
      heading: Math.round(calibrated * 10) / 10,
      rawHeading: Math.round(effectiveRaw * 10) / 10,
      source: src,
      rate: Math.round(effectiveRate * 10) / 10,
      t: c.t,
      offset: this.calibrationOffset,
      pitch: effP,
      roll: effR,
      inverted: this.inverted,
      mountingAngle: this.mountingAngle,
      pitchOffset: this.pitchOffset,
      rollOffset: this.rollOffset,
      invertPitch: this.invertPitch,
      invertRoll: this.invertRoll
    };
  }

  subscribe(cb: (s: HeadingState | null) => void): () => void {
    this.listeners.add(cb as (s: HeadingState) => void);
    this.syncDeviceListener();
    cb(this.getState());
    return () => {
      this.listeners.delete(cb as (s: HeadingState) => void);
      this.syncDeviceListener();
    };
  }

  private emit() {
    const s = this.getState();
    this.listeners.forEach((l) => l(s as HeadingState));
  }

  // ---------------------------------------------------------------------------
  // Qurilma sensori: giroskop + magnitometr (brauzer sensor fusion qilib, absolyut azimut beradi)
  // ---------------------------------------------------------------------------
  private syncDeviceListener() {
    const want = typeof window !== 'undefined' && (this.mode === 'auto' || this.mode === 'device');
    if (want === this.deviceListening || typeof window === 'undefined') return;
    if (want) {
      let sawAbsolute = false;
      let upright = true;
      this.deviceHandler = (e: DeviceOrientationEvent) => {
        const ios = (e as DeviceOrientationEvent & { webkitCompassHeading?: number }).webkitCompassHeading;
        const isAbsolute = e.type === 'deviceorientationabsolute' || e.absolute === true;
        if (isAbsolute && e.alpha !== null) {
          sawAbsolute = true;
          this.hasDeviceSensor = true;
        }
        // Android Chrome ikkala hodisani ham yuboradi: "deviceorientation" ning alpha si NISBIY (nol nuqtasi tasodifiy).
        // Avval ikkalasi bitta filtrga aralashib, yo'nalish ikki qiymat orasida sakrardi. Mutlaq hodisa bor bo'lsa
        // nisbiylari e'tiborsiz qoldiriladi
        if (!isAbsolute && sawAbsolute && typeof ios !== 'number') return;

        if (typeof e.beta === 'number' && isFinite(e.beta)) this.lastPitch = Math.round(e.beta * 10) / 10;
        if (typeof e.gamma === 'number' && isFinite(e.gamma)) this.lastRoll = Math.round(e.gamma * 10) / 10;

        let heading: number | null = null;
        if (typeof ios === 'number' && isFinite(ios)) {
          heading = ios; // iOS: allaqachon shimoldan soat yo'nalishida
        } else if (e.alpha !== null && e.beta !== null && e.gamma !== null) {
          // Tik / yotiq holat gisterezis bilan (chegarada ikki formula orasida sakramasin)
          const probe = deviceHeading(e.alpha, e.beta, e.gamma, true);
          if (upright && probe.horiz < 0.4) upright = false;
          else if (!upright && probe.horiz > 0.6) upright = true;
          heading = upright ? probe.heading : deviceHeading(e.alpha, e.beta, e.gamma, false).heading;
        }
        if (heading !== null) this.push('device', heading);
      };

      this.motionHandler = (e: DeviceMotionEvent) => {
        if (e.rotationRate && typeof e.rotationRate.alpha === 'number' && isFinite(e.rotationRate.alpha)) {
          this.gyroAlphaRate = Math.round(e.rotationRate.alpha * 10) / 10;
        }
      };

      window.addEventListener('deviceorientationabsolute', this.deviceHandler as EventListener);
      window.addEventListener('deviceorientation', this.deviceHandler as EventListener);
      window.addEventListener('devicemotion', this.motionHandler as EventListener);
    } else if (this.deviceHandler) {
      window.removeEventListener('deviceorientationabsolute', this.deviceHandler as EventListener);
      window.removeEventListener('deviceorientation', this.deviceHandler as EventListener);
      if (this.motionHandler) window.removeEventListener('devicemotion', this.motionHandler as EventListener);
      this.deviceHandler = null;
      this.motionHandler = null;
    }
    this.deviceListening = want;
  }

  /** iOS 13+ da sensor ruxsatini so'rash (foydalanuvchi bosganda chaqiriladi) */
  async requestDevicePermission(): Promise<boolean> {
    const DOE = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } }).DeviceOrientationEvent;
    if (DOE?.requestPermission) {
      try {
        return (await DOE.requestPermission()) === 'granted';
      } catch {
        return false;
      }
    }
    return true;
  }
}

export const headingService = new HeadingService();

/**
 * Ekranda chizish uchun silliq burchak: har kadrda (requestAnimationFrame) maqsadga eng qisqa yo'l bilan yaqinlashadi
 * va o'ralmagan (unwrapped) qiymat qaytaradi: CSS rotate 359°->1° da orqaga to'liq aylanmaydi.
 */
export class SmoothAngle {
  private value: number | null = null;
  private tauMs: number;
  private maxDegPerSec: number;
  /**
   * tauMs: yaqinlashish vaqt doimiysi; maxDegPerSec: ekrandagi burilish tezligi chegarasi
   * (katta burilish ham bir kadrda "sakramasdan", bir tekis aylanib bajariladi)
   */
  constructor(tauMs = 140, maxDegPerSec = 300) {
    this.tauMs = tauMs;
    this.maxDegPerSec = maxDegPerSec;
  }

  step(target: number, dtMs: number): number {
    if (this.value === null) {
      this.value = target;
      return target;
    }
    const d = angleDelta(norm(this.value), norm(target));
    // Juda katta sakrash (masalan manba almashdi) ham birdaniga emas, tez lekin silliq bajariladi
    const dt = Math.min(Math.max(0, dtMs), 100); // fon tabidan qaytganda katta dt bitta sakrash bermasin
    const a = 1 - Math.exp(-dt / this.tauMs);
    const maxStep = (this.maxDegPerSec * dt) / 1000;
    this.value += Math.max(-maxStep, Math.min(maxStep, d * a));
    return this.value;
  }

  get(): number | null {
    return this.value;
  }
}
