# Setup & Deployment Guide

This guide walks through setting up **go2rtc Home NVR** from scratch on Windows 10/11 or bare-metal Linux (with optional Android TV app and Cloudflare Tunnel remote access).

---

## 1. Prerequisites

Install the following tools and ensure they are on your system `PATH`:

1. **Node.js 20+** — [nodejs.org](https://nodejs.org/) (no `npm install` required).
2. **FFmpeg** — Full build with `hevc_nvenc` (NVIDIA GPU) or `libx265`/`libx264` (CPU). On Windows: `winget install Gyan.FFmpeg` or `scoop install ffmpeg`.
3. **go2rtc** — Download `go2rtc_win64.zip` from [AlexxIT/go2rtc Releases](https://github.com/AlexxIT/go2rtc/releases) and extract `go2rtc.exe` to:
   ```text
   go2rtc-home-nvr/go2rtc/go2rtc.exe
   ```

---

## 2. Configure Cameras (`go2rtc/go2rtc.yaml`)

Copy the sanitized template:

```powershell
Copy-Item .\config\go2rtc.yaml.example .\go2rtc\go2rtc.yaml
```

Edit `go2rtc/go2rtc.yaml`:
- Replace the placeholder camera URLs with your own streams: RTSP (`rtsp://...`), ONVIF (`onvif://...`), Xiaomi (`xiaomi://...`) or any other go2rtc source. See [CAMERAS.md](./CAMERAS.md).
- **Keep `api.listen: "127.0.0.1:1984"` and `rtsp.listen: "127.0.0.1:8554"`** so `go2rtc` is never exposed directly to the network.
- Keep the empty `grid:` stream entry so `server/grid-stream.mjs` can publish the 2×2 composite stream to it.

Set your camera names to match `go2rtc.yaml` via the `CAMERAS` environment variable (comma-separated, up to 4 cameras for the 2×2 grid):

```powershell
$env:CAMERAS = "Front Door,Backyard,Driveway,Patio"
```

---

## 3. Start All Services

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-all.ps1
```

This launches 4 supervised background processes:
1. `go2rtc` (`127.0.0.1:1984`, `127.0.0.1:8554`)
2. `server/lan-proxy.mjs` (`0.0.0.0:1985`)
3. `server/grid-stream.mjs` (publishes `rtsp://127.0.0.1:8554/grid`)
4. `backup/backup-daemon.mjs` (records to `recordings/`)

### First-Run API Key
On first startup, `server/lan-proxy.mjs` automatically creates a 32-byte random hex API key in `server/api-key.txt`. Use this key to sign in at:

```text
http://<YOUR_PC_LAN_IP>:1985/mobile
```

To stop all services cleanly:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\stop-all.ps1
```

---

## 4. Headless Boot Autostart (Windows Task Scheduler)

To run all 4 services invisibly on Windows startup (without open PowerShell windows):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1
```

This registers 4 scheduled tasks (`MiCameras-go2rtc`, `MiCameras-Proxy`, `MiCameras-Grid`, `MiCameras-Backup`) backed by `scripts/run-service-headless.vbs` and `scripts/start-service.ps1` (which automatically restarts any service if it exits unexpectedly).

---

## 5. Headless Boot Autostart (Linux systemd)

On Linux, `scripts/systemd/` holds templates for the same 4 services that `scripts/start-linux.sh` launches by hand: `go2rtc`, `server/lan-proxy.mjs`, `server/grid-stream.mjs`, and `backup/backup-daemon.mjs`. Each unit restarts on failure (`Restart=on-failure`) and writes to the systemd journal.

Prerequisites are the same as for `scripts/start-linux.sh`: Node.js 20+ and FFmpeg on `PATH`, the `go2rtc` binary at `go2rtc/go2rtc`, and your config at `go2rtc/go2rtc.yaml`. Stop any `start-linux.sh` instance first, since both setups bind ports 1984 and 1985. Optional settings still come from `.env` in the repo root (`cp .env.example .env`); each unit loads that file when it exists.

The unit files are templates with two placeholders: `__INSTALL_DIR__` (the absolute path to this repo) and `__NVR_USER__` (the account the services run as). That account must be able to write to the repo (`logs/`, `recordings/`, `server/api-key.txt`), so your own user is the simplest choice. Substitute both placeholders and install the rendered units:

```bash
cd "$HOME/go2rtc-home-nvr"   # adjust if you cloned elsewhere
NVR_USER="$(id -un)"

for unit in scripts/systemd/go2rtc-nvr-*.service; do
  sed -e "s|__INSTALL_DIR__|$PWD|g" -e "s|__NVR_USER__|$NVR_USER|g" "$unit" \
    | sudo tee "/etc/systemd/system/$(basename "$unit")" >/dev/null
done

sudo systemctl daemon-reload
sudo systemctl enable --now go2rtc-nvr-go2rtc.service go2rtc-nvr-proxy.service go2rtc-nvr-grid.service go2rtc-nvr-backup.service
```

Check status and follow logs with:

```bash
systemctl status go2rtc-nvr-proxy.service
journalctl -u go2rtc-nvr-proxy.service -f
```

To stop the services and remove autostart, run the same 4 unit names with `disable --now` instead of `enable --now`.

Note: the Node units start Node through `/usr/bin/env node`, so `node` must be on the default systemd `PATH` (`/usr/local/bin` or `/usr/bin`). If `which node` prints a different path (for example an nvm install under your home directory), edit `ExecStart=` in the installed unit to that absolute path, then run `sudo systemctl daemon-reload` and restart the unit.

---

## 6. Build & Install the Android TV App (33 KB APK)

### Requirements
- JDK 11+ (`javac`, `keytool`)
- Android SDK Build-Tools (`aapt2`, `d8`, `zipalign`, `apksigner`) and `android.jar` (API 33/34)
- `adb` (Android Platform-Tools)

### Build Steps
1. Open `android-tv/build-windows.sh` (Windows Git Bash / MSYS2) or `android-tv/build.sh` (Linux/macOS).
2. Set `SERVER_URL` to your NVR PC's static LAN URL (e.g., `http://192.168.1.100:1985`), and ensure `API_KEY` is passed or read from `../server/api-key.txt`.
3. Run the build script:
   ```bash
   cd android-tv
   ./build-windows.sh
   ```
   The script generates a local signing keystore (`android-tv/key.jks`, gitignored) on first run and outputs a signed APK (~33 KB).
4. Sideload to your Android TV over Wi-Fi ADB:
   ```bash
   adb connect <ANDROID_TV_IP>:5555
   adb install -r MiCamerasTV.apk
   ```

---

## 7. Remote Access Over HTTPS (Cloudflare Tunnel)

Never forward port `1985` directly on your router over plain HTTP. Use **Cloudflare Tunnel** (`cloudflared`) to terminate TLS 1.3 cleanly with zero open router ports:

1. Create a tunnel in Cloudflare Zero Trust pointing `https://cams.yourdomain.com` → `http://127.0.0.1:1985`.
2. Enable **WebSockets** and **TLS 1.3** in Cloudflare SSL/TLS settings.
3. Access `https://cams.yourdomain.com/mobile` from iOS Safari or Android Chrome and tap **Add to Home Screen** to install as a full-screen PWA.

`server/lan-proxy.mjs` automatically detects `X-Forwarded-Proto: https` and enables `Secure` cookies and `Strict-Transport-Security` (HSTS).

---

## 8. Optional: Local Weather / AQI HUD Widget

The local AQI/weather endpoint (`/api/aqi`) is **disabled by default** in the open-source release so no location coordinates are hardcoded. To enable it, set these environment variables before starting `lan-proxy.mjs`:

```env
AQI_PLACE=San Francisco
AQI_LAT=37.7749
AQI_LON=-122.4194
AQI_TIMEZONE=auto
```

---

## 9. Optional: YOLO11s Object Detection Overlay

1. Create a Python virtual environment inside `yolo/`:
   ```powershell
   python -m venv yolo\.venv
   .\yolo\.venv\Scripts\pip install -r yolo\requirements.txt
   ```
2. Copy the feature config template:
   ```powershell
   Copy-Item .\config\grid-features.json.example .\server\grid-features.json
   ```
3. Set `"yoloEnabled": true` in `server/grid-features.json` and restart the grid service.

---

## 10. Optional: Home Assistant Telemetry (MQTT / Webhook)

`server/lan-proxy.mjs` can publish lightweight telemetry for Home Assistant with **zero npm dependencies** (webhook POSTs use the built-in `fetch`, and MQTT is a minimal 3.1.1 publish-only client over `node:net`/`node:tls`):

- Per-camera online/offline status (binary sensors)
- Daily unique web viewer host count (plus currently active viewers)
- Invalid login / lockout counters and instant lockout alert events

Enable it in `server/nvr-config.json` (copy the `telemetry` block from `config/nvr-config.json.example`) or via environment variables:

```json
"telemetry": {
  "enabled": true,
  "webhookUrl": "https://homeassistant.local/api/webhook/YOUR_WEBHOOK_ID",
  "mqtt": { "host": "192.168.1.2", "port": 1883, "tls": false, "username": "mqtt-user", "password": "mqtt-pass" },
  "topicPrefix": "nvr",
  "intervalSec": 60
}
```

Either transport works alone or both together:

- **MQTT:** sensors appear automatically through Home Assistant MQTT discovery under one `go2rtc NVR` device (topics `nvr/go2rtc_nvr/camera/<name>`, `nvr/go2rtc_nvr/stats/...`).
- **Webhook:** each publish is a JSON POST `{"topic": "...", "payload": "...", "at": "<iso>"}` to `webhookUrl`, so you can wire it into a webhook automation.

Env var equivalents: `HA_TELEMETRY_ENABLED`, `HA_WEBHOOK_URL`, `MQTT_HOST`, `MQTT_PORT`, `MQTT_TLS`, `MQTT_USERNAME`, `MQTT_PASSWORD`, `HA_TOPIC_PREFIX`, `HA_DEVICE_NAME`, `HA_DEVICE_ID`, `HA_TELEMETRY_INTERVAL_SEC`.
