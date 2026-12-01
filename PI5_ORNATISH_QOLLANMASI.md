# QALQON — Raspberry Pi 5 ga To'liq O'rnatish va Sozlash Qo'llanmasi (24/7)

Yangi proshivka qilingan **Raspberry Pi 5** (Raspberry Pi OS 64-bit Bookworm) ga oxirgi tozalangan **QALQON** loyihasini yuklash va robotni doimiy 24/7 ishlashga tayyorlash bo'yicha ketma-ketlik.

---

## 1-qadam. Fizik ulanishlar va tarmoq
1. Raspberry Pi 5 ni internetga ulang (Wi-Fi yoki 4G modem).
2. **ESP32** ni USB kabel orqali Pi 5 ga ulang (`/dev/ttyUSB0` yoki `/dev/ttyACM0`).
3. **3-linzali PTZ kamerani** LAN kabel orqali Pi 5 ning **`eth0`** portiga ulang *(statik IP va DHCP ni `raspberry_pi/ptz_camera_launcher.py` o'zi avtomatik `192.168.1.10` / `192.168.1.100` qilib sozlaydi)*.
4. SSH yoki monitor orqali Pi 5 terminaliga kiring.

---

## 2-qadam. Loyihani GitHub dan yuklash va avtomatik o'rnatish
Terminalda quyidagilarni ketma-ket bajaring:

```bash
sudo apt-get update -y && sudo apt-get install -y git
cd ~
git clone https://github.com/Asil2004/My-autnomius-car.git
cd ~/My-autnomius-car
```

Avtomatik o'rnatuvchi skriptni ishga tushiring:

```bash
bash ~/My-autnomius-car/raspberry_pi/quick_install.sh
```

> Bu skript `raspberry_pi/requirements.txt` dagi barcha Python kutubxonalarini, `ffmpeg`, `pulseaudio-utils`, `alsa-utils` ni o'rnatadi hamda **`qalqon-core.service`** ni 24/7 avtomatik ishga tushadigan qilib yoqadi (`raspberry_pi/start_brain.sh`).

*(Agar `venv` bilan `sudo` orqali o'rnatish kerak bo'lsa, muqobil sifatida quyidagini ishlatishingiz mumkin:)*
```bash
sudo bash ~/My-autnomius-car/raspberry_pi/setup_pi5_all_in_one.sh
```

---

## 3-qadam. Bluetooth kalonkani Pi 5 ga 1 marta ulash (Sirena va Ratsiya uchun)
Sirena (`A/B/C/D`) va Operator Ratsiyasi ovozlari endi to'g'ridan-to'g'ri Pi 5 da chalinadi (planshet `jarvis.nspi.uz` da turganda ham 24/7 ishlashi uchun). Kalonkani yoqib (pairing rejimida) Pi 5 terminalida bajaring:

```bash
sudo loginctl enable-linger $USER
bluetoothctl
```

`bluetoothctl` ichida (`XX:XX:XX:XX:XX:XX` o'rniga kalonkaning MAC manzilini yozing):

```text
power on
agent on
default-agent
scan on
# Kalonka MAC manzili chiqqach:
pair XX:XX:XX:XX:XX:XX
trust XX:XX:XX:XX:XX:XX
connect XX:XX:XX:XX:XX:XX
scan off
exit
```

Systemd servisi Bluetooth audio chiqishini ko'rishi uchun audio muhitini biriktiring:

```bash
sudo mkdir -p /etc/systemd/system/qalqon-core.service.d
sudo tee /etc/systemd/system/qalqon-core.service.d/audio.conf > /dev/null << EOF
[Service]
Environment=XDG_RUNTIME_DIR=/run/user/$(id -u)
EOF
sudo systemctl daemon-reload
sudo systemctl restart qalqon-core
```

---

## 4-qadam. 1 marta Admin Panel / Sozlamalardan doimiy konfiguratsiya kiritish
1. Pi 5 ning lokal IP manzilini ko'ring:
   ```bash
   hostname -I
   ```
2. Xuddi shu Wi-Fi dagi telefon, planshet yoki noutbuk brauzerida oching:
   - **Admin panel:** `http://<PI_IP>:8000/#admin` *(standart kirish kodi: **`qalqon123`**)*
   - **Asosiy interfeys:** `http://<PI_IP>:8000/#hud`, `/#vr`, `/#controller`
   *(Lokal tarmoqda `Sozlamalar` bo'limidan ham parolsiz sozlash mumkin.)*
3. **Raspberry Pi 5 Doimiy Sozlamalari** kartasiga quyidagilarni 1 marta kiriting va **Saqlash** ni bosing:
   - **Robot ID:** `QALQON-01`
   - **VPS Server (Uplink URL):** `https://jarvis.nspi.uz` *(yoki o'z VPS hub manzilingiz)*
   - **VPS Robot Token:** VPS dagi `QALQON_ROBOT_TOKEN`
   - **Admin Kirish Tokeni:** `qalqon123` *(yoki o'zingiz xohlagan yangi kod)*
   - **PTZ Kamera IP:** `192.168.1.100`
   - **Standart tezlik:** `2` (`75%`)
4. Bu sozlamalar Pi 5 xotirasiga (`pi_config.json`, `vps.env`, `remote.env`) doimiy yoziladi — Pi 5 o'chib-yonsa ham qayta sozlash shart emas.

---

## 5-qadam. Barcha modullarni tekshirish (Test buyruqlari)

```bash
# 1. Servis holati va loglar
sudo systemctl status qalqon-core --no-pager
journalctl -u qalqon-core -n 30 --no-pager

# 2. Tizim sog'ligi (ESP32, Watchdog, Audio holati)
curl -s http://127.0.0.1:8000/api/health
curl -s http://127.0.0.1:8000/api/status | python3 -m json.tool

# 3. PTZ 3-linzali kamera (:8090) va VPS uplink logi
curl -s http://127.0.0.1:8090/camera/status
tail -n 20 /tmp/ptz_cam.log /tmp/uplink.log

# 4. Bluetooth kalonkada Sirena testi (yoqish -> 3 soniyadan keyin o'chirish)
curl -X POST http://127.0.0.1:8000/siren -H "Content-Type: application/json" -d '{"state":true,"tone":"A"}'
sleep 3
curl -X POST http://127.0.0.1:8000/siren -H "Content-Type: application/json" -d '{"state":false,"tone":null}'

# 5. Migalka (Stroboskop) testi
curl -X POST "http://127.0.0.1:8000/strobe?state=1"
sleep 2
curl -X POST "http://127.0.0.1:8000/strobe?state=0"
```

---

## 6-qadam. Qayta yuklab (Reboot) 24/7 ishlashini tasdiqlash

```bash
sudo reboot
```

Pi 5 qayta yongandan ~20 soniya o'tib:
- **Planshet** bemalol `jarvis.nspi.uz` AI suhbatdosh rejimida turaveradi.
- **VR / Operator** (`/#vr`, `/#hud`, `/#controller`, `/#admin`) orqali **ESP32 harakati, PTZ 3-linzali kamera, Migalka, Sirena (A/B/C/D) va Operator Ratsiyasi** to'g'ridan-to'g'ri Pi 5 da 24/7 ishlaydi.

### Keyinchalik GitHub dan yangilash
```bash
cd ~/My-autnomius-car && git pull origin main && sudo systemctl restart qalqon-core
```
