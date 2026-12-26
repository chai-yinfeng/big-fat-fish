// The workshop as the conversation executor reaches it, from her work time only (../conversation/workshop.js).
import { unixJson } from '../media/client.js';
import { validClientConfig } from './config.js';

export class WorkshopClient {
  constructor(config) { Object.assign(this, validClientConfig(config)); }
  /** `call({ action, ... })` -> the service's answer (service.js); every failure is one of unixJson's codes. */
  call(input, { signal } = {}) {
    // A finished piece as JSON may be longer than its bytes.
    return unixJson({ socketPath: this.socketPath, tokenFile: this.tokenFile, route: '/workshop', body: input, timeoutMs: 30000, maxBytes: input.action === 'collect' ? 64 * 1024 * 1024 : 256 * 1024, signal });
  }
}
