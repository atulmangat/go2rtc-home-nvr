# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **Mi Cameras Home NVR**, please **do not** open a public GitHub issue.

Instead, report it privately using GitHub's **Security Advisories** feature ("Report a vulnerability" under the **Security** tab of this repository) or contact the maintainers directly. Please include:

- A clear description of the vulnerability and its potential impact.
- Steps to reproduce or a minimal proof of concept.
- Any suggested remediation or mitigation.

We aim to acknowledge reports within 48 hours and release a fix promptly once verified.

## Threat Model & Deployment Expectations

This project is designed for **self-hosted home security networks**:

1. **Loopback-Only `go2rtc`:** `go2rtc` MUST remain bound to `127.0.0.1:1984` and `127.0.0.1:8554`. Never expose `go2rtc` directly to the internet.
2. **Authenticated Reverse Proxy:** `server/lan-proxy.mjs` is the sole entry point for LAN and remote clients. It enforces timing-safe API key verification, `HttpOnly; SameSite=Strict` session cookies, CSWSH same-origin checks (`Origin`, falling back to `Sec-Fetch-Site`), strict CSP/HSTS headers, and persistent 3-strike brute-force lockouts.
3. **HTTPS for Remote Access:** When exposing `/mobile` remotely (e.g., via Cloudflare Tunnel, Tailscale Funnel, or Nginx/Caddy), always terminate TLS 1.2+/1.3 in front of the proxy. Never transmit API keys or session cookies over plain HTTP on untrusted networks.
4. **Keep Secrets Out of Git:** Never commit `go2rtc/go2rtc.yaml`, `server/api-key.txt`, `android-tv/key.jks`, or `.env`.

See [docs/SECURITY.md](docs/SECURITY.md) for the complete security architecture and hardening checklist.
