<p align="center">
  <img src="./docs/assets/hero-banner.png" alt="go2rtc Home NVR: self-hosted NVR for RTSP, ONVIF and Xiaomi cameras with NVENC 2x2 grid, Android TV app and mobile PWA" width="100%" />
</p>

<h1 align="center">go2rtc Home NVR</h1>

<p align="center">
  <strong>You already paid for the cameras. Stop paying monthly subscriptions to watch your own home.</strong><br/>
  Zero vendor lock-in · 100% private local video · Any RTSP, ONVIF, or Xiaomi camera · Living-room TV, Phone, Admin Panel &amp; Your Own Cloud
</p>

<p align="center">
  <a href="https://github.com/atulmangat/go2rtc-home-nvr/releases"><img alt="Latest Release" src="https://img.shields.io/github/v/release/atulmangat/go2rtc-home-nvr?color=10b981" /></a>
  <a href="https://github.com/atulmangat/go2rtc-home-nvr/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/atulmangat/go2rtc-home-nvr?style=flat&color=fbbf24" /></a>
  <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg" />
  <img alt="Zero npm Dependencies" src="https://img.shields.io/badge/npm_dependencies-0-10b981" />
  <img alt="Docker Ready" src="https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white" />
  <img alt="Android TV" src="https://img.shields.io/badge/Android_TV-33_KB_APK-a855f7?logo=android&logoColor=white" />
</p>

<p align="center">
  <a href="#architecture-overview">Architecture</a> ·
  <a href="#how-it-compares">Compare</a> ·
  <a href="#quick-start">Quick Start (Docker &amp; Windows)</a> ·
  <a href="#resource-benchmarks">Benchmarks</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="https://atulmangat.github.io/go2rtc-home-nvr/">Website</a>
</p>

---

## Why I Built This

Buy a $30 home security camera today and you're immediately trapped:
- **Pay monthly subscriptions** just to keep more than a few seconds of your own footage.
- **Locked into one brand's app** — mix two camera brands and you're juggling apps that buffer, nag you with upsells, and break on your living-room TV.
- **Your private home video streams through someone else's cloud** — even when you're sitting on your own couch.

