# Security Architecture & Hardening Guide

Home security cameras are high-value targets. **Mi Cameras Home NVR** treats every inbound request — even on the local network — as untrusted until authenticated.

---

## 1. Defense-in-Depth Layers

| Layer | Mechanism | What It Prevents |
| :--- | :--- | :--- |
| **Network Isolation** | `go2rtc` bound strictly to `127.0.0.1:1984` & `127.0.0.1:8554` | Direct unauthenticated access to camera streams, config, or Xiaomi tokens |
| **Credential Verification** | `crypto.timingSafeEqual` on SHA-256 / raw key comparison | Timing side-channel attacks on API key verification |
| **Session Cookies** | `HttpOnly; SameSite=Strict` + `Secure` (over HTTPS) | XSS cookie theft and cross-site request forgery |
| **Brute-Force Lockout** | Persistent 3-strike 1-hour ban (24-hour repeat ban) in `server/auth-bans.json` | Online password/key guessing, even across server restarts |
| **Subnet & Burst Guards** | `/24` IPv4 subnet aggregation + global rate limiting | Distributed credential stuffing from rotating IPs |
| **WebSocket Protection** | Same-origin verification (`Origin` vs `Host`, falling back to `Sec-Fetch-Site`) on HTTP Upgrade | Cross-Site WebSocket Hijacking (CSWSH) |
| **Browser Hardening** | Strict `Content-Security-Policy`, `HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` | Clickjacking, MIME sniffing, script injection, referrer leaks |
| **Stream Lifecycle** | 10-second server heartbeat (`POST /api/heartbeat`) reaper | Ghost/abandoned streams consuming uplink bandwidth or leaking live frames in background tabs |
| **Visibility & Telemetry** | Daily unique host counter (browser + IP signature) + invalid login counter on TV HUD | Silent unauthorized access or active probing going unnoticed |

---

## 2. Authentication Flow

1. **Initial Login (`POST /api/login`):**
   - Client submits the API key over HTTPS (or LAN HTTP).
   - Server checks IP/subnet ban tables first (returning `429 Too Many Requests` with `Retry-After` if banned).
   - Server compares the key using `crypto.timingSafeEqual`.
   - On failure: increments failure counters, persists ban state to `server/auth-bans.json`, and increments the daily invalid-login counter shown on the Android TV HUD.
   - On success: sets an `HttpOnly; SameSite=Strict` cookie (`Secure` when behind HTTPS/Cloudflare Tunnel).
2. **Subsequent Requests & WebSockets:**
   - Every `/api/*` endpoint and WebSocket upgrade requires either a valid session cookie or an `X-API-Key` header (used by the native Android TV app and local scripts).
   - API keys are **never** required in URL query strings for browser sessions, preventing leaks in browser history, proxy logs, or `Referer` headers.

---

## 3. Recommended Production Checklist

Before exposing your NVR remotely:

- [ ] **Verify `go2rtc.yaml` loopback bindings:** Confirm `api.listen: "127.0.0.1:1984"` and `rtsp.listen: "127.0.0.1:8554"`.
- [ ] **Use HTTPS via Cloudflare Tunnel or Tailscale:** Never expose port `1985` directly to the public internet over plain HTTP.
- [ ] **Rotate `server/api-key.txt` if ever shared or exposed:** Simply delete `server/api-key.txt` and restart `lan-proxy.mjs` to auto-generate a fresh 256-bit key (then update your Android TV APK and phone login).
- [ ] **Optional Cloudflare Access (Zero Trust):** For an extra outer perimeter, put a Cloudflare Access email OTP policy in front of `https://cams.yourdomain.com`.
- [ ] **Monitor the TV HUD:** Keep an eye on `Web today: N hosts • M invalid`. Any unexpected `invalid` count indicates scanning or failed login attempts that were automatically blocked by the 3-strike ban engine.

---

## 4. Known Limitations

- **Session cookie value:** the `cam_key` session cookie currently carries the API key itself (`HttpOnly`, `SameSite=Strict`, and `Secure` over HTTPS) rather than a random server-side session token. Treat a leaked cookie like a leaked key and rotate `server/api-key.txt`. Moving to opaque session IDs is a welcome contribution.
- **No built-in TLS:** terminate HTTPS in front of the proxy (Cloudflare Tunnel, Tailscale, Caddy, Nginx) for any remote access.
