#!/bin/bash
# QALQON Patrul Roboti — Raspberry Pi 5 24/7 Avtomatik Ishga Tushirish Skripti

set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

echo "=================================================="
echo "  QALQON Core — Raspberry Pi 5 Ishga Tushirilmoqda"
echo "=================================================="

# 1. Eski jarayonlarni va band portlarni tozalash
echo "[1/4] Eski jarayonlar tozalanmoqda..."
pkill -9 -f "qalqon_brain" 2>/dev/null || true
pkill -9 -f "ptz_camera_launcher" 2>/dev/null || true
pkill -9 -f "camera_server" 2>/dev/null || true
pkill -9 -f "vps_uplink" 2>/dev/null || true
pkill -9 -f "uvicorn" 2>/dev/null || true
fuser -k -9 8000/tcp 8080/tcp 8090/tcp 2>/dev/null || true
sleep 1

# 2. Doimiy saqlangan sozlamalarni yuklash (Admin panel / VPS / Remote env)
echo "[2/4] Sozlamalar yuklanmoqda..."
USER_UID="$(id -u)"
[ -d "/run/user/$USER_UID" ] && export XDG_RUNTIME_DIR="/run/user/$USER_UID"
[ -S "/run/user/$USER_UID/pulse/native" ] && export PULSE_SERVER="unix:/run/user/$USER_UID/pulse/native"
[ -S "/run/user/$USER_UID/bus" ] && export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$USER_UID/bus"

set -a
[ -f /etc/qalqon/remote.env ] && . /etc/qalqon/remote.env
[ -f /etc/qalqon/vps.env ] && . /etc/qalqon/vps.env
[ -f "$SCRIPT_DIR/remote.env" ] && . "$SCRIPT_DIR/remote.env"
[ -f "$SCRIPT_DIR/vps.env" ] && . "$SCRIPT_DIR/vps.env"
set +a

# 3. Kerakli Python kutubxonalarini tekshirish
echo "[3/4] Python kutubxonalari tekshirilmoqda..."
if ! python3 -c "import fastapi, uvicorn, serial, cv2, websockets, paho.mqtt, httpx, psutil" 2>/dev/null; then
    echo "Yetishmayotgan kutubxonalar o'rnatilmoqda..."
    pip3 install --break-system-packages -r "$SCRIPT_DIR/requirements.txt" 2>/dev/null || \
    pip3 install -r "$SCRIPT_DIR/requirements.txt" 2>/dev/null || true
fi

# 4. PTZ Kamera (8090) va VPS Uplink fon jarayonlarini ishga tushirish
echo "[4/4] PTZ Kamera (8090), VPS Uplink va Asosiy Brain (8000/8080) ishga tushmoqda..."
if [ -f "$SCRIPT_DIR/ptz_camera_launcher.py" ]; then
    python3 "$SCRIPT_DIR/ptz_camera_launcher.py" > /tmp/ptz_cam.log 2>&1 &
fi

if [ -f "$SCRIPT_DIR/vps_uplink.py" ]; then
    python3 "$SCRIPT_DIR/vps_uplink.py" > /tmp/uplink.log 2>&1 &
fi

exec python3 "$SCRIPT_DIR/qalqon_brain.py"