**go2rtc Home NVR** gives you your cameras back. Run it on any spare PC, mini-PC, or Docker box and get a fast, private, subscription-free home surveillance system that works with **any camera [go2rtc](https://github.com/AlexxIT/go2rtc) supports** (RTSP, ONVIF, Reolink, Tapo, Hikvision, Wyze, Xiaomi, and more):

- **Watch every camera smoothly on your living-room TV 24/7** — one clean grid for 2, 4, 9, or 16+ cameras, with a tiny 33 KB native Android TV app that stays cool and never lags.
- **Check in from your phone anywhere** — install straight to your iPhone or Android Home Screen over HTTPS, pinch-to-zoom, pan/tilt, or trigger an all-camera siren — and use **0 B/s of internet upload** the moment you lock your phone.
- **Turn cameras on/off & pick your own storage in `/admin`** — back up 24/7 footage (~90% smaller) to your own **NAS, Google Drive, OneDrive, AWS S3, Cloudflare R2, MinIO, Backblaze B2, WebDAV, or rclone** instead of paying $10–30/month forever.
- **Zero bloat, zero vendor lock-in, zero npm dependencies** — MIT licensed and 100% yours.

| What You Get | How It Works |
| :--- | :--- |
| **Any Camera, Any Brand (`go2rtc`)** | Mix RTSP, ONVIF, and Xiaomi cameras in one place — kept strictly local on `127.0.0.1` |
| **Smooth N-Camera Grid (`server/grid-stream.mjs`)** | Automatically fits **any N cameras** (`1×1`, `2×2`, `3×2`, `3×3`, `4×4`, …) at a steady 20 fps — one flaky Wi-Fi camera never freezes the rest |
| **Phone App &amp; `/admin` Panel (`server/lan-proxy.mjs`)** | Watch live, toggle cameras on/off, configure storage, and stay protected with 3-strike lockouts &amp; a 10s auto-cutoff when idle |
| **Living-Room TV Monitor (`android-tv/`)** | 33 KB native Android TV app with hardware decoding, D-pad switching, 6-click siren, and a daily security HUD |
| **Own Your Cloud Backups (`backup/backup-daemon.mjs`)** | Compresses 24/7 footage ~90% smaller (~1.5 GB/day for 4 cams) and uploads overnight to **Local/NAS, S3, Cloudflare R2, MinIO, WebDAV, or rclone** |

> **Known limitations:** Long-term tested on one host so far (Windows 11, RTX 3060, 4× 1080p HEVC cameras); the Docker/CPU path works but has had less mileage. PTZ works on Xiaomi and standard ONVIF cameras; ONVIF hardware testing is still community-contributed (see [docs/CAMERAS.md](./docs/CAMERAS.md)). Not a Frigate replacement — there is no built-in object detection or Home Assistant integration yet (only an optional YOLO11s overlay).

---

## Architecture Overview

<p align="center">
  <img src="./docs/assets/architecture-overview.png" alt="go2rtc Home NVR architecture diagram: cameras to go2rtc to NVENC grid, secure proxy, Android TV and mobile PWA" width="100%" />
</p>

> Read the full engineering deep dive in [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

---

## Live TV Monitor & Mobile PWA

### Living-Room Android TV Monitor (24/7 Zero-Copy HEVC)
<p align="center">
  <img src="./docs/assets/tv-grid-showcase.png" alt="Android TV 2x2 security camera grid monitor running 24/7 zero-copy MediaCodec HEVC decoding" width="100%" />
</p>

- **Zero-copy `MediaCodec` + `SurfaceView`** decoding of the 20 fps Closed-GOP HEVC stream — stays cool and fluid 24/7 without frame drops.
- **D-pad navigation:** Press `OK` / `Enter` to cycle 2×2 grid ↔ solo cameras, or hold/press the remote shortcut (6 rapid clicks) to trigger a 30-second **all-camera two-way audio siren**.
- **Security HUD:** Displays daily unique Web Viewer host count and invalid login attempts directly on screen (`Web today: N hosts • M invalid`).

### Hardened Mobile PWA (iOS Safari & Android Chrome)
<p align="center">
  <img src="./docs/assets/mobile-pwa-showcase.png" alt="Self-hosted mobile PWA for iOS and Android security cameras with 2x2 grid, pinch-to-zoom, PTZ controls, and siren" width="100%" />
</p>

- **Installable PWA** with dark glassmorphic UI, instant grid autoplay, tap-to-reveal HUD, fullscreen mode, and **1×–5× pinch-to-zoom & pan**.
- **2×2 Grid + Solo PTZ:** Switch seamlessly between the 2×2 composite view and individual camera streams with serialized pan/tilt controls.
- **Zero wasted bandwidth:** Uses a 10-second server heartbeat (`POST /api/heartbeat`) and `pagehide` / `visibilitychange` hooks to immediately tear down upstream MSE/WebSocket streams when you lock your phone or switch apps.

### Admin Control Panel &amp; Pluggable Cloud Storage (`/admin`)
<p align="center">
  <img src="./docs/assets/admin-panel-showcase.png" alt="go2rtc Home NVR admin control panel with N-camera on/off switches and S3, Cloudflare R2, MinIO, WebDAV, and rclone storage settings" width="100%" />
</p>

- **Dynamic N-Camera Grid (`1×1` → `4×4`+):** Toggle any camera's **Master**, **Grid**, and **Record** switches live at `/admin` — `grid-stream.mjs` and `backup-daemon.mjs` reconcile automatically within seconds without dropping active TV or mobile streams.
- **Upload Anywhere (0 npm deps):** Choose **Local / NAS / Google Drive**, **S3-compatible** (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi via native AWS SigV4), **WebDAV** (Nextcloud/Synology), or **rclone** (70+ cloud providers), with a built-in **Test Storage Connection** button and automatic secret masking.

---

## Security-First Design

Exposing home security cameras to the internet requires real defense in depth:

- **Loopback-only `go2rtc`:** `127.0.0.1:1984` and `127.0.0.1:8554` are unreachable from LAN or WAN.
- **Timing-safe API Key & Cookie Auth:** `crypto.timingSafeEqual` on every request; browser sessions use `HttpOnly; SameSite=Strict` (plus `Secure` over HTTPS).
- **Persistent 3-Strike Lockout:** 3 invalid login attempts trigger an automatic **1-hour ban** (escalating to **24 hours** for repeat offenders), persisted across restarts in `server/auth-bans.json`, paired with `/24` subnet and global burst guards.
- **CSWSH & CSRF Defense:** WebSocket upgrades are same-origin checked (`Origin` vs `Host`, falling back to `Sec-Fetch-Site`); state-changing API endpoints require authenticated sessions and strict headers (`CSP`, `HSTS`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`).
- **Unique Host Telemetry:** Tracks daily unique web viewers via a privacy-preserving browser + IP signature, surfaced live on the Android TV HUD.
- **Home Assistant Telemetry (Optional):** Publishes per-camera online/offline status, daily unique web viewer counts, and invalid login / lockout alerts via webhook POSTs (built-in `fetch`) or a minimal MQTT 3.1.1 publish client (`node:net`) with automatic Home Assistant MQTT discovery — still zero npm dependencies. See [docs/SETUP.md](docs/SETUP.md) section 9.

> Full threat model and hardening checklist: [docs/SECURITY.md](./docs/SECURITY.md).

---

## How It Compares

Looking for a lightweight **Frigate alternative** or **free Blue Iris alternative on Windows** without Docker or paid licenses?

| Feature | go2rtc Home NVR | Frigate | Blue Iris | Vendor Cloud Apps |
| :--- | :--- | :--- | :--- | :--- |
| **License / Cost** | Free (MIT) | Free (MIT) | Paid (Windows) | Subscription |
| **Dependencies** | Node.js + FFmpeg + `go2rtc` (**0 npm deps**) | Docker + MQTT + YAML | Windows installer | Proprietary cloud |
| **Stall-Resistant 2×2 Grid** | Decoupled 20 fps NVENC YUV420p ring | Browser WebRTC / MSE | Built-in | Often stutters / limited |
| **Native Android TV App** | Included (~33 KB zero-copy HEVC APK) | Community / HA dashboard | Third-party | Rarely supported |
| **Mobile Remote Access** | Hardened PWA + 10s heartbeat cutoff | Via Home Assistant / proxy | Paid mobile app | Cloud relay |
| **AI Object Detection** | Optional YOLO11s overlay | Best-in-class built-in | Via CodeProject.AI | Cloud-gated |
| **Cloud Backup Size** | ~90% smaller (720p @ 5 fps HEVC) | External sync | External sync | Paid cloud tiers |

---

## Camera Support

Video, grid, backup and the TV/mobile apps work with any camera go2rtc can ingest. PTZ works on Xiaomi and standard ONVIF cameras (Reolink, Tapo, Hikvision, Dahua, etc.), and the siren needs a camera with a go2rtc-supported audio backchannel. See [docs/CAMERAS.md](./docs/CAMERAS.md) for the compatibility matrix and how to add or test your camera. **PRs adding camera support (new brands, ONVIF PTZ hardware reports, compatibility reports) are very welcome.**

---

## Quick Start

### Option A: Docker Compose (Linux, macOS, Windows — 60 Seconds)

Works out of the box on any x86_64/ARM host using CPU `libx264` (or set `GRID_ENCODER=hevc_nvenc` in `docker-compose.yml` for NVIDIA GPU acceleration):

```bash
git clone https://github.com/atulmangat/go2rtc-home-nvr.git
cd go2rtc-home-nvr

# 1. Create your private go2rtc config (gitignored) & edit with your RTSP/ONVIF/Xiaomi streams
cp config/go2rtc.yaml.example go2rtc/go2rtc.yaml
touch server/api-key.txt

# 2. Launch go2rtc (loopback-only) + proxy + 2x2 grid + backup daemon
docker compose up -d --build

# 3. Get your auto-generated login key and open http://<YOUR_HOST_IP>:1985/mobile
cat server/api-key.txt
```

### Option B: Native Windows (or Bare-Metal Linux/macOS)

#### Prerequisites
- **Node.js 20+** (zero `npm install` needed!)
- **FFmpeg** on `PATH` (with `hevc_nvenc` for NVIDIA GPU acceleration, or `GRID_ENCODER=libx264` / `libx265` CPU fallback)
- **[go2rtc](https://github.com/AlexxIT/go2rtc/releases)** binary placed in `go2rtc/go2rtc.exe` (or `go2rtc/go2rtc` on Linux/macOS)
- *(Optional)* **Python 3.10+ & PyTorch/Ultralytics** for `yolo/yolo-worker.py`
- *(Optional)* **Android SDK Build-Tools** (`aapt2`, `d8`, `apksigner`) + JDK for building the 33 KB Android TV APK

#### 1. Clone & Configure
```bash
git clone https://github.com/atulmangat/go2rtc-home-nvr.git
cd go2rtc-home-nvr

# Create your private go2rtc config (gitignored)
cp config/go2rtc.yaml.example go2rtc/go2rtc.yaml

# Optional: copy environment template
cp .env.example .env
```

Edit `go2rtc/go2rtc.yaml` with your camera URLs (`rtsp://...`, `onvif://...`, `xiaomi://...`, or any other [go2rtc source](https://github.com/AlexxIT/go2rtc#module-streams)). Keep `api.listen` and `rtsp.listen` on `127.0.0.1`.

#### 2. Start the Stack
```powershell
# Windows: Launch go2rtc, LAN Proxy, 2x2 Grid Streamer, and Backup Daemon
powershell -ExecutionPolicy Bypass -File .\scripts\start-all.ps1
```
```bash
# Linux / macOS:
bash ./scripts/start-linux.sh
```

On first run, `server/lan-proxy.mjs` automatically generates a cryptographically random API key in `server/api-key.txt` (gitignored).

#### 3. Open the Mobile Web View
Visit `http://<YOUR_PC_LAN_IP>:1985/mobile` on your phone or desktop and sign in with the key from `server/api-key.txt`.

#### 4. (Optional) Install Headless Autostart & Android TV App
```powershell
# Register Windows Task Scheduler autostart (runs headlessly on boot)
powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1
```

For full Android TV build instructions, Cloudflare Tunnel HTTPS setup, and optional YOLO11s object detection, see **[docs/SETUP.md](./docs/SETUP.md)**.

---

## Resource Benchmarks

Measured 24/7 on a Windows 11 desktop with an NVIDIA RTX 3060 running **4× 1080p HEVC cameras** simultaneously (2×2 grid + Android TV monitor + continuous backup):

| Metric | Measured 24/7 Footprint |
| :--- | :--- |
| **Grid Output** | Locked **20.00 fps** 1080p HEVC (~2.5–3.5 Mbps Closed-GOP, 1 s IDR) |
| **Idle Internet Upload** | **0 B/s** (10 s server heartbeat immediately kills backgrounded mobile streams) |
| **Daily Cloud Backup Size** | **~1.5 GB/day** across all 4 cameras (720p @ 5 fps HEVC CQ 38 + 16k AAC — ~90% smaller than raw) |
| **Android TV App Size** | **~33 KB APK** (zero third-party libraries, zero-copy hardware `MediaCodec`) |
| **Node.js Dependencies** | **0** (`"dependencies": {}` in `package.json`) |

---

## Roadmap

Contributions and PRs are very welcome! Check [Issues](https://github.com/atulmangat/go2rtc-home-nvr/issues) or [Discussions](https://github.com/atulmangat/go2rtc-home-nvr/discussions) to pick one up:

- [x] **ONVIF PTZ support** in `server/lan-proxy.mjs` + `server/onvif-ptz.mjs` (pan/tilt for Reolink, Tapo, Hikvision, Dahua; hardware reports welcome)
- [ ] **Intel QuickSync (QSV) & VAAPI** encoder presets in `server/grid-stream.mjs`
- [x] **Linux `systemd` service templates** alongside `scripts/start-linux.sh`
- [ ] **Home Assistant MQTT / webhook sensors** (camera online status, daily web viewer count, invalid login alerts)
- [x] **Dynamic N-camera grid layouts** (`1×1`, `2×2`, `3×2`, `3×3`, `4×4`, … up to 64 cameras)
- [x] **Admin Control Panel (`/admin`)** for per-camera on/off and storage backend settings
- [x] **Pluggable S3 (AWS/R2/MinIO/B2), WebDAV & rclone cloud backups** (zero npm dependencies)

---

## Repository Layout

```text
go2rtc-home-nvr/
├── server/
│   ├── lan-proxy.mjs            # Authenticated reverse proxy, /admin APIs, security engine & telemetry
│   ├── onvif-ptz.mjs            # Zero-dependency ONVIF PTZ client (ContinuousMove/Stop)
│   ├── grid-stream.mjs          # Dynamic N-camera 20 fps NVENC/CPU compositor & stall reaper
│   ├── nvr-config.mjs           # Shared runtime config store (camera toggles, layout math, storage)
│   ├── yolo-overlay.mjs         # Optional real-time YOLO bounding-box overlay bridge
│   ├── admin/                   # Hardened /admin web control panel (camera on/off & storage UI)
│   └── mobile/                  # Hardened Mobile PWA (index.html, manifest, icon)
├── backup/
│   ├── backup-daemon.mjs        # 24/7 segmented recorder + GPU/CPU off-peak compressor
│   └── storage-backends.mjs     # Zero-dep storage drivers: Local/NAS, S3 SigV4, WebDAV, rclone
├── android-tv/
│   ├── src/com/example/micamerastv/CameraActivity.java
│   ├── AndroidManifest.xml
│   ├── res/                     # TV launcher icon, strings, leanback metadata
│   ├── build.sh                 # Minimal javac/d8/aapt2 APK build script (Linux/macOS)
│   └── build-windows.sh         # Minimal APK build script (Git Bash / MSYS2 on Windows)
├── yolo/
│   ├── yolo-worker.py           # Optional Ultralytics YOLO11s inference worker
│   └── requirements.txt
├── scripts/
│   ├── start-linux.sh           # Bare-metal Linux/macOS launcher
│   ├── start-all.ps1            # Windows launcher for all 4 services
│   ├── stop-all.ps1             # Cleanly stop all services
│   ├── start-service.ps1        # Supervised single-service runner with auto-restart
│   ├── install-autostart.ps1    # Windows Task Scheduler installer
│   ├── run-service-headless.vbs # Hidden window launcher for Task Scheduler
│   └── systemd/                 # Linux systemd service templates (see docs/SETUP.md)
├── config/
│   ├── go2rtc.yaml.example      # Sanitized loopback-only go2rtc config template
│   ├── nvr-config.json.example  # Camera on/off & S3/WebDAV/rclone storage template
│   └── grid-features.json.example
├── docs/
│   ├── index.html               # GitHub Pages landing site (with JSON-LD & sitemap)
│   ├── ARCHITECTURE.md          # Pipeline & protocol deep dive
│   ├── SETUP.md                 # End-to-end installation & deployment guide
│   ├── CAMERAS.md               # Camera compatibility matrix & how to add yours
│   ├── SECURITY.md              # Threat model, auth, lockout & tunnel hardening
│   └── assets/                  # HiDPI architecture diagrams & UI showcases
├── Dockerfile
├── docker-compose.yml
├── package.json                 # Zero-dependency manifest ("dependencies": {}) + npm run check
├── .env.example
├── .gitignore
├── llms.txt                     # Concise project summary for AI agents and search
├── CHANGELOG.md
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE
```

---

## FAQ

**Which cameras does it support?**
Any camera [go2rtc](https://github.com/AlexxIT/go2rtc) can ingest: RTSP/ONVIF IP cameras (Hikvision, Reolink, Tapo, Wyze, and similar) and Xiaomi Mi Home cameras. Video, grid, backup and the apps are camera-agnostic; PTZ works on Xiaomi and ONVIF cameras and the siren needs an audio backchannel. See [docs/CAMERAS.md](./docs/CAMERAS.md).

**Does it send my video to the cloud?**
No. Live video stays on your LAN. The optional backup writes compressed clips to a folder you choose (`DRIVE_DIR`, for example a Google Drive, OneDrive or rclone mount). The optional weather/AQI widget only contacts Open-Meteo when you set `AQI_*` variables.

**How is it different from Frigate or other NVRs?**
Frigate and similar suites are more full-featured (built-in detection, Home Assistant integration). This project is a smaller zero-npm-dependency stack focused on a stall-resistant 20 fps NVENC 2×2 grid, a ~33 KB native Android TV monitor, a hardened mobile PWA and aggressive off-peak GPU-compressed backup.

**How do I watch remotely?**
Put HTTPS in front of `server/lan-proxy.mjs` (Cloudflare Tunnel, Tailscale, Caddy or Nginx) and open `/mobile`. Never expose go2rtc directly. See [docs/SECURITY.md](./docs/SECURITY.md).

---

## Contributing & License

Contributions, bug reports, and security audits are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md) before opening a PR.

Released under the [MIT License](./LICENSE).
