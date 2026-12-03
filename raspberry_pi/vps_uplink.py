#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
=============================================================================
QALQON — Raspberry Pi 5 -> VPS Cloud Uplink Agent (jarvis.nspi.uz)
=============================================================================
Robot (4G SIM-karta yoki Wi-Fi da) bitta chiquvchi WSS (443-port) orqali VPS ga ulanadi:
  1. PTZ 3-linzali kamera (localhost:8090)   -> 0x02 binary JPEG (4G uchun ixcham)
  2. Status / ESP32 / Watchdog / Remote      -> JSON telemetriya
  3. VPS (Meta Quest 2 VR / HUD / Admin)     -> ESP32 & PTZ & Pi config ga real vaqtda!
=============================================================================
"""

import os
import re
import sys
import json
import time
import socket
import struct
import asyncio
import urllib.parse
from pathlib import Path

try:
    import fcntl
    import termios
except ImportError:
    fcntl = None
    termios = None

os.environ["OPENCV_LOG_LEVEL"] = "OFF"

try:
    import httpx
except ImportError:
    print("[-] Xatolik: httpx o'rnatilmagan! (pip install httpx)")
    sys.exit(1)

try:
    import websockets
except ImportError:
    print("[-] Xatolik: websockets o'rnatilmagan! (pip install websockets)")
    sys.exit(1)

try:
    import cv2
    import numpy as np
    HAS_CV2 = True
except Exception:
    cv2 = None
    np = None
    HAS_CV2 = False

CH_WEBCAM_JPEG = b"\x01"
CH_PTZ_JPEG = b"\x02"
SCRIPT_DIR = Path(__file__).resolve().parent


def load_env_file(path: str):
    if not os.path.isfile(path):
        return
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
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


load_env_file("/etc/qalqon/vps.env")
load_env_file(str(SCRIPT_DIR / "vps.env"))

# pi_config.json da saqlangan qiymatlar ustuvor (planshetdan 1 marta sozlangan)
_cfg_path = SCRIPT_DIR / "pi_config.json"
_pi_cfg = {}
if _cfg_path.is_file():
    try:
        _pi_cfg = json.loads(_cfg_path.read_text(encoding="utf-8"))
    except Exception:
        _pi_cfg = {}

RAW_VPS_URL = str(_pi_cfg.get("vps_url") or os.environ.get("QALQON_VPS_URL", "") or "https://jarvis.nspi.uz").strip()
ROBOT_ID = str(_pi_cfg.get("robot_id") or os.environ.get("QALQON_ROBOT_ID", "QALQON-01") or "QALQON-01").strip()
ROBOT_TOKEN = (str(_pi_cfg.get("vps_token") or "").strip() or os.environ.get("QALQON_ROBOT_TOKEN", "").strip())

LOCAL_HUB_URL = os.environ.get("QALQON_LOCAL_HUB", "http://127.0.0.1:8000").rstrip("/")
LOCAL_PTZ_URL = os.environ.get("QALQON_LOCAL_PTZ", "http://127.0.0.1:8090").rstrip("/")

PTZ_FPS = float(os.environ.get("PTZ_UPLINK_FPS", "4"))
WEBCAM_FPS = float(os.environ.get("WEBCAM_UPLINK_FPS", "12"))
PTZ_MAX_WIDTH = int(os.environ.get("PTZ_UPLINK_MAX_WIDTH", "384"))
PTZ_JPEG_QUALITY = int(os.environ.get("PTZ_UPLINK_QUALITY", "42"))
WEBCAM_MAX_WIDTH = int(os.environ.get("WEBCAM_UPLINK_MAX_WIDTH", "480"))
WEBCAM_JPEG_QUALITY = int(os.environ.get("WEBCAM_UPLINK_QUALITY", "45"))
TELEM_HZ = float(os.environ.get("TELEM_UPLINK_HZ", "2.0"))
WEBCAM_MAX_SEND_QUEUE = int(os.environ.get("UPLINK_WEBCAM_MAX_QUEUE", "40960"))  # 40 KB (ustuvor)
PTZ_MAX_SEND_QUEUE = int(os.environ.get("UPLINK_PTZ_MAX_QUEUE", "18432"))        # 18 KB (webcam ga yo'l beradi)
_CL_RE = re.compile(rb"content-length:\s*(\d+)", re.IGNORECASE)


def build_ws_url(raw: str) -> str:
    s = raw.strip().rstrip("/")
    if not s:
        return ""
    if s.startswith("https://"):
        s = "wss://" + s[len("https://"):]
    elif s.startswith("http://"):
        s = "ws://" + s[len("http://"):]
    elif not s.startswith(("ws://", "wss://")):
        s = "wss://" + s

    if not s.endswith("/ws/robot"):
        s = f"{s}/ws/robot"

    q = urllib.parse.urlencode({"robot_id": ROBOT_ID, "token": ROBOT_TOKEN})
    return f"{s}?{q}"


def _configure_low_latency_socket(ws) -> None:
    """TCP_NODELAY va Linux TCP_NOTSENT_LOWAT ni yoqadi (bufer kechikishini kesadi)."""
    try:
        tr = getattr(ws, "transport", None)
        sock = tr.get_extra_info("socket") if tr else None
        if sock is None:
            return
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        tcp_notsent = getattr(socket, "TCP_NOTSENT_LOWAT", None)
        if tcp_notsent is not None:
            sock.setsockopt(socket.IPPROTO_TCP, tcp_notsent, 32768)
    except Exception:
        pass


def _get_send_queue_bytes(ws) -> int:
    """Asyncio write buffer + Linux yadro TCP Send-Q hajmini baytlarda qaytaradi."""
    total = 0
    try:
        tr = getattr(ws, "transport", None)
        if not tr:
            return 0
        total += int(tr.get_write_buffer_size() or 0)
        if fcntl is not None and termios is not None and hasattr(termios, "TIOCOUTQ"):
            sock = tr.get_extra_info("socket")
            if sock is not None:
                fd = sock.fileno()
                if fd >= 0:
                    res = fcntl.ioctl(fd, termios.TIOCOUTQ, struct.pack("I", 0))
                    total += int(struct.unpack("I", res)[0])
    except Exception:
        pass
    return total


def downscale_jpeg(jpg_bytes: bytes, max_width: int, quality: int, passthrough_bytes: int) -> bytes:
    """JPEG kadrni VPS/4G tarmoqqa moslab ixchamlashtiradi."""
    if not HAS_CV2 or max_width <= 0:
        return jpg_bytes
    try:
        arr = np.frombuffer(jpg_bytes, dtype=np.uint8)
        img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if img is None:
            return jpg_bytes
        h, w = img.shape[:2]
        if w <= max_width and len(jpg_bytes) <= passthrough_bytes:
            return jpg_bytes
        if w > max_width:
            nh = max(1, int(round(h * max_width / w)))
            img = cv2.resize(img, (max_width, nh), interpolation=cv2.INTER_LINEAR)
        ok, out = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
        return out.tobytes() if ok else jpg_bytes
    except Exception:
        return jpg_bytes


def downscale_ptz_jpeg(jpg_bytes: bytes) -> bytes:
    return downscale_jpeg(jpg_bytes, PTZ_MAX_WIDTH, PTZ_JPEG_QUALITY, 32000)


def downscale_webcam_jpeg(jpg_bytes: bytes) -> bytes:
    return downscale_jpeg(jpg_bytes, WEBCAM_MAX_WIDTH, WEBCAM_JPEG_QUALITY, 16000)


async def safe_emergency_stop(http: httpx.AsyncClient):
    """Aloqa uzilganda robot va PTZ ni darhol to'xtatish (Failsafe)."""
    try:
        await http.post(f"{LOCAL_HUB_URL}/api/esp32/cmd", json={"cmd": "S"}, timeout=1.5)
    except Exception:
        pass
    try:
        await http.post(f"{LOCAL_PTZ_URL}/camera/ptz/stop", json={}, timeout=1.5)
    except Exception:
        pass


