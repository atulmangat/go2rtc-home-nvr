/**
 * Minimal ONVIF PTZ client (ContinuousMove / Stop) using only Node built-ins.
 *
 * Zero npm dependencies by design (see CONTRIBUTING.md): SOAP envelopes are
 * built as strings, responses are parsed with small targeted regexes, and
 * transport is the global `fetch` from Node 20.
 *
 * Scope and safety notes:
 * - The client only ever talks to a camera host/port derived server-side
 *   from a go2rtc producer URL (see resolveOnvifTarget). Callers must never
 *   let a request supply an arbitrary host (SSRF) or credentials.
 * - Credentials from producer URLs are used for WS-Security / HTTP Basic
 *   auth here and are never included in returned values or error messages.
 * - Discovery (GetCapabilities + GetProfiles) is cached per host:port so a
 *   pan/tilt tap only pays for ContinuousMove + Stop after the first tap.
 */
import crypto from 'node:crypto';

export const ONVIF_PTZ_MOVE_MS = 700;
export const ONVIF_DEFAULT_PORT = 80;
const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const PAN_TILT_SPACE = 'http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace';

const discoveryCache = new Map(); // host:port -> { mediaUrl, ptzUrl, profileToken, at }

export class OnvifError extends Error {
  constructor(message, { status = null, fault = null } = {}) {
    super(message);
    this.name = 'OnvifError';
    this.status = status;
    this.fault = fault;
  }
}

export function clearOnvifDiscoveryCache() {
  discoveryCache.clear();
}

export function xmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function formatNumber(value) {
  return String(Number(Number(value).toFixed(3)));
}

function clampSpeed(speed) {
  if (speed === null || speed === undefined || speed === '') return 0.5;
  const n = Number(speed);
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0.1, n));
}

/** ONVIF velocity for a UI direction. In PositionGenericSpace +x is right, +y is up. */
export function ptzVelocityFor(dir, speed = 0.5) {
  const s = clampSpeed(speed);
  switch (dir) {
    case 'up': return { x: 0, y: s, z: 0 };
    case 'down': return { x: 0, y: -s, z: 0 };
    case 'left': return { x: -s, y: 0, z: 0 };
    case 'right': return { x: s, y: 0, z: 0 };
    default: return null;
  }
}

function wsSecurityHeader(username, password) {
  if (!username) return '';
  const nonceRaw = crypto.randomBytes(16);
  const created = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  // WS-Security PasswordDigest: Base64(SHA1(nonceRaw || Created || password))
  const digest = crypto
    .createHash('sha1')
    .update(Buffer.concat([nonceRaw, Buffer.from(created + String(password || ''), 'utf8')]))
    .digest('base64');
  return (
    '<wsse:Security s:mustUnderstand="1">' +
    '<wsse:UsernameToken wsu:Id="UsernameToken-1">' +
    `<wsse:Username>${xmlEscape(username)}</wsse:Username>` +
    '<wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-soap-message-security-1.0#PasswordDigest">' +
    `${digest}</wsse:Password>` +
    '<wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-soap-message-security-1.0#Base64Binary">' +
    `${nonceRaw.toString('base64')}</wsse:Nonce>` +
    `<wsu:Created>${created}</wsu:Created>` +
    '</wsse:UsernameToken></wsse:Security>'
  );
}

/** Wrap a SOAP body fragment in an envelope, adding WS-Security auth when credentials exist. */
export function buildSoapEnvelope(bodyXml, { username = '', password = '' } = {}) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"' +
    ' xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-soap-message-security-1.0"' +
    ' xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-soap-message-security-1.0/utility"' +
    ' xmlns:tds="http://www.onvif.org/ver10/device/wsdl"' +
    ' xmlns:trt="http://www.onvif.org/ver10/media/wsdl"' +
    ' xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"' +
    ' xmlns:tt="http://www.onvif.org/ver10/schema">' +
    `<s:Header>${wsSecurityHeader(username, password)}</s:Header>` +
    `<s:Body>${bodyXml}</s:Body></s:Envelope>`
  );
}

export function buildGetCapabilitiesBody() {
  return '<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>';
}

export function buildGetProfilesBody() {
  return '<trt:GetProfiles/>';
}

