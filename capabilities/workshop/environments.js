// The places work is done in: plain data, shipped with the release. An environment is a name and a version (raised with
// any change to what is in it), a read-only base, a kit of packages, a network and the bounds of one child in it. Adding
// something she can have done = one more entry here and its kit on the host.
//
// - `backend`: what holds it; only bubblewrap (./sandbox.js), whose base is this host's own system, read-only.
// - `network`: 'none', or 'public' (through the egress proxy, ./egress.js). `about` is what the agent is told of it.
// - `kit`: packages installed on the host (docs/OPERATIONS.md), mounted read-only at `at`; `modules`: import name -> the
//   name the agent is told. `variables`: added to the fixed environment of a child when the kit is there.
// - `prefix`: a command every child runs through. Bounds are per child, never of the whole (./README.md).
import fs from 'node:fs';
import { createSandbox } from './sandbox.js';

const freeze = value => { for (const item of Object.values(value)) if (item && typeof item === 'object') freeze(item); return Object.freeze(value); };
export const ENVIRONMENTS = freeze({
  // Other people's files. In the content service, whose 4 GiB it shares with the local speech models: tight bounds, and
  // the kernel stops one of these before the service when memory runs out; other work goes first.
  files: {
    version: 1, backend: 'bwrap', network: 'none', about: 'without any network: nothing can be downloaded or installed',
    kit: { at: '/opt/task-tools', modules: { pypdfium2: 'pypdfium2', openpyxl: 'openpyxl', PIL: 'Pillow' }, variables: { PYTHONPATH: '/opt/task-tools' } },
    variables: { PYTHONDONTWRITEBYTECODE: '1' }, prefix: ['/usr/bin/nice', '-n', '10', '/usr/bin/choom', '-n', '1000', '--'],
    limits: { processes: 64, dataBytes: 1024 ** 3, fileBytes: 256 * 1024 ** 2, tmpBytes: 256 * 1024 ** 2, outputBytes: 4 * 1024 ** 2, readBytes: 1024 ** 2 },
  },
  // Her own things, in the workshop's service.
  build: {
    version: 1, backend: 'bwrap', network: 'public', about: 'from which the internet is reachable over HTTP and HTTPS through the proxy already set in the environment',
    kit: null, variables: {}, prefix: [],
    limits: { processes: 256, dataBytes: 6 * 1024 ** 3, fileBytes: 512 * 1024 ** 2, tmpBytes: 1024 ** 3, outputBytes: 16 * 1024 ** 2, readBytes: 4 * 1024 ** 2 },
  },
});

const fail = code => Object.assign(new Error(code), { code });
/** An environment by name. `offline`: the caller has other people's files, so one with a network is refused. */
export function environment(name, { offline = false } = {}) {
  if (!Object.hasOwn(ENVIRONMENTS, name)) throw fail('ENVIRONMENT_UNKNOWN');
  if (offline && ENVIRONMENTS[name].network !== 'none') throw fail('ENVIRONMENT_NETWORK');
  return ENVIRONMENTS[name];
}
/** The sandbox (./sandbox.js createSandbox) of one piece of work. `egressSocket`: the way out, given exactly when the
 * environment has a network; `kitDir`: where its kit lies on this host (may be missing); `test`: only for tests on a
 * host without bubblewrap, `{ bwrap }`. */
export function openEnvironment(name, { workDir, egressSocket = null, kitDir = null, offline = false, test = null }) {
  const { network, kit, variables, prefix, limits } = environment(name, { offline });
  if ((network === 'none') !== (egressSocket === null)) throw fail('ENVIRONMENT_NETWORK');
  const library = kit && kitDir && fs.existsSync(kitDir) ? { dir: fs.realpathSync(kitDir), at: kit.at } : null;
  return createSandbox({ workDir, egressSocket, limits, library, variables: { ...variables, ...(library ? kit.variables : {}) },
    prefix: prefix.every(part => !part.startsWith('/') || fs.existsSync(part)) ? prefix : [], ...test });
}
