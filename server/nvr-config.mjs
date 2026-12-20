/**
 * Shared runtime configuration store for go2rtc Home NVR.
 *
 * Persisted at `server/nvr-config.json` (gitignored, 0600 permissions) so the
 * Admin UI (`/admin`), 2x2/NxM Grid Streamer (`grid-stream.mjs`), and Backup
 * Daemon (`backup-daemon.mjs`) share a single source of truth for:
 *   - Per-camera enabled / grid / record toggles (supports any N cameras)
 *   - Global feature flags (backup enabled, grid encoder, upload schedule)
 *   - Pluggable storage backend (local folder, S3/R2/MinIO/B2, WebDAV, rclone)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CONFIG_FILE = process.env.NVR_CONFIG_FILE || path.resolve(__dirname, 'nvr-config.json');

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  grid: {
    enabled: true,
    maxCameras: 16,
    encoder: process.env.GRID_ENCODER || 'hevc_nvenc',
    fps: Number(process.env.GRID_FPS || 20),
  },
  backup: {
    enabled: true,
    compressEnabled: process.env.COMPRESS_ENABLED !== 'false',
    uploadStartHour: Number(process.env.UPLOAD_START_HOUR ?? 2),
    uploadEndHour: Number(process.env.UPLOAD_END_HOUR ?? 8),
    retentionDays: Number(process.env.RETENTION_DAYS || 30),
    maxUploadMBps: Number(process.env.MAX_UPLOAD_MB_PER_SEC || 5),
  },
  storage: {
    // 'local' | 's3' | 'webdav' | 'rclone'
    type: process.env.STORAGE_TYPE || 'local',
    local: {
      dir: process.env.DRIVE_DIR || '',
    },
    s3: {
      endpoint: process.env.S3_ENDPOINT || 'https://s3.amazonaws.com',
      region: process.env.S3_REGION || 'us-east-1',
      bucket: process.env.S3_BUCKET || '',
      prefix: process.env.S3_PREFIX || 'nvr-backups',
      accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
    },
    webdav: {
      url: process.env.WEBDAV_URL || '',
      username: process.env.WEBDAV_USERNAME || '',
      password: process.env.WEBDAV_PASSWORD || '',
      prefix: process.env.WEBDAV_PREFIX || 'nvr-backups',
    },
    rclone: {
      // e.g. "gdrive:CameraBackups" or "b2:my-bucket/nvr"
      remote: process.env.RCLONE_REMOTE || '',
      bin: process.env.RCLONE_BIN || 'rclone',
    },
  },
  telemetry: {
    enabled: process.env.HA_TELEMETRY_ENABLED === 'true',
    // POST JSON telemetry to this URL (e.g. a Home Assistant webhook automation)
    webhookUrl: process.env.HA_WEBHOOK_URL || '',
    webhookHeaders: {},
    // Minimal MQTT 3.1.1 publish client (no npm deps). Sensors auto-appear via MQTT discovery.
    mqtt: {
      host: process.env.MQTT_HOST || '',
      port: Number(process.env.MQTT_PORT || 1883),
      tls: process.env.MQTT_TLS === 'true',
      username: process.env.MQTT_USERNAME || '',
      password: process.env.MQTT_PASSWORD || '',
    },
    topicPrefix: process.env.HA_TOPIC_PREFIX || 'nvr',
    deviceName: process.env.HA_DEVICE_NAME || 'go2rtc NVR',
    deviceId: process.env.HA_DEVICE_ID || 'go2rtc_nvr',
    intervalSec: Number(process.env.HA_TELEMETRY_INTERVAL_SEC || 60),
  },
  // Map of cameraName -> { enabled: true, grid: true, record: true }
  // Any camera present in go2rtc but absent here defaults to all-enabled.
  cameras: {},
});

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function mergeConfig(raw) {
  const base = deepClone(DEFAULT_CONFIG);
  if (!raw || typeof raw !== 'object') return base;

  if (raw.grid && typeof raw.grid === 'object') {
    if (typeof raw.grid.enabled === 'boolean') base.grid.enabled = raw.grid.enabled;
    if (Number.isFinite(Number(raw.grid.maxCameras))) {
      base.grid.maxCameras = Math.max(1, Math.min(64, Math.floor(Number(raw.grid.maxCameras))));
    }
    if (typeof raw.grid.encoder === 'string' && raw.grid.encoder.trim()) {
      base.grid.encoder = raw.grid.encoder.trim();
    }
    if (Number.isFinite(Number(raw.grid.fps))) {
      base.grid.fps = Math.max(5, Math.min(30, Math.floor(Number(raw.grid.fps))));
    }
  }

  if (raw.backup && typeof raw.backup === 'object') {
    if (typeof raw.backup.enabled === 'boolean') base.backup.enabled = raw.backup.enabled;
    if (typeof raw.backup.compressEnabled === 'boolean') base.backup.compressEnabled = raw.backup.compressEnabled;
    if (Number.isFinite(Number(raw.backup.uploadStartHour))) {
      base.backup.uploadStartHour = Math.max(0, Math.min(23, Math.floor(Number(raw.backup.uploadStartHour))));
    }
    if (Number.isFinite(Number(raw.backup.uploadEndHour))) {
      base.backup.uploadEndHour = Math.max(0, Math.min(24, Math.floor(Number(raw.backup.uploadEndHour))));
    }
    if (Number.isFinite(Number(raw.backup.retentionDays))) {
      base.backup.retentionDays = Math.max(1, Math.min(3650, Math.floor(Number(raw.backup.retentionDays))));
    }
    if (Number.isFinite(Number(raw.backup.maxUploadMBps))) {
      base.backup.maxUploadMBps = Math.max(0.5, Math.min(100, Number(raw.backup.maxUploadMBps)));
    }
  }

  if (raw.storage && typeof raw.storage === 'object') {
    if (['local', 's3', 'webdav', 'rclone'].includes(raw.storage.type)) {
      base.storage.type = raw.storage.type;
    }
    if (raw.storage.local && typeof raw.storage.local === 'object') {
      if (typeof raw.storage.local.dir === 'string') base.storage.local.dir = raw.storage.local.dir.trim();
    }
    if (raw.storage.s3 && typeof raw.storage.s3 === 'object') {
      const s = raw.storage.s3;
      if (typeof s.endpoint === 'string') base.storage.s3.endpoint = s.endpoint.trim();
      if (typeof s.region === 'string') base.storage.s3.region = s.region.trim() || 'us-east-1';
      if (typeof s.bucket === 'string') base.storage.s3.bucket = s.bucket.trim();
      if (typeof s.prefix === 'string') base.storage.s3.prefix = s.prefix.trim().replace(/^\/+|\/+$/g, '');
      if (typeof s.accessKeyId === 'string') base.storage.s3.accessKeyId = s.accessKeyId.trim();
      if (typeof s.secretAccessKey === 'string') base.storage.s3.secretAccessKey = s.secretAccessKey.trim();
      if (typeof s.forcePathStyle === 'boolean') base.storage.s3.forcePathStyle = s.forcePathStyle;
    }
    if (raw.storage.webdav && typeof raw.storage.webdav === 'object') {
      const w = raw.storage.webdav;
      if (typeof w.url === 'string') base.storage.webdav.url = w.url.trim().replace(/\/+$/, '');
      if (typeof w.username === 'string') base.storage.webdav.username = w.username.trim();
      if (typeof w.password === 'string') base.storage.webdav.password = w.password;
      if (typeof w.prefix === 'string') base.storage.webdav.prefix = w.prefix.trim().replace(/^\/+|\/+$/g, '');
    }
    if (raw.storage.rclone && typeof raw.storage.rclone === 'object') {
      const r = raw.storage.rclone;
      if (typeof r.remote === 'string') base.storage.rclone.remote = r.remote.trim();
      if (typeof r.bin === 'string' && r.bin.trim()) base.storage.rclone.bin = r.bin.trim();
    }
  }

  if (raw.telemetry && typeof raw.telemetry === 'object') {
    const t = raw.telemetry;
    if (typeof t.enabled === 'boolean') base.telemetry.enabled = t.enabled;
    if (typeof t.webhookUrl === 'string') base.telemetry.webhookUrl = t.webhookUrl.trim();
    if (t.webhookHeaders && typeof t.webhookHeaders === 'object' && !Array.isArray(t.webhookHeaders)) {
      const headers = {};
      for (const [hk, hv] of Object.entries(t.webhookHeaders)) {
        if (/^[\w-]{1,64}$/.test(hk) && typeof hv === 'string' && hv.length <= 256) headers[hk] = hv;
      }
      base.telemetry.webhookHeaders = headers;
    }
    if (t.mqtt && typeof t.mqtt === 'object') {
      if (typeof t.mqtt.host === 'string') base.telemetry.mqtt.host = t.mqtt.host.trim();
      if (Number.isFinite(Number(t.mqtt.port))) {
        base.telemetry.mqtt.port = Math.max(1, Math.min(65535, Math.floor(Number(t.mqtt.port))));
      }
      if (typeof t.mqtt.tls === 'boolean') base.telemetry.mqtt.tls = t.mqtt.tls;
      if (typeof t.mqtt.username === 'string') base.telemetry.mqtt.username = t.mqtt.username;
      if (typeof t.mqtt.password === 'string') base.telemetry.mqtt.password = t.mqtt.password;
    }
    if (typeof t.topicPrefix === 'string' && t.topicPrefix.trim()) {
      base.telemetry.topicPrefix = t.topicPrefix.trim();
    }
    if (typeof t.deviceName === 'string' && t.deviceName.trim()) {
      base.telemetry.deviceName = t.deviceName.trim().slice(0, 80);
    }
    if (typeof t.deviceId === 'string' && t.deviceId.trim()) {
      base.telemetry.deviceId = t.deviceId.trim().slice(0, 64);
    }
    if (Number.isFinite(Number(t.intervalSec))) {
      base.telemetry.intervalSec = Math.max(10, Math.min(3600, Math.floor(Number(t.intervalSec))));
    }
  }

  if (raw.cameras && typeof raw.cameras === 'object' && !Array.isArray(raw.cameras)) {
    for (const [name, c] of Object.entries(raw.cameras)) {
      if (!name || typeof c !== 'object' || !c) continue;
      base.cameras[name] = {
        enabled: c.enabled !== false,
        grid: c.grid !== false,
        record: c.record !== false,
      };
    }
  }

  return base;
}

export function loadNvrConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return deepClone(DEFAULT_CONFIG);
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return mergeConfig(parsed);
  } catch {
    return deepClone(DEFAULT_CONFIG);
  }
}

export function saveNvrConfig(patch) {
  const current = loadNvrConfig();
  const next = mergeConfig({
    ...current,
    ...patch,
    grid: { ...current.grid, ...(patch?.grid || {}) },
    backup: { ...current.backup, ...(patch?.backup || {}) },
    storage: {
      ...current.storage,
      ...(patch?.storage || {}),
      local: { ...current.storage.local, ...(patch?.storage?.local || {}) },
      s3: { ...current.storage.s3, ...(patch?.storage?.s3 || {}) },
      webdav: { ...current.storage.webdav, ...(patch?.storage?.webdav || {}) },
      rclone: { ...current.storage.rclone, ...(patch?.storage?.rclone || {}) },
    },
    telemetry: {
      ...current.telemetry,
      ...(patch?.telemetry || {}),
      mqtt: { ...current.telemetry.mqtt, ...(patch?.telemetry?.mqtt || {}) },
      webhookHeaders: { ...current.telemetry.webhookHeaders, ...(patch?.telemetry?.webhookHeaders || {}) },
    },
    cameras: patch?.cameras ? { ...current.cameras, ...patch.cameras } : current.cameras,
  });

  // Preserve existing secrets if UI sent masked sentinel "***" or empty string on unchanged secret
  if (patch?.storage?.s3?.secretAccessKey === '********' || patch?.storage?.s3?.secretAccessKey === '') {
    if (current.storage.s3.secretAccessKey) {
      next.storage.s3.secretAccessKey = current.storage.s3.secretAccessKey;
    }
  }
  if (patch?.storage?.webdav?.password === '********' || patch?.storage?.webdav?.password === '') {
    if (current.storage.webdav.password) {
      next.storage.webdav.password = current.storage.webdav.password;
    }
  }
  if (patch?.telemetry?.mqtt?.password === '********' || patch?.telemetry?.mqtt?.password === '') {
    if (current.telemetry.mqtt.password) {
      next.telemetry.mqtt.password = current.telemetry.mqtt.password;
    }
  }

  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
  return next;
}

export function redactNvrConfig(cfg) {
  const out = deepClone(cfg);
  out.storage.s3.hasSecretAccessKey = Boolean(out.storage.s3.secretAccessKey);
  if (out.storage.s3.secretAccessKey) out.storage.s3.secretAccessKey = '********';
  out.storage.webdav.hasPassword = Boolean(out.storage.webdav.password);
  if (out.storage.webdav.password) out.storage.webdav.password = '********';
  out.telemetry.mqtt.hasPassword = Boolean(out.telemetry.mqtt.password);
  if (out.telemetry.mqtt.password) out.telemetry.mqtt.password = '********';
  if (out.telemetry.webhookUrl) out.telemetry.webhookUrl = out.telemetry.webhookUrl.replace(/\/[A-Za-z0-9_-]{12,}/g, '/…');
  return out;
}

export function isCameraEnabledFor(cfg, name, role = 'grid') {
  const entry = cfg?.cameras?.[name];
  if (!entry) return true;
  if (entry.enabled === false) return false;
  if (role === 'grid') return entry.grid !== false;
  if (role === 'record') return entry.record !== false;
  return true;
}

/**
 * Compute an optimal (cols, rows, tileW, tileH) layout for N cameras on a
 * canvas of (gridW x gridH), ensuring even YUV420p tile dimensions.
 */
export function computeGridLayout(count, gridW = 1920, gridH = 1080) {
  const n = Math.max(1, Math.floor(count));
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  // Even dimensions required by YUV420p chroma subsampling
  const tileW = Math.floor(gridW / cols) & ~1;
  const tileH = Math.floor(gridH / rows) & ~1;
  const offsetX = Math.floor((gridW - tileW * cols) / 2) & ~1;
  const offsetY = Math.floor((gridH - tileH * rows) / 2) & ~1;
  return { count: n, cols, rows, tileW, tileH, offsetX, offsetY };
}
