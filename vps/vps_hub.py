#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
=============================================================================
QALQON — VPS Cloud Hub & Meta Quest 2 VR Relay Server (jarvis.nspi.uz)
=============================================================================
Vazifasi:
  1. Bitta HTTPS domenda QALQON veb-interfeysini (#hud, #vr, #controller, #admin)
     va barcha API/Video/WebSocket kanallarini uzatadi.
  2. Robot ichidagi Raspberry Pi 5 (4G/Wi-Fi da) serverga bitta shifrlangan
     WSS (/ws/robot) orqali ulanadi.
  3. Endpointlar:
       - /camera/*              -> 3-linzali PTZ kamera (lensHub & PTZ boshqaruv)
       - /ws                    -> Real-time Joystik / ESP32 / Status / GPS relay
       - /api/esp32/* & /cmd    -> ESP32 harakat buyruqlari
       - /api/pi/config         -> Raspberry Pi 5 doimiy konfiguratsiyasi (1 marta sozlash)
=============================================================================
"""

import os
import hmac
import json
import time
import asyncio
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

ROBOT_TOKEN = os.environ.get("QALQON_ROBOT_TOKEN", "").strip()
DEFAULT_ROBOT_ID = os.environ.get("QALQON_DEFAULT_ROBOT_ID", "QALQON-01").strip() or "QALQON-01"
FRAME_STALE_SEC = float(os.environ.get("QALQON_FRAME_STALE_SEC", "6.0"))

REPO_ROOT = Path(os.environ.get("QALQON_STATIC_DIR", str(Path(__file__).resolve().parent.parent)))

CH_WEBCAM_JPEG = 0x01
CH_PTZ_JPEG = 0x02


class RobotSlot:
    def __init__(self, robot_id: str):
        self.robot_id = robot_id
        self.ws: Optional[WebSocket] = None
        self.connected = False
        self.connected_at = 0.0
        self.last_seen_at = 0.0

        # USB Web kamera (Pi 5 /dev/video0 -> past kechikishli haydash uchun)
        self.webcam_jpg: Optional[bytes] = None
        self.webcam_seq = 0
        self.webcam_at = 0.0
        self.webcam_event = asyncio.Event()
        self.webcam_fps = 0.0
        self._webcam_frames = 0
        self._webcam_fps_t0 = time.monotonic()
        self.webcam_meta: Dict[str, Any] = {}

        # PTZ 3-linzali kamera (ustma-ust 3 ta 16:9 kadr)
        self.ptz_jpg: Optional[bytes] = None
        self.ptz_seq = 0
        self.ptz_at = 0.0
        self.ptz_event = asyncio.Event()
        self.ptz_fps = 0.0
        self._ptz_frames = 0
        self._ptz_fps_t0 = time.monotonic()

        self.ptz_meta: Dict[str, Any] = {"video": {"running": False, "connected": False, "lenses": 3}, "ptz": True, "ptz_lens": 0}
        self.esp32_meta: Dict[str, Any] = {}
        self.watchdog_meta: Dict[str, Any] = {}
        self.remote_meta: Dict[str, Any] = {}
        self.pi_config: Dict[str, Any] = {
            "robot_id": robot_id,
            "vps_url": "https://jarvis.nspi.uz",
            "vps_token": "",
            "admin_token": "qalqon123",
            "default_speed": 2,
            "remote_allowed": True,
            "remote_max_speed": 2,
            "ptz_host": "192.168.1.100",
        }
        self.ptz_presets: List[Dict[str, str]] = []
        self.patrol_mode = "MANUAL"
        self.strobe = False
        self.siren = False
        self.siren_tone: Optional[str] = None
        self.gps: Dict[str, Any] = {}
        self.nav: Dict[str, Any] = {}
        self._send_lock = asyncio.Lock()

    def push_webcam_frame(self, jpg: bytes):
        now = time.time()
        self.webcam_jpg = jpg
        self.webcam_seq += 1
        self.webcam_at = now
        self.last_seen_at = now
        self._webcam_frames += 1
        mono = time.monotonic()
        if mono - self._webcam_fps_t0 >= 1.5:
            self.webcam_fps = round(self._webcam_frames / (mono - self._webcam_fps_t0), 1)
            self._webcam_frames = 0
            self._webcam_fps_t0 = mono
        self.webcam_event.set()
        self.webcam_event.clear()

    def push_ptz_frame(self, jpg: bytes):
        now = time.time()
        self.ptz_jpg = jpg
        self.ptz_seq += 1
        self.ptz_at = now
        self.last_seen_at = now
        self._ptz_frames += 1
        mono = time.monotonic()
        if mono - self._ptz_fps_t0 >= 1.5:
            self.ptz_fps = round(self._ptz_frames / (mono - self._ptz_fps_t0), 1)
            self._ptz_frames = 0
            self._ptz_fps_t0 = mono
        self.ptz_event.set()
        self.ptz_event.clear()

    async def send_command(self, payload: Dict[str, Any]) -> bool:
        ws = self.ws
        if not self.connected or ws is None:
            return False
        try:
            async with self._send_lock:
                await ws.send_text(json.dumps(payload, separators=(",", ":")))
            return True
        except Exception:
            return False

    def webcam_status(self) -> Dict[str, Any]:
        now = time.time()
        age = round(now - self.webcam_at, 2) if self.webcam_at > 0 else None
        fresh = self.connected and self.webcam_jpg is not None and (age is not None and age < FRAME_STALE_SEC)
        meta = self.webcam_meta or {}
        err = None
        if not self.connected:
            err = f"Robot ({self.robot_id}) VPS serverga ulanmagan"
        elif not fresh:
            err = meta.get("error") or "USB vebkamera kadri kutilmoqda..."
        return {
            "running": self.connected,
            "connected": fresh,
            "device": meta.get("device"),
            "width": meta.get("width") or 640,
            "height": meta.get("height") or 480,
            "fps": self.webcam_fps if fresh else 0.0,
            "last_frame_age": age,
            "error": err,
        }

    def ptz_status(self) -> Dict[str, Any]:
        now = time.time()
        age = round(now - self.ptz_at, 2) if self.ptz_at > 0 else None
        fresh = self.connected and self.ptz_jpg is not None and (age is not None and age < FRAME_STALE_SEC)
        raw_video = (self.ptz_meta or {}).get("video") or {}
        err = None
        if not self.connected:
            err = f"Robot ({self.robot_id}) VPS serverga ulanmagan"
        elif not fresh:
            err = raw_video.get("error") or "PTZ kameradan kadr kutilmoqda..."
        return {
            "video": {
                "running": self.connected,
                "connected": fresh,
                "width": raw_video.get("width") or 960,
                "height": raw_video.get("height") or 1620,
                "lenses": raw_video.get("lenses") or 3,
                "fps": self.ptz_fps,
                "last_frame_age": age,
                "error": err,
            },
            "ptz": bool((self.ptz_meta or {}).get("ptz", True)) and self.connected,
            "ptz_lens": int((self.ptz_meta or {}).get("ptz_lens", 0)),
        }


robots: Dict[str, RobotSlot] = {DEFAULT_ROBOT_ID: RobotSlot(DEFAULT_ROBOT_ID)}


def get_robot(robot_id: Optional[str] = None) -> RobotSlot:
    rid = (robot_id or "").strip()
    if rid:
        if rid not in robots:
            robots[rid] = RobotSlot(rid)
        return robots[rid]
    if DEFAULT_ROBOT_ID in robots and robots[DEFAULT_ROBOT_ID].connected:
        return robots[DEFAULT_ROBOT_ID]
    for slot in robots.values():
        if slot.connected:
            return slot
    return robots[DEFAULT_ROBOT_ID]


def verify_robot_token(provided: Optional[str]) -> bool:
    if not ROBOT_TOKEN:
        return True
    if not provided:
        return False
    return hmac.compare_digest(provided.strip(), ROBOT_TOKEN)


app = FastAPI(title="QALQON VPS Cloud Relay & VR Hub", version="4.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
@app.get("/api/health")
def health():
    online = [r.robot_id for r in robots.values() if r.connected]
    return {"ok": True, "status": "healthy", "mode": "vps_cloud_relay", "robots_online": online}


@app.get("/api/robots")
def list_robots():
    now = time.time()
    out = []
    for slot in robots.values():
        out.append({
            "robot_id": slot.robot_id,
            "online": slot.connected,
            "last_seen_age": round(now - slot.last_seen_at, 1) if slot.last_seen_at > 0 else None,
            "ptz_fps": slot.ptz_fps,
        })
    return {"robots": out}


# ===========================================================================
# 1. ROBOT UPLINK (Raspberry Pi 5 -> VPS, faqat chiquvchi WSS 443!)
# ===========================================================================
@app.websocket("/ws/robot")
async def robot_uplink_ws(websocket: WebSocket):
    robot_id = (websocket.query_params.get("robot_id") or DEFAULT_ROBOT_ID).strip() or DEFAULT_ROBOT_ID
    token = (
        websocket.query_params.get("token")
        or websocket.headers.get("x-qalqon-token")
        or (websocket.headers.get("authorization", "").removeprefix("Bearer ").strip())
    )

    if not verify_robot_token(token):
        await websocket.close(code=1008, reason="Invalid robot token")
        return

    await websocket.accept()
    slot = get_robot(robot_id)

    if slot.ws is not None and slot.ws is not websocket:
        try:
            await slot.ws.close(code=1000, reason="Replaced by new uplink")
        except Exception:
            pass

    slot.ws = websocket
    slot.connected = True
    slot.connected_at = time.time()
    slot.last_seen_at = time.time()
    print(f"[VPS-UPLINK] Robot ulandi: {robot_id}")

    try:
        while True:
            msg = await websocket.receive()
            if msg["type"] == "websocket.disconnect":
                break

            raw_bytes = msg.get("bytes")
            if raw_bytes and len(raw_bytes) > 1:
                if raw_bytes[0] == CH_WEBCAM_JPEG:
                    slot.push_webcam_frame(raw_bytes[1:])
                elif raw_bytes[0] == CH_PTZ_JPEG:
                    slot.push_ptz_frame(raw_bytes[1:])
                continue

            raw_text = msg.get("text")
            if raw_text:
                slot.last_seen_at = time.time()
                try:
                    data = json.loads(raw_text)
                    mtype = data.get("type")
                    if mtype == "telemetry":
                        if isinstance(data.get("ptz"), dict):
                            slot.ptz_meta = data["ptz"]
                        if isinstance(data.get("webcam"), dict):
                            slot.webcam_meta = data["webcam"]
                        if isinstance(data.get("esp32"), dict):
                            slot.esp32_meta = data["esp32"]
                        if isinstance(data.get("watchdog"), dict):
                            slot.watchdog_meta = data["watchdog"]
                        if isinstance(data.get("remote"), dict):
                            slot.remote_meta = data["remote"]
                        if isinstance(data.get("pi_config"), dict) and data["pi_config"]:
                            slot.pi_config = data["pi_config"]
                        if "mode" in data:
                            slot.patrol_mode = str(data["mode"]).upper()
                        if "strobe" in data:
                            slot.strobe = bool(data["strobe"])
                        if "siren" in data:
                            slot.siren = bool(data["siren"])
                        if "siren_tone" in data:
                            slot.siren_tone = data["siren_tone"]
                    elif mtype == "presets" and isinstance(data.get("presets"), list):
                        slot.ptz_presets = data["presets"]
                    elif mtype == "ping":
                        await slot.send_command({"type": "pong", "t": data.get("t")})
                except Exception:
                    pass
    except WebSocketDisconnect:
        pass
    except Exception as e:
        print(f"[VPS-UPLINK] Robot xatosi ({robot_id}): {e}")
    finally:
        if slot.ws is websocket:
            slot.ws = None
            slot.connected = False
            slot.ptz_event.set()
            slot.ptz_event.clear()
            slot.webcam_event.set()
            slot.webcam_event.clear()
        print(f"[VPS-UPLINK] Robot uzildi: {robot_id}")


# ===========================================================================
# 2. OPERATOR & META QUEST 2 WEBSOCKET (/ws)
# ===========================================================================
@app.websocket("/ws")
async def operator_ws(websocket: WebSocket):
    robot_id = websocket.query_params.get("robot_id")
    await websocket.accept()

    async def sender_loop():
        while True:
            cur = get_robot(robot_id)
            payload: Dict[str, Any] = {
                "robot_id": cur.robot_id,
                "robot_online": cur.connected,
                "mode": cur.patrol_mode,
                "strobe": cur.strobe,
                "siren": cur.siren,
                "siren_tone": cur.siren_tone,
                "esp32": cur.esp32_meta,
                "watchdog": cur.watchdog_meta,
                "remote": cur.remote_meta,
            }
            if cur.gps:
                payload["gps"] = cur.gps
            if cur.nav:
                payload["nav"] = cur.nav
            await websocket.send_text(json.dumps(payload, separators=(",", ":")))
            await asyncio.sleep(0.1)

    async def receiver_loop():
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
                cur = get_robot(robot_id)
                mtype = msg.get("type")
                if mtype in ("joystick", "cmd", "speed", "ptz_move", "ptz_stop", "ptz_preset", "patrol_mode", "strobe", "siren", "radio"):
                    if mtype == "patrol_mode":
                        cur.patrol_mode = str(msg.get("mode", "MANUAL")).upper()
                    elif mtype == "strobe":
                        cur.strobe = bool(msg.get("state", not cur.strobe))
                    elif mtype == "siren":
                        tone_val = msg.get("tone")
                        state_val = msg.get("state")
                        if tone_val in ("A", "B", "C", "D") and state_val is not False:
                            cur.siren = True
                            cur.siren_tone = tone_val
                        elif state_val is False or tone_val in ("", "off", "none", None) and state_val is not True:
                            cur.siren = False
                            cur.siren_tone = None
                        else:
                            cur.siren = bool(state_val) if state_val is not None else (not cur.siren)
                            cur.siren_tone = (tone_val if cur.siren and tone_val in ("A", "B", "C", "D") else ("A" if cur.siren else None))
                    elif mtype == "cmd" and msg.get("cmd") not in ("HEARTBEAT", "H", "PING"):
                        cur.patrol_mode = "MANUAL"
                    await cur.send_command(msg)
                elif mtype in ("tablet_telemetry", "gps"):
                    if "gps" in msg and isinstance(msg["gps"], dict):
                        cur.gps = msg["gps"]
                    if "nav" in msg and isinstance(msg["nav"], dict):
                        cur.nav = msg["nav"]
                    await cur.send_command(msg)
            except Exception:
                pass

    send_task = asyncio.create_task(sender_loop())
    recv_task = asyncio.create_task(receiver_loop())
    try:
        _, pending = await asyncio.wait([send_task, recv_task], return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
    except (WebSocketDisconnect, Exception):
        send_task.cancel()
        recv_task.cancel()


# ===========================================================================
# 3. STATUS, GPS & PI PERSISTENT CONFIG ENDPOINTLARI
# ===========================================================================
@app.get("/api/status")
def api_status(robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    return {
        "status": "ONLINE" if slot.connected else "DISCONNECTED",
        "cloud_relay": True,
        "robot_id": slot.robot_id,
        "robot_online": slot.connected,
        "mode": slot.patrol_mode,
        "strobe": slot.strobe,
        "siren": slot.siren,
        "siren_tone": slot.siren_tone,
        "gps": slot.gps,
        "nav": slot.nav,
        "ptz": slot.ptz_status(),
        "webcam": slot.webcam_status(),
        "esp32": slot.esp32_meta,
        "watchdog": slot.watchdog_meta,
        "remote": slot.remote_meta,
    }


@app.get("/api/remote/status")
def api_remote_status(request: Request, token: Optional[str] = None, robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    expected = str(slot.pi_config.get("admin_token") or os.environ.get("QALQON_ADMIN_TOKEN", "qalqon123")).strip() or "qalqon123"
    provided = str(request.headers.get("x-admin-token") or token or "").strip()
    if not provided or not hmac.compare_digest(provided, expected):
        return JSONResponse(status_code=401, content={"ok": False, "reason": "unauthorized", "message": "Admin token noto'g'ri"})

    meta = slot.remote_meta if isinstance(slot.remote_meta, dict) and slot.remote_meta else {}
    return {
        "allowed": bool(meta.get("allowed", slot.pi_config.get("remote_allowed", True))),
        "token_set": True,
        "admin_active": bool(meta.get("admin_active", False)),
        "local_hold": bool(meta.get("local_hold", False)),
        "lease_active": bool(meta.get("lease_active", False)),
        "lease_ms": int(meta.get("lease_ms", 700)),
        "max_speed": int(meta.get("max_speed", slot.pi_config.get("remote_max_speed", 2))),
        "last": meta.get("last"),
        "events": meta.get("events", []),
        "robot_online": slot.connected,
    }


@app.get("/api/pi/config")
def api_pi_config_get(robot_id: Optional[str] = None):
    return get_robot(robot_id).pi_config


@app.post("/api/pi/config")
async def api_pi_config_post(request: Request, robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"ok": False, "message": "Noto'g'ri JSON"})
    if isinstance(body, dict):
        slot.pi_config = {**slot.pi_config, **body}
    ok = await slot.send_command({"type": "save_pi_config", "config": body})
    if not ok:
        return JSONResponse(status_code=503, content={"ok": False, "message": "Robot VPS ga ulanmagan"})
    return {"ok": True, "config": slot.pi_config}


@app.api_route("/api/gps", methods=["GET", "POST"])
async def api_gps_route(request: Request, robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    if request.method == "POST":
        try:
            body = await request.json()
            if "gps" in body and isinstance(body["gps"], dict):
                slot.gps = body["gps"]
            if "nav" in body and isinstance(body["nav"], dict):
                slot.nav = body["nav"]
            await slot.send_command({"type": "tablet_telemetry", "gps": slot.gps, "nav": slot.nav})
            return {"ok": True, "gps": slot.gps, "nav": slot.nav}
        except Exception as e:
            return JSONResponse(status_code=400, content={"error": str(e)})
    return {"gps": slot.gps, "nav": slot.nav}


# ===========================================================================
# 4. PTZ 3-LINZALI KAMERA & BOSHQARUV ENDPOINTLARI (/camera/*)
# ===========================================================================
@app.get("/webcam/status")
def webcam_status_route(robot_id: Optional[str] = None):
    return JSONResponse(
        content=get_robot(robot_id).webcam_status(),
        headers={"Cache-Control": "no-store", "Access-Control-Allow-Origin": "*"},
    )


@app.get("/webcam/snapshot.jpg")
def webcam_snapshot_route(robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    if not slot.webcam_jpg:
        return JSONResponse(status_code=503, content={"error": "USB vebkamera kadri hali kelmadi"})
    return Response(
        content=slot.webcam_jpg,
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store", "Access-Control-Allow-Origin": "*"},
    )


@app.get("/webcam/stream")
@app.get("/stream.mjpg")
async def webcam_stream_route(request: Request, robot_id: Optional[str] = None):
    async def gen():
        last_seq = -1
        try:
            while True:
                if await request.is_disconnected():
                    break
                slot = get_robot(robot_id)
                if slot.webcam_jpg and slot.webcam_seq != last_seq:
                    last_seq = slot.webcam_seq
                    jpg = slot.webcam_jpg
                    yield (
                        b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                        + str(len(jpg)).encode("ascii")
                        + b"\r\n\r\n"
                        + jpg
                        + b"\r\n"
                    )
                try:
                    await asyncio.wait_for(slot.webcam_event.wait(), timeout=1.0)
                except asyncio.TimeoutError:
                    pass
        except (asyncio.CancelledError, GeneratorExit):
            pass

    return StreamingResponse(
        gen(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "X-Accel-Buffering": "no",
            "Access-Control-Allow-Origin": "*",
        },
    )


@app.get("/camera/status")
def camera_status(robot_id: Optional[str] = None):
    return JSONResponse(
        content=get_robot(robot_id).ptz_status(),
        headers={"Cache-Control": "no-store", "Access-Control-Allow-Origin": "*"},
    )


@app.get("/camera/snapshot.jpg")
def camera_snapshot(robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    if not slot.ptz_jpg:
        return JSONResponse(status_code=503, content={"error": "PTZ kamera kadri hali kelmadi"})
    return Response(
        content=slot.ptz_jpg,
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store", "Access-Control-Allow-Origin": "*"},
    )


@app.get("/camera/stream")
async def camera_stream(request: Request, robot_id: Optional[str] = None):
    async def gen():
        last_seq = -1
        try:
            while True:
                if await request.is_disconnected():
                    break
                slot = get_robot(robot_id)
                if slot.ptz_jpg and slot.ptz_seq != last_seq:
                    last_seq = slot.ptz_seq
                    jpg = slot.ptz_jpg
                    yield (
                        b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                        + str(len(jpg)).encode("ascii")
                        + b"\r\n\r\n"
                        + jpg
                        + b"\r\n"
                    )
                try:
                    await asyncio.wait_for(slot.ptz_event.wait(), timeout=1.0)
                except asyncio.TimeoutError:
                    pass
        except (asyncio.CancelledError, GeneratorExit):
            pass

    return StreamingResponse(
        gen(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "X-Accel-Buffering": "no",
            "Access-Control-Allow-Origin": "*",
        },
    )


@app.post("/camera/ptz/move")
async def camera_ptz_move(request: Request, robot_id: Optional[str] = None):
    body = await request.json()
    ok = await get_robot(robot_id).send_command({
        "type": "ptz_move",
        "pan": float(body.get("pan", 0)),
        "tilt": float(body.get("tilt", 0)),
        "zoom": float(body.get("zoom", 0)),
        "duration": float(body.get("duration", 0.7)),
        "direction": body.get("direction"),
        "speed": float(body.get("speed", 0.6)),
    })
    return JSONResponse(status_code=200 if ok else 503, content={"ok": ok})


@app.post("/camera/ptz/stop")
async def camera_ptz_stop(robot_id: Optional[str] = None):
    ok = await get_robot(robot_id).send_command({"type": "ptz_stop"})
    return JSONResponse(status_code=200 if ok else 503, content={"ok": ok})


@app.get("/camera/ptz/presets")
def camera_ptz_presets(robot_id: Optional[str] = None):
    return get_robot(robot_id).ptz_presets


@app.post("/camera/ptz/presets/{token}/goto")
async def camera_ptz_preset_goto(token: str, robot_id: Optional[str] = None):
    ok = await get_robot(robot_id).send_command({"type": "ptz_preset", "token": token})
    return JSONResponse(status_code=200 if ok else 503, content={"ok": ok})


# ===========================================================================
# 5. ESP32 MOTOR, PATRUL, MIGALKA & SIRENA ENDPOINTLARI
# ===========================================================================
@app.get("/cmd")
async def esp32_cmd_get(c: str = "S", speed: Optional[int] = None, robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    if speed is not None:
        ok = await slot.send_command({"type": "speed", "speed": int(speed)})
        return {"ok": ok, "speed": speed}
    ok = await slot.send_command({"type": "cmd", "cmd": c})
    return {"ok": ok, "cmd": c}


@app.get("/move")
async def esp32_move_get(dir: Optional[str] = None, x: Optional[int] = None, y: Optional[int] = None, robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    if x is not None or y is not None:
        ok = await slot.send_command({"type": "joystick", "x": x or 0, "y": y or 0})
        return {"ok": ok, "x": x or 0, "y": y or 0}
    ok = await slot.send_command({"type": "cmd", "cmd": dir or "S"})
    return {"ok": ok, "cmd": dir or "S"}


@app.post("/api/esp32/cmd")
async def esp32_cmd_post(request: Request, robot_id: Optional[str] = None):
    body = await request.json()
    cmd = str(body.get("cmd", "S"))
    ok = await get_robot(robot_id).send_command({"type": "cmd", "cmd": cmd})
    return {"ok": ok, "cmd": cmd}


@app.post("/api/esp32/joystick")
async def esp32_joystick_post(request: Request, robot_id: Optional[str] = None):
    body = await request.json()
    x, y = int(body.get("x", 0)), int(body.get("y", 0))
    ok = await get_robot(robot_id).send_command({"type": "joystick", "x": x, "y": y})
    return {"ok": ok, "x": x, "y": y}


@app.post("/api/esp32/speed")
async def esp32_speed_post(request: Request, robot_id: Optional[str] = None):
    body = await request.json()
    speed = int(body.get("speed", 2))
    ok = await get_robot(robot_id).send_command({"type": "speed", "speed": speed})
    return {"ok": ok, "speed": speed}


@app.api_route("/api/patrol/mode", methods=["GET", "POST"])
async def api_patrol_mode(request: Request, mode: Optional[str] = None, robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    if request.method == "POST":
        target_mode = mode
        if not target_mode:
            try:
                body = await request.json()
                target_mode = body.get("mode")
            except Exception:
                pass
        if target_mode:
            slot.patrol_mode = str(target_mode).upper()
            ok = await slot.send_command({"type": "patrol_mode", "mode": slot.patrol_mode})
            return {"ok": ok, "mode": slot.patrol_mode}
    return {"mode": slot.patrol_mode, "robot_id": slot.robot_id}


@app.api_route("/strobe", methods=["GET", "POST"])
async def api_strobe(request: Request, state: Optional[str] = None, robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    target = None
    if state is not None:
        target = state.lower() in ("1", "true", "on")
    elif request.method == "POST":
        try:
            body = await request.json()
            if "state" in body:
                target = bool(body["state"])
            elif "strobe" in body:
                target = bool(body["strobe"])
        except Exception:
            pass
    if target is None:
        target = not slot.strobe
    slot.strobe = target
    ok = await slot.send_command({"type": "strobe", "state": slot.strobe})
    return {"ok": ok, "strobe": slot.strobe}


@app.api_route("/siren", methods=["GET", "POST"])
async def api_siren(request: Request, state: Optional[str] = None, tone: Optional[str] = None, robot_id: Optional[str] = None):
    slot = get_robot(robot_id)
    target = None
    if state is not None:
        target = state.lower() in ("1", "true", "on")
    if request.method == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict):
                if "state" in body and body["state"] is not None:
                    target = bool(body["state"])
                elif "siren" in body and body["siren"] is not None:
                    target = bool(body["siren"])
                if "tone" in body:
                    tone = body["tone"]
        except Exception:
            pass
    t_clean = str(tone).strip().upper() if tone is not None else None
    if t_clean in ("A", "B", "C", "D") and target is not False:
        slot.siren = True
        slot.siren_tone = t_clean
    elif target is True:
        slot.siren = True
        slot.siren_tone = slot.siren_tone or "A"
    elif target is False or (t_clean is not None and t_clean in ("", "OFF", "NONE", "NULL")):
        slot.siren = False
        slot.siren_tone = None
    else:
        slot.siren = not slot.siren
        slot.siren_tone = "A" if slot.siren else None
    ok = await slot.send_command({"type": "siren", "state": slot.siren, "tone": slot.siren_tone})
    return {"ok": ok, "siren": slot.siren, "tone": slot.siren_tone}


@app.post("/api/radio")
async def api_radio_relay(request: Request, robot_id: Optional[str] = None):
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"ok": False, "message": "Noto'g'ri JSON"})
    audio = str((body or {}).get("audio", ""))
    mime = str((body or {}).get("mime", "audio/webm"))
    ms = int((body or {}).get("ms", 0) or 0)
    if not audio or len(audio) > 500_000:
        return JSONResponse(status_code=400, content={"ok": False, "message": "Audio bo'sh yoki juda katta"})
    ok = await get_robot(robot_id).send_command({"type": "radio", "audio": audio, "mime": mime, "ms": ms})
    return JSONResponse(status_code=200 if ok else 503, content={"ok": ok})


# ===========================================================================
# 6. STATIK FRONTEND SAYT (React HUD + Meta Quest 2 VR)
# ===========================================================================
for folder in ("assets", "images"):
    folder_path = REPO_ROOT / folder
    if folder_path.is_dir():
        app.mount(f"/{folder}", StaticFiles(directory=str(folder_path)), name=folder)

for static_file in ("favicon.svg", "shield.svg", "icons.svg"):
    sf_path = REPO_ROOT / static_file
    if sf_path.is_file():
        def _make_static(p: Path = sf_path):
            return lambda: FileResponse(str(p))
        app.add_api_route(f"/{static_file}", _make_static(), methods=["GET"])


@app.get("/")
@app.get("/robot")
@app.get("/operator")
@app.get("/hud")
def serve_index():
    index_file = REPO_ROOT / "index.html"
    if index_file.is_file():
        return FileResponse(str(index_file), headers={"Cache-Control": "no-cache"})
    return HTMLResponse("<h1>QALQON VPS Cloud Hub Faol</h1><p>index.html topilmadi.</p>")
