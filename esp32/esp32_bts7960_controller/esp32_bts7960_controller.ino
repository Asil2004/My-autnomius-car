/*
 * ==============================================================================
 * LOYIHA: «QALQON» / PATRUL ROBOT PLATFORMASI
 * MIKROKONTROLLER: ESP32 (WROOM-32 / NodeMCU ESP32)
 * MOTOR DRAYVER: 3x BTS7960 (IBT-2 High-Power H-Bridge, 43A)
 *   - 1-BTS7960 (Oldi Chap):  GPIO 25 (RPWM) / GPIO 26 (LPWM)
 *   - 2-BTS7960 (Oldi O'ng):  GPIO 27 (RPWM) / GPIO 14 (LPWM)
 *   - 3-BTS7960 (Orqa Yurish): GPIO 32 (RPWM) / GPIO 33 (LPWM) — faqat oldinga/orqaga
 *
 * ASOSIY IMKONIYATLAR:
 * 1. YUMSHOQ QO'ZG'ALISH (Soft-Start Ramp): Oldinga/orqaga gaz bosilganda quvvat
 *    har 15 ms da asta-sekin ko'tariladi; chap/o'ng burilishda (L/R) faqat oldi
 *    motorlar qarama-qarshi yo'nalishda DARHOL (rampasiz) ishlaydi, orqa motor 0;
 *    STOP va Failsafe (800 ms) da barcha motorlar darhol to'xtaydi.
 * 2. 2 XIL WI-FI REJIM (DUAL = WIFI_AP_STA / STA / AP, NVS xotirada saqlanadi):
 *    - STA: Raspberry Pi / Router / Hotspot Wi-Fi tarmog'iga ulanadi.
 *    - AP (QALQON-DIRECT / qalqon123 -> http://192.168.4.1):
 *      Raspberry Pi o'chib qolganda ham planshetni to'g'ridan-to'g'ri ESP32 ga ulab
 *      robotni haydash va migalkani boshqarish mumkin!
 * 3. USB Serial (115200 bod): Raspberry Pi 5 (/dev/ttyACM* / /dev/ttyUSB*) bilan aloqa.
 * ==============================================================================
 */

#include <WiFi.h>
#include <WebServer.h>
#include <Preferences.h>
#include <math.h>

// ==============================================================================
// 0. MIGALKA (POLITSIYA STROBOSKOPI) RELESI
// ==============================================================================
#define STROBE_RELE_PIN 21
#define RELE_YONIQ LOW
#define RELE_OCHIQ (RELE_YONIQ == HIGH ? LOW : HIGH)

bool migalkaYoniq = false;

void migalka(bool yoniq) {
  migalkaYoniq = yoniq;
  digitalWrite(STROBE_RELE_PIN, yoniq ? RELE_YONIQ : RELE_OCHIQ);
  Serial.print("MIGALKA:");
  Serial.println(yoniq ? "ON" : "OFF");
}

void initMigalka() {
  digitalWrite(STROBE_RELE_PIN, RELE_OCHIQ);
  pinMode(STROBE_RELE_PIN, OUTPUT);
  migalkaYoniq = false;
}

// ==============================================================================
// 1. MASOFAVIY INTERNET BOSHQARUV (MQTT BULUT) TANLOVI
// ==============================================================================
#define ENABLE_MQTT 1

#if ENABLE_MQTT
#include <PubSubClient.h>
WiFiClient espClient;
PubSubClient mqttClient(espClient);
const char* mqttServer          = "broker.hivemq.com";
const int   mqttPort            = 1883;
const char* mqttTopic           = "qalqon/robot/cmd";
const char* mqttTelemetryTopic  = "qalqon/robot/telemetry";
unsigned long oxirgiTelemetryVaqti = 0;
#endif

// ==============================================================================
// 2. WI-FI (DUAL / STA / AP) VA NVS SOZLAMALARI
// ==============================================================================
Preferences prefs;

// 0 = DUAL (Pi/Router STA + Planshet Direct AP), 1 = Faqat STA, 2 = Faqat AP
uint8_t wifiMode   = 0;
String  staSsid    = "qalqon1";
String  staPass    = "12345679";
String  apSsid     = "QALQON-DIRECT";
String  apPass     = "qalqon123";

const IPAddress AP_IP(192, 168, 4, 1);
const IPAddress AP_GW(192, 168, 4, 1);
const IPAddress AP_MASK(255, 255, 255, 0);

WebServer server(80);

// ==============================================================================
// 3. BTS7960 (IBT-2) MOTOR DRAYVER PINLARI (3x BTS7960)
// ==============================================================================
const int chapOldinga_RPWM = 25;
const int chapOrqaga_LPWM  = 26;
const int ongOldinga_RPWM  = 27;
const int ongOrqaga_LPWM   = 14;
const int orqaOldinga_RPWM = 32;
const int orqaOrqaga_LPWM  = 33;

// ==============================================================================
// 4. TEZLIK, YUMSHOQ QO'ZG'ALISH (RAMP) VA XAVFSIZLIK
// ==============================================================================
int tezlik = 255;                          // Tanlangan maksimal PWM (0 - 255)
int burilishNisbati = 50;                  // Burilishda ichki g'ildirak (%)
int burilishTezlikFoiz = 75;               // Burilishda ikkala old motor tezligi (75%: 50% dan +25% oshirildi)
unsigned long oxirgiBuyruqVaqti = 0;
const unsigned long TIMEOUT_MS = 800;      // 800 ms signal kelmasa avtotormoz
bool harakatda = false;

