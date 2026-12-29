import http from 'node:http';
import path from 'node:path';

const fail = code => Object.assign(new Error(code), { code });
/** Driver states (DRIVER-API.md `GET /state`). */
export const DRIVER_STATES = ['LOGGED_IN', 'QR_SHOWN', 'CONFIRM_ON_PHONE', 'BANNER', 'POPUP', 'NO_WINDOW', 'UNKNOWN'];
export const SEND_STATUSES = ['sent', 'failed', 'unknown'];
/** The driver's version (screen/config.py VERSION, `GET /health`) this release was made with. The driver is in an image
 * of its own, so an older one may be running (deploy/wechat/prepare.test.mjs keeps the three in step). */
export const DRIVER_VERSION = '0.6.0';
/** Longest long poll the driver takes (seconds). */
export const MAX_WAIT_S = 30;
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** Largest thumbnail or file GET /media may answer (a crop of the chat area is far smaller, a file at most 8 MiB). */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const MEDIA_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
/** How long one /send call may take: the driver answers within about 90 s (then `unknown` with reason `in_progress`
 * when it is still watching the bubble). */
export const SEND_TIMEOUT_MS = 120000;

/** What POST /send-file takes (screen/outfile.py EXTENSIONS, screen/files.py MAX_BYTES). */
export const SEND_FILE = Object.freeze({ extensions: Object.freeze(['txt', 'md', 'csv', 'pdf', 'docx', 'xlsx', 'pptx']), maxBytes: 8 * 1024 * 1024 });

/** The bridge's side of the screen driver (DRIVER-API.md): HTTP/1.1 + JSON on a Unix socket. Only these calls; any
 * answer that is not 200 with a JSON body is an error (DRIVER_UNAVAILABLE), except GET /media (a picture, a file's bytes, or
 * 404). */
