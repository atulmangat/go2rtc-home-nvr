# Architecture Deep Dive

<p align="center">
  <img src="./assets/architecture-overview.png" alt="System Architecture Diagram" width="100%" />
</p>

## Design Philosophy

1. **Zero npm Dependencies:** Every Node.js service (`lan-proxy.mjs`, `grid-stream.mjs`, `yolo-overlay.mjs`, `backup-daemon.mjs`) uses only built-in Node.js standard library modules (`node:http`, `node:net`, `node:crypto`, `node:child_process`, `node:fs`). No `node_modules` bloat, no supply-chain churn.
2. **Loopback Isolation:** `go2rtc` handles camera protocol negotiation (Xiaomi Mi Home `xiaomi://` P2P/cloud tokens, RTSP, ONVIF, backchannel audio) and binds strictly to `127.0.0.1:1984` (HTTP/WS) and `127.0.0.1:8554` (RTSP).
3. **Predictable Frame Pacing:** Consumer Wi-Fi cameras frequently drop frames, drift FPS, or stall silently. Rather than piping 4 raw streams directly into a single FFmpeg `xstack` filter (where one stalled camera freezes the entire grid), `grid-stream.mjs` decouples camera decoding from grid encoding.

---

## 1. Monotonic 20 fps NVENC 2×2 Grid (`server/grid-stream.mjs`)

### Why Decoupled YUV420p Compositing?
If you feed 4 live RTSP inputs into one FFmpeg `xstack` command, a single camera reconnect or packet stall halts the entire composite output.

Instead, `grid-stream.mjs` runs:
- **4 independent FFmpeg decoder workers** (one per camera), each decoding its local `rtsp://127.0.0.1:8554/<cam>` stream into raw `960×540` `yuv420p` frames written to a per-camera ring buffer in memory.
- **1 monotonic 20.00 fps compositor loop** that blits the latest available `yuv420p` frame from all 4 quadrants into a `1920×1080` canvas (`1920 * 1080 * 1.5` bytes) every 50 ms — even if one camera is mid-reconnect.
- **1 NVENC HEVC encoder** (`hevc_nvenc` with Closed-GOP, single-reference frames, low-latency CBR/VBR) publishing the composite stream back to `rtsp://127.0.0.1:8554/grid`.

### Wedged-Producer Auto-Recycle
Xiaomi P2P streams can occasionally stay connected at the TCP/RTSP layer while delivering zero new video frames. `grid-stream.mjs` tracks per-camera frame timestamps and automatically restarts any decoder (and nudges `go2rtc`) if a camera goes stale, without interrupting the other 3 quadrants.

### Optional YOLO11s Overlay (`server/yolo-overlay.mjs` + `yolo/yolo-worker.py`)
When `yoloEnabled` is toggled on in `server/grid-features.json`, frames are periodically sent over a lightweight local pipe to `yolo-worker.py` (Ultralytics YOLO11s) and detection bounding boxes (person, vehicle, pet) are drawn directly onto the YUV420p frame buffer before NVENC encoding — adding zero extra transcode stages.

---

## 2. Hardened LAN & Remote Proxy (`server/lan-proxy.mjs`)

`lan-proxy.mjs` is the single HTTP/WebSocket entry point on port `1985`:

- **Mobile PWA (`GET /mobile`)**: Serves the self-contained dark glassmorphic PWA (`server/mobile/index.html`, `manifest.webmanifest`, `icon.svg`).
- **MSE / WebSocket Streaming (`/api/ws`)**: Authenticates the upgrade request, validates `Origin`/`Host`, and bridges the browser WebSocket to `127.0.0.1:1984/api/ws`.
- **10-Second Heartbeat Reaper (`POST /api/heartbeat`)**: Mobile browsers on iOS/Android often leave WebSockets half-open when backgrounded or locked. The proxy tracks active WebSocket sessions against client heartbeats and forcibly terminates upstream `go2rtc` streams within 10 seconds of a missed heartbeat, keeping residential uplink bandwidth at `0 KB/s` when idle.
- **Serialized PTZ Control (`POST /api/ptz`)**: Translates directional pan/tilt requests and serializes them per camera so rapid taps never jam the camera motor or drop active streams. Xiaomi cameras are proxied to go2rtc (`/api/xiaomi/ptz`); ONVIF cameras are driven directly by `server/onvif-ptz.mjs` (SOAP `ContinuousMove`/`Stop`, host and credentials resolved server-side from go2rtc producer URLs).
- **All-Camera Siren (`POST /api/siren`)**: Generates a PCMA 8 kHz alarm tone and pushes it via `go2rtc`'s two-way audio backchannel across all configured cameras for 30 seconds.
- **Daily Web Viewer Telemetry (`GET /api/stats`)**: Computes a privacy-preserving daily unique host count using a hashed browser + IP signature and tracks invalid login attempts, exposed to the Android TV HUD.

---

## 3. Native 33 KB Android TV App (`android-tv/`)

Instead of embedding a heavy WebView or ExoPlayer dependency (which can easily balloon to 30+ MB and struggle with 24/7 memory leaks on budget Android TV sticks), `CameraActivity.java` uses Android's built-in **`MediaCodec`**, **`SurfaceView`**, and a minimal raw RTSP/RTP HEVC depacketizer:

- **Zero-Copy Hardware Decode:** Compressed HEVC NAL units go straight from the socket into `MediaCodec` and render directly onto the hardware `SurfaceView`.
- **Closed-GOP Instant Switch:** Because `grid-stream.mjs` emits frequent IDR keyframes with Closed-GOP, switching between the 2×2 grid and individual cameras locks on in under a second.
- **Built-in Watchdog:** Automatically reconnects on Wi-Fi hiccups or server restarts, keeping the TV monitor running unattended for weeks.
- **HUD & Siren Trigger:** Polls `/api/stats` for `Web today: N hosts • M invalid`, and listens for a 6-click remote beacon to trigger `POST /api/siren`.

---

## 4. GPU Cloud Backup Daemon (`backup/backup-daemon.mjs`)

- **Local Recording:** Continuously records camera streams into rolling local MP4 segments (`recordings/`) and prunes files older than `RETENTION_DAYS` (default `3` days).
- **Off-Peak GPU Compression:** During the configured upload window (default `02:00`–`08:00`), transcodes segments using NVIDIA NVENC HEVC (`720p @ 5 fps`, `CQ 38`, `16 kbps AAC`), achieving **~90–93% file size reduction** (~1.5 GB/day across 4 cameras) while preserving clear forensic readability.
- **Bandwidth-Throttled Sync:** Copies compressed archives into a local cloud-sync folder (`DRIVE_DIR`, e.g., Google Drive for Desktop, OneDrive, or `rclone`) with configurable `MAX_UPLOAD_MB_PER_SEC` throttling so daytime internet usage is never impacted.
