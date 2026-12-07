# Contributing to Mi Cameras Home NVR

Thank you for your interest in contributing! This project aims to stay **fast, minimal, dependency-light, and security-first**.

## Ground Rules

1. **Zero Secret Leaks:** Never commit `go2rtc.yaml`, `api-key.txt`, `.env`, signing keystores (`.jks`), personal IPs, camera DIDs, or local paths.
2. **Keep It Lean:** The Node.js services (`server/` and `backup/`) intentionally use **zero npm dependencies** (built-in Node.js modules only), and the Android TV app compiles directly with `javac` + `d8` + `aapt2` (no heavy Gradle wrapper required). Please preserve this philosophy unless a dependency provides overwhelming value.
3. **Security First:** Any change touching `server/lan-proxy.mjs` or `server/mobile/index.html` must preserve:
   - Timing-safe credential comparison (`crypto.timingSafeEqual`)
   - `HttpOnly; SameSite=Strict` cookies (plus `Secure` over HTTPS)
   - CSWSH `Origin` / `Host` validation on WebSocket upgrades
   - Brute-force lockout protections and strict CSP headers

## Camera Support Contributions

We want this to work with as many cameras as possible, not just Xiaomi. Compatibility reports, new-brand notes, ONVIF PTZ and other camera-support PRs are very welcome — see [docs/CAMERAS.md](docs/CAMERAS.md). Never include real credentials, camera DIDs or IPs in a PR.

## Development Workflow

1. Fork the repository and create a descriptive feature branch (`git checkout -b feat/my-improvement`).
2. Run syntax checks before opening a PR:
   ```bash
   node --check server/lan-proxy.mjs
   node --check server/grid-stream.mjs
   node --check server/yolo-overlay.mjs
   node --check backup/backup-daemon.mjs
   python -m py_compile yolo/yolo-worker.py
   ```
3. Verify your changes do not contain personal IPs, credentials, or hardcoded user directories.
4. Open a Pull Request describing the problem, your approach, and how you tested it.