int targetChap  = 0;                       // Maqsad kuch (-255..+255)
int targetOng   = 0;
int targetOrqa  = 0;
int currentChap = 0;                       // Joriy PWM (-255..+255)
int currentOng  = 0;
int currentOrqa = 0;
int rampUpStep   = 4;                      // Gaz rampasi (har 15ms da PWM qadami: 1..30)
int rampDownStep = 14;                     // Sekinlashish / burilish o'zgarish qadami (2..60)
const unsigned long RAMP_INTERVAL_MS = 15;
unsigned long oxirgiRampVaqti = 0;

void loadSettings() {
  prefs.begin("qalqon", true);
  wifiMode     = prefs.getUChar("wifiMode", 0);
  if (wifiMode > 2) wifiMode = 0;
  staSsid      = prefs.getString("staSsid", "qalqon1");
  staPass      = prefs.getString("staPass", "12345679");
  apSsid       = prefs.getString("apSsid", "QALQON-DIRECT");
  apPass       = prefs.getString("apPass", "qalqon123");
  rampUpStep   = constrain(prefs.getInt("rampUp", 4), 1, 30);
  rampDownStep = constrain(prefs.getInt("rampDown", 14), 2, 60);
  prefs.end();
}

void saveSettings() {
  prefs.begin("qalqon", false);
  prefs.putUChar("wifiMode", wifiMode);
  prefs.putString("staSsid", staSsid);
  prefs.putString("staPass", staPass);
  prefs.putString("apSsid", apSsid);
  prefs.putString("apPass", apPass);
  prefs.putInt("rampUp", rampUpStep);
  prefs.putInt("rampDown", rampDownStep);
  prefs.end();
}

String wifiModeName() {
  if (wifiMode == 1) return "sta";
  if (wifiMode == 2) return "ap";
  return "dual";
}

void applyWifiMode(bool waitForSta = true) {
  WiFi.disconnect(true);
  WiFi.softAPdisconnect(true);
  delay(80);

  if (wifiMode == 0) {
    WiFi.mode(WIFI_AP_STA);
  } else if (wifiMode == 1) {
    WiFi.mode(WIFI_STA);
  } else {
    WiFi.mode(WIFI_AP);
  }

  if (wifiMode == 0 || wifiMode == 2) {
    WiFi.softAPConfig(AP_IP, AP_GW, AP_MASK);
    const char* passPtr = (apPass.length() >= 8) ? apPass.c_str() : nullptr;
    WiFi.softAP(apSsid.c_str(), passPtr);
    Serial.print("[AP] Planshet Direct Wi-Fi faol: SSID=");
    Serial.print(apSsid);
    Serial.print(" | IP=");
    Serial.println(WiFi.softAPIP());
  }

  if ((wifiMode == 0 || wifiMode == 1) && staSsid.length() > 0) {
    WiFi.begin(staSsid.c_str(), staPass.c_str());
    Serial.print("[STA] Wi-Fi ga ulanilmoqda (SSID: ");
    Serial.print(staSsid);
    Serial.print(")");
    if (waitForSta) {
      int urinish = 0;
      while (WiFi.status() != WL_CONNECTED && urinish < 12) {
        delay(500);
        Serial.print(".");
        urinish++;
      }
      if (WiFi.status() == WL_CONNECTED) {
        Serial.print("\n[STA] Ulandi! IP: http://");
        Serial.println(WiFi.localIP());
      } else {
        Serial.println("\n[STA] Router/Pi topilmadi, AP (192.168.4.1) faol qoladi.");
      }
    } else {
      Serial.println();
    }
  }
}

void writeAxisPWM(int rpwmPin, int lpwmPin, int val) {
  val = constrain(val, -255, 255);
  if (val > 0) {
    analogWrite(rpwmPin, val);
    analogWrite(lpwmPin, 0);
  } else if (val < 0) {
    analogWrite(rpwmPin, 0);
    analogWrite(lpwmPin, -val);
  } else {
    analogWrite(rpwmPin, 0);
    analogWrite(lpwmPin, 0);
  }
}

void applyMotorPWM(int chap, int ong, int orqa) {
  writeAxisPWM(chapOldinga_RPWM, chapOrqaga_LPWM, chap);
  writeAxisPWM(ongOldinga_RPWM, ongOrqaga_LPWM, ong);
  writeAxisPWM(orqaOldinga_RPWM, orqaOrqaga_LPWM, orqa);
}

void setMotorTarget(int chap, int ong, int orqa) {
  targetChap = constrain(chap, -255, 255);
  targetOng  = constrain(ong, -255, 255);
  targetOrqa = constrain(orqa, -255, 255);
  harakatda  = (targetChap != 0 || targetOng != 0 || targetOrqa != 0);
  oxirgiBuyruqVaqti = millis();
}

void setMotorImmediate(int chap, int ong, int orqa) {
  targetChap  = currentChap = constrain(chap, -255, 255);
  targetOng   = currentOng  = constrain(ong, -255, 255);
  targetOrqa  = currentOrqa = constrain(orqa, -255, 255);
  applyMotorPWM(currentChap, currentOng, currentOrqa);
  harakatda = (targetChap != 0 || targetOng != 0 || targetOrqa != 0);
  oxirgiBuyruqVaqti = millis();
}

