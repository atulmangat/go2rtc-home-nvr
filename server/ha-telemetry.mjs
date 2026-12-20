/**
 * Lightweight Home Assistant telemetry bridge (zero npm dependencies).
 *
 * Two transports, either or both can be enabled:
 *   1. Webhook POSTs via the built-in global fetch() — e.g. a Home Assistant
 *      webhook automation or any HTTP endpoint that accepts JSON.
 *   2. A minimal MQTT 3.1.1 publish-only client implemented over node:net /
 *      node:tls — publishes with Home Assistant MQTT discovery config so
 *      sensors appear automatically.
 *
 * Telemetry exported:
 *   - Per-camera online/offline status
 *   - Daily unique web viewer host count (+ active now)
 *   - Invalid login / lockout alert counters and events
 */
import net from 'node:net';
import tls from 'node:tls';

// ---------- Minimal MQTT 3.1.1 publish client ----------

function encodeMqttString(str) {
  const buf = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function encodeVarint(value) {
  const bytes = [];
  let v = value;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    bytes.push(b);
  } while (v > 0);
  return Buffer.from(bytes);
}

function mqttPacket(type, flags, payload) {
  const header = Buffer.from([(type << 4) | flags]);
  return Buffer.concat([header, encodeVarint(payload.length), payload]);
}

function buildConnectPacket(clientId, username, password, keepAliveSec = 60) {
  const variable = Buffer.concat([
    encodeMqttString('MQTT'),
    Buffer.from([4, 0]),
    Buffer.alloc(2),
  ]);
  variable.writeUInt16BE(keepAliveSec, variable.length - 2);
  let flags = 0x02; // clean session
  const parts = [encodeMqttString(clientId)];
  if (username) {
    flags |= 0x80;
    parts.push(encodeMqttString(username));
    if (password) {
      flags |= 0x40;
      parts.push(encodeMqttString(password));
    }
  }
  variable[variable.length - 3] = flags;
  return mqttPacket(1, 0, Buffer.concat([variable, ...parts]));
}

function buildPublishPacket(topic, payload) {
  const variable = encodeMqttString(topic);
  return mqttPacket(3, 0, Buffer.concat([variable, Buffer.from(payload, 'utf8')]));
}

class MqttPublisher {
  constructor({ host, port = 1883, useTls = false, username = '', password = '', clientId }) {
    this.host = host;
    this.port = port;
    this.useTls = useTls;
    this.username = username;
    this.password = password;
    this.clientId = clientId || `nvr-${Math.random().toString(16).slice(2, 10)}`;
    this.socket = null;
    this.connected = false;
    this.queue = [];
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.stopped = false;
    this.connect();
  }

  connect() {
    if (this.stopped) return;
    const onConnect = () => {
      this.socket.write(buildConnectPacket(this.clientId, this.username, this.password));
    };
    const sock = this.useTls
      ? tls.connect({ host: this.host, port: this.port }, onConnect)
      : net.connect({ host: this.host, port: this.port }, onConnect);
    this.socket = sock;
    sock.setNoDelay(true);

    sock.on('data', (data) => {
      // CONNACK: type 2, remaining len 2, return code at byte 3 (0 = accepted)
      if (!this.connected && data.length >= 4 && (data[0] >> 4) === 2) {
        if (data[3] === 0) {
          this.connected = true;
          if (this.pingTimer) clearInterval(this.pingTimer);
          // Send MQTT PINGREQ every 45s (below keepAliveSec=60) so brokers do not drop idle connections
          this.pingTimer = setInterval(() => {
            if (this.connected && this.socket && !this.socket.destroyed) {
              try {
                this.socket.write(Buffer.from([0xc0, 0x00]));
              } catch {}
            }
          }, 45000);
          this.pingTimer.unref?.();
          if (typeof this.onReady === 'function') this.onReady();
          for (const [topic, payload] of this.queue.splice(0)) {
            this.publish(topic, payload);
          }
        } else {
          sock.destroy();
        }
      }
    });
    const onDown = () => {
      this.connected = false;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.stopped) return;
      if (!this.reconnectTimer) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, 15000);
      }
    };
    sock.on('error', () => {});
    sock.on('close', onDown);
  }

  publish(topic, payload) {
    if (this.stopped) return;
    if (!this.connected || !this.socket || this.socket.destroyed) {
      if (this.queue.length < 500) this.queue.push([topic, payload]);
      return;
    }
    try {
      this.socket.write(buildPublishPacket(topic, String(payload)));
    } catch {}
  }

  stop() {
    this.stopped = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }
}

// ---------- Webhook transport ----------

