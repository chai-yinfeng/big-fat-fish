#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AuthorityClient } from '../../authority/src/client.js';
import { createCleanupParty } from '../../authority/src/cleanup-party.js';
import { reportCeiling } from '../../authority/src/ceilings.js';
import { ContentClient, capabilityGateway } from '../media/client.js';
import { WorkshopClient } from '../workshop/client.js';
import { loadClientConfig } from '../workshop/config.js';
import { SessionStore } from './sessions.js';
import { createGatewayStream } from './model.js';
import { createConversationExecutor } from './agent.js';
import { createConversationServer } from './server.js';
import { Workspace, loadWorkspaceConfig } from './workspace.js';

const fail = code => Object.assign(new Error(code), { code });
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
/** How often the executor asks Authority for cleanup jobs it has not confirmed (it also asks before every run). */
export const CLEANUP_POLL_MS = 15000;
const pair = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2 && absolute(value.socketPath) && absolute(value.tokenFile);

export function loadConfig(file) {
  if (!absolute(file)) throw fail('CONVERSATION_CONFIG');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let config;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384 || stat.mode & 0o077 || stat.uid !== process.getuid()) throw fail('CONVERSATION_CONFIG');
    config = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
  const keys = ['socketPath', 'callerTokenHash', 'sessionsDir', 'authority', 'gateway'];
  if (!config || typeof config !== 'object' || Object.keys(config).length !== keys.length || !keys.every(key => Object.hasOwn(config, key)) || !absolute(config.socketPath) || !absolute(config.sessionsDir) || !/^[a-f0-9]{64}$/.test(config.callerTokenHash) || !pair(config.authority) || !pair(config.gateway)) throw fail('CONVERSATION_CONFIG');
  return config;
}

/** A unit whose channel may not be prepared yet (companion-conversation-wechat.service): with `--idle-without-config`
 * and no configuration file, the process stays up doing nothing until it is stopped (one stderr line), so the deploy's
 * health check passes; running the channel's prepare script and restarting the units starts the executor for real. */
function idle(message) {
  process.stderr.write(message + '\n');
  const timer = setInterval(() => {}, 2 ** 30);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => clearInterval(timer));
  return null;
}

export async function main(args = process.argv.slice(2)) {
  process.umask(0o077);
  const optional = args.length === 3 && args[2] === '--idle-without-config';
  if (args.length !== (optional ? 3 : 2) || args[0] !== '--config') throw fail('CONVERSATION_CONFIG');
  if (optional && absolute(args[1]) && !fs.existsSync(args[1])) return idle('Conversation executor not configured yet (no configuration file); idle until restarted.');
  const config = loadConfig(args[1]);
  // Her workspace (workspace.js), when the operator has prepared it: operator/workspace.json beside this executor's own
  // file, read by every executor of the deployment (one time of her own is out at a time, on one channel). Without it her own
  // time still runs, and every file action is refused.
  const workspaceConfig = loadWorkspaceConfig(path.join(path.dirname(args[1]), 'workspace.json'));
  // The workshop she may hand things to in her own time (../workshop): operator/workshop.json beside it. Without it
  // there is none, and her tool is the one it always was.
  const workshopConfig = loadClientConfig(path.join(path.dirname(args[1]), 'workshop.json')), workshop = workshopConfig ? new WorkshopClient(workshopConfig) : null;
  const authority = new AuthorityClient(config.authority), log = line => process.stderr.write(line + '\n');
  const workspace = workspaceConfig ? new Workspace(workspaceConfig, { onCeiling: (name, numbers) => reportCeiling(authority, log, name, numbers) }) : null;
  const { model, streamFn } = createGatewayStream(config.gateway);
  const executor = createConversationExecutor({ authority, content: new ContentClient(config.authority), store: new SessionStore(config.sessionsDir), model, streamFn, workspace, workshop, recordUsage: capabilityGateway(config.gateway).recordUsage });
  // Forgetting while this service stays up: its part of a cleanup job is the session files of the retired epochs. It
  // asks with the credential it already holds (its channel's), before every run and on a timer; `startedAt` in the
  // confirmation says which process forgot.
  const startedAt = Date.now();
  const cleanup = createCleanupParty({ authority, party: 'executor', forget: async job => ({ ...await executor.forget(job), startedAt }) });
  const server = createConversationServer({ socketPath: config.socketPath, callerTokenHash: config.callerTokenHash,
    executor: { execute: async (request, options) => { await cleanup.runOnce(); return executor.execute(request, options); }, delivered: request => executor.delivered(request) } });
  await server.start();
  void cleanup.runOnce();
  const cleanupTimer = setInterval(() => { void cleanup.runOnce(); }, CLEANUP_POLL_MS);
  let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; clearInterval(cleanupTimer); void server.close(); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  process.stdout.write('Companion conversation executor ready; private Unix transport only.\n');
  return server;
}

// The release runs through the `current` symlink: compare real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(() => { process.stderr.write('Conversation executor could not start; inspect private configuration.\n'); process.exitCode = 1; });
}
