#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QALQON — Raspberry Pi 5 Native Audio Engine (Sirena A/B/C/D & Operator Ratsiyasi)
Planshet jarvis.nspi.uz da turganda ham Pi 5 ga ulangan Bluetooth/audio kalonka
orqali 24/7 ovoz chiqarish uchun (paplay / pw-play / aplay / ffplay).
"""

import os
import wave
import base64
import shutil
import tempfile
import threading
import queue
import subprocess
from pathlib import Path
from typing import Optional

import numpy as np

SAMPLE_RATE = 44100

SIREN_PRESETS = {
    "A": {"center": 1075.0, "depth": 425.0, "rate": 0.25, "lfo": "triangle", "sec": 4.0},
    "B": {"center": 1075.0, "depth": 425.0, "rate": 3.3, "lfo": "triangle", "sec": 3.0},
    "C": {"center": 825.0, "depth": 175.0, "rate": 1.1, "lfo": "square", "sec": 4.0 / 1.1},
    "D": {"center": 1300.0, "depth": 400.0, "rate": 12.0, "lfo": "sawtooth", "sec": 2.0},
}

MIME_EXT_MAP = {
    "audio/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/mp4": ".m4a",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/mpeg": ".mp3",
}


class PiAudioPlayer:
    """Raspberry Pi 5 audio chiqish boshqaruvchisi (Sirena sikli + Ratsiya navbati)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._siren_tone: Optional[str] = None
        self._siren_stop_ev = threading.Event()
        self._siren_thread: Optional[threading.Thread] = None
        self._siren_proc: Optional[subprocess.Popen] = None

        self._radio_queue: "queue.Queue[tuple[str, str]]" = queue.Queue(maxsize=12)
        self._radio_playing = False
        self._radio_thread = threading.Thread(target=self._radio_worker, daemon=True)
        self._radio_thread.start()

    @staticmethod
    def _find_wav_player() -> Optional[str]:
        for cmd in ("paplay", "pw-play", "aplay", "ffplay"):
            if shutil.which(cmd):
                return cmd
        return None

    @staticmethod
    def _play_cmd(player: str, path: str) -> list[str]:
        if player == "ffplay":
            return ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", path]
        if player == "aplay":
            return ["aplay", "-q", path]
        return [player, path]

    @staticmethod
    def _ensure_siren_wav(tone: str) -> str:
        t_key = tone if tone in SIREN_PRESETS else "A"
        out_path = Path(tempfile.gettempdir()) / f"qalqon_siren_{t_key}.wav"
        if out_path.is_file() and out_path.stat().st_size > 1024:
            return str(out_path)

        p = SIREN_PRESETS[t_key]
        n = int(round(p["sec"] * SAMPLE_RATE))
        t = np.arange(n, dtype=np.float64) / SAMPLE_RATE

        phase_lfo = (p["rate"] * t) % 1.0
        lfo_type = p["lfo"]
        if lfo_type == "triangle":
            lfo = 1.0 - 4.0 * np.abs(phase_lfo - 0.5)
        elif lfo_type == "square":
            lfo = np.where(phase_lfo < 0.5, 1.0, -1.0)
        else:
            lfo = 2.0 * phase_lfo - 1.0

        inst_freq = p["center"] + p["depth"] * lfo
        phi = np.cumsum(inst_freq) / SAMPLE_RATE
        frac = phi % 1.0
        sq = np.where(frac < 0.5, 1.0, -1.0)
        saw = 2.0 * frac - 1.0

        sig = 0.55 * sq + 0.35 * saw
        # Soft clip & normalize ~0.85 peak for loud, clean horn playback
        sig = np.tanh(sig * 1.4)
        peak = float(np.max(np.abs(sig))) or 1.0
        pcm = np.int16(np.clip((sig / peak) * 0.85, -1.0, 1.0) * 32767)

        tmp_wav = out_path.with_suffix(".tmp.wav")
        with wave.open(str(tmp_wav), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(pcm.tobytes())
        os.replace(tmp_wav, out_path)
        return str(out_path)

    @staticmethod
    def _stop_proc(proc: Optional[subprocess.Popen]) -> None:
        if proc is None:
            return
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
        except Exception:
            pass

    def start_siren(self, tone: str = "A") -> bool:
        t_key = str(tone or "A").strip().upper()
        if t_key not in SIREN_PRESETS:
            t_key = "A"

        self.stop_siren()
        player = self._find_wav_player()
        if not player:
            return False

        wav_path = self._ensure_siren_wav(t_key)
        stop_ev = threading.Event()
        with self._lock:
            self._siren_tone = t_key
            self._siren_stop_ev = stop_ev

        def _loop() -> None:
            cmd = self._play_cmd(player, wav_path)
            while not stop_ev.is_set():
                proc = None
                try:
                    proc = subprocess.Popen(
                        cmd,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                    with self._lock:
                        if stop_ev.is_set():
                            self._stop_proc(proc)
                            break
                        self._siren_proc = proc
                    while proc.poll() is None:
                        if stop_ev.wait(0.05):
                            self._stop_proc(proc)
                            break
                except Exception:
                    if stop_ev.wait(0.5):
                        break
                finally:
                    with self._lock:
                        if self._siren_proc is proc:
                            self._siren_proc = None

        th = threading.Thread(target=_loop, daemon=True)
        with self._lock:
            self._siren_thread = th
        th.start()
        return True

    def stop_siren(self) -> None:
        with self._lock:
            self._siren_stop_ev.set()
            proc = self._siren_proc
            self._siren_proc = None
            self._siren_tone = None
        self._stop_proc(proc)

    def play_radio(self, audio_b64: str, mime: str = "audio/webm") -> bool:
        if not audio_b64 or len(audio_b64) > 500_000:
            return False
        try:
            self._radio_queue.put_nowait((audio_b64, str(mime or "audio/webm")))
            return True
        except queue.Full:
            return False

    def _radio_worker(self) -> None:
        while True:
            audio_b64, mime = self._radio_queue.get()
            self._radio_playing = True
            in_path: Optional[str] = None
            wav_path: Optional[str] = None
            try:
                raw = base64.b64decode(audio_b64, validate=False)
                if not raw:
                    continue
                base_mime = mime.split(";", 1)[0].strip().lower()
                ext = MIME_EXT_MAP.get(base_mime, ".webm")
                fd, in_path = tempfile.mkstemp(prefix="qalqon_radio_", suffix=ext)
                with os.fdopen(fd, "wb") as f:
                    f.write(raw)

                ffmpeg = shutil.which("ffmpeg")
                player = self._find_wav_player()
                if ffmpeg and player and player != "ffplay":
                    fd_w, wav_path = tempfile.mkstemp(prefix="qalqon_radio_", suffix=".wav")
                    os.close(fd_w)
                    res = subprocess.run(
                        [
                            ffmpeg,
                            "-y",
                            "-loglevel",
                            "quiet",
                            "-i",
                            in_path,
                            "-af",
                            "highpass=f=420,lowpass=f=2900,volume=2.2,acompressor=threshold=-20dB:ratio=6",
                            "-ar",
                            "44100",
                            "-ac",
                            "1",
                            wav_path,
                        ],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=10,
                    )
                    if res.returncode == 0 and os.path.isfile(wav_path):
                        subprocess.run(
                            self._play_cmd(player, wav_path),
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=25,
                        )
                        continue

                if shutil.which("ffplay"):
                    subprocess.run(
                        ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", in_path],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=25,
                    )
                elif shutil.which("mpv"):
                    subprocess.run(
                        ["mpv", "--no-video", "--really-quiet", in_path],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=25,
                    )
            except Exception:
                pass
            finally:
                self._radio_playing = False
                for p in (in_path, wav_path):
                    if p and os.path.isfile(p):
                        try:
                            os.remove(p)
                        except OSError:
                            pass
                self._radio_queue.task_done()

    def get_status(self) -> dict:
        player = self._find_wav_player()
        return {
            "available": bool(player or shutil.which("ffplay") or shutil.which("mpv")),
            "player": player or ("ffplay" if shutil.which("ffplay") else ("mpv" if shutil.which("mpv") else None)),
            "ffmpeg": bool(shutil.which("ffmpeg")),
            "siren_tone": self._siren_tone,
            "radio_playing": self._radio_playing,
            "radio_queued": self._radio_queue.qsize(),
        }


pi_audio = PiAudioPlayer()