async function postWebhook(url, body, headers = {}) {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

// ---------- Telemetry coordinator ----------

export function createHaTelemetry(rawCfg, log = console.log) {
  const cfg = rawCfg || {};
  const enabled = cfg.enabled === true;
  const prefix = (cfg.topicPrefix || 'nvr').replace(/\/+$/, '');
  const deviceName = cfg.deviceName || 'go2rtc NVR';
  const deviceId = (cfg.deviceId || 'go2rtc_nvr').replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase();
  const intervalMs = Math.max(10000, Number(cfg.intervalSec || 60) * 1000);
  const webhookUrl = typeof cfg.webhookUrl === 'string' ? cfg.webhookUrl.trim() : '';
  const webhookHeaders = cfg.webhookHeaders && typeof cfg.webhookHeaders === 'object' ? cfg.webhookHeaders : {};
  const mqttCfg = cfg.mqtt && typeof cfg.mqtt === 'object' ? cfg.mqtt : {};
  const mqttEnabled = Boolean(mqttCfg.host);

  let mqtt = null;
  let timer = null;
  let getState = () => ({});
  const cameraStatus = new Map(); // cam -> 'online' | 'offline'
  let discoverySent = false;
  const lastPublished = new Map(); // topic -> payload (dedupe)

  function topicFor(kind, name) {
    return `${prefix}/${deviceId}/${kind}/${name}`;
  }

  function publish(topic, payload, { force = false } = {}) {
    const str = String(payload);
    if (!force && lastPublished.get(topic) === str) return;
    lastPublished.set(topic, str);
    if (mqtt) mqtt.publish(topic, str);
    if (webhookUrl) {
      postWebhook(webhookUrl, { topic, payload: str, at: new Date().toISOString() }, webhookHeaders);
    }
  }

  function sendDiscovery(cameras) {
    if (!mqtt || discoverySent) return;
    const device = { identifiers: [deviceId], name: deviceName, manufacturer: 'go2rtc-home-nvr' };
    const sensors = [
      ...cameras.map((cam) => {
        const objId = `${deviceId}_${cam.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase()}`;
        return {
          objId,
          config: {
            name: `${deviceName} ${cam}`,
            uniq_id: objId,
            dev: device,
            stat_t: topicFor('camera', cam),
            dev_cla: 'connectivity',
            pl_on: 'online',
            pl_off: 'offline',
            avty_t: topicFor('bridge', 'state'),
          },
          type: 'binary_sensor',
        };
      }),
      {
        objId: `${deviceId}_web_viewers_today`,
        config: {
          name: `${deviceName} Web Viewers Today`,
          uniq_id: `${deviceId}_web_viewers_today`,
          dev: device,
          stat_t: topicFor('stats', 'web_viewers_today'),
          avty_t: topicFor('bridge', 'state'),
          icon: 'mdi:account-eye',
        },
        type: 'sensor',
      },
      {
        objId: `${deviceId}_invalid_logins_today`,
        config: {
          name: `${deviceName} Invalid Logins Today`,
          uniq_id: `${deviceId}_invalid_logins_today`,
          dev: device,
          stat_t: topicFor('stats', 'invalid_logins_today'),
          avty_t: topicFor('bridge', 'state'),
          icon: 'mdi:shield-alert',
        },
        type: 'sensor',
      },
    ];
    for (const s of sensors) {
      mqtt.publish(`homeassistant/${s.type}/${s.objId}/config`, JSON.stringify(s.config));
    }
    discoverySent = true;
  }

  function publishAll() {
    const state = getState() || {};
    const cameras = Array.isArray(state.cameras) ? state.cameras : [];
    if (mqtt && mqtt.connected) sendDiscovery(cameras.map((c) => c.name));

    for (const cam of cameras) {
      const prev = cameraStatus.get(cam.name);
      const now = cam.online ? 'online' : 'offline';
      if (prev !== now) {
        cameraStatus.set(cam.name, now);
        publish(topicFor('camera', cam.name), now, { force: true });
        log(`[ha-telemetry] camera "${cam.name}" ${now}`);
      } else {
        publish(topicFor('camera', cam.name), now);
      }
    }

    publish(topicFor('stats', 'web_viewers_today'), String(state.uniqueToday ?? 0));
    publish(topicFor('stats', 'web_viewers_active'), String(state.activeNow ?? 0));
    publish(topicFor('stats', 'invalid_logins_today'), String(state.invalidToday ?? 0));
    publish(topicFor('stats', 'lockouts_today'), String(state.blockedToday ?? 0));
    publish(topicFor('bridge', 'state'), 'online');
  }

  return {
    enabled,
    setStateProvider(fn) {
      getState = fn;
    },
    start() {
      if (!enabled) return;
      if (!webhookUrl && !mqttEnabled) {
        log('[ha-telemetry] enabled but no webhookUrl or mqtt.host configured — telemetry disabled');
        return;
      }
      if (mqttEnabled) {
        mqtt = new MqttPublisher({
          host: mqttCfg.host,
          port: Number(mqttCfg.port || (mqttCfg.tls ? 8883 : 1883)),
          useTls: mqttCfg.tls === true,
          username: mqttCfg.username || '',
          password: mqttCfg.password || '',
        });
        mqtt.onReady = () => {
          discoverySent = false;
          publishAll();
        };
        mqtt.publish(topicFor('bridge', 'state'), 'online');
      }
      timer = setInterval(() => {
        try {
          publishAll();
        } catch {}
      }, intervalMs);
      timer.unref?.();
      publishAll();
      log(`[ha-telemetry] started (webhook=${webhookUrl ? 'yes' : 'no'}, mqtt=${mqttEnabled ? `${mqttCfg.host}` : 'no'}, every ${intervalMs / 1000}s)`);
    },
    // Event-driven alert for invalid login / lockout
    notifyAuthEvent({ invalidToday = 0, blockedToday = 0, newlyLocked = false } = {}) {
      if (!enabled) return;
      publish(topicFor('stats', 'invalid_logins_today'), String(invalidToday), { force: true });
      publish(topicFor('stats', 'lockouts_today'), String(blockedToday), { force: true });
      if (newlyLocked) {
        publish(topicFor('event', 'lockout'), `lockout at ${new Date().toISOString()}`, { force: true });
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      if (mqtt) {
        mqtt.publish(topicFor('bridge', 'state'), 'offline');
        mqtt.stop();
      }
    },
  };
}