int stepMotorAxis(int cur, int tgt) {
  if (cur == tgt) return cur;

  // Yo'nalish teskariga o'zgarsa avval 0 ga yumshoq tushamiz (reduktor/BTS7960 himoyasi)
  if ((cur > 0 && tgt < 0) || (cur < 0 && tgt > 0)) {
    if (cur > 0) return max(0, cur - rampDownStep);
    return min(0, cur + rampDownStep);
  }

  int step = (abs(tgt) > abs(cur)) ? rampUpStep : rampDownStep;
  if (cur < tgt) return min(tgt, cur + step);
  return max(tgt, cur - step);
}

void updateMotorRamp() {
  unsigned long now = millis();
  if (now - oxirgiRampVaqti < RAMP_INTERVAL_MS) return;
  oxirgiRampVaqti = now;

  int nextChap = stepMotorAxis(currentChap, targetChap);
  int nextOng  = stepMotorAxis(currentOng, targetOng);
  int nextOrqa = stepMotorAxis(currentOrqa, targetOrqa);
  if (nextChap != currentChap || nextOng != currentOng || nextOrqa != currentOrqa) {
    currentChap = nextChap;
    currentOng  = nextOng;
    currentOrqa = nextOrqa;
    applyMotorPWM(currentChap, currentOng, currentOrqa);
  }
}

void oldingaYur(int chapKuch, int ongKuch) {
  int c = constrain(chapKuch, 0, 255);
  int o = constrain(ongKuch, 0, 255);
  setMotorTarget(c, o, (c + o) / 2);
}

void orqagaYur(int chapKuch, int ongKuch) {
  int c = constrain(chapKuch, 0, 255);
  int o = constrain(ongKuch, 0, 255);
  setMotorTarget(-c, -o, -((c + o) / 2));
}

void joyidaChapga(int chapOrqaKuch, int ongOldinKuch) {
  int c = (constrain(chapOrqaKuch, 0, 255) * burilishTezlikFoiz) / 100;
  int o = (constrain(ongOldinKuch, 0, 255) * burilishTezlikFoiz) / 100;
  setMotorImmediate(-c, o, 0);
}

void joyidaOngga(int chapOldinKuch, int ongOrqaKuch) {
  int c = (constrain(chapOldinKuch, 0, 255) * burilishTezlikFoiz) / 100;
  int o = (constrain(ongOrqaKuch, 0, 255) * burilishTezlikFoiz) / 100;
  setMotorImmediate(c, -o, 0);
}

void toxta() {
  targetChap  = 0;
  targetOng   = 0;
  targetOrqa  = 0;
  currentChap = 0;
  currentOng  = 0;
  currentOrqa = 0;
  applyMotorPWM(0, 0, 0);
  harakatda = false;
}

void buyruqniBajar(char xarf) {
  int yarimKuch = (tezlik * burilishNisbati) / 100;

  switch (xarf) {
    case 'F': oldingaYur(tezlik, tezlik); break;
    case 'B': orqagaYur(tezlik, tezlik); break;
    case 'L': joyidaChapga(yarimKuch, tezlik); break;
    case 'R': joyidaOngga(tezlik, yarimKuch); break;
    case 'G':
    case 'Q': oldingaYur(yarimKuch, tezlik); break;
    case 'I':
    case 'E': oldingaYur(tezlik, yarimKuch); break;
    case 'H': orqagaYur(tezlik, yarimKuch); break;
    case 'J': orqagaYur(yarimKuch, tezlik); break;
    case 'S': toxta(); break;
    case '1': tezlik = 130; break;
    case '2': tezlik = 190; break;
    case '3': tezlik = 255; break;
    default:  toxta(); break;
  }
  Serial.print("ACK:");
  Serial.println(xarf);
}

bool matnliBuyruq(String msg) {
  msg.trim();
  msg.toUpperCase();
  if (msg.length() == 0) return false;
  if (msg == "STROBE_ON" || msg == "MIGALKA_ON") migalka(true);
  else if (msg == "STROBE_OFF" || msg == "MIGALKA_OFF") migalka(false);
  else if (msg == "STROBE" || msg == "MIGALKA") migalka(!migalkaYoniq);
  else if (msg.length() == 1) {
    buyruqniBajar(msg.charAt(0));
    return true;
  } else {
    Serial.print("NOMALUM:");
    Serial.println(msg);
    return false;
  }
  Serial.print("ACK:");
  Serial.println(msg);
  return true;
}

void serialBuyruq(String s) {
  s.trim();
  s.toUpperCase();
  if (s.length() <= 1 || s.startsWith("STROBE") || s.startsWith("MIGALKA")) {
    matnliBuyruq(s);
    return;
  }
  const char* harflar = "FBLRGQIEHJS123";
  for (unsigned int i = 0; i < s.length(); i++) {
    if (!strchr(harflar, s.charAt(i))) {
      Serial.print("NOMALUM:");
      Serial.println(s);
      return;
    }
  }
  for (unsigned int i = 0; i < s.length(); i++) buyruqniBajar(s.charAt(i));
}

