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
