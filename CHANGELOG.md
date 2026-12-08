# Changelog

All notable changes to **go2rtc Home NVR** are documented in this file.

## [Unreleased]

### Added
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
