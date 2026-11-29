#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
=============================================================================
🛡️ QALQON v1.0 — Raspberry Pi 4 Avtonom Patrul Roboti "Miya" (Brain Core)
Muallif: Qalqon AMR Jamoasi
Platforma: Raspberry Pi 4 (Linux) / Kompyuter / Smartfon sinovlari

Xususiyatlar:
  1. Qo'lda boshqaruv (Mecanum/Skid-steer 9 yo'nalish + tezlik 1-3)
  2. To'siqqa reaktsiya va Favqulodda Tormoz (Obstacle Interlock & Emergency Brake)
     - Oldinda to'siq bo'lsa (< 0.45m), oldinga harakat (F) qat'iy bloklanadi
     - Robot darhol tormozlaydi (S)
     - Orqaga (B), Chapga (L), O'ngga (R), Strafe (Q, E) chekinish yo'llari ochiq qoladi
  3. 360° LiDAR datchigi (STL-19P / LD19 / RPLiDAR) + Aqliy Simulyator
  4. Web-Kamera jonli MJPEG oqimi
  5. Dual-Port Web Server (8000 va 8080 portlarda parallel tinglaydi)
=============================================================================
"""

import os
import sys
import time
import json
import glob
import math
import socket
import asyncio
import threading
from typing import Optional, List, Dict, Any

try:
    import httpx
    HAS_HTTPX = True
except ImportError:
    HAS_HTTPX = False

# UTF-8 chiqishni ta'minlash (Windows cp1251 xatolarini oldini olish)
try:
    if sys.stdout and hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    if sys.stderr and hasattr(sys.stderr, 'reconfigure'):
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Response, Request
from fastapi.responses import HTMLResponse, StreamingResponse, JSONResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
import uvicorn

CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))
if CURRENT_DIR not in sys.path:
    sys.path.insert(0, CURRENT_DIR)

# Mahalliy modullar
from lidar_module import LidarModule
from camera_module import CameraModule, MultiCameraManager
from arduino_bridge import ArduinoBridge
from watchdog_daemon import QalqonWatchdogDaemon
from remote_control import RemoteControl

try:
    from yolo_obstacle_detector import obstacle_detector
except ImportError:
    obstacle_detector = None

START_TIME = time.time()

print("\n" + "="*65)
print("🛡️  QALQON v1.0 AMR — MIYA TIZIMI ISHGA TUSHMOQDA (Raspberry Pi 4)")
print("="*65)

def detect_hardware_ports():
    """
    Portlarni avtomatik aniqlash va xatoliklarni oldini olish:
    - 230400 baudda tekshirib LiDAR (STL-19P / LD19) ni aniqlash
    - 115200 baudda tekshirib ESP32 / Arduino ni aniqlash
    """
    env_lidar = os.environ.get('LIDAR_PORT')
    env_arduino = os.environ.get('ARDUINO_PORT')
    if env_lidar or env_arduino:
        return env_lidar, env_arduino

    all_ports = sorted(glob.glob("/dev/ttyUSB*") + glob.glob("/dev/ttyACM*"))
    if not all_ports:
        return None, None

    lidar_p = None
    arduino_p = None

    try:
        import serial
        # 1. Avval barcha portlarni 230400 baudda tekshirib, haqiqiy LiDAR paketlari borligini topamiz
        for p in all_ports:
            try:
                s = serial.Serial(p, 230400, timeout=0.35)
                buf = s.read(150)
                s.close()
                if len(buf) >= 47 and b'\x54\x2c' in buf:
                    lidar_p = p
                    break
            except Exception:
                pass

        # 2. LiDAR dan tashqari qolgan portlar orasidan ESP32 ni qidiramiz
        remaining = [p for p in all_ports if p != lidar_p]
        for p in remaining:
            try:
                s = serial.Serial(p, 115200, timeout=0.4)
                time.sleep(0.15)
                s.write(b"S\n")
                rx = s.read(64).decode('utf-8', errors='ignore')
                s.close()
                arduino_p = p
                break
            except Exception:
                pass

        if not arduino_p and remaining:
            arduino_p = remaining[0]

        # Agar LiDAR aniqlanmagan bo'lsa, lekin kamida 2 ta port bo'lsa:
        if not lidar_p and len(all_ports) >= 2:
            if arduino_p == all_ports[0]:
                lidar_p = all_ports[1]
            else:
                lidar_p = all_ports[0]

        # Agar faqat 1 ta port bo'lsa, uni ikkala qurilmaga ham berib yubormaslik:
        if len(all_ports) == 1:
            if lidar_p:
                arduino_p = None
            else:
                arduino_p = all_ports[0]
                lidar_p = None

    except Exception as e:
        print(f"[Port Detection] Ogohlantirish: {e}")

    return lidar_p, arduino_p

lidar_port_detected, arduino_port_detected = detect_hardware_ports()
if lidar_port_detected and arduino_port_detected and lidar_port_detected == arduino_port_detected:
    # Port to'qnashuvi bo'lmasligi uchun
    arduino_port_detected = None

if lidar_port_detected:
    print(f"[Tizim] 🛰️ Aniqlangan LiDAR Porti: {lidar_port_detected} (230400 baud)")
if arduino_port_detected:
    print(f"[Tizim] 🎮 Aniqlangan ESP32 Porti:  {arduino_port_detected} (115200 baud)")

lidar = LidarModule(port=lidar_port_detected, exclude_ports=[arduino_port_detected] if arduino_port_detected else [])
camera = MultiCameraManager()
arduino = ArduinoBridge(port=arduino_port_detected, exclude_ports=[lidar.port] if lidar.port else [])
watchdog = QalqonWatchdogDaemon(arduino_bridge=arduino, failsafe_timeout_sec=0.65)
# Masofaviy admin boshqaruvi (internet/Cloudflare Tunnel orqali). Token: QALQON_ADMIN_TOKEN muhit o'zgaruvchisi
remote = RemoteControl(arduino=arduino, watchdog=watchdog)

# Boshqaruv rejimi: faqat qo'lda boshqaruv va xavfsizlik nazorati
patrol_mode = "MANUAL"
strobe_active = False
siren_active = False
obstacle_override_distance: Optional[float] = None

app = FastAPI(title="Qalqon Brain API", version="1.0")

# Masofaviy himoya CORS dan OLDIN o'rnatiladi (CORS eng tashqi qatlam bo'lib, xato javoblariga ham sarlavha qo'shadi)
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
    """Chrome & Meta Quest 2: HTTPS dan lokal IP ga so'rovlar uchun Private Network ruxsati"""
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    response.headers["Access-Control-Allow-Origin"] = "*"
    return response

# Statik veb fayllar (React Frontend / VR / HUD)
ROOT_DIR = os.path.dirname(CURRENT_DIR)
for folder in ("assets", "images", "models", "faces", "audio"):
    fpath = os.path.join(ROOT_DIR, folder)
    if os.path.isdir(fpath):
        app.mount(f"/{folder}", StaticFiles(directory=fpath), name=folder)

for sfile in ("favicon.svg", "shield.svg", "icons.svg"):
    sf_path = os.path.join(ROOT_DIR, sfile)
    if os.path.isfile(sf_path):
        def _make_static(p=sf_path):
            return lambda: FileResponse(p)
        app.add_api_route(f"/{sfile}", _make_static(), methods=["GET"])

def get_all_local_ips():
    """Tizimdagi barcha faol IPv4 manzillarni aniqlash"""
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        primary_ip = s.getsockname()[0]
        s.close()
        ips.append(primary_ip)
    except Exception:
        pass
    
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None):
            ip = info[4][0]
            if ':' not in ip and not ip.startswith('127.') and ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    
    return ips if ips else ["127.0.0.1"]

LOCAL_IPS = get_all_local_ips()
PRIMARY_IP = LOCAL_IPS[0] if LOCAL_IPS else "127.0.0.1"

