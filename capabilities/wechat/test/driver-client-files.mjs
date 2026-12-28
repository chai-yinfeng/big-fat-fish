// The bridge's driver client with file sending (DRIVER-API.md `POST /send-file`, driver 0.5.0), for the tests of what the
// bridge does with it (fixture.mjs, deploy/staging/scenarios.test.mjs) while ../driver-client.js has no `sendFile` of its
// own; once it has, this is that client as it is. To be removed, with what names it, when driver 0.5.0's client is in.
import http from 'node:http';
import { DriverClient as Client } from '../driver-client.js';

export * from '../driver-client.js';
export const DriverClient = Client.prototype.sendFile ? Client : class extends Client {
  #socketPath;
  constructor(options) { super(options); this.#socketPath = options.socketPath; }
  #ask(method, route, body) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ socketPath: this.#socketPath, path: route, method, agent: false, headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
        res.on('end', () => { try { resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
      });
      req.on('error', reject); req.end(payload);
    });
  }
  async state(options) { const value = await super.state(options); return { ...value, ...((await this.#ask('GET', '/state')).value.files === true ? { files: true } : {}) }; }
  async sendFile({ account, name, data, sendId, checkNewer = false }) {
    if (!/\.(?:txt|md|csv|pdf|docx|xlsx|pptx)$/i.test(name) || !Buffer.isBuffer(data) || !data.length || data.length > 8 * 1024 * 1024) throw Object.assign(new Error('DRIVER_REQUEST_INVALID'), { code: 'DRIVER_REQUEST_INVALID' });
    const { status, value } = await this.#ask('POST', '/send-file', { account, name, data: data.toString('base64'), sendId, ...(checkNewer ? { checkNewer: true } : {}) });
    if (status === 404) return { sendId, status: 'failed', reason: 'unsupported' };
    if (status !== 200) throw Object.assign(new Error('DRIVER_UNAVAILABLE'), { code: 'DRIVER_UNAVAILABLE' });
    return value;
  }
};
