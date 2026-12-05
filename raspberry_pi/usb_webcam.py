#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QALQON — Raspberry Pi 5 Low-Latency USB Webcam Streamer (/webcam/*)
V4L2 MJPG + zero-buffer (CAP_PROP_BUFFERSIZE=1) orqali minimal kechikishli jonli video.
"""

import os
import glob
import time
import asyncio
import threading
import subprocess
from typing import Optional

try:
    import cv2
    HAS_CV2 = True
except Exception:
    cv2 = None
    HAS_CV2 = False


class UsbWebcamStreamer:
    def __init__(self) -> None:
        self.req_index = int(os.environ.get("QALQON_WEBCAM_INDEX", "-1"))
        self.width = int(os.environ.get("WEBCAM_WIDTH", "640"))
        self.height = int(os.environ.get("WEBCAM_HEIGHT", "480"))
        self.target_fps = int(os.environ.get("WEBCAM_FPS", "25"))
        self.quality = int(os.environ.get("WEBCAM_QUALITY", "55"))

        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._running = False
        self._thread: Optional[threading.Thread] = None

        self._connected = False
        self._device: Optional[str] = None
        self._error: Optional[str] = None
        self._latest_jpg: Optional[bytes] = None
        self._seq = 0
        self._last_at = 0.0
        self._fps = 0.0
        self._actual_w = self.width
        self._actual_h = self.height

    def start(self) -> None:
        if not HAS_CV2:
            self._error = "opencv-python o'rnatilmagan"
            return
        with self._lock:
            if self._running:
                return
            self._running = True
            self._thread = threading.Thread(target=self._capture_loop, daemon=True)
            self._thread.start()

    def stop(self) -> None:
        with self._lock:
            self._running = False
            self._cond.notify_all()

    def _candidate_indices(self) -> list[int]:
        if self.req_index >= 0:
            return [self.req_index]
        seen: list[int] = []
        for path in sorted(glob.glob("/dev/video*")):
            suffix = path.replace("/dev/video", "")
            if suffix.isdigit():
                idx = int(suffix)
                if idx not in seen and idx < 16:
                    seen.append(idx)
        for idx in (0, 1, 2, 4):
            if idx not in seen:
                seen.append(idx)
        return seen

    def _open_camera(self):
        api = cv2.CAP_V4L2 if (os.name == "posix" and hasattr(cv2, "CAP_V4L2")) else cv2.CAP_ANY
        for idx in self._candidate_indices():
            cap = None
            try:
                cap = cv2.VideoCapture(idx, api)
                if not cap or not cap.isOpened():
                    if cap:
                        cap.release()
                    cap = cv2.VideoCapture(idx)
                if not cap or not cap.isOpened():
                    if cap:
                        cap.release()
                    continue

                cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
                cap.set(cv2.CAP_PROP_FRAME_WIDTH, self.width)
                cap.set(cv2.CAP_PROP_FRAME_HEIGHT, self.height)
                cap.set(cv2.CAP_PROP_FPS, self.target_fps)
                cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                if os.name == "posix":
                    try:
                        subprocess.run(
                            ["v4l2-ctl", "-d", f"/dev/video{idx}", "-c", "exposure_dynamic_framerate=0"],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=1.5,
                        )
                    except Exception:
                        pass

                # Sinov kadri (ba'zi Pi 5 /dev/video* node'lar metadata porti bo'ladi)
                ok, frame = cap.read()
                if not ok or frame is None or frame.size == 0:
                    cap.release()
                    continue
                return cap, idx, frame
            except Exception:
                if cap:
                    try:
                        cap.release()
                    except Exception:
                        pass
        return None, None, None

    def _push_frame(self, frame) -> None:
        encode_params = [int(cv2.IMWRITE_JPEG_QUALITY), self.quality]
        ok, buf = cv2.imencode(".jpg", frame, encode_params)
        if not ok:
            return
        jpg = buf.tobytes()
        h, w = frame.shape[:2]
        now = time.time()
        with self._cond:
            self._latest_jpg = jpg
            self._seq += 1
            self._last_at = now
            self._actual_w = int(w)
            self._actual_h = int(h)
            self._connected = True
            self._error = None
            self._cond.notify_all()

    def _capture_loop(self) -> None:
        while self._running:
            cap, idx, first_frame = self._open_camera()
            if cap is None:
                with self._cond:
                    self._connected = False
                    self._device = None
                    self._fps = 0.0
                    self._error = "USB vebkamera topilmadi (/dev/video*)"
                    self._cond.notify_all()
                time.sleep(3.0)
                continue

            with self._lock:
                self._device = f"/dev/video{idx}"
                self._connected = True
                self._error = None

            if first_frame is not None:
                self._push_frame(first_frame)

            fps_t0 = time.monotonic()
            fps_frames = 0
            fail_streak = 0
            min_interval = 1.0 / max(1, self.target_fps)
            last_push = 0.0

            try:
                while self._running:
                    if not cap.grab():
                        fail_streak += 1
                        if fail_streak >= 15:
                            break
                        time.sleep(0.02)
                        continue
                    now_m = time.monotonic()
                    if last_push > 0.0 and (now_m - last_push) < min_interval:
                        fail_streak = 0
                        continue
                    ok, frame = cap.retrieve()
                    if not ok or frame is None:
                        fail_streak += 1
                        if fail_streak >= 15:
                            break
                        time.sleep(0.02)
                        continue
                    fail_streak = 0
                    last_push = now_m
                    self._push_frame(frame)
                    fps_frames += 1
                    dt = time.monotonic() - fps_t0
                    if dt >= 1.5:
                        with self._lock:
                            self._fps = round(fps_frames / dt, 1)
                        fps_frames = 0
                        fps_t0 = time.monotonic()
            finally:
                try:
                    cap.release()
                except Exception:
                    pass
                with self._cond:
                    self._connected = False
                    self._fps = 0.0
                    self._error = "USB vebkamera uzildi"
                    self._cond.notify_all()
                if self._running:
                    time.sleep(1.5)

    def _wait_next_frame(self, last_seq: int, timeout: float = 0.5) -> tuple[int, Optional[bytes]]:
        with self._cond:
            if self._seq == last_seq and self._running:
                self._cond.wait(timeout=timeout)
            return self._seq, self._latest_jpg

    def get_latest_jpeg(self) -> Optional[bytes]:
        with self._lock:
            if not self._connected or self._latest_jpg is None:
                return None
            if time.time() - self._last_at > 4.0:
                return None
            return self._latest_jpg

    def get_status(self) -> dict:
        with self._lock:
            age = round(time.time() - self._last_at, 2) if self._last_at > 0 else None
            fresh = self._connected and self._latest_jpg is not None and (age is not None and age < 4.0)
            return {
                "running": self._running,
                "connected": fresh,
                "device": self._device,
                "width": self._actual_w,
                "height": self._actual_h,
                "fps": self._fps if fresh else 0.0,
                "last_frame_age": age,
                "error": None if fresh else (self._error or "USB vebkamera kutilmoqda"),
            }

    async def stream_mjpeg(self, is_disconnected):
        last_seq = -1
        try:
            while self._running:
                if await is_disconnected():
                    break
                seq, jpg = await asyncio.to_thread(self._wait_next_frame, last_seq, 0.5)
                if jpg and seq != last_seq:
                    last_seq = seq
                    yield (
                        b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                        + str(len(jpg)).encode("ascii")
                        + b"\r\n\r\n"
                        + jpg
                        + b"\r\n"
                    )
        except (asyncio.CancelledError, GeneratorExit):
            pass


usb_webcam = UsbWebcamStreamer()
