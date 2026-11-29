#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
=============================================================================
QALQON - YOLOv8 To'siqlarni Aniqlash va Yo'l Relyefi (Logitech 720p)
=============================================================================
To'siqlar klassifikatsiyasi:
  1. ODAM (PERSON): Piyodalar, ishchilar, qoidabuzarlar.
  2. HAYVON (ANIMAL): Itlar, mushuklar, qoramol, otlar, qushlar.
  3. BETON TO'SIQ (CONCRETE BARRIER / OBSTACLE): Beton bloklar, devorlar, bordyurlar, to'siqlar.
  4. ARIQ / CHUQURLIK (DITCH / TRENCH / DROP-OFF): Yo'l sathidagi chuqurliklar va jarlar.

Kamera: Logitech 720p HD (C270 / C310 / C920) USB UVC.
=============================================================================
"""

import os
import sys
import time
import math
import threading
from typing import List, Dict, Any, Tuple, Optional

try:
    import cv2
    import numpy as np
    HAS_OPENCV = True
except ImportError:
    cv2 = None
    np = None
    HAS_OPENCV = False

# Ultralytics YOLOv8 yuklashga urinish
HAS_YOLO = False
try:
    from ultralytics import YOLO
    HAS_YOLO = True
except ImportError:
    YOLO = None
    HAS_YOLO = False

# COCO klass indekslari va ularning Qalqon toifasiga taqsimlanishi:
# 0: person
PERSON_CLASSES = {0: "ODAM"}

# Hayvonlar: bird(14), cat(15), dog(16), horse(17), sheep(18), cow(19), elephant(20), bear(21), zebra(22), giraffe(23)
ANIMAL_CLASSES = {
    14: "QUsh",
    15: "MUSHUK",
    16: "IT",
    17: "OT",
    18: "QO'Y",
    19: "QORAMOL",
    20: "HAYVON",
    21: "AYIQ",
    22: "HAYVON",
    23: "HAYVON"
}

# To'siqlar va qattiq bloklar: bicycle(1), car(2), motorcycle(3), airplane(4), bus(5), train(6), truck(7), boat(8),
# traffic light(9), fire hydrant(10), stop sign(11), parking meter(12), bench(13), backpack(24), suitcase(28),
# chair(56), couch(57), potted plant(58), bed(59), dining table(60), toilet(61), tv(62)
BARRIER_CLASSES = {
    1: "TRANSPORT",
    2: "AVTOMOBIL",
    3: "MOTO",
    5: "AVTOBUS",
    7: "YUK MASHINASI",
    9: "SVETOFOR",
    10: "GDRANT (TO'SIQ)",
    11: "TO'SIQ / BELGI",
    12: "TO'SIQ",
    13: "O'rindiq (BETON TO'SIQ)",
    24: "XALTA / TO'SIQ",
    28: "CHEMODAN / YUK",
    56: "TO'SIQ (STUL)",
    57: "BLOK / DIVAN",
    58: "GULTOVUR (TO'SIQ)",
    60: "STOL / TO'SIQ"
}


class ObstacleDetection:
    def __init__(self, category: str, label: str, conf: float, box: List[int], distance_m: float, evasion: str):
        self.category = category  # 'PERSON', 'ANIMAL', 'BARRIER', 'DITCH'
        self.label = label
        self.conf = conf
        self.box = box            # [x1, y1, x2, y2]
        self.distance_m = distance_m
        self.evasion = evasion    # 'CLEAR', 'LEFT', 'RIGHT', 'STOP'

    def to_dict(self) -> Dict[str, Any]:
        return {
            "category": self.category,
            "label": self.label,
            "conf": round(self.conf, 2),
            "box": self.box,
            "distance_m": round(self.distance_m, 2),
            "evasion": self.evasion
        }


class YoloObstacleDetector:
    """
    Logitech 720p kamera kadrlarini YOLOv8 va relyef chuqurlik analizatori orqali
    to'siqlarga tekshirish xizmati.
    """
    def __init__(self, model_name: str = "yolov8n.pt", conf_thresh: float = 0.40):
        self.model_name = model_name
        self.conf_thresh = conf_thresh
        self.model = None
        self.is_loaded = False
        self.lock = threading.Lock()
        
        # Statistika va so'nggi natijalar
        self.last_detections: List[ObstacleDetection] = []
        self.is_blocked: bool = False
        self.closest_obstacle: Optional[ObstacleDetection] = None
        self.evasion_dir: str = 'CLEAR'
        self.fps: float = 0.0
        self._last_process_time = time.time()
        
        # Kamera fokal parametri (Logitech C270 / 720p optikasi: ~700 px)
        self.focal_length_px = 720.0
        
        self._init_model()

    def _init_model(self):
        """YOLOv8 modelini yuklash"""
        if not HAS_YOLO:
            print("[YOLOv8] 'ultralytics' topilmadi. OpenCV tayanch relyef va to'siq detektori faollashdi.")
            return

        try:
            print(f"[YOLOv8] '{self.model_name}' yuklanmoqda...")
            # Agar mavjud bo'lmasa, ultralytics avtomatik nano modelni tortib oladi
            self.model = YOLO(self.model_name)
            self.is_loaded = True
            print(f"[YOLOv8] ✅ Model muvaffaqiyatli yuklandi: {self.model_name}")
        except Exception as e:
            print(f"[YOLOv8] ⚠️ Modelni yuklashda xatolik: {e}. OpenCV tayanch relyef tahlili ishlaydi.")
            self.is_loaded = False

    def estimate_distance(self, category: str, box: List[int], img_h: int) -> float:
        """
        Pinhole kamera modeli orqali to'siqqacha bo'lgan masofani hisoblash:
        masofa = (haqiqiy_balandlik * fokal_uzunlik) / bbox_balandligi
        """
        x1, y1, x2, y2 = box
        bbox_h = max(10, y2 - y1)
        
        # Ob'ektning o'rtacha haqiqiy balandligi (metrda)
        if category == 'PERSON':
            real_h_m = 1.65
        elif category == 'ANIMAL':
            real_h_m = 0.60
        elif category == 'BARRIER':
            real_h_m = 0.85
        elif category == 'DITCH':
            # Ariq uchun pastki chiziq pozitsiyasiga qarab
            return max(0.4, (img_h - y2) / 100.0)
        else:
            real_h_m = 1.0

        dist = (real_h_m * self.focal_length_px) / float(bbox_h)
        return max(0.3, min(15.0, dist))

    def detect_ditch_and_potholes(self, frame: np.ndarray) -> List[ObstacleDetection]:
        """
        Ariq, chuqurlik va bordyurlarni (Ditch/Drop-off/Trench) yo'l sathidagi relyef
        uzilishi va kontrast bo'yicha aniqlash.
        """
        detections = []
        if frame is None or not HAS_OPENCV:
            return detections

        try:
            h, w = frame.shape[:2]
            # Yo'l sathi faqat pastki 45% hududda tekshiriladi
            roi_y = int(h * 0.55)
            roi = frame[roi_y:h, 0:w]
            gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
            
            # Chuqurlik / Ariq odatda yo'l rangidan to'qroq va qora kontrast chiziq beradi
            blur = cv2.GaussianBlur(gray, (5, 5), 0)
            edges = cv2.Canny(blur, 60, 140)
            
            # Gorizontal qirralarni qidirish (ariq ko'ndalang bo'ladi)
            sobel_y = cv2.Sobel(blur, cv2.CV_64F, 0, 1, ksize=3)
            sobel_y = np.uint8(np.absolute(sobel_y))
            _, thresh = cv2.threshold(sobel_y, 45, 255, cv2.THRESH_BINARY)
            
            contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            for cnt in contours:
                area = cv2.contourArea(cnt)
                if area > 1800: # Katta chuqurlik / ariq yorig'i
                    bx, by, bw, bh = cv2.boundingRect(cnt)
                    # Kengligi balandligidan sezilarli katta bo'lishi (ko'ndalang ariq)
                    if bw > w * 0.35 and bh > 15:
                        actual_y1 = roi_y + by
                        actual_y2 = roi_y + by + bh
                        actual_x1 = bx
                        actual_x2 = bx + bw
                        dist = max(0.5, round((h - actual_y2) / 60.0, 2))
                        
                        det = ObstacleDetection(
                            category='DITCH',
                            label=f"ARIQ / CHUQURLIK ({dist}m)",
                            conf=0.78,
                            box=[actual_x1, actual_y1, actual_x2, actual_y2],
                            distance_m=dist,
                            evasion='STOP' if dist < 1.0 else 'RIGHT'
                        )
                        detections.append(det)
                        break
        except Exception:
            pass

        return detections

    def process_frame(self, frame: np.ndarray) -> Tuple[np.ndarray, List[Dict[str, Any]], Dict[str, Any]]:
        """
        Logitech 720p kadrni qabul qilib to'siqlarni aniqlaydi va taktik ma'lumot qaytaradi:
        Natija: (annotatsiyalangan_kadr, to'siqlar_ro'yxati, xavfsizlik_xulosasi)
        """
        if frame is None or not HAS_OPENCV:
            return frame, [], {"is_blocked": False, "evasion": "CLEAR", "closest": None}

        h, w = frame.shape[:2]
        current_detections: List[ObstacleDetection] = []
        center_x = w // 2

        # 1. YOLOv8 Inflyatsiyasi
        if self.is_loaded and self.model is not None:
            try:
                # Pi 5 CPU uchun imgsz=320 (~45-60ms)
                results = self.model.predict(
                    frame,
                    conf=self.conf_thresh,
                    imgsz=320,
                    verbose=False,
                    device='cpu'
                )

                if results and len(results) > 0:
                    boxes = results[0].boxes
                    for b in boxes:
                        cls_id = int(b.cls[0].item())
                        conf = float(b.conf[0].item())
                        xyxy = b.xyxy[0].tolist()
                        x1, y1, x2, y2 = [int(v) for v in xyxy]

                        cat = None
                        name = ""

                        if cls_id in PERSON_CLASSES:
                            cat = "PERSON"
                            name = "ODAM"
                        elif cls_id in ANIMAL_CLASSES:
                            cat = "ANIMAL"
                            name = f"HAYVON ({ANIMAL_CLASSES[cls_id]})"
                        elif cls_id in BARRIER_CLASSES:
                            cat = "BARRIER"
                            name = f"BETON TO'SIQ ({BARRIER_CLASSES[cls_id]})"

                        if cat:
                            dist = self.estimate_distance(cat, [x1, y1, x2, y2], h)
                            obj_center_x = (x1 + x2) // 2
                            
                            # Aylanib o'tish yo'nalishi
                            if dist > 3.0:
                                evasion = 'CLEAR'
                            elif obj_center_x < center_x - 50:
                                evasion = 'RIGHT' # To'siq chapda bo'lsa o'ngga burilish
                            elif obj_center_x > center_x + 50:
                                evasion = 'LEFT'  # To'siq o'ngda bo'lsa chapga burilish
                            else:
                                evasion = 'STOP' if dist < 1.1 else 'RIGHT'

                            det = ObstacleDetection(cat, name, conf, [x1, y1, x2, y2], dist, evasion)
                            current_detections.append(det)

            except Exception as e:
                pass

        # 2. Relyef va Ariq/Chuqurlik Deteksiyasi
        ditches = self.detect_ditch_and_potholes(frame)
        current_detections.extend(ditches)

        # 3. Eng yaqin to'siq va xavf xulosasi
        is_blocked = False
        closest = None
        evasion_dir = "CLEAR"

        if current_detections:
            current_detections.sort(key=lambda d: d.distance_m)
            closest = current_detections[0]
            if closest.distance_m <= 1.2:
                is_blocked = True
                evasion_dir = closest.evasion
            elif closest.distance_m <= 2.2:
                evasion_dir = closest.evasion

        with self.lock:
            self.last_detections = current_detections
            self.is_blocked = is_blocked
            self.closest_obstacle = closest
            self.evasion_dir = evasion_dir

        # 4. Kadrga Taktik Annotatsiya Chizish
        annotated = self._draw(frame.copy(), current_detections, is_blocked, closest)

        summary = {
            "is_blocked": is_blocked,
            "evasion": evasion_dir,
            "closest": closest.to_dict() if closest else None,
            "total": len(current_detections)
        }

        return annotated, [d.to_dict() for d in current_detections], summary

    def draw_cached(self, frame: np.ndarray) -> np.ndarray:
        """Oxirgi aniqlangan to'siqlarni (kesh) kadr ustiga chizadi — inferensiyasiz, juda tez."""
        with self.lock:
            dets = list(self.last_detections)
            blocked = self.is_blocked
            closest = self.closest_obstacle
        if not dets:
            return frame
        return self._draw(frame, dets, blocked, closest)

    def _draw(self, annotated: np.ndarray, current_detections, is_blocked, closest) -> np.ndarray:
        h, w = annotated.shape[:2]
        for det in current_detections:
            x1, y1, x2, y2 = det.box
            dist_str = f"{det.distance_m:.1f}m"
            
            # Rang: Odam -> Qizil, Hayvon -> Sariq, Beton to'siq -> To'q sariq, Ariq -> Qizil-binafsha
            if det.category == 'PERSON':
                color = (0, 0, 255)       # Qizil
            elif det.category == 'ANIMAL':
                color = (0, 255, 255)     # Sariq
            elif det.category == 'BARRIER':
                color = (0, 140, 255)     # To'q sariq
            elif det.category == 'DITCH':
                color = (255, 0, 128)     # Binafsha
            else:
                color = (0, 255, 0)

            # Ramka chizish
            cv2.rectangle(annotated, (x1, y1), (x2, y2), color, 2)
            
            # Matn paneli
            label_text = f"{det.label} | {dist_str}"
            (tw, th), _ = cv2.getTextSize(label_text, cv2.FONT_HERSHEY_SIMPLEX, 0.45, 1)
            cv2.rectangle(annotated, (x1, max(0, y1 - 20)), (x1 + tw + 8, y1), color, -1)
            cv2.putText(annotated, label_text, (x1 + 4, max(12, y1 - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 0, 0), 1, cv2.LINE_AA)

        # Xavfsizlik sarlavhasi
        if is_blocked:
            banner = f"STOP: {closest.label if closest else 'TO`SIQ'} ({closest.distance_m if closest else 0.0}m)"
            cv2.rectangle(annotated, (10, 10), (w - 10, 42), (0, 0, 220), -1)
            cv2.putText(annotated, banner, (20, 32), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2, cv2.LINE_AA)

        return annotated

    def get_status(self) -> Dict[str, Any]:
        """Tizim telemetriyasi uchun so'nggi holat"""
        with self.lock:
            return {
                "is_loaded": self.is_loaded,
                "model": self.model_name,
                "is_blocked": self.is_blocked,
                "evasion": self.evasion_dir,
                "closest": self.closest_obstacle.to_dict() if self.closest_obstacle else None,
                "obstacles": [d.to_dict() for d in self.last_detections[:5]]
            }

obstacle_detector = YoloObstacleDetector()