async def handle_vps_command(http: httpx.AsyncClient, msg: dict):
    mtype = msg.get("type")
    try:
        if mtype == "joystick":
            await http.post(
                f"{LOCAL_HUB_URL}/api/esp32/joystick",
                json={"x": int(msg.get("x", 0)), "y": int(msg.get("y", 0))},
                timeout=1.5,
            )
        elif mtype == "cmd":
            await http.post(
                f"{LOCAL_HUB_URL}/api/esp32/cmd",
                json={"cmd": str(msg.get("cmd", "S"))},
                timeout=1.5,
            )
        elif mtype == "speed":
            await http.post(
                f"{LOCAL_HUB_URL}/api/esp32/speed",
                json={"speed": int(msg.get("speed", 2))},
                timeout=1.5,
            )
        elif mtype == "patrol_mode":
            await http.post(
                f"{LOCAL_HUB_URL}/api/patrol/mode",
                json={"mode": str(msg.get("mode", "MANUAL"))},
                timeout=1.5,
            )
        elif mtype == "strobe":
            on_val = msg.get("on", msg.get("state"))
            params = {"on": int(bool(on_val))} if on_val is not None else {}
            await http.get(f"{LOCAL_HUB_URL}/strobe", params=params, timeout=1.5)
        elif mtype == "siren":
            await http.post(
                f"{LOCAL_HUB_URL}/siren",
                json={"state": msg.get("state"), "tone": msg.get("tone")},
                timeout=1.5,
            )
        elif mtype == "radio":
            await http.post(
                f"{LOCAL_HUB_URL}/api/radio",
                json={
                    "audio": str(msg.get("audio", "")),
                    "mime": str(msg.get("mime", "audio/webm")),
                    "ms": int(msg.get("ms", 0)),
                },
                timeout=4.0,
            )
        elif mtype in ("tablet_telemetry", "gps"):
            await http.post(f"{LOCAL_HUB_URL}/api/gps", json=msg, timeout=1.5)
        elif mtype == "save_pi_config" and isinstance(msg.get("config"), dict):
            await http.post(f"{LOCAL_HUB_URL}/api/pi/config", json=msg["config"], timeout=3.0)
        elif mtype == "ptz_move":
            payload = {
                "pan": float(msg.get("pan", 0)),
                "tilt": float(msg.get("tilt", 0)),
                "zoom": float(msg.get("zoom", 0)),
                "duration": float(msg.get("duration", 0.7)),
            }
            if msg.get("direction"):
                payload["direction"] = msg["direction"]
                payload["speed"] = float(msg.get("speed", 0.6))
            await http.post(f"{LOCAL_PTZ_URL}/camera/ptz/move", json=payload, timeout=2.0)
        elif mtype == "ptz_stop":
            await http.post(f"{LOCAL_PTZ_URL}/camera/ptz/stop", json={}, timeout=2.0)
        elif mtype == "ptz_preset":
            token = urllib.parse.quote(str(msg.get("token", "")))
            if token:
                await http.post(f"{LOCAL_PTZ_URL}/camera/ptz/presets/{token}/goto", json={}, timeout=2.5)
    except Exception:
        pass