export class DriverClient {
  #socketPath;
  constructor({ socketPath }) {
    if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath)) throw fail('WECHAT_DRIVER_CONFIG');
    this.#socketPath = socketPath;
  }
  #request(method, route, body, timeoutMs, { media = null, signal, missing } = {}) {
    const limit = media ? MAX_MEDIA_BYTES : MAX_RESPONSE_BYTES;
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(fail('DRIVER_ABORTED'));
      let settled = false;
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); if (error) reject(error); else resolve(value); };
      const req = http.request({ socketPath: this.#socketPath, path: route, method, agent: false, headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {} }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => { size += chunk.length; if (size > limit) { finish(fail('DRIVER_RESPONSE_LIMIT')); res.destroy(); } else chunks.push(chunk); });
        res.on('error', () => finish(fail('DRIVER_UNAVAILABLE')));
        res.on('end', () => {
          if (media) {
            if (res.statusCode === 404) return finish(null, null);
            const data = Buffer.concat(chunks);
            if (res.statusCode !== 200) return finish(fail('DRIVER_UNAVAILABLE'));
            if (media === 'png' && (!String(res.headers['content-type'] ?? '').startsWith('image/png') || !data.subarray(0, 8).equals(PNG_SIGNATURE))) return finish(fail('DRIVER_RESPONSE_INVALID'));
            if (media === 'picture' && ![PNG_SIGNATURE, JPEG_SIGNATURE].some(signature => data.subarray(0, signature.length).equals(signature))) return finish(fail('DRIVER_RESPONSE_INVALID'));
            return finish(null, data);
          }
          if (res.statusCode === 404 && missing) return finish(null, missing);
          if (res.statusCode !== 200) return finish(fail('DRIVER_UNAVAILABLE'));
          try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(fail('DRIVER_RESPONSE_INVALID')); }
        });
      });
      const timer = setTimeout(() => { finish(fail('DRIVER_TIMEOUT')); req.destroy(); }, timeoutMs);
      const abort = () => { finish(fail('DRIVER_ABORTED')); req.destroy(); };
      signal?.addEventListener('abort', abort);
      req.on('error', () => finish(fail('DRIVER_UNAVAILABLE')));
      req.end(payload);
    });
  }
  /** signal (here and in `events`): aborting it ends the call at once with DRIVER_ABORTED.
   * -> { state, since, lastEventSeq, groups } (checked). `groups`: the driver's list of groups it has read since it
   * started (objects only, at most 200; each entry is checked by the bridge); [] when it sends none. */
  async state({ signal } = {}) {
    const value = await this.#request('GET', '/state', undefined, 10000, { signal });
    if (!DRIVER_STATES.includes(value?.state) || !Number.isSafeInteger(value.lastEventSeq) || value.lastEventSeq < 0) throw fail('DRIVER_RESPONSE_INVALID');
    const groups = Array.isArray(value.groups) ? value.groups.filter(row => row && typeof row === 'object' && !Array.isArray(row)).slice(0, 200) : [];
    return { state: value.state, since: typeof value.since === 'string' ? value.since : null, lastEventSeq: value.lastEventSeq, groups };
  }
  /** -> { events: [raw event], lastEventSeq }. Events are checked one by one by the bridge (source.js). */
  async events({ after, wait = 0, signal }) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_S) throw fail('DRIVER_REQUEST_INVALID');
    const value = await this.#request('GET', `/events?after=${after}&wait=${wait}`, undefined, (wait + 10) * 1000, { signal });
    if (!Array.isArray(value?.events) || value.events.length > 1000 || !Number.isSafeInteger(value.lastEventSeq) || value.lastEventSeq < 0) throw fail('DRIVER_RESPONSE_INVALID');
    return { events: value.events, lastEventSeq: value.lastEventSeq };
  }
  /** -> { sendId, status, reason? }. Throws when there is no usable answer: the caller counts that as `unknown`.
   * checkNewer: the driver reads the chat first and sends nothing when the person said more (`newer_messages`). */
  async send({ account, text, sendId, checkNewer = false }) {
    return this.#sent(sendId, await this.#request('POST', '/send', { account, text, sendId, ...(checkNewer ? { checkNewer: true } : {}) }, SEND_TIMEOUT_MS));
  }
  /** One file (`data`: Buffer), answered as `send`, `in_progress` included. Ask `health().files` first: a driver without
   * it does not know the call (`failed` with reason `unsupported`, the screen untouched). A file outside SEND_FILE throws
   * DRIVER_REQUEST_INVALID before anything is asked. */
  async sendFile({ account, name, data, sendId, checkNewer = false }) {
    if (typeof name !== 'string' || !SEND_FILE.extensions.includes(name.split('.').at(-1).trim().toLowerCase()) || !Buffer.isBuffer(data) || !data.length || data.length > SEND_FILE.maxBytes) throw fail('DRIVER_REQUEST_INVALID');
    return this.#sent(sendId, await this.#request('POST', '/send-file', { account, name, data: data.toString('base64'), sendId, ...(checkNewer ? { checkNewer: true } : {}) }, SEND_TIMEOUT_MS,
      { missing: { sendId, status: 'failed', reason: 'unsupported' } }));
  }
  #sent(sendId, value) {
    if (value?.sendId !== sendId || !SEND_STATUSES.includes(value.status)) throw fail('DRIVER_RESPONSE_INVALID');
    return { sendId, status: value.status, ...(typeof value.reason === 'string' && /^[a-z_]{1,32}$/.test(value.reason) ? { reason: value.reason } : {}) };
  }
  /** -> the PNG (Buffer) of an `image` or `sticker` event's `mediaId`, or null when the driver no longer has it (taken
   * already: each is answered once; older than 10 minutes; or never known). */
  async media(mediaId) { return this.#media(mediaId, 'png'); }
  /** -> the PNG or JPEG (Buffer) of an `image` event's `opened.mediaId`, or null as above. */
  async picture(mediaId) { return this.#media(mediaId, 'picture'); }
  /** -> the bytes (Buffer) of a file card's `mediaId`, whatever they are, or null as above. */
  async file(mediaId) { return this.#media(mediaId, 'file'); }
  async #media(mediaId, media) {
    if (typeof mediaId !== 'string' || !MEDIA_ID.test(mediaId)) throw fail('DRIVER_REQUEST_INVALID');
    return this.#request('GET', `/media/${mediaId}`, undefined, 10000, { media });
  }
  /** -> { ok, version, files }. `files`: this driver can send files (sendFile); false when it does not say so. */
  async health() {
    const value = await this.#request('GET', '/health', undefined, 5000);
    if (value?.ok !== true) throw fail('DRIVER_RESPONSE_INVALID');
    return { ok: true, version: typeof value.version === 'string' ? value.version.slice(0, 64) : null, files: value.files === true };
  }
}