// ==============================================================================
// 5. O'RNATILGAN BOSHQARUV VEB-SAHIFASI (http://192.168.4.1/ yoki STA IP)
// ==============================================================================
const char index_html[] PROGMEM = R"rawliteral(
<!DOCTYPE html>
<html lang="uz">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Qalqon Robot Control</title>
  <style>
    * { box-sizing: border-box; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
    body {
      margin: 0; padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: #0f172a; color: #f8fafc;
      height: 100vh; display: flex; flex-direction: column; overflow: hidden;
    }
    .header {
      background: linear-gradient(135deg, #0d9488, #115e59); color: white; height: 52px;
      display: flex; align-items: center; justify-content: space-between; padding: 0 14px;
      font-size: 16px; font-weight: 600; box-shadow: 0 4px 12px rgba(0,0,0,0.3);
    }
    .header-left, .header-right { display: flex; align-items: center; gap: 10px; }
    .status-badge { font-size: 11px; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.2); }
    .cfg-btn {
      background: rgba(15,23,42,0.45); color: #fff; border: 1px solid rgba(255,255,255,0.35);
      border-radius: 8px; padding: 5px 10px; font-size: 12px; font-weight: 700; cursor: pointer;
    }
    .main {
      flex: 1; display: grid; grid-template-columns: 1.2fr 1fr 1.2fr; gap: 14px; padding: 14px;
      height: calc(100vh - 52px); max-width: 900px; margin: 0 auto; width: 100%;
    }
    .left-col, .right-col { display: flex; flex-direction: column; gap: 14px; }
    .ctrl-btn {
      flex: 1; background: #1e293b; border: 2px solid #334155; border-radius: 16px;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 6px 14px rgba(0,0,0,0.4); touch-action: none; transition: all 0.1s ease; cursor: pointer;
    }
    .ctrl-btn:active, .ctrl-btn.active {
      background: #0d9488; border-color: #14b8a6; transform: scale(0.96); box-shadow: 0 0 20px rgba(20, 184, 166, 0.6);
    }
    .ctrl-btn svg { width: 64px; height: 64px; fill: #f8fafc; }
    .center-col { display: flex; flex-direction: column; justify-content: space-between; align-items: center; padding: 6px 0; }
    .speed-box {
      width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 10px; text-align: center;
    }
    .speed-title { font-size: 12px; color: #94a3b8; text-transform: uppercase; margin-bottom: 4px; }
    .speed-val { font-size: 20px; font-weight: 700; color: #14b8a6; }
    input[type=range] { width: 100%; margin-top: 8px; accent-color: #14b8a6; height: 6px; cursor: pointer; }
    .car-circle {
      width: 88px; height: 88px; border-radius: 50%;
      background: radial-gradient(circle, #334155 30%, #1e293b 100%);
      border: 3px solid #ef4444; box-shadow: 0 4px 16px rgba(239, 68, 68, 0.3);
      display: flex; flex-direction: column; align-items: center; justify-content: center; cursor: pointer;
    }
    .car-circle:active { transform: scale(0.92); background: #ef4444; }
    .car-circle svg { width: 38px; height: 38px; fill: #f8fafc; }
    .car-circle span { font-size: 10px; font-weight: 700; color: #ef4444; margin-top: 2px; }
    .car-circle:active span { color: #fff; }
    .strobe-btn {
      width: 100%; background: #1e293b; border: 1px solid #475569; color: #f8fafc;
      border-radius: 12px; padding: 10px; font-size: 13px; font-weight: 800; cursor: pointer;
    }
    .strobe-btn.on { background: linear-gradient(90deg, #dc2626, #2563eb); border-color: #f8fafc; }
    .modal-bg {
      position: fixed; inset: 0; background: rgba(2,6,23,0.82); display: none;
      align-items: center; justify-content: center; padding: 16px; z-index: 50;
    }
    .modal-bg.open { display: flex; }
    .modal {
      width: 100%; max-width: 390px; background: #1e293b; border: 1px solid #334155;
      border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 10px; font-size: 13px;
    }
    .modal label { display: flex; flex-direction: column; gap: 4px; color: #cbd5e1; font-size: 12px; }
    .modal input, .modal select {
      background: #0f172a; color: #fff; border: 1px solid #475569; border-radius: 8px; padding: 8px; font-size: 13px;
    }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
    .btn-sec { background: #334155; color: #e2e8f0; border: none; border-radius: 8px; padding: 8px 12px; cursor: pointer; }
    .btn-pri { background: #0d9488; color: #fff; border: none; border-radius: 8px; padding: 8px 14px; font-weight: 700; cursor: pointer; }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-left">
      <span>QALQON</span>
      <span class="status-badge" id="modeBadge">DUAL</span>
    </div>
    <div class="header-right">
      <button type="button" class="cfg-btn" onclick="openCfg()">Sozlama</button>
    </div>
  </div>

  <div class="main">
    <div class="left-col">
      <div class="ctrl-btn" id="btnU" data-cmd="F">
        <svg viewBox="0 0 24 24"><path d="M12 3L4 20l8-4 8 4z"/></svg>
      </div>
      <div class="ctrl-btn" id="btnD" data-cmd="B">
        <svg viewBox="0 0 24 24"><path d="M12 21L4 4l8 4 8-4z"/></svg>
      </div>
    </div>

    <div class="center-col">
      <div class="speed-box">
        <div class="speed-title">Tezlik</div>
        <div class="speed-val"><span id="spdTxt">100</span>%</div>
        <input type="range" min="20" max="100" value="100" id="spdRange" oninput="changeSpeed(this.value)">
      </div>

      <button type="button" id="strobeBtn" class="strobe-btn" onclick="toggleStrobe()">MIGALKA</button>

      <div class="car-circle" onclick="sendCmd('S')">
        <svg viewBox="0 0 24 24">
          <path d="M18.92 6.01C18.72 5.42 18.16 5 17.5 5h-11c-.66 0-1.21.42-1.42 1.01L3 12v8c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h12v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-8l-2.08-5.99zM6.5 16c-.83 0-1.5-.67-1.5-1.5S5.67 13 6.5 13s1.5.67 1.5 1.5S7.33 16 6.5 16zm11 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zM5 11l1.5-4.5h11L19 11H5z"/>
        </svg>
        <span>STOP</span>
      </div>
    </div>

    <div class="right-col">
      <div class="ctrl-btn" id="btnL" data-cmd="L">
        <svg viewBox="0 0 24 24" style="transform: rotate(-90deg);"><path d="M12 3L4 20l8-4 8 4z"/></svg>
      </div>
      <div class="ctrl-btn" id="btnR" data-cmd="R">
        <svg viewBox="0 0 24 24" style="transform: rotate(90deg);"><path d="M12 3L4 20l8-4 8 4z"/></svg>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="cfgModal">
    <div class="modal">
      <div style="font-weight:700;color:#2dd4bf;">ESP32 Wi-Fi va Yumshoq Qo'zg'alish</div>
      <label>Ulanish rejimi:
        <select id="cfgMode">
          <option value="dual">DUAL (Pi/Router + Planshet Direct AP)</option>
          <option value="sta">Faqat Pi / Router Wi-Fi (STA)</option>
          <option value="ap">Faqat Planshet Direct AP (192.168.4.1)</option>
        </select>
      </label>
      <label>Pi / Hotspot Wi-Fi nomi (STA SSID):
        <input id="cfgStaSsid" type="text" placeholder="qalqon1">
      </label>
      <label>Pi / Hotspot paroli (o'zgarmasa bo'sh):
        <input id="cfgStaPass" type="password" placeholder="********">
      </label>
      <label>Yumshoq qo'zg'alish (Soft-Start, 1=juda sekin, 15=tez):
        <input id="cfgRampUp" type="number" min="1" max="30" value="4">
      </label>
      <div id="cfgMsg" style="font-size:11px;color:#94a3b8;"></div>
      <div class="modal-actions">
        <button type="button" class="btn-sec" onclick="closeCfg()">Yopish</button>
        <button type="button" class="btn-pri" onclick="saveCfg()">Saqlash</button>
      </div>
    </div>
  </div>

  <script>
    let heartbeatTimer = null;
    let currentCmd = 'S';

    function sendCmd(cmd) {
      currentCmd = cmd;
      fetch('/move?dir=' + cmd).catch(() => {});
    }

    function changeSpeed(val) {
      document.getElementById('spdTxt').innerText = val;
      const pwm = Math.round((val / 100) * 255);
      fetch('/speed?val=' + pwm).catch(() => {});
    }

    function refreshStrobe() {
      fetch('/status').then(r => r.json()).then(d => {
        const b = document.getElementById('strobeBtn');
        if (b) { b.classList.toggle('on', !!d.strobe); b.innerText = d.strobe ? 'MIGALKA YONIQ' : 'MIGALKA'; }
        const m = document.getElementById('modeBadge');
        if (m && d.wifi_mode) m.innerText = d.wifi_mode.toUpperCase();
      }).catch(() => {});
    }
    function toggleStrobe() {
      const on = !document.getElementById('strobeBtn').classList.contains('on');
      fetch('/move?dir=' + (on ? 'STROBE_ON' : 'STROBE_OFF')).then(refreshStrobe).catch(() => {});
    }
    setInterval(refreshStrobe, 1800);
    refreshStrobe();

    function openCfg() {
      fetch('/wifi/config').then(r => r.json()).then(d => {
        document.getElementById('cfgMode').value = d.mode || 'dual';
        document.getElementById('cfgStaSsid').value = d.sta_ssid || '';
        document.getElementById('cfgRampUp').value = d.ramp_up || 4;
        document.getElementById('cfgMsg').innerText = 'AP: ' + (d.ap_ssid || 'QALQON-DIRECT') + ' (' + (d.ap_ip || '192.168.4.1') + ') | STA IP: ' + (d.sta_ip || '-');
      }).catch(() => {});
      document.getElementById('cfgModal').classList.add('open');
    }
    function closeCfg() { document.getElementById('cfgModal').classList.remove('open'); }
    function saveCfg() {
      const p = new URLSearchParams({
        mode: document.getElementById('cfgMode').value,
        sta_ssid: document.getElementById('cfgStaSsid').value,
        ramp_up: document.getElementById('cfgRampUp').value,
        apply: '1'
      });
      const pass = document.getElementById('cfgStaPass').value;
      if (pass) p.set('sta_pass', pass);
      document.getElementById('cfgMsg').innerText = 'Saqlanmoqda...';
      fetch('/wifi/config?' + p.toString(), { method: 'POST' })
        .then(r => r.json())
        .then(() => { document.getElementById('cfgMsg').innerText = 'Saqlandi va qo\'llandi!'; setTimeout(closeCfg, 900); })
        .catch(() => { document.getElementById('cfgMsg').innerText = 'Saqlandi (tarmoq qayta ulanmoqda).'; });
    }

    function startMovement(cmd, btnElem) {
      btnElem.classList.add('active');
      sendCmd(cmd);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => { if (currentCmd !== 'S') sendCmd(currentCmd); }, 300);
    }

    function stopMovement(btnElem) {
      if (btnElem) btnElem.classList.remove('active');
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      sendCmd('S');
    }

    document.querySelectorAll('.ctrl-btn').forEach(btn => {
      const cmd = btn.getAttribute('data-cmd');
      btn.addEventListener('touchstart', (e) => { e.preventDefault(); startMovement(cmd, btn); }, {passive: false});
      btn.addEventListener('touchend', (e) => { e.preventDefault(); stopMovement(btn); }, {passive: false});
      btn.addEventListener('touchcancel', (e) => { e.preventDefault(); stopMovement(btn); }, {passive: false});
      btn.addEventListener('mousedown', () => { startMovement(cmd, btn); });
      btn.addEventListener('mouseup', () => { stopMovement(btn); });
      btn.addEventListener('mouseleave', () => { if (btn.classList.contains('active')) stopMovement(btn); });
    });

    window.addEventListener('keydown', (e) => {
      if (e.repeat || e.target.tagName === 'INPUT') return;
      if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') startMovement('F', document.getElementById('btnU'));
      else if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') startMovement('B', document.getElementById('btnD'));
      else if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') startMovement('L', document.getElementById('btnL'));
      else if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') startMovement('R', document.getElementById('btnR'));
      else if (e.key === ' ') stopMovement(null);
    });

    window.addEventListener('keyup', (e) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'W', 's', 'S', 'a', 'A', 'd', 'D'].includes(e.key)) {
        stopMovement(document.getElementById('btnU'));
        stopMovement(document.getElementById('btnD'));
        stopMovement(document.getElementById('btnL'));
        stopMovement(document.getElementById('btnR'));
      }
    });
  </script>
</body>
</html>
)rawliteral";

// ==============================================================================
// 6. WEBSERVER ROUTE HANDLERLARI (HTTP SO'ROV QABUL QILISH)
// ==============================================================================
void sendCorsHeaders() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
}

void handleRoot() {
  sendCorsHeaders();
  server.send_P(200, "text/html", index_html);
}

void handleMove() {
  sendCorsHeaders();

  if (server.hasArg("speed")) {
    int v = server.arg("speed").toInt();
    if (v == 1) tezlik = 130;
    else if (v == 2) tezlik = 190;
    else if (v == 3) tezlik = 255;
    else tezlik = constrain(v, 0, 255);
    server.send(200, "application/json", "{\"status\":\"ok\",\"speed\":" + String(tezlik) + "}");
    return;
  }

  if (server.hasArg("x") && server.hasArg("y")) {
    int jx = constrain(server.arg("x").toInt(), -100, 100);
    int jy = constrain(server.arg("y").toInt(), -100, 100);
    if (abs(jx) < 5 && abs(jy) < 5) {
      toxta();
      server.send(200, "application/json", "{\"status\":\"ok\",\"cmd\":\"S\"}");
      return;
    }

    float mag = constrain(sqrt((float)(jx * jx + jy * jy)) / 100.0f, 0.0f, 1.0f);
    int baseKuch = (int)(tezlik * mag);

    if (abs(jy) < 20 && abs(jx) > abs(jy)) {
      int yarimKuch = (baseKuch * burilishNisbati) / 100;
      if (jx < 0) joyidaChapga(yarimKuch, baseKuch);
      else joyidaOngga(baseKuch, yarimKuch);
      server.send(200, "application/json", "{\"status\":\"ok\",\"x\":" + String(jx) + ",\"y\":" + String(jy) + "}");
      return;
    }

    float turnRatio = abs(jx) / 100.0f;
    float maxKamayish = (100 - burilishNisbati) / 100.0f;
    int chapKuch = baseKuch;
    int ongKuch = baseKuch;
    if (jx < 0) chapKuch = (int)(baseKuch * (1.0f - turnRatio * maxKamayish));
    else if (jx > 0) ongKuch = (int)(baseKuch * (1.0f - turnRatio * maxKamayish));

    if (jy < -15) orqagaYur(ongKuch, chapKuch);
    else oldingaYur(chapKuch, ongKuch);
    server.send(200, "application/json", "{\"status\":\"ok\",\"x\":" + String(jx) + ",\"y\":" + String(jy) + "}");
    return;
  }

  String cmdStr = "";
  if (server.hasArg("dir")) cmdStr = server.arg("dir");
  else if (server.hasArg("c")) cmdStr = server.arg("c");

  if (cmdStr.length() > 0) {
    bool ok = matnliBuyruq(cmdStr);
    server.send(ok ? 200 : 400, "application/json",
                String("{\"status\":\"") + (ok ? "ok" : "unknown") + "\",\"cmd\":\"" + cmdStr + "\",\"strobe\":" + (migalkaYoniq ? "true" : "false") + "}");
  } else {
    server.send(400, "application/json", "{\"status\":\"error\",\"message\":\"Missing 'dir', 'c' or 'x'/'y' argument\"}");
  }
}

void handleSpeed() {
  sendCorsHeaders();
  int v = -1;
  if (server.hasArg("val")) v = server.arg("val").toInt();
  else if (server.hasArg("speed")) v = server.arg("speed").toInt();

  if (v >= 0) {
    if (v == 1) tezlik = 130;
    else if (v == 2) tezlik = 190;
    else if (v == 3) tezlik = 255;
    else tezlik = constrain(v, 0, 255);
    server.send(200, "application/json", "{\"status\":\"ok\",\"speed\":" + String(tezlik) + "}");
  } else {
    server.send(400, "application/json", "{\"status\":\"error\",\"message\":\"Missing 'val' or 'speed' argument\"}");
  }
}

void handleRamp() {
  sendCorsHeaders();
  bool changed = false;
  if (server.hasArg("up")) {
    rampUpStep = constrain(server.arg("up").toInt(), 1, 30);
    changed = true;
  }
  if (server.hasArg("down")) {
    rampDownStep = constrain(server.arg("down").toInt(), 2, 60);
    changed = true;
  }
  if (changed) saveSettings();
  server.send(200, "application/json",
              "{\"status\":\"ok\",\"ramp_up\":" + String(rampUpStep) + ",\"ramp_down\":" + String(rampDownStep) + "}");
}

void handleWifiConfig() {
  sendCorsHeaders();
  if (server.method() == HTTP_OPTIONS) {
    server.send(204);
    return;
  }

  if (server.method() == HTTP_POST) {
    if (server.hasArg("mode")) {
      String m = server.arg("mode");
      m.trim();
      m.toLowerCase();
      if (m == "dual" || m == "0") wifiMode = 0;
      else if (m == "sta" || m == "1") wifiMode = 1;
      else if (m == "ap" || m == "2") wifiMode = 2;
    }
    if (server.hasArg("sta_ssid")) staSsid = server.arg("sta_ssid");
    if (server.hasArg("sta_pass") && server.arg("sta_pass").length() > 0) staPass = server.arg("sta_pass");
    if (server.hasArg("ap_ssid") && server.arg("ap_ssid").length() > 0) apSsid = server.arg("ap_ssid");
    if (server.hasArg("ap_pass") && server.arg("ap_pass").length() >= 8) apPass = server.arg("ap_pass");
    if (server.hasArg("ramp_up")) rampUpStep = constrain(server.arg("ramp_up").toInt(), 1, 30);
    if (server.hasArg("ramp_down")) rampDownStep = constrain(server.arg("ramp_down").toInt(), 2, 60);
    saveSettings();

    String json = "{\"status\":\"ok\",\"mode\":\"" + wifiModeName() + "\",\"ramp_up\":" + String(rampUpStep) + "}";
    server.send(200, "application/json", json);

    if (server.arg("apply") == "1") {
      delay(150);
      applyWifiMode(false);
    }
    return;
  }

  String staIp = (WiFi.status() == WL_CONNECTED) ? WiFi.localIP().toString() : "";
  String apIp  = (wifiMode == 0 || wifiMode == 2) ? WiFi.softAPIP().toString() : "";
  String json = "{";
  json += "\"mode\":\"" + wifiModeName() + "\",";
  json += "\"sta_ssid\":\"" + staSsid + "\",";
  json += "\"sta_connected\":" + String(WiFi.status() == WL_CONNECTED ? "true" : "false") + ",";
  json += "\"sta_ip\":\"" + staIp + "\",";
  json += "\"ap_ssid\":\"" + apSsid + "\",";
  json += "\"ap_ip\":\"" + apIp + "\",";
  json += "\"ramp_up\":" + String(rampUpStep) + ",";
  json += "\"ramp_down\":" + String(rampDownStep);
  json += "}";
  server.send(200, "application/json", json);
}

void handleStatus() {
  sendCorsHeaders();
  bool staConn = (WiFi.status() == WL_CONNECTED);
  String staIp = staConn ? WiFi.localIP().toString() : "";
  String apIp  = (wifiMode == 0 || wifiMode == 2) ? WiFi.softAPIP().toString() : "";
  String primaryIp = staConn ? staIp : apIp;

  String json = "{";
  json += "\"status\":\"online\",";
  json += "\"moving\":" + String(harakatda ? "true" : "false") + ",";
  json += "\"speed\":" + String(tezlik) + ",";
  json += "\"strobe\":" + String(migalkaYoniq ? "true" : "false") + ",";
  json += "\"wifi_mode\":\"" + wifiModeName() + "\",";
  json += "\"sta_connected\":" + String(staConn ? "true" : "false") + ",";
  json += "\"ip\":\"" + primaryIp + "\",";
  json += "\"sta_ip\":\"" + staIp + "\",";
  json += "\"ap_ip\":\"" + apIp + "\",";
  json += "\"ap_ssid\":\"" + apSsid + "\",";
  json += "\"ap_clients\":" + String((wifiMode == 0 || wifiMode == 2) ? WiFi.softAPgetStationNum() : 0) + ",";
  json += "\"rssi\":" + String(staConn ? WiFi.RSSI() : 0) + ",";
  json += "\"ramp_up\":" + String(rampUpStep) + ",";
  json += "\"ramp_down\":" + String(rampDownStep) + ",";
  json += "\"current_l\":" + String(currentChap) + ",";
  json += "\"current_r\":" + String(currentOng) + ",";
  json += "\"current_rear\":" + String(currentOrqa);
  json += "}";
  server.send(200, "application/json", json);
}

void handleStrobe() {
  sendCorsHeaders();
  if (server.hasArg("on")) migalka(server.arg("on") == "1" || server.arg("on").equalsIgnoreCase("true"));
  else migalka(!migalkaYoniq);
  server.send(200, "application/json", String("{\"status\":\"ok\",\"strobe\":") + (migalkaYoniq ? "true" : "false") + "}");
}

void handleNotFound() {
  sendCorsHeaders();
  if (server.method() == HTTP_OPTIONS) {
    server.send(204);
    return;
  }
  server.send(404, "text/plain", "Not Found");
}

// ==============================================================================
// 7. MQTT CALLBACK VA RECONNECT (INTERNET ORQALI BOSHQARUV)
// ==============================================================================
#if ENABLE_MQTT
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String msg = "";
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];
  msg.trim();

  if (msg.startsWith("J:")) {
    int comma = msg.indexOf(',');
    if (comma > 2) {
      int jx = constrain(msg.substring(2, comma).toInt(), -100, 100);
      int jy = constrain(msg.substring(comma + 1).toInt(), -100, 100);
      if (abs(jx) < 5 && abs(jy) < 5) {
        toxta();
      } else {
        float mag = constrain(sqrt((float)(jx * jx + jy * jy)) / 100.0f, 0.0f, 1.0f);
        int baseKuch = (int)(tezlik * mag);
        if (abs(jy) < 20 && abs(jx) > abs(jy)) {
          int yarimKuch = (baseKuch * burilishNisbati) / 100;
          if (jx < 0) joyidaChapga(yarimKuch, baseKuch);
          else joyidaOngga(baseKuch, yarimKuch);
        } else {
          float turnRatio = abs(jx) / 100.0f;
          float maxKamayish = (100 - burilishNisbati) / 100.0f;
          int chapKuch = baseKuch;
          int ongKuch = baseKuch;
          if (jx < 0) chapKuch = (int)(baseKuch * (1.0f - turnRatio * maxKamayish));
          else if (jx > 0) ongKuch = (int)(baseKuch * (1.0f - turnRatio * maxKamayish));
          if (jy < -15) orqagaYur(ongKuch, chapKuch);
          else oldingaYur(chapKuch, ongKuch);
        }
      }
    }
    return;
  }

  if (msg.startsWith("V:")) {
    int v = msg.substring(2).toInt();
    tezlik = constrain(v, 0, 255);
  } else {
    matnliBuyruq(msg);
  }
}

void reconnectMQTT() {
  static unsigned long lastMqttRetry = 0;
  if (millis() - lastMqttRetry > 5000) {
    lastMqttRetry = millis();
    String clientId = "QalqonRobot-" + String(random(0xffff), HEX);
    if (mqttClient.connect(clientId.c_str())) {
      mqttClient.subscribe(mqttTopic);
    }
  }
}
#endif

// ==============================================================================
// 8. SETUP VA LOOP
// ==============================================================================
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\n\n==========================================");
  Serial.println("  QALQON - ESP32 BTS7960 DUAL + SOFT-START ");
  Serial.println("==========================================");

  pinMode(chapOldinga_RPWM, OUTPUT);
  pinMode(chapOrqaga_LPWM, OUTPUT);
  pinMode(ongOldinga_RPWM, OUTPUT);
  pinMode(ongOrqaga_LPWM, OUTPUT);
  pinMode(orqaOldinga_RPWM, OUTPUT);
  pinMode(orqaOrqaga_LPWM, OUTPUT);
  toxta();
  initMigalka();

  loadSettings();
  applyWifiMode(true);

  server.on("/", HTTP_GET, handleRoot);
  server.on("/move", HTTP_GET, handleMove);
  server.on("/cmd", HTTP_GET, handleMove);
  server.on("/speed", HTTP_GET, handleSpeed);
  server.on("/ramp", HTTP_GET, handleRamp);
  server.on("/wifi/config", HTTP_ANY, handleWifiConfig);
  server.on("/status", HTTP_GET, handleStatus);
  server.on("/strobe", HTTP_GET, handleStrobe);
  server.onNotFound(handleNotFound);

  server.begin();
  Serial.println("HTTP WebServer port 80 da ishga tushdi.");

#if ENABLE_MQTT
  mqttClient.setServer(mqttServer, mqttPort);
  mqttClient.setCallback(mqttCallback);
#endif
}

void loop() {
  // 1. UART (Raspberry Pi USB Serial) buyruqlari
  static String serialBuf = "";
  static unsigned long serialOxirgi = 0;
  while (Serial.available()) {
    char c = (char)Serial.read();
    serialOxirgi = millis();
    if (c == '\r' || c == '\n' || c == ' ') {
      if (serialBuf.length()) serialBuyruq(serialBuf);
      serialBuf = "";
      continue;
    }
    if (serialBuf.length() < 32) serialBuf += c;
  }
  if (serialBuf.length() && millis() - serialOxirgi > 25) {
    serialBuyruq(serialBuf);
    serialBuf = "";
  }

  // 2. HTTP so'rovlar (Pi va Planshet Direct AP orqali)
  server.handleClient();

  // 3. Yumshoq qo'zg'alish (Soft-Start PWM rampa)
  updateMotorRamp();

#if ENABLE_MQTT
  if (wifiMode != 2 && WiFi.status() == WL_CONNECTED) {
    if (!mqttClient.connected()) {
      reconnectMQTT();
    } else {
      mqttClient.loop();

      unsigned long telemetryInterval = harakatda ? 120 : 300;
      if (millis() - oxirgiTelemetryVaqti >= telemetryInterval) {
        oxirgiTelemetryVaqti = millis();
        char teleJson[256];
        snprintf(teleJson, sizeof(teleJson),
          "{\"status\":\"online\",\"moving\":%s,\"speed\":%d,\"strobe\":%s,\"wifi\":\"%s\"}",
          harakatda ? "true" : "false",
          tezlik,
          migalkaYoniq ? "true" : "false",
          wifiModeName().c_str()
        );
        mqttClient.publish(mqttTelemetryTopic, teleJson);
      }
    }
  }
#endif

  // 4. Failsafe: 800 ms signal kelmasa motorlarni darhol to'xtatish
  if (harakatda && (millis() - oxirgiBuyruqVaqti > TIMEOUT_MS)) {
    toxta();
  }

  // 5. Faqat harakatda bo'lmaganda va STA yoqiq bo'lsa qayta ulanish (Direct AP qotmasligi uchun)
  if (wifiMode != 2 && staSsid.length() > 0 && WiFi.status() != WL_CONNECTED && !harakatda) {
    static unsigned long lastReconnect = 0;
    if (millis() - lastReconnect > 20000) {
      lastReconnect = millis();
      WiFi.reconnect();
    }
  }
}
