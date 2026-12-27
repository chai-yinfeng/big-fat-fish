// The first executor: a model reached through the Pi coding agent's package (@earendil-works/pi-coding-agent, installed
// apart: deploy/authority/workshop-runtime). Each piece gets a process of its own (./pi-runner.mjs), outside the sandbox: it holds the login and
// talks to the model; everything its model reads, writes or runs is a child in the environment `build` (../environments.js). This side
// starts the way out of the sandbox, hands the piece over on stdin (closed after it: the agent waits for an open one)
// and turns what comes back into a fixed code.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';
import { createEgress } from '../egress.js';
import { sandboxReady } from '../sandbox.js';
import { validPiConfig } from '../config.js';

const RUNNER = fileURLToPath(new URL('./pi-runner.mjs', import.meta.url)), PACKAGES = ['pi-coding-agent', 'pi-agent-core', 'pi-ai'];
/** How long a stopped runner has to put a renewed login on disk before it is killed. */
const GRACE_MS = 5000, OUTPUT_BYTES = 262144;

/** Why the agent stopped, from its error text. The text itself goes nowhere: not into the note, not into a log. */
export function failureOf(message) {
  const said = String(message ?? '');
  if (/usage.?limit|insufficient_quota|quota|out of budget|available balance|billing|rate.?limit|usage_not_included|\b429\b/i.test(said)) return 'quota';
  if (/no api key|not configured|\/login|unauthori[sz]ed|\b401\b|\b403\b|invalid_grant|re-?authenticate|(?:refresh|token|credential|oauth|authentication).{0,60}(?:fail|expired|invalid|revoked|missing)|model not found/i.test(said)) return 'login';
  if (/fetch failed|network|socket|terminated|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out|overloaded|unavailable|bad gateway|\b5\d\d\b/i.test(said)) return 'unavailable';
  return 'failed';
}
/** The runner's whole environment: nothing of this service's own. `proxy`: for its requests to the model. */
export const runnerEnv = ({ home, agentDir, proxy }) => ({ HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
  ...(proxy ? { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://${proxy.host}:${proxy.port}`, HTTPS_PROXY: `http://${proxy.host}:${proxy.port}` } : {}) });

function runRunner({ env, cwd, input, signal }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const child = nodeSpawn(process.execPath, [RUNNER], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    let out = Buffer.alloc(0), timer;
    child.stdin.on('error', () => {}); child.stdin.end(input);
    child.stdout.on('data', chunk => { out = Buffer.concat([out, chunk]).subarray(-OUTPUT_BYTES); });
    // Asked first (it stops the agent and writes what it has to), then the whole group; its sandboxes die with it.
    const stop = () => { child.kill('SIGTERM'); timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, GRACE_MS); };
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', reject);
    child.on('close', () => { clearTimeout(timer); signal.removeEventListener('abort', stop); if (signal.aborted) reject(signal.reason); else resolve(out.toString('utf8')); });
  });
}

/** `given`: `{ egress, runRoot }` (./index.js); `sandbox` (tests only): `{ bwrap }` in place of the host's. */
export function createPiExecutor(config, { egress = {}, runRoot, sandbox = null }) {
  const { modules, agentDir, provider, model, thinking = 'high', proxy } = validPiConfig(config);
  // Never without the sandbox, and never installed half.
  if (!sandbox && !sandboxReady()) throw Object.assign(new Error('WORKSHOP_SANDBOX_REQUIRED'), { code: 'WORKSHOP_SANDBOX_REQUIRED' });
  if (!PACKAGES.every(name => fs.existsSync(path.join(modules, '@earendil-works', name, 'dist/index.js')))) throw Object.assign(new Error('WORKSHOP_RUNTIME_MISSING'), { code: 'WORKSHOP_RUNTIME_MISSING' });
  fs.mkdirSync(runRoot, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(runRoot)) fs.rmSync(path.join(runRoot, name), { recursive: true, force: true });
  return {
    async run({ task, workDir, signal }) {
      // The runner's home and temporary directory: outside the sandbox and gone with the piece. A socket's path is
      // bounded (about 100 bytes), so its name is short.
      const home = fs.mkdtempSync(path.join(runRoot, 'r-')), egressSocket = path.join(home, 'e.sock');
      const way = createEgress({ socketPath: egressSocket, ...egress });
      try {
        await way.start();
        const input = JSON.stringify({ modules, agentDir, provider, model, thinking, task, workDir, egressSocket, ...(sandbox ? { sandbox } : {}) });
        const out = await runRunner({ env: runnerEnv({ home, agentDir, proxy }), cwd: home, input, signal });
        let result; try { result = JSON.parse(out.trim().split('\n').at(-1)); } catch { return { status: 'failed' }; }
        return { status: result.ok === true ? 'done' : failureOf(result.error), note: typeof result.note === 'string' ? result.note : '', usage: result.usage };
      } finally { await way.close(); fs.rmSync(home, { recursive: true, force: true }); }
    },
  };
}
