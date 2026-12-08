<p align="center">
  <img src="./docs/assets/hero-banner.png" alt="go2rtc Home NVR: self-hosted NVR for RTSP, ONVIF and Xiaomi cameras with NVENC 2x2 grid, Android TV app and mobile PWA" width="100%" />
</p>

<h1 align="center">go2rtc Home NVR</h1>

<p align="center">
  <strong>Zero-bloat, local-first 24/7 Home NVR for RTSP, ONVIF &amp; Xiaomi cameras — anything <a href="https://github.com/AlexxIT/go2rtc">go2rtc</a> can read.</strong><br/>
  20 fps GPU-composited 2×2 grid · 33 KB native Android TV app · Hardened iOS/Android Mobile PWA · 90%-smaller cloud backup
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white" />
  <img alt="Zero npm Dependencies" src="https://img.shields.io/badge/npm_dependencies-0-10b981" />
  <img alt="Android TV" src="https://img.shields.io/badge/Android_TV-33_KB_APK-a855f7?logo=android&logoColor=white" />
  <img alt="NVENC HEVC" src="https://img.shields.io/badge/NVENC-HEVC_20fps-76b900?logo=nvidia&logoColor=white" />
</p>

---

## Why This Exists

Off-the-shelf camera apps lock your footage behind cloud subscriptions, stutter on 2×2 multi-views, and refuse to run cleanly on a living-room TV. Meanwhile, full enterprise NVR suites can be heavy to deploy and tune on a Windows home box.

**go2rtc Home NVR** is a self-hosted, local-first network video recorder (NVR) for RTSP, ONVIF and Xiaomi cameras. It is a battle-tested, **zero-npm-dependency** Node.js + FFmpeg + `go2rtc` stack built to run 24/7 on a Windows PC with an NVIDIA GPU (or CPU fallback):

| Component | What It Does | Highlights |
| :--- | :--- | :--- |
| **Loopback `go2rtc`** | Connects to RTSP, ONVIF, Xiaomi (`xiaomi://`) and other go2rtc-supported cameras | Bound strictly to `127.0.0.1` — never exposed directly |
| **NVENC 2×2 Grid (`server/grid-stream.mjs`)** | Composites 4 cameras into a rock-solid 1080p @ 20 fps HEVC stream | Monotonic YUV420p frame ring, auto-recycles wedged cameras, optional YOLO11s overlay |
| **Hardened Proxy & Mobile PWA (`server/lan-proxy.mjs`)** | Single authenticated gateway for LAN + Cloudflare Tunnel remote viewing | 3-strike 1-hour ban, timing-safe auth, `HttpOnly; SameSite=Strict`, CSWSH protection, 10s heartbeat reaper, 1×–5× pinch-zoom, serialized PTZ |
| **Native Android TV App (`android-tv/`)** | 24/7 living-room monitor with zero-copy MediaCodec HEVC decoding | ~33 KB APK, D-pad 2×2 / solo toggle, 6-click all-camera siren beacon, live daily Web Viewer & invalid-login HUD |
| **GPU Cloud Backup (`backup/backup-daemon.mjs`)** | Continuous segmented recording + off-peak cloud compression | 720p @ 5 fps HEVC CQ 38 + 16k AAC (~90%+ smaller: ~1.5 GB/day for 4 cams), scheduled upload window, automatic retention pruning |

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

---

## Security-First Design

Exposing home security cameras to the internet requires real defense in depth:

