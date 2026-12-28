// A stand-in for bubblewrap, for tests of a task (capabilities/providers/task) on a host without it: it runs the command
// in the work directory itself, with the paths of the sandbox turned into the real ones. No isolation at all.
import fs from 'node:fs';

const STAND_IN = `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2), end = args.indexOf('--'), env = {}; let work;
for (let i = 0; i < end; i++) { if (args[i] === '--setenv') env[args[i + 1]] = args[i + 2]; if (args[i] === '--bind') work = args[i + 1]; }
if (!args.includes('--unshare-net') || args.includes('/run/egress.sock')) process.exit(99);
const inner = args.slice(end + 1), limits = inner.indexOf('/usr/bin/prlimit'), argv = inner.slice(inner.indexOf('--', limits) + 1);
const seen = argv.map(item => item === '/work' || item.startsWith('/work/') ? work + item.slice(5) : item);
const done = spawnSync(seen[0].replace('/usr/bin/', ''), seen.slice(1), { cwd: work, env: { ...env, HOME: work }, stdio: 'inherit' });
process.exit(done.status ?? 1);
`;
/** Writes it to `file` (absolute) -> file. */
export function standInBwrap(file) { fs.writeFileSync(file, STAND_IN, { mode: 0o755 }); return file; }
