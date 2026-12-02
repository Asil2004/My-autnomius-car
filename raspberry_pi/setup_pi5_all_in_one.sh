#!/usr/bin/env bash
# ==============================================================================
# QALQON - RASPBERRY PI 5 BARCHA TIZIMLARNI O'RNATISH VA 24/7 ISHGA TUSHIRISH
# 1. QALQON Core Brain + Watchdog + Remote Config (Port 8000 / 8080)
# 2. CP-159-1 PTZ Kamera Serveri (Port 8090) & VPS Uplink
# ==============================================================================
set -e

ACTUAL_USER="${SUDO_USER:-$USER}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "Foydalanuvchi: $ACTUAL_USER"
echo "Loyiha manzili: $REPO_DIR"

echo "[1/4] Tizim paketlari va kutubxonalar o'rnatilmoqda..."
apt-get update
apt-get install -y python3 python3-pip python3-venv git openssl v4l-utils libgl1-mesa-glx libglib2.0-0 dnsmasq
apt-get install -y ffmpeg pulseaudio-utils alsa-utils pipewire pipewire-bin pipewire-pulse wireplumber libspa-0.2-bluetooth || true

usermod -aG dialout,video "$ACTUAL_USER" || true

mkdir -p /etc/qalqon
chown -R "$ACTUAL_USER:$ACTUAL_USER" /etc/qalqon

echo "[2/4] Python kutubxonalari o'rnatilmoqda..."
if [ ! -d "$REPO_DIR/venv" ]; then
    sudo -u "$ACTUAL_USER" python3 -m venv "$REPO_DIR/venv"
fi
sudo -u "$ACTUAL_USER" "$REPO_DIR/venv/bin/pip" install --upgrade pip
sudo -u "$ACTUAL_USER" "$REPO_DIR/venv/bin/pip" install -r "$SCRIPT_DIR/requirements.txt"
pip3 install --break-system-packages -r "$SCRIPT_DIR/requirements.txt" 2>/dev/null || true

echo "[3/4] qalqon-core.service (24/7 systemd) o'rnatilmoqda..."
loginctl enable-linger "$ACTUAL_USER" 2>/dev/null || true
mkdir -p /etc/wireplumber/wireplumber.conf.d
tee /etc/wireplumber/wireplumber.conf.d/51-headless-bluez.conf > /dev/null << 'WPEOF'
wireplumber.profiles = {
  main = {
    support.logind = disabled
    monitor.bluez.seat-monitoring = disabled
  }
}
WPEOF
ACTUAL_UID="$(id -u "$ACTUAL_USER")"
systemctl disable --now qalqon-hub qalqon-camera 2>/dev/null || true
rm -f /etc/systemd/system/qalqon-hub.service /etc/systemd/system/qalqon-camera.service

tee /etc/systemd/system/qalqon-core.service > /dev/null << EOF
[Unit]
Description=QALQON — Autonomous Patrol Robot Core Brain Service
After=network-online.target time-sync.target bluetooth.target
Wants=network-online.target

[Service]
Type=simple
User=$ACTUAL_USER
WorkingDirectory=$SCRIPT_DIR
ExecStartPre=/bin/bash -c "chmod 666 /dev/ttyACM* /dev/ttyUSB* /dev/video* 2>/dev/null || true"
ExecStart=/bin/bash $SCRIPT_DIR/start_brain.sh
Restart=always
RestartSec=3
TimeoutStopSec=5
StandardOutput=journal
StandardError=journal
Environment=PYTHONUNBUFFERED=1
Environment=XDG_RUNTIME_DIR=/run/user/$ACTUAL_UID
EnvironmentFile=-/etc/qalqon/remote.env
EnvironmentFile=-/etc/qalqon/vps.env

[Install]
WantedBy=multi-user.target
EOF

echo "[4/4] Servis faollashtirilmoqda..."
systemctl daemon-reload
systemctl enable qalqon-core
systemctl restart qalqon-core

echo "======================================================================"
echo "QALQON Core Raspberry Pi 5 da 24/7 ishga tushirildi!"
echo "  Admin / HUD / VR: http://localhost:8000/#hud"
echo "  PTZ Kamera:       http://localhost:8090/camera"
echo "======================================================================"
