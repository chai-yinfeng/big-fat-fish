#!/usr/bin/env node
// A fake screen driver for tests (and later staging): the DRIVER-API.md socket interface with no screen behind it.
// Never part of a release. In-process use (tests):
//   const driver = await startFakeDriver({ socketPath });
//   driver.setState('QR_SHOWN')                     what GET /state answers
//   driver.version    what GET /health answers
//   driver.groups     the list GET /state answers as `groups` (push { account, title, lastSeen, memberCount? })
//   driver.inject({ account, kind, text?, ... })   -> the event (seq, eventId and at are filled in); a group message:
//                    account 'group:<title>' and group: { title, speaker, mentionsSelf, system, memberCount? }; a send whose
//                    account is 'group:<title>' goes to that group (recorded in `sent` like any other)
//   driver.sendResult('sent' | 'failed' | 'unknown' | (request) => status | { status, reason } | 'hang')
//                    a result { status: 'unknown', reason: 'in_progress' } is not final: the same sendId asked again
//                    gets the result chosen anew (nothing is typed again)
//   driver.sendDelayMs  how long a new send takes before it is answered (0)
//   driver.newerOnce(event)  the next send that asks `checkNewer` finds `event` (injected then) and answers failed /
//                    newer_messages, nothing typed (as the driver does when the person said more before it pasted)
//   driver.files      true: POST /send-file works and GET /health says `files: true` (a driver from 0.5.0 on); otherwise
//                    neither is there. A file goes by the same ledger and `sendResult` as a text; in `calls` and `sent` it is { account, name, bytes, sha256, sendId }
//   driver.restarting true: the next GET /state fails, as while the driver is replaced (the bridge then asks /health again)
//   driver.sent       every message the driver "typed" (one per new sendId): { account, text, sendId, status }
//   driver.calls      every POST /send it was asked (a repeated sendId too)
//   driver.polls      how many GET /events are waiting now
//   driver.media      mediaId -> Buffer (a PNG; a file card's: any bytes, put there by putMedia) that GET /media/<mediaId> answers once (then 404). inject() of an `image` or
//                    `sticker` with a `mediaId` stores MOCK_PNG under it unless driver.putMedia(mediaId, png) did already;
//                    a text event may carry quote: { text, ocrConfidence } (passed through like any other field)
//   await driver.close()
// As a process (for a scenario runner): node fake-driver.mjs --socket <driver socket> --control <control socket>
//   [--seq <last seq>]; control (HTTP on its own Unix socket): GET /sent -> { sent, calls, state };
//   POST /state { state }; POST /inject { event } -> { event }; POST /send-result { status, reason? };
//   POST /files { files } (driver.files, and a restart; `stateReads` of GET /sent counts the GET /state answered since); POST /newer-once { event } (driver.newerOnce); POST /media { mediaId, png } (driver.putMedia: `png` base64 of a PNG,
//   at most 64 KiB; a scenario's own made-up picture, so the same mediaId is not looked at from a cache);
//   POST /reset -> forgets what was typed and asked (not the results of sendIds already asked), sends `sent` again,
//   no file sending, state LOGGED_IN (deploy/staging/scenarios.mjs before each scenario).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATES = ['LOGGED_IN', 'QR_SHOWN', 'CONFIRM_ON_PHONE', 'BANNER', 'POPUP', 'NO_WINDOW', 'UNKNOWN'];
/** A 1x1 gray PNG: the picture behind every mocked mediaId. Synthetic. */
export const MOCK_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaGgAAAMEAYFL09IQAAAAAElFTkSuQmCC', 'base64');

async function body(req) {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
const answer = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };

