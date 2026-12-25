// The executors a workshop may be configured with, by `executor.kind`. Each is made from its own settings and what the
// service gives every one (`egress`: the configuration of the sandbox's way out; `runRoot`: a private directory for
// what it needs while a piece runs), checks both, and refuses to be made on a host where it could not be contained.
import { createPiExecutor } from './pi.js';

const EXECUTORS = { __proto__: null, pi: createPiExecutor };
export function createExecutor(config, given) {
  const make = EXECUTORS[config.kind];
  if (!make) throw Object.assign(new Error('WORKSHOP_CONFIG'), { code: 'WORKSHOP_CONFIG' });
  return make(config, given);
}
