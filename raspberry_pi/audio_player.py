#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QALQON — Raspberry Pi 5 Native Audio Engine (Sirena A/B/C/D & Operator Ratsiyasi)
XFW-BT Bluetooth kalonkasi (PipeWire / PulseAudio) orqali 24/7 ovoz chiqaradi.
"""

import os
import re
import time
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
    """Raspberry Pi 5 audio chiqish boshqaruvchisi (Bluetooth XFW-BT + Sirena + Ratsiya)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._bt_target = os.environ.get("QALQON_BT_SPEAKER", "XFW-BT").strip() or "XFW-BT"
        self._bt_mac: Optional[str] = None
        self._active_sink: Optional[str] = None
        self._last_error: Optional[str] = None

        self._siren_tone: Optional[str] = None
        self._siren_stop_ev = threading.Event()
        self._siren_thread: Optional[threading.Thread] = None
        self._siren_proc: Optional[subprocess.Popen] = None

        self._radio_queue: "queue.Queue[tuple[str, str]]" = queue.Queue(maxsize=12)
        self._radio_playing = False
        self._radio_count = 0
        self._last_radio_bytes = 0
        self._last_radio_mime: Optional[str] = None
        self._last_radio_at: Optional[float] = None
        self._radio_thread = threading.Thread(target=self._radio_worker, daemon=True)
        self._radio_thread.start()

        if os.name == "posix":
            threading.Thread(target=self._bt_monitor_loop, daemon=True).start()

    def _bt_monitor_loop(self) -> None:
        time.sleep(1.5)
        while True:
            try:
                env = self._audio_env()
                sink = self._find_bt_sink(env)
                if sink:
                    if self._active_sink != sink:
                        self._prepare_sink(env)
                else:
                    self.connect_bluetooth()
            except Exception as e:
                self._last_error = f"BT auto-connect: {e}"
            time.sleep(10.0)

    @staticmethod
    def _audio_env() -> dict[str, str]:
        env = dict(os.environ)
        if os.name == "posix" and hasattr(os, "getuid"):
            uid = os.getuid()
            runtime_dir = f"/run/user/{uid}"
            if os.path.isdir(runtime_dir):
                env.setdefault("XDG_RUNTIME_DIR", runtime_dir)
                pulse_sock = f"{runtime_dir}/pulse/native"
                if os.path.exists(pulse_sock):
                    env.setdefault("PULSE_SERVER", f"unix:{pulse_sock}")
                dbus_sock = f"{runtime_dir}/bus"
                if os.path.exists(dbus_sock):
                    env.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path={dbus_sock}")
        return env

    @staticmethod
    def _find_wav_player() -> Optional[str]:
        for cmd in ("paplay", "pw-play", "aplay", "ffplay"):
            if shutil.which(cmd):
                return cmd
        return None

    def _find_bt_sink(self, env: dict[str, str]) -> Optional[str]:
        pactl = shutil.which("pactl")
        if not pactl:
            return None
        try:
            res = subprocess.run(
                [pactl, "list", "short", "sinks"],
                env=env,
                capture_output=True,
                text=True,
                timeout=3,
            )
            if res.returncode != 0:
                if res.stderr.strip():
                    self._last_error = f"pactl: {res.stderr.strip()}"
                return None

            bluez_sinks: list[str] = []
            for line in res.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) < 2:
                    parts = line.split()
                if len(parts) >= 2:
                    sname = parts[1].strip()
                    if "bluez" in sname.lower():
                        bluez_sinks.append(sname)

            if not bluez_sinks:
                return None

            target_clean = re.sub(r"[^a-z0-9]", "", self._bt_target.lower())
            mac_clean = self._bt_mac.lower().replace(":", "_") if self._bt_mac else ""
            for sname in bluez_sinks:
                s_low = sname.lower()
                if (mac_clean and mac_clean in s_low) or (target_clean and target_clean in re.sub(r"[^a-z0-9]", "", s_low)):
                    return sname
            return bluez_sinks[0]
        except Exception as e:
            self._last_error = f"pactl xato: {e}"
            return None

    def _prepare_sink(self, env: Optional[dict[str, str]] = None) -> Optional[str]:
        use_env = env or self._audio_env()
        sink = self._find_bt_sink(use_env)
        pactl = shutil.which("pactl")
        bt_vol = os.environ.get("QALQON_BT_VOLUME", "85%").strip() or "85%"
        if sink and pactl:
            for args in (
                [pactl, "set-default-sink", sink],
                [pactl, "set-sink-mute", sink, "0"],
                [pactl, "set-sink-volume", sink, bt_vol],
            ):
                try:
                    subprocess.run(args, env=use_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)
                except Exception:
                    pass
        with self._lock:
            self._active_sink = sink
        return sink

    def connect_bluetooth(self, name: Optional[str] = None) -> dict:
        target = (name or self._bt_target or "XFW-BT").strip()
        env = self._audio_env()
        btctl = shutil.which("bluetoothctl")
        if btctl:
            try:
                res = subprocess.run(
                    [btctl, "devices"],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                mac: Optional[str] = None
                t_low = target.lower()
                for line in res.stdout.splitlines():
                    # Format: Device AA:BB:CC:DD:EE:FF XFW-BT
                    m = re.match(r"^\s*Device\s+([0-9A-Fa-f:]{17})\s+(.*)$", line)
                    if m:
                        dev_mac, dev_name = m.group(1), m.group(2).strip()
                        if t_low in dev_name.lower() or "xfw" in dev_name.lower():
                            mac = dev_mac
                            break
                if mac:
                    with self._lock:
                        self._bt_mac = mac
                    for cmd in ("trust", "connect"):
                        r2 = subprocess.run(
                            [btctl, cmd, mac],
                            env=env,
                            capture_output=True,
                            text=True,
                            timeout=10,
                        )
                        if r2.returncode == 0 and cmd == "connect":
                            self._last_error = None
                        elif r2.returncode != 0 and cmd == "connect":
                            msg = (r2.stderr or r2.stdout or "").strip()
                            if msg:
                                self._last_error = f"BT connect ({mac}): {msg}"
                    time.sleep(1.0)
                else:
                    self._last_error = f"Bluetooth qurilma '{target}' juftlanmagan (paired emas)"
            except Exception as e:
                self._last_error = f"bluetoothctl xato: {e}"
        self._prepare_sink(env)
        return self.get_status()

    @staticmethod
    def _play_cmd(player: str, path: str, sink: Optional[str] = None) -> list[str]:
        if player == "paplay":
            return ["paplay", f"--device={sink}", path] if sink else ["paplay", path]
        if player == "pw-play":
            return ["pw-play", f"--target={sink}", path] if sink else ["pw-play", path]
        if player == "ffplay":
            return ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", path]
        if player == "aplay":
            return ["aplay", "-q", path]
        return [player, path]

    @staticmethod
    def _ensure_siren_wav(tone: str) -> str:
        t_key = tone if tone in SIREN_PRESETS else "A"
        out_path = Path(tempfile.gettempdir()) / f"qalqon_siren_v3_{t_key}.wav"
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
        angle = 2.0 * np.pi * phi
        sig = np.sin(angle) + 0.30 * np.sin(2.0 * angle) + 0.15 * np.sin(3.0 * angle)
        sig = np.tanh(sig * 1.1)
        peak = float(np.max(np.abs(sig))) or 1.0
        wave_f = (sig / peak) * 0.45
        fade_n = min(int(0.02 * SAMPLE_RATE), n // 10)
        if fade_n > 1:
            ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, fade_n)))
            wave_f[:fade_n] *= ramp
            wave_f[-fade_n:] *= ramp[::-1]

        mono = np.int16(np.clip(wave_f, -1.0, 1.0) * 32767)
        stereo = np.ascontiguousarray(np.column_stack((mono, mono)), dtype=np.int16)

        tmp_wav = out_path.with_suffix(".tmp.wav")
        with wave.open(str(tmp_wav), "wb") as wf:
            wf.setnchannels(2)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(stereo.tobytes())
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

        with self._lock:
            if (
                self._siren_tone == t_key
                and self._siren_thread is not None
                and self._siren_thread.is_alive()
                and not self._siren_stop_ev.is_set()
            ):
                return True

        self.stop_siren()
        player = self._find_wav_player()
        if not player:
            self._last_error = "Audio player topilmadi (paplay / pw-play / aplay / ffplay)"
            return False

        env = self._audio_env()
        sink = self._prepare_sink(env)
        wav_path = self._ensure_siren_wav(t_key)
        stop_ev = threading.Event()
        with self._lock:
            self._siren_tone = t_key
            self._siren_stop_ev = stop_ev
            self._last_error = None

        def _loop() -> None:
            cmd = self._play_cmd(player, wav_path, sink)
            while not stop_ev.is_set():
                proc = None
                t0 = time.monotonic()
                try:
                    proc = subprocess.Popen(
                        cmd,
                        env=env,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE,
                        text=True,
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
                    if not stop_ev.is_set():
                        elapsed = time.monotonic() - t0
                        if proc.returncode not in (0, None, -15, -9) or elapsed < 0.3:
                            err_txt = (proc.stderr.read() if proc.stderr else "").strip()
                            if err_txt:
                                self._last_error = f"{player} xato ({proc.returncode}): {err_txt}"
                        if elapsed < 0.3 and stop_ev.wait(0.4):
                            break
                except Exception as e:
                    self._last_error = f"Sirena ijro xato: {e}"
                    if stop_ev.wait(0.5):
                        break
                finally:
                    if proc and proc.stderr:
                        try:
                            proc.stderr.close()
                        except Exception:
                            pass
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
        if not audio_b64 or len(audio_b64) > 2_500_000:
            self._last_error = "Ratsiya audio bo'sh yoki hajmi katta"
            print(f"[RADIO] rad etildi: len={len(audio_b64) if audio_b64 else 0} mime={mime}")
            return False
        try:
            self._radio_queue.put_nowait((audio_b64, str(mime or "audio/webm")))
            print(f"[RADIO] navbatga qo'yildi: len={len(audio_b64)} mime={mime}")
            return True
        except queue.Full:
            self._last_error = "Ratsiya navbati to'ldi"
            print("[RADIO] navbat to'ldi")
            return False

    def _run_play(self, cmd: list[str], env: dict[str, str], timeout: int = 25) -> bool:
        r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=timeout)
        if r.returncode != 0:
            err = (r.stderr or r.stdout or "").strip()
            self._last_error = f"{cmd[0]} ({r.returncode}): {err or 'ijro xatosi'}"
            return False
        return True

    _RNG = np.random.default_rng()

    @classmethod
    def _radio_noise(
        cls,
        seconds: float,
        sr: int = SAMPLE_RATE,
        low_hz: float = 1500.0,
        high_hz: float = 3600.0,
    ) -> np.ndarray:
        n = max(1, int(round(seconds * sr)))
        white = cls._RNG.standard_normal(n)
        spec = np.fft.rfft(white)
        freqs = np.fft.rfftfreq(n, 1.0 / sr)
        spec[(freqs < low_hz) | (freqs > high_hz)] = 0.0
        bp = np.fft.irfft(spec, n=n)
        peak = float(np.max(np.abs(bp))) or 1.0
        return bp / peak

    @classmethod
    def _squelch_burst(cls, seconds: float = 0.12, sr: int = SAMPLE_RATE) -> np.ndarray:
        bp = cls._radio_noise(seconds, sr, low_hz=1400.0, high_hz=3800.0)
        n = len(bp)
        t = np.arange(n, dtype=np.float64) / sr
        env = np.exp(-4.5 * t)
        fade_in = min(int(0.004 * sr), n)
        if fade_in > 1:
            env[:fade_in] *= np.linspace(0.0, 1.0, fade_in)
        return bp * env * 0.34

    @staticmethod
    def _roger_beep(sr: int = SAMPLE_RATE) -> np.ndarray:
        parts: list[np.ndarray] = []
        gap = np.zeros(int(round(0.018 * sr)), dtype=np.float64)
        tone_n = int(round(0.075 * sr))
        t = np.arange(tone_n, dtype=np.float64) / sr
        fade_n = min(int(round(0.008 * sr)), tone_n // 3)
        env = np.ones(tone_n, dtype=np.float64)
        if fade_n > 1:
            ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, fade_n)))
            env[:fade_n] *= ramp
            env[-fade_n:] *= ramp[::-1]
        for idx, freq in enumerate((1200.0, 1600.0)):
            if idx > 0:
                parts.append(gap)
            angle = 2.0 * np.pi * freq * t
            sig = np.sin(angle) + 0.25 * np.sin(3.0 * angle)
            peak = float(np.max(np.abs(sig))) or 1.0
            parts.append((sig / peak) * env * 0.30)
        return np.concatenate(parts)

    @classmethod
    def _apply_walkie_talkie_fx(cls, mono_wav_path: str, out_stereo_wav_path: str) -> bool:
        try:
            with wave.open(mono_wav_path, "rb") as wf:
                nframes = wf.getnframes()
                sr = wf.getframerate() or SAMPLE_RATE
                nch = wf.getnchannels()
                sw = wf.getsampwidth()
                raw = wf.readframes(nframes)
            if not raw or sw != 2:
                return False
            arr = np.frombuffer(raw, dtype=np.int16)
            if nch > 1:
                arr = arr.reshape(-1, nch).mean(axis=1)
            if len(arr) == 0:
                return False

            voice = arr.astype(np.float64) / 32768.0
            voice = np.tanh(voice * 2.2) / np.tanh(2.2)
            v_peak = float(np.max(np.abs(voice)))
            if v_peak > 0.01:
                voice = (voice / v_peak) * 0.50

            hiss = cls._radio_noise(len(voice) / sr, sr, low_hz=1800.0, high_hz=3600.0)
            if len(hiss) > len(voice):
                hiss = hiss[: len(voice)]
            elif len(hiss) < len(voice):
                hiss = np.pad(hiss, (0, len(voice) - len(hiss)))
            voice_with_hiss = voice + hiss * 0.025

            combined = np.concatenate([
                cls._squelch_burst(0.12, sr),
                cls._radio_noise(0.03, sr, low_hz=1800.0, high_hz=3600.0) * 0.025,
                voice_with_hiss,
                cls._radio_noise(0.04, sr, low_hz=1800.0, high_hz=3600.0) * 0.025,
                cls._roger_beep(sr),
                cls._squelch_burst(0.15, sr),
            ])
            c_peak = float(np.max(np.abs(combined))) or 1.0
            if c_peak > 0.52:
                combined = combined * (0.52 / c_peak)

            fade_n = min(int(round(0.005 * sr)), len(combined) // 10)
            if fade_n > 1:
                ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, fade_n)))
                combined[:fade_n] *= ramp
                combined[-fade_n:] *= ramp[::-1]

            mono_i16 = np.int16(np.clip(combined, -1.0, 1.0) * 32767)
            stereo = np.ascontiguousarray(np.column_stack((mono_i16, mono_i16)), dtype=np.int16)

            tmp_out = f"{out_stereo_wav_path}.tmp.wav"
            with wave.open(tmp_out, "wb") as wf_out:
                wf_out.setnchannels(2)
                wf_out.setsampwidth(2)
                wf_out.setframerate(sr)
                wf_out.writeframes(stereo.tobytes())
            os.replace(tmp_out, out_stereo_wav_path)
            return True
        except Exception as e:
            print(f"[RADIO] FX xato: {e}")
            return False

    def _radio_worker(self) -> None:
        while True:
            audio_b64, mime = self._radio_queue.get()
            self._radio_playing = True
            in_path: Optional[str] = None
            mono_wav_path: Optional[str] = None
            wav_path: Optional[str] = None
            try:
                raw = base64.b64decode(audio_b64, validate=False)
                if not raw:
                    continue
                self._last_radio_bytes = len(raw)
                self._last_radio_mime = mime
                self._last_radio_at = time.time()
                base_mime = mime.split(";", 1)[0].strip().lower()
                ext = MIME_EXT_MAP.get(base_mime, ".webm")
                fd, in_path = tempfile.mkstemp(prefix="qalqon_radio_", suffix=ext)
                with os.fdopen(fd, "wb") as f:
                    f.write(raw)

                env = self._audio_env()
                sink = self._prepare_sink(env)
                ffmpeg = shutil.which("ffmpeg")
                player = self._find_wav_player()

                if ffmpeg and player and player != "ffplay":
                    fd_m, mono_wav_path = tempfile.mkstemp(prefix="qalqon_radio_mono_", suffix=".wav")
                    os.close(fd_m)
                    fd_w, wav_path = tempfile.mkstemp(prefix="qalqon_radio_", suffix=".wav")
                    os.close(fd_w)
                    decoded = False
                    for af_args in (
                        ["-af", "highpass=f=420,lowpass=f=2900,equalizer=f=1700:width_type=q:width=1.1:g=6,acompressor=threshold=-20dB:ratio=6:makeup=2"],
                        ["-af", "highpass=f=420,lowpass=f=2900"],
                        [],
                    ):
                        res = subprocess.run(
                            [ffmpeg, "-y", "-loglevel", "error", "-i", in_path, *af_args, "-ar", "44100", "-ac", "1", mono_wav_path],
                            env=env,
                            capture_output=True,
                            text=True,
                            timeout=12,
                        )
                        if res.returncode == 0 and os.path.isfile(mono_wav_path) and os.path.getsize(mono_wav_path) > 44:
                            decoded = True
                            break
                        if res.stderr.strip():
                            self._last_error = f"ffmpeg: {res.stderr.strip()}"

                    ready = decoded and self._apply_walkie_talkie_fx(mono_wav_path, wav_path)
                    if decoded and not ready:
                        res2 = subprocess.run(
                            [ffmpeg, "-y", "-loglevel", "error", "-i", mono_wav_path, "-ar", "44100", "-ac", "2", wav_path],
                            env=env,
                            capture_output=True,
                            text=True,
                            timeout=12,
                        )
                        ready = res2.returncode == 0 and os.path.isfile(wav_path) and os.path.getsize(wav_path) > 44

                    if ready and self._run_play(self._play_cmd(player, wav_path, sink), env, timeout=25):
                        self._last_error = None
                        self._radio_count += 1
                        print(f"[RADIO] played OK ({len(raw)} bytes, {mime} -> {sink})")
                        continue

                if shutil.which("ffplay"):
                    if self._run_play(["ffplay", "-nodisp", "-autoexit", "-loglevel", "error", in_path], env, timeout=25):
                        self._last_error = None
                        self._radio_count += 1
                        print(f"[RADIO] played OK via ffplay ({len(raw)} bytes)")
                elif shutil.which("mpv"):
                    if self._run_play(["mpv", "--no-video", "--really-quiet", in_path], env, timeout=25):
                        self._last_error = None
                        self._radio_count += 1
                        print(f"[RADIO] played OK via mpv ({len(raw)} bytes)")
                elif player:
                    self._last_error = "ffmpeg o'rnatilmagan: ratsiya audioni decode qilib bo'lmadi"
                    print(f"[RADIO] error: {self._last_error}")
                elif self._last_error:
                    print(f"[RADIO] error: {self._last_error}")
            except Exception as e:
                self._last_error = f"Ratsiya xato: {e}"
                print(f"[RADIO] error: {self._last_error}")
            finally:
                self._radio_playing = False
                for p in (in_path, mono_wav_path, wav_path):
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
            "bt_target": self._bt_target,
            "bt_mac": self._bt_mac,
            "sink": self._active_sink,
            "siren_tone": self._siren_tone,
            "radio_playing": self._radio_playing,
            "radio_queued": self._radio_queue.qsize(),
            "radio_count": self._radio_count,
            "last_radio_bytes": self._last_radio_bytes,
            "last_radio_mime": self._last_radio_mime,
            "last_radio_at": self._last_radio_at,
            "last_error": self._last_error,
        }


pi_audio = PiAudioPlayer()