export function buildContinuousMoveBody(profileToken, velocity, timeout = 'PT1S') {
  return (
    '<tptz:ContinuousMove>' +
    `<tptz:ProfileToken>${xmlEscape(profileToken)}</tptz:ProfileToken>` +
    '<tptz:Velocity>' +
    `<tt:PanTilt x="${formatNumber(velocity.x)}" y="${formatNumber(velocity.y)}" space="${PAN_TILT_SPACE}"/>` +
    `<tt:Zoom x="${formatNumber(velocity.z || 0)}"/>` +
    '</tptz:Velocity>' +
    `<tptz:Timeout>${xmlEscape(timeout)}</tptz:Timeout>` +
    '</tptz:ContinuousMove>'
  );
}

export function buildStopBody(profileToken) {
  return (
    '<tptz:Stop>' +
    `<tptz:ProfileToken>${xmlEscape(profileToken)}</tptz:ProfileToken>` +
    '<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom>' +
    '</tptz:Stop>'
  );
}

/** Extract a SOAP fault ({code, message}) or return null. Handles SOAP 1.1/1.2 spellings. */
export function parseSoapFault(xml) {
  const text = String(xml || '');
  if (!/<(?:[A-Za-z0-9_]+:)?Fault[\s>]/.test(text)) return null;
  const pick = (re) => {
    const m = text.match(re);
    return m ? decodeXmlEntities(m[1]).trim().slice(0, 200) : '';
  };
  const message =
    pick(/<(?:[A-Za-z0-9_]+:)?faultstring[^>]*>([^<]*)</i) ||
    pick(/<(?:[A-Za-z0-9_]+:)?Text[^>]*>([^<]*)</i) ||
    pick(/<(?:[A-Za-z0-9_]+:)?Value[^>]*>([^<]*)</i);
  const code =
    pick(/<(?:[A-Za-z0-9_]+:)?faultcode[^>]*>([^<]*)</i) ||
    pick(/<(?:[A-Za-z0-9_]+:)?Code[^>]*>[\s\S]*?<(?:[A-Za-z0-9_]+:)?Value[^>]*>([^<]*)</i);
  return { code, message: message || 'SOAP fault' };
}

/** Map service local-name (Media, PTZ, Device, ...) -> XAddr from a GetCapabilities response. */
export function parseServiceXAddrs(xml) {
  const out = {};
  const re = /<(?:[A-Za-z0-9_]+:)?([A-Za-z]+)(?:\s[^>]*)?>\s*<(?:[A-Za-z0-9_]+:)?XAddr>([^<]+)<\//g;
  let m;
  while ((m = re.exec(String(xml || ''))) !== null) {
    const name = m[1];
    const xaddr = decodeXmlEntities(m[2]).trim();
    if (xaddr && !(name in out)) out[name] = xaddr;
  }
  if (!out.PTZ) {
    const anyPtz = decodeXmlEntities(
      (String(xml || '').match(/<(?:[A-Za-z0-9_]+:)?XAddr>([^<]*ptz[^<]*)<\//i) || [])[1] || ''
    ).trim();
    if (anyPtz) out.PTZ = anyPtz;
  }
  return out;
}

/** Media profiles from a GetProfiles response: [{token, hasPtz}]. */
export function parseMediaProfiles(xml) {
  const text = String(xml || '');
  const profiles = [];
  const re = /<(?:[A-Za-z0-9_]+:)?Profiles\b[^>]*\btoken="([^"]+)"[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?Profiles>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    profiles.push({ token: decodeXmlEntities(m[1]), hasPtz: /PTZConfiguration/.test(m[2]) });
  }
  return profiles;
}

/**
 * Pick the profile to move. Preference: a PTZ-capable profile matching the
 * configured hint (go2rtc `onvif://...?subtype=<token>`), then any PTZ-capable
 * profile, then the hint, then the first profile.
 */
export function selectProfileToken(profiles, hint = '') {
  if (!Array.isArray(profiles) || profiles.length === 0) return '';
  const byHint = hint ? profiles.find((p) => p.token === hint) : undefined;
  if (byHint?.hasPtz) return byHint.token;
  const firstPtz = profiles.find((p) => p.hasPtz);
  if (firstPtz) return firstPtz.token;
  if (byHint) return byHint.token;
  return profiles[0].token;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value || '');
  } catch {
    return value || '';
  }
}

/**
 * Classify a go2rtc producer URL for PTZ dispatch.
 * Returns 'xiaomi', 'onvif' (direct ONVIF, including rtsp:// sources whose
 * camera host also serves ONVIF), or null when PTZ is not expected to work.
 */
