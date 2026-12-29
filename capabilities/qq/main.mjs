import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AuthorityClient } from '../../authority/src/client.js';
import { ConversationPort } from '../conversation/index.js';
import { createConversationClient } from '../conversation/client.js';
import { QQBridge, FRIEND_REFRESH_MS } from './bridge.js';
import { INITIATION_POLL_MS } from '../channels/initiations.js';
import { OneBotClient, onebotURL } from './onebot-client.js';
import { ContentClient } from '../media/client.js';
import { QQMedia } from './media.js';
import { pacingFrom } from '../channels/pacing.js';
import { groupFrom } from './group.js';
import { load } from './config.js';

process.umask(0o077);
async function main() {
  if (process.argv.length !== 4 || process.argv[2] !== '--config') throw new Error('QQ_CONFIG');
  // Checks and unknown keys: capabilities/qq/config.js (unknown keys are ignored with one stderr line).
  const cfg = load(path.resolve(process.argv[3]));
  // Optional qq-bridge.json `initiationPollMs` (staging shortens it).
  const initiationPollMs = cfg.initiationPollMs ?? INITIATION_POLL_MS;
  const authority = new AuthorityClient(cfg.authority), port = new ConversationPort(authority);
  let bridge;
  const onebot = new OneBotClient({ url: onebotURL(cfg.onebotPort), token: fs.readFileSync(cfg.onebotTokenFile, 'utf8').trim(), onEvent: event => bridge.receive(event), onStatus: connected => { void bridge.connection(connected); } });
  const executor = createConversationClient(cfg.conversation);
  // Optional qq-bridge.json `stickerSubType` (default true): false sends her stickers as ordinary pictures, for a OneBot
  // implementation without NapCat's `sub_type: 1`.
  const media = cfg.contentEnabled ? new QQMedia({ content: new ContentClient(cfg.authority), onebot, stickerSubType: cfg.stickerSubType ?? true }) : undefined;
  // Optional qq-bridge.json `pacing` (any of the settings in channels/pacing.js): the burst wait and the pauses between messages.
  const pacing = pacingFrom(cfg.pacing);
  // Optional qq-bridge.json `group` (any of the settings in group.js): group chat's limits and how much of a group she is shown.
  bridge = new QQBridge({ ...cfg, authority, port, onebot, executor, media, pacing, group: groupFrom(cfg.group) });
  const expected = Buffer.from(cfg.operatorTokenHash, 'hex');
  const server = http.createServer(async (req, res) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
    try {
      const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization || '');
      if (!match || !timingSafeEqual(createHash('sha256').update(match[1]).digest(), expected)) { send(401, { ok: false }); return; }
      if (req.method === 'GET' && req.url === '/qq') { send(200, { ok: true, value: await bridge.status() }); return; }
      if (req.method === 'GET' && req.url === '/qq/people') { send(200, { ok: true, value: bridge.peopleStatus() }); return; }
      if (req.method === 'GET' && req.url === '/qq/identity') { send(200, { ok: true, value: { expectedSelfId: bridge.loginIdentity() } }); return; }
      // Group chat, for the operator's console: the groups this account is in, and after a group was enabled or
      // disabled in Authority, the bridge reads the list again at once.
      if (req.method === 'GET' && req.url === '/qq/groups') { try { send(200, { ok: true, value: await bridge.groupList() }); } catch { send(503, { ok: false, error: { code: 'UNAVAILABLE', message: 'QQ is not connected' } }); } return; }
      if (req.method !== 'POST' || !['/qq', '/qq/groups/check', '/qq/groups/refresh'].includes(req.url)) { send(404, { ok: false }); return; }
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 4096) throw new Error('QQ_BODY'); }
      const body = JSON.parse(raw);
      if (req.url !== '/qq') {
        const check = req.url === '/qq/groups/check';
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !(check && key === 'groupId')) || check && typeof body.groupId !== 'string') { send(400, { ok: false, error: { code: 'INVALID_REQUEST', message: 'Invalid group request' } }); return; }
        try {
          if (check) send(200, { ok: true, value: await bridge.groupCheck(body.groupId) });
          else { await bridge.refreshGroups(); await bridge.refreshMembers(); send(200, { ok: true, value: { listening: bridge.groups.size } }); }
        } catch { send(503, { ok: false, error: { code: 'UNAVAILABLE', message: 'QQ is not connected' } }); }
        return;
      }
      if (!body || typeof body !== 'object' || Object.keys(body).some(k => !['expectedSelfId', 'allowedCallerUID'].includes(k))) throw new Error('QQ_BODY');
      const value = await bridge.configure(body); send(200, { ok: true, value });
    } catch { send(409, { ok: false, error: { code: 'CONFLICT', message: 'Pause the world and complete QQ login before configuring the private caller' } }); }
  });
  server.requestTimeout = 10000;
  fs.mkdirSync(path.dirname(cfg.controlSocket), { recursive: true, mode: 0o700 });
  if (fs.existsSync(cfg.controlSocket)) {
    if (!fs.lstatSync(cfg.controlSocket).isSocket() || fs.realpathSync(cfg.controlSocket) !== cfg.controlSocket) throw new Error('QQ_SOCKET');
    await new Promise((resolve, reject) => { const socket = net.connect(cfg.controlSocket); socket.once('connect', () => { socket.destroy(); reject(new Error('QQ_ALREADY_RUNNING')); }); socket.once('error', error => { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) { reject(error); return; } fs.unlinkSync(cfg.controlSocket); resolve(); }); });
  }
  await new Promise(resolve => server.listen(cfg.controlSocket, resolve)); fs.chmodSync(cfg.controlSocket, 0o600);
  onebot.start();
  // NapCat may accept WebSocket connections before QQ has finished restoring login.
  const identityTimer = setInterval(() => { if (bridge.connected && !bridge.selfId) void bridge.refreshIdentity(); }, 5000);
  identityTimer.unref();
  const friendTimer = setInterval(() => { void bridge.refreshFriends(); }, FRIEND_REFRESH_MS);
  friendTimer.unref();
  // A run she starts herself is fetched from Authority, never pushed here; the bridge skips the round while QQ is down.
  // The same round asks for cleanup jobs (forgetting while the bridge stays up), connected or not.
  void bridge.pollForget();
  // And for the groups she listens in (Authority's list) and, when it is due, who is in each.
  const initiationTimer = setInterval(() => { void bridge.pollForget(); void bridge.pollInitiations(); void bridge.refreshGroups().then(() => bridge.refreshMembers()); }, initiationPollMs);
  initiationTimer.unref();
  let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; clearInterval(identityTimer); clearInterval(friendTimer); clearInterval(initiationTimer); onebot.stop(); server.closeIdleConnections(); server.close(); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  process.stdout.write('QQ private transport ready (owner and bot friends); waiting for authenticated runtime and caller configuration.\n');
}
main().catch(() => { process.stderr.write('QQ transport failed; inspect private configuration.\n'); process.exitCode = 1; });
