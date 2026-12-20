#!/usr/bin/env node
/**
 * Authenticated, safe LAN HTTP/WebSocket reverse proxy for go2rtc.
 *
 * - Listens on 0.0.0.0:1985 (reachable from all local networks) while keeping
 *   go2rtc bound strictly to 127.0.0.1:1984.
 * - Requires API key auth on every HTTP & WebSocket request via:
 *     1) Header: X-API-Key: <key>  (or Authorization: Bearer <key>)
 *     2) Cookie: cam_key=<key>     (set automatically when opening /?key=<key> or /grid.html?key=<key>)
 *     3) Query:  ?key=<key>
 * - Allowlists ONLY video streams, sanitized /api/streams, /health, UI assets, and PTZ
 *   (Xiaomi via go2rtc, ONVIF cameras via direct SOAP from server/onvif-ptz.mjs).
 * - Blocks /api/config, /api/restart, and all admin/mutating routes with 403 Forbidden.
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadNvrConfig,
  saveNvrConfig,
  redactNvrConfig,
  isCameraEnabledFor,
  computeGridLayout,
} from './nvr-config.mjs';
import { createStorageBackend } from '../backup/storage-backends.mjs';
import {
  classifyProducerUrl,
  classifyProducers,
  moveOnvifPtz,
  resolveOnvifTarget,
} from './onvif-ptz.mjs';
import { createHaTelemetry } from './ha-telemetry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LISTEN_HOST = process.env.PROXY_HOST || '0.0.0.0';
const LISTEN_PORT = Number(process.env.PROXY_PORT || 1985);
const UPSTREAM_HOST = process.env.GO2RTC_HOST || '127.0.0.1';
const UPSTREAM_PORT = Number(process.env.GO2RTC_PORT || 1984);
const API_KEY_FILE = process.env.API_KEY_FILE || path.resolve(__dirname, 'api-key.txt');
const BACKUP_STATUS_FILE =
  process.env.BACKUP_STATUS_FILE || path.resolve(__dirname, '../backup/status.json');

function loadApiKey() {
  if (process.env.API_KEY && process.env.API_KEY.trim()) {
    return process.env.API_KEY.trim();
  }
  if (!fs.existsSync(API_KEY_FILE)) {
    const generated = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(API_KEY_FILE, generated + '\n', { mode: 0o600 });
    return generated;
  }
  const key = fs.readFileSync(API_KEY_FILE, 'utf8').trim();
  if (!key) throw new Error(`API key file ${API_KEY_FILE} is empty`);
  return key;
}

const API_KEY = loadApiKey();
const API_KEY_BUF = Buffer.from(API_KEY, 'utf8');

function timingSafeMatch(candidate) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const buf = Buffer.from(candidate.trim(), 'utf8');
  if (buf.length !== API_KEY_BUF.length) return false;
  return crypto.timingSafeEqual(buf, API_KEY_BUF);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractKey(req, url) {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return { key: headerKey.trim(), source: 'header' };
  }
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return { key: auth.slice(7).trim(), source: 'header' };
  }
  const queryKey = url.searchParams.get('key');
  if (queryKey) {
    return { key: queryKey.trim(), source: 'query' };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.cam_key) {
    return { key: cookies.cam_key, source: 'cookie' };
  }
  return { key: null, source: null };
}

const ALLOWED_GET_EXACT = new Set([
  '/',
  '/grid.html',
  '/stream.html',
  '/hls.html',
  '/video-rtc.js',
  '/video-stream.js',
  '/main.js',
  '/api/stream.mp4',
  '/api/stream.m3u8',
  '/api/stream.mjpeg',
  '/api/frame.jpeg',
]);

const ALLOWED_GET_PREFIXES = ['/api/hls/'];
const ALLOWED_PTZ_DIRS = new Set(['up', 'down', 'left', 'right']);
const ptzInFlight = new Map(); // cam -> timestamp
const ptzLastDone = new Map(); // cam -> timestamp
const PTZ_COOLDOWN_MS = 800;
const MOBILE_DIR = path.resolve(__dirname, 'mobile');
const WEB_STATS_FILE = path.resolve(__dirname, 'webview-stats.json');
const MOBILE_HEARTBEAT_TTL_MS = 10 * 1000; // stop mobile webview stream if no heartbeat for 10s
const mobileSessions = new Map(); // sid -> { lastBeat, hostKey, ip, cleanups: Set<Function> }

function localDateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function summarizeBrowser(ua = '', chPlat = '') {
  const plat = String(chPlat || '').replace(/"/g, '').trim();
  let os = plat || 'Unknown';
  if (!plat) {
    if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
    else if (/Linux/i.test(ua)) os = 'Linux';
  }
  let br = 'Browser';
  if (/Edg\//i.test(ua)) br = 'Edge';
  else if (/CriOS|Chrome\//i.test(ua)) br = 'Chrome';
  else if (/FxiOS|Firefox\//i.test(ua)) br = 'Firefox';
  else if (/Safari\//i.test(ua)) br = 'Safari';
  else if (/curl/i.test(ua)) br = 'curl';
  return `${br}/${os}`;
}

function extractDevId(req) {
  const cookies = parseCookies(req.headers.cookie);
  const raw = typeof cookies.cam_dev_id === 'string' ? cookies.cam_dev_id.trim() : '';
  return /^[a-f0-9]{16,32}$/i.test(raw) ? raw.toLowerCase() : '';
}

function computeWebHostIdentity(req) {
  const ip = getClientIp(req);
  const ua = String(req.headers['user-agent'] || '').slice(0, 220);
  const chUa = String(req.headers['sec-ch-ua'] || '').slice(0, 120);
  const chPlat = String(req.headers['sec-ch-ua-platform'] || '').slice(0, 40);
  const chMob = String(req.headers['sec-ch-ua-mobile'] || '').slice(0, 10);
  const lang = String(req.headers['accept-language'] || '').split(',')[0].trim().slice(0, 24);
  const country = isLoopbackIp(normalizeIp(req.socket?.remoteAddress || ''))
    ? String(req.headers['cf-ipcountry'] || '').slice(0, 8)
    : 'LAN';
  const existingDevId = extractDevId(req);
  const devId = existingDevId || crypto.randomBytes(12).toString('hex');

  const browserSig = crypto
    .createHash('sha256')
    .update(`${ua}|${chUa}|${chPlat}|${chMob}|${lang}`)
    .digest('hex')
    .slice(0, 12);

  // Stable across Wi-Fi <-> 5G for the same browser (via devId), distinct for 2 devices on same Wi-Fi IP,
  // and distinct if a cookie is ever copied to a different browser/OS (via browserSig).
  const anchor = existingDevId ? `dev:${existingDevId}` : `ip:${ip}`;
  const hostKey = crypto
    .createHash('sha256')
    .update(`${anchor}|${browserSig}`)
    .digest('hex')
    .slice(0, 16);

  return {
    hostKey,
    browserSig,
    ip,
    country,
    label: summarizeBrowser(ua, chPlat),
    devId,
    needsDevCookie: !existingDevId,
  };
}

function buildDevCookie(req, devId) {
  const secure = isHttpsRequest(req) ? '; Secure' : '';
  return `cam_dev_id=${devId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=15552000${secure}`;
}

let webStats = { date: localDateKey(), hosts: new Map(), invalidToday: 0, blockedToday: 0 };

function loadWebStats() {
  try {
    if (!fs.existsSync(WEB_STATS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(WEB_STATS_FILE, 'utf8'));
    if (raw && raw.date === localDateKey() && raw.hosts && typeof raw.hosts === 'object' && !Array.isArray(raw.hosts)) {
      const m = new Map();
      for (const [k, v] of Object.entries(raw.hosts)) {
        if (v && typeof v === 'object') m.set(k, v);
      }
      webStats = {
        date: raw.date,
        hosts: m,
        invalidToday: Number(raw.invalidToday || 0),
        blockedToday: Number(raw.blockedToday || 0),
      };
    }
  } catch {}
}

function saveWebStats() {
  try {
    const hostsObj = {};
    for (const [k, v] of webStats.hosts.entries()) hostsObj[k] = v;
    fs.writeFile(
      WEB_STATS_FILE,
      JSON.stringify(
        {
          date: webStats.date,
          hosts: hostsObj,
          invalidToday: webStats.invalidToday,
          blockedToday: webStats.blockedToday,
        },
        null,
        2
      ),
      () => {}
    );
  } catch {}
}

function ensureWebStatsDay() {
  const today = localDateKey();
  if (webStats.date !== today) {
    webStats = { date: today, hosts: new Map(), invalidToday: 0, blockedToday: 0 };
    saveWebStats();
  }
}

function recordInvalidLoginStat(newlyLocked = false) {
  ensureWebStatsDay();
  webStats.invalidToday += 1;
  if (newlyLocked) webStats.blockedToday += 1;
  saveWebStats();
  try {
    haTelemetry.notifyAuthEvent({
      invalidToday: webStats.invalidToday,
      blockedToday: webStats.blockedToday,
      newlyLocked,
    });
  } catch {}
}

function recordWebViewHost(req) {
  ensureWebStatsDay();
  const id = computeWebHostIdentity(req);
  if (!id.ip || id.ip === 'unknown') return id;
  const nowIso = new Date().toISOString();

  // If this browser just received its cam_dev_id cookie right after login, upgrade its initial ip-keyed entry in-place
  if (!id.needsDevCookie && !webStats.hosts.has(id.hostKey)) {
    const ipKey = crypto.createHash('sha256').update(`ip:${id.ip}|${id.browserSig}`).digest('hex').slice(0, 16);
    const initial = webStats.hosts.get(ipKey);
    if (initial) {
      webStats.hosts.delete(ipKey);
      webStats.hosts.set(id.hostKey, { ...initial, lastSeen: nowIso });
      saveWebStats();
      return id;
    }
  }

  const prev = webStats.hosts.get(id.hostKey);
  if (!prev) {
    webStats.hosts.set(id.hostKey, {
      label: id.label,
      ips: [id.ip],
      browserSig: id.browserSig,
      country: id.country,
      firstSeen: nowIso,
      lastSeen: nowIso,
    });
    saveWebStats();
  } else {
    let changed = false;
    if (!prev.ips.includes(id.ip)) {
      prev.ips.push(id.ip);
      changed = true;
    }
    prev.lastSeen = nowIso;
    if (changed) saveWebStats();
  }
  return id;
}

function getWebViewStatsSummary() {
  ensureWebStatsDay();
  const now = Date.now();
  const activeKeys = new Set();
  for (const s of mobileSessions.values()) {
    if (now - s.lastBeat <= MOBILE_HEARTBEAT_TTL_MS && s.hostKey) {
      activeKeys.add(s.hostKey);
    }
  }
  return {
    ok: true,
    date: webStats.date,
    uniqueToday: webStats.hosts.size,
    activeNow: activeKeys.size,
    invalidToday: webStats.invalidToday,
    blockedToday: webStats.blockedToday,
  };
}
loadWebStats();

// Home Assistant telemetry bridge (webhook POSTs and/or minimal MQTT publish client, zero npm deps)
const haTelemetry = createHaTelemetry(loadNvrConfig().telemetry);
const cameraOnlineMap = new Map(); // cam -> bool, refreshed by the 20s supervisor loop
haTelemetry.setStateProvider(() => {
  const summary = getWebViewStatsSummary();
  return {
    cameras: Array.from(cameraOnlineMap.entries()).map(([name, online]) => ({ name, online })),
    uniqueToday: summary.uniqueToday,
    activeNow: summary.activeNow,
    invalidToday: summary.invalidToday,
    blockedToday: summary.blockedToday,
  };
});
haTelemetry.start();

function sanitizeSid(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim();
  return /^[a-zA-Z0-9_-]{8,64}$/.test(cleaned) ? cleaned : '';
}

function extractMobileSid(req, url) {
  const fromQuery = sanitizeSid(url.searchParams.get('sid') || '');
  if (fromQuery) return fromQuery;
  const cookies = parseCookies(req.headers.cookie);
  return sanitizeSid(cookies.cam_mobile_sid || '');
}

function touchMobileSession(sid, hostKey = '', ip = '') {
  if (!sid) return null;
  let s = mobileSessions.get(sid);
  if (!s) {
    s = { lastBeat: Date.now(), hostKey, ip, cleanups: new Set() };
    mobileSessions.set(sid, s);
  } else {
    s.lastBeat = Date.now();
    if (hostKey) s.hostKey = hostKey;
    if (ip) s.ip = ip;
  }
  return s;
}

function isMobileSessionAlive(sid) {
  if (!sid) return false;
  const s = mobileSessions.get(sid);
  return Boolean(s && Date.now() - s.lastBeat <= MOBILE_HEARTBEAT_TTL_MS);
}

function stopMobileSession(sid, reason = 'stopped') {
  const s = mobileSessions.get(sid);
  if (!s) return 0;
  const count = s.cleanups.size;
  for (const fn of Array.from(s.cleanups)) {
    try { fn(); } catch {}
  }
  s.cleanups.clear();
  mobileSessions.delete(sid);
  if (count > 0) {
    console.log(`[lan-proxy] Mobile session ${sid.slice(0, 8)} ${reason} — terminated ${count} stream(s)`);
  }
  return count;
}

function registerMobileStreamCleanup(sid, fn) {
  if (!sid) return () => {};
  const s = mobileSessions.get(sid);
  if (!s) return () => {};
  s.cleanups.add(fn);
  return () => {
    const cur = mobileSessions.get(sid);
    if (cur) cur.cleanups.delete(fn);
  };
}

// Reap any mobile webview session that misses heartbeat for >10 seconds
setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of mobileSessions.entries()) {
    if (now - s.lastBeat > MOBILE_HEARTBEAT_TTL_MS) {
      stopMobileSession(sid, 'missed heartbeat >10s');
    }
  }
}, 1000);

// Multi-signal brute-force & intrusion guard (persisted to disk so restarts never clear active bans):
// - Trusts CF-Connecting-IP / X-Forwarded-For ONLY when arriving from local tunnel (127.0.0.1 / ::1)
// - Locks client IP (and client fingerprint) for 1 HOUR after >3 wrong API keys (4th wrong key or 3 strikes -> blocked 1h; repeat offenders -> 24h)
// - Also tracks /24 (IPv4) or /64 (IPv6) subnet (6 fails -> 1h subnet ban) to defeat carrier/VPN IP rotation
// - Global burst guard (>20 external fails in 10 min -> 15m pause on new external logins)
// - Random 600–1200ms tarpit delay on every failed auth attempt
const AUTH_BAN_FILE = path.resolve(__dirname, 'auth-bans.json');
const AUTH_FAIL_WINDOW_MS = 60 * 60 * 1000; // 1-hour sliding window
const AUTH_LOCKOUT_MS = 60 * 60 * 1000; // 1-hour ban
const AUTH_REPEAT_LOCKOUT_MS = 24 * 60 * 60 * 1000; // 24-hour ban for repeat offenders
const AUTH_MAX_FAILS = 3; // after 3 failed attempts, >3rd attempt is blocked for 1 hour
const SUBNET_MAX_FAILS = 6;
const GLOBAL_BURST_WINDOW_MS = 10 * 60 * 1000;
const GLOBAL_BURST_MAX_FAILS = 20;
const GLOBAL_BURST_LOCK_MS = 15 * 60 * 1000;

const authFailures = new Map(); // key ("ip:<ip>" | "sub:<subnet>" | "fp:<hash>") -> { count, firstAt, lockedUntil, strikes }
let globalFailTimestamps = [];
let globalExternalLockUntil = 0;

function loadPersistedBans() {
  try {
    if (!fs.existsSync(AUTH_BAN_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(AUTH_BAN_FILE, 'utf8'));
    const now = Date.now();
    for (const [k, v] of Object.entries(raw || {})) {
      if (v && typeof v.lockedUntil === 'number' && v.lockedUntil > now) {
        authFailures.set(k, v);
      }
    }
  } catch {}
}

function savePersistedBans() {
  try {
    const now = Date.now();
    const out = {};
    for (const [k, v] of authFailures.entries()) {
      if (v.lockedUntil > now) out[k] = v;
    }
    fs.writeFile(AUTH_BAN_FILE, JSON.stringify(out, null, 2), () => {});
  } catch {}
}
loadPersistedBans();

function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return 'unknown';
  let ip = raw.trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip || 'unknown';
}

function isLoopbackIp(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function isLanIp(ip) {
  return (
    isLoopbackIp(ip) ||
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ||
    ip.startsWith('fe80:')
  );
}

function getClientIp(req) {
  const peer = normalizeIp(req.socket?.remoteAddress || '');
  // Only trust Cloudflare / proxy headers when the TCP peer is our local cloudflared tunnel
  if (isLoopbackIp(peer)) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) return normalizeIp(cfIp);
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return normalizeIp(xff.split(',')[0]);
  }
  return peer;
}

function getSubnetKey(ip) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    const parts = ip.split('.');
    return `sub:${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  if (ip.includes(':')) {
    const parts = ip.split(':').slice(0, 4).join(':');
    return `sub:${parts}::/64`;
  }
  return null;
}

function getClientKeys(req) {
  const ip = getClientIp(req);
  const ua = String(req.headers['user-agent'] || '').slice(0, 160);
  const fpHash = crypto.createHash('sha256').update(`${ip}|${ua}`).digest('hex').slice(0, 16);
  const keys = [`ip:${ip}`, `fp:${fpHash}`];
  const sub = getSubnetKey(ip);
  if (sub && !isLanIp(ip)) keys.push(sub);
  return { ip, keys, isExternal: !isLanIp(ip) };
}

function getLockoutRemainingSec(req, { isLoginAttempt = false } = {}) {
  const { keys, isExternal } = getClientKeys(req);
  const now = Date.now();
  let maxRem = 0;

  if (isLoginAttempt && isExternal && globalExternalLockUntil > now) {
    maxRem = Math.max(maxRem, Math.ceil((globalExternalLockUntil - now) / 1000));
  }

  for (const k of keys) {
    const rec = authFailures.get(k);
    if (!rec) continue;
    if (rec.lockedUntil && now < rec.lockedUntil) {
      maxRem = Math.max(maxRem, Math.ceil((rec.lockedUntil - now) / 1000));
    } else if (now - rec.firstAt > AUTH_FAIL_WINDOW_MS) {
      authFailures.delete(k);
    }
  }
  return maxRem;
}

function recordAuthFailure(req) {
  const { ip, keys, isExternal } = getClientKeys(req);
  const now = Date.now();
  let newlyLocked = false;

  for (const k of keys) {
    const limit = k.startsWith('sub:') ? SUBNET_MAX_FAILS : AUTH_MAX_FAILS;
    let rec = authFailures.get(k);
    if (!rec || (now - rec.firstAt > AUTH_FAIL_WINDOW_MS && now >= rec.lockedUntil)) {
      rec = { count: 1, firstAt: now, lockedUntil: 0, strikes: rec?.strikes || 0 };
      authFailures.set(k, rec);
      continue;
    }
    rec.count += 1;
    if (rec.count >= limit && now >= rec.lockedUntil) {
      rec.strikes = (rec.strikes || 0) + 1;
      const lockMs = rec.strikes >= 2 ? AUTH_REPEAT_LOCKOUT_MS : AUTH_LOCKOUT_MS;
      rec.lockedUntil = now + lockMs;
      newlyLocked = true;
      console.warn(
        `[lan-proxy] SECURITY: Locked ${k} (ip=${ip}) for ${Math.round(lockMs / 60000)} min after ${rec.count} wrong API keys (strike #${rec.strikes})`
      );
    }
  }

  if (isExternal) {
    globalFailTimestamps = globalFailTimestamps.filter((t) => now - t < GLOBAL_BURST_WINDOW_MS);
    globalFailTimestamps.push(now);
    if (globalFailTimestamps.length >= GLOBAL_BURST_MAX_FAILS && now >= globalExternalLockUntil) {
      globalExternalLockUntil = now + GLOBAL_BURST_LOCK_MS;
      console.warn(
        `[lan-proxy] SECURITY: Global external login pause (15 min) triggered after ${globalFailTimestamps.length} failures in 10 min`
      );
    }
  }

  if (authFailures.size > 5000) {
    for (const [ek, ev] of authFailures.entries()) {
      if (now >= ev.lockedUntil && now - ev.firstAt > AUTH_FAIL_WINDOW_MS) authFailures.delete(ek);
      if (authFailures.size <= 4000) break;
    }
  }
  if (newlyLocked) savePersistedBans();
  recordInvalidLoginStat(newlyLocked);
}

function clearAuthFailure(req) {
  const { keys } = getClientKeys(req);
  for (const k of keys) {
    if (!k.startsWith('sub:')) authFailures.delete(k);
  }
}

function tarpitDelay() {
  const ms = 600 + crypto.randomInt(0, 600);
  return new Promise((r) => setTimeout(r, ms));
}

function isHttpsRequest(req) {
  return String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

function isSameOriginHeader(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!host) return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim()) {
    try {
      return new URL(origin).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  return true;
}

function buildAuthCookie(req, clear = false) {
  const secure = isHttpsRequest(req) ? '; Secure' : '';
  if (clear) {
    return `cam_key=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`;
  }
  return `cam_key=${encodeURIComponent(API_KEY)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`;
}

function readSmallJsonBody(req, maxBytes = 2048) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function serveStaticMobile(req, res, filename, contentType, cacheControl = 'no-store') {
  try {
    const data = fs.readFileSync(path.join(MOBILE_DIR, filename));
    const headers = {
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    };
    if (isHttpsRequest(req)) {
      headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
    }
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
}

// Siren backchannel audio support (streams PCMA/8000 wailing siren via go2rtc to one or all cameras)
const SCOOP_FFMPEG = path.join(os.homedir(), 'scoop', 'apps', 'ffmpeg', 'current', 'bin', 'ffmpeg.exe');
const FFMPEG_BIN =
  process.env.FFMPEG_BIN ||
  (fs.existsSync(SCOOP_FFMPEG) ? SCOOP_FFMPEG : 'ffmpeg');
let sirenActiveUntil = 0;
let lastSirenCameras = [];

function ensureSirenWav(durationSec) {
  const wavPath = path.resolve(__dirname, `siren_${durationSec}s.wav`);
  if (fs.existsSync(wavPath) && fs.statSync(wavPath).size > 1000) {
    return Promise.resolve(wavPath);
  }
  return new Promise((resolve, reject) => {
    const expr = `aevalsrc=0.90*sin(2*PI*(1100*t-(400/(2*PI*1.2))*cos(2*PI*1.2*t))):s=8000:d=${durationSec}`;
    execFile(
      FFMPEG_BIN,
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', expr, '-ar', '8000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath],
      { timeout: 15000, windowsHide: true },
      (err) => {
        if (err) reject(err);
        else resolve(wavPath);
      }
    );
  });
}

function postUpstreamEmpty(upstreamPath, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: 'POST', path: upstreamPath, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode });
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString('utf8').slice(0, 120)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.end();
  });
}

async function triggerSiren({ target = 'all', duration = 30 }) {
  const dur = Math.max(3, Math.min(60, Math.round(Number(duration) || 30)));
  const now = Date.now();
  if (now < sirenActiveUntil - 2000) {
    return {
      ok: true,
      alreadyActive: true,
      duration: dur,
      remainingSec: Math.ceil((sirenActiveUntil - now) / 1000),
      cameras: lastSirenCameras,
      failed: [],
    };
  }

  const [wavPath, streams] = await Promise.all([
    ensureSirenWav(dur),
    fetchUpstreamJson('/api/streams'),
  ]);
  const allCams = Object.keys(streams || {}).filter((n) => n !== 'grid');
  const cams = target === 'all' ? allCams : allCams.filter((n) => n === target);
  if (cams.length === 0) {
    throw new Error(target === 'all' ? 'No cameras available' : `Unknown camera: ${target}`);
  }

  const wavFwd = wavPath.replace(/\\/g, '/');
  const srcParam = encodeURIComponent(`ffmpeg:${wavFwd}#audio=pcma#input=file`);
  const results = await Promise.allSettled(
    cams.map((cam) =>
      postUpstreamEmpty(`/api/streams?dst=${encodeURIComponent(cam)}&src=${srcParam}`, 8000).then(() => cam)
    )
  );

  const started = [];
  const failed = [];
  results.forEach((r, idx) => {
    if (r.status === 'fulfilled') started.push(cams[idx]);
    else failed.push({ camera: cams[idx], error: r.reason?.message || 'failed' });
  });

  if (started.length > 0) {
    sirenActiveUntil = Date.now() + dur * 1000;
    lastSirenCameras = started;
    console.log(`[lan-proxy] Siren triggered (${dur}s) on [${started.join(', ')}]${failed.length ? ` (failed: ${failed.map((f) => f.camera).join(', ')})` : ''}`);
  }

  return { ok: started.length > 0, alreadyActive: false, duration: dur, remainingSec: dur, cameras: started, failed };
}

// Air quality for the TV status line (Open-Meteo, no API key). Set AQI_PLACE, AQI_LAT, AQI_LON to enable.
const AQI_PLACE = process.env.AQI_PLACE || '';
const AQI_LAT = process.env.AQI_LAT || '';
const AQI_LON = process.env.AQI_LON || '';
const AQI_TIMEZONE = process.env.AQI_TIMEZONE || 'auto';
const AQI_TTL_MS = 60 * 60 * 1000;
let aqiCache = { at: 0, data: null };

function aqiCategory(v) {
  if (v <= 50) return 'Good';
  if (v <= 100) return 'Moderate';
  if (v <= 150) return 'Unhealthy for sensitive';
  if (v <= 200) return 'Unhealthy';
  if (v <= 300) return 'Very unhealthy';
  return 'Hazardous';
}

async function getAqi() {
  if (!AQI_LAT || !AQI_LON) {
    return { ok: false, disabled: true, note: 'Set AQI_PLACE, AQI_LAT, AQI_LON to enable AQI' };
  }
  const now = Date.now();
  if (aqiCache.data && now - aqiCache.at < AQI_TTL_MS) return aqiCache.data;
  try {
    const url =
      'https://air-quality-api.open-meteo.com/v1/air-quality' +
      `?latitude=${encodeURIComponent(AQI_LAT)}&longitude=${encodeURIComponent(AQI_LON)}&current=us_aqi,pm2_5,pm10&timezone=${encodeURIComponent(AQI_TIMEZONE)}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const cur = j.current || {};
    const aqi = Math.round(Number(cur.us_aqi));
    if (!Number.isFinite(aqi)) throw new Error('no us_aqi in response');
    aqiCache = {
      at: now,
      data: {
        ok: true,
        place: AQI_PLACE,
        aqi,
        category: aqiCategory(aqi),
        pm25: cur.pm2_5,
        pm10: cur.pm10,
        observedAt: cur.time,
        scale: 'US AQI',
      },
    };
  } catch (err) {
    // Keep serving the last good value (marked stale) if the lookup fails.
    if (aqiCache.data) return { ...aqiCache.data, stale: true };
    return { ok: false, place: AQI_PLACE, error: err.message };
  }
  return aqiCache.data;
}

function readBackupStatus() {
  try {
    return JSON.parse(fs.readFileSync(BACKUP_STATUS_FILE, 'utf8'));
  } catch {
    return { active: false, note: 'Backup daemon not running yet' };
  }
}

function sendJson(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function fetchUpstreamJson(upstreamPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: UPSTREAM_HOST, port: UPSTREAM_PORT, path: upstreamPath, timeout: 4000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('upstream timeout'));
    });
  });
}

function stripKeyParam(url) {
  const clean = new URL(url.toString());
  clean.searchParams.delete('key');
  clean.searchParams.delete('sid');
  return clean.pathname + clean.search;
}

// --- PTZ helpers (shared by Xiaomi, ONVIF and vendor-neutral routes) ---

// Serialize PTZ per camera (also enforces the post-move cooldown). Returns a
// release function, or null when the camera is busy / cooling down.
function tryAcquirePtz(src) {
  const now = Date.now();
  const activeSince = ptzInFlight.get(src) || 0;
  const lastDone = ptzLastDone.get(src) || 0;
  if ((activeSince && now - activeSince < 10000) || now - lastDone < PTZ_COOLDOWN_MS) return null;
  ptzInFlight.set(src, now);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ptzInFlight.delete(src);
    ptzLastDone.set(src, Date.now());
  };
}

// Resolve how to PTZ a named stream from go2rtc's producer list. The camera
// host/credentials are derived server-side from the producer URL and never
// returned to the client. kind: 'xiaomi' | 'onvif' | false (unsupported) |
// null (unknown camera).
async function getStreamPtzTarget(src) {
  const raw = await fetchUpstreamJson('/api/streams');
  const info = raw && typeof raw === 'object' ? raw[src] : null;
  if (!info || typeof info !== 'object') return { kind: null, target: null };
  const producers = Array.isArray(info.producers) ? info.producers : [];
  let onvifTarget = null;
  for (const producer of producers) {
    const producerUrl = producer && typeof producer === 'object' ? producer.url : null;
    const kind = classifyProducerUrl(producerUrl);
    if (kind === 'xiaomi') return { kind, target: null };
    if (kind === 'onvif' && !onvifTarget) {
      onvifTarget = resolveOnvifTarget(producerUrl);
      if (onvifTarget) return { kind, target: onvifTarget };
    }
  }
  return { kind: false, target: null };
}

function proxyRequest(clientReq, clientRes, targetPath, mobileSid = '') {
  // Disable TCP Nagle coalescing and enable keepalive for 24/7 uninterrupted TV streaming
  if (clientReq.socket) {
    clientReq.socket.setNoDelay(true);
    clientReq.socket.setKeepAlive(true, 10000);
    clientReq.socket.setTimeout(0);
  }
  if (clientRes.socket) {
    clientRes.socket.setNoDelay(true);
    clientRes.socket.setKeepAlive(true, 10000);
    clientRes.socket.setTimeout(0);
  }

  const headers = { ...clientReq.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` };
  delete headers['x-forwarded-for'];
  delete headers['x-api-key'];
  delete headers['authorization'];
  delete headers['cookie'];

  const upReq = http.request(
    {
      host: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      method: clientReq.method,
      path: targetPath,
      headers,
    },
    (upRes) => {
      if (upRes.socket) upRes.socket.setNoDelay(true);
      const resHeaders = {
        ...upRes.headers,
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      };
      delete resHeaders['access-control-allow-origin'];
      clientRes.writeHead(upRes.statusCode || 502, resHeaders);
      clientRes.flushHeaders();
      upRes.pipe(clientRes);
    }
  );

  upReq.on('socket', (sock) => sock.setNoDelay(true));

  const cleanupUpstream = () => {
    unregisterMobile();
    if (!upReq.destroyed) upReq.destroy();
  };
  const forceStopMobile = () => {
    if (!upReq.destroyed) upReq.destroy();
    if (!clientRes.writableEnded && !clientRes.destroyed) clientRes.destroy();
  };
  const unregisterMobile = registerMobileStreamCleanup(mobileSid, forceStopMobile);

  upReq.on('error', (err) => {
    if (!clientRes.headersSent) {
      sendJson(clientRes, 502, { error: 'Upstream go2rtc unavailable', detail: err.message });
    } else {
      clientRes.destroy();
    }
  });

  clientReq.on('aborted', cleanupUpstream);
  clientReq.on('error', cleanupUpstream);
  clientRes.on('error', cleanupUpstream);
  clientRes.on('close', () => {
    if (!clientRes.writableEnded) cleanupUpstream();
  });

  if (clientReq.method === 'GET' || clientReq.method === 'HEAD') {
    upReq.end();
  } else {
    clientReq.pipe(upReq);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization',
    });
    res.end();
    return;
  }

  // Block raw path-traversal sequences before any routing
  const rawUrl = req.url || '/';
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e|%5c/i.test(rawUrl)) {
    sendJson(res, 400, { error: 'Bad Request' });
    return;
  }

  // Always block admin/config routes even before auth
  if (
    pathname === '/api/config' ||
    pathname === '/api/restart' ||
    pathname.startsWith('/config') ||
    pathname.startsWith('/add')
  ) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  // Public Mobile PWA static shell (contains ZERO camera names, streams, or secrets until logged in)
  if (req.method === 'GET' && pathname === '/' && !url.searchParams.get('key')) {
    const { key: existingKey } = extractKey(req, url);
    if (!timingSafeMatch(existingKey)) {
      res.writeHead(302, { Location: '/mobile', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
  }
  if (req.method === 'GET' && (pathname === '/mobile' || pathname === '/mobile/' || pathname === '/app')) {
    serveStaticMobile(req, res, 'index.html', 'text/html; charset=utf-8', 'no-store');
    return;
  }
  if (req.method === 'GET' && pathname === '/mobile/manifest.webmanifest') {
    serveStaticMobile(req, res, 'manifest.webmanifest', 'application/manifest+json; charset=utf-8', 'public, max-age=3600');
    return;
  }
  if (req.method === 'GET' && pathname === '/mobile/icon.svg') {
    serveStaticMobile(req, res, 'icon.svg', 'image/svg+xml', 'public, max-age=86400');
    return;
  }
  // Public Admin UI shell (contains ZERO camera names, streams, or secrets until logged in)
  if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
    const adminFile = path.resolve(__dirname, 'admin', 'index.html');
    fs.readFile(adminFile, (err, data) => {
      if (err) {
        sendJson(res, 404, { error: 'Admin UI not found' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(data);
    });
    return;
  }

  // Mobile PWA Login / Logout (multi-signal 3-strike 1-hour lockout, sets HttpOnly SameSite=Strict cookie)
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    if (!isSameOriginHeader(req)) {
      sendJson(res, 403, { error: 'Cross-origin request blocked' });
      return;
    }
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildAuthCookie(req, true) });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const lockSec = getLockoutRemainingSec(req, { isLoginAttempt: true });
    if (lockSec > 0) {
      sendJson(res, 429, {
        error: `Blocked for ${Math.ceil(lockSec / 60)} min due to too many wrong API keys.`,
        retryAfterSec: lockSec,
      }, { 'Retry-After': String(lockSec) });
      return;
    }
    const body = await readSmallJsonBody(req).catch(() => ({}));
    const candidate =
      (typeof body?.key === 'string' && body.key) ||
      (typeof req.headers['x-api-key'] === 'string' && req.headers['x-api-key']) ||
      '';
    if (!timingSafeMatch(candidate)) {
      recordAuthFailure(req);
      await tarpitDelay();
      const postLock = getLockoutRemainingSec(req, { isLoginAttempt: true });
      if (postLock > 0) {
        sendJson(res, 429, {
          error: `Too many wrong API keys. Blocked for ${Math.ceil(postLock / 60)} min.`,
          retryAfterSec: postLock,
        }, { 'Retry-After': String(postLock) });
      } else {
        sendJson(res, 401, { error: 'Invalid API key' });
      }
      return;
    }
    clearAuthFailure(req);
    const id = recordWebViewHost(req);
    const cookies = [buildAuthCookie(req, false)];
    if (id?.needsDevCookie) cookies.push(buildDevCookie(req, id.devId));
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookies });
    return;
  }

  // Authenticate via X-API-Key header, Bearer token, ?key= query param, or cam_key cookie
  const lockSec = getLockoutRemainingSec(req);
  if (lockSec > 0) {
    sendJson(res, 429, {
      error: `Blocked for ${Math.ceil(lockSec / 60)} min due to too many wrong API keys.`,
      retryAfterSec: lockSec,
    }, { 'Retry-After': String(lockSec) });
    return;
  }
  const { key, source } = extractKey(req, url);
  if (!timingSafeMatch(key)) {
    if (key) {
      recordAuthFailure(req);
      await tarpitDelay();
    }
    const postLock = getLockoutRemainingSec(req);
    if (postLock > 0) {
      sendJson(res, 429, {
        error: `Too many wrong API keys. Blocked for ${Math.ceil(postLock / 60)} min.`,
        retryAfterSec: postLock,
      }, { 'Retry-After': String(postLock) });
      return;
    }
    sendJson(res, 401, {
      error: 'Unauthorized',
      hint: 'Provide X-API-Key header or ?key=<api-key>',
    });
    return;
  }
  clearAuthFailure(req);

  // CSRF guard: any state-changing POST authenticated via browser cookie must be strictly same-origin
  if (req.method === 'POST' && source === 'cookie' && !isSameOriginHeader(req)) {
    sendJson(res, 403, { error: 'Cross-origin POST blocked' });
    return;
  }
  if (req.method === 'GET' && source === 'query' && (pathname === '/' || pathname === '/grid.html')) {
    res.writeHead(302, {
      Location: '/grid.html',
      'Set-Cookie': buildAuthCookie(req, false),
      'Cache-Control': 'no-store',
    });
    res.end();
    return;
  }

  // Air quality summary for clients (auth already enforced above)
  if (req.method === 'GET' && pathname === '/aqi') {
    sendJson(res, 200, await getAqi());
    return;
  }

  // Dedicated backup summary endpoint for clients (includes lastDayBackup, todayBackup, recentDays)
  if (req.method === 'GET' && pathname === '/api/backup') {
    const backup = readBackupStatus();
    sendJson(res, 200, {
      ok: Boolean(backup?.active),
      ...backup,
    });
    return;
  }

  // Daily unique WebView host stats for TV HUD
  if (req.method === 'GET' && pathname === '/api/web-stats') {
    sendJson(res, 200, getWebViewStatsSummary());
    return;
  }

  // Authenticated Admin Control Panel APIs (camera on/off, N-camera grid layout, storage backends)
  if (req.method === 'GET' && pathname === '/api/admin/state') {
    const cfg = loadNvrConfig();
    let rawStreams = {};
    try {
      rawStreams = await fetchUpstreamJson('/api/streams');
    } catch {}
    const cameras = Object.entries(rawStreams || {})
      .filter(([name]) => name !== 'grid')
      .map(([name, info]) => {
        const entry = cfg.cameras[name] || { enabled: true, grid: true, record: true };
        return {
          name,
          producers: Array.isArray(info?.producers) ? info.producers.length : 0,
          consumers: Array.isArray(info?.consumers) ? info.consumers.length : 0,
          ptz: classifyProducers(info?.producers),
          enabled: entry.enabled !== false,
          grid: entry.grid !== false,
          record: entry.record !== false,
        };
      });
    const activeGridCount = cameras.filter((c) => isCameraEnabledFor(cfg, c.name, 'grid')).length;
    sendJson(res, 200, {
      config: redactNvrConfig(cfg),
      cameras,
      gridLayout: computeGridLayout(Math.min(Math.max(1, activeGridCount), cfg.grid.maxCameras || 16), 1920, 1080),
      backup: readBackupStatus(),
      webStats: getWebViewStatsSummary(),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/admin/config') {
    if (!isSameOriginHeader(req)) {
      sendJson(res, 403, { error: 'Cross-origin request blocked' });
      return;
    }
    try {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 32768) {
          sendJson(res, 413, { error: 'Payload too large' });
          return;
        }
        chunks.push(chunk);
      }
      const patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const saved = saveNvrConfig(patch);
      sendJson(res, 200, { ok: true, config: redactNvrConfig(saved) });
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Invalid JSON body' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/admin/storage/test') {
    if (!isSameOriginHeader(req)) {
      sendJson(res, 403, { error: 'Cross-origin request blocked' });
      return;
    }
    try {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 16384) {
          sendJson(res, 413, { error: 'Payload too large' });
          return;
        }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const current = loadNvrConfig();
      const incoming = body?.storage || {};
      const merged = {
        ...current.storage,
        ...incoming,
        local: { ...current.storage.local, ...(incoming.local || {}) },
        s3: { ...current.storage.s3, ...(incoming.s3 || {}) },
        webdav: { ...current.storage.webdav, ...(incoming.webdav || {}) },
        rclone: { ...current.storage.rclone, ...(incoming.rclone || {}) },
      };
      if (merged.s3.secretAccessKey === '********' || merged.s3.secretAccessKey === '') {
        merged.s3.secretAccessKey = current.storage.s3.secretAccessKey;
      }
      if (merged.webdav.password === '********' || merged.webdav.password === '') {
        merged.webdav.password = current.storage.webdav.password;
      }
      const backend = createStorageBackend(merged);
      const result = await backend.testConnection();
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, message: err.message || 'Storage test failed' });
    }
    return;
  }

  // Health & sanitized camera + backup summary
  if (req.method === 'GET' && pathname === '/health') {
    try {
      const raw = await fetchUpstreamJson('/api/streams');
      const cameras = Object.keys(raw);
      sendJson(res, 200, {
        ok: true,
        cameras,
        backup: readBackupStatus(),
      });
    } catch (err) {
      sendJson(res, 503, { ok: false, error: err.message, backup: readBackupStatus() });
    }
    return;
  }

  // Sanitized /api/streams: exposes camera names, active counts and a PTZ
  // capability hint ('xiaomi' | 'onvif' | false), NEVER producer URLs/credentials
  if (req.method === 'GET' && pathname === '/api/streams') {
    try {
      const raw = await fetchUpstreamJson('/api/streams');
      const sanitized = {};
      // The Android TV app (authenticates with the X-API-Key header, browsers use a cookie) opens one
      // decoder per listed stream. Listing the 4 cameras PLUS the composite 'grid' made it decode
      // 5x 1080p HEVC at once (~20 Mbps) on a weak TV SoC + Wi-Fi => periodic multi-second stalls.
      // 'grid' already contains all 4 cameras, so give the TV only that one stream (1 decoder, ~4 Mbps).
      // Set TV_GRID_ONLY=0 to restore the old behaviour.
      // New TV app (>=1.2) sends ?v=2: it only decodes 'grid' in grid view and opens a single camera
      // stream on demand, so it needs the full list. Old app versions still get grid-only.
      const tvGridOnly = process.env.TV_GRID_ONLY !== '0' && source === 'header' && raw && raw.grid
        && url.searchParams.get('v') !== '2';
      for (const [name, info] of Object.entries(raw)) {
        if (tvGridOnly && name !== 'grid') continue;
        sanitized[name] = {
          producers: Array.isArray(info?.producers) ? info.producers.length : 0,
          consumers: Array.isArray(info?.consumers) ? info.consumers.length : 0,
          ptz: name === 'grid' ? false : classifyProducers(info?.producers),
        };
      }
      sendJson(res, 200, sanitized);
    } catch (err) {
      sendJson(res, 502, { error: 'Failed to query go2rtc streams', detail: err.message });
    }
    return;
  }

  // Redirect bare / to /mobile (our full mobile/desktop web view with grid, PTZ, siren, zoom & 10s heartbeat)
  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(302, { Location: '/mobile', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  // Mobile WebView heartbeat & instant stop endpoints (server kills stream if no beat for 10s)
  if (req.method === 'POST' && pathname === '/api/mobile/heartbeat') {
    const sid = extractMobileSid(req, url);
    if (!sid) {
      sendJson(res, 400, { error: 'Missing sid' });
      return;
    }
    const id = recordWebViewHost(req);
    touchMobileSession(sid, id?.hostKey || '', id?.ip || '');
    const secure = isHttpsRequest(req) ? '; Secure' : '';
    const cookies = [`cam_mobile_sid=${encodeURIComponent(sid)}; HttpOnly; SameSite=Strict; Path=/${secure}`];
    if (id?.needsDevCookie) cookies.push(buildDevCookie(req, id.devId));
    sendJson(res, 200, { ok: true, ttlMs: MOBILE_HEARTBEAT_TTL_MS }, { 'Set-Cookie': cookies });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/mobile/stop') {
    const sid = extractMobileSid(req, url);
    const stopped = sid ? stopMobileSession(sid, 'client stop') : 0;
    sendJson(res, 200, { ok: true, stopped });
    return;
  }

  // Allowlisted read-only stream & UI paths
  if (
    req.method === 'GET' &&
    (ALLOWED_GET_EXACT.has(pathname) ||
      ALLOWED_GET_PREFIXES.some((p) => pathname.startsWith(p)))
  ) {
    const isMediaPath =
      pathname === '/api/stream.mp4' ||
      pathname === '/api/stream.m3u8' ||
      pathname === '/api/stream.mjpeg' ||
      pathname.startsWith('/api/hls/');
    const mobileSid = isMediaPath ? extractMobileSid(req, url) : '';
    if (mobileSid && !isMobileSessionAlive(mobileSid)) {
      sendJson(res, 408, { error: 'Mobile stream heartbeat expired (>10s)' });
      return;
    }
    proxyRequest(req, res, stripKeyParam(url), mobileSid);
    return;
  }

  // Allowlisted PTZ control endpoints (serialized per camera so rapid taps
  // never stall video): legacy Xiaomi via go2rtc, explicit ONVIF direct to
  // the camera, and a vendor-neutral route that dispatches by camera type.
  // Clients only supply src + dir (+ optional ONVIF speed); the camera host
  // and credentials always come from go2rtc's producer URLs server-side.
  if (
    req.method === 'POST' &&
    (pathname === '/api/xiaomi/ptz' || pathname === '/api/onvif/ptz' || pathname === '/api/ptz')
  ) {
    const dir = url.searchParams.get('dir');
    const src = url.searchParams.get('src');
    if (!src || src === 'grid' || !dir || !ALLOWED_PTZ_DIRS.has(dir)) {
      sendJson(res, 400, { error: 'Invalid PTZ parameters' });
      return;
    }
    const releasePtz = tryAcquirePtz(src);
    if (!releasePtz) {
      sendJson(res, 429, { error: 'Camera is still moving — wait a moment' });
      return;
    }
    if (pathname === '/api/xiaomi/ptz') {
      res.once('finish', releasePtz);
      res.once('close', releasePtz);
      proxyRequest(req, res, stripKeyParam(url));
      return;
    }
    let resolved;
    try {
      resolved = await getStreamPtzTarget(src);
    } catch (err) {
      releasePtz();
      sendJson(res, 502, { error: 'Failed to query camera streams', detail: err.message });
      return;
    }
    if (resolved.kind === null) {
      releasePtz();
      sendJson(res, 404, { error: 'Unknown camera' });
      return;
    }
    if (resolved.kind === 'xiaomi' && pathname === '/api/ptz') {
      res.once('finish', releasePtz);
      res.once('close', releasePtz);
      proxyRequest(
        req,
        res,
        `/api/xiaomi/ptz?src=${encodeURIComponent(src)}&dir=${encodeURIComponent(dir)}`
      );
      return;
    }
    if (resolved.kind !== 'onvif') {
      releasePtz();
      sendJson(res, 501, {
        ok: false,
        error:
          resolved.kind === 'xiaomi'
            ? 'This camera uses Xiaomi PTZ; use /api/ptz or /api/xiaomi/ptz'
            : 'PTZ is not supported for this camera type',
      });
      return;
    }
    try {
      await moveOnvifPtz(resolved.target, dir, { speed: url.searchParams.get('speed') });
      sendJson(res, 200, { ok: true, src, dir, transport: 'onvif' });
    } catch (err) {
      // err messages from onvif-ptz.mjs are credential-free (generic failures
      // or the camera's own SOAP fault text, truncated).
      console.warn(`[lan-proxy] ONVIF PTZ failed for ${src} ${dir}: ${err.message}`);
      sendJson(res, 502, { ok: false, error: 'ONVIF PTZ failed', detail: err.message });
    }
    releasePtz();
    return;
  }

  // Allowlisted Siren audio playback endpoint (plays PCMA/8000 siren on all or one camera)
  if (pathname === '/api/siren') {
    if (req.method === 'GET') {
      const rem = Math.max(0, Math.ceil((sirenActiveUntil - Date.now()) / 1000));
      sendJson(res, 200, { active: rem > 0, remainingSec: rem, cameras: rem > 0 ? lastSirenCameras : [] });
      return;
    }
    if (req.method === 'POST') {
      const target = (url.searchParams.get('target') || url.searchParams.get('src') || 'all').trim() || 'all';
      const duration = Number(url.searchParams.get('duration') || 30);
      try {
        const result = await triggerSiren({ target, duration });
        sendJson(res, result.ok ? 200 : 502, result);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: err.message });
      }
      return;
    }
  }

  sendJson(res, 403, { error: 'Forbidden' });
});

// Authenticated WebSocket upgrade proxy ONLY for /api/ws
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/api/ws') {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  // Prevent Cross-Site WebSocket Hijacking (CSWSH): Origin header must match Host
  if (!isSameOriginHeader(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const wsLock = getLockoutRemainingSec(req);
  if (wsLock > 0) {
    socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${wsLock}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
    return;
  }

  const { key } = extractKey(req, url);
  if (!timingSafeMatch(key)) {
    if (key) recordAuthFailure(req);
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  clearAuthFailure(req);

  const mobileSid = extractMobileSid(req, url);
  if (mobileSid && !isMobileSessionAlive(mobileSid)) {
    socket.write('HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const targetPath = stripKeyParam(url);
  const upSocket = net.connect(UPSTREAM_PORT, UPSTREAM_HOST, () => {
    const reqHeaders = [
      `GET ${targetPath} HTTP/1.1`,
      `Host: ${UPSTREAM_HOST}:${UPSTREAM_PORT}`,
    ];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const v = req.rawHeaders[i + 1];
      const kl = k.toLowerCase();
      if (kl === 'host' || kl === 'origin' || kl === 'cookie' || kl === 'x-api-key' || kl === 'authorization') continue;
      reqHeaders.push(`${k}: ${v}`);
    }
    upSocket.write(reqHeaders.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upSocket.write(head);
    socket.pipe(upSocket);
    upSocket.pipe(socket);
  });

  const killWs = () => {
    if (!socket.destroyed) socket.destroy();
    if (!upSocket.destroyed) upSocket.destroy();
  };
  const unregisterWs = registerMobileStreamCleanup(mobileSid, killWs);
  upSocket.on('close', unregisterWs);
  socket.on('close', unregisterWs);
  upSocket.on('error', () => { unregisterWs(); socket.destroy(); });
  socket.on('error', () => { unregisterWs(); upSocket.destroy(); });
});

server.requestTimeout = 0;
server.timeout = 0;

// Built-in self-healing supervisor: checks every 20s that go2rtc, the `grid` RTSP publisher,
// AND every active camera producer are healthy.
// - If `grid-stream.mjs` or `go2rtc` exits/crashes, auto-restarts them headlessly via Scheduled Task.
// - If a `go2rtc` camera producer gets wedged (active tracks + bytes_recv > 0 completely frozen for >2 min,
//   e.g. Xiaomi CS2 pop buffer deadlock), cleanly recycles `MiCameras-go2rtc` (15-min cooldown).
let gridDownStreak = 0;
let go2rtcDownStreak = 0;
let lastGridHealAt = 0;
let lastGo2rtcHealAt = 0;
let lastGo2rtcRecycleAt = 0;
const cameraFreezeTracker = new Map(); // streamName -> { lastBytes, frozenTicks }
const WEDGED_FREEZE_TICKS = 3; // 3 * 20s = 60s completely frozen while producer tracks remain open
const GO2RTC_RECYCLE_COOLDOWN_MS = 3 * 60 * 1000;

function triggerScheduledTask(taskName) {
  execFile(
    'powershell.exe',
    ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-ScheduledTask -TaskName '${taskName}'`],
    { timeout: 10000, windowsHide: true },
    () => {}
  );
}

function recycleGo2rtcTask() {
  execFile(
    'powershell.exe',
    [
      '-NoProfile',
      '-WindowStyle',
      'Hidden',
      '-Command',
      "Stop-ScheduledTask -TaskName 'MiCameras-go2rtc' -ErrorAction SilentlyContinue; Stop-Process -Name go2rtc -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2; Start-ScheduledTask -TaskName 'MiCameras-go2rtc'",
    ],
    { timeout: 15000, windowsHide: true },
    () => {}
  );
}

setInterval(async () => {
  const now = Date.now();
  try {
    const streams = await fetchUpstreamJson('/api/streams');
    go2rtcDownStreak = 0;
    if (streams && typeof streams === 'object') {
      for (const [name, info] of Object.entries(streams)) {
        if (name === 'grid') continue;
        const producers = Array.isArray(info?.producers) ? info.producers : [];
        const online = producers.some(
          (p) =>
            p &&
            ((Array.isArray(p.receivers) && p.receivers.length > 0) ||
              (Array.isArray(p.medias) && p.medias.length > 0))
        );
        cameraOnlineMap.set(name, online);
      }
      for (const known of Array.from(cameraOnlineMap.keys())) {
        if (!(known in streams)) cameraOnlineMap.delete(known);
      }
    }
    const gridProducers = Array.isArray(streams?.grid?.producers) ? streams.grid.producers : [];
    const hasActiveGridRtsp = gridProducers.some(
      (p) => p && (p.format_name === 'rtsp' || typeof p.bytes_recv === 'number')
    );
    if (hasActiveGridRtsp) {
      gridDownStreak = 0;
    } else {
      gridDownStreak += 1;
      if (gridDownStreak >= 2 && now - lastGridHealAt > 60000) {
        gridDownStreak = 0;
        lastGridHealAt = now;
        console.warn('[lan-proxy] Watchdog: grid publisher missing >40s — auto-restarting MiCameras-Grid');
        triggerScheduledTask('MiCameras-Grid');
      }
    }

    // Detect wedged go2rtc camera producers (e.g. Xiaomi CS2 producer deadlock where tracks stay open
    // and bytes_recv > 0 freezes forever, hanging every new RTSP/HTTP dial on that stream).
    let wedgedCamera = null;
    if (streams && typeof streams === 'object') {
      for (const [name, info] of Object.entries(streams)) {
        if (name === 'grid' || !info || typeof info !== 'object') continue;
        const producers = Array.isArray(info.producers) ? info.producers : [];
        const activeProd = producers.find(
          (p) =>
            p &&
            typeof p.bytes_recv === 'number' &&
            p.bytes_recv > 0 &&
            ((Array.isArray(p.receivers) && p.receivers.length > 0) ||
              (Array.isArray(p.medias) && p.medias.length > 0))
        );
        if (!activeProd) {
          cameraFreezeTracker.delete(name);
          continue;
        }
        const prev = cameraFreezeTracker.get(name);
        if (prev && prev.lastBytes === activeProd.bytes_recv) {
          prev.frozenTicks += 1;
          if (prev.frozenTicks >= WEDGED_FREEZE_TICKS && !wedgedCamera) {
            wedgedCamera = {
              name,
              bytes: activeProd.bytes_recv,
              consumers: Array.isArray(info.consumers) ? info.consumers.length : 0,
            };
          }
        } else {
          cameraFreezeTracker.set(name, { lastBytes: activeProd.bytes_recv, frozenTicks: 0 });
        }
      }
    }

    if (wedgedCamera && now - lastGo2rtcRecycleAt > GO2RTC_RECYCLE_COOLDOWN_MS) {
      lastGo2rtcRecycleAt = now;
      cameraFreezeTracker.clear();
      console.warn(
        `[lan-proxy] Watchdog: camera "${wedgedCamera.name}" producer wedged (frozen at ${wedgedCamera.bytes}B for >=60s, C=${wedgedCamera.consumers}) — recycling MiCameras-go2rtc`
      );
      recycleGo2rtcTask();
    }
  } catch {
    cameraFreezeTracker.clear();
    for (const k of cameraOnlineMap.keys()) cameraOnlineMap.set(k, false);
    go2rtcDownStreak += 1;
    if (go2rtcDownStreak >= 2 && now - lastGo2rtcHealAt > 60000) {
      go2rtcDownStreak = 0;
      lastGo2rtcHealAt = now;
      console.warn('[lan-proxy] Watchdog: go2rtc unreachable >40s — auto-restarting MiCameras-go2rtc');
      triggerScheduledTask('MiCameras-go2rtc');
    }
  }
}, 20000);

process.on('uncaughtException', (err) => {
  console.error('[lan-proxy] Uncaught exception:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[lan-proxy] Unhandled rejection:', reason);
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(
    `[lan-proxy] Listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> http://${UPSTREAM_HOST}:${UPSTREAM_PORT} (API key auth enabled, admin routes blocked)`
  );
});
