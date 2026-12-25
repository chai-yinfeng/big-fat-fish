// The workshop's two configuration files, each a private regular file (0600) of the account that reads it, not a link.
// - the service's own (`main.mjs --config <file>`): `{ socketPath, tokenFile, root, executor, egress?, shared? }`.
// - the conversation executor's (operator/workshop.json beside its own file): `{ socketPath, tokenFile }`. Absent: there
//   is no workshop, and nothing of it is offered to her.
import fs from 'node:fs';
import path from 'node:path';

const fail = () => Object.assign(new Error('WORKSHOP_CONFIG'), { code: 'WORKSHOP_CONFIG' });
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0') && path.resolve(value) === value;
const closed = (value, keys, required = keys) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key)) && required.every(key => Object.hasOwn(value, key));
const word = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/.test(value);

function read(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return null; throw fail(); }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384 || stat.mode & 0o077 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw fail();
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch { throw fail(); } finally { fs.closeSync(fd); }
}
export function validClientConfig(config) {
  if (!closed(config, ['socketPath', 'tokenFile']) || !absolute(config.socketPath) || !absolute(config.tokenFile)) throw fail();
  return config;
}
/** The conversation executor's file, or null when there is none. */
export function loadClientConfig(file) { const config = read(file); return config && validClientConfig(config); }

/** A local proxy: `{ host, port }`. */
const proxy = value => closed(value, ['host', 'port']) && typeof value.host === 'string' && /^[A-Za-z0-9.-]{1,253}$/.test(value.host) && Number.isInteger(value.port) && value.port > 0 && value.port < 65536;
/** `executor`: which one (executors/index.js) and its own settings, which it checks itself. `egress.upstream`: the proxy
 * the sandbox's requests to the hosts under `egress.suffixes` go through; all others go straight out. `shared`: the socket
 * is for the group of its directory too (server.js listen). */
export function validServiceConfig(config) {
  if (!closed(config, ['socketPath', 'tokenFile', 'root', 'executor', 'egress', 'shared'], ['socketPath', 'tokenFile', 'root', 'executor']) || !['socketPath', 'tokenFile', 'root'].every(key => absolute(config[key]))) throw fail();
  if (config.executor === null || typeof config.executor !== 'object' || Array.isArray(config.executor) || !word(config.executor.kind) || config.shared !== undefined && typeof config.shared !== 'boolean') throw fail();
  if (config.egress !== undefined && !(closed(config.egress, ['upstream', 'suffixes']) && proxy(config.egress.upstream) && Array.isArray(config.egress.suffixes) && config.egress.suffixes.length <= 200 && config.egress.suffixes.every(item => typeof item === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(item)))) throw fail();
  return config;
}
export function loadServiceConfig(file) {
  const config = absolute(file) ? read(file) : null;
  if (!config) throw fail();
  return validServiceConfig(config);
}
/** The settings of the `pi` executor (executors/pi.js): where its package is installed and its login lies, the model, and
 * the proxy its own requests to the model go through (this is not the sandbox's way out). */
export function validPiConfig(config) {
  if (!closed(config, ['kind', 'modules', 'agentDir', 'provider', 'model', 'thinking', 'proxy'], ['kind', 'modules', 'agentDir', 'provider', 'model']) || !absolute(config.modules) || !absolute(config.agentDir) || !word(config.provider) || !word(config.model)
    || config.thinking !== undefined && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(config.thinking) || config.proxy !== undefined && !proxy(config.proxy)) throw fail();
  return config;
}