- **Loopback-only `go2rtc`:** `127.0.0.1:1984` and `127.0.0.1:8554` are unreachable from LAN or WAN.
- **Timing-safe API Key & Cookie Auth:** `crypto.timingSafeEqual` on every request; browser sessions use `HttpOnly; SameSite=Strict` (plus `Secure` over HTTPS).
- **Persistent 3-Strike Lockout:** 3 invalid login attempts trigger an automatic **1-hour ban** (escalating to **24 hours** for repeat offenders), persisted across restarts in `server/auth-bans.json`, paired with `/24` subnet and global burst guards.
- **CSWSH & CSRF Defense:** WebSocket upgrades are same-origin checked (`Origin` vs `Host`, falling back to `Sec-Fetch-Site`); state-changing API endpoints require authenticated sessions and strict headers (`CSP`, `HSTS`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`).
- **Unique Host Telemetry:** Tracks daily unique web viewers via a privacy-preserving browser + IP signature, surfaced live on the Android TV HUD.

> Full threat model and hardening checklist: [docs/SECURITY.md](./docs/SECURITY.md).

---

## How It Compares

Looking for a lightweight **Frigate alternative** or **free Blue Iris alternative on Windows** without Docker or paid licenses?

| Feature | go2rtc Home NVR | Frigate | Blue Iris | Vendor Cloud Apps |
| :--- | :--- | :--- | :--- | :--- |
| **License / Cost** | Free (MIT) | Free (MIT) | Paid (Windows) | Subscription |
| **Dependencies** | Node.js + FFmpeg + `go2rtc` (**0 npm deps**) | Docker + MQTT + YAML | Windows installer | Proprietary cloud |
| **Stall-Proof 2×2 Grid** | Decoupled 20 fps NVENC YUV420p ring | Browser WebRTC / MSE | Built-in | Often stutters / limited |
| **Native Android TV App** | Included (~33 KB zero-copy HEVC APK) | Community / HA dashboard | Third-party | Rarely supported |
| **Mobile Remote Access** | Hardened PWA + 10s heartbeat cutoff | Via Home Assistant / proxy | Paid mobile app | Cloud relay |
| **AI Object Detection** | Optional YOLO11s overlay | Best-in-class built-in | Via CodeProject.AI | Cloud-gated |
| **Cloud Backup Size** | ~90% smaller (720p @ 5 fps HEVC) | External sync | External sync | Paid cloud tiers |

---

## Camera Support

Video, grid, backup and the TV/mobile apps work with any camera go2rtc can ingest. PTZ is Xiaomi-only today, and the siren needs a camera with a go2rtc-supported audio backchannel. See [docs/CAMERAS.md](./docs/CAMERAS.md) for the compatibility matrix and how to add or test your camera. **PRs adding camera support (ONVIF PTZ, new brands, compatibility reports) are very welcome.**

---

## Quick Start

### Prerequisites
- **Windows 10/11** (Linux/macOS also work for the Node.js services with minor service-wrapper adjustments)
- **Node.js 20+** (zero `npm install` needed!)
- **FFmpeg** on `PATH` (with `hevc_nvenc` for NVIDIA GPU acceleration, or CPU `libx265`/`libx264` fallback)
- **[go2rtc](https://github.com/AlexxIT/go2rtc/releases)** binary placed in `go2rtc/go2rtc.exe`
- *(Optional)* **Python 3.10+ & PyTorch/Ultralytics** for `yolo/yolo-worker.py`
- *(Optional)* **Android SDK Build-Tools** (`aapt2`, `d8`, `apksigner`) + JDK for building the 33 KB Android TV APK

### 1. Clone & Configure
```bash
git clone https://github.com/atulmangat/go2rtc-home-nvr.git
cd go2rtc-home-nvr

# Create your private go2rtc config (gitignored)
cp config/go2rtc.yaml.example go2rtc/go2rtc.yaml

# Optional: copy environment template
cp .env.example .env
```

Edit `go2rtc/go2rtc.yaml` with your camera URLs (`rtsp://...`, `onvif://...`, `xiaomi://...`, or any other [go2rtc source](https://github.com/AlexxIT/go2rtc#module-streams)). Keep `api.listen` and `rtsp.listen` on `127.0.0.1`.

### 2. Start the Stack (Windows)
```powershell
# Launch go2rtc, LAN Proxy, 2x2 Grid Streamer, and Backup Daemon
powershell -ExecutionPolicy Bypass -File .\scripts\start-all.ps1
```

On first run, `server/lan-proxy.mjs` automatically generates a cryptographically random API key in `server/api-key.txt` (gitignored).

### 3. Open the Mobile Web View
Visit `http://<YOUR_PC_LAN_IP>:1985/mobile` on your phone or desktop and sign in with the key from `server/api-key.txt`.

### 4. (Optional) Install Headless Autostart & Android TV App
```powershell
# Register Windows Task Scheduler autostart (runs headlessly on boot)
powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1
```

For full Android TV build instructions, Cloudflare Tunnel HTTPS setup, and optional YOLO11s object detection, see **[docs/SETUP.md](./docs/SETUP.md)**.

---

## Repository Layout

```text
go2rtc-home-nvr/
├── server/
│   ├── lan-proxy.mjs            # Authenticated reverse proxy, security engine & telemetry
│   ├── grid-stream.mjs          # 20 fps NVENC 2x2 YUV420p compositor & wedged-camera reaper
│   ├── yolo-overlay.mjs         # Optional real-time YOLO bounding-box overlay bridge
│   └── mobile/                  # Hardened Mobile PWA (index.html, manifest, icon)
├── backup/
│   └── backup-daemon.mjs        # 24/7 segmented recorder + GPU off-peak cloud compressor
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
│   ├── start-all.ps1            # Launch all 4 services
│   ├── stop-all.ps1             # Cleanly stop all services
│   ├── start-service.ps1        # Supervised single-service runner with auto-restart
│   ├── install-autostart.ps1    # Windows Task Scheduler installer
│   └── run-service-headless.vbs # Hidden window launcher for Task Scheduler
├── config/
│   ├── go2rtc.yaml.example      # Sanitized loopback-only go2rtc config template
│   └── grid-features.json.example
├── docs/
│   ├── ARCHITECTURE.md          # Pipeline & protocol deep dive
│   ├── SETUP.md                 # End-to-end installation & deployment guide
│   ├── CAMERAS.md               # Camera compatibility matrix & how to add yours
│   ├── SECURITY.md              # Threat model, auth, lockout & tunnel hardening
│   └── assets/                  # Architecture diagrams & UI showcases
├── .env.example
├── .gitignore
├── llms.txt                     # Concise project summary for AI agents and search
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE
```

---

## FAQ

**Which cameras does it support?**
Any camera [go2rtc](https://github.com/AlexxIT/go2rtc) can ingest: RTSP/ONVIF IP cameras (Hikvision, Reolink, Tapo, Wyze, and similar) and Xiaomi Mi Home cameras. Video, grid, backup and the apps are camera-agnostic; PTZ is Xiaomi-only today and the siren needs an audio backchannel. See [docs/CAMERAS.md](./docs/CAMERAS.md).

**Does it send my video to the cloud?**
No. Live video stays on your LAN. The optional backup writes compressed clips to a folder you choose (`DRIVE_DIR`, for example a Google Drive, OneDrive or rclone mount). The optional weather/AQI widget only contacts Open-Meteo when you set `AQI_*` variables.

**How is it different from Frigate or other NVRs?**
Frigate and similar suites are more full-featured (built-in detection, Home Assistant integration). This project is a smaller zero-npm-dependency stack focused on a stall-proof 20 fps NVENC 2×2 grid, a ~33 KB native Android TV monitor, a hardened mobile PWA and aggressive off-peak GPU-compressed backup.

**How do I watch remotely?**
Put HTTPS in front of `server/lan-proxy.mjs` (Cloudflare Tunnel, Tailscale, Caddy or Nginx) and open `/mobile`. Never expose go2rtc directly. See [docs/SECURITY.md](./docs/SECURITY.md).

---

## Contributing & License

Contributions, bug reports, and security audits are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md) before opening a PR.

Released under the [MIT License](./LICENSE).
