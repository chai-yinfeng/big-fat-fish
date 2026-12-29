// operator/wechat-bridge.json: the one place its keys and checks live (capabilities/wechat/main.mjs calls `load`).
// Unknown keys: `strict` refuses them (for a future preflight); at startup they are ignored with one stderr line.
// The example with every key: wechat-bridge.example.json (placeholder values only).
import fs from 'node:fs';
import path from 'node:path';
import { SEND_HOLD_MS } from './bridge.js';
import { INITIATION_POLL_MS } from '../channels/initiations.js';
import { PACING, pacingFrom } from '../channels/pacing.js';
import { groupFrom } from './group.js';

/** Every key this bridge reads. */
export const KEYS = Object.freeze({
  authority: { required: true, range: 'object (AuthorityClient options: the wechat capability credential)' },
  conversation: { required: true, range: 'object (conversation executor client options)' },
  controlSocket: { required: true, range: 'absolute path' },
  driverSocket: { required: true, range: 'absolute path (the screen driver, DRIVER-API.md)' },
  operatorTokenHash: { required: true, range: '64 hex sha256' },
  settingsFile: { required: true, range: 'absolute path' },
  stateFile: { required: true, range: 'absolute path' },
  initiationPollMs: { required: false, range: 'integer 1000..600000' },
  sendHoldMs: { required: false, range: 'integer 0..3600000; how long a ready reply waits for the login' },
  pacing: { required: false, range: 'object, keys and ranges of capabilities/channels/pacing.js', keys: Object.keys(PACING) },
  group: { required: false, range: 'object, keys and ranges of capabilities/wechat/group.js (a bad value refuses the start)' },
});
/** Where this channel's pacing differs from QQ's (the rest is QQ's): the wait for a burst is longer, because the screen
 * driver reads a burst in batches a few seconds apart (one read of a chat takes seconds), and QQ's 2.5 s / 8 s would
 * answer the first batch alone. `pacing` in the file overrides these too. */
export const WECHAT_PACING = Object.freeze({ burstQuietMs: 5000, burstMaxWaitMs: 15000 });
/** The bridge's pacing: QQ's, this channel's own, then the file's. Throws on a bad value (pacing.js). */
export const pacingOf = overrides => pacingFrom(overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) ? overrides : { ...WECHAT_PACING, ...overrides });
export const defaults = Object.freeze({ initiationPollMs: INITIATION_POLL_MS, sendHoldMs: SEND_HOLD_MS, pacing: pacingOf(undefined) });

const fail = (code, fields) => Object.assign(new Error(code), { code, ...(fields ? { fields } : {}) });
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
const fieldName = name => String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || '_';

/** -> { config (unknown keys taken out), unknown: [field] }; throws CONFIG_INVALID. */
export function validate(raw) {
  if (!plain(raw)) throw fail('CONFIG_INVALID');
  const unknown = [], config = {};
  for (const [key, value] of Object.entries(raw)) if (Object.hasOwn(KEYS, key)) config[key] = value; else unknown.push(fieldName(key));
  if (plain(config.pacing)) {
    const pacing = {};
    for (const [key, value] of Object.entries(config.pacing)) if (KEYS.pacing.keys.includes(key)) pacing[key] = value; else unknown.push(`pacing.${fieldName(key)}`);
    config.pacing = pacing;
  }
  if (!plain(config.authority) || !plain(config.conversation) || !['controlSocket', 'driverSocket', 'settingsFile', 'stateFile'].every(key => absolute(config[key]))
    || typeof config.operatorTokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(config.operatorTokenHash)) throw fail('CONFIG_INVALID');
  if (config.initiationPollMs !== undefined && !(Number.isInteger(config.initiationPollMs) && config.initiationPollMs >= 1000 && config.initiationPollMs <= 600000)) throw fail('CONFIG_INVALID');
  if (config.sendHoldMs !== undefined && !(Number.isInteger(config.sendHoldMs) && config.sendHoldMs >= 0 && config.sendHoldMs <= 3600000)) throw fail('CONFIG_INVALID');
  try { pacingOf(config.pacing); groupFrom(config.group); } catch { throw fail('CONFIG_INVALID'); }
  return { config, unknown };
}

/** Reads and checks the file (regular, not a link, owned by this user, not readable by others). */
export function load(file, { strict = false, warn = line => process.stderr.write(line + '\n') } = {}) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { throw fail(error.code === 'ENOENT' ? 'MISSING_CONFIG' : 'CONFIG_PERMISSIONS'); }
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw fail('CONFIG_PERMISSIONS');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw fail('CONFIG_UNREADABLE'); }
  const { config, unknown } = validate(raw);
  if (unknown.length && strict) throw fail('CONFIG_UNKNOWN_KEY', unknown);
  if (unknown.length) warn(`wechat-bridge.json: ignoring unknown keys ${unknown.join(', ')}`);
  return config;
}