export function classifyProducerUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let scheme;
  try {
    scheme = new URL(rawUrl).protocol.replace(/:$/, '').toLowerCase();
  } catch {
    const m = rawUrl.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//);
    scheme = m ? m[1].toLowerCase() : '';
  }
  if (scheme === 'xiaomi') return 'xiaomi';
  if (scheme === 'onvif' || scheme === 'rtsp' || scheme === 'rtsps' || scheme === 'http' || scheme === 'https') {
    return 'onvif';
  }
  return null;
}

/** First classified producer wins; false when no producer can PTZ. Never returns URLs. */
export function classifyProducers(producers) {
  if (!Array.isArray(producers)) return false;
  for (const p of producers) {
    const kind = classifyProducerUrl(p && typeof p === 'object' ? p.url : p);
    if (kind) return kind;
    // Active go2rtc producers omit `url` and expose `format_name` instead (e.g. 'xiaomi/miss', 'rtsp')
    const fmt = p && typeof p === 'object' && typeof p.format_name === 'string' ? p.format_name.toLowerCase() : '';
    if (fmt.startsWith('xiaomi')) return 'xiaomi';
    if (fmt === 'rtsp' || fmt === 'onvif') return 'onvif';
  }
  return false;
}

function hostForUrl(host) {
  const bare = String(host || '').replace(/^\[|\]$/g, '');
  return bare.includes(':') ? `[${bare}]` : bare;
}

/**
 * Derive an ONVIF target from a go2rtc producer URL, or null for non-ONVIF
 * sources (e.g. xiaomi:// has no IP host). Credentials stay server-side.
 * `onvifPort` overrides the derived port (env ONVIF_PORT); for rtsp://
 * sources ONVIF normally lives on port 80, not the RTSP port.
 */
export function resolveOnvifTarget(rawUrl, { onvifPort = null } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (scheme === 'xiaomi') return null;
  if (!['onvif', 'rtsp', 'rtsps', 'http', 'https'].includes(scheme)) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return null;

  const envPort = Number(onvifPort || process.env.ONVIF_PORT || '');
  const urlPort = url.port ? Number(url.port) : null;
  let port;
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    port = envPort;
  } else if (scheme === 'onvif') {
    port = urlPort || ONVIF_DEFAULT_PORT;
  } else if (scheme === 'http' || scheme === 'https') {
    port = urlPort || (scheme === 'https' ? 443 : ONVIF_DEFAULT_PORT);
  } else {
    port = ONVIF_DEFAULT_PORT;
  }

  const profileHint =
    scheme === 'onvif'
      ? url.searchParams.get('subtype') || url.searchParams.get('profile') || ''
      : '';

  return {
    scheme,
    host,
    port,
    username: safeDecode(url.username),
    password: safeDecode(url.password),
    profileHint,
    deviceServiceUrl: `http://${hostForUrl(host)}:${port}/onvif/device_service`,
  };
}

function timeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('ONVIF request timeout')), timeoutMs).unref?.();
  return controller.signal;
}

/** One SOAP round trip. Throws OnvifError with a credential-free message. */
export async function onvifSoapRequest(serviceUrl, bodyXml, target, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  const headers = {
    'Content-Type': 'text/xml; charset=utf-8',
    Accept: 'text/xml, application/soap+xml',
  };
  if (target?.username) {
    const basic = Buffer.from(`${target.username}:${target.password || ''}`, 'utf8').toString('base64');
    headers.Authorization = `Basic ${basic}`;
  }
  let response;
  try {
    response = await fetchImpl(serviceUrl, {
      method: 'POST',
      headers,
      body: buildSoapEnvelope(bodyXml, target || {}),
      signal: timeoutSignal(timeoutMs),
    });
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new OnvifError(timedOut ? 'ONVIF request timed out' : 'ONVIF request failed');
  }
  const text = (await response.text().catch(() => '')).slice(0, 262144);
  const fault = parseSoapFault(text);
  if (fault) {
    throw new OnvifError(`ONVIF fault: ${fault.message}`, { status: response.status, fault });
  }
  if (!response.ok) {
    throw new OnvifError(`ONVIF HTTP ${response.status}`, { status: response.status });
  }
  return text;
}

