# Changelog

All notable changes to **go2rtc Home NVR** are documented in this file.

## [Unreleased]

### Added
- **ONVIF PTZ (`server/onvif-ptz.mjs`, `POST /api/ptz` and `POST /api/onvif/ptz` in `server/lan-proxy.mjs`):** Pan/tilt for standard ONVIF cameras (Reolink, Tapo, Hikvision, Dahua, etc.) via direct SOAP `ContinuousMove`/`Stop`, keeping the existing auth, direction allowlist and per-camera serialization. `/api/streams` now reports a per-camera `ptz` hint (`xiaomi` | `onvif` | `false`) and the Mobile PWA hides the PTZ pad for unsupported cameras.
- **Dynamic N-Camera Grid (`server/grid-stream.mjs`):** Automatically computes optimal `cols × rows` layouts (`1×1`, `2×1`, `2×2`, `3×2`, `3×3`, `4×3`, `4×4`, …) for any number of cameras with live enable/disable reconciliation.
- **Hardened Admin Control Panel (`/admin`):** Authenticated web UI + `/api/admin/*` routes to toggle individual cameras on/off for the grid and recording, tune upload windows/retention, and configure & test storage backends (with automatic secret masking).
- **Zero-Dependency Pluggable Storage (`backup/storage-backends.mjs`):** Upload compressed clips to **Local/NAS/Google Drive**, **S3-compatible** object storage (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi via native AWS SigV4 in `node:crypto`), **WebDAV** (Nextcloud/Synology), or **rclone** (70+ cloud providers).
- **Docker & Linux support:** Added `Dockerfile`, `docker-compose.yml` (loopback-isolated `go2rtc` + `proxy` + `grid` + `backup`), and `scripts/start-linux.sh`.
- **Configurable grid encoder (`GRID_ENCODER`):** Supports `hevc_nvenc` (default for NVIDIA GPUs) as well as CPU `libx264` / `libx265` for Linux, macOS, and ARM/Raspberry Pi hosts.
- **GitHub Actions CI & Community Health:** Automated syntax, `docker-compose.yml`, and secret-leak checks on every push/PR, plus structured Bug, Feature, and Camera Compatibility issue templates.
- **`package.json`:** Zero-dependency manifest (`"dependencies": {}`) with `npm run check` and service start scripts.
- **GitHub Pages landing site:** Static documentation & overview site with `JSON-LD`, OpenGraph preview, `sitemap.xml`, and `robots.txt`.

### Fixed
- **Faster stall recovery in `server/grid-stream.mjs`:** Increased FFmpeg `-probesize` (`1 MB`), `-analyzeduration` (`3 s`), and `-buffer_size` (`256 KB`) so respawned decoders reliably catch the first HEVC IDR keyframe; tightened `CAMERA_STALL_MS` (`8 s`) and `CAMERA_STARTUP_MS` (`12 s`).
- **Faster wedged-producer recycle in `server/lan-proxy.mjs`:** Reduced wedged producer detection from `120 s` → `60 s` and recycle cooldown from `15 min` → `3 min`.

## [1.0.0] - 2026-12-08

### Added
- Initial public MIT release of **go2rtc Home NVR**.
- Decoupled 20 fps NVENC 2×2 grid compositor (`server/grid-stream.mjs`) with optional YOLO11s overlay.
- Hardened LAN/remote proxy & Mobile PWA (`server/lan-proxy.mjs`, `server/mobile/`) with timing-safe auth, persistent 3-strike lockouts, CSWSH protection, 1×–5× pinch-zoom, serialized PTZ, and 10-second heartbeat cutoff.
- ~33 KB native Android TV app (`android-tv/`) using zero-copy `MediaCodec` + `SurfaceView`.
- Off-peak GPU-compressed cloud backup daemon (`backup/backup-daemon.mjs`).
