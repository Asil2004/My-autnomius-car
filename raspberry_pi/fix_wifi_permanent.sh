#!/bin/bash
# =============================================================================
# 🛡️ QALQON AMR — RASPBERRY PI WI-FI NI DOIMIY VA UZILMAYDIGAN QILIB SOZLASH
# 1. Wi-Fi Power Management (Quvvat tejash/Uyqu) rejimini butunlay o'chirish
# 2. Avtomatik cheksiz qayta ulanish (Auto-reconnect infinity)
# 3. Doimiy Wi-Fi qo'riqchi xizmati (Qalqon Wi-Fi Keepalive Service)
# =============================================================================

set -e

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "\n${BLUE}==========================================================${NC}"
echo -e "${GREEN}   📶 QALQON AMR: DOIMIY WI-FI SOZLASH DASTURI${NC}"
echo -e "${BLUE}==========================================================${NC}\n"

# 1. Agar foydalanuvchi yangi Wi-Fi nomi va parolini argument sifatida bergan bo'lsa:
TARGET_SSID="$1"
TARGET_PASS="$2"

if [ -n "$TARGET_SSID" ] && [ -n "$TARGET_PASS" ]; then
    echo -e "${YELLOW}👉 Doimiy Wi-Fi profili sozlanmoqda: ${GREEN}$TARGET_SSID${NC}..."
    if command -v nmcli &> /dev/null; then
        if nmcli -t -f NAME con show | grep -Fxq "$TARGET_SSID"; then
            sudo nmcli con mod "$TARGET_SSID" \
                wifi-sec.key-mgmt wpa-psk \
                wifi-sec.psk "$TARGET_PASS" \
                connection.autoconnect yes \
                connection.autoconnect-priority 200 \
                connection.autoconnect-retries 0 \
                802-11-wireless.powersave 2 || true
        else
            sudo nmcli con add type wifi ifname wlan0 con-name "$TARGET_SSID" ssid "$TARGET_SSID" \
                wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$TARGET_PASS" \
                connection.autoconnect yes connection.autoconnect-priority 200 \
                connection.autoconnect-retries 0 802-11-wireless.powersave 2 || true
        fi
        if nmcli -t -f SSID dev wifi list 2>/dev/null | grep -Fxq "$TARGET_SSID"; then
            sudo nmcli con up "$TARGET_SSID" || true
        else
            echo -e "  ${YELLOW}ℹ️ $TARGET_SSID hozir efirda ko'rinmadi — paydo bo'lganda avtomatik ulanadi.${NC}"
        fi
    fi
fi

# 1. Wi-Fi mamlakat kodini o'rnatish (O'zbekiston - UZ)
echo -e "${YELLOW}[1/5] Wi-Fi mamlakat kodi sozlanmoqda (UZ)...${NC}"
sudo raspi-config nonint do_wifi_country UZ 2>/dev/null || true

# 2. Wi-Fi Quvvat tejash (Power Save) rejimini BUTUNLAY o'chirish
echo -e "${YELLOW}[2/5] Wi-Fi uyqu (Power Management) rejimi o'chirilmoqda...${NC}"

# A) Hozirgi sessiya uchun o'chirish
sudo iw wlan0 set power_save off 2>/dev/null || sudo iwconfig wlan0 power off 2>/dev/null || true

# B) NetworkManager sozlamasida doimiy o'chirish (Bookworm / Bullseye)
sudo mkdir -p /etc/NetworkManager/conf.d/
cat << 'EOF' | sudo tee /etc/NetworkManager/conf.d/default-wifi-powersave-off.conf > /dev/null
[connection]
wifi.powersave = 2
EOF

# C) rc.local orqali yuklanishda avtomatik quvvat tejashni o'chirish
if [ -f /etc/rc.local ]; then
    if ! grep -q "iw wlan0 set power_save off" /etc/rc.local; then
        sudo sed -i -e '$i \iw wlan0 set power_save off 2>/dev/null || true\n' /etc/rc.local
    fi
fi

echo -e "  ${GREEN}✓ Wi-Fi uyqu rejimi butunlay o'chirildi (aloqa uzilmaydi)!${NC}"