async def run_uplink_session(ws_url: str):
    send_lock = asyncio.Lock()

    async def safe_send(ws, data):
        async with send_lock:
            await ws.send(data)

    async def safe_send_video(ws, data, max_queue: int) -> bool:
        if _get_send_queue_bytes(ws) > max_queue:
            return False
        async with send_lock:
            if _get_send_queue_bytes(ws) > max_queue:
                return False
            await ws.send(data)
            return True

    async with httpx.AsyncClient(timeout=2.5) as http:
        async with websockets.connect(
            ws_url,
            compression=None,
            write_limit=32768,
            ping_interval=20,
            ping_timeout=20,
            max_size=4 * 1024 * 1024,
        ) as ws:
            _configure_low_latency_socket(ws)
            print(f"[UPLINK] VPS ga ulandi ({ROBOT_ID}) -> {RAW_VPS_URL}")

            async def webcam_video_task():
                min_interval = 1.0 / max(1.0, WEBCAM_FPS)
                last_sent = 0.0
                while True:
                    try:
                        async with http.stream(
                            "GET",
                            f"{LOCAL_HUB_URL}/webcam/stream",
                            timeout=httpx.Timeout(connect=3.0, read=10.0, write=3.0, pool=3.0),
                        ) as resp:
                            if resp.status_code != 200:
                                await asyncio.sleep(1.0)
                                continue
                            buf = bytearray()
                            async for chunk in resp.aiter_bytes(chunk_size=16384):
                                if not chunk:
                                    continue
                                buf.extend(chunk)
                                if len(buf) > 1048576:
                                    del buf[:-65536]
                                latest_jpg: bytes | None = None
                                while True:
                                    hdr_end = buf.find(b"\r\n\r\n")
                                    if hdr_end < 0:
                                        break
                                    m = _CL_RE.search(buf[:hdr_end])
                                    if not m:
                                        del buf[: hdr_end + 4]
                                        continue
                                    clen = int(m.group(1))
                                    start = hdr_end + 4
                                    if len(buf) < start + clen:
                                        break
                                    latest_jpg = bytes(buf[start : start + clen])
                                    del buf[: start + clen]
                                if latest_jpg is None:
                                    continue
                                now = time.monotonic()
                                if (now - last_sent) < min_interval:
                                    continue
                                if _get_send_queue_bytes(ws) > WEBCAM_MAX_SEND_QUEUE:
                                    continue
                                out = await asyncio.to_thread(downscale_webcam_jpeg, latest_jpg)
                                if await safe_send_video(ws, CH_WEBCAM_JPEG + out, WEBCAM_MAX_SEND_QUEUE):
                                    last_sent = now
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        await asyncio.sleep(1.0)

            async def ptz_video_task():
                interval = 1.0 / max(1.0, PTZ_FPS)
                last_raw: bytes | None = None
                while True:
                    t0 = time.monotonic()
                    if _get_send_queue_bytes(ws) > PTZ_MAX_SEND_QUEUE:
                        await asyncio.sleep(min(interval, 0.12))
                        continue
                    try:
                        r = await http.get(f"{LOCAL_PTZ_URL}/camera/snapshot.jpg", timeout=2.0)
                        if r.status_code == 200 and r.content and r.content != last_raw:
                            jpg = await asyncio.to_thread(downscale_ptz_jpeg, r.content)
                            if await safe_send_video(ws, CH_PTZ_JPEG + jpg, PTZ_MAX_SEND_QUEUE):
                                last_raw = r.content
                    except Exception:
                        await asyncio.sleep(0.8)
                    wait = interval - (time.monotonic() - t0)
                    if wait > 0:
                        await asyncio.sleep(wait)

            async def telemetry_task():
                interval = 1.0 / max(1.0, TELEM_HZ)
                last_presets = 0.0
                last_cfg = 0.0
                cached_ptz = {}
                cached_cfg = {}
                while True:
                    t0 = time.monotonic()
                    now = time.monotonic()
                    brain_status = {}
                    try:
                        rs = await http.get(f"{LOCAL_HUB_URL}/api/status", timeout=1.0)
                        if rs.status_code == 200:
                            brain_status = rs.json()
                    except Exception:
                        pass
                    try:
                        rp = await http.get(f"{LOCAL_PTZ_URL}/camera/status", timeout=1.0)
                        if rp.status_code == 200:
                            cached_ptz = rp.json()
                    except Exception:
                        pass

                    if now - last_cfg >= 2.0:
                        last_cfg = now
                        try:
                            rc = await http.get(f"{LOCAL_HUB_URL}/api/pi/config", timeout=1.5)
                            if rc.status_code == 200:
                                cached_cfg = rc.json()
                        except Exception:
                            pass

                    if now - last_presets >= 30.0:
                        last_presets = now
                        try:
                            rpr = await http.get(f"{LOCAL_PTZ_URL}/camera/ptz/presets", timeout=2.0)
                            if rpr.status_code == 200:
                                await safe_send(ws, json.dumps({"type": "presets", "presets": rpr.json()}))
                        except Exception:
                            pass

                    payload = {
                        "type": "telemetry",
                        "ptz": cached_ptz,
                        "esp32": brain_status.get("esp32") or {},
                        "watchdog": brain_status.get("watchdog") or {},
                        "remote": brain_status.get("remote") or {},
                        "mode": brain_status.get("mode", "MANUAL"),
                        "strobe": bool(brain_status.get("strobe", False)),
                        "siren": bool(brain_status.get("siren", False)),
                        "siren_tone": brain_status.get("siren_tone"),
                        "webcam": brain_status.get("webcam") or {},
                        "pi_config": cached_cfg,
                    }
                    await safe_send(ws, json.dumps(payload, separators=(",", ":")))

                    wait = interval - (time.monotonic() - t0)
                    if wait > 0:
                        await asyncio.sleep(wait)

            async def command_recv_task():
                async for raw in ws:
                    if isinstance(raw, str):
                        try:
                            msg = json.loads(raw)
                            if msg.get("type") != "pong":
                                asyncio.create_task(handle_vps_command(http, msg))
                        except Exception:
                            pass

            tasks = [
                asyncio.create_task(webcam_video_task()),
                asyncio.create_task(ptz_video_task()),
                asyncio.create_task(telemetry_task()),
                asyncio.create_task(command_recv_task()),
            ]
            try:
                done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for t in pending:
                    t.cancel()
                for t in done:
                    exc = t.exception()
                    if exc:
                        raise exc
            finally:
                for t in tasks:
                    if not t.done():
                        t.cancel()
                await safe_emergency_stop(http)


async def main():
    ws_url = build_ws_url(RAW_VPS_URL)
    if not ws_url:
        print("[-] QALQON_VPS_URL kiritilmagan! /etc/qalqon/vps.env yoki pi_config.json ni sozlang.")
        sys.exit(1)

    print("=" * 65)
    print(f"QALQON PI 5 -> VPS CLOUD UPLINK ({ROBOT_ID})")
    print(f"VPS Manzil: {RAW_VPS_URL} | PTZ FPS: {PTZ_FPS} (max {PTZ_MAX_WIDTH}px)")
    print("=" * 65)

    backoff = 1.5
    while True:
        try:
            await run_uplink_session(ws_url)
            backoff = 1.5
        except Exception as e:
            print(f"[UPLINK] Aloqa uzildi ({e}). {backoff:.1f}s dan keyin qayta ulaniladi...")
            await asyncio.sleep(backoff)
            backoff = min(6.0, backoff * 1.4)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n[UPLINK] To'xtatildi.")
