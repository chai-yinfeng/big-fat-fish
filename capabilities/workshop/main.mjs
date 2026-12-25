#!/usr/bin/env node
// The workshop service: `main.mjs --config <absolute file>` (config.js). A process and, as deployed, an account of its
// own; it needs none of the companion's credentials.
import path from 'node:path';
import { loadServiceConfig } from './config.js';
import { createExecutor } from './executors/index.js';
import { createWorkshop } from './service.js';
import { createWorkshopServer } from './server.js';

process.umask(0o077);
let timer;
try {
  if (process.argv.length !== 4 || process.argv[2] !== '--config') throw Error('CONFIG');
  const { socketPath, tokenFile, root, executor, egress, shared } = loadServiceConfig(process.argv[3]);
  const service = createWorkshop({ root, executor: createExecutor(executor, { egress, runRoot: path.join(root, 'run') }) });
  const server = createWorkshopServer({ socketPath, tokenFile, service, shared });
  await server.start();
  timer = setInterval(() => { try { service.sweep(); } catch { process.stderr.write('Workshop retention requires operator inspection.\n'); } }, 3600000);
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; clearInterval(timer); await Promise.all([server.close(), service.close()]); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop(); });
  process.stdout.write('Workshop ready; private Unix transport only.\n');
} catch (error) {
  clearInterval(timer);
  // A fixed code of ours or nothing: no path and no configuration value.
  process.stderr.write(`Workshop could not start${/^WORKSHOP_[A-Z_]{1,40}$/.test(error?.code ?? '') ? ` (${error.code})` : ''}; inspect its private configuration and runtime.\n`);
  process.exitCode = 1;
}
