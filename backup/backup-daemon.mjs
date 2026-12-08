#!/usr/bin/env node
/**
 * Segmented fMP4 recorder + NVENC GPU compressor + scheduled off-peak cloud-folder uploader
 * (Google Drive / OneDrive / rclone mount via DRIVE_DIR).
 *
 * Policy:
 * - Records 5-minute fMP4 segments from local go2rtc into recordings/staging/<cam>/.
 * - Immediately compresses each finished segment via hevc_nvenc (default 720p @ 5 fps, CQ 38 + 16k AAC,
 *   tunable via COMPRESS_*; fallback libx265) into recordings/ready/<cam>/ and deletes the raw file
 *   right away (~90% smaller).
 * - Holds compressed clips locally (up to 48 hours / 2 days max) and starts uploading to Google Drive
 *   at 2:00 AM local time (window 02:00-08:00) throttled to <= 5 MB/s.
 * - Deletes each local clip immediately after it is uploaded to Google Drive.
 * - If Google Drive is unavailable, deletes any local clip older than 48 hours even if not backed up.
 * - Prunes Google Drive date folders older than RETENTION_DAYS (default 30 days).
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadNvrConfig, isCameraEnabledFor } from '../server/nvr-config.mjs';
import { createStorageBackend } from './storage-backends.mjs';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GO2RTC_HOST = process.env.GO2RTC_HOST || '127.0.0.1';
const GO2RTC_PORT = Number(process.env.GO2RTC_PORT || 1984);
const SEGMENT_SECONDS = Math.max(15, Number(process.env.SEGMENT_SECONDS || 600));
const SYNC_INTERVAL_SECONDS = Math.max(15, Number(process.env.SYNC_INTERVAL_SECONDS || 60));
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS ?? 30);
const MAX_UPLOAD_RETRIES = Math.max(1, Number(process.env.MAX_UPLOAD_RETRIES ?? 3));

// Local retention: 2 days (48 hours) max; safety disk cap 30 GB (enough for 2+ days of compressed 1080p)
const MAX_LOCAL_AGE_HOURS = Math.max(1, Number(process.env.MAX_LOCAL_AGE_HOURS ?? 48));
const MAX_LOCAL_AGE_MS = MAX_LOCAL_AGE_HOURS * 3600 * 1000;
const MAX_LOCAL_BYTES = Math.max(512, Number(process.env.MAX_LOCAL_MB ?? 30720)) * 1024 * 1024;

// Scheduled upload window: starts at 2:00 AM local time (runs 02:00 - 08:00), capped at 5 MB/s
const UPLOAD_START_HOUR = Math.min(23, Math.max(0, Number(process.env.UPLOAD_START_HOUR ?? 2)));
const UPLOAD_END_HOUR = Math.min(24, Math.max(1, Number(process.env.UPLOAD_END_HOUR ?? 8)));
const MAX_UPLOAD_MB_PER_SEC = Math.max(0.5, Number(process.env.MAX_UPLOAD_MB_PER_SEC ?? 5));
const MAX_UPLOAD_BYTES_PER_SEC = Math.round(MAX_UPLOAD_MB_PER_SEC * 1024 * 1024);

// GPU compression settings (compact 720p @ 5 fps, CQ 38; daily size depends on scene activity - see README)
const COMPRESS_ENABLED = process.env.COMPRESS_ENABLED !== '0' && process.env.COMPRESS_ENABLED !== 'false';
const COMPRESS_FPS = Math.max(5, Number(process.env.COMPRESS_FPS || 5));
const COMPRESS_CQ = Math.min(45, Math.max(18, Number(process.env.COMPRESS_CQ || 38)));
const COMPRESS_HEIGHT = Math.max(0, Number(process.env.COMPRESS_HEIGHT ?? 720));

const STAGING_DIR = process.env.STAGING_DIR || path.resolve(__dirname, '../recordings/staging');
const READY_DIR = process.env.READY_DIR || path.resolve(__dirname, '../recordings/ready');

function resolveFfmpegPath() {
  const candidates = [
    process.env.FFMPEG_PATH,
    path.join(os.homedir(), 'scoop', 'shims', 'ffmpeg.exe'),
    'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
    'ffmpeg',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'ffmpeg' || fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}
const FFMPEG_BIN = resolveFfmpegPath();

function resolveDefaultDriveDir() {
  if (process.env.DRIVE_DIR && process.env.DRIVE_DIR.trim()) {
    return process.env.DRIVE_DIR.trim();
  }
  if (process.platform === 'win32') {
    const candidates = [
      'G:\\My Drive',
      'H:\\My Drive',
      'F:\\My Drive',
      'E:\\My Drive',
      'D:\\My Drive',
      path.join(os.homedir(), 'Google Drive', 'My Drive'),
      path.join(os.homedir(), 'My Drive'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return path.join(c, 'MiCamerasBackup');
    }
    return path.join('G:\\My Drive', 'MiCamerasBackup');
  }
  return path.join(os.homedir(), 'Google Drive', 'My Drive', 'MiCamerasBackup');
}

const DRIVE_DIR = resolveDefaultDriveDir();
const STATUS_FILE = path.resolve(__dirname, 'status.json');
const PID_FILE = path.resolve(__dirname, 'backup.pid');
const MIN_CLIP_BYTES = 16 * 1024;

fs.mkdirSync(STAGING_DIR, { recursive: true });
fs.mkdirSync(READY_DIR, { recursive: true });

// Enforce single instance via PID file (prevents duplicate go2rtc consumers & disk contention)
function acquireSingleInstanceLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 'SIGTERM');
          console.log(`[backup] Terminated previous backup-daemon PID ${oldPid}`);
        } catch {
          // old process already exited
        }
      }
    }
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  } catch {
    // ignore lock write error
  }
}
acquireSingleInstanceLock();

const retryCounts = new Map();

function isWithinUploadWindow(d = new Date()) {
  const h = d.getHours();
  if (UPLOAD_START_HOUR < UPLOAD_END_HOUR) {
    return h >= UPLOAD_START_HOUR && h < UPLOAD_END_HOUR;
  }
  // Wrap-around window (e.g. 22:00 -> 06:00)
  return h >= UPLOAD_START_HOUR || h < UPLOAD_END_HOUR;
}

const state = {
  active: true,
  startedAt: new Date().toISOString(),
  segmentSeconds: SEGMENT_SECONDS,
  retentionDays: RETENTION_DAYS,
  maxUploadRetries: MAX_UPLOAD_RETRIES,
  maxLocalAgeHours: MAX_LOCAL_AGE_HOURS,
  uploadSchedule: `${String(UPLOAD_START_HOUR).padStart(2, '0')}:00-${String(UPLOAD_END_HOUR).padStart(2, '0')}:00 local`,
  uploadWindowActive: isWithinUploadWindow(),
  maxUploadMBps: MAX_UPLOAD_MB_PER_SEC,
  driveDir: DRIVE_DIR,
  driveAvailable: false,
  queuedClips: 0,
  queuedMB: 0,
  totalFilesCompressed: 0,
  totalRawBytesBeforeCompress: 0,
  totalCompressedBytes: 0,
  compression: {
    enabled: COMPRESS_ENABLED,
    codec: 'hevc_nvenc',
    fps: COMPRESS_FPS,
    cq: COMPRESS_CQ,
    height: COMPRESS_HEIGHT || 'native',
    savedPercent: 0,
  },
  totalFilesBackedUp: 0,
  totalBytesBackedUp: 0,
  totalFilesDropped: 0,
  lastBackupAt: null,
  lastBackupFile: null,
  lastDroppedFile: null,
  lastError: null,
  lastDayBackup: null,
  todayBackup: null,
  recentDays: [],
  cameras: {},
};

function writeStatus() {
  try {
    state.uploadWindowActive = isWithinUploadWindow();
    const tmp = `${STATUS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATUS_FILE);
  } catch {
    // never crash on status write
  }
}

function sanitizeName(name) {
  return name.replace(/[^a-zA-Z0-9._ -]/g, '_').trim();
}

function localDateParts(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return {
    dateStr: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    timeStr: `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`,
  };
}

function fetchCameraList() {
  if (process.env.CAMERAS) {
    return Promise.resolve(
      process.env.CAMERAS.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    );
  }
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: GO2RTC_HOST, port: GO2RTC_PORT, path: '/api/streams', timeout: 5000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            // Exclude composite 'grid' stream so backups only record individual cameras and never trigger NVENC grid
            resolve(Object.keys(data).filter((name) => name !== 'grid'));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout fetching /api/streams')));
  });
}

function moofStartsWithKeyframe(moofBuf) {
  const trunIdx = moofBuf.indexOf('trun');
  if (trunIdx >= 4 && trunIdx + 12 <= moofBuf.length) {
    const flags =
      (moofBuf[trunIdx + 5] << 16) | (moofBuf[trunIdx + 6] << 8) | moofBuf[trunIdx + 7];
    let offset = trunIdx + 12;
    if (flags & 0x000001) offset += 4;
    if ((flags & 0x000004) && offset + 4 <= moofBuf.length) {
      const firstSampleFlags = moofBuf.readUInt32BE(offset);
      return (firstSampleFlags & 0x00010000) === 0;
    }
  }
  return false;
}

class CameraRecorder {
  constructor(cameraName) {
    this.cameraName = cameraName;
    this.safeName = sanitizeName(cameraName);
    this.stagingCamDir = path.join(STAGING_DIR, this.safeName);
    fs.mkdirSync(this.stagingCamDir, { recursive: true });

    this.stopped = false;
    this.req = null;
    this.stream = null;
    this.currentFilePath = null;
    this.currentFinalPath = null;
    this.segmentStartMs = 0;
    this.segmentBytes = 0;
    this.backoffMs = 2000;
    this.reconnectTimer = null;

    state.cameras[cameraName] = {
      status: 'starting',
      segmentsRecorded: 0,
      lastSegmentAt: null,
      lastError: null,
    };
  }

  start() {
    if (this.stopped) return;
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.req) {
      this.req.destroy();
      this.req = null;
    }
    this.finalizeCurrentSegment();
  }

  openNewSegment(initHeader) {
    this.finalizeCurrentSegment();
    const { dateStr, timeStr } = localDateParts();
    const baseName = `${dateStr}_${timeStr}_${this.safeName}.mp4`;
    const activePath = path.join(this.stagingCamDir, `.recording_${baseName}`);
    const finalPath = path.join(this.stagingCamDir, baseName);

    // Non-blocking buffered WriteStream so disk I/O NEVER stalls go2rtc packet reads
    const ws = fs.createWriteStream(activePath, { highWaterMark: 256 * 1024 });
    ws.on('error', (err) => {
      console.warn(`[backup] WriteStream error (${this.cameraName}): ${err.message}`);
    });
    this.stream = ws;
    this.currentFilePath = activePath;
    this.currentFinalPath = finalPath;
    this.segmentStartMs = Date.now();
    this.segmentBytes = 0;

    if (initHeader && initHeader.length > 0) {
      ws.write(initHeader);
      this.segmentBytes += initHeader.length;
    }
  }

  finalizeCurrentSegment() {
    const ws = this.stream;
    const activePath = this.currentFilePath;
    const finalPath = this.currentFinalPath;
    const camName = this.cameraName;

    this.stream = null;
    this.currentFilePath = null;
    this.currentFinalPath = null;
    this.segmentBytes = 0;

    const finishFile = () => {
      if (!activePath || !fs.existsSync(activePath)) return;
      try {
        const size = fs.statSync(activePath).size;
        if (size >= MIN_CLIP_BYTES && finalPath) {
          fs.renameSync(activePath, finalPath);
          const camState = state.cameras[camName];
          camState.segmentsRecorded += 1;
          camState.lastSegmentAt = new Date().toISOString();
          console.log(
            `[backup] Completed segment: ${path.basename(finalPath)} (${(
              size /
              (1024 * 1024)
            ).toFixed(2)} MB)`
          );
          setImmediate(() => {
            compressStagingQueue().catch(() => {});
          });
        } else {
          fs.unlinkSync(activePath);
        }
      } catch (err) {
        console.warn(`[backup] Finalize warning (${camName}): ${err.message}`);
      }
    };

    if (ws) {
      ws.end(() => finishFile());
    } else {
      finishFile();
    }
  }

  connect() {
    if (this.stopped) return;
    if (this.req) {
      this.req.destroy();
      this.req = null;
    }
    const camState = state.cameras[this.cameraName];
    camState.status = 'connecting';
    writeStatus();

    const streamPath = `/api/stream.mp4?src=${encodeURIComponent(this.cameraName)}`;
    let pending = Buffer.alloc(0);
    let ftypBuf = null;
    let moovBuf = null;
    let initHeader = null;
    let pendingMoof = null;
    let wantRotate = false;
    let rotateForceTimer = null;
    let lastDataAt = Date.now();

    const watchdog = setInterval(() => {
      if (Date.now() - lastDataAt > 30000) {
        console.warn(`[backup] Watchdog timeout on ${this.cameraName}, reconnecting...`);
        clearInterval(watchdog);
        if (this.req) this.req.destroy(new Error('stream stalled'));
      }
    }, 10000);

    const req = http.get(
      { host: GO2RTC_HOST, port: GO2RTC_PORT, path: streamPath },
      (res) => {
        if (res.socket) res.socket.setNoDelay(true);
        if (res.statusCode !== 200) {
          clearInterval(watchdog);
          camState.status = 'error';
          camState.lastError = `HTTP ${res.statusCode}`;
          writeStatus();
          res.resume();
          this.scheduleReconnect();
          return;
        }

        this.backoffMs = 2000;
        camState.status = 'recording';
        camState.lastError = null;
        writeStatus();
        console.log(`[backup] Recording started: ${this.cameraName}`);

        res.on('data', (chunk) => {
          lastDataAt = Date.now();
          pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

          while (pending.length >= 8) {
            const boxSize = pending.readUInt32BE(0);
            if (boxSize < 8 || boxSize > 32 * 1024 * 1024) {
              req.destroy(new Error(`invalid MP4 box size ${boxSize}`));
              return;
            }
            if (pending.length < boxSize) break;

            const box = pending.subarray(0, boxSize);
            const boxType = box.subarray(4, 8).toString('ascii');
            pending = pending.subarray(boxSize);

            if (boxType === 'ftyp') {
              ftypBuf = Buffer.from(box);
            } else if (boxType === 'moov') {
              moovBuf = Buffer.from(box);
              if (ftypBuf) {
                initHeader = Buffer.concat([ftypBuf, moovBuf]);
                this.openNewSegment(initHeader);
              }
            } else if (boxType === 'moof') {
              const elapsed = Date.now() - this.segmentStartMs;
              if (initHeader && elapsed >= SEGMENT_SECONDS * 1000) {
                wantRotate = true;
                if (!rotateForceTimer) rotateForceTimer = Date.now();
              }
              const forceDue = rotateForceTimer && Date.now() - rotateForceTimer > 10000;
              if (wantRotate && (moofStartsWithKeyframe(box) || forceDue)) {
                wantRotate = false;
                rotateForceTimer = null;
                this.openNewSegment(initHeader);
              }
              pendingMoof = Buffer.from(box);
            } else if (boxType === 'mdat') {
              if (this.stream) {
                if (pendingMoof) {
                  this.stream.write(pendingMoof);
                  this.segmentBytes += pendingMoof.length;
                  pendingMoof = null;
                }
                this.stream.write(Buffer.from(box));
                this.segmentBytes += box.length;
              }
            } else if (this.stream) {
              this.stream.write(Buffer.from(box));
              this.segmentBytes += box.length;
            }
          }
        });

        res.on('end', () => {
          clearInterval(watchdog);
          this.finalizeCurrentSegment();
          camState.status = 'reconnecting';
          writeStatus();
          this.scheduleReconnect();
        });

        res.on('error', (err) => {
          clearInterval(watchdog);
          this.finalizeCurrentSegment();
          camState.status = 'error';
          camState.lastError = err.message;
          writeStatus();
          this.scheduleReconnect();
        });
      }
    );

    this.req = req;
    req.on('error', (err) => {
      clearInterval(watchdog);
      this.finalizeCurrentSegment();
      camState.status = 'error';
      camState.lastError = err.message;
      writeStatus();
      this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}

// Throttled file copy (caps transfer rate to MAX_UPLOAD_BYTES_PER_SEC, default 5 MB/s)
async function copyFileThrottled(srcPath, destPath, maxBytesPerSec) {
  const CHUNK_SIZE = 256 * 1024; // 256 KB chunks (~20 ticks/sec at 5 MB/s)
  const srcFh = await fsp.open(srcPath, 'r');
  const dstFh = await fsp.open(destPath, 'w');
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  const startMs = Date.now();
  let totalWritten = 0;

  try {
    while (true) {
      const { bytesRead } = await srcFh.read(buf, 0, CHUNK_SIZE, null);
      if (bytesRead <= 0) break;
      await dstFh.write(buf, 0, bytesRead);
      totalWritten += bytesRead;

      if (maxBytesPerSec > 0) {
        const expectedMs = (totalWritten / maxBytesPerSec) * 1000;
        const elapsedMs = Date.now() - startMs;
        const sleepMs = Math.floor(expectedMs - elapsedMs);
        if (sleepMs > 5) {
          await new Promise((r) => setTimeout(r, sleepMs));
        }
      }
    }
  } finally {
    await srcFh.close().catch(() => {});
    await dstFh.close().catch(() => {});
  }
  return totalWritten;
}

async function handleClipFailure(srcPath, relLabel, err) {
  const attempts = (retryCounts.get(srcPath) || 0) + 1;
  retryCounts.set(srcPath, attempts);
  state.lastError = `${relLabel}: ${err.message} (attempt ${attempts}/${MAX_UPLOAD_RETRIES})`;

  if (attempts >= MAX_UPLOAD_RETRIES) {
    console.warn(
      `[backup] Dropping clip after ${attempts} failed upload attempts: ${relLabel} (${err.message})`
    );
    try {
      await fsp.unlink(srcPath);
    } catch {}
    retryCounts.delete(srcPath);
    state.totalFilesDropped += 1;
    state.lastDroppedFile = relLabel;
  } else {
    console.warn(
      `[backup] Upload failed (${attempts}/${MAX_UPLOAD_RETRIES}) for ${relLabel}: ${err.message}; will retry`
    );
  }
}

// Enforce 48-hour (2-day) hard local retention & 30 GB disk cap across staging/ and ready/
async function enforceLocalLimits() {
  const entries = [];
  let totalBytes = 0;
  let queuedClips = 0;
  let queuedBytes = 0;
  const nowMs = Date.now();

  for (const [rootDir, isReady] of [
    [STAGING_DIR, false],
    [READY_DIR, true],
  ]) {
    try {
      const camDirs = await fsp.readdir(rootDir, { withFileTypes: true });
      for (const d of camDirs) {
        if (!d.isDirectory()) continue;
        const dirPath = path.join(rootDir, d.name);
        const files = await fsp.readdir(dirPath);
        for (const f of files) {
          if (!f.endsWith('.mp4')) continue;
          const full = path.join(dirPath, f);
          try {
            const st = await fsp.stat(full);
            const ageMs = nowMs - st.mtimeMs;
            if (ageMs > MAX_LOCAL_AGE_MS) {
              await fsp.unlink(full);
              retryCounts.delete(full);
              state.totalFilesDropped += 1;
              state.lastDroppedFile = `${d.name}/${f}`;
              console.warn(
                `[backup] Exceeded ${MAX_LOCAL_AGE_HOURS}h local limit; deleted unbacked-up clip: ${d.name}/${f}`
              );
              continue;
            }
            if (f.startsWith('.recording_') || f.startsWith('.compressed_')) continue;
            entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
            totalBytes += st.size;
            if (isReady) {
              queuedClips += 1;
              queuedBytes += st.size;
            }
          } catch {}
        }
      }
    } catch {}
  }

  if (totalBytes > MAX_LOCAL_BYTES) {
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of entries) {
      if (totalBytes <= MAX_LOCAL_BYTES) break;
      try {
        await fsp.unlink(item.full);
        retryCounts.delete(item.full);
        totalBytes -= item.size;
        state.totalFilesDropped += 1;
        state.lastDroppedFile = path.basename(item.full);
        console.warn(`[backup] Local disk cap exceeded; dropped oldest clip: ${path.basename(item.full)}`);
      } catch {}
    }
  }

  state.queuedClips = queuedClips;
  state.queuedMB = Number((queuedBytes / (1024 * 1024)).toFixed(1));
}

// Immediately compress finished raw segments into recordings/ready/<cam>/ on RTX 3060 GPU
let compressing = false;
async function compressStagingQueue() {
  if (compressing) return;
  compressing = true;
  try {
    const camDirs = (await fsp.readdir(STAGING_DIR, { withFileTypes: true })).filter((d) =>
      d.isDirectory()
    );

    for (const camDir of camDirs) {
      const srcCamDir = path.join(STAGING_DIR, camDir.name);
      const dstCamDir = path.join(READY_DIR, camDir.name);
      await fsp.mkdir(dstCamDir, { recursive: true });

      const files = (await fsp.readdir(srcCamDir))
        .filter((f) => f.endsWith('.mp4') && !f.startsWith('.recording_') && !f.startsWith('.compressed_'))
        .sort();

      for (const file of files) {
        const srcPath = path.join(srcCamDir, file);
        const finalReadyPath = path.join(dstCamDir, file);
        const tmpOutPath = path.join(dstCamDir, `.compressed_${file}`);

        try {
          const origStat = await fsp.stat(srcPath);
          if (!COMPRESS_ENABLED) {
            await fsp.rename(srcPath, finalReadyPath);
            continue;
          }

          const vf =
            COMPRESS_HEIGHT > 0
              ? `fps=${COMPRESS_FPS},scale=-2:${COMPRESS_HEIGHT}`
              : `fps=${COMPRESS_FPS}`;

          const nvencArgs = [
            '-y', '-v', 'fatal', '-threads', '2', '-fflags', '+genpts', '-i', srcPath,
            '-vf', vf,
            '-c:v', 'hevc_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', String(COMPRESS_CQ),
            '-b:v', '0', '-spatial-aq', '1',
            '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '16k', '-ar', '8000', '-ac', '1', '-movflags', '+faststart', '-avoid_negative_ts', 'make_zero',
            tmpOutPath,
          ];
          const x265Args = [
            '-y', '-v', 'fatal', '-threads', '2', '-fflags', '+genpts', '-i', srcPath,
            '-vf', vf,
            '-c:v', 'libx265', '-preset', 'fast', '-crf', String(Math.max(26, COMPRESS_CQ - 4)),
            '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '16k', '-ar', '8000', '-ac', '1', '-movflags', '+faststart', '-avoid_negative_ts', 'make_zero',
            tmpOutPath,
          ];

          let usedCodec = 'hevc_nvenc';
          let compressedOk = false;
          try {
            await execFileAsync(FFMPEG_BIN, nvencArgs, { timeout: 120000, windowsHide: true });
            compressedOk = true;
          } catch {
            usedCodec = 'libx265';
            try {
              await execFileAsync(FFMPEG_BIN, x265Args, { timeout: 180000, windowsHide: true });
              compressedOk = true;
            } catch (err) {
              console.warn(`[backup] Compression failed for ${file} (${err.message}); keeping raw`);
            }
          }

          let finalSize = origStat.size;
          if (compressedOk && fs.existsSync(tmpOutPath)) {
            const outStat = await fsp.stat(tmpOutPath);
            if (outStat.size >= MIN_CLIP_BYTES && outStat.size < origStat.size) {
              await fsp.rename(tmpOutPath, finalReadyPath);
              await fsp.unlink(srcPath);
              finalSize = outStat.size;
            } else {
              await fsp.unlink(tmpOutPath).catch(() => {});
              await fsp.rename(srcPath, finalReadyPath);
              usedCodec = 'copy';
            }
          } else {
            await fsp.unlink(tmpOutPath).catch(() => {});
            await fsp.rename(srcPath, finalReadyPath);
            usedCodec = 'copy';
          }

          state.totalFilesCompressed += 1;
          state.totalRawBytesBeforeCompress += origStat.size;
          state.totalCompressedBytes += finalSize;
          state.compression.codec = usedCodec;
          if (state.totalRawBytesBeforeCompress > 0) {
            state.compression.savedPercent = Number(
              (100 * (1 - state.totalCompressedBytes / state.totalRawBytesBeforeCompress)).toFixed(1)
            );
          }

          const pct = origStat.size > 0 ? (100 * (1 - finalSize / origStat.size)).toFixed(0) : '0';
          console.log(
            `[backup] Compressed (${usedCodec}, -${pct}%): ${file} (${(
              origStat.size / (1024 * 1024)
            ).toFixed(2)} MB -> ${(finalSize / (1024 * 1024)).toFixed(2)} MB, queued for ${String(UPLOAD_START_HOUR).padStart(2, '0')}:00 upload)`
          );
        } catch (err) {
          await fsp.unlink(tmpOutPath).catch(() => {});
          console.warn(`[backup] Staging compress warning (${file}): ${err.message}`);
        }
      }
    }

    await enforceLocalLimits();
    writeStatus();
  } finally {
    compressing = false;
  }
}

// Scan Google Drive date folders (throttled to every 5m or forced after uploads) to populate
// lastDayBackup, todayBackup, and recentDays (last 7 days) so clients can display real Drive backup stats.
let lastDriveSummaryMs = 0;
async function refreshDriveDaySummary(force = false) {
  const nowMs = Date.now();
  if (!force && nowMs - lastDriveSummaryMs < 5 * 60 * 1000) return;

  const driveParent = path.dirname(DRIVE_DIR);
  const drivePresent = fs.existsSync(driveParent);
  state.driveAvailable = drivePresent;

  const todayDate = localDateParts(new Date()).dateStr;
  const yest = new Date();
  yest.setDate(yest.getDate() - 1);
  const yesterdayDate = localDateParts(yest).dateStr;

  if (!drivePresent || !fs.existsSync(DRIVE_DIR)) {
    state.lastDayBackup = {
      date: yesterdayDate,
      status: drivePresent ? 'no_data' : 'drive_unavailable',
      totalClips: 0,
      totalMB: 0,
      cameras: {},
    };
    state.todayBackup = {
      date: todayDate,
      uploadedClips: 0,
      uploadedMB: 0,
      queuedClips: state.queuedClips,
      queuedMB: state.queuedMB,
      cameras: {},
    };
    return;
  }

  try {
    lastDriveSummaryMs = nowMs;
    const entries = await fsp.readdir(DRIVE_DIR, { withFileTypes: true });
    const dateDirs = entries
      .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse()
      .slice(0, 7);

    const summaries = [];
    for (const dateStr of dateDirs) {
      const datePath = path.join(DRIVE_DIR, dateStr);
      let totalClips = 0;
      let totalBytes = 0;
      const cameras = {};

      const camEntries = await fsp.readdir(datePath, { withFileTypes: true }).catch(() => []);
      for (const cam of camEntries) {
        if (!cam.isDirectory()) continue;
        const camPath = path.join(datePath, cam.name);
        const files = (await fsp.readdir(camPath).catch(() => [])).filter(
          (f) => f.endsWith('.mp4') && !f.startsWith('.')
        );
        let camBytes = 0;
        for (const f of files) {
          try {
            const st = await fsp.stat(path.join(camPath, f));
            camBytes += st.size;
          } catch {}
        }
        cameras[cam.name] = {
          clips: files.length,
          mb: Number((camBytes / (1024 * 1024)).toFixed(2)),
        };
        totalClips += files.length;
        totalBytes += camBytes;
      }

      summaries.push({
        date: dateStr,
        totalClips,
        totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
        cameras,
      });
    }

    state.recentDays = summaries;
    const yestSummary = summaries.find((s) => s.date === yesterdayDate);
    state.lastDayBackup = yestSummary
      ? { status: yestSummary.totalClips > 0 ? 'ok' : 'no_data', ...yestSummary }
      : { date: yesterdayDate, status: 'no_data', totalClips: 0, totalMB: 0, cameras: {} };

    const todaySummary = summaries.find((s) => s.date === todayDate);
    state.todayBackup = {
      date: todayDate,
      uploadedClips: todaySummary?.totalClips || 0,
      uploadedMB: todaySummary?.totalMB || 0,
      queuedClips: state.queuedClips,
      queuedMB: state.queuedMB,
      cameras: todaySummary?.cameras || {},
    };
  } catch (err) {
    console.warn(`[backup] Drive day summary warning: ${err.message}`);
  }
}

// Scheduled off-peak uploader (supports Local/NAS/Drive, S3/R2/MinIO/B2, WebDAV, rclone) + retention pruning
let syncing = false;
async function syncReadyToDrive() {
  if (syncing) return;
  syncing = true;
  try {
    await enforceLocalLimits();

    const cfg = loadNvrConfig();
    const startH = Number.isFinite(cfg.backup.uploadStartHour) ? cfg.backup.uploadStartHour : UPLOAD_START_HOUR;
    const endH = Number.isFinite(cfg.backup.uploadEndHour) ? cfg.backup.uploadEndHour : UPLOAD_END_HOUR;
    const maxMBps = Number.isFinite(cfg.backup.maxUploadMBps) ? cfg.backup.maxUploadMBps : MAX_UPLOAD_MB_PER_SEC;
    const retentionDays = Number.isFinite(cfg.backup.retentionDays) ? cfg.backup.retentionDays : RETENTION_DAYS;
    const nowH = new Date().getHours();
    const inWindow = startH === endH ? true : startH < endH ? nowH >= startH && nowH < endH : nowH >= startH || nowH < endH;

    const backend = createStorageBackend(cfg.storage, (src, dst, mbps) =>
      copyFileThrottled(src, dst, Math.max(1, Math.floor(mbps * 1024 * 1024)))
    );
    const storagePresent = backend.isAvailable();
    state.storageType = backend.type;
    state.driveDir = backend.label;
    state.driveAvailable = storagePresent;
    state.uploadSchedule = `${String(startH).padStart(2, '0')}:00-${String(endH).padStart(2, '0')}:00 local`;
    state.uploadWindowActive = cfg.backup.enabled && inWindow;

    if (!cfg.backup.enabled || !inWindow) {
      if (backend.type === 'local') await refreshDriveDaySummary(false);
      writeStatus();
      return;
    }

    if (!storagePresent) {
      state.lastError = `Storage backend (${backend.type}: ${backend.label}) unavailable (holding compressed clips up to ${MAX_LOCAL_AGE_HOURS}h locally)`;
      if (backend.type === 'local') await refreshDriveDaySummary(false);
      writeStatus();
      return;
    }

    let uploadedAny = false;
    const camDirs = (await fsp.readdir(READY_DIR, { withFileTypes: true })).filter((d) =>
      d.isDirectory()
    );

    for (const camDir of camDirs) {
      const fullCamDir = path.join(READY_DIR, camDir.name);
      const files = (await fsp.readdir(fullCamDir))
        .filter((f) => f.endsWith('.mp4') && !f.startsWith('.'))
        .sort();

      for (const file of files) {
        const srcPath = path.join(fullCamDir, file);
        const dateMatch = file.match(/^(\d{4}-\d{2}-\d{2})_/);
        const dateFolder = dateMatch ? dateMatch[1] : localDateParts().dateStr;
        const relLabel = `${dateFolder}/${camDir.name}/${file}`;

        let tmpDestPath = null;
        try {
          let written = 0;
          if (backend.type === 'local') {
            const destDir = path.join(backend.label, dateFolder, camDir.name);
            await fsp.mkdir(destDir, { recursive: true });
            const destPath = path.join(destDir, file);
            tmpDestPath = path.join(destDir, `.uploading_${file}`);
            written = await copyFileThrottled(srcPath, tmpDestPath, Math.max(1, Math.floor(maxMBps * 1024 * 1024)));
            await fsp.rename(tmpDestPath, destPath);
            tmpDestPath = null;
          } else {
            const st = await fsp.stat(srcPath);
            written = st.size;
            await backend.uploadFile(srcPath, relLabel, maxMBps);
          }
          await fsp.unlink(srcPath);

          uploadedAny = true;
          retryCounts.delete(srcPath);
          state.totalFilesBackedUp += 1;
          state.totalBytesBackedUp += written;
          state.lastBackupAt = new Date().toISOString();
          state.lastBackupFile = relLabel;
          state.lastError = null;
          console.log(
            `[backup] Uploaded to ${backend.type} (${backend.label}): ${relLabel} (${(
              written / (1024 * 1024)
            ).toFixed(2)} MB)`
          );
        } catch (err) {
          if (tmpDestPath) {
            await fsp.unlink(tmpDestPath).catch(() => {});
          }
          await handleClipFailure(srcPath, relLabel, err);
        }
      }
    }

    // Prune local/mounted date directories older than retentionDays
    if (backend.type === 'local' && storagePresent && retentionDays > 0 && fs.existsSync(backend.label)) {
      const cutoffMs = Date.now() - retentionDays * 86400 * 1000;
      const entries = await fsp.readdir(backend.label, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
        const entryMs = Date.parse(`${entry.name}T23:59:59Z`);
        if (!Number.isNaN(entryMs) && entryMs < cutoffMs) {
          await fsp.rm(path.join(backend.label, entry.name), { recursive: true, force: true });
          console.log(`[backup] Pruned expired backup folder: ${entry.name}`);
        }
      }
    }

    await enforceLocalLimits();
    if (backend.type === 'local') await refreshDriveDaySummary(uploadedAny);
    writeStatus();
  } catch (err) {
    state.lastError = err.message;
    console.error('[backup] Sync sweep error:', err.message);
    writeStatus();
  } finally {
    syncing = false;
  }
}

async function main() {
  const initCfg = loadNvrConfig();
  console.log(
    `[backup] Starting go2rtc Home NVR backup daemon (segment=${SEGMENT_SECONDS}s, storage=${initCfg.storage.type}, compress=${initCfg.backup.compressEnabled ? 'hevc_nvenc/libx265' : 'off'}, uploadWindow=${state.uploadSchedule})`
  );

  const activeRecorders = new Map(); // camName -> CameraRecorder

  async function reconcileRecorders() {
    const cfg = loadNvrConfig();
    let discovered = [];
    try {
      discovered = await fetchCameraList();
    } catch {
      return;
    }
    const desired = new Set(
      cfg.backup.enabled ? discovered.filter((name) => isCameraEnabledFor(cfg, name, 'record')) : []
    );

    // Stop recorders for disabled or removed cameras
    for (const [name, rec] of activeRecorders.entries()) {
      if (!desired.has(name)) {
        console.log(`[backup] Stopping recorder (disabled via config): ${name}`);
        rec.stop();
        activeRecorders.delete(name);
      }
    }
    // Start recorders for newly enabled or added cameras (supports any N cameras!)
    for (const name of desired) {
      if (!activeRecorders.has(name)) {
        const rec = new CameraRecorder(name);
        activeRecorders.set(name, rec);
        rec.start();
      }
    }
  }

  while (activeRecorders.size === 0) {
    await reconcileRecorders();
    const cfg = loadNvrConfig();
    if (!cfg.backup.enabled) break;
    if (activeRecorders.size === 0) {
      console.warn('[backup] Waiting for go2rtc cameras...');
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  await compressStagingQueue();
  await syncReadyToDrive();

  const sweepTimer = setInterval(() => {
    reconcileRecorders().catch(() => {});
    compressStagingQueue().catch(() => {});
    syncReadyToDrive().catch(() => {});
  }, SYNC_INTERVAL_SECONDS * 1000);

  const shutdown = async () => {
    console.log('[backup] Shutting down, finalizing active segments...');
    clearInterval(sweepTimer);
    for (const rec of activeRecorders.values()) rec.stop();
    await enforceLocalLimits();
    state.active = false;
    writeStatus();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
