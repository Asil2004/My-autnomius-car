#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QALQON - Kamera va Ko'p Kamerali Kompyuter Ko'rishi Moduli (OpenCV / Multi-Camera)
Platforma: Raspberry Pi 4 / Kompyuter / Telefon sinovlari.

- Barcha USB Web-kameralar (Oldi, 360 PTZ Gumbaz, Orqa) boshqaruvi.
- Yo'lak (Lane Follower) aniqlash: avtonom boshqaruv buyruqlari ('F', 'L', 'R', 'S').
- Yuz / Odam (Piyoda) deteksiyasi va taktik kadr overlay.
- Multi-klient MJPEG oqimi (/stream.mjpg, /video_feed va /video_feed/{cam_id}).
- Kamera yoki OpenCV bo'lmaganda xavfsiz Sintetik Patrul Simulyatsiyasi.
"""

import os
import sys
import time
import math
import glob
import threading

try:
    if sys.stdout and hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    if sys.stderr and hasattr(sys.stderr, 'reconfigure'):
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

try:
    import cv2
    import numpy as np
    HAS_OPENCV = True
except ImportError:
    cv2 = None
    np = None
    HAS_OPENCV = False

try:
    from yolo_obstacle_detector import obstacle_detector
except ImportError:
    obstacle_detector = None


# Raspberry Pi 5 da /dev/video0..7 (rp1-cfe, CSI) va /dev/video19..35 (pispbe ISP, hevc) plataning o'z tugunlari:
# ulardan kadr o'qib bo'lmaydi. USB web-kamera odatda /dev/video8 va undan yuqorida bo'ladi.
_SOC_VIDEO_NAMES = ("pispbe", "rp1-cfe", "bcm2835", "hevc", "codec", "unicam", "isp", "rpivid")


def usb_video_devices() -> list:
    """Linux: haqiqiy tasvir oladigan (USB/UVC) /dev/video* raqamlari, plata tugunlarisiz. Boshqa tizimda []."""
    root = "/sys/class/video4linux"
    if not sys.platform.startswith("linux") or not os.path.isdir(root):
        return []
    found = []
    for path in glob.glob(os.path.join(root, "video*")):
        num = os.path.basename(path)[len("video"):]
        if not num.isdigit() or not os.path.exists(f"/dev/video{num}"):
            continue
        try:
            with open(os.path.join(path, "name"), "r", encoding="utf-8", errors="ignore") as f:
                name = f.read().strip().lower()
        except Exception:
            name = ""
        if any(s in name for s in _SOC_VIDEO_NAMES):
            continue
        # UVC kamera ikkita tugun ochadi: index=0 tasvir, index=1 metama'lumot (undan kadr kelmaydi)
        try:
            with open(os.path.join(path, "index"), "r") as f:
                if int(f.read().strip() or 0) != 0:
                    continue
        except Exception:
            pass
        found.append(int(num))
    return sorted(found)


def resolve_video_device(source):
    """
    Mantiqiy kamera raqami (0, 1, 2...) -> haqiqiy /dev/video raqami.
    USB kameralar topilsa: 0 = birinchi USB kamera, 1 = ikkinchisi...; yo'q bo'lsa raqam o'zgarmaydi (Pi 4, kompyuter).
    None: bunday kamera yo'q.
    """
    if not isinstance(source, int):
        return source
    devs = usb_video_devices()
    if devs:
        return devs[source] if 0 <= source < len(devs) else None
    if sys.platform.startswith("linux"):
        if os.path.exists(f"/dev/video{source}"):
            return source
        return None
    return source


class CameraModule:
    """Yagona kamera manbasini (USB/V4L2/Sintetik) boshqarish klassi"""
    def __init__(self, source=0, width: int = 640, height: int = 480, name: str = "Kamera"):
        self.source = source
        self.name = name
        self.width = width
        self.height = height
        self.running = True
        self.auto_lane = False
        
        # Holat
        self.latest_frame = None
        self.latest_jpeg = None
        self.fps = 0.0
        self.lock = threading.Lock()
        
        # Yo'l ma'lumotlari
        self.lane_deviation = 0
        self.recommended_cmd = 'S'
        self.lane_status = "YO'L QIDIRILMOQDA"
        self.line_found = False
        
        # Odam / Yuz deteksiyasi (sukut bo'yicha CPU yukini tejash uchun o'chiq, chunki Planshet buni ancha tez qiladi)
        self.detected_persons = []
        self.latest_alert = None
        self.face_cascade = None
        self.enable_face_detection = False
        
        # Kamera drayverini ochish
        self.cap = None
        self.is_synthetic = False
        self._open_capture()
        
        # Oqimni fon siklida boshlash
        self._yolo_input = None
        self._yolo_thread = None
        self.thread = threading.Thread(target=self._capture_loop, daemon=True)
        self.thread.start()

    def _init_face_detector(self):
        if not HAS_OPENCV or cv2 is None:
            return
        try:
            cascade_path = os.path.join(cv2.data.haarcascades, 'haarcascade_frontalface_default.xml')
            if os.path.exists(cascade_path):
                self.face_cascade = cv2.CascadeClassifier(cascade_path)
            else:
                self.face_cascade = None
        except Exception:
            self.face_cascade = None

    def _open_capture(self):
        if not HAS_OPENCV or cv2 is None:
            self.is_synthetic = True
            print(f"[Kamera #{self.source}] [*] OpenCV yo'q - Sintetik Test Video generatori faollashtirildi.")
            return

        try:
            # Agar manba RTSP yoki HTTP oqim bo'lsa
            if isinstance(self.source, str) and (self.source.startswith("rtsp://") or self.source.startswith("http://")):
                os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = "rtsp_transport;tcp|analyzeduration;5000000|max_delay;500000"
                self.cap = cv2.VideoCapture(self.source, cv2.CAP_FFMPEG)
                self.cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            # DirectShow (Windows) yoki V4L2 (Linux) orqali ochish
            elif sys.platform.startswith('win'):
                self.cap = cv2.VideoCapture(self.source, cv2.CAP_DSHOW)
                if not self.cap.isOpened():
                    self.cap = cv2.VideoCapture(self.source)
            else:
                dev = resolve_video_device(self.source)
                if dev is None:
                    raise RuntimeError("bunday USB kamera ulanmagan")
                if isinstance(dev, int):
                    self.cap = cv2.VideoCapture(dev, cv2.CAP_V4L2)
                    if not self.cap.isOpened():
                        self.cap = cv2.VideoCapture(dev)
                    # USB web-kameralar MJPG da yuqori FPS beradi (YUYV da 640x480 ham sekin bo'lishi mumkin)
                    try:
                        self.cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
                    except Exception:
                        pass
                    print(f"[Kamera #{self.source}] /dev/video{dev} ochilmoqda")
                else:
                    self.cap = cv2.VideoCapture(dev)

            if self.cap and self.cap.isOpened():
                self.cap.set(cv2.CAP_PROP_FRAME_WIDTH, self.width)
                self.cap.set(cv2.CAP_PROP_FRAME_HEIGHT, self.height)
                self.cap.set(cv2.CAP_PROP_FPS, 30)
                ret, frame = self.cap.read()
                if ret and frame is not None:
                    self.is_synthetic = False
                    print(f"[Kamera #{self.source}] [OK] Apparat kamera ulandi: '{self.name}' ({self.width}x{self.height})")
                    return
        except Exception as e:
            print(f"[Kamera #{self.source}] [!] Ochishda xatolik: {e}")

        self.is_synthetic = True
        print(f"[Kamera #{self.source}] [*] '{self.name}' uchun Sintetik Test Video FAOL.")

    def _generate_synthetic_frame(self, t: float):
        """Kamera bo'lmaganda taktik patrul yo'lak simulyatsiyasini chizadi"""
        h, w = self.height, self.width
        if not HAS_OPENCV or np is None:
            return None

        frame = np.zeros((h, w, 3), dtype=np.uint8)
        for y in range(h):
            ratio = y / h
            frame[y, :] = (int(10 + ratio * 20), int(15 + ratio * 25), int(25 + ratio * 35))
            
        center_x = w // 2 + int(math.sin(t * 0.8) * 60)
        road_w_top = 40
        road_w_bot = 420
        
        pts = np.array([
            [center_x - road_w_top // 2, int(h * 0.55)],
            [center_x + road_w_top // 2, int(h * 0.55)],
            [w // 2 + road_w_bot // 2, h],
            [w // 2 - road_w_bot // 2, h]
        ], np.int32)
        cv2.fillPoly(frame, [pts], (35, 40, 50))
        
        dash_offset = int((t * 120) % 60)
        for y in range(int(h * 0.55), h, 40):
            yy = y + dash_offset
            if yy < h - 10:
                p_ratio = (yy - int(h * 0.55)) / (h * 0.45)
                cx_cur = int((center_x * (1 - p_ratio)) + ((w // 2) * p_ratio))
                thick = max(2, int(p_ratio * 8))
                cv2.line(frame, (cx_cur, yy), (cx_cur, min(h - 1, yy + 20)), (255, 255, 255), thick)

        return frame

    def _process_lane(self, frame):
        if not HAS_OPENCV or cv2 is None or frame is None:
            return frame
        h, w = frame.shape[:2]
        roi_top = int(h * 0.45) # Pastki 55% ni tahlil qilish
        roi = frame[roi_top:h, 0:w]
        roi_h = roi.shape[0]

        # 1. Rang bo'yicha tahlil (HSV): Sariq taktil yo'lak (ko'zi ojizlar yo'lagi) uchun
        hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)
        
        # Sariq rang (QULAY MAKON taktil plitka)
        lower_yellow = np.array([14, 50, 60])
        upper_yellow = np.array([38, 255, 255])
        mask_yellow = cv2.inRange(hsv, lower_yellow, upper_yellow)

        # Agar sariq piksellar yetarli bo'lsa sariq maskani ishlatamiz, aks holda umumiy kontrast (oq/qora)
        yellow_count = cv2.countNonZero(mask_yellow)
        if yellow_count > 250:
            mask = mask_yellow
            self.lane_color = "SARIQ TAKTIL"
        else:
            gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
            blur = cv2.GaussianBlur(gray, (5, 5), 0)
            mask = cv2.Canny(blur, 50, 150)
            self.lane_color = "STANDART"

        # T-chorraha va gorizontal yo'laklarni filtrlash uchun eng yaqin pastki qismga ko'proq og'irlik beramiz
        near_roi = mask[int(roi_h * 0.3):roi_h, :]
        M = cv2.moments(near_roi)
        frame_center = w // 2
        deviation = 0

        if M["m00"] > 300:
            cx = int(M["m10"] / M["m00"])
            cy = int(M["m01"] / M["m00"]) + int(roi_h * 0.3) + roi_top
            deviation = cx - frame_center
            self.line_found = True

            # Vizual ko'rsatkichlar (Yashil yo'nalish chizig'i va nishon)
            cv2.circle(frame, (cx, cy), 10, (0, 255, 0), -1)
            cv2.circle(frame, (cx, cy), 14, (0, 229, 255), 2)
            cv2.line(frame, (frame_center, h), (cx, cy), (0, 255, 0), 3)

            # Rul burchagi chegaralari (Deadband: +-35px)
            if deviation < -35:
                direction = "CHAPGA (L)"
                cmd = 'L'
            elif deviation > 35:
                direction = "O'NGGA (R)"
                cmd = 'R'
            else:
                direction = "TO'G'RI (F)"
                cmd = 'F'
        else:
            direction = "YO'L QIDIRILMOQDA"
            cmd = 'S'
            self.line_found = False

        self.lane_deviation = deviation
        self.recommended_cmd = cmd
        self.lane_status = direction

        # Vizual ma'lumot kadrga yoziladi
        status_color = (0, 255, 0) if cmd == 'F' else ((0, 229, 255) if cmd in ('L', 'R') else (0, 0, 255))
        cv2.putText(frame, f"YO'L: {direction} (og'ish: {deviation:+d}px)", (15, h - 25),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.55, status_color, 2)
        return frame

    def _process_faces(self, frame):
        if not HAS_OPENCV or cv2 is None or self.face_cascade is None or frame is None:
            return frame

        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        faces = self.face_cascade.detectMultiScale(gray, scaleFactor=1.2, minNeighbors=4, minSize=(30, 30))
        
        detected = []
        for (x, y, fw, fh) in faces:
            detected.append({
                "label": "Odam (Piyoda)",
                "confidence": 0.92,
                "box": {"x": int(x), "y": int(y), "w": int(fw), "h": int(fh)}
            })
            cv2.rectangle(frame, (x, y), (x + fw, y + fh), (0, 230, 118), 2)
            cv2.putText(frame, "ODAM (PIYODA) 92%", (x, max(20, y - 8)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 230, 118), 2)

        self.detected_persons = detected
        return frame

    def _draw_hud_overlays(self, frame):
        if not HAS_OPENCV or cv2 is None or frame is None:
            return frame
        h, w = frame.shape[:2]
        cx, cy = w // 2, h // 2
        cv2.drawMarker(frame, (cx, cy), (0, 229, 255), cv2.MARKER_CROSS, 20, 1)
        
        mode_str = "AVTO-YO'L" if self.auto_lane else "QO'LDA"
        mode_color = (0, 255, 0) if self.auto_lane else (0, 229, 255)
        
        cam_label = f"[{self.source}] {self.name.upper()}"
        cv2.putText(frame, cam_label, (15, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 255), 2)
        cv2.putText(frame, f"REJIM: {mode_str}", (15, 48), cv2.FONT_HERSHEY_SIMPLEX, 0.55, mode_color, 2)
        cv2.putText(frame, f"FPS: {self.fps:.1f}", (w - 110, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 229, 255), 1)
        return frame

    def _ensure_yolo_worker(self):
        if getattr(self, "_yolo_thread", None) is not None:
            return
        self._yolo_thread = threading.Thread(target=self._yolo_loop, daemon=True)
        self._yolo_thread.start()

    def _yolo_loop(self):
        """YOLOv8 ni alohida threadda, eng so'nggi kadrda yuritadi (kadr oqimini bloklamaydi)."""
        last = None
        while self.running:
            f = getattr(self, "_yolo_input", None)
            if f is None or f is last:
                time.sleep(0.01)
                continue
            last = f
            try:
                obstacle_detector.process_frame(f.copy())
            except Exception:
                time.sleep(0.1)

    def _capture_loop(self):
        fps_counter = 0
        t0 = time.time()
        sim_t = 0.0

        while self.running:
            sim_t += 0.04
            
            if not self.is_synthetic and self.cap and self.cap.isOpened():
                ret, raw_frame = self.cap.read()
                if not ret or raw_frame is None:
                    time.sleep(0.02)
                    continue
                frame = raw_frame
            else:
                frame = self._generate_synthetic_frame(sim_t)

            if frame is not None and HAS_OPENCV:
                # 1. YOLOv8 va Relyef To'siqlari Deteksiyasi (Odam, Hayvon, Beton To'siq, Ariq)
                if obstacle_detector is not None and (self.source == 0 or "logitech" in self.name.lower()):
                    # Og'ir YOLO fon threadda ishlaydi; bu yerda faqat keshdan chizamiz
                    self._yolo_input = frame
                    self._ensure_yolo_worker()
                    try:
                        frame = obstacle_detector.draw_cached(frame)
                    except Exception:
                        pass

                # 2. Avtonom yo'lak rejimi yoqilgan bo'lsa yo'lni tahlil qilish
                if self.auto_lane:
                    frame = self._process_lane(frame)

                # Agar maxsus yoqilgan bo'lsa yuzlarni aniqlash (aks holda CPU tejaladi)
                if self.enable_face_detection and self.face_cascade is not None:
                    if fps_counter % 5 == 0:
                        frame = self._process_faces(frame)
                    else:
                        for p in self.detected_persons:
                            b = p["box"]
                            cv2.rectangle(frame, (b["x"], b["y"]), (b["x"] + b["w"], b["y"] + b["h"]), (0, 230, 118), 2)

                frame = self._draw_hud_overlays(frame)
                _, jpeg_buf = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), 65])
                jpeg_bytes = jpeg_buf.tobytes()
            else:
                jpeg_bytes = b""

            with self.lock:
                self.latest_frame = frame
                self.latest_jpeg = jpeg_bytes

            fps_counter += 1
            now = time.time()
            if now - t0 >= 1.0:
                self.fps = fps_counter / (now - t0)
                fps_counter = 0
                t0 = now

            time.sleep(0.03)

    def get_jpeg(self):
        with self.lock:
            return self.latest_jpeg

    def get_quad_jpeg(self) -> bytes:
        """4 ta kameraning (Oldi, Orqa, Chap, O'ng) 2x2 shakldagi birlashgan 360° ko'rinishi"""
        if not HAS_OPENCV or cv2 is None or np is None:
            return self.get_jpeg()

        frames = []
        half_w, half_h = self.width // 2, self.height // 2

        with self.lock:
            for idx in range(4):
                if idx not in self.cameras:
                    name = self.CAMERA_NAMES.get(idx, f"Kamera #{idx}")
                    self.cameras[idx] = CameraModule(source=idx, width=self.width, height=self.height, name=name)
                
                f = self.cameras[idx].latest_frame
                if f is None:
                    f = self.cameras[idx]._generate_synthetic_frame(time.time())
                
                if f is not None:
                    small = cv2.resize(f, (half_w, half_h))
                else:
                    small = np.zeros((half_h, half_w, 3), dtype=np.uint8)
                
                # Sarlavha yozish
                title = self.CAMERA_NAMES.get(idx, f"CAM {idx}").split('(')[0].strip().upper()
                cv2.putText(small, title, (10, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 255), 1)
                frames.append(small)

        # 2x2 matrisa:
        # [0: Oldi] [1: Orqa]
        # [2: Chap] [3: O'ng]
        top_row = np.hstack([frames[0], frames[1]])
        bot_row = np.hstack([frames[2], frames[3]])
        quad = np.vstack([top_row, bot_row])

        # Taktik ajratuvchi chiziqlar
        cv2.line(quad, (half_w, 0), (half_w, self.height), (0, 200, 255), 1)
        cv2.line(quad, (0, half_h), (self.width, half_h), (0, 200, 255), 1)

        _, jpeg_buf = cv2.imencode('.jpg', quad, [int(cv2.IMWRITE_JPEG_QUALITY), 70])
        return jpeg_buf.tobytes()

    def dispatch_alert_to_iib(self, reason: str = "Xavfli vaziyat aniqlandi"):
        if not HAS_OPENCV or cv2 is None:
            return None
        with self.lock:
            if self.latest_frame is None:
                return None
            alert_img = self.latest_frame.copy()

        h, w = alert_img.shape[:2]
        cv2.rectangle(alert_img, (0, 0), (w, 55), (0, 0, 180), -1)
        cv2.putText(alert_img, "NAVOIY VILOYATI IIB - TEZKOR XABAR", (15, 25), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 255, 255), 2)
        cv2.putText(alert_img, f"SABAB: {reason} | VAQT: {time.strftime('%H:%M:%S')}", (15, 48), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 255, 255), 1)

        _, jpeg_buf = cv2.imencode('.jpg', alert_img, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
        self.latest_alert = {
            "timestamp": time.time(),
            "time_str": time.strftime('%Y-%m-%d %H:%M:%S'),
            "reason": reason,
            "persons_count": len(self.detected_persons),
            "jpeg": jpeg_buf.tobytes()
        }
        return self.latest_alert

    def get_latest_alert_jpeg(self):
        if hasattr(self, 'latest_alert') and self.latest_alert:
            return self.latest_alert.get("jpeg")
        return self.get_jpeg()

    def get_status(self):
        return {
            "source": self.source,
            "name": self.name,
            "fps": round(self.fps, 1),
            "is_synthetic": self.is_synthetic,
            "lane_status": self.lane_status,
            "deviation": self.lane_deviation,
            "recommended_cmd": self.recommended_cmd,
            "line_found": self.line_found,
            "persons_detected": len(self.detected_persons)
        }

    def close(self):
        self.running = False
        if self.cap:
            try:
                self.cap.release()
            except Exception:
                pass


class MultiCameraManager:
    """
    QALQON - Ko'p kamerali tizim boshqaruvchisi.
    Robotdagi barcha USB web kameralar (0: Oldi, 1: 360 PTZ Gumbaz, 2: Orqa) ni boshqaradi.
    Kamera mavjud bo'lmaganda avtomatik sintetik test oqimini beradi.
    """
    CAMERA_NAMES = {
        0: "Logitech 720p HD (Oldi Kamera)",
        1: "Orqa Kamera / Linz-2 PTZ",
        2: "Chap Yon / Linz-3 Gumbaz",
        3: "O'ng Yon Kamera (Right)"
    }

    def __init__(self, default_source=0, width: int = 640, height: int = 480):
        self.active_source = default_source
        self.width = width
        self.height = height
        self.running = True
        self.cameras: dict[any, CameraModule] = {}
        self.lock = threading.Lock()
        self.config_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "camera_config.json")
        self.wifi_camera_cfg = self._load_wifi_camera_config()
        
        # Tizimda mavjud kameralarni aniqlash
        self.available_cams = self.scan_available_cameras()
        
        # Asosiy kamerani ishga tushirish
        initial_source = default_source
        if self.wifi_camera_cfg and self.wifi_camera_cfg.get("channels"):
            initial_source = self.wifi_camera_cfg["channels"][0].get("url", default_source)

        main_name = self.CAMERA_NAMES.get(0, "Asosiy Kamera")
        self.main_camera = CameraModule(source=initial_source, width=width, height=height, name=main_name)
        self.cameras[0] = self.main_camera

    def _load_wifi_camera_config(self) -> dict:
        """camera_config.json faylidan Wi-Fi kamera parametrlarini yuklash"""
        if os.path.exists(self.config_path):
            try:
                import json
                with open(self.config_path, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception as e:
                print(f"[MultiCameraManager] camera_config.json o'qishda xato: {e}")
        return None

    def auto_discover_wifi_camera(self, password: str = "") -> dict:
        """Wi-Fi tarmog'ini skanerlab CP-159-1-WIFI kamerasini topish va unga avtomatik ulanish"""
        try:
            from auto_connect_camera import run_auto_discovery
            cfg = run_auto_discovery(custom_password=password)
            if cfg and cfg.get("channels"):
                self.wifi_camera_cfg = cfg
                self.available_cams = self.scan_available_cameras()
                # 0-kanalga darhol ulanamiz
                ch0_url = cfg["channels"][0]["url"]
                with self.lock:
                    if 0 in self.cameras:
                        self.cameras[0].stop()
                    self.cameras[0] = CameraModule(source=ch0_url, width=self.width, height=self.height, name="Kamera 1 (PTZ Oqim)")
                    self.main_camera = self.cameras[0]
                    self.active_source = 0
                print(f"[MultiCameraManager] Wi-Fi kamera avtomatik ulandi: {ch0_url}")
                return {"status": "ok", "config": cfg}
            return {"status": "error", "message": "Tarmoqda kamera topilmadi"}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    @property
    def latest_frame(self):
        cam = self.cameras.get(self.active_source, self.main_camera)
        return cam.latest_frame

    def get_front_frame(self):
        """Oldi kamera (Logitech 720p HD) kadrini qaytarish"""
        cam = self.cameras.get(0, self.main_camera)
        return cam.latest_frame if cam else self.latest_frame

    @property
    def detected_persons(self):
        cam = self.cameras.get(self.active_source, self.main_camera)
        return cam.detected_persons

    @property
    def auto_lane(self):
        return self.main_camera.auto_lane

    @auto_lane.setter
    def auto_lane(self, val: bool):
        self.main_camera.auto_lane = val

    @property
    def is_synthetic(self):
        cam = self.cameras.get(self.active_source, self.main_camera)
        return cam.is_synthetic

    def scan_available_cameras(self) -> list:
        """Tizimdagi barcha apparat web kameralar va Wi-Fi IP kameralarni skanerlaydi"""
        found = []

        # Agar Wi-Fi kamera konfiguratsiyasi mavjud bo'lsa, uning kanallarini qo'shamiz
        if self.wifi_camera_cfg and self.wifi_camera_cfg.get("channels"):
            cam_ip = self.wifi_camera_cfg.get("camera_ip", "Wi-Fi")
            for ch in self.wifi_camera_cfg["channels"]:
                ch_id = ch["id"]
                found.append({
                    "id": ch_id,
                    "name": f"{ch.get('name', f'Linz #{ch_id}')} ({cam_ip})",
                    "status": "ONLINE (Wi-Fi RTSP)",
                    "is_synthetic": False,
                    "resolution": f"{self.width}x{self.height}",
                    "url": ch["url"]
                })

        if not HAS_OPENCV or cv2 is None:
            if not found:
                found.append({
                    "id": 0,
                    "name": self.CAMERA_NAMES.get(0, "Asosiy Kamera"),
                    "status": "SYNTHETIC",
                    "is_synthetic": True,
                    "resolution": f"{self.width}x{self.height}"
                })
            return found

        # 0 dan 3 gacha bo'lgan USB portlarni tekshirish
        for idx in range(4):
            # Agar bu ID allaqachon Wi-Fi kamera bilan band bo'lsa, USB ga boshqa ID kerak bo'lmasa o'tkazamiz
            if any(c["id"] == idx for c in found):
                continue
            try:
                if sys.platform.startswith('win'):
                    test_cap = cv2.VideoCapture(idx, cv2.CAP_DSHOW)
                    if not test_cap.isOpened():
                        test_cap = cv2.VideoCapture(idx)
                else:
                    dev = resolve_video_device(idx)
                    if dev is None:
                        continue
                    test_cap = cv2.VideoCapture(dev, cv2.CAP_V4L2)
                    if not test_cap.isOpened():
                        test_cap = cv2.VideoCapture(dev)

                if test_cap and test_cap.isOpened():
                    ret, frame = test_cap.read()
                    if ret and frame is not None:
                        w = int(test_cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or self.width
                        h = int(test_cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or self.height
                        found.append({
                            "id": idx,
                            "name": self.CAMERA_NAMES.get(idx, f"USB Kamera #{idx}"),
                            "status": "ONLINE",
                            "is_synthetic": False,
                            "resolution": f"{w}x{h}"
                        })
                    test_cap.release()
            except Exception:
                pass

        # Agar birorta ham kamera topilmasa, virtual simulyatorni qo'shamiz
        if not found:
            found.append({
                "id": 0,
                "name": "Virtual Patrul Kamera (Sintetik Oqim)",
                "status": "SYNTHETIC",
                "is_synthetic": True,
                "resolution": f"{self.width}x{self.height}"
            })
            
        return found

    def get_cameras_list(self) -> list:
        """Frontend uchun kameralar ro'yxati va joriy faol holatini qaytaradi"""
        cams = []
        for info in self.available_cams:
            cam_id = info["id"]
            is_active = (cam_id == self.active_source)
            fps = 0.0
            if cam_id in self.cameras:
                fps = self.cameras[cam_id].fps
            elif is_active:
                fps = self.main_camera.fps

            cams.append({
                "id": cam_id,
                "name": info["name"],
                "active": is_active,
                "status": info["status"],
                "is_synthetic": info["is_synthetic"],
                "fps": round(fps, 1),
                "resolution": info.get("resolution", f"{self.width}x{self.height}")
            })
        return cams

    def select_camera(self, source: int) -> bool:
        """Asosiy video oqim manbasini almashtirish (0: Linz-1, 1: Linz-2, 2: Linz-3 yoki USB)"""
        with self.lock:
            # Agar bu kanal Wi-Fi kameraga tegishli bo'lsa
            target_source = source
            if self.wifi_camera_cfg and self.wifi_camera_cfg.get("channels"):
                for ch in self.wifi_camera_cfg["channels"]:
                    if ch["id"] == source:
                        target_source = ch["url"]
                        break

            if source not in self.cameras:
                cam_name = self.CAMERA_NAMES.get(source, f"Kamera #{source}")
                new_cam = CameraModule(source=target_source, width=self.width, height=self.height, name=cam_name)
                self.cameras[source] = new_cam

            self.active_source = source
            print(f"[MultiCameraManager] Faol kamera manbasi o'zgartirildi: #{source} ({target_source})")
            return True
            print(f"[MultiCameraManager] Faol kamera manbasi o'zgartirildi: #{source}")
            return True

    def get_jpeg(self) -> bytes:
        """Joriy faol kameradan JPEG kadr olish"""
        with self.lock:
            cam = self.cameras.get(self.active_source, self.main_camera)
            return cam.get_jpeg()

    def get_jpeg_by_source(self, cam_id: int) -> bytes:
        """Muayyan kamera ID si bo'yicha JPEG olish"""
        with self.lock:
            if cam_id not in self.cameras:
                cam_name = self.CAMERA_NAMES.get(cam_id, f"USB Kamera #{cam_id}")
                self.cameras[cam_id] = CameraModule(source=cam_id, width=self.width, height=self.height, name=cam_name)
            return self.cameras[cam_id].get_jpeg()

    def get_quad_jpeg(self) -> bytes:
        """4 ta kameraning (Oldi, Orqa, Chap, O'ng) 2x2 shakldagi birlashgan 360° ko'rinishi"""
        if not HAS_OPENCV or cv2 is None or np is None:
            return self.get_jpeg()

        frames = []
        half_w, half_h = self.width // 2, self.height // 2

        with self.lock:
            for idx in range(4):
                if idx not in self.cameras:
                    name = self.CAMERA_NAMES.get(idx, f"Kamera #{idx}")
                    self.cameras[idx] = CameraModule(source=idx, width=self.width, height=self.height, name=name)
                
                f = self.cameras[idx].latest_frame
                if f is None:
                    f = self.cameras[idx]._generate_synthetic_frame(time.time())
                
                if f is not None:
                    small = cv2.resize(f, (half_w, half_h))
                else:
                    small = np.zeros((half_h, half_w, 3), dtype=np.uint8)
                
                # Sarlavha yozish
                title = self.CAMERA_NAMES.get(idx, f"CAM {idx}").split('(')[0].strip().upper()
                cv2.putText(small, title, (10, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 255), 1)
                frames.append(small)

        # 2x2 matrisa:
        # [0: Oldi] [1: Orqa]
        # [2: Chap] [3: O'ng]
        top_row = np.hstack([frames[0], frames[1]])
        bot_row = np.hstack([frames[2], frames[3]])
        quad = np.vstack([top_row, bot_row])

        # Taktik ajratuvchi chiziqlar
        cv2.line(quad, (half_w, 0), (half_w, self.height), (0, 200, 255), 1)
        cv2.line(quad, (0, half_h), (self.width, half_h), (0, 200, 255), 1)

        _, jpeg_buf = cv2.imencode('.jpg', quad, [int(cv2.IMWRITE_JPEG_QUALITY), 70])
        return jpeg_buf.tobytes()

    def dispatch_alert_to_iib(self, reason: str = "Xavfli vaziyat aniqlandi"):
        with self.lock:
            cam = self.cameras.get(self.active_source, self.main_camera)
            return cam.dispatch_alert_to_iib(reason)

    def get_latest_alert_jpeg(self):
        with self.lock:
            cam = self.cameras.get(self.active_source, self.main_camera)
            return cam.get_latest_alert_jpeg()

    def get_status(self):
        with self.lock:
            cam = self.cameras.get(self.active_source, self.main_camera)
            status = cam.get_status()
            status["active_source"] = self.active_source
            status["total_cameras"] = len(self.available_cams)
            return status

    def close(self):
        self.running = False
        with self.lock:
            for cam in self.cameras.values():
                cam.close()


if __name__ == '__main__':
    print("Ko'p kamerali tizim sinovi...")
    mgr = MultiCameraManager()
    time.sleep(1.0)
    print("Mavjud kameralar:", mgr.get_cameras_list())
    jpeg = mgr.get_jpeg()
    print("JPEG o'lchami:", len(jpeg) if jpeg else 0, "bayt")
    mgr.close()