# 3. Hozirgi Wi-Fi profillarini avtomatik cheksiz ulanishga sozlash
echo -e "${YELLOW}[3/5] Wi-Fi avtomatik qayta ulanish ustuvorligi oshirilmoqda...${NC}"
if command -v nmcli &> /dev/null; then
    # Barcha mavjud Wi-Fi ulanishlariga cheksiz avto-ulanish berish
    CON_LIST=$(nmcli -t -f NAME,TYPE,AUTOCONNECT-PRIORITY con show | grep ":802-11-wireless:" || true)
    if [ -n "$CON_LIST" ]; then
        while IFS=: read -r con _type cur_prio; do
            [ -z "$con" ] && continue
            echo -e "  ⚙️ Sozlanmoqda: ${GREEN}$con${NC}"
            sudo nmcli con mod "$con" connection.autoconnect yes 2>/dev/null || true
            if [ "${cur_prio:-0}" -lt 100 ] 2>/dev/null; then
                sudo nmcli con mod "$con" connection.autoconnect-priority 100 2>/dev/null || true
            fi
            sudo nmcli con mod "$con" connection.autoconnect-retries 0 2>/dev/null || true
        done <<< "$CON_LIST"
    fi
fi

# 4. Doimiy Wi-Fi Qo'riqchi (Keep-Alive Watchdog) skriptini yaratish
echo -e "${YELLOW}[4/5] Wi-Fi Doimiy Qo'riqchi (Watchdog) o'rnatilmoqda...${NC}"
sudo tee /usr/local/bin/qalqon-wifi-keepalive.sh > /dev/null << 'EOF'
#!/bin/bash
# Har 15 soniyada wlan0 holati va routerni tekshirish, uzilsa qayta ulanish
while true; do
    iw wlan0 set power_save off > /dev/null 2>&1 || true
    HAS_IP=$(ip -4 -o addr show dev wlan0 2>/dev/null | awk '{print $4}' | head -n1)
    GATEWAY=$(ip route show default dev wlan0 2>/dev/null | awk '{print $3}' | head -n1)
    NEED_RECONNECT=0

    if [ -z "$HAS_IP" ]; then
        NEED_RECONNECT=1
    elif [ -n "$GATEWAY" ] && ! ping -c 1 -W 2 "$GATEWAY" > /dev/null 2>&1; then
        NEED_RECONNECT=1
    elif [ -z "$GATEWAY" ] && ! ping -c 1 -W 2 8.8.8.8 > /dev/null 2>&1 && ! ping -c 1 -W 2 1.1.1.1 > /dev/null 2>&1; then
        NEED_RECONNECT=1
    fi

    if [ "$NEED_RECONNECT" -eq 1 ]; then
        echo "[WiFi Watchdog] Aloqa yo'q! Qayta ulanmoqda..."
        if command -v nmcli &> /dev/null; then
            nmcli device wifi rescan ifname wlan0 > /dev/null 2>&1 || true
            sleep 2
            BEST_WIFI=$(nmcli -t -f NAME,TYPE,AUTOCONNECT-PRIORITY con show 2>/dev/null | grep ':802-11-wireless:' | sort -t: -k3 -nr | head -n1 | cut -d: -f1)
            if [ -n "$BEST_WIFI" ]; then
                nmcli connection up "$BEST_WIFI" > /dev/null 2>&1 || nmcli device connect wlan0 > /dev/null 2>&1 || true
            else
                nmcli device connect wlan0 > /dev/null 2>&1 || true
            fi
        else
            wpa_cli -i wlan0 reassociate > /dev/null 2>&1 || true
        fi
    fi
    sleep 15
done
EOF

sudo chmod +x /usr/local/bin/qalqon-wifi-keepalive.sh

# 5. Systemd xizmatini yaratish va yoqish
echo -e "${YELLOW}[5/5] Doimiy tizim xizmati (systemd) faollashtirilmoqda...${NC}"
sudo tee /etc/systemd/system/qalqon-wifi-keepalive.service > /dev/null << 'EOF'
[Unit]
Description=Qalqon AMR Permanent Wi-Fi Keepalive Watchdog
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/qalqon-wifi-keepalive.sh
Restart=always
RestartSec=5
User=root

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable qalqon-wifi-keepalive.service
sudo systemctl restart qalqon-wifi-keepalive.service

echo -e "\n${BLUE}==========================================================${NC}"
echo -e "${GREEN}✅ WI-FI TIZIMI DOIMIY VA UZILMAYDIGAN HOLATGA KELTIRILDI!${NC}"
echo -e "${BLUE}==========================================================${NC}"
echo -e "  1. Wi-Fi Power Save rejimi:     ${GREEN}O'CHIRILDI (Uyquga ketmaydi)${NC}"
echo -e "  2. Avtomatik qayta ulanish:     ${GREEN}CHEKSIZ (Retries: 0)${NC}"
echo -e "  3. Wi-Fi Watchdog Qo'riqchisi:  ${GREEN}ISHLAMOQDA (Har 15 sek tekshiradi)${NC}"
echo -e "  4. Faol IP manzil:              ${GREEN}$(hostname -I | awk '{print $1}')${NC}"
echo -e "${BLUE}==========================================================${NC}\n"
