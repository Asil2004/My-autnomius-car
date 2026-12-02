#!/usr/bin/env bash
# =============================================================================
# QALQON AMR — AVTOMATIK O'RNATISH VA 24/7 SYSTEMD ISHGA TUSHIRISH
# =============================================================================

set -e

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo -e "\n${BLUE}=================================================================${NC}"
echo -e "${GREEN}   QALQON AMR: AVTOMATIK TIZIM O'RNATUVCHISI (RASPBERRY PI)${NC}"
echo -e "${BLUE}=================================================================${NC}\n"

echo -e "${YELLOW}[1/5] Tizim paketlari o'rnatilmoqda...${NC}"
sudo apt-get update -y
sudo apt-get install -y git curl wget openssl python3-pip python3-dev python3-serial python3-numpy python3-opencv python3-websockets python3-fastapi python3-uvicorn python3-psutil python3-httpx python3-paho-mqtt ffmpeg pulseaudio-utils alsa-utils pipewire pipewire-bin pipewire-pulse wireplumber libspa-0.2-bluetooth 2>/dev/null || true

echo -e "${YELLOW}[2/5] Qalqon loyihasi yuklanmoqda (GitHub)...${NC}"
cd "$HOME"
if [ ! -d "$HOME/My-autnomius-car" ]; then
    git clone https://github.com/Asil2004/My-autnomius-car.git
else
    cd "$HOME/My-autnomius-car"
    git pull origin main || true
fi

cd "$HOME/My-autnomius-car"
pip3 install --break-system-packages -r "$HOME/My-autnomius-car/raspberry_pi/requirements.txt" 2>/dev/null || true

echo -e "${YELLOW}[3/5] Offlayn hub va Wi-Fi sozlanmoqda...${NC}"
bash "$HOME/My-autnomius-car/raspberry_pi/setup_offline_hub.sh" 2>/dev/null || true
bash "$HOME/My-autnomius-car/raspberry_pi/fix_wifi_permanent.sh" 2>/dev/null || true

echo -e "${YELLOW}[4/5] 24/7 systemd servisi (qalqon-core) o'rnatilmoqda...${NC}"
sudo loginctl enable-linger "$USER" 2>/dev/null || true
sudo mkdir -p /etc/wireplumber/wireplumber.conf.d
sudo tee /etc/wireplumber/wireplumber.conf.d/51-headless-bluez.conf > /dev/null << 'WPEOF'
wireplumber.profiles = {
  main = {
    support.logind = disabled
    monitor.bluez.seat-monitoring = disabled
  }
}
WPEOF
USER_UID="$(id -u)"
sudo mkdir -p /etc/qalqon
sudo chown -R "$USER:$USER" /etc/qalqon
sudo tee /etc/systemd/system/qalqon-core.service > /dev/null << EOF
[Unit]
Description=QALQON — Autonomous Patrol Robot Core Brain Service
After=network-online.target time-sync.target bluetooth.target
Wants=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$HOME/My-autnomius-car/raspberry_pi
ExecStartPre=/bin/bash -c "chmod 666 /dev/ttyACM* /dev/ttyUSB* /dev/video* 2>/dev/null || true"
ExecStart=/bin/bash $HOME/My-autnomius-car/raspberry_pi/start_brain.sh
Restart=always
RestartSec=3
TimeoutStopSec=5
StandardOutput=journal
StandardError=journal
Environment=PYTHONUNBUFFERED=1
Environment=XDG_RUNTIME_DIR=/run/user/$USER_UID
EnvironmentFile=-/etc/qalqon/remote.env
EnvironmentFile=-/etc/qalqon/vps.env

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable qalqon-core
sudo systemctl restart qalqon-core

IP_ADDR=$(hostname -I | awk '{print $1}')
echo -e "\n${BLUE}=================================================================${NC}"
echo -e "${GREEN}   QALQON TIZIMI 24/7 SERVIS SIFATIDA O'RNATILDI!${NC}"
echo -e "${BLUE}=================================================================${NC}"
echo -e "  Raspberry Pi IP: http://$IP_ADDR:8000"
echo -e "  Admin Panel:     http://$IP_ADDR:8000/#admin"
echo -e "${BLUE}=================================================================${NC}\n"