# --------------------------------------------------------------------------
# To'siqqa Reaksiya, Xavfsizlik va Avtopilot Nazorati (Safety & Autopilot Loop)
# --------------------------------------------------------------------------
def compute_gap_follow_target(scan_distances, fov_half_deg=75, min_clear_dist=0.60):
    """
    F1TENTH Reactive Gap-Follow algoritmi:
    Oldingi 150° (-75° .. +75°) LiDAR nurlaridan
    eng keng va chuqur bo'sh yo'lak (gap) markazini hisoblaydi.
    Qaytaradi: (target_angle_deg, avg_depth_m)
    """
    if not scan_distances or len(scan_distances) < 360:
        return 0, 9.9

    angles = []
    for deg in range(-fov_half_deg, fov_half_deg + 1):
        idx = (deg % 360 + 360) % 360
        d = scan_distances[idx] if idx < len(scan_distances) else 0.0
        angles.append((deg, d))

    gaps = []
    cur_gap = []
    for deg, d in angles:
        if d >= min_clear_dist:
            cur_gap.append((deg, d))
        else:
            if cur_gap:
                gaps.append(cur_gap)
                cur_gap = []
    if cur_gap:
        gaps.append(cur_gap)

    if not gaps:
        return None, 0.0

    # Eng katta va chuqur yo'lakni tanlaymiz
    best_gap = max(gaps, key=lambda g: len(g) * (sum(d for _, d in g) / len(g)))
    mid_deg = best_gap[len(best_gap) // 2][0]
    avg_depth = sum(d for _, d in best_gap) / len(best_gap)
    return mid_deg, avg_depth

def safety_supervisor_loop():
    """
    QALQON - Avtonom Xavfsizlik, To'siqlardan Qochish va Avtopilot Nazoratchisi (Supervisor)
    20 Hz chastotada (har 50 ms) ishlaydi:
       - MANUAL: To'siq nazorati (is_hazard paytida oldinga 'F' ni bloklaydi)
       - AUTONOMOUS: 360° LiDAR asosida avtonom xavfsiz patrullik
       - GAP_FOLLOW: F1TENTH reaktiv bo'sh yo'lak algoritmi
       - LANE: Sariq taktil / yo'l chizig'i bo'ylab harakat
       - SENTRY_STATIONARY: Statsionar 360° perimetr kuzatuvi
    """
    global patrol_mode
    # Gisterezis: LiDAR 0.45 m da qulflaydi, 0.55 m dan oshib, yo'l 0.5 s ochiq tursagina ochiladi. Aks holda chegarada
    # (yoki kamera aniqlashi miltillaganda) robot "yur-to'xta-yur" bo'lib titraydi: operator har 250 ms da F yuboradi,
    # nazorat esa S yuboradi. Qulf paytida F/G/I/Q/E ESP32 ga umuman o'tkazilmaydi (arduino.forward_blocked)
    blocked = False
    clear_since = 0.0
    while True:
        try:
            front_m = lidar.get_sectors()["front"]
            front_blocked = front_m <= (0.55 if blocked else 0.45)

            # YOLOv8 To'siqlar tekshiruvi (Odam, Hayvon, Beton To'siq, Ariq)
            yolo_blocked = False
            yolo_evasion = 'CLEAR'
            closest_yolo = None
            if obstacle_detector is not None:
                yolo_st = obstacle_detector.get_status()
                yolo_blocked = yolo_st.get("is_blocked", False)
                yolo_evasion = yolo_st.get("evasion", "CLEAR")
                closest_yolo = yolo_st.get("closest")

            if arduino.is_hardware:
                sonar_front = arduino.get_sonars().get("front", 99)
                is_hazard = front_blocked or yolo_blocked or (sonar_front <= 25) or arduino.obstacle_warning
            else:
                is_hazard = front_blocked or yolo_blocked or (obstacle_override_distance is not None and obstacle_override_distance <= 0.45)
                arduino.set_sim_obstacle(is_hazard)

            # Qulf holati (gisterezis + 0.5 s ochiq kutish)
            if is_hazard:
                clear_since = 0.0
                if not blocked:
                    blocked = True
                    arduino.forward_blocked = True
                    print(f"[Xavfsizlik Nazorati] To'siq (LiDAR {front_m:.2f} m{', YOLO' if yolo_blocked else ''})! Oldinga qulflandi.")
            elif blocked:
                if not clear_since:
                    clear_since = time.time()
                elif time.time() - clear_since >= 0.5:
                    blocked = False
                    arduino.forward_blocked = False
                    arduino._add_log(f"🟢 Yo'l ochildi ({front_m:.2f} m). Oldinga harakat ruxsat.")
            is_hazard = blocked

            # 1. Favqulodda to'siq tormozi (Barcha harakatlanayotgan rejimlarda)
            if is_hazard and arduino.last_cmd in ('F', 'G', 'I', 'Q', 'E'):
                arduino.send_command('S')
                if closest_yolo:
                    lbl = closest_yolo.get("label", "To'siq")
                    dist = closest_yolo.get("distance_m", 1.0)
                    arduino._add_log(f"🚨 YOLOv8 TO'SIQ: {lbl} ({dist}m)! Avtotormoz.")
                else:
                    sonar_val = arduino.get_sonars().get("front", 18) if arduino.is_hardware else 18
                    arduino._add_log(f"🚨 TAZYIQ: Oldinda to'siq ({sonar_val} sm)! Avto-tormoz ishga tushdi.")

            # 2. GAP_FOLLOW (F1TENTH bo'sh yo'lak algoritmi)
            elif patrol_mode == "GAP_FOLLOW":
                watchdog.feed_heartbeat("GAP_FOLLOW")
                if is_hazard:
                    sectors = lidar.get_sectors()
                    left_d = sectors.get("left", 0.0)
                    right_d = sectors.get("right", 0.0)
                    if left_d > right_d and left_d > 0.45:
                        arduino.send_command('L')
                    elif right_d >= left_d and right_d > 0.45:
                        arduino.send_command('R')
                    else:
                        arduino.send_command('B')
                    time.sleep(0.2)
                else:
                    target_deg, avg_depth = compute_gap_follow_target(lidar.scan_distances, fov_half_deg=75, min_clear_dist=0.60)
                    if target_deg is None or avg_depth < 0.45:
                        arduino.send_command('B')
                        time.sleep(0.25)
                    elif -18 <= target_deg <= 18:
                        arduino.send_command('F')
                    elif target_deg < -18:
                        arduino.send_command('L')
                    else:
                        arduino.send_command('R')

            # 3. AUTONOMOUS (To'liq avtonom SLAM patrullik)
            elif patrol_mode == "AUTONOMOUS":
                watchdog.feed_heartbeat("AUTONOMOUS_PATROL")
                sectors = lidar.get_sectors()
                front_d = sectors.get("front", 9.9)
                left_d = sectors.get("left", 9.9)
                right_d = sectors.get("right", 9.9)
                rear_d = sectors.get("rear", 9.9)

                if not is_hazard and front_d > 0.60:
                    arduino.send_command('F')
                else:
                    if left_d > right_d and left_d > 0.55:
                        arduino.send_command('L')
                        time.sleep(0.25)
                    elif right_d >= left_d and right_d > 0.55:
                        arduino.send_command('R')
                        time.sleep(0.25)
                    elif rear_d > 0.45:
                        arduino.send_command('B')
                        time.sleep(0.3)
                        arduino.send_command('L' if left_d >= right_d else 'R')
                        time.sleep(0.25)
                    else:
                        arduino.send_command('S')

            # 4. LANE (Sariq taktil / chiziq kuzatuvchisi)
            elif patrol_mode == "LANE":
                watchdog.feed_heartbeat("LANE_AUTOPILOT")
                if not is_hazard:
                    lane_cmd = camera.main_camera.recommended_cmd if hasattr(camera, "main_camera") else 'S'
                    if lane_cmd in ('F', 'L', 'R', 'S'):
                        arduino.send_command(lane_cmd)
                else:
                    arduino.send_command('S')

            # 5. SENTRY_STATIONARY (Statsionar kuzatuv)
            elif patrol_mode == "SENTRY_STATIONARY":
                watchdog.feed_heartbeat("SENTRY_MODE")
                if arduino.last_cmd not in ('S', 'STOP'):
                    arduino.send_command('S')

            # 6. MANUAL (Qo'lda boshqaruv)
            elif patrol_mode == "MANUAL":
                pass

        except Exception:
            pass

        time.sleep(0.08)

threading.Thread(target=safety_supervisor_loop, daemon=True).start()

# --------------------------------------------------------------------------
# Cloud MQTT Ko'prigi (GitHub Pages va Dunyo bo'ylab Masofaviy Boshqaruv)
# --------------------------------------------------------------------------
def start_mqtt_bridge():
    """GitHub Pages (https) dan keladigan buyruqlarni MQTT orqali qabul qilish"""
    try:
        import paho.mqtt.client as mqtt
    except ImportError:
        print("⚠️ [MQTT] paho-mqtt o'rnatilmagan (GitHub Pages buyruqlari uchun kerak: pip install paho-mqtt)")
        return

    broker = os.environ.get("MQTT_BROKER", "broker.hivemq.com")
    port = int(os.environ.get("MQTT_PORT", 1883))
    cmd_topic = os.environ.get("MQTT_TOPIC_CMD", "qalqon/robot/cmd")
    telemetry_topic = "qalqon/robot/telemetry"

    # MQTT Client yaratish (v2 va v1 API larini qo'llab-quvvatlaydi)
    try:
        client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION1, client_id=f"qalqon_brain_{int(time.time())}")
    except Exception:
        client = mqtt.Client(client_id=f"qalqon_brain_{int(time.time())}")

    def on_connect(c, userdata, flags, rc):
        if rc == 0:
            print(f"📡 [MQTT] HiveMQ brokerga ulandi! Obuna mavzulari: {cmd_topic}")
            c.subscribe(cmd_topic)
            c.subscribe("qalqon/robot/speed")
            c.subscribe("qalqon/robot/gateway")
        else:
            print(f"⚠️ [MQTT] Ulanish xatosi (kod {rc})")

    def on_message(c, userdata, msg):
        global patrol_mode, strobe_active
        try:
            payload = msg.payload.decode("utf-8", errors="ignore").strip()
            # print(f"📡 [MQTT BUYRUQ]: {payload} (Topic: {msg.topic})")
            if msg.topic == cmd_topic:
                if payload.startswith("MODE_"):
                    m = payload[5:].strip().upper()
                    if m in ("MANUAL", "AUTONOMOUS", "GAP_FOLLOW", "SENTRY_STATIONARY", "LANE"):
                        patrol_mode = m
                        if m in ("MANUAL", "SENTRY_STATIONARY"):
                            arduino.send_command('S')
                        arduino._add_log(f"🛡️ Patrul rejimi (MQTT): {patrol_mode}")
                elif payload.startswith("STROBE_"):
                    strobe_active = (payload == "STROBE_ON")
                    arduino.send_command(payload)
                elif payload.startswith("J:"):
                    # Analog joystik: "J:x,y"
                    parts = payload[2:].split(",")
                    if len(parts) == 2:
                        jx, jy = int(parts[0]), int(parts[1])
                        c_cmd = joystick_to_discrete(jx, jy)
                        watchdog.feed_heartbeat(f"MQTT_JOY:{c_cmd}")
                        arduino.send_command(c_cmd)
                elif payload.startswith("V:"):
                    # Tezlik / PWM
                    val = int(payload[2:])
                    spd = 3 if val > 200 else (2 if val > 150 else 1)
                    arduino.set_speed(spd)
                elif payload in ("HORN_ON", "HORN_OFF", "LIGHT_ON", "LIGHT_OFF"):
                    arduino.send_command(payload)
                else:
                    # Standart 'F', 'B', 'L', 'R', 'S', 'G', 'I', 'H', 'J', 'Q', 'E'
                    watchdog.feed_heartbeat(f"MQTT_CMD:{payload}")
                    arduino.send_command(payload)
            elif msg.topic == "qalqon/robot/speed":
                arduino.set_speed(int(payload))
        except Exception as e:
            pass

    client.on_connect = on_connect
    client.on_message = on_message

    def telemetry_publisher_loop():
        while True:
            try:
                time.sleep(1.0)
                if client.is_connected():
                    lidar_sectors = lidar.get_sectors() if hasattr(lidar, "get_sectors") else {"front": 99.0}
                    front_cm = int((lidar_sectors.get("front", 99.0)) * 100) if lidar_sectors.get("front", 99.0) < 50 else 999
                    telem = {
                        "online": True,
                        "front_cm": front_cm,
                        "is_blocked": front_cm < 45,
                        "speed": getattr(arduino, "speed", 2),
                        "uptime": int(time.time() - START_TIME)
                    }
                    if os.path.exists("/tmp/cloudflared_url.txt"):
                        try:
                            with open("/tmp/cloudflared_url.txt", "r") as gf:
                                gw_url = gf.read().strip()
                                if gw_url.startswith("http"):
                                    telem["gateway_url"] = gw_url
                                    client.publish("qalqon/robot/gateway", gw_url, retain=True)
                        except Exception:
                            pass
                    client.publish(telemetry_topic, json.dumps(telem))
            except Exception:
                pass

    try:
        client.connect_async(broker, port, keepalive=60)
        client.loop_start()
        threading.Thread(target=telemetry_publisher_loop, daemon=True).start()
    except Exception as e:
        print(f"⚠️ [MQTT] Brokerga ulanishda xatolik: {e}")

