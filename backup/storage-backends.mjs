/**
 * Zero-dependency pluggable cloud/local storage backends for go2rtc Home NVR.
 *
 * Supported backends (`storage.type` in `server/nvr-config.json`):
 *   - `local`  : Local directory, NAS/SMB share, Google Drive / OneDrive mount
 *   - `s3`     : Any S3-compatible object store (AWS S3, Cloudflare R2, MinIO,
 *                Backblaze B2, Wasabi, DigitalOcean Spaces) via native AWS SigV4
 *   - `webdav` : Any WebDAV server (Nextcloud, OwnCloud, Synology NAS, Hetzner)
 *   - `rclone` : Any of 70+ cloud providers via the `rclone` CLI
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986Path(p) {
  return p
    .split('/')
    .map((seg) =>
      encodeURIComponent(seg).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    )
    .join('/');
}

/**
 * Pure-Node AWS Signature Version 4 request signer (zero npm dependencies).
 * Works with AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi, and Spaces.
 */
export function signS3Request({
  method,
  endpoint,
  region,
  bucket,
  key = '',
  query = '',
  accessKeyId,
  secretAccessKey,
  forcePathStyle = false,
  payloadHash = 'UNSIGNED-PAYLOAD',
  contentType = '',
  now = new Date(),
}) {
  const base = new URL(endpoint.startsWith('http') ? endpoint : `https://${endpoint}`);
  const cleanKey = key.replace(/^\/+/, '');
  const usePathStyle =
    forcePathStyle ||
    base.hostname === 'localhost' ||
    /^\d+\.\d+\.\d+\.\d+$/.test(base.hostname) ||
    base.port !== '';

  let host;
  let canonicalUri;
  if (usePathStyle) {
    host = base.host;
    const basePath = base.pathname.replace(/\/+$/, '');
    canonicalUri = `${basePath}/${encodeRfc3986Path(bucket)}${cleanKey ? '/' + encodeRfc3986Path(cleanKey) : ''}`;
  } else {
    host = `${bucket}.${base.host}`;
    canonicalUri = `/${encodeRfc3986Path(cleanKey)}`;
  }

  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const canonicalQuery = query
    ? query
        .split('&')
        .filter(Boolean)
        .map((kv) => {
          const [k, v = ''] = kv.split('=');
          return [encodeURIComponent(decodeURIComponent(k)), encodeURIComponent(decodeURIComponent(v))];
        })
        .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
        .map(([k, v]) => `${k}=${v}`)
        .join('&')
    : '';

  const headers = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) headers['content-type'] = contentType;

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k].trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const url = `${base.protocol}//${host}${canonicalUri}${canonicalQuery ? '?' + canonicalQuery : ''}`;

  const outHeaders = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: authorization,
  };
  if (contentType) outHeaders['content-type'] = contentType;

  return { url, headers: outHeaders };
}

function resolveDefaultLocalDir(configured) {
  if (configured && configured.trim()) return configured.trim();
  if (process.env.DRIVE_DIR && process.env.DRIVE_DIR.trim()) return process.env.DRIVE_DIR.trim();
  if (process.platform === 'win32') {
    for (const c of ['G:\\My Drive', 'H:\\My Drive', 'F:\\My Drive', 'E:\\My Drive', 'D:\\My Drive']) {
      if (fs.existsSync(c)) return path.join(c, 'MiCamerasBackup');
    }
    return path.join('G:\\My Drive', 'MiCamerasBackup');
  }
  return path.join(os.homedir(), 'go2rtc-nvr-backups');
}

function runExecFile(bin, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || err.message));
      else resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

