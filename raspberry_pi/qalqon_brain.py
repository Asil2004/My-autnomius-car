#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QALQON — Raspberry Pi 5 Core Brain Server
Vazifalari:
  1. ESP32 BTS7960 motor & rele boshqaruvi (USB UART + HTTP + WebSocket /ws + MQTT zaxira)
  2. 3-linzali CP-159-1 PTZ Kamera (:8090) proksi (/camera/*)
  3. Watchdog Serial Failsafe (650ms ichida signal kelmasa 'S' to'xtash)
  4. Doimiy Pi 5 konfiguratsiyasi (pi_config.json / vps.env / remote.env) — 1 marta planshetdan saqlanadi
  5. Masofaviy Admin xavfsizligi (remote_control.py) & React HUD / VR static server (:8000, :8080)
"""

import os
import sys
import json
import math
import time
import glob
import socket
import asyncio
import subprocess
import threading
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

try:
    import httpx
    HAS_HTTPX = True
except ImportError:
    httpx = None
    HAS_HTTPX = False

try:
    if sys.stdout and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if sys.stderr and hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

from fastapi import FastAPI, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
import uvicorn

CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(CURRENT_DIR)
if CURRENT_DIR not in sys.path:
    sys.path.insert(0, CURRENT_DIR)

from arduino_bridge import ArduinoBridge
from watchdog_daemon import QalqonWatchdogDaemon
from remote_control import RemoteControl
try:
    from audio_player import pi_audio
except Exception:
    pi_audio = None
try:
    from usb_webcam import usb_webcam
except Exception:
    usb_webcam = None

START_TIME = time.time()
PTZ_SERVER_URL = os.environ.get("PTZ_SERVER_URL", "http://127.0.0.1:8090").rstrip("/")
PI_CONFIG_PATH = Path(CURRENT_DIR) / "pi_config.json"
VPS_ENV_PATH = Path(CURRENT_DIR) / "vps.env"
REMOTE_ENV_PATH = Path(CURRENT_DIR) / "remote.env"


def _load_env_file(path: Path):
    if not path.is_file():
        return
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k and not os.environ.get(k):
                os.environ[k] = v
    except Exception:
        pass


_load_env_file(Path("/etc/qalqon/vps.env"))
_load_env_file(Path("/etc/qalqon/remote.env"))
_load_env_file(VPS_ENV_PATH)
_load_env_file(REMOTE_ENV_PATH)


def load_pi_config() -> Dict[str, Any]:
    defaults: Dict[str, Any] = {
        "robot_id": os.environ.get("QALQON_ROBOT_ID", "QALQON-01").strip() or "QALQON-01",
        "vps_url": os.environ.get("QALQON_VPS_URL", "https://jarvis.nspi.uz").strip() or "https://jarvis.nspi.uz",
        "vps_token": os.environ.get("QALQON_ROBOT_TOKEN", "").strip(),
        "admin_token": os.environ.get("QALQON_ADMIN_TOKEN", "qalqon123").strip() or "qalqon123",
        "default_speed": int(os.environ.get("QALQON_DEFAULT_SPEED", "2") or 2),
        "remote_allowed": True,
        "remote_max_speed": int(os.environ.get("QALQON_REMOTE_MAX_SPEED", "2") or 2),
        "ptz_host": os.environ.get("PTZ_HOST", "192.168.1.100").strip() or "192.168.1.100",
    }
    if PI_CONFIG_PATH.is_file():
        try:
            saved = json.loads(PI_CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                for k in defaults:
                    if k in saved and saved[k] is not None:
                        if k == "vps_token" and not str(saved[k]).strip() and defaults["vps_token"]:
                            continue
                        defaults[k] = saved[k]
        except Exception as e:
            print(f"[Config] pi_config.json o'qishda xato: {e}")
    else:
        save_pi_config_files(defaults)
    return defaults


def _write_kv_file(path: Path, pairs: Dict[str, str]):
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        lines = [f"{k}={v}" for k, v in pairs.items()]
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    except Exception:
        pass


def save_pi_config_files(cfg: Dict[str, Any]):
    PI_CONFIG_PATH.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    vps_pairs = {
        "QALQON_VPS_URL": str(cfg.get("vps_url", "https://jarvis.nspi.uz")).strip(),
        "QALQON_ROBOT_ID": str(cfg.get("robot_id", "QALQON-01")).strip(),
        "QALQON_ROBOT_TOKEN": str(cfg.get("vps_token", "")).strip(),
    }
    remote_pairs = {
        "QALQON_ADMIN_TOKEN": str(cfg.get("admin_token", "")).strip(),
        "QALQON_REMOTE_MAX_SPEED": str(int(cfg.get("remote_max_speed", 2))),
    }
    _write_kv_file(VPS_ENV_PATH, vps_pairs)
    _write_kv_file(REMOTE_ENV_PATH, remote_pairs)
    if os.name == "posix":
        _write_kv_file(Path("/etc/qalqon/vps.env"), vps_pairs)
        _write_kv_file(Path("/etc/qalqon/remote.env"), remote_pairs)


def restart_vps_uplink_process():
    if os.name != "posix":
        return
    uplink_script = os.path.join(CURRENT_DIR, "vps_uplink.py")
    if not os.path.isfile(uplink_script):
        return
    try:
        subprocess.run(["pkill", "-f", "vps_uplink.py"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        env = os.environ.copy()
        cfg = pi_config
        env["QALQON_VPS_URL"] = str(cfg.get("vps_url", "https://jarvis.nspi.uz"))
        env["QALQON_ROBOT_ID"] = str(cfg.get("robot_id", "QALQON-01"))
        tok = str(cfg.get("vps_token") or "").strip() or env.get("QALQON_ROBOT_TOKEN", "").strip()
        if tok:
            env["QALQON_ROBOT_TOKEN"] = tok
        else:
            env.pop("QALQON_ROBOT_TOKEN", None)
        log_f = open("/tmp/uplink.log", "a", encoding="utf-8")
        subprocess.Popen([sys.executable, uplink_script], cwd=CURRENT_DIR, env=env, stdout=log_f, stderr=log_f, start_new_session=True)
        print("[Config] vps_uplink.py yangi sozlamalar bilan qayta ishga tushirildi.")
    except Exception as e:
        print(f"[Config] vps_uplink qayta ishga tushmadi: {e}")


def detect_esp32_port() -> Optional[str]:
    env_p = os.environ.get("ARDUINO_PORT")
    if env_p:
        return env_p
    ports = sorted(glob.glob("/dev/ttyACM*") + glob.glob("/dev/ttyUSB*"))
    return ports[0] if ports else None


pi_config = load_pi_config()
arduino_port_detected = detect_esp32_port()
if arduino_port_detected:
    print(f"[Tizim] ESP32 / Arduino porti: {arduino_port_detected} (115200 baud)")

arduino = ArduinoBridge(port=arduino_port_detected)
watchdog = QalqonWatchdogDaemon(arduino_bridge=arduino, failsafe_timeout_sec=0.65)
remote = RemoteControl(arduino=arduino, watchdog=watchdog)
if usb_webcam:
    usb_webcam.start()


def apply_pi_config(cfg: Dict[str, Any]):
    remote.token = str(cfg.get("admin_token", "")).strip()
    remote.allowed = bool(cfg.get("remote_allowed", True))
    remote.max_speed = max(1, min(3, int(cfg.get("remote_max_speed", 2) or 2)))
    spd = max(1, min(3, int(cfg.get("default_speed", 2) or 2)))
    arduino.set_speed(spd)


apply_pi_config(pi_config)

patrol_mode = "MANUAL"
strobe_active = False
siren_active = False
siren_tone: Optional[str] = None
latest_tablet_gps: Dict[str, Any] = {}
latest_tablet_nav: Dict[str, Any] = {}


def apply_siren(state: Optional[bool], tone: Optional[str]) -> None:
    global siren_active, siren_tone
    t_clean = str(tone).strip().upper() if tone is not None else None
    if t_clean in ("A", "B", "C", "D") and state is not False:
        siren_active = True
        siren_tone = t_clean
        if pi_audio:
            pi_audio.start_siren(t_clean)
    elif state is True:
        siren_active = True
        siren_tone = siren_tone or "A"
        if pi_audio:
            pi_audio.start_siren(siren_tone)
    elif state is False or (t_clean is not None and t_clean in ("", "OFF", "NONE", "NULL")):
        siren_active = False
        siren_tone = None
        if pi_audio:
            pi_audio.stop_siren()
    else:
        siren_active = not siren_active
        if siren_active:
            siren_tone = "A"
            if pi_audio:
                pi_audio.start_siren("A")
        else:
            siren_tone = None
            if pi_audio:
                pi_audio.stop_siren()


def get_all_local_ips():
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.append(s.getsockname()[0])
        s.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None):
            ip = info[4][0]
            if ":" not in ip and not ip.startswith("127.") and ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    return ips if ips else ["127.0.0.1"]


LOCAL_IPS = get_all_local_ips()
PRIMARY_IP = LOCAL_IPS[0]


def joystick_to_discrete(x: int, y: int) -> str:
    jx = max(-100, min(100, int(round(x))))
    jy = max(-100, min(100, int(round(y))))
    if abs(jx) < 8 and abs(jy) < 8:
        return "S"
    deg = math.degrees(math.atan2(-jy, jx))
    if -112.5 <= deg < -67.5:
        return "F"
    if -67.5 <= deg < -22.5:
        return "I"
    if -22.5 <= deg < 22.5:
        return "R"
    if 22.5 <= deg < 67.5:
        return "J"
    if 67.5 <= deg < 112.5:
        return "B"
    if 112.5 <= deg < 157.5:
        return "H"
    if deg >= 157.5 or deg < -157.5:
        return "L"
    if -157.5 <= deg < -112.5:
        return "G"
    return "S"


def start_mqtt_bridge():
    try:
        import paho.mqtt.client as mqtt
    except ImportError:
        return

    broker = os.environ.get("MQTT_BROKER", "broker.hivemq.com")
    port = int(os.environ.get("MQTT_PORT", 1883))
    cmd_topic = os.environ.get("MQTT_TOPIC_CMD", "qalqon/robot/cmd")
    radio_topic = os.environ.get("MQTT_TOPIC_RADIO", "qalqon/robot/radio")

    try:
        client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION1, client_id=f"qalqon_brain_{int(time.time())}")
    except Exception:
        client = mqtt.Client(client_id=f"qalqon_brain_{int(time.time())}")

    def on_connect(c, _u, _f, rc):
        if rc == 0:
            c.subscribe(cmd_topic)
            c.subscribe("qalqon/robot/speed")
            c.subscribe(radio_topic)
            print(f"[MQTT] Brokerga ulandi ({broker}:{port}) -> {cmd_topic}, {radio_topic}")

    def on_message(_c, _u, msg):
        global patrol_mode, strobe_active
        try:
            payload = msg.payload.decode("utf-8", errors="ignore").strip()
            if msg.topic == radio_topic:
                try:
                    data = json.loads(payload)
                except Exception:
                    return
                if isinstance(data, dict):
                    audio_b64 = str(data.get("audio", ""))
                    mime = str(data.get("mime", "audio/webm"))
                    if pi_audio and audio_b64:
                        pi_audio.play_radio(audio_b64, mime)
            elif msg.topic == cmd_topic:
                if payload.startswith("MODE_"):
                    m = payload[5:].strip().upper()
                    if m in ("MANUAL", "AUTONOMOUS", "SENTRY_STATIONARY"):
                        patrol_mode = m
                        if m in ("MANUAL", "SENTRY_STATIONARY"):
                            arduino.send_command("S")
                elif payload.startswith("STROBE_"):
                    strobe_active = payload == "STROBE_ON"
                    arduino.send_command(payload)
                elif payload in ("SIREN_A", "SIREN_B", "SIREN_C", "SIREN_D"):
                    print(f"[MQTT] {payload}")
                    apply_siren(True, payload[-1])
                elif payload == "SIREN_OFF":
                    print(f"[MQTT] {payload}")
                    apply_siren(False, None)
                elif payload.startswith("J:"):
                    parts = payload[2:].split(",")
                    if len(parts) == 2:
                        c_cmd = joystick_to_discrete(int(parts[0]), int(parts[1]))
                        watchdog.feed_heartbeat(f"MQTT_JOY:{c_cmd}")
                        arduino.send_command(c_cmd)
                elif payload.startswith("V:"):
                    val = int(payload[2:])
                    spd = 3 if val > 200 else (2 if val > 150 else 1)
                    arduino.set_speed(spd)
                elif payload in ("HORN_ON", "HORN_OFF", "LIGHT_ON", "LIGHT_OFF"):
                    arduino.send_command(payload)
                else:
                    watchdog.feed_heartbeat(f"MQTT_CMD:{payload}")
                    arduino.send_command(payload)
            elif msg.topic == "qalqon/robot/speed":
                arduino.set_speed(int(payload))
        except Exception:
            pass

    def telemetry_publisher():
        while True:
            try:
                time.sleep(2.0)
                if client.is_connected():
                    telem = {
                        "online": True,
                        "robot_id": pi_config.get("robot_id", "QALQON-01"),
                        "local_ip": PRIMARY_IP,
                        "pi_url": f"http://{PRIMARY_IP}:8000",
                        "ws_url": f"ws://{PRIMARY_IP}:8000/ws",
                        "strobe": strobe_active,
                        "siren": siren_active,
                        "siren_tone": siren_tone,
                        "uptime": int(time.time() - START_TIME),
                    }
                    client.publish("qalqon/robot/ip", PRIMARY_IP, retain=True)
                    client.publish("qalqon/robot/local_url", f"http://{PRIMARY_IP}:8000", retain=True)
                    client.publish("qalqon/robot/telemetry", json.dumps(telem))
            except Exception:
                pass

    try:
        client.on_connect = on_connect
        client.on_message = on_message
        client.connect_async(broker, port, keepalive=60)
        client.loop_start()
        threading.Thread(target=telemetry_publisher, daemon=True).start()
    except Exception as e:
        print(f"[MQTT] Ulanish xatosi: {e}")


threading.Thread(target=start_mqtt_bridge, daemon=True).start()

app = FastAPI(title="Qalqon Brain Core API", version="2.0")
remote.install(app)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def private_network_access(request: Request, call_next):
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    response.headers["Access-Control-Allow-Origin"] = "*"
    return response


for folder in ("assets", "images"):
    fpath = os.path.join(ROOT_DIR, folder)
    if os.path.isdir(fpath):
        app.mount(f"/{folder}", StaticFiles(directory=fpath), name=folder)

for sfile in ("favicon.svg", "shield.svg", "icons.svg", "controller.html"):
    sf_path = os.path.join(ROOT_DIR, sfile)
    if os.path.isfile(sf_path):
        def _make_static(p=sf_path):
            return lambda: FileResponse(p, headers={"Cache-Control": "no-cache"})
        app.add_api_route(f"/{sfile}", _make_static(), methods=["GET"])


def build_telemetry() -> Dict[str, Any]:
    wd = watchdog.get_status()
    ard = arduino.get_status()
    return {
        "status": "ONLINE",
        "robot_id": pi_config.get("robot_id", "QALQON-01"),
        "uptime_sec": round(time.time() - START_TIME, 1),
        "mode": patrol_mode,
        "strobe": strobe_active,
        "siren": siren_active,
        "siren_tone": siren_tone,
        "audio": pi_audio.get_status() if pi_audio else {"available": False},
        "webcam": usb_webcam.get_status() if usb_webcam else {"running": False, "connected": False},
        "gps": latest_tablet_gps,
        "nav": latest_tablet_nav,
        "cpu_temp_c": wd.get("cpu_temp_c"),
        "motion": {
            "last_cmd": ard.get("last_cmd", "S"),
            "speed_level": ard.get("speed_level", 2),
            "is_moving": ard.get("last_cmd") not in ("S", "STOP", None, ""),
        },
        "esp32": {
            "serial_connected": bool(ard.get("is_hardware")),
            "port": ard.get("port"),
            "last_cmd": ard.get("last_cmd", "S"),
            "speed_level": ard.get("speed_level", 2),
            "logs": arduino.logs[-8:],
        },
        "watchdog": wd,
        "remote": remote.status(),
    }


@app.get("/api/health")
def api_health():
    wd = watchdog.get_status()
    return {
        "status": "healthy",
        "uptime_sec": round(time.time() - START_TIME, 1),
        "robot_id": pi_config.get("robot_id", "QALQON-01"),
        "esp32_hardware": arduino.is_hardware,
        "watchdog": wd.get("status", "ARMED"),
    }


@app.get("/api/status")
@app.get("/api/telemetry")
def api_status():
    return build_telemetry()


@app.get("/api/arduino/test_uart")
def api_test_uart():
    return arduino.test_uart()


@app.get("/api/watchdog/status")
def api_watchdog_status():
    return watchdog.get_status()


@app.api_route("/api/failsafe/stop", methods=["GET", "POST"])
def api_failsafe_stop():
    watchdog.trigger_manual_emergency_stop("HTTP_FAILSAFE")
    return {"status": "ok", "cmd": "S"}


@app.get("/api/pi/config")
def get_pi_config_route():
    return pi_config


@app.post("/api/pi/config")
async def save_pi_config_route(request: Request):
    global pi_config
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"ok": False, "message": "Noto'g'ri JSON"})

    old_vps = (pi_config.get("vps_url"), pi_config.get("robot_id"), pi_config.get("vps_token"))
    updated = dict(pi_config)
    for key in ("robot_id", "vps_url", "vps_token", "admin_token", "ptz_host"):
        if key in body and body[key] is not None:
            updated[key] = str(body[key]).strip()
    if "default_speed" in body:
        updated["default_speed"] = max(1, min(3, int(body["default_speed"])))
    if "remote_max_speed" in body:
        updated["remote_max_speed"] = max(1, min(3, int(body["remote_max_speed"])))
    if "remote_allowed" in body:
        updated["remote_allowed"] = bool(body["remote_allowed"])

    pi_config = updated
    save_pi_config_files(pi_config)
    apply_pi_config(pi_config)

    new_vps = (pi_config.get("vps_url"), pi_config.get("robot_id"), pi_config.get("vps_token"))
    if new_vps != old_vps:
        restart_vps_uplink_process()

    arduino._add_log("Doimiy Pi 5 sozlamalari saqlandi (pi_config.json)")
    return {"ok": True, "config": pi_config}


@app.get("/cmd")
def handle_command(request: Request, c: Optional[str] = None, speed: Optional[int] = None):
    src = getattr(request.state, "src", "local")
    if speed is not None:
        spd = remote.cap_speed(src, int(speed))
        arduino.set_speed(spd)
        return {"status": "ok", "speed": spd}
    if c:
        cmd_char = c.upper().strip()
        verdict = remote.pre_command(src, cmd_char)
        if verdict:
            return JSONResponse(verdict[1], status_code=verdict[0])
        watchdog.feed_heartbeat(f"CMD:{cmd_char}")
        ok = arduino.send_command(cmd_char)
        remote.post_command(src, cmd_char, ok)
        return {"status": "ok" if ok else "blocked", "cmd": cmd_char, "src": src}
    return {"status": "error", "message": "Buyruq berilmadi"}


@app.get("/move")
def handle_move_legacy(dir: Optional[str] = None, x: Optional[int] = None, y: Optional[int] = None):
    if x is not None or y is not None:
        cmd = joystick_to_discrete(x or 0, y or 0)
        watchdog.feed_heartbeat(f"MOVE_JOY:{cmd}")
        arduino.send_command(cmd)
        return {"ok": True, "cmd": cmd}
    cmd = (dir or "S").strip().upper()
    watchdog.feed_heartbeat(f"MOVE_CMD:{cmd}")
    arduino.send_command(cmd)
    return {"ok": True, "cmd": cmd}


@app.post("/api/esp32/cmd")
async def esp32_cmd_post(request: Request):
    src = getattr(request.state, "src", "local")
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    cmd = str(body.get("cmd", "S")).strip().upper()
    verdict = remote.pre_command(src, cmd)
    if verdict:
        return JSONResponse(verdict[1], status_code=verdict[0])
    watchdog.feed_heartbeat(f"POST_CMD:{cmd}")
    ok = arduino.send_command(cmd)
    remote.post_command(src, cmd, ok)
    return {"ok": True, "cmd": cmd, "status": "ok" if ok else "blocked"}


@app.post("/api/esp32/joystick")
async def esp32_joystick_post(request: Request):
    src = getattr(request.state, "src", "local")
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    x = int(body.get("x", 0))
    y = int(body.get("y", 0))
    cmd = joystick_to_discrete(x, y)
    verdict = remote.pre_command(src, cmd)
    if verdict:
        return JSONResponse(verdict[1], status_code=verdict[0])
    watchdog.feed_heartbeat(f"JOY:{cmd}")
    ok = arduino.send_command(cmd)
    remote.post_command(src, cmd, ok)
    return {"ok": True, "cmd": cmd, "x": x, "y": y, "status": "ok" if ok else "blocked"}


@app.post("/api/esp32/speed")
async def esp32_speed_post(request: Request):
    src = getattr(request.state, "src", "local")
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    spd = remote.cap_speed(src, int(body.get("speed", 2)))
    arduino.set_speed(spd)
    return {"ok": True, "speed": spd}


@app.api_route("/strobe", methods=["GET", "POST"])
async def toggle_strobe(request: Request, on: Optional[int] = None, state: Optional[str] = None):
    global strobe_active
    target = None
    if on is not None:
        target = bool(on)
    elif state is not None:
        target = state.lower() in ("1", "true", "on")
    elif request.method == "POST":
        try:
            body = await request.json()
            if "state" in body:
                target = bool(body["state"])
            elif "on" in body:
                target = bool(body["on"])
        except Exception:
            pass
    strobe_active = (not strobe_active) if target is None else target
    arduino.send_command("STROBE_ON" if strobe_active else "STROBE_OFF")
    return {"ok": True, "strobe": strobe_active}


@app.api_route("/siren", methods=["GET", "POST"])
async def toggle_siren(request: Request, state: Optional[str] = None, tone: Optional[str] = None):
    target: Optional[bool] = None
    tone_arg: Optional[str] = tone
    if state is not None:
        target = state.lower() in ("1", "true", "on")
    if request.method == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict):
                if "state" in body and body["state"] is not None:
                    target = bool(body["state"])
                if "tone" in body:
                    tone_arg = body["tone"]
        except Exception:
            pass
    apply_siren(target, tone_arg)
    return {"ok": True, "siren": siren_active, "tone": siren_tone}


@app.post("/api/radio")
async def api_radio_play(request: Request):
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"ok": False, "message": "Noto'g'ri JSON"})
    audio = str((body or {}).get("audio", ""))
    mime = str((body or {}).get("mime", "audio/webm"))
    if not audio or len(audio) > 2_500_000:
        return JSONResponse(status_code=400, content={"ok": False, "message": "Audio bo'sh yoki juda katta"})
    ok = pi_audio.play_radio(audio, mime) if pi_audio else False
    err = None if ok else (pi_audio.get_status().get("last_error") if pi_audio else "pi_audio yo'q")
    return {"ok": ok, "error": err}


@app.get("/api/audio/status")
def api_audio_status():
    return pi_audio.get_status() if pi_audio else {"available": False}


@app.api_route("/api/audio/bt/connect", methods=["GET", "POST"])
async def api_audio_bt_connect(request: Request, name: Optional[str] = None):
    if not pi_audio:
        return JSONResponse(status_code=503, content={"ok": False, "error": "pi_audio yuklanmadi"})
    target_name = name
    if not target_name and request.method == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict) and body.get("name"):
                target_name = str(body["name"])
        except Exception:
            pass
    return pi_audio.connect_bluetooth(target_name)


@app.api_route("/api/patrol/mode", methods=["GET", "POST"])
async def api_patrol_mode(request: Request, mode: Optional[str] = None):
    global patrol_mode
    if request.method == "POST":
        target = mode
        if not target:
            try:
                body = await request.json()
                target = body.get("mode")
            except Exception:
                pass
        if target:
            m = str(target).strip().upper()
            if m in ("MANUAL", "AUTONOMOUS", "SENTRY_STATIONARY"):
                patrol_mode = m
                if m in ("MANUAL", "SENTRY_STATIONARY"):
                    arduino.send_command("S")
    return {"mode": patrol_mode}


@app.api_route("/api/gps", methods=["GET", "POST"])
async def api_gps_route(request: Request):
    global latest_tablet_gps, latest_tablet_nav
    if request.method == "POST":
        try:
            body = await request.json()
            if isinstance(body.get("gps"), dict):
                latest_tablet_gps = body["gps"]
            if isinstance(body.get("nav"), dict):
                latest_tablet_nav = body["nav"]
            return {"ok": True, "gps": latest_tablet_gps, "nav": latest_tablet_nav}
        except Exception as e:
            return JSONResponse(status_code=400, content={"error": str(e)})
    return {"gps": latest_tablet_gps, "nav": latest_tablet_nav}


@app.api_route("/camera/{subpath:path}", methods=["GET", "POST", "OPTIONS"])
async def proxy_ptz_camera(subpath: str, request: Request):
    if request.method == "OPTIONS":
        return Response(status_code=204, headers={"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type"})
    if not HAS_HTTPX:
        return JSONResponse(status_code=503, content={"error": "httpx o'rnatilmagan"})

    clean_sub = subpath.strip("/")
    qs = request.url.query
    target_url = f"{PTZ_SERVER_URL}/camera/{subpath}" + (f"?{qs}" if qs else "")

    if clean_sub == "stream":
        async def stream_proxy():
            try:
                async with httpx.AsyncClient(timeout=None) as client:
                    async with client.stream("GET", target_url) as resp:
                        async for chunk in resp.aiter_bytes(chunk_size=16384):
                            if await request.is_disconnected():
                                break
                            if chunk:
                                yield chunk
            except Exception:
                pass
        return StreamingResponse(stream_proxy(), media_type="multipart/x-mixed-replace; boundary=frame", headers={"Access-Control-Allow-Origin": "*"})

    try:
        body = await request.body() if request.method == "POST" else None
        headers = {"Content-Type": request.headers.get("content-type", "application/json")} if body else {}
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.request(request.method, target_url, content=body, headers=headers)
            return Response(content=resp.content, status_code=resp.status_code, media_type=resp.headers.get("content-type", "application/json"), headers={"Access-Control-Allow-Origin": "*"})
    except Exception as e:
        return JSONResponse(status_code=503, content={"ok": False, "error": f"PTZ server (:8090) ulanmagan: {e}"})


@app.get("/webcam/status")
def webcam_status_route():
    st = usb_webcam.get_status() if usb_webcam else {"running": False, "connected": False, "error": "usb_webcam yuklanmadi"}
    return JSONResponse(content=st, headers={"Cache-Control": "no-store", "Access-Control-Allow-Origin": "*"})


@app.get("/webcam/snapshot.jpg")
def webcam_snapshot_route():
    jpg = usb_webcam.get_latest_jpeg() if usb_webcam else None
    if not jpg:
        return JSONResponse(status_code=503, content={"error": "USB vebkamera kadri hali tayyor emas"})
    return Response(
        content=jpg,
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store, no-cache", "Access-Control-Allow-Origin": "*"},
    )


@app.get("/webcam/stream")
@app.get("/stream.mjpg")
async def webcam_stream_route(request: Request):
    if not usb_webcam:
        return JSONResponse(status_code=503, content={"error": "usb_webcam mavjud emas"})
    usb_webcam.start()
    return StreamingResponse(
        usb_webcam.stream_mjpeg(request.is_disconnected),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "X-Accel-Buffering": "no",
            "Access-Control-Allow-Origin": "*",
        },
    )


@app.websocket("/ws")
async def websocket_telemetry(ws: WebSocket):
    if not await remote.ws_gate(ws):
        return
    await ws.accept()
    src = "admin" if remote.is_remote(ws.headers, ws.client.host if ws.client else "") else "local"

    async def sender_loop():
        while True:
            watchdog.feed_heartbeat("WEBSOCKET")
            await ws.send_json(build_telemetry())
            await asyncio.sleep(0.1)

    async def receiver_loop():
        global patrol_mode, strobe_active, latest_tablet_gps, latest_tablet_nav
        while True:
            try:
                data = await ws.receive_json()
                if not isinstance(data, dict):
                    continue
                m_type = data.get("type", "")
                if m_type == "patrol_mode":
                    m = str(data.get("mode", "MANUAL")).strip().upper()
                    if m in ("MANUAL", "AUTONOMOUS", "SENTRY_STATIONARY"):
                        patrol_mode = m
                        if m in ("MANUAL", "SENTRY_STATIONARY"):
                            arduino.send_command("S")
                elif m_type == "strobe":
                    val = data.get("state", data.get("on"))
                    strobe_active = (not strobe_active) if val is None else bool(val)
                    arduino.send_command("STROBE_ON" if strobe_active else "STROBE_OFF")
                elif m_type == "siren":
                    val = data.get("state")
                    apply_siren(bool(val) if val is not None else None, data.get("tone"))
                elif m_type == "radio":
                    audio_b64 = str(data.get("audio", ""))
                    mime = str(data.get("mime", "audio/webm"))
                    if pi_audio and audio_b64:
                        pi_audio.play_radio(audio_b64, mime)
                elif m_type in ("tablet_telemetry", "gps"):
                    if isinstance(data.get("gps"), dict):
                        latest_tablet_gps = data["gps"]
                    if isinstance(data.get("nav"), dict):
                        latest_tablet_nav = data["nav"]
                elif m_type == "cmd" or "cmd" in data:
                    c = str(data.get("cmd", "S")).strip().upper()
                    if not remote.pre_command(src, c):
                        if c in ("F", "B", "L", "R", "Q", "E") and patrol_mode != "MANUAL":
                            patrol_mode = "MANUAL"
                        ok = arduino.send_command(c)
                        remote.post_command(src, c, ok)
                elif m_type == "joystick" or ("x" in data and "y" in data):
                    x = int(data.get("x", 0))
                    y = int(data.get("y", 0))
                    c = joystick_to_discrete(x, y)
                    if not remote.pre_command(src, c):
                        if (abs(x) > 15 or abs(y) > 15) and patrol_mode != "MANUAL":
                            patrol_mode = "MANUAL"
                        ok = arduino.send_command(c)
                        remote.post_command(src, c, ok)
                elif m_type == "speed" or "speed" in data:
                    spd = remote.cap_speed(src, int(data.get("speed", 2)))
                    arduino.set_speed(spd)
            except Exception as e:
                print(f"[WS] recv xato: {e}")
                break

    try:
        await asyncio.gather(sender_loop(), receiver_loop())
    except (WebSocketDisconnect, Exception):
        pass


@app.get("/")
@app.get("/robot")
@app.get("/operator")
@app.get("/hud")
def root_ui():
    index_file = os.path.join(ROOT_DIR, "index.html")
    if os.path.isfile(index_file):
        return FileResponse(index_file, headers={"Cache-Control": "no-cache"})
    return HTMLResponse("<h1>QALQON Brain Core Faol</h1><p>index.html topilmadi.</p>")


def ensure_ssl_cert() -> Tuple[Optional[str], Optional[str]]:
    """Lokal HTTPS (:8443) uchun o'z-o'zidan imzolangan SSL sertifikat yaratadi (brauzer mikrofon/Ratsiya ruxsati uchun)."""
    ssl_dir = Path(CURRENT_DIR) / "ssl"
    cert_path = ssl_dir / "qalqon.crt"
    key_path = ssl_dir / "qalqon.key"
    try:
        ssl_dir.mkdir(parents=True, exist_ok=True)
        if cert_path.is_file() and key_path.is_file():
            chk = subprocess.run(
                ["openssl", "x509", "-in", str(cert_path), "-noout", "-text"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if chk.returncode == 0 and PRIMARY_IP in (chk.stdout or ""):
                return str(cert_path), str(key_path)

        san_entries = ["DNS:localhost", "DNS:cail.local", "IP:127.0.0.1"]
        for ip in LOCAL_IPS:
            entry = f"IP:{ip}"
            if entry not in san_entries:
                san_entries.append(entry)
        subprocess.run(
            [
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-days", "3650", "-subj", "/CN=QALQON-Pi5",
                "-addext", f"subjectAltName={','.join(san_entries)}",
                "-keyout", str(key_path), "-out", str(cert_path),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
        return str(cert_path), str(key_path)
    except Exception as e:
        print(f"[SSL] Sertifikat yaratishda xato: {e}")
        return None, None


def free_port(port: int):
    if os.name != "posix":
        return
    try:
        subprocess.run(["fuser", "-k", "-9", f"{port}/tcp"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def run_server_on_port(
    port: int,
    ssl_certfile: Optional[str] = None,
    ssl_keyfile: Optional[str] = None,
):
    free_port(port)
    time.sleep(0.2)
    ssl_kwargs: Dict[str, Any] = {}
    if ssl_certfile and ssl_keyfile:
        ssl_kwargs = {"ssl_certfile": ssl_certfile, "ssl_keyfile": ssl_keyfile}
    for _ in range(3):
        try:
            config = uvicorn.Config(app=app, host="0.0.0.0", port=port, log_level="warning", **ssl_kwargs)
            uvicorn.Server(config).run()
            break
        except Exception as e:
            if "98" in str(e) or "already in use" in str(e).lower():
                free_port(port)
                time.sleep(1.0)
            else:
                print(f"[Server Error] Port {port}: {e}")
                break


if __name__ == "__main__":
    cert_file, key_file = ensure_ssl_cert()
    print("=" * 65)
    print(f"QALQON BRAIN CORE ({pi_config.get('robot_id', 'QALQON-01')}) -> http://{PRIMARY_IP}:8000")
    if cert_file and key_file:
        print(f"QALQON HTTPS (Ratsiya/Mikrofon) -> https://{PRIMARY_IP}:8443")
    print("=" * 65)
    threading.Thread(target=run_server_on_port, args=(8080,), daemon=True).start()
    if cert_file and key_file:
        threading.Thread(target=run_server_on_port, args=(8443, cert_file, key_file), daemon=True).start()
    run_server_on_port(8000)