threading.Thread(target=start_mqtt_bridge, daemon=True).start()

def start_cloudflare_tunnel_bg():
    """Raspberry Pi quvvati yoqilganda (boot) Cloudflare HTTPS Tunnelni avtomatik ishga tushirish"""
    time.sleep(3.0)  # 8000-port to'liq ochilishini kutamiz
    tunnel_script = os.path.join(CURRENT_DIR, "start_tunnel.py")
    if os.path.exists(tunnel_script):
        try:
            import subprocess
            check = subprocess.run(["pgrep", "-f", "cloudflared tunnel"], capture_output=True, text=True)
            if not check.stdout.strip():
                print("🌐 [Cloudflare Tunnel] start_tunnel.py orqa fonda avtomatik ishga tushirilmoqda...")
                subprocess.Popen([sys.executable, tunnel_script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                print("🌐 [Cloudflare Tunnel] cloudflared allaqachon ishlab turibdi.")
        except Exception as e:
            print(f"⚠️ [Cloudflare Tunnel] Ishga tushirishda xatolik: {e}")

threading.Thread(target=start_cloudflare_tunnel_bg, daemon=True).start()

# MJPEG Generator
def mjpeg_frame_generator():
    while True:
        jpeg = camera.get_jpeg()
        if jpeg:
            yield (b'--frame\r\n'
                   b'Content-Type: image/jpeg\r\n'
                   + f'Content-Length: {len(jpeg)}\r\n\r\n'.encode('ascii') + jpeg + b'\r\n')
        time.sleep(0.04)

# --------------------------------------------------------------------------
# API Yo'llari (Endpoints)
# --------------------------------------------------------------------------

@app.get("/api/cameras")
def get_cameras_list():
    """Tizimdagi barcha faol web kameralar ro'yxati va holati"""
    return camera.get_cameras_list()

@app.get("/api/camera/select")
@app.post("/api/camera/select")
def select_active_camera(source: int):
    """Asosiy video oqim kamerasini almashtirish (0: Oldi, 1: Gumbaz / 360)"""
    ok = camera.select_camera(source)
    return {"status": "ok" if ok else "error", "active_source": camera.active_source}

@app.get("/api/camera/auto_discover")
@app.post("/api/camera/auto_discover")
def auto_discover_camera(password: str = ""):
    """Wi-Fi tarmog'idagi CP-159-1-WIFI (V380 Pro / iCSee) kamerasini avtomatik qidirish va ulash"""
    res = camera.auto_discover_wifi_camera(password=password)
    return res

@app.get("/video_feed/quad")
@app.get("/stream.mjpg/quad")
def video_feed_quad():
    """4 ta kameraning (Oldi, Orqa, Chap, O'ng) 2x2 birlashgan multi-kamera oqimi"""
    def generate():
        while True:
            jpeg = camera.get_quad_jpeg()
            if jpeg:
                yield (b'--frame\r\n'
                       b'Content-Type: image/jpeg\r\n'
                       + f'Content-Length: {len(jpeg)}\r\n\r\n'.encode('ascii') + jpeg + b'\r\n')
            time.sleep(0.05)
    return StreamingResponse(generate(), media_type="multipart/x-mixed-replace; boundary=frame")


@app.get("/video_feed/{cam_id}")
@app.get("/stream.mjpg/{cam_id}")
def video_feed_by_id(cam_id: int):
    """Muayyan kamera uchun jonli MJPEG oqimi (/video_feed/0, /video_feed/1)"""
    def generate():
        while True:
            jpeg = camera.get_jpeg_by_source(cam_id)
            if jpeg:
                yield (b'--frame\r\n'
                       b'Content-Type: image/jpeg\r\n'
                       + f'Content-Length: {len(jpeg)}\r\n\r\n'.encode('ascii') + jpeg + b'\r\n')
            time.sleep(0.04)
    return StreamingResponse(generate(), media_type="multipart/x-mixed-replace; boundary=frame")

@app.get("/api/hardware/test")
def test_all_hardware():
    """Barcha kameralar, LiDAR va Arduino UART aloqalarini to'liq test qilish"""
    return {
        "status": "ok",
        "cameras": camera.get_cameras_list(),
        "lidar": lidar.test_uart(),
        "arduino": arduino.test_uart(),
        "watchdog": watchdog.get_status()
    }

@app.get("/api/lidar/test_uart")
def test_lidar_uart_endpoint():
    """LiDAR UART (230400 bod) diagnostikasi"""
    return lidar.test_uart()

@app.get("/api/arduino/test_uart")
def test_arduino_uart_endpoint():
    """Arduino Uno UART (115200 bod) diagnostikasi"""
    return arduino.test_uart()

@app.get("/stream.mjpg")
@app.get("/video_feed")
def video_feed():
    """Jonli kamera oqimi"""
    return StreamingResponse(
        mjpeg_frame_generator(),
        media_type="multipart/x-mixed-replace; boundary=frame"
    )

@app.get("/cmd")
def handle_command(request: Request, c: Optional[str] = None, speed: Optional[int] = None):
    """
    Boshqaruv buyruqlari ('F', 'B', 'L', 'R', 'Q', 'E', 'S', speed=1..3)
    Agar to'siq bo'lsa, 'F' buyrug'i qabul qilinmaydi va bloklanadi!
    src: "local" (robotdagi monitor, LAN) yoki "admin" (internet orqali, token bilan)
    """
    src = getattr(request.state, "src", "local")

    if speed is not None:
        speed = remote.cap_speed(src, speed)
        arduino.set_speed(speed)
        return {"status": "ok", "speed": speed}

    if c:
        cmd_char = c.upper().strip()
        verdict = remote.pre_command(src, cmd_char)
        if verdict:
            return JSONResponse(verdict[1], status_code=verdict[0])
        sonars = arduino.get_sonars()
        lidar_sectors = lidar.get_sectors()
        is_blocked = (lidar_sectors["front"] <= 0.45) or (sonars["front"] <= 25) or arduino.obstacle_warning

        if cmd_char in ('F', 'G', 'I') and is_blocked:
            arduino._add_log(f"⚠️ '{cmd_char}' (Oldinga harakat) rad etildi: to'siq {sonars['front']} sm!")
            return {
                "status": "blocked",
                "cmd": cmd_char,
                "message": f"Oldinda to'siq bor ({sonars['front']} sm)! Faqat orqaga yoki burilish mumkin."
            }

        watchdog.feed_heartbeat(f"CMD:{cmd_char}")
        ok = arduino.send_command(cmd_char)
        remote.post_command(src, cmd_char, ok)
        return {"status": "ok" if ok else "blocked", "cmd": cmd_char, "src": src}

    return {"status": "error", "message": "Buyruq berilmadi"}

# --------------------------------------------------------------------------
# VR (Meta Quest 2) & Gamepad & Joystick Boshqaruv Endpointlari
# --------------------------------------------------------------------------
def joystick_to_discrete(x: int, y: int) -> str:
    jx = max(-100, min(100, int(round(x))))
    jy = max(-100, min(100, int(round(y))))
    if abs(jx) < 8 and abs(jy) < 8:
        return "S"
    deg = math.degrees(math.atan2(-jy, jx))
    if -112.5 <= deg < -67.5:
        return "F"
    elif -67.5 <= deg < -22.5:
        return "I"
    elif -22.5 <= deg < 22.5:
        return "R"
    elif 22.5 <= deg < 67.5:
        return "J"
    elif 67.5 <= deg < 112.5:
        return "B"
    elif 112.5 <= deg < 157.5:
        return "H"
    elif deg >= 157.5 or deg < -157.5:
        return "L"
    elif -157.5 <= deg < -112.5:
        return "G"
    return "S"

@app.post("/api/esp32/cmd")
async def esp32_cmd_post(request: Request):
    """VR Headset va WebHUD dan kelgan harakat buyruqlarini bajarish"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    cmd = str(body.get("cmd", "S")).strip().upper()
    watchdog.feed_heartbeat(f"VR_CMD:{cmd}")
    ok = arduino.send_command(cmd)
    return {"ok": True, "cmd": cmd, "status": "ok" if ok else "blocked"}

@app.post("/api/esp32/joystick")
async def esp32_joystick_post(request: Request):
    """Meta Quest 2 VR kontrollerining stik (analog joystik) harakatini boshqarish"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    x = int(body.get("x", 0))
    y = int(body.get("y", 0))
    cmd = joystick_to_discrete(x, y)
    watchdog.feed_heartbeat(f"VR_JOY:{cmd}")
    ok = arduino.send_command(cmd)
    return {"ok": True, "cmd": cmd, "x": x, "y": y, "status": "ok" if ok else "blocked"}

@app.post("/api/esp32/speed")
async def esp32_speed_post(request: Request):
    """VR dan tezlikni almashtirish (1=50%, 2=75%, 3=100%)"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    speed = int(body.get("speed", 2))
    arduino.set_speed(speed)
    return {"ok": True, "speed": speed}

@app.get("/move")
def handle_move_legacy(dir: Optional[str] = None, x: Optional[int] = None, y: Optional[int] = None):
    if x is not None or y is not None:
        cmd = joystick_to_discrete(x or 0, y or 0)
        arduino.send_command(cmd)
        return {"ok": True, "cmd": cmd}
    cmd = (dir or "S").strip().upper()
    arduino.send_command(cmd)
    return {"ok": True, "cmd": cmd}

@app.get("/api/webcam/stream")
@app.get("/api/webcam/feed")
def get_webcam_stream():
    """VR va React HUD uchun frontal veb-kamera oqimi"""
    return StreamingResponse(
        mjpeg_frame_generator(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0", "Access-Control-Allow-Origin": "*"}
    )

@app.get("/api/webcam/status")
def get_webcam_status():
    """Webcam ulanish holatini qaytaradi"""
    st = camera.get_status() if hasattr(camera, "get_status") else {}
    return JSONResponse({
        "reachable": True,
        "connected": True,
        "device": st.get("source", "/dev/video0"),
        "width": st.get("width", 640),
        "height": st.get("height", 480),
        "fps": st.get("fps", 30)
    }, headers={"Access-Control-Allow-Origin": "*"})

@app.get("/api/webcam/snapshot")
def get_webcam_snapshot():
    jpeg = None
    try:
        jpeg = camera.get_jpeg()
    except Exception:
        pass
    if not jpeg:
        return JSONResponse(status_code=503, content={"error": "Kamera kadri tayyor emas"})
    return Response(content=jpeg, media_type="image/jpeg", headers={"Access-Control-Allow-Origin": "*"})

PTZ_SERVER_URL = os.environ.get("PTZ_SERVER_URL", "http://localhost:8090")

@app.api_route("/camera/{subpath:path}", methods=["GET", "POST", "OPTIONS"])
async def proxy_ptz_camera(subpath: str, request: Request):
    """8090-portdagi CP-159-1 PTZ serverini 8000-portga birlashtirish (VR 360 va Burish uchun). Agar 8090 ishlamasa, USB kameraga fallback qiladi."""
    if request.method == "OPTIONS":
        return Response(status_code=204, headers={
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
        })

    clean_sub = subpath.strip("/")

    # 1. 8090 serverning faolligini va video oqimi borligini tekshirish
    is_ptz_available = False
    if HAS_HTTPX:
        try:
            async with httpx.AsyncClient(timeout=0.6) as test_client:
                r = await test_client.get(f"{PTZ_SERVER_URL}/camera/status")
                if r.status_code == 200:
                    vdata = r.json()
                    # Faqatgina RTSP haqiqatda ulangan va kadrlar kelayotgan bo'lsa PTZ faol deb hisoblaymiz
                    video_info = vdata.get("video", {})
                    if isinstance(video_info, dict) and video_info.get("connected"):
                        is_ptz_available = True
                    elif isinstance(video_info, bool) and video_info:
                        is_ptz_available = True
        except Exception:
            is_ptz_available = False

    # 2. Agar 8090 ishlamayotgan bo'lsa, USB veb-kamera bilan zaxiralash (Fallback)
    if not is_ptz_available:
        if clean_sub == "stream":
            return StreamingResponse(
                mjpeg_frame_generator(),
                media_type="multipart/x-mixed-replace; boundary=frame",
                headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0", "Access-Control-Allow-Origin": "*"}
            )
        elif clean_sub == "status":
            return JSONResponse({
                "reachable": True,
                "video": True,
                "ptz": False,
                "lenses": 1,
                "model": "USB Webcam Fallback",
                "t": time.time()
            }, headers={"Access-Control-Allow-Origin": "*"})
        elif clean_sub in ("ptz/move", "ptz/stop"):
            return JSONResponse({"ok": True, "status": "simulated"}, headers={"Access-Control-Allow-Origin": "*"})

    # 3. 8090 PTZ server ishlayotgan bo'lsa, haqiqiy oqimni proksi qilish
    if not HAS_HTTPX:
        return JSONResponse(status_code=503, content={"error": "httpx kutubxonasi o'rnatilmagan"})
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
        return JSONResponse(status_code=502, content={"error": f"PTZ aloqa xatosi (:8090): {e}"})

@app.get("/api/obstacle")
def set_obstacle(dist: Optional[float] = None):
    """
    LiDAR va datchiklar uchun virtual to'siq o'rnatish / olib tashlash.
    Masalan: ?dist=0.35 (35 sm li to'siq) yoki bo'sh (to'siqni tozalash).
    """
    global obstacle_override_distance
    obstacle_override_distance = dist
    lidar.set_virtual_obstacle(dist)
    if dist is not None and dist <= 0.45:
        arduino.set_sim_obstacle(True)
        if arduino.last_cmd == 'F':
            arduino.send_command('S')
        arduino._add_log(f"⚠️ To'siq simulyatsiyasi: {dist} metr masofada o'rnatildi!")
    else:
        arduino.set_sim_obstacle(False)
        arduino._add_log("🟢 To'siq olib tashlandi. Yo'l ochiq.")
    return {"status": "ok", "obstacle_distance_m": dist}

@app.get("/strobe")
def toggle_strobe(on: Optional[int] = None):
    """Politsiya stroboskopi (migalka): ESP32 dagi rele orqali yoqiladi / o'chiriladi. ?on=1 / ?on=0, bo'lmasa almashtiradi"""
    global strobe_active
    strobe_active = (not strobe_active) if on is None else bool(on)
    # ESP32 USB orqali: "STROBE_ON" / "STROBE_OFF" (ESP32 so'zni yaxlit bajaradi)
    arduino.send_command("STROBE_ON" if strobe_active else "STROBE_OFF")
    arduino._add_log(f"Stroboskop (migalka): {'YOQILDI' if strobe_active else 'O`CHIRILDI'}")
    return {"status": "ok", "strobe": strobe_active}

@app.get("/siren")
def toggle_siren():
    """Politsiya sirenasi holatini almashtirish"""
    global siren_active
    siren_active = not siren_active
    arduino._add_log(f"Sirena: {'YOQILDI' if siren_active else 'O`CHIRILDI'}")
    return {"status": "ok", "siren": siren_active}

@app.get("/api/lane/toggle")
def toggle_lane_follower():
    """Chiziq / Taktil sariq yo'lak bo'ylab avtonom harakatni yoqish / o'chirish"""
    global patrol_mode
    new_state = not camera.main_camera.auto_lane
    camera.main_camera.auto_lane = new_state
    patrol_mode = "LANE" if new_state else "MANUAL"
    if not new_state:
        arduino.send_command('S')
    arduino._add_log(f"Avto-yo'lak: {'YOQILDI (SARIQ TAKTIL)' if new_state else 'O`CHIRILDI (QO`LDA)'}")
    return {
        "status": "ok",
        "auto_lane": new_state,
        "mode": patrol_mode,
        "lane_status": camera.main_camera.lane_status,
        "deviation": camera.main_camera.lane_deviation
    }

@app.get("/api/lane/status")
def lane_status():
    """Avto-yo'lak holati va dreyf ma'lumotlari"""
    return {
        "auto_lane": camera.main_camera.auto_lane,
        "mode": patrol_mode,
        "lane_status": camera.main_camera.lane_status,
        "deviation": camera.main_camera.lane_deviation,
        "recommended_cmd": camera.main_camera.recommended_cmd,
        "line_found": camera.main_camera.line_found
    }

@app.api_route("/api/patrol/mode", methods=["GET", "POST"])
async def set_or_get_patrol_mode(request: Request, mode: Optional[str] = None):
    """
    QALQON Avtonom Patrul Rejimini o'rnatish va holatini olish:
    - MANUAL: Operator to'liq qo'lda boshqaradi (to'siq himoyasi bilan)
    - AUTONOMOUS: 360° LiDAR va datchiklar asosida to'liq avtonom SLAM patrul
    - GAP_FOLLOW: F1TENTH bo'sh yo'laklarni topib aylanib o'tuvchi avtopilot
    - SENTRY_STATIONARY: Statsionar turib 360° perimetrni nazorat qiluvchi qorovul
    - LANE: Kamera orqali sariq taktil chiziq bo'yicha harakat
    """
    global patrol_mode
    if request.method == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict) and "mode" in body:
                mode = body["mode"]
        except Exception:
            pass
    if mode:
        m = mode.upper().strip()
        if m in ("MANUAL", "AUTONOMOUS", "GAP_FOLLOW", "SENTRY_STATIONARY", "LANE"):
            patrol_mode = m
            if m == "LANE":
                if hasattr(camera, "main_camera"):
                    camera.main_camera.auto_lane = True
            else:
                if hasattr(camera, "main_camera"):
                    camera.main_camera.auto_lane = False
            if m in ("MANUAL", "SENTRY_STATIONARY"):
                arduino.send_command('S')
            arduino._add_log(f"🛡️ Patrul rejimi o'rnatildi: {patrol_mode}")
            print(f"[Avtonom Boshqaruv] Rejim o'zgartirildi -> {patrol_mode}")

    return {
        "status": "ok",
        "mode": patrol_mode,
        "is_moving": arduino.last_cmd not in ('S', 'STOP') if hasattr(arduino, "last_cmd") else False,
        "auto_lane": camera.main_camera.auto_lane if hasattr(camera, "main_camera") else False
    }

latest_tablet_gps = {}
latest_tablet_gyro = {}

@app.api_route("/api/gps", methods=["GET", "POST"])
async def api_gps_route(request: Request):
    """Planshetdan (jarvis.nspi.uz) kelgan haqiqiy GPS va Giroskop ma'lumotlarini qabul qilish / olish"""
    global latest_tablet_gps, latest_tablet_gyro
    if request.method == "POST":
        try:
            body = await request.json()
            if "gps" in body and isinstance(body["gps"], dict):
                latest_tablet_gps = body["gps"]
            if "gyro" in body and isinstance(body["gyro"], dict):
                latest_tablet_gyro = body["gyro"]
            return {"status": "ok", "gps": latest_tablet_gps, "gyro": latest_tablet_gyro}
        except Exception as e:
            return JSONResponse(status_code=400, content={"error": str(e)})
    return {"status": "ok", "gps": latest_tablet_gps, "gyro": latest_tablet_gyro}

@app.get("/api/health")
def health_check():
    """Tizim holatini tekshirish (OTA avto-yangilanish va watchdog uchun)"""
    return {
        "status": "healthy",
        "service": "qalqon_brain",
        "uptime_sec": int(time.time() - START_TIME),
        "version": "1.0.0",
        "mode": patrol_mode
    }

@app.get("/api/dispatch_alert")
def dispatch_alert(reason: str = "Favqulodda xavf signali"):
    """Navoiy viloyati IIB navbatchilik qismiga tezkor kadr va signal uzatish (TT 2-bandi)"""
    alert = camera.dispatch_alert_to_iib(reason)
    arduino._add_log(f"🚨 NAVOIY IIB DISPETCHER: {reason}")
    return {
        "status": "ok",
        "message": "Signal Navoiy viloyati IIB navbatchilik qismiga yuborildi",
        "timestamp": alert["time_str"] if alert else time.strftime('%H:%M:%S'),
        "reason": reason,
        "persons_detected": len(camera.detected_persons)
    }

@app.get("/api/alert_snapshot")
def alert_snapshot():
    """Navoiy viloyati IIB uchun favqulodda kadr tasviri (JPEG)"""
    jpeg = camera.get_latest_alert_jpeg()
    if jpeg:
        return Response(content=jpeg, media_type="image/jpeg")
    return Response(content=b"", status_code=404)

@app.get("/api/slam_map")
@app.get("/api/occupancy_grid")
def get_slam_map():
    """LDROBOT STL-19P 2D Probabilistic Occupancy Grid (TT 3-bandi, Memorandum 2.1)"""
    return lidar.get_slam_grid(grid_size=60, resolution_m=0.1)

@app.get("/api/hazard_analysis")
def get_hazard_analysis():
    """LDROBOT STL-19P 360° to'siqlar va xavfli hududlarni avtonom monitoring tahlili (Memorandum 2.5)"""
    return lidar.get_hazard_analysis()

@app.get("/api/watchdog/status")
def get_watchdog_status():
    """Raspberry Pi 4 va Arduino Serial Watchdog telemetriyasi (Memorandum 2.4-bandi)"""
    return watchdog.get_status()


@app.post("/api/stt")
async def proxy_stt(request: Request):
    """UzbekVoice.ai STT (Speech-to-Text) Proksi Endpointi (CORS cheklovisiz)"""
    auth = request.headers.get("Authorization", "")
    content_type = request.headers.get("Content-Type", "")
    body = await request.body()
    
    import urllib.request, ssl
    req = urllib.request.Request(
        "https://uzbekvoice.ai/api/v1/stt",
        data=body,
        headers={
            "Authorization": auth,
            "Content-Type": content_type
        },
        method="POST"
    )
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=30) as resp:
            data = resp.read()
            return Response(content=data, status_code=resp.status, media_type="application/json")
    except Exception as e:
        return Response(content=json.dumps({"error": str(e)}), status_code=500, media_type="application/json")


@app.post("/api/tts")
async def proxy_tts(request: Request):
    """UzbekVoice.ai TTS (Text-to-Speech) Proksi Endpointi (CORS cheklovisiz, Lola modeli)"""
    auth = request.headers.get("Authorization") or "7d1160ed-180a-4107-a1d0-5aafaa492964:4e3f03b5-9c42-4da6-9d3d-da889e63c40d"
    body_data = await request.json()
    raw_text = body_data.get("text", "")
    model = body_data.get("model", "lola")
    
    # Normalizatsiya (jar qoidalari)
    clean_text = re.sub(r"[*_#`>~\[\]()]+", " ", raw_text)
    clean_text = re.sub(r"https?://\S+", "", clean_text)
    clean_text = re.sub(r"['`’‘]", "'", clean_text).strip()
    
    payload = json.dumps({"text": clean_text, "model": model, "blocking": "true"}).encode("utf-8")
    
    import urllib.request, ssl
    req = urllib.request.Request(
        "https://uzbekvoice.ai/api/v1/tts",
        data=payload,
        headers={
            "Authorization": auth,
            "Content-Type": "application/json"
        },
        method="POST"
    )
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=30) as resp:
            data = resp.read()
            return Response(content=data, status_code=resp.status, media_type="application/json")
    except Exception as e:
        return Response(content=json.dumps({"error": str(e)}), status_code=500, media_type="application/json")


@app.post("/api/failsafe/stop")
@app.get("/api/failsafe/stop")
def trigger_failsafe_stop(reason: str = "MANUAL_PANIC"):
    """Favqulodda to'xtash va harakatni qulflash"""
    watchdog.trigger_manual_emergency_stop(reason)
    return {"status": "TRIGGERED", "reason": reason}


@app.get("/api/status")
@app.get("/api/telemetry")
def get_telemetry():
    """To'liq telemetriya JSON (Web UI, VR va mobil ilova uchun)"""
    sonars = arduino.get_sonars()
    battery = arduino.get_battery()
    lidar_sectors = lidar.get_sectors()
    lidar_pts = lidar.get_points_list(max_distance=6.0, step=2)
    cam_status = camera.get_status()
    ard_status = arduino.get_status()

    hazard = lidar.get_hazard_analysis()
    wd_status = watchdog.get_status()
    is_blocked = (lidar_sectors["front"] <= 0.45) or (sonars["front"] <= 25) or ard_status["obstacle_warning"] or hazard["emergency_stop_required"]

    min_dist = 999.0
    min_angle = None
    for pt in lidar_pts:
        d = pt.get("distance", 999.0)
        if 0.18 <= d < min_dist:
            min_dist = d
            min_angle = pt.get("angle")

    front_cm = int(lidar_sectors["front"] * 100) if lidar_sectors["front"] < 90 else 250

    gw_url = None
    try:
        if os.path.exists("/tmp/cloudflared_url.txt"):
            with open("/tmp/cloudflared_url.txt", "r") as f:
                gw_url = f.read().strip()
    except Exception:
        pass

    return {
        "time": time.time(),
        "uptime_sec": int(time.time() - START_TIME),
        "gateway_url": gw_url,
        "esp32": {
            "serial_connected": arduino.is_hardware,
            "port": arduino.port,
            "mode": "HARDWARE" if arduino.is_hardware else "SIMULATION"
        },
        "arduino": {
            "connected": arduino.is_hardware,
            "port": arduino.port
        },
        "mode": patrol_mode,
        "is_front_blocked": is_blocked,
        "hazard": hazard,
        "watchdog": wd_status,
        "strobe": strobe_active,
        "siren": siren_active,
        "gps": latest_tablet_gps,
        "gyro": latest_tablet_gyro,
        "yolo": obstacle_detector.get_status() if obstacle_detector is not None else {"is_loaded": False},
        "motion": {
            "last_cmd": ard_status["last_cmd"],
            "speed_level": ard_status["speed_level"],
            "is_moving": ard_status["last_cmd"] not in ('S', 'STOP'),
            "obstacle_warning": is_blocked
        },
        "remote": remote.status(),
        "sonars": sonars,
        "battery": battery,
        "lidar": {
            "mode": lidar.status()["mode"],
            "rate_hz": lidar.status()["rate_hz"],
            "sectors": lidar_sectors,
            "points_count": len(lidar_pts),
            "total_points": len(lidar_pts),
            "points": lidar_pts,
            "closest_obstacle": {
                "distance": round(min_dist, 2) if min_dist < 900 else None,
                "angle": min_angle
            },
            "zones": {
                "front": lidar_sectors.get("front", 5.0),
                "right": lidar_sectors.get("right", 5.0),
                "rear": lidar_sectors.get("rear", 5.0),
                "left": lidar_sectors.get("left", 5.0)
            }
        },
        "vision": {
            "fps": cam_status["fps"],
            "persons_detected": cam_status["persons_detected"]
        },
        "logs": arduino.logs[-8:]
    }

@app.get("/api/lidar")
def get_lidar_endpoint():
    """VR va tashqi dasturlar uchun LiDAR telemetriyasi"""
    return get_telemetry()["lidar"]

active_websockets = set()

@app.websocket("/ws")
async def websocket_telemetry(ws: WebSocket):
    """Ikki tomonlama WebSocket: 10Hz LiDAR va telemetriya yuboradi, VR va HUD buyruqlarini qabul qiladi"""
    if not await remote.ws_gate(ws):
        return
    await ws.accept()
    active_websockets.add(ws)

    async def sender_loop():
        while True:
            watchdog.feed_heartbeat("WEBSOCKET")
            telem = get_telemetry()
            await ws.send_json(telem)
            await asyncio.sleep(0.1)

    async def receiver_loop():
        global patrol_mode, strobe_active, siren_active, latest_tablet_gps, latest_tablet_gyro
        while True:
            try:
                data = await ws.receive_json()
                if isinstance(data, dict):
                    m_type = data.get("type", "")
                    if m_type == "patrol_mode" or "patrol_mode" in data or "mode" in data:
                        m = (data.get("mode") or data.get("patrol_mode") or "").strip().upper()
                        if m in ("MANUAL", "AUTONOMOUS", "GAP_FOLLOW", "SENTRY_STATIONARY", "LANE"):
                            patrol_mode = m
                            if m == "LANE":
                                if hasattr(camera, "main_camera"):
                                    camera.main_camera.auto_lane = True
                            else:
                                if hasattr(camera, "main_camera"):
                                    camera.main_camera.auto_lane = False
                            if m in ("MANUAL", "SENTRY_STATIONARY"):
                                arduino.send_command('S')
                            arduino._add_log(f"🛡️ Patrul rejimi (WS): {patrol_mode}")
                    elif m_type == "strobe":
                        on_val = data.get("on")
                        strobe_active = not strobe_active if on_val is None else bool(on_val)
                        arduino.send_command("STROBE_ON" if strobe_active else "STROBE_OFF")
                        arduino._add_log(f"Stroboskop (WS): {'YOQILDI' if strobe_active else 'O`CHIRILDI'}")
                    elif m_type == "siren":
                        siren_active = not siren_active
                        arduino.send_command("HORN_ON" if siren_active else "HORN_OFF")
                    elif m_type in ("tablet_telemetry", "gps", "gyro"):
                        if "gps" in data and isinstance(data["gps"], dict):
                            latest_tablet_gps = data["gps"]
                        if "gyro" in data and isinstance(data["gyro"], dict):
                            latest_tablet_gyro = data["gyro"]
                    elif m_type == "cmd" or "cmd" in data:
                        c = str(data.get("cmd", "S")).strip().upper()
                        if c in ('F', 'B', 'L', 'R', 'Q', 'E') and patrol_mode != "MANUAL":
                            patrol_mode = "MANUAL"
                            arduino._add_log("Operator qo'lda boshqaruvga o'tdi (MANUAL)")
                        arduino.send_command(c)
                    elif m_type == "joystick" or ("x" in data and "y" in data):
                        x = int(data.get("x", 0))
                        y = int(data.get("y", 0))
                        if (abs(x) > 15 or abs(y) > 15) and patrol_mode != "MANUAL":
                            patrol_mode = "MANUAL"
                            arduino._add_log("Operator qo'lda boshqaruvga o'tdi (MANUAL)")
                        c = joystick_to_discrete(x, y)
                        arduino.send_command(c)
                    elif m_type == "speed" or "speed" in data:
                        sp = int(data.get("speed", 2))
                        arduino.set_speed(sp)
            except Exception:
                break

    try:
        await asyncio.gather(sender_loop(), receiver_loop())
    except (WebSocketDisconnect, Exception):
        pass
    finally:
        active_websockets.discard(ws)


# --------------------------------------------------------------------------
# Mobil Cockpit HUD (HTML5 + CSS + JavaScript)
# --------------------------------------------------------------------------
COCKPIT_HTML = """<!DOCTYPE html>
<html lang="uz">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <title>QALQON v1.0 — Mobil Taktik Cockpit</title>
  <style>
    :root {
      --bg: #070b13;
      --card: #0d1527;
      --border: #1e293b;
      --cyan: #00e5ff;
      --emerald: #00e676;
      --red: #ff1744;
      --amber: #ffc107;
      --text: #f8fafc;
      --dim: #94a3b8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; -webkit-tap-highlight-color: transparent; }
    body {
      background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, monospace;
      padding: 8px; display: flex; flex-direction: column; align-items: center; min-height: 100vh;
    }
    .container { width: 100%; max-width: 960px; display: flex; flex-direction: column; gap: 8px; }

    /* Top Bar */
    .topbar {
      display: flex; justify-content: space-between; align-items: center; background: var(--card);
      border: 1px solid var(--border); border-radius: 10px; padding: 8px 12px;
    }
    .brand { font-size: 1rem; font-weight: 800; color: var(--cyan); letter-spacing: 0.5px; display: flex; align-items: center; gap: 6px; }
    .badge { font-size: 0.72rem; padding: 4px 8px; border-radius: 6px; font-weight: bold; background: rgba(0, 229, 255, 0.15); color: var(--cyan); border: 1px solid var(--cyan); }
    .badge.danger { background: rgba(255, 23, 68, 0.25); color: var(--red); border-color: var(--red); animation: pulse 0.7s infinite alternate; }
    .badge.ok { background: rgba(0, 230, 118, 0.15); color: var(--emerald); border-color: var(--emerald); }
    @keyframes pulse { from { opacity: 0.6; } to { opacity: 1; transform: scale(1.03); } }

    /* Alert Banner */
    .alert-banner {
      display: none; background: rgba(255, 23, 68, 0.2); border: 1.5px solid var(--red);
      color: #fff; padding: 8px 12px; border-radius: 8px; font-size: 0.82rem; font-weight: bold;
      text-align: center; letter-spacing: 0.5px;
    }
    .alert-banner.active { display: block; }

    /* Main Grid */
    .grid { display: grid; grid-template-columns: 1fr; gap: 8px; }
    @media (min-width: 768px) { .grid { grid-template-columns: 1fr 1fr; } }

    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
    .card-title { font-size: 0.8rem; font-weight: bold; color: var(--cyan); display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid rgba(255,255,255,0.06); padding-bottom: 4px; }

    /* Video Box */
    .video-box {
      width: 100%; aspect-ratio: 4/3; background: #000; border-radius: 8px; overflow: hidden; position: relative; border: 1px solid var(--border);
    }
    .video-box img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .video-overlay {
      position: absolute; bottom: 6px; left: 6px; right: 6px; display: flex; justify-content: space-between;
      background: rgba(0,0,0,0.7); padding: 4px 8px; border-radius: 6px; font-size: 0.72rem; font-family: monospace;
    }

    /* Radar Box */
    .radar-box { width: 100%; aspect-ratio: 1; max-height: 250px; background: #040711; border-radius: 8px; position: relative; display: flex; justify-content: center; align-items: center; border: 1px solid var(--border); }
    canvas#radarCanvas { width: 100%; height: 100%; }

    /* Sonar Indicators */
    .sonar-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; }
    .sonar-chip { background: #060b17; border: 1px solid var(--border); border-radius: 6px; padding: 5px; text-align: center; }
    .sonar-label { font-size: 0.62rem; color: var(--dim); }
    .sonar-val { font-size: 0.85rem; font-weight: bold; color: var(--emerald); font-family: monospace; }
    .sonar-val.danger { color: var(--red); animation: pulse 0.7s infinite alternate; }

    /* Obstacle Test Bar */
    .test-bar { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; }
    .btn-test {
      padding: 8px 4px; font-size: 0.72rem; font-weight: bold; border-radius: 6px; border: 1px solid var(--border);
      background: #141e33; color: var(--text); cursor: pointer; text-align: center;
    }
    .btn-test.active { background: #ff1744; color: #fff; border-color: #ff1744; }
    .btn-test.clear { background: #003322; color: var(--emerald); border-color: var(--emerald); }

    /* Direction Control Pad */
    .pad-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; max-width: 320px; margin: 0 auto; width: 100%; }
    .btn-key {
      background: #121c2f; color: var(--cyan); border: 1px solid #1f375b; border-radius: 10px;
      font-size: 1.25rem; font-weight: bold; aspect-ratio: 1.15; display: flex; flex-direction: column;
      align-items: center; justify-content: center; cursor: pointer; transition: 0.08s;
      touch-action: manipulation;
    }
    .btn-key:active { background: var(--cyan); color: #000; transform: scale(0.96); }
    .btn-key small { font-size: 0.62rem; color: var(--dim); margin-top: 2px; }
    .btn-key.stop { background: #55121b; border-color: var(--red); color: #fff; }
    .btn-key.stop:active { background: var(--red); color: #fff; }
    
    /* Forward button locked style */
    .btn-key.blocked {
      background: #3b1118 !important; border-color: #ff1744 !important; color: #ff6b81 !important;
      opacity: 0.6; cursor: not-allowed;
    }
    .btn-key.blocked:active { transform: none; background: #55121b !important; }

    /* Speed Bar */
    .speed-bar { display: flex; gap: 6px; width: 100%; }
    .btn-speed {
      flex: 1; padding: 7px; font-size: 0.78rem; font-weight: bold; border-radius: 6px; border: 1px solid var(--border);
      background: #141e33; color: var(--dim); cursor: pointer; text-align: center;
    }
    .btn-speed.active { background: var(--cyan); color: #000; border-color: var(--cyan); }

    /* Log Box */
    .log-box {
      background: #03050a; border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px;
      font-size: 0.68rem; font-family: monospace; height: 75px; overflow-y: auto; display: flex; flex-direction: column-reverse;
    }
    .log-line { margin-bottom: 2px; color: var(--dim); }
    .log-line.warn { color: var(--red); font-weight: bold; }
  </style>
</head>
<body>
  <div class="container">
    <!-- Topbar -->
    <div class="topbar">
      <div class="brand">
        <span>🛡️ QALQON MIYA</span>
        <span id="badgeMode" class="badge">QO'LDA</span>
      </div>
      <div style="display:flex; gap:6px; align-items:center;">
        <span id="badgeBatt" class="badge ok">12.8V (90%)</span>
        <span id="badgeObstacle" class="badge ok">YO'L OCHIQ</span>
      </div>
    </div>

    <!-- Alarm Banner -->
    <div id="alertBanner" class="alert-banner">
      🚨 DIQQAT: OLDINDA TO'SIQ BOR! OLDINGA HARAKAT QULFLANDI. ORQAGA YOKI BURILISH MUMKIN.
    </div>

    <!-- Main Grid -->
    <div class="grid">
      <!-- Left: Camera & To'siq sinovlari -->
      <div class="card">
        <div class="card-title">
          <span>📹 KAMERA (JONLI OQIM)</span>
          <span id="fpsBadge" style="font-size:0.72rem; color:var(--cyan)">-- FPS</span>
        </div>

        <!-- Kamera linzalari va Wi-Fi Avto-Ulanish paneli -->
        <div style="display:flex; gap:6px; margin-bottom:8px; flex-wrap:wrap;">
          <button class="btn-test" style="flex:1;" onclick="switchCam(0)">Linz 1 (PTZ)</button>
          <button class="btn-test" style="flex:1;" onclick="switchCam(1)">Linz 2 (PTZ)</button>
          <button class="btn-test" style="flex:1;" onclick="switchCam(2)">Linz 3 (Gumbaz)</button>
          <button class="btn-test" style="flex:1.2; background:rgba(16,185,129,0.25); border-color:#10b981; color:#34d399;" onclick="autoDiscoverWifiCamera()" id="btnAutoDisc">🔍 Wi-Fi Avto-Ulanish</button>
        </div>

        <!-- Avto-Yo'lak (Chiziq bo'ylab yurish) boshqaruv tugmasi -->
        <button id="btnLaneFollow" class="btn-test" style="width:100%; margin-bottom:8px; padding:10px; background:#1b253b; border:1px solid #ffc107; color:#ffc107; font-weight:bold; font-size:0.82rem; border-radius:8px;" onclick="toggleLaneFollow()">
          🟡 AVTO-YO'LAK (CHIZIQ BO'YLAB YURISH): O'CHIQ
        </button>

        <div class="video-box">
          <img id="streamImg" src="/stream.mjpg" alt="Video stream" />
          <div class="video-overlay">
            <span id="lastCmdBadge">BUYRUQ: TO'XTAGAN (S)</span>
            <span id="speedBadge">TEZLIK: 2</span>
          </div>
        </div>

        <!-- Sonar chip row -->
        <div class="sonar-grid">
          <div class="sonar-chip">
            <div class="sonar-label">OLD DATCHIK</div>
            <div id="sonarFront" class="sonar-val">-- sm</div>
          </div>
          <div class="sonar-chip">
            <div class="sonar-label">CHAP</div>
            <div id="sonarLeft" class="sonar-val">-- sm</div>
          </div>
          <div class="sonar-chip">
            <div class="sonar-label">O'NG</div>
            <div id="sonarRight" class="sonar-val">-- sm</div>
          </div>
          <div class="sonar-chip">
            <div class="sonar-label">ORQA</div>
            <div id="sonarRear" class="sonar-val">-- sm</div>
          </div>
        </div>

        <!-- To'siqqa Reaksiya Sinov Tugmalari -->
        <div style="font-size:0.72rem; color:var(--cyan); font-weight:bold; margin-top:2px;">
          🧪 TO'SIQQA REAKSIYA TEKSHIRISH (SIMULYATOR):
        </div>
        <div class="test-bar">
          <button id="btnObs35" class="btn-test" onclick="setVirtualObstacle(0.35)">⚠️ TO'SIQ (0.35m)</button>
          <button id="btnObs20" class="btn-test" onclick="setVirtualObstacle(0.20)">🚨 XAVF (0.20m)</button>
          <button id="btnObsClear" class="btn-test clear" onclick="setVirtualObstacle(null)">🟢 OCHISH (TOZA)</button>
        </div>
      </div>

      <!-- Right: 360° Radar & Direction Controls -->
      <div class="card">
        <div class="card-title">
          <span>📡 360° LIDAR RADAR</span>
          <span id="lidarModeBadge" style="font-size:0.72rem; color:var(--emerald)">SIMULYATOR (10 Hz)</span>
        </div>
        <div class="radar-box">
          <canvas id="radarCanvas" width="280" height="280"></canvas>
        </div>

        <!-- Speed row -->
        <div class="speed-bar">
          <button id="sp1" class="btn-speed" onclick="setSpeed(1)">1️⃣ SEKIN</button>
          <button id="sp2" class="btn-speed active" onclick="setSpeed(2)">2️⃣ O'RTA</button>
          <button id="sp3" class="btn-speed" onclick="setSpeed(3)">3️⃣ TEZ</button>
        </div>

        <!-- Mecanum & Direction Pad -->
        <div class="pad-grid">
          <button class="btn-key" onclick="sendCmd('Q')">↖️<small>STRAFE L</small></button>
          <button id="btnForward" class="btn-key" onclick="sendCmd('F')">⬆️<small>OLDINGA</small></button>
          <button class="btn-key" onclick="sendCmd('E')">↗️<small>STRAFE R</small></button>

          <button class="btn-key" onclick="sendCmd('L')">↺<small>CHAPGA</small></button>
          <button class="btn-key stop" onclick="sendCmd('S')">🛑<small>TO'XTA</small></button>
          <button class="btn-key" onclick="sendCmd('R')">↻<small>O'NGGA</small></button>

          <button class="btn-key" onclick="sendCmd('U')">🗼<small>MINORA ↑</small></button>
          <button class="btn-key" onclick="sendCmd('B')">⬇️<small>ORQAGA</small></button>
          <button class="btn-key" onclick="sendCmd('D')">🗼<small>MINORA ↓</small></button>
        </div>

        <!-- Logs -->
        <div id="logBox" class="log-box"></div>
      </div>
    </div>
  </div>

  <script>
    let ws;
    let sweepAngle = 0;
    let isBlocked = false;
    let audioCtx = null;

    // Web Audio orqali ogohlantirish ovozi (buzzer)
    function playBeep(freq = 600, duration = 0.15) {
      try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.2, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + duration);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start();
        osc.stop(audioCtx.currentTime + duration);
      } catch(e) {}
    }

    function toggleLaneFollow() {
      fetch('/api/lane/toggle')
        .then(r => r.json())
        .then(d => {
          const btn = document.getElementById('btnLaneFollow');
          if (btn) {
            if (d.auto_lane) {
              btn.style.background = '#00e676';
              btn.style.color = '#000';
              btn.style.borderColor = '#00e676';
              btn.innerHTML = "🟢 AVTO-YO'LAK: FAOL (SARIQ TAKTIL YURISH)";
              playBeep(880, 0.2);
            } else {
              btn.style.background = '#1b253b';
              btn.style.color = '#ffc107';
              btn.style.borderColor = '#ffc107';
              btn.innerHTML = "🟡 AVTO-YO'LAK (CHIZIQ BO'YLAB YURISH): O'CHIQ";
              playBeep(440, 0.15);
            }
          }
        })
        .catch(() => {});
    }

    function sendCmd(c) {
      if (c === 'F' && isBlocked) {
        playBeep(350, 0.3);
        alertBannerPulse();
        return;
      }
      fetch('/cmd?c=' + c)
        .then(r => r.json())
        .then(res => {
          if (res.status === 'blocked') {
            playBeep(350, 0.3);
            alertBannerPulse();
          }
        })
        .catch(() => {});
    }

    function setSpeed(s) {
      fetch('/cmd?speed=' + s);
      [1, 2, 3].forEach(i => {
        const el = document.getElementById('sp' + i);
        if (el) el.className = (i === s) ? 'btn-speed active' : 'btn-speed';
      });
    }

    function setVirtualObstacle(dist) {
      const url = dist !== null ? ('/api/obstacle?dist=' + dist) : '/api/obstacle';
      fetch(url);
      
      const b35 = document.getElementById('btnObs35');
      const b20 = document.getElementById('btnObs20');
      const bCl = document.getElementById('btnObsClear');
      
      b35.className = (dist === 0.35) ? 'btn-test active' : 'btn-test';
      b20.className = (dist === 0.20) ? 'btn-test active' : 'btn-test';
      bCl.className = (dist === null) ? 'btn-test clear active' : 'btn-test clear';

      if (dist !== null) {
        playBeep(700, 0.2);
      }
    }

    function alertBannerPulse() {
      const b = document.getElementById('alertBanner');
      b.style.transform = 'scale(1.05)';
      setTimeout(() => { b.style.transform = 'scale(1)'; }, 150);
    }

    // Keyboard multi-key support (To'g'ri va burilish strelkalari bir vaqtda bosilganda differensial yoy)
    const activeKeys = new Set();
    function evaluateMovement() {
      const up = activeKeys.has('KeyW') || activeKeys.has('ArrowUp');
      const down = activeKeys.has('KeyS') || activeKeys.has('ArrowDown');
      const left = activeKeys.has('KeyA') || activeKeys.has('ArrowLeft');
      const right = activeKeys.has('KeyD') || activeKeys.has('ArrowRight');

      if (up && right) sendCmd('I');
      else if (up && left) sendCmd('G');
      else if (down && right) sendCmd('J');
      else if (down && left) sendCmd('H');
      else if (up) sendCmd('F');
      else if (down) sendCmd('B');
      else if (right) sendCmd('R');
      else if (left) sendCmd('L');
      else sendCmd('S');
    }

    window.addEventListener('keydown', (e) => {
      const moveKeys = ['KeyW', 'ArrowUp', 'KeyS', 'ArrowDown', 'KeyA', 'ArrowLeft', 'KeyD', 'ArrowRight'];
      if (moveKeys.includes(e.code)) {
        e.preventDefault();
        if (!activeKeys.has(e.code)) {
          activeKeys.add(e.code);
          evaluateMovement();
        }
      } else if (e.code === 'Space') {
        e.preventDefault();
        activeKeys.clear();
        sendCmd('S');
      } else if (e.code === 'Digit1') setSpeed(1);
      else if (e.code === 'Digit2') setSpeed(2);
      else if (e.code === 'Digit3') setSpeed(3);
    });

    window.addEventListener('keyup', (e) => {
      const moveKeys = ['KeyW', 'ArrowUp', 'KeyS', 'ArrowDown', 'KeyA', 'ArrowLeft', 'KeyD', 'ArrowRight'];
      if (moveKeys.includes(e.code)) {
        e.preventDefault();
        if (activeKeys.has(e.code)) {
          activeKeys.delete(e.code);
          evaluateMovement();
        }
      }
    });

    // 360 LiDAR Radar chizish
    function drawRadar(points) {
      const cv = document.getElementById('radarCanvas');
      if (!cv) return;
      const ctx = cv.getContext('2d');
      const cx = cv.width / 2, cy = cv.height / 2;
      const maxR = cx - 12;

      ctx.fillStyle = '#040711';
      ctx.fillRect(0, 0, cv.width, cv.height);

      // Masofa halqalari (1m, 2m, 3m, 4m, 5m)
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.15)';
      ctx.lineWidth = 1;
      [1, 2, 3, 4, 5].forEach(r => {
        const rad = (r / 5.0) * maxR;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.stroke();
      });

      // Old xavfli zonani belgilash (Front danger sector 60 gradus)
      ctx.fillStyle = isBlocked ? 'rgba(255, 23, 68, 0.18)' : 'rgba(0, 230, 118, 0.05)';
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, (0.45 / 5.0) * maxR * 3, -Math.PI * 0.7, -Math.PI * 0.3);
      ctx.closePath();
      ctx.fill();

      // Sweeping laser
      sweepAngle = (sweepAngle + 0.06) % (Math.PI * 2);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, maxR, sweepAngle - 0.35, sweepAngle);
      ctx.closePath();
      ctx.fillStyle = 'rgba(0, 229, 255, 0.12)';
      ctx.fill();
      ctx.restore();

      // Markaz (Robot)
      ctx.fillStyle = isBlocked ? '#ff1744' : '#00e5ff';
      ctx.beginPath();
      ctx.arc(cx, cy, 4, 0, Math.PI * 2);
      ctx.fill();

      // LiDAR nuqtalari
      if (!points || !points.length) return;
      points.forEach(pt => {
        const rad = ((pt.angle - 90) * Math.PI) / 180.0;
        const d = Math.min(pt.distance, 5.0) / 5.0;
        const px = cx + Math.cos(rad) * (d * maxR);
        const py = cy + Math.sin(rad) * (d * maxR);

        if (pt.distance <= 0.45) ctx.fillStyle = '#ff1744';
        else if (pt.distance <= 1.2) ctx.fillStyle = '#ffc107';
        else ctx.fillStyle = '#00e676';

        ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
      });
    }

    // Telemetriya WebSocket
    function connectWS() {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);

      ws.onmessage = (ev) => {
        try {
          const d = JSON.parse(ev.data);
          updateUI(d);
        } catch(e) {}
      };

      ws.onclose = () => {
        setTimeout(connectWS, 1500);
      };
    }

    function updateUI(d) {
      isBlocked = d.is_front_blocked;

      // To'siq Banneri va Tugma blokirovkasi
      const banner = document.getElementById('alertBanner');
      const badgeObs = document.getElementById('badgeObstacle');
      const btnFwd = document.getElementById('btnForward');

      if (isBlocked) {
        banner.className = 'alert-banner active';
        badgeObs.className = 'badge danger';
        badgeObs.innerText = '🚨 TO`SIQ (BLOK)';
        btnFwd.className = 'btn-key blocked';
        btnFwd.innerHTML = '🔒<small>BLOKLANDI</small>';
      } else {
        banner.className = 'alert-banner';
        badgeObs.className = 'badge ok';
        badgeObs.innerText = 'YO`L OCHIQ';
        btnFwd.className = 'btn-key';
        btnFwd.innerHTML = '⬆️<small>OLDINGA</small>';
      }

      // Batareya
      document.getElementById('badgeBatt').innerText = `${d.battery.voltage}V (${d.battery.percentage}%)`;

      // Sonarlar
      const sf = document.getElementById('sonarFront');
      sf.innerText = `${d.sonars.front} sm`;
      sf.className = d.sonars.front <= 25 ? 'sonar-val danger' : 'sonar-val';

      document.getElementById('sonarLeft').innerText = `${d.sonars.left} sm`;
      document.getElementById('sonarRight').innerText = `${d.sonars.right} sm`;
      document.getElementById('sonarRear').innerText = `${d.sonars.rear} sm`;

      // Motion status
      document.getElementById('lastCmdBadge').innerText = `BUYRUQ: ${d.motion.last_cmd}`;
      document.getElementById('speedBadge').innerText = `TEZLIK: ${d.motion.speed_level}`;

      // Vision
      document.getElementById('fpsBadge').innerText = `${d.vision.fps} FPS`;

      // LiDAR Mode
      document.getElementById('lidarModeBadge').innerText = `${d.lidar.mode} (${d.lidar.rate_hz} Hz)`;

      // Radar
      drawRadar(d.lidar.points);

      // Jurnal
      if (d.logs && d.logs.length) {
        let html = '';
        d.logs.slice().reverse().forEach(l => {
          const isW = l.includes('🚨') || l.includes('⚠️') || l.includes('BLOK');
          html += `<div class="log-line ${isW ? 'warn':''}">${l}</div>`;
        });
        document.getElementById('logBox').innerHTML = html;
      }
    }

    function switchCam(sourceId) {
      fetch('/api/camera/select?source=' + sourceId, {method: 'POST'})
        .then(r => r.json())
        .then(d => {
          const img = document.getElementById('streamImg');
          img.src = '/stream.mjpg?t=' + Date.now();
        })
        .catch(e => console.error(e));
    }

    function autoDiscoverWifiCamera() {
      const btn = document.getElementById('btnAutoDisc');
      btn.innerText = "⏳ Qidirilmoqda...";
      btn.disabled = true;
      fetch('/api/camera/auto_discover', {method: 'POST'})
        .then(r => r.json())
        .then(d => {
          btn.disabled = false;
          if (d.status === 'ok') {
            btn.innerText = "✓ Ulandi (" + d.config.camera_ip + ")";
            const img = document.getElementById('streamImg');
            setTimeout(() => {
              img.src = '/stream.mjpg?t=' + Date.now();
            }, 1000);
          } else {
            btn.innerText = "🔍 Wi-Fi Avto-Ulanish";
            alert("Xatolik: " + (d.message || "Wi-Fi tarmoqda kamera topilmadi"));
          }
        })
        .catch(e => {
          btn.disabled = false;
          btn.innerText = "🔍 Wi-Fi Avto-Ulanish";
          alert("Tarmoq xatosi: " + e);
        });
    }

    connectWS();
  </script>
</body>
</html>
"""

@app.get("/")
@app.get("/robot")
@app.get("/operator")
def root_ui():
    """Asosiy interfeys: Agar React Frontend (Meta Quest 2 VR / HUD) mavjud bo'lsa uni ochadi, aks holda Mobile Cockpit"""
    index_file = os.path.join(ROOT_DIR, "index.html")
    if os.path.exists(index_file):
        return FileResponse(index_file)
    return HTMLResponse(content=COCKPIT_HTML)

@app.get("/cockpit", response_class=HTMLResponse)
@app.get("/legacy", response_class=HTMLResponse)
def cockpit_ui():
    """Mustaqil Mobile Cockpit HUD (AVTO-YO'LAK tugmasi bilan)"""
    return HTMLResponse(content=COCKPIT_HTML)

@app.get("/face", response_class=HTMLResponse)
def tablet_face_ui():
    """Planshet yuzi (animated eyes va SOS chaqiruvi)"""
    face_path = os.path.join(os.path.dirname(__file__), "tablet_face_server.py")
    if os.path.exists(face_path):
        with open(face_path, "r", encoding="utf-8", errors="ignore") as f:
            code = f.read()
            if 'HTML_PAGE = """' in code:
                html_part = code.split('HTML_PAGE = """')[1].split('"""')[0]
                return HTMLResponse(content=html_part)
    return HTMLResponse("<h1>Planshet yuzi topilmadi</h1>")

# --------------------------------------------------------------------------
# Serverni ishga tushirish (Dual-Port: 8000 va 8080)
# --------------------------------------------------------------------------
def free_port(port: int):
    """Portni band qilib turgan eski jarayonlarni tozalash"""
    try:
        import subprocess
        subprocess.run(["fuser", "-k", "-9", f"{port}/tcp"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass
    try:
        import subprocess
        res = subprocess.run(["lsof", "-ti", f":{port}"], capture_output=True, text=True)
        my_pid = str(os.getpid())
        for pid_str in res.stdout.strip().split():
            if pid_str and pid_str != my_pid:
                try:
                    os.kill(int(pid_str), 9)
                except Exception:
                    pass
    except Exception:
        pass

def run_server_on_port(port: int):
    free_port(port)
    time.sleep(0.3)
    for attempt in range(3):
        try:
            config = uvicorn.Config(app=app, host="0.0.0.0", port=port, log_level="warning")
            server = uvicorn.Server(config)
            server.run()
            break
        except Exception as e:
            if "98" in str(e) or "already in use" in str(e) or "Address already in use" in str(e):
                print(f"[Server] Port {port} band, tozalanmoqda (urinish {attempt+1}/3)...")
                free_port(port)
                time.sleep(1.0)
            else:
                print(f"[Server Error] Port {port} da ishga tushirib bo'lmadi: {e}")
                break

if __name__ == '__main__':
    print("\n" + "="*65)
    print("🚀 QALQON BRAIN SERVERI ISHGA TUSHTI!")
    print("="*65)
    print(f"💻 Kompyuterda ochish:   http://localhost:8000  yoki  http://localhost:8080")
    print(f"📱 Telefon/Planshetda:   http://{PRIMARY_IP}:8000")
    print(f"🥽 Meta Quest 2 VR:      http://{PRIMARY_IP}:8000/#vr")
    print(f"🌐 React Boshqaruv HUD:  http://{PRIMARY_IP}:8000/#hud")
    print(f"🕹️ Mustaqil Cockpit:     http://{PRIMARY_IP}:8000/cockpit")
    if len(LOCAL_IPS) > 1:
        print(f"📡 Boshqa IP manzillar: {', '.join(['http://' + ip + ':8000' for ip in LOCAL_IPS[1:]])}")
    print("="*65 + "\n")

    # 8080 portni alohida torda ishga tushiramiz (telefonlar uchun muqobil kirish)
    t8080 = threading.Thread(target=run_server_on_port, args=(8080,), daemon=True)
    t8080.start()

    # Asosiy 8000 port
    run_server_on_port(8000)
