#!/usr/bin/env node
// Does the sandbox work here, as this account and under these limits? Starts one command in it, with the way out in
// place, and prints one line of JSON: `sandbox` (a fixed word, 'ok' when it ran and saw nothing of this host) and
// `homes` (may this process itself look into /home?). No model, no login, no request leaves. Run by deploy/workshop
// before a new version is switched to, under the settings of the unit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEgress } from './egress.js';
import { openEnvironment } from './environments.js';
import { sandboxReady } from './sandbox.js';

process.umask(0o077);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-')), workDir = path.join(root, 'work'), egressSocket = path.join(root, 'e.sock');
let sandbox = 'missing', homes = false;
try { fs.readdirSync('/home'); homes = true; } catch {}
if (sandboxReady()) {
  const way = createEgress({ socketPath: egressSocket });
  try {
    fs.mkdirSync(workDir); await way.start();
    // The last request asks the proxy for an address of this host: its answer is the proxy's own no.
    const code = await openEnvironment('build', { workDir, egressSocket }).shell(`echo ok > /work/a && test ! -e /etc/passwd && test ! -e /home && node -e "require('http').get('http://127.0.0.1/',r=>process.exit(r.statusCode===403?0:1))"`, { onData() {}, signal: AbortSignal.timeout(30000) });
    sandbox = code === 0 && fs.readFileSync(path.join(workDir, 'a'), 'utf8') === 'ok\n' ? 'ok' : 'failed';
  } catch { sandbox = 'failed'; } finally { await way.close(); }
}
fs.rmSync(root, { recursive: true, force: true });
process.stdout.write(JSON.stringify({ sandbox, homes }) + '\n');
process.exitCode = sandbox === 'ok' ? 0 : 1;