export function createStorageBackend(storageCfg, copyFileThrottledFn) {
  const type = storageCfg?.type || 'local';

  // 1. LOCAL / NAS / GOOGLE DRIVE / ONEDRIVE MOUNT
  if (type === 'local') {
    const destDir = resolveDefaultLocalDir(storageCfg?.local?.dir);
    return {
      type: 'local',
      label: destDir,
      isAvailable() {
        const parent = path.dirname(destDir);
        return fs.existsSync(parent) || fs.existsSync(destDir);
      },
      async testConnection() {
        if (!this.isAvailable()) {
          return { ok: false, message: `Destination parent not found: ${path.dirname(destDir)}` };
        }
        fs.mkdirSync(destDir, { recursive: true });
        return { ok: true, message: `Writable local/mounted folder: ${destDir}` };
      },
      async uploadFile(localPath, relRemotePath, maxMBps = 5) {
        const destPath = path.join(destDir, ...relRemotePath.split('/'));
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        if (typeof copyFileThrottledFn === 'function') {
          await copyFileThrottledFn(localPath, destPath, maxMBps);
        } else {
          fs.copyFileSync(localPath, destPath);
        }
        return { dest: destPath };
      },
    };
  }

  // 2. S3-COMPATIBLE (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi, Spaces)
  if (type === 's3') {
    const s3 = storageCfg?.s3 || {};
    const prefix = (s3.prefix || '').replace(/^\/+|\/+$/g, '');
    return {
      type: 's3',
      label: `s3://${s3.bucket || '(unset)'}${prefix ? '/' + prefix : ''}`,
      isAvailable() {
        return Boolean(s3.endpoint && s3.bucket && s3.accessKeyId && s3.secretAccessKey);
      },
      async testConnection() {
        if (!this.isAvailable()) {
          return { ok: false, message: 'S3 endpoint, bucket, accessKeyId, and secretAccessKey are required.' };
        }
        try {
          const { url, headers } = signS3Request({
            method: 'HEAD',
            endpoint: s3.endpoint,
            region: s3.region || 'us-east-1',
            bucket: s3.bucket,
            key: '',
            accessKeyId: s3.accessKeyId,
            secretAccessKey: s3.secretAccessKey,
            forcePathStyle: Boolean(s3.forcePathStyle),
            payloadHash: sha256Hex(''),
          });
          const res = await fetch(url, { method: 'HEAD', headers, signal: AbortSignal.timeout(10000) });
          if (res.ok || res.status === 200) {
            return { ok: true, message: `Connected to S3 bucket "${s3.bucket}" (${s3.region || 'us-east-1'}).` };
          }
          return { ok: false, message: `S3 HEAD failed with HTTP ${res.status} ${res.statusText}` };
        } catch (err) {
          return { ok: false, message: `S3 connection error: ${err.message}` };
        }
      },
      async uploadFile(localPath, relRemotePath) {
        if (!this.isAvailable()) throw new Error('S3 backend is not configured');
        const key = prefix ? `${prefix}/${relRemotePath}` : relRemotePath;
        const body = fs.readFileSync(localPath);
        const payloadHash = sha256Hex(body);
        const { url, headers } = signS3Request({
          method: 'PUT',
          endpoint: s3.endpoint,
          region: s3.region || 'us-east-1',
          bucket: s3.bucket,
          key,
          accessKeyId: s3.accessKeyId,
          secretAccessKey: s3.secretAccessKey,
          forcePathStyle: Boolean(s3.forcePathStyle),
          payloadHash,
          contentType: 'video/mp4',
        });
        const res = await fetch(url, {
          method: 'PUT',
          headers: { ...headers, 'content-length': String(body.length) },
          body,
          signal: AbortSignal.timeout(120000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`S3 PUT failed (${res.status}): ${text.slice(0, 200)}`);
        }
        return { dest: `s3://${s3.bucket}/${key}` };
      },
    };
  }

  // 3. WEBDAV (Nextcloud, OwnCloud, Synology NAS, Hetzner Storage Box)
  if (type === 'webdav') {
    const dav = storageCfg?.webdav || {};
    const baseUrl = (dav.url || '').replace(/\/+$/, '');
    const prefix = (dav.prefix || '').replace(/^\/+|\/+$/g, '');
    const authHeader =
      dav.username || dav.password
        ? 'Basic ' + Buffer.from(`${dav.username || ''}:${dav.password || ''}`).toString('base64')
        : '';

    async function ensureDir(relDir) {
      const parts = relDir.split('/').filter(Boolean);
      let acc = '';
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        const url = `${baseUrl}/${encodeRfc3986Path(acc)}`;
        const headers = authHeader ? { Authorization: authHeader } : {};
        await fetch(url, { method: 'MKCOL', headers, signal: AbortSignal.timeout(10000) }).catch(() => {});
      }
    }

    return {
      type: 'webdav',
      label: baseUrl ? `${baseUrl}${prefix ? '/' + prefix : ''}` : 'webdav://(unset)',
      isAvailable() {
        return Boolean(baseUrl);
      },
      async testConnection() {
        if (!baseUrl) return { ok: false, message: 'WebDAV URL is required.' };
        try {
          const headers = { Depth: '0', ...(authHeader ? { Authorization: authHeader } : {}) };
          const res = await fetch(baseUrl, { method: 'PROPFIND', headers, signal: AbortSignal.timeout(10000) });
          if (res.status >= 200 && res.status < 300) {
            return { ok: true, message: `Connected to WebDAV endpoint (HTTP ${res.status}).` };
          }
          return { ok: false, message: `WebDAV PROPFIND failed (HTTP ${res.status} ${res.statusText}).` };
        } catch (err) {
          return { ok: false, message: `WebDAV connection error: ${err.message}` };
        }
      },
      async uploadFile(localPath, relRemotePath) {
        if (!baseUrl) throw new Error('WebDAV backend is not configured');
        const fullRel = prefix ? `${prefix}/${relRemotePath}` : relRemotePath;
        const dirPart = fullRel.split('/').slice(0, -1).join('/');
        if (dirPart) await ensureDir(dirPart);
        const body = fs.readFileSync(localPath);
        const url = `${baseUrl}/${encodeRfc3986Path(fullRel)}`;
        const headers = {
          'content-type': 'video/mp4',
          ...(authHeader ? { Authorization: authHeader } : {}),
        };
        const res = await fetch(url, { method: 'PUT', headers, body, signal: AbortSignal.timeout(120000) });
        if (!res.ok) throw new Error(`WebDAV PUT failed (${res.status} ${res.statusText})`);
        return { dest: url };
      },
    };
  }

  // 4. RCLONE (70+ cloud providers: Google Drive, Dropbox, B2, SFTP, Mega, GCS, Azure...)
  const rc = storageCfg?.rclone || {};
  const remote = (rc.remote || '').replace(/\/+$/, '');
  const bin = rc.bin || 'rclone';
  return {
    type: 'rclone',
    label: remote || 'rclone:(unset)',
    isAvailable() {
      return Boolean(remote);
    },
    async testConnection() {
      if (!remote) return { ok: false, message: 'rclone remote (e.g. gdrive:CameraBackups) is required.' };
      try {
        await runExecFile(bin, ['lsd', remote, '--max-depth', '1'], 15000);
        return { ok: true, message: `Connected to rclone remote "${remote}".` };
      } catch (err) {
        return { ok: false, message: `rclone check failed: ${err.message}` };
      }
    },
    async uploadFile(localPath, relRemotePath, maxMBps = 5) {
      if (!remote) throw new Error('rclone remote is not configured');
      const dest = `${remote}/${relRemotePath}`;
      const args = ['copyto', localPath, dest];
      if (maxMBps > 0) args.push('--bwlimit', `${maxMBps}M`);
      await runExecFile(bin, args, 180000);
      return { dest };
    },
  };
}
