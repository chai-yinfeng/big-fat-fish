import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AuthorityClient } from '../../authority/src/client.js';
import { ConversationPort } from '../conversation/index.js';
import { createConversationClient } from '../conversation/client.js';
import { ContentClient } from '../media/client.js';
import { WeChatBridge, STATE_POLL_MS } from './bridge.js';
import { DriverClient } from './driver-client.js';
import { load, defaults, pacingOf } from './config.js';
import { groupFrom, HEARTBEAT_CHECK_MS } from './group.js';

// The WeChat bridge: node capabilities/wechat/main.mjs --config <operator/wechat-bridge.json>. It holds the `wechat`
// capability credential (config `authority`) and a conversation executor's caller credential (config `conversation`),
// reads and sends through the screen driver's socket (config `driverSocket`), and answers the operator on its own
// control socket (config `controlSocket`; bearer = the console token, checked against `operatorTokenHash`).
process.umask(0o077);
/** The longest a stop waits for what is under way (the unit's TimeoutStopSec is 15 s). */
const STOP_WAIT_MS = 10000;
async function main() {
  if (process.argv.length !== 4 || process.argv[2] !== '--config') throw new Error('WECHAT_CONFIG');
  // Not prepared yet (ops/prepare-wechat.mjs writes the file): stay up doing nothing, as the room page does without its
  // credential, so the release's unit passes the deploy's health check. Prepare, then restart the units.
  if (!fs.existsSync(path.resolve(process.argv[3]))) {
    process.stderr.write('WeChat transport not configured yet (no wechat-bridge.json); idle until restarted.\n');
    const timer = setInterval(() => {}, 2 ** 30);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => clearInterval(timer));
    return;
  }
  const cfg = load(path.resolve(process.argv[3]));
  const authority = new AuthorityClient(cfg.authority), port = new ConversationPort(authority);
  const driver = new DriverClient({ socketPath: cfg.driverSocket });
  const executor = createConversationClient(cfg.conversation);
  // A finished background job's result is read through Authority's content route with this channel's credential.
  const content = new ContentClient(cfg.authority);
  const bridge = new WeChatBridge({ authority, port, driver, executor, content, settingsFile: cfg.settingsFile, stateFile: cfg.stateFile, pacing: pacingOf(cfg.pacing), holdMs: cfg.sendHoldMs ?? defaults.sendHoldMs, group: groupFrom(cfg.group) });
  const expected = Buffer.from(cfg.operatorTokenHash, 'hex');
  const server = http.createServer(async (req, res) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
    try {
      const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization || '');
      if (!match || !timingSafeEqual(createHash('sha256').update(match[1]).digest(), expected)) { send(401, { ok: false }); return; }
      if (req.method === 'GET' && req.url === '/wechat') { send(200, { ok: true, value: await bridge.status() }); return; }
      if (req.method === 'GET' && req.url === '/wechat/people') { send(200, { ok: true, value: bridge.peopleStatus() }); return; }
      // Groups: the ones the driver showed lately, one of them before it is enabled, and the list read again from Authority.
      if (req.method === 'GET' && req.url === '/wechat/groups') { send(200, { ok: true, value: bridge.groupList() }); return; }
      if (req.method === 'POST' && ['/wechat/groups/check', '/wechat/groups/refresh'].includes(req.url)) {
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 4096) { send(400, { ok: false }); return; } }
        let body; try { body = JSON.parse(raw || '{}'); } catch { send(400, { ok: false }); return; }
        if (req.url === '/wechat/groups/check') send(200, { ok: true, value: bridge.groupCheck(body?.groupId) });
        else { await bridge.refreshGroups(); send(200, { ok: true, value: { listening: bridge.groups.size } }); }
        return;
      }
      if (req.method !== 'POST' || req.url !== '/wechat') { send(404, { ok: false }); return; }
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 4096) throw new Error('WECHAT_BODY'); }
      const body = JSON.parse(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'ownerAccount')) throw new Error('WECHAT_BODY');
      send(200, { ok: true, value: await bridge.configure(body) });
    } catch { send(409, { ok: false, error: { code: 'CONFLICT', message: 'Pause the world and give the owner\'s remark code (Z00..Z99) before configuring' } }); }
  });
  server.requestTimeout = 10000;
  fs.mkdirSync(path.dirname(cfg.controlSocket), { recursive: true, mode: 0o700 });
  if (fs.existsSync(cfg.controlSocket)) {
    if (!fs.lstatSync(cfg.controlSocket).isSocket() || fs.realpathSync(cfg.controlSocket) !== cfg.controlSocket) throw new Error('WECHAT_SOCKET');
    await new Promise((resolve, reject) => { const socket = net.connect(cfg.controlSocket); socket.once('connect', () => { socket.destroy(); reject(new Error('WECHAT_ALREADY_RUNNING')); }); socket.once('error', error => { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) { reject(error); return; } fs.unlinkSync(cfg.controlSocket); resolve(); }); });
  }
  await new Promise(resolve => server.listen(cfg.controlSocket, resolve)); fs.chmodSync(cfg.controlSocket, 0o600);
  // Aborted by the first stop signal.
  const stopping = new AbortController(), { signal } = stopping;
  // The driver's events: one long poll after another; a failed round (driver down) waits a few seconds. A stop ends
  // either wait at once; an event being taken then, and a turn that is sending (bridge.stop), are finished first, for
  // at most STOP_WAIT_MS.
  const events = (async () => {
    while (!signal.aborted) {
      try { await bridge.pollEvents(undefined, signal); } catch { await delay(3000, undefined, { signal }).catch(() => {}); }
    }
  })();
  void bridge.refreshState();
  const stateTimer = setInterval(() => { void bridge.refreshState(); }, STATE_POLL_MS); stateTimer.unref();
  void bridge.pollForget(); void bridge.refreshGroups();
  const initiationTimer = setInterval(() => { void bridge.pollForget(); void bridge.pollInitiations(); void bridge.refreshGroups(); }, cfg.initiationPollMs ?? defaults.initiationPollMs); initiationTimer.unref();
  const heartbeatTimer = setInterval(() => { void bridge.heartbeatTick(); }, HEARTBEAT_CHECK_MS); heartbeatTimer.unref();
  const stop = () => { if (signal.aborted) return; stopping.abort(); clearInterval(stateTimer); clearInterval(initiationTimer); clearInterval(heartbeatTimer); server.closeIdleConnections(); server.close(); void Promise.race([Promise.allSettled([events, bridge.stop()]), delay(STOP_WAIT_MS)]).then(() => process.exit(0)); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  process.stdout.write('WeChat private transport ready (owner and remark-coded friends); waiting for the driver and the owner\'s configuration.\n');
}
main().catch(() => { process.stderr.write('WeChat transport failed; inspect private configuration.\n'); process.exitCode = 1; });
