// The sandbox of the workshop (and, always without the way out, of a task handed over in a chat:
// ../providers/task/provider.js): every command an executor's model runs, and every file it reads or writes, is a child of
// its own in bubblewrap, started like the video provider's (../providers/video/source.js childCommand): the system
// read-only, the piece's work directory as the only writable place on disk, an environment of fixed variables, always
// its own network namespace with nothing in it but the egress proxy's socket. The executor's own process, and with it
// its login, is outside and is not mounted anywhere in here.
// Bounds per child, by prlimit: `processes` (RLIMIT_NPROC; counted per user namespace, so for this child alone, from
// kernel 5.14 on), `dataBytes` (RLIMIT_DATA, each process; at 512 MiB node, and with it forward.mjs, does not start) and
// `fileBytes` (RLIMIT_FSIZE, one file). They do not add up to a bound of the whole: that is MemoryMax and TasksMax of the service's unit (README.md).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { childCommand, runChild } from '../providers/video/source.js';
import { hostSandbox } from '../providers/file/reader.js';

export const SANDBOX = Object.freeze({ processes: 256, dataBytes: 6 * 1024 ** 3, fileBytes: 512 * 1024 ** 2, tmpBytes: 1024 ** 3, outputBytes: 16 * 1024 ** 2, readBytes: 4 * 1024 ** 2, port: 18080 });
const FORWARD = fileURLToPath(new URL('./forward.mjs', import.meta.url));
/** Where things are inside. */
const IN = { node: '/opt/node/bin/node', forward: '/opt/workshop/forward.mjs', socket: '/run/egress.sock' };
/** What every host of a workshop with a real executor must have; the start is refused without them. */
export const sandboxReady = ({ platform, exists = fs.existsSync } = {}) => hostSandbox({ ...(platform ? { platform } : {}), exists }).kind === 'bwrap' && exists('/usr/bin/prlimit') && exists('/usr/bin/bash');

/** The child for one command. `egressSocket` (only the shell gets it): the proxy's socket and the variables that point
 * to it; without it the child has no way out at all.
 * `library`: `{ dir, at }`, one more read-only directory and where it is seen; `variables`: more fixed variables;
 * `prefix`: a command the bounds are run through (e.g. `nice`). */
export function sandboxCommand({ workDir, bwrap = '/usr/bin/bwrap', egressSocket = null, node = fs.realpathSync(process.execPath), exists = fs.existsSync, realpath = fs.realpathSync, limits = SANDBOX, library = null, variables = {}, prefix = [] }, argv) {
  const mounts = ['--size', String(limits.tmpBytes), '--tmpfs', '/tmp', ...(library ? ['--ro-bind', library.dir, library.at] : [])], env = { ...variables };
  let inside = argv;
  if (egressSocket) {
    const proxy = `http://127.0.0.1:${limits.port}`;
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) env[key] = proxy;
    Object.assign(env, { NODE_USE_ENV_PROXY: '1', PATH: `${path.dirname(IN.node)}:/usr/bin:/bin` });
    mounts.push('--ro-bind', node, IN.node, '--ro-bind', FORWARD, IN.forward, '--ro-bind', egressSocket, IN.socket);
    for (const file of ['/etc/ssl', '/etc/ca-certificates']) if (exists(file)) mounts.push('--ro-bind', realpath(file), file);
    inside = [IN.node, IN.forward, IN.socket, String(limits.port), ...argv];
  }
  const bounds = [...prefix, '/usr/bin/prlimit', `--nproc=${limits.processes}`, `--data=${limits.dataBytes}`, `--fsize=${limits.fileBytes}`, '--core=0', '--'];
  return childCommand({ sandbox: { kind: 'bwrap', bwrap, readOnly: [] } }, { workDir, network: false, mounts, env }, [...bounds, ...inside], { exists, realpath });
}

/** What an agent may do in one work directory, each a child in the sandbox. Paths are the sandbox's (`/work/...`); a
 * link in the work directory leads only to what is in the sandbox. */
export function createSandbox(options) {
  const limits = options.limits ?? SANDBOX, { egressSocket, ...offline } = options;
  const small = async (argv, { signal, input, stdoutBytes = 4096 } = {}) => {
    const done = await runChild(sandboxCommand(offline, argv), { signal, input, stdoutBytes });
    if (done.code !== 0) throw Object.assign(new Error(done.stderr.trim().slice(0, 300) || `exit ${done.code}`), { code: 'ENOENT' });
    return done.stdout;
  };
  return {
    /** Runs a line of shell; -> its exit code. `onData` gets what it prints. */
    shell: async (line, { onData, signal }) => (await runChild(sandboxCommand(options, ['/usr/bin/bash', '-c', line]), { signal, onData, stdoutBytes: limits.outputBytes })).code,
    read: (file, { signal } = {}) => small(['/usr/bin/cat', '--', file], { signal, stdoutBytes: limits.readBytes }),
    /** A file's bytes, at most `maxBytes` (past it: `too_much_output`). */
    bytes: async (file, { signal, maxBytes } = {}) => Buffer.from(await small(['/usr/bin/bash', '-c', 'base64 < "$1"', 'bytes', file], { signal, stdoutBytes: Math.ceil(maxBytes / 3) * 4 + Math.ceil(maxBytes / 57) + 1 }), 'base64'),
    write: async (file, text, { signal } = {}) => { await small(['/usr/bin/bash', '-c', 'cat > "$1"', 'write', file], { signal, input: text }); },
    mkdir: async dir => { await small(['/usr/bin/mkdir', '-p', '--', dir]); },
    /** Throws (ENOENT) when the file is not there or may not be read, or written with `write`. */
    access: async (file, { write = false } = {}) => { await small(['/usr/bin/bash', '-c', write ? 'test -r "$1" && test -w "$1"' : 'test -r "$1"', 'access', file]); },
  };
}