function serviceUrlFromXAddr(xaddr, target) {
  try {
    const url = new URL(xaddr);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const expectedHost = hostForUrl(target.host).replace(/^\[|\]$/g, '').toLowerCase();
    const gotHost = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    // Pin discovered XAddr to the configured camera host so a misconfigured/compromised
    // camera cannot redirect Basic auth credentials to another host on the LAN.
    if (!gotHost || gotHost === '0.0.0.0' || gotHost !== expectedHost) {
      url.hostname = hostForUrl(target.host).replace(/^\[|\]$/g, '');
      url.port = String(target.port);
      url.protocol = 'http:';
    }
    return url.toString();
  } catch {
    return null;
  }
}

async function discoverServices(target, opts) {
  const cacheKey = `${target.host}:${target.port}`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) {
    return { ...cached, fromCache: true };
  }

  const hostUrl = `http://${hostForUrl(target.host)}:${target.port}`;
  let mediaUrl = `${hostUrl}/onvif/Media`;
  let ptzUrl = `${hostUrl}/onvif/PTZ`;

  try {
    const capsXml = await onvifSoapRequest(target.deviceServiceUrl, buildGetCapabilitiesBody(), target, opts);
    const xaddrs = parseServiceXAddrs(capsXml);
    if (xaddrs.Media) mediaUrl = serviceUrlFromXAddr(xaddrs.Media, target) || mediaUrl;
    if (xaddrs.PTZ) ptzUrl = serviceUrlFromXAddr(xaddrs.PTZ, target) || ptzUrl;
  } catch {
    // Fall through to conventional service paths; GetProfiles below is the real gate.
  }

  const profilesXml = await onvifSoapRequest(mediaUrl, buildGetProfilesBody(), target, opts);
  const profiles = parseMediaProfiles(profilesXml);
  const profileToken = selectProfileToken(profiles, target.profileHint);
  if (!profileToken) {
    throw new OnvifError('ONVIF camera returned no media profiles');
  }

  const discovered = { mediaUrl, ptzUrl, profileToken, at: Date.now(), fromCache: false };
  discoveryCache.set(cacheKey, discovered);
  return discovered;
}

function moveTimeout(durationMs) {
  const seconds = Math.max(1, durationMs / 1000 + 0.3);
  return `PT${Number(seconds.toFixed(1))}S`;
}

/**
 * Pan/tilt `target` (from resolveOnvifTarget) in `dir` for about
 * `durationMs`, then Stop. The ContinuousMove carries a Timeout slightly
 * longer than the move so a failed Stop cannot run away forever.
 * Throws OnvifError with a credential-free message on camera/network errors.
 */
export async function moveOnvifPtz(target, dir, { speed, durationMs = ONVIF_PTZ_MOVE_MS, ...opts } = {}) {
  if (!target || !target.deviceServiceUrl) {
    throw new OnvifError('ONVIF target is not available for this camera');
  }
  const velocity = ptzVelocityFor(dir, speed);
  if (!velocity) throw new OnvifError('Invalid PTZ direction');
  const dur = Math.max(100, Math.min(5000, Number(durationMs) || ONVIF_PTZ_MOVE_MS));
  const moveBodyFor = (token) => buildContinuousMoveBody(token, velocity, moveTimeout(dur));

  const attemptMove = async (discovered) => {
    let usedUrl = discovered.ptzUrl;
    try {
      await onvifSoapRequest(usedUrl, moveBodyFor(discovered.profileToken), target, opts);
    } catch (err) {
      // Some cameras (commonly Reolink) only expose PTZ operations on the
      // media service endpoint returned by GetCapabilities.
      if (discovered.mediaUrl && discovered.mediaUrl !== usedUrl) {
        usedUrl = discovered.mediaUrl;
        await onvifSoapRequest(usedUrl, moveBodyFor(discovered.profileToken), target, opts);
      } else {
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, dur));
    try {
      await onvifSoapRequest(usedUrl, buildStopBody(discovered.profileToken), target, opts);
    } catch {
      // The ContinuousMove Timeout above still stops the motor; a failed
      // Stop after a successful move should not fail the whole tap.
    }
    return { profileToken: discovered.profileToken };
  };

  const first = await discoverServices(target, opts);
  try {
    return await attemptMove(first);
  } catch (err) {
    if (!first.fromCache) throw err;
    // Stale cached endpoints/tokens are the usual cause; rediscover once.
    discoveryCache.delete(`${target.host}:${target.port}`);
    const fresh = await discoverServices(target, opts);
    return attemptMove(fresh);
  }
}
