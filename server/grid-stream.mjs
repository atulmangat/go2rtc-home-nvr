#!/usr/bin/env node
/**
 * Broadcast-grade, zero-drift RTX 3060 NVENC 2x2 Grid Publisher for go2rtc.
 *
 * Architecture (Latest-Frame Decoupled Compositor):
 * - 4 independent per-camera decoder workers read `rtsp://127.0.0.1:8554/<cam>` and decode
 *   directly to 960x540 YUV420p raw frames. Each worker always overwrites a single `latestFrame`
 *   buffer in RAM — instantly discarding stale startup GOP bursts or late frames on lagging cameras.
 * - 1 steady 20 fps compositor ticker blits the 4 latest frames into a 1920x1080 YUV420p canvas
 *   (~0.6ms/frame) and pipes it to a single RTX 3060 `hevc_nvenc` encoder pushing to passive
 *   `rtsp://127.0.0.1:8554/grid`.
 *
 * Benefits:
 * - All 4 cameras stay locked to real-time (<1s of PC wall clock) forever — impossible to drift!
 * - Zero xstack deadlocks: if 1 camera lags or goes offline, its tile dims to a dark placeholder
 *   and reconnects independently without ever stalling or restarting the TV's `grid` stream.
 * - 6-second `-progress pipe:1` (`frame=`) watchdog on the RTX 3060 encoder + 10-second stall
 *   watchdog on each individual camera decoder.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { YoloOverlayController } from './yolo-overlay.mjs';

const GO2RTC_HOST = process.env.GO2RTC_HOST || '127.0.0.1';
const GO2RTC_HTTP_PORT = Number(process.env.GO2RTC_PORT || 1984);
const GO2RTC_RTSP_PORT = Number(process.env.GO2RTC_RTSP_PORT || 8554);
const GRID_ENCODER = (process.env.GRID_ENCODER || 'hevc_nvenc').trim();
const TARGET_RTSP_URL = process.env.GRID_RTSP_URL || `rtsp://${GO2RTC_HOST}:${GO2RTC_RTSP_PORT}/grid`;
const DEFAULT_CAMERAS = ['Front Door', 'Backyard', 'Driveway', 'Patio'];

const ROOT_DIR = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..'
);
const LOG_FILE = path.join(ROOT_DIR, 'logs', 'grid.log');
const PID_FILE = path.join(ROOT_DIR, 'server', 'grid.pid');

const TILE_W = 960;
const TILE_H = 540;
const GRID_W = TILE_W * 2; // 1920
const GRID_H = TILE_H * 2; // 1080
const TARGET_FPS = 20;
const TICK_MS = Math.round(1000 / TARGET_FPS); // 50ms

const TILE_Y_LEN = TILE_W * TILE_H;
const TILE_UV_W = TILE_W / 2;
const TILE_UV_H = TILE_H / 2;
const TILE_U_LEN = TILE_UV_W * TILE_UV_H;
const TILE_FRAME_BYTES = TILE_Y_LEN + TILE_U_LEN * 2; // 777,600 bytes

const GRID_Y_LEN = GRID_W * GRID_H;
const GRID_UV_W = GRID_W / 2;
const GRID_UV_H = GRID_H / 2;
const GRID_U_LEN = GRID_UV_W * GRID_UV_H;
const GRID_FRAME_BYTES = GRID_Y_LEN + GRID_U_LEN * 2; // 3,110,400 bytes

const ENCODER_STALL_MS = 6000;
const ENCODER_STARTUP_MS = 10000;
const CAMERA_STARTUP_MS = 12000;
const CAMERA_STALL_MS = 8000;
const CAMERA_OFFLINE_DIM_MS = 30000;

fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  fs.appendFile(LOG_FILE, line + '\n', () => {});
  console.log(line);
}

// Single-instance lock
function acquireSingleInstanceLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 'SIGTERM');
          log(`[grid] Terminated previous grid publisher PID ${oldPid}`);
        } catch {}
      }
    }
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  } catch {}
}
acquireSingleInstanceLock();

function resolveFfmpeg() {
  const candidates = [
    process.env.FFMPEG_PATH,
    path.join(os.homedir(), 'scoop', 'apps', 'ffmpeg', 'current', 'bin', 'ffmpeg.exe'),
    path.join(os.homedir(), 'scoop', 'shims', 'ffmpeg.exe'),
    'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
    'ffmpeg',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'ffmpeg' || fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}
const FFMPEG_BIN = resolveFfmpeg();

function forceKillProc(proc, sync = false) {
  if (!proc || !proc.pid) return;
  const pid = String(proc.pid);
  if (process.platform === 'win32') {
    if (sync) {
      try {
        execFileSync('taskkill', ['/F', '/T', '/PID', pid], {
          stdio: 'ignore',
          timeout: 3000,
          windowsHide: true,
        });
      } catch {
        try { proc.kill('SIGKILL'); } catch {}
      }
    } else {
      // Async kill so respawning 1 camera decoder NEVER stalls the 20fps compositor loop!
      try { proc.kill('SIGKILL'); } catch {}
      execFile('taskkill', ['/F', '/T', '/PID', pid], { timeout: 3000, windowsHide: true }, () => {});
    }
  } else {
    try { proc.kill('SIGKILL'); } catch {}
  }
}

function makePlaceholderTile() {
  const buf = Buffer.allocUnsafe(TILE_FRAME_BYTES);
  buf.fill(24, 0, TILE_Y_LEN); // dark slate Y
  buf.fill(136, TILE_Y_LEN, TILE_Y_LEN + TILE_U_LEN); // U
  buf.fill(122, TILE_Y_LEN + TILE_U_LEN, TILE_FRAME_BYTES); // V
  return buf;
}
const PLACEHOLDER_TILE = makePlaceholderTile();

function fetchCameraNames() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: GO2RTC_HOST, port: GO2RTC_HTTP_PORT, path: '/api/streams', timeout: 2500 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const map = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const names = Object.keys(map).filter((k) => k !== 'grid');
            resolve(names.length > 0 ? names.slice(0, 4) : DEFAULT_CAMERAS);
          } catch {
            resolve(DEFAULT_CAMERAS);
          }
        });
      }
    );
    req.on('error', () => resolve(DEFAULT_CAMERAS));
    req.on('timeout', () => {
      req.destroy();
      resolve(DEFAULT_CAMERAS);
    });
  });
}

let shuttingDown = false;
const workers = [];
let encProc = null;
const yolo = new YoloOverlayController({ rootDir: ROOT_DIR, width: GRID_W, height: GRID_H, log });
let encReady = false;
let encWritable = true;
let encLastFrame = -1;
let encLastAdvanceMs = Date.now();
let encStartedMs = Date.now();

// Independent per-camera RTSP -> 960x540 YUV420p decoder worker
class CameraDecoderWorker {
  constructor(slot, name) {
    this.slot = slot;
    this.name = name;
    this.latestFrame = Buffer.from(PLACEHOLDER_TILE);
    this.lastFrameAt = 0;
    this.lastGoodFrameAt = 0;
    this.dimmed = true;
    this.proc = null;
    this.restartTimer = null;
    this.watchdog = null;
    this.backoffMs = 1000;
  }

  start() {
    if (shuttingDown) return;
    this.spawnDecoder();
    this.watchdog = setInterval(() => {
      if (shuttingDown) return;
      const now = Date.now();
      // Dim stale tile if no real frame has arrived for >12s (even across retries!)
      if (this.lastGoodFrameAt > 0 && now - this.lastGoodFrameAt > CAMERA_OFFLINE_DIM_MS && !this.dimmed) {
        this.latestFrame = Buffer.from(PLACEHOLDER_TILE);
        this.dimmed = true;
      }
      if (!this.proc) return;
      const isStarting = this.lastFrameAt === 0;
      const refTime = isStarting ? this.spawnedAt : this.lastFrameAt;
      const stalledFor = now - refTime;
      const limit = isStarting ? CAMERA_STARTUP_MS : CAMERA_STALL_MS;
      if (stalledFor > limit) {
        log(`[grid] Camera "${this.name}" stalled >${Math.round(stalledFor / 1000)}s — respawning decoder smoothly`);
        const p = this.proc;
        this.proc = null;
        forceKillProc(p);
        this.scheduleRestart();
      }
    }, 1000);
  }

  stop(sync = false) {
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.proc) {
      forceKillProc(this.proc, sync);
      this.proc = null;
    }
  }

  scheduleRestart() {
    if (shuttingDown || this.restartTimer) return;
    const delay = this.backoffMs;
    // Cap local 127.0.0.1 RTSP retry delay at 2s so cameras recover immediately after Wi-Fi blips
    this.backoffMs = Math.min(this.backoffMs + 500, 2000);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawnDecoder();
    }, delay);
  }

  spawnDecoder() {
    if (shuttingDown) return;
    if (this.proc) {
      forceKillProc(this.proc);
      this.proc = null;
    }

    const rtspUrl = `rtsp://${GO2RTC_HOST}:${GO2RTC_RTSP_PORT}/${encodeURIComponent(this.name)}`;
    const args = [
      '-hide_banner',
      '-loglevel', 'fatal',
      '-threads', '2',
      '-rtsp_transport', 'tcp',
      '-timeout', '8000000',
      '-buffer_size', '262144',
      '-reorder_queue_size', '0',
      '-fflags', '+nobuffer+discardcorrupt',
      '-flags', 'low_delay',
      '-max_delay', '0',
      '-probesize', '1048576',
      '-analyzeduration', '3000000',
      '-i', rtspUrl,
      '-an',
      '-vf', `scale=${TILE_W}:${TILE_H}:flags=bicubic:force_original_aspect_ratio=decrease,pad=${TILE_W}:${TILE_H}:(ow-iw)/2:(oh-ih)/2:color=0x0f172a`,
      '-fps_mode', 'passthrough',
      '-pix_fmt', 'yuv420p',
      '-f', 'rawvideo',
      'pipe:1',
    ];

    this.spawnedAt = Date.now();
    this.lastFrameAt = 0;
    const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    this.proc = proc;
    try {
      if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    } catch {}

    // Fast zero-lag frame ring: collect into reusable scratch buffer, always keep ONLY the newest complete frame
    const accum = Buffer.allocUnsafe(TILE_FRAME_BYTES);
    let fill = 0;
    let frameCount = 0;

    proc.stdout.on('data', (chunk) => {
      let off = 0;
      while (off < chunk.length) {
        const need = TILE_FRAME_BYTES - fill;
        const take = Math.min(need, chunk.length - off);
        chunk.copy(accum, fill, off, off + take);
        fill += take;
        off += take;
        if (fill === TILE_FRAME_BYTES) {
          // Overwrite latestFrame with newest decoded frame (older unread frames are instantly discarded)
          accum.copy(this.latestFrame, 0, 0, TILE_FRAME_BYTES);
          fill = 0;
          frameCount++;
          this.lastFrameAt = Date.now();
          this.lastGoodFrameAt = this.lastFrameAt;
          this.dimmed = false;
          if (frameCount === 1) {
            this.backoffMs = 1000;
            log(`[grid] Camera "${this.name}" live (slot ${this.slot})`);
          }
        }
      }
    });

    proc.on('exit', () => {
      if (this.proc === proc) {
        this.proc = null;
        // Keep last good frame visible during brief reconnects; only dim if genuinely offline >20s
        if (this.lastFrameAt > 0 && Date.now() - this.lastFrameAt > CAMERA_OFFLINE_DIM_MS) {
          this.latestFrame = Buffer.from(PLACEHOLDER_TILE);
          this.dimmed = true;
        }
        this.scheduleRestart();
      }
    });
    proc.on('error', () => {
      if (this.proc === proc) {
        this.proc = null;
        this.scheduleRestart();
      }
    });
  }
}

// Triple-buffered 1920x1080 YUV420p composite canvases (zero tearing while pipe flushes async)
const CANVAS_RING_SIZE = 3;
const canvases = Array.from({ length: CANVAS_RING_SIZE }, () => Buffer.allocUnsafe(GRID_FRAME_BYTES));
let canvasIdx = 0;
let encInFlight = 0;
const GRID_U_OFF = GRID_Y_LEN;
const GRID_V_OFF = GRID_Y_LEN + GRID_U_LEN;
const TILE_U_OFF = TILE_Y_LEN;
const TILE_V_OFF = TILE_Y_LEN + TILE_U_LEN;

function blitTile(dst, slot, tileBuf) {
  const col = slot & 1;
  const row = slot >> 1;

  // Y plane (960x540 -> 1920x1080)
  const dstYBase = row * TILE_H * GRID_W + col * TILE_W;
  for (let y = 0; y < TILE_H; y++) {
    const srcOff = y * TILE_W;
    tileBuf.copy(dst, dstYBase + y * GRID_W, srcOff, srcOff + TILE_W);
  }

  // U plane (480x270 -> 960x540)
  const dstUBase = GRID_U_OFF + row * TILE_UV_H * GRID_UV_W + col * TILE_UV_W;
  for (let y = 0; y < TILE_UV_H; y++) {
    const srcOff = TILE_U_OFF + y * TILE_UV_W;
    tileBuf.copy(dst, dstUBase + y * GRID_UV_W, srcOff, srcOff + TILE_UV_W);
  }

  // V plane (480x270 -> 960x540)
  const dstVBase = GRID_V_OFF + row * TILE_UV_H * GRID_UV_W + col * TILE_UV_W;
  for (let y = 0; y < TILE_UV_H; y++) {
    const srcOff = TILE_V_OFF + y * TILE_UV_W;
    tileBuf.copy(dst, dstVBase + y * GRID_UV_W, srcOff, srcOff + TILE_UV_W);
  }
}

function spawnEncoder() {
  if (shuttingDown) return;
  if (encProc) {
    forceKillProc(encProc);
    encProc = null;
  }

  const codecArgs =
    GRID_ENCODER === 'libx264'
      ? [
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-tune', 'zerolatency',
          '-crf', '24',
          '-maxrate', '4500k',
          '-bufsize', '3500k',
          '-g', String(TARGET_FPS),
          '-keyint_min', String(TARGET_FPS),
          '-sc_threshold', '0',
          '-bf', '0',
        ]
      : GRID_ENCODER === 'libx265'
        ? [
            '-c:v', 'libx265',
            '-preset', 'ultrafast',
            '-tune', 'zerolatency',
            '-crf', '26',
            '-x265-params', `keyint=${TARGET_FPS}:min-keyint=${TARGET_FPS}:scenecut=0:bframes=0`,
          ]
        : [
            '-c:v', GRID_ENCODER,
            '-preset', 'p4',
            '-tune', 'll',
            '-rc', 'vbr',
            '-cq', '23',
            '-b:v', '0',
            '-maxrate', '4500k',
            '-bufsize', '3500k',
            // 1 s IDR interval: a viewer that drops frames until the next keyframe freezes at most ~1 s.
            '-g', String(TARGET_FPS),
            '-strict_gop', '1',
            '-no-scenecut', '1',
            '-forced-idr', '1',
            '-dpb_size', '1',
            '-refs', '1',
            '-nonref_p', '0',
            '-aud', '0',
            '-bf', '0',
            '-rc-lookahead', '0',
            '-spatial-aq', '0',
            '-temporal-aq', '0',
            '-zerolatency', '1',
            '-delay', '0',
            '-bsf:v', 'filter_units=remove_types=39',
          ];

  const args = [
    '-hide_banner',
    '-loglevel', 'warning',
    '-progress', 'pipe:1',
    '-f', 'rawvideo',
    '-pix_fmt', 'yuv420p',
    '-s', `${GRID_W}x${GRID_H}`,
    '-r', String(TARGET_FPS),
    '-i', 'pipe:0',
    '-an',
    ...codecArgs,
    '-pix_fmt', 'yuv420p',
    '-muxdelay', '0',
    '-muxpreload', '0',
    '-f', 'rtsp',
    '-rtsp_transport', 'tcp',
    TARGET_RTSP_URL,
  ];

  log(`[grid] Launching ${GRID_ENCODER} encoder (${GRID_W}x${GRID_H}@${TARGET_FPS}fps, 1s IDR) -> ${TARGET_RTSP_URL}`);
  const proc = spawn(FFMPEG_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  encProc = proc;
  encReady = true;
  encWritable = true;
  encInFlight = 0;
  encLastFrame = -1;
  encStartedMs = Date.now();
  encLastAdvanceMs = encStartedMs;
  try {
    if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_HIGH);
  } catch {}

  proc.stdin.on('drain', () => {
    if (encProc === proc) encWritable = true;
  });
  proc.stdin.on('error', () => {
    if (encProc === proc) encWritable = false;
  });

  let outBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() || '';
    for (const line of lines) {
      if (line.startsWith('frame=')) {
        const f = Number(line.slice(6).trim());
        if (Number.isFinite(f) && f > encLastFrame) {
          encLastFrame = f;
          encLastAdvanceMs = Date.now();
        }
      }
    }
  });

  proc.stderr.on('data', (chunk) => {
    const line = chunk.toString('utf8').trim();
    if (line) log(`[grid-enc] ${line}`);
  });

  proc.on('exit', (code) => {
    if (encProc === proc) {
      encProc = null;
      encReady = false;
      encWritable = false;
      log(`[grid] Encoder exited (code=${code}, frames=${encLastFrame}) — respawning in 1s`);
      if (!shuttingDown) setTimeout(spawnEncoder, 1000);
    }
  });
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('[grid] Shutting down decoupled grid compositor...');
  yolo.stop(true);
  for (const w of workers) w.stop(true);
  if (encProc) forceKillProc(encProc, true);
  try {
    if (fs.existsSync(PID_FILE) && Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) {
      fs.unlinkSync(PID_FILE);
    }
  } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (err) => {
  log(`[grid] Uncaught exception (kept alive): ${err?.stack || err?.message || err}`);
});
process.on('unhandledRejection', (reason) => {
  log(`[grid] Unhandled rejection (kept alive): ${reason?.stack || reason}`);
});

async function waitForGo2rtc() {
  while (!shuttingDown) {
    try {
      await new Promise((resolve, reject) => {
        const req = http.get({ host: GO2RTC_HOST, port: GO2RTC_HTTP_PORT, path: '/api/streams', timeout: 2000 }, (res) => {
          res.resume();
          if (res.statusCode === 200) resolve();
          else reject(new Error(`HTTP ${res.statusCode}`));
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('timeout')));
      });
      return;
    } catch {
      log('[grid] Waiting for go2rtc (127.0.0.1:1984)...');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function main() {
  log(`[grid] Starting zero-drift Latest-Frame RTX 3060 grid publisher (PID ${process.pid})`);
  await waitForGo2rtc();

  const names = await fetchCameraNames();
  log(`[grid] Starting 4 independent camera decoders: [${names.join(', ')}]`);
  for (let i = 0; i < 4; i++) {
    const w = new CameraDecoderWorker(i, names[i] || `slot${i}`);
    workers.push(w);
    if (names[i]) w.start();
  }

  spawnEncoder();
  yolo.start();

  // Exact drift-compensated 20.000 fps compositor ticker (eliminates Windows 15.6ms setInterval 16.3fps underrun!)
  const FRAME_MS = 1000 / TARGET_FPS; // 50.000ms
  let nextDeadline = performance.now() + FRAME_MS;
  function compositorTick() {
    if (shuttingDown) return;
    const now = performance.now();
    // If paused/slept >250ms, re-anchor cleanly instead of bursting stale frames
    if (now - nextDeadline > 250) {
      nextDeadline = now;
    }

    if (encProc && encReady && encInFlight < CANVAS_RING_SIZE) {
      const dst = canvases[canvasIdx];
      canvasIdx = (canvasIdx + 1) % CANVAS_RING_SIZE;
      for (let i = 0; i < 4; i++) {
        blitTile(dst, i, workers[i].latestFrame);
      }
      // Feature-flagged YOLO hook: strictly non-blocking (0ms added stream latency!)
      yolo.submitFrame(dst);
      yolo.drawOverlay(dst);
      const p = encProc;
      encInFlight++;
      try {
        p.stdin.write(dst, () => {
          if (encProc === p && encInFlight > 0) encInFlight--;
        });
      } catch {
        if (encProc === p && encInFlight > 0) encInFlight--;
      }
    }

    nextDeadline += FRAME_MS;
    const delay = Math.max(1, Math.round(nextDeadline - performance.now()));
    setTimeout(compositorTick, delay);
  }
  setTimeout(compositorTick, FRAME_MS);

  // 6-second progress watchdog on the RTX 3060 encoder
  setInterval(() => {
    if (shuttingDown || !encProc) return;
    const now = Date.now();
    const limit = encLastFrame <= 0 ? ENCODER_STARTUP_MS : ENCODER_STALL_MS;
    const stalledMs = now - encLastAdvanceMs;
    if (stalledMs >= limit) {
      log(`[grid] ENCODER WATCHDOG TRIGGERED (stalled ${Math.round(stalledMs / 1000)}s at frame ${encLastFrame}) — force-killing & respawning`);
      const p = encProc;
      encProc = null;
      encReady = false;
      encWritable = false;
      forceKillProc(p);
      setTimeout(spawnEncoder, 800);
    }
  }, 1000);

  // Mutual watchdog: if go2rtc (1984) or lan-proxy (1985) ever dies, auto-restart via Scheduled Task
  let proxyFailStreak = 0;
  let go2rtcFailStreak = 0;
  let lastTaskHealMs = 0;
  function probeLocal(port, pathName) {
    return new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: 2500 }, (res) => {
        res.resume();
        resolve(res.statusCode > 0 && res.statusCode < 500);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
  }
  function triggerTask(taskName) {
    const now = Date.now();
    if (now - lastTaskHealMs < 45000) return;
    lastTaskHealMs = now;
    log(`[grid] Self-heal: triggering Scheduled Task "${taskName}"`);
    execFile(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-ScheduledTask -TaskName '${taskName}'`],
      { timeout: 10000, windowsHide: true },
      () => {}
    );
  }
  setInterval(async () => {
    if (shuttingDown) return;
    const goOk = await probeLocal(GO2RTC_HTTP_PORT, '/api/streams');
    if (goOk) go2rtcFailStreak = 0;
    else if (++go2rtcFailStreak >= 2) {
      go2rtcFailStreak = 0;
      triggerTask('MiCameras-go2rtc');
    }
    const proxyOk = await probeLocal(1985, '/health');
    // Note: /health returns 401 without API key, which still proves lan-proxy is alive and listening (< 500)!
    if (proxyOk) proxyFailStreak = 0;
    else if (++proxyFailStreak >= 2) {
      proxyFailStreak = 0;
      triggerTask('MiCameras-Proxy');
    }
  }, 30000);
}

main().catch((err) => {
  log(`[grid] Fatal error: ${err.message}`);
  shutdown();
});