/** `seq`: the last seq of an earlier life (a restarted driver continues from it). */
export async function startFakeDriver({ socketPath, seq = 0, clock = () => Date.now() }) {
  let state = 'LOGGED_IN', since = new Date(clock()).toISOString(), result = 'sent', newer = null;
  const events = [], sent = [], calls = [], groups = [], results = new Map(), waiters = new Set(), media = new Map();
  const wake = () => { for (const waiter of waiters) waiter(); waiters.clear(); };
  const driver = {
    sent, calls, events, groups, media, version: 'fake-0', sendDelayMs: 0, files: false, restarting: false, stateReads: 0,
    putMedia(mediaId, png = MOCK_PNG) { media.set(mediaId, png); },
    get seq() { return seq; },
    setState(value) { if (!STATES.includes(value)) throw new Error('FAKE_DRIVER_STATE'); if (value !== state) { state = value; since = new Date(clock()).toISOString(); } },
    /** One event as the driver would produce it; `seq`, `eventId` and `at` are filled in unless given. */
    inject(event) {
      const next = { ...event, seq: event.seq ?? ++seq };
      seq = Math.max(seq, next.seq);
      if (next.eventId === undefined) next.eventId = `wechat:${event.account}:${next.seq}`;
      if (next.at === undefined) next.at = new Date(clock()).toISOString();
      if ((next.kind === 'image' || next.kind === 'sticker') && typeof next.mediaId === 'string' && !media.has(next.mediaId)) media.set(next.mediaId, MOCK_PNG);
      events.push(next); wake(); return next;
    },
    sendResult(value) { result = value; },
    newerOnce(event) { newer = event; },
    /** How many GET /events are waiting now. */
    get polls() { return waiters.size; },
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://driver');
      if (req.method === 'GET' && url.pathname === '/health') return answer(res, 200, { ok: true, version: driver.version, ...(driver.files ? { files: true } : {}) });
      const mediaRoute = req.method === 'GET' && /^\/media\/([A-Za-z0-9_-]{8,64})$/.exec(url.pathname);
      if (mediaRoute) {
        const png = media.get(mediaRoute[1]);
        if (!png) return answer(res, 404, { error: 'not_found' });
        media.delete(mediaRoute[1]);
        res.writeHead(200, { 'content-type': png.subarray(0, 8).equals(MOCK_PNG.subarray(0, 8)) ? 'image/png' : 'application/octet-stream', 'content-length': png.length }); return res.end(png);
      }
      if (req.method === 'GET' && url.pathname === '/state') { if (driver.restarting) { driver.restarting = false; return answer(res, 503, {}); } driver.stateReads += 1; return answer(res, 200, { state, since, lastEventSeq: seq, groups }); }
      if (req.method === 'GET' && url.pathname === '/events') {
        const after = Number(url.searchParams.get('after') ?? 0), wait = Number(url.searchParams.get('wait') ?? 0);
        if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(wait) || wait < 0 || wait > 30) return answer(res, 400, { error: 'INVALID_REQUEST' });
        const pending = () => events.filter(event => event.seq > after).slice(0, 100);
        if (!pending().length && wait) await new Promise(resolve => { const timer = setTimeout(done, wait * 1000); function done() { clearTimeout(timer); waiters.delete(done); resolve(); } waiters.add(done); res.once('close', done); });
        return answer(res, 200, { events: pending(), lastEventSeq: seq });
      }
      if (req.method === 'POST' && (url.pathname === '/send' || driver.files && url.pathname === '/send-file')) {
        const { data, ...request } = await body(req), file = url.pathname === '/send-file';
        if (file) {
          const bytes = Buffer.from(typeof data === 'string' ? data : '', 'base64');
          if (typeof request.name !== 'string' || !/\.(?:txt|md|csv|pdf|docx|xlsx|pptx)$/i.test(request.name)) return answer(res, 400, { error: 'bad_name' });
          if (!bytes.length) return answer(res, 400, { error: 'bad_data' });
          if (bytes.length > 8 * 1024 * 1024) return answer(res, 413, { error: 'too_large' });
          Object.assign(request, { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        }
        if (typeof request.account !== 'string' || !file && (typeof request.text !== 'string' || !request.text) || typeof request.sendId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(request.sendId)) return answer(res, 400, { error: 'INVALID_REQUEST' });
        calls.push(request);
        // One attempt per sendId, ever: a repeated id gets the first result and nothing is typed. While that result is
        // `in_progress`, asking again gets the result as it stands now (chosen anew), still without typing anything.
        if (results.has(request.sendId)) {
          const first = results.get(request.sendId);
          if (first.reason === 'in_progress' && typeof result === 'function') {
            const now = result(request), value = { sendId: request.sendId, ...(typeof now === 'string' ? { status: now } : now) };
            results.set(request.sendId, value);
            const typed = sent.find(item => item.sendId === request.sendId); if (typed) typed.status = value.status;
            return answer(res, 200, value);
          }
          return answer(res, 200, first);
        }
        if (state !== 'LOGGED_IN') { const value = { sendId: request.sendId, status: 'failed', reason: 'not_logged_in' }; results.set(request.sendId, value); return answer(res, 200, value); }
        if (request.checkNewer === true && newer) { driver.inject(newer); newer = null; const value = { sendId: request.sendId, status: 'failed', reason: 'newer_messages' }; results.set(request.sendId, value); return answer(res, 200, value); }
        const chosen = typeof result === 'function' ? result(request) : result;
        // 'hang': the driver never answers (the bridge's call ends without a result).
        if (chosen === 'hang') { results.set(request.sendId, { sendId: request.sendId, status: 'unknown' }); sent.push({ ...request, status: 'unknown' }); return; }
        const value = { sendId: request.sendId, ...(typeof chosen === 'string' ? { status: chosen } : chosen) };
        results.set(request.sendId, value);
        if (value.status !== 'failed') sent.push({ account: request.account, ...(file ? { name: request.name, bytes: request.bytes, sha256: request.sha256 } : { text: request.text }), sendId: request.sendId, status: value.status });
        if (driver.sendDelayMs) await new Promise(resolve => setTimeout(resolve, driver.sendDelayMs));
        return answer(res, 200, value);
      }
      answer(res, 404, { error: 'NOT_FOUND' });
    } catch { answer(res, 500, { error: 'FAILED' }); }
  });
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  fs.rmSync(socketPath, { force: true });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  fs.chmodSync(socketPath, 0o600);
  driver.close = async () => { wake(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(socketPath, { force: true }); };
  return driver;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => index % 2 ? pairs : [...pairs, [value.replace(/^--/, ''), all[index + 1]]], []));
  process.umask(0o077);
  (async () => {
    if (!args.socket || !args.control || !path.isAbsolute(args.socket) || !path.isAbsolute(args.control)) throw new Error('FAKE_DRIVER_ARGS');
    const driver = await startFakeDriver({ socketPath: args.socket, seq: Number(args.seq ?? 0) });
    const control = http.createServer(async (req, res) => {
      try {
        if (req.method === 'GET' && req.url === '/sent') return answer(res, 200, { ok: true, value: { sent: driver.sent, calls: driver.calls, seq: driver.seq, stateReads: driver.stateReads } });
        const value = await body(req);
        if (req.method === 'POST' && req.url === '/state') { driver.setState(value.state); return answer(res, 200, { ok: true, value: {} }); }
        if (req.method === 'POST' && req.url === '/inject') return answer(res, 200, { ok: true, value: { event: driver.inject(value.event) } });
        if (req.method === 'POST' && req.url === '/files' && typeof value.files === 'boolean') { driver.files = value.files; driver.restarting = true; driver.stateReads = 0; return answer(res, 200, { ok: true, value: {} }); }
        if (req.method === 'POST' && req.url === '/reset') { if (driver.files) driver.restarting = true; driver.files = false; driver.sent.length = 0; driver.calls.length = 0; driver.sendResult('sent'); driver.newerOnce(null); driver.setState('LOGGED_IN'); return answer(res, 200, { ok: true, value: {} }); }
        if (req.method === 'POST' && req.url === '/newer-once' && value.event && typeof value.event === 'object') { driver.newerOnce(value.event); return answer(res, 200, { ok: true, value: {} }); }
        if (req.method === 'POST' && req.url === '/media' && typeof value.mediaId === 'string' && /^[a-f0-9]{32}$/.test(value.mediaId) && typeof value.png === 'string') {
          const png = Buffer.from(value.png, 'base64');
          if (png.length > 65536 || !png.subarray(0, 8).equals(MOCK_PNG.subarray(0, 8))) throw new Error('FAKE_DRIVER_MEDIA');
          driver.putMedia(value.mediaId, png); return answer(res, 200, { ok: true, value: {} });
        }
        if (req.method === 'POST' && req.url === '/send-result' && ['sent', 'failed', 'unknown'].includes(value.status)) { driver.sendResult(value.reason ? { status: value.status, reason: value.reason } : value.status); return answer(res, 200, { ok: true, value: {} }); }
        answer(res, 404, { ok: false });
      } catch { answer(res, 400, { ok: false }); }
    });
    fs.rmSync(args.control, { force: true });
    await new Promise(resolve => control.listen(args.control, resolve)); fs.chmodSync(args.control, 0o600);
    process.stdout.write('fake wechat driver ready\n');
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { control.close(); void driver.close().then(() => process.exit(0)); });
  })().catch(error => { process.stderr.write('fake wechat driver failed: ' + (error.code || error.message) + '\n'); process.exit(1); });
}
