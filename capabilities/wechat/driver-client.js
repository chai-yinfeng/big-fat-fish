import http from 'node:http';
import path from 'node:path';

const fail = code => Object.assign(new Error(code), { code });
/** Driver states (DRIVER-API.md `GET /state`). */
export const DRIVER_STATES = ['LOGGED_IN', 'QR_SHOWN', 'CONFIRM_ON_PHONE', 'BANNER', 'POPUP', 'NO_WINDOW', 'UNKNOWN'];
export const SEND_STATUSES = ['sent', 'failed', 'unknown'];
/** Longest long poll the driver takes (seconds). */
export const MAX_WAIT_S = 30;
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** How long one /send call may take: the driver answers within about 90 s (then `unknown` with reason `in_progress`
 * when it is still watching the bubble). */
export const SEND_TIMEOUT_MS = 120000;

/** The bridge's side of the screen driver (DRIVER-API.md): HTTP/1.1 + JSON on a Unix socket. Only these four calls;
 * any answer that is not 200 with a JSON body is an error (DRIVER_UNAVAILABLE). */
export class DriverClient {
  #socketPath;
  constructor({ socketPath }) {
    if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath)) throw fail('WECHAT_DRIVER_CONFIG');
    this.#socketPath = socketPath;
  }
  #request(method, route, body, timeoutMs) {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolve(value); };
      const req = http.request({ socketPath: this.#socketPath, path: route, method, agent: false, headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {} }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => { size += chunk.length; if (size > MAX_RESPONSE_BYTES) { finish(fail('DRIVER_RESPONSE_LIMIT')); res.destroy(); } else chunks.push(chunk); });
        res.on('error', () => finish(fail('DRIVER_UNAVAILABLE')));
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(fail('DRIVER_UNAVAILABLE'));
          try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(fail('DRIVER_RESPONSE_INVALID')); }
        });
      });
      const timer = setTimeout(() => { finish(fail('DRIVER_TIMEOUT')); req.destroy(); }, timeoutMs);
      req.on('error', () => finish(fail('DRIVER_UNAVAILABLE')));
      req.end(payload);
    });
  }
  /** -> { state, since, lastEventSeq, groups } (checked). `groups`: the driver's list of groups it has read since it
   * started (objects only, at most 200; each entry is checked by the bridge); [] when it sends none. */
  async state() {
    const value = await this.#request('GET', '/state', undefined, 10000);
    if (!DRIVER_STATES.includes(value?.state) || !Number.isSafeInteger(value.lastEventSeq) || value.lastEventSeq < 0) throw fail('DRIVER_RESPONSE_INVALID');
    const groups = Array.isArray(value.groups) ? value.groups.filter(row => row && typeof row === 'object' && !Array.isArray(row)).slice(0, 200) : [];
    return { state: value.state, since: typeof value.since === 'string' ? value.since : null, lastEventSeq: value.lastEventSeq, groups };
  }
  /** -> { events: [raw event], lastEventSeq }. Events are checked one by one by the bridge (source.js). */
  async events({ after, wait = 0 }) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_S) throw fail('DRIVER_REQUEST_INVALID');
    const value = await this.#request('GET', `/events?after=${after}&wait=${wait}`, undefined, (wait + 10) * 1000);
    if (!Array.isArray(value?.events) || value.events.length > 1000 || !Number.isSafeInteger(value.lastEventSeq) || value.lastEventSeq < 0) throw fail('DRIVER_RESPONSE_INVALID');
    return { events: value.events, lastEventSeq: value.lastEventSeq };
  }
  /** -> { sendId, status, reason? }. Throws when there is no usable answer: the caller counts that as `unknown`.
   * checkNewer: the driver reads the chat first and sends nothing when the person said more (`newer_messages`). */
  async send({ account, text, sendId, checkNewer = false }) {
    const value = await this.#request('POST', '/send', { account, text, sendId, ...(checkNewer ? { checkNewer: true } : {}) }, SEND_TIMEOUT_MS);
    if (value?.sendId !== sendId || !SEND_STATUSES.includes(value.status)) throw fail('DRIVER_RESPONSE_INVALID');
    return { sendId, status: value.status, ...(typeof value.reason === 'string' && /^[a-z_]{1,32}$/.test(value.reason) ? { reason: value.reason } : {}) };
  }
  /** -> { ok, version }. */
  async health() {
    const value = await this.#request('GET', '/health', undefined, 5000);
    if (value?.ok !== true) throw fail('DRIVER_RESPONSE_INVALID');
    return { ok: true, version: typeof value.version === 'string' ? value.version.slice(0, 64) : null };
  }
}
