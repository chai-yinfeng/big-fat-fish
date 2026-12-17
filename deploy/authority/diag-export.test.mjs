import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Authority } from '../../authority/src/engine.js';
import { MIGRATIONS } from '../../authority/src/migrations.js';
import { opaquePerson, opaqueStream } from '../../authority/src/context.js';
import { conversationSessionId } from '../../capabilities/conversation/sessions.js';
import { qqRequestId } from '../../capabilities/qq/worker-route.js';
import { wechatRequestId as sourceWechatRequestId } from '../../capabilities/wechat/source.js';
import { sendIdOf } from '../../capabilities/wechat/bridge.js';
import { buildExport, maskEventId, parseArgs, parseTime, pruneOld, wechatRequestId, wechatSendId, withDatabase, conversations, listText, DEFAULT_WINDOW_MS } from './diag-export.mjs';

const script = fileURLToPath(new URL('./diag-export.mjs', import.meta.url));
const project = fileURLToPath(new URL('../../', import.meta.url));
// Visibly fake accounts.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const G1 = `qq:${SELF}:group:999900009001`;
// Built at run time so the file itself holds no key-shaped literal (pre-commit review).
const FAKE_KEY = ['sk', 'MOCKMOCKMOCKMOCKMOCKMOCK'].join('-');
const NOW = Date.UTC(2026, 11, 4, 8, 0, 0), HOUR = 3600_000;
const TEXT = { old: 'MOCK-old-owner-line', recent: 'MOCK-recent-owner-line', reply: 'MOCK-her-reply', other: 'MOCK-other-person-line', group: 'MOCK-group-line', oldRun: 'MOCK-old-session-run', run: 'MOCK-session-note', otherRun: 'MOCK-other-session' };

function fixture(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-diag-'))), base = path.join(temp, 'companion-world-v1'), out = path.join(temp, 'diag');
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  for (const dir of ['operator', 'authority-data', 'conversation-data/sessions', 'qq-data', 'model-data']) fs.mkdirSync(path.join(base, dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(out, { mode: 0o750 });
  const clock = { now: NOW - HOUR };
  const a = new Authority({ file: path.join(base, 'authority-data/authority.sqlite'), clock: () => clock.now });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', { uid: A, actorId: actor(A), streamId: stream(A) });
  const observe = (uid, eventId, text, at, role = 'user', streamId = stream(uid)) => a.observe('qq', { eventId, streamId, actorId: actor(uid), role, text, at }).observationId;
  observe(OWNER, 'onebot:v11:message:1', TEXT.old, NOW - 3 * HOUR);
  const recent = observe(OWNER, 'onebot:v11:message:2', TEXT.recent, NOW - HOUR);
  observe(OWNER, 'onebot:v11:message:3', TEXT.reply, NOW - HOUR + 60_000, 'assistant');
  observe(A, 'onebot:v11:message:4', TEXT.other, NOW - 30 * 60_000);
  a.submit('qq', { proposalId: 'p-recent', observationId: recent, type: 'fact.report', payload: { key: 'MOCK-key', value: 'MOCK-value', quote: TEXT.recent } });
  a.processPending();
  a.close();
  fs.writeFileSync(path.join(base, 'operator/authority.json'), JSON.stringify({ databasePath: '/authority/state/authority.sqlite', credentials: [{ hash: 'f'.repeat(64), role: 'operator' }] }), { mode: 0o600 });
  const sessions = path.join(base, 'conversation-data/sessions');
  fs.writeFileSync(path.join(base, 'operator/conversation.json'), JSON.stringify({ sessionsDir: sessions, callerTokenHash: 'e'.repeat(64) }), { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'operator/qq-bridge.json'), JSON.stringify({ stateFile: path.join(base, 'qq-data/dispatch.json') }), { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'operator/model-gateway.json'), JSON.stringify({ settingsFile: path.join(base, 'model-data/settings.json'), inferenceTokenHash: 'd'.repeat(64) }), { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'model-data/settings.json'), JSON.stringify({ apiKey: FAKE_KEY }), { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'model-data/spend.json'), JSON.stringify({ schema: 1, day: '2026-12-04', spentMicros: 5, reservedMicros: 0, calls: 2, unreported: 0, byTier: {}, tokens: { requests: 2 }, byPerson: { MOCKMOCKMOCKMOCKMOCK01: 5 } }), { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'model-data/usage-ledger.json'), JSON.stringify({ schema: 1, day: '2026-12-04', rows: { chat: { calls: 2 } } }), { mode: 0o600 });
  const session = (uid, runs) => fs.writeFileSync(path.join(sessions, conversationSessionId(stream(uid), 0) + '.jsonl'), runs.map(run => JSON.stringify({ v: 1, ...run }) + '\n').join(''), { mode: 0o600 });
  session(OWNER, [
    { requestId: qqRequestId({ streamId: stream(OWNER), eventId: 'onebot:v11:message:1' }), at: NOW - 3 * HOUR, messages: [{ role: 'user', content: [{ type: 'text', text: TEXT.oldRun }] }] },
    { requestId: qqRequestId({ streamId: stream(OWNER), eventId: 'onebot:v11:message:2' }), at: NOW - HOUR + 30_000, messages: [
      { role: 'user', content: [{ type: 'text', text: TEXT.run }, { type: 'image', mimeType: 'image/png', data: 'MOCKIMAGEDATA' }], timestamp: NOW - HOUR },
      { role: 'assistant', content: [{ type: 'text', text: TEXT.reply }], stopReason: 'stop' }] },
  ]);
  session(A, [{ requestId: 'x', at: NOW - 30 * 60_000, messages: [{ role: 'user', content: [{ type: 'text', text: TEXT.otherRun }] }] }]);
  const records = {
    [qqRequestId({ streamId: stream(OWNER), eventId: 'onebot:v11:message:2' })]: { status: 'sent', memoryEpoch: 0, receipts: [{ messageId: '123', type: 'text' }], messageId: '123' },
    [qqRequestId({ streamId: stream(A), eventId: 'onebot:v11:message:4' })]: { status: 'sent', messageId: '456' },
  };
  fs.writeFileSync(path.join(base, 'qq-data/dispatch.json'), JSON.stringify({ records, budgetNotice: { day: '2026-12-04', status: 'sent', messageId: '9' }, personNotices: { day: '2026-12-04', streams: { [stream(A)]: 'sent' } } }), { mode: 0o600 });
  return { temp, base, out, owner: opaqueStream('qq', stream(OWNER)), other: opaqueStream('qq', stream(A)), personA: opaquePerson(`person:qq:${A}`) };
}
const options = (f, extra = {}) => ({ base: f.base, out: f.out, wide: false, noText: false, list: false, since: NOW - DEFAULT_WINDOW_MS, until: NOW, ...extra });
const everything = built => Object.values(built.files).join('\n');
function snapshot(dir) {
  const files = {};
  (function walk(d) { for (const name of fs.readdirSync(d).sort()) { const p = path.join(d, name), s = fs.lstatSync(p); if (s.isDirectory()) walk(p); else files[path.relative(dir, p)] = [s.mode, fs.readFileSync(p).toString('base64')]; } })(dir);
  return files;
}
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

test('--list names every conversation with console labels and counts, and no message text', t => {
  const f = fixture(t);
  const rows = withDatabase(f.base, db => conversations(db, NOW));
  assert.deepEqual(rows.map(row => [row.label, row.person, row.day]).sort(), [[f.owner, 'owner', 3], [f.other, f.personA, 1]].sort());
  const r = run('--list', '--base', f.base);
  assert.equal(r.status, 0, r.stderr);
  for (const label of [f.owner, f.other, f.personA, 'owner']) assert.ok(r.stdout.includes(label));
  for (const text of Object.values(TEXT)) assert.ok(!r.stdout.includes(text));
  for (const secret of [SELF, OWNER, A]) assert.ok(!r.stdout.includes(secret), 'no account numbers');
  assert.ok(listText(rows).split('\n')[0] === r.stdout.split('\n')[0]);
  assert.deepEqual(fs.readdirSync(f.out), [], '--list writes nothing');
});

test('an export holds only the named conversation, inside its window', t => {
  const f = fixture(t), built = buildExport(options(f, { stream: f.owner }), NOW), all = everything(built);
  assert.ok(all.includes(TEXT.recent) && all.includes(TEXT.reply) && all.includes(TEXT.run));
  for (const text of [TEXT.old, TEXT.oldRun, TEXT.other, TEXT.otherRun]) assert.ok(!all.includes(text), text);
  assert.ok(!all.includes('MOCKIMAGEDATA'), 'image data only as length and hash');
  for (const secret of ['sk-MOCK', 'f'.repeat(64), 'e'.repeat(64), 'd'.repeat(64), 'MOCKMOCKMOCKMOCKMOCK01']) assert.ok(!all.includes(secret), secret);
  const observations = built.files['observations.jsonl'].trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(observations.map(o => [o.role, o.eventId]), [['user', 'onebot:v11:message:2'], ['assistant', 'onebot:v11:message:3']]);
  const sessions = built.files['sessions.jsonl'].trim().split('\n').map(line => JSON.parse(line));
  assert.equal(sessions.length, 1);
  const dispatch = JSON.parse(built.files['dispatch.json'])[f.owner];
  assert.deepEqual(dispatch.records.map(r => [r.eventId, r.record.status]), [['onebot:v11:message:2', 'sent']]);
  assert.deepEqual(dispatch.notices, { ownerBudgetNotice: { day: '2026-12-04', status: 'sent' } });
  const memory = JSON.parse(built.files['memory.json']);
  assert.deepEqual(memory.proposals.map(p => [p.proposalId, p.type, p.status]), [['p-recent', 'fact.report', 'accepted']]);
  assert.ok(memory.memoryItems.length >= 1 && memory.memoryItems.every(m => m.person === 'owner' && !('body' in m)));
  assert.ok(!built.files['memory.json'].includes('MOCK-value'), 'memory metadata only');
  const gateway = JSON.parse(built.files['gateway.json']);
  assert.equal(gateway.spend.personTags, 1); assert.ok(!('byPerson' in gateway.spend));
  const manifest = JSON.parse(built.files['manifest.json']);
  assert.equal(manifest.files['observations.jsonl'].lines, 2);
  assert.equal(manifest.database.level, MIGRATIONS.length);
  // --person: every private conversation of that person, nobody else's.
  const person = everything(buildExport(options(f, { person: f.personA }), NOW));
  assert.ok(person.includes(TEXT.other) && person.includes(TEXT.otherRun) && !person.includes(TEXT.recent) && !person.includes(TEXT.reply));
  assert.ok(JSON.parse(buildExport(options(f, { person: f.personA }), NOW).files['dispatch.json'])[f.other].notices.personShareNotice);
});

test('--no-text keeps the structure and drops every word', t => {
  const f = fixture(t), built = buildExport(options(f, { stream: f.owner, noText: true }), NOW), all = everything(built);
  for (const text of Object.values(TEXT)) assert.ok(!all.includes(text), text);
  const first = JSON.parse(built.files['observations.jsonl'].split('\n')[0]);
  assert.equal(first.text.chars, TEXT.recent.length);
  assert.match(first.text.sha256, /^[a-f0-9]{64}$/);
  const session = JSON.parse(built.files['sessions.jsonl'].trim());
  assert.equal(session.messages[1].role, 'assistant');
  assert.equal(session.messages[1].content[0].text.chars, TEXT.reply.length);
});

test('a secret-shaped value in state stops the export before anything is written', t => {
  const f = fixture(t), file = path.join(f.base, 'qq-data/dispatch.json'), state = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.values(state.records)[0].messageId = FAKE_KEY;
  fs.writeFileSync(file, JSON.stringify(state));
  assert.throws(() => buildExport(options(f, { stream: f.owner }), NOW), error => error.code === 'DIAG_SECRET_SHAPE' && !error.detail.includes('sk-'));
  const r = run('--stream', f.owner, '--base', f.base, '--out', f.out, '--since', new Date(NOW - 2 * HOUR).toISOString().slice(0, 19) + 'Z', '--until', new Date(NOW).toISOString().slice(0, 19) + 'Z');
  assert.equal(r.status, 1); assert.match(r.stderr, /DIAG ERROR DIAG_SECRET_SHAPE/); assert.ok(!r.stderr.includes('sk-'));
  assert.deepEqual(fs.readdirSync(f.out), []);
  // A token hash stored under a token-like key is refused the same way.
  state.records[Object.keys(state.records)[0]] = { status: 'sent', tokenHash: 'abc' };
  fs.writeFileSync(file, JSON.stringify(state));
  assert.throws(() => buildExport(options(f, { stream: f.owner }), NOW), error => error.code === 'DIAG_SECRET_SHAPE');
});

test('the CLI leaves the data root byte for byte as it was and writes 2750/0640 into a new directory', t => {
  const f = fixture(t), before = snapshot(f.base);
  const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
  const r = run('--stream', f.owner, '--base', f.base, '--out', f.out, '--since', iso(NOW - 2 * HOUR), '--until', iso(NOW));
  assert.equal(r.status, 0, r.stderr);
  for (const text of Object.values(TEXT)) assert.ok(!r.stdout.includes(text), 'no text on stdout');
  assert.match(r.stdout, /DIAG EXPORT OK/); assert.match(r.stdout, /48 小时/);
  assert.equal(run('--list', '--base', f.base).status, 0);
  assert.deepEqual(snapshot(f.base), before);
  const [dir] = fs.readdirSync(f.out);
  assert.match(dir, new RegExp(`^\\d{8}T\\d{6}Z-${f.owner}$`));
  assert.equal(fs.statSync(path.join(f.out, dir)).mode & 0o777, 0o750);
  assert.deepEqual(fs.readdirSync(path.join(f.out, dir)).sort(), ['dispatch.json', 'gateway.json', 'manifest.json', 'memory.json', 'observations.jsonl', 'sessions.jsonl']);
  for (const name of fs.readdirSync(path.join(f.out, dir))) assert.equal(fs.statSync(path.join(f.out, dir, name)).mode & 0o777, 0o640);
  // A missing output directory: a clear error with the owner's preparation commands, nothing else attempted.
  const missing = run('--stream', f.owner, '--base', f.base, '--out', path.join(f.temp, 'nope'));
  assert.equal(missing.status, 1); assert.match(missing.stderr, /DIAG_OUT_UNAVAILABLE/); assert.match(missing.stderr, /tmpfiles\.d\/companion-diag\.conf/);
  assert.ok(!fs.existsSync(path.join(f.temp, 'nope')));
});

test('an account number inside an event id (a QQ poke) never leaves in the export; message ids stay', t => {
  const f = fixture(t);
  const a = new Authority({ file: path.join(f.base, 'authority-data/authority.sqlite'), clock: () => NOW - HOUR });
  const poke = `onebot:v11:poke:${OWNER}:${(NOW - HOUR) / 1000}`;
  const id = a.observe('qq', { eventId: poke, streamId: stream(OWNER), actorId: actor(OWNER), role: 'user', text: '[戳一戳]', at: NOW - HOUR + 1 }).observationId;
  a.submit('qq', { proposalId: 'p-poke', observationId: id, type: 'fact.report', payload: { key: 'MOCK-poke', value: 'MOCK-poke', quote: 'MOCK-poke' } });
  a.processPending(); a.close();
  const file = path.join(f.base, 'qq-data/dispatch.json'), state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.records[qqRequestId({ streamId: stream(OWNER), eventId: poke })] = { status: 'sent', messageId: '777' };
  fs.writeFileSync(file, JSON.stringify(state));
  for (const noText of [false, true]) {
    const built = buildExport(options(f, { stream: f.owner, noText }), NOW);
    for (const name of ['observations.jsonl', 'dispatch.json', 'memory.json', 'manifest.json']) assert.ok(!built.files[name].includes(OWNER), name);
    const marks = new Set([...everything(built).matchAll(/onebot:v11:poke:(acct-[a-f0-9]{8}):/g)].map(m => m[1]));
    assert.equal(marks.size, 1, 'the same account, the same mark across files');
    assert.ok(built.files['observations.jsonl'].includes('onebot:v11:message:2'), 'message ids unchanged');
  }
  // The mark depends on a per-export salt; WeChat codes are left alone.
  assert.notEqual(maskEventId(poke, 'a'), maskEventId(poke, 'b'));
  assert.equal(maskEventId('wechat:group:Z12:3', 'a'), 'wechat:group:Z12:3');
});

test('windows: default 2 hours, Beijing or ISO times, more than 72 hours only with --wide', () => {
  const now = NOW;
  assert.equal(parseArgs(['--stream', 's-abcdef'], now).since, now - 2 * HOUR);
  assert.equal(parseTime('2026-12-04 16:00', now), NOW);  // 16:00 Beijing = 08:00 UTC
  assert.equal(parseTime('2026-12-04T08:00:00Z', now), NOW);
  assert.equal(parseTime('16:00', now), NOW);
  assert.throws(() => parseArgs(['--stream', 's-abcdef', '--since', '2026-12-01 00:00', '--until', '2026-12-04 16:00'], now), error => error.code === 'DIAG_WINDOW_TOO_WIDE');
  assert.equal(parseArgs(['--stream', 's-abcdef', '--since', '2026-12-01 00:00', '--until', '2026-12-04 16:00', '--wide'], now).wide, true);
  assert.throws(() => parseArgs(['--stream', 's-abcdef', '--person', 'owner'], now), error => error.code === 'DIAG_ARGUMENTS');
  assert.throws(() => parseArgs(['--stream', 'qq:1:private:2'], now), error => error.code === 'DIAG_ARGUMENTS');
  assert.throws(() => parseArgs(['--stream', 's-abcdef', '--since', 'yesterday'], now), error => error.code === 'DIAG_TIME');
  const r = run('--stream', 's-abcdef', '--since', '2026-11-01 00:00');
  assert.equal(r.status, 1); assert.match(r.stderr, /DIAG_WINDOW_TOO_WIDE/);
});

test('a group is exported only when named itself and enabled; --person never includes one', t => {
  const f = fixture(t);
  const a = new Authority({ file: path.join(f.base, 'authority-data/authority.sqlite'), clock: () => NOW - HOUR });
  a.enableGroup({ capabilityId: 'qq', streamId: G1 });
  a.syncGroupMembers('qq', { streamId: G1, complete: true, members: [{ actorId: actor(A), name: 'MOCK-A', joinedAt: 1 }] });
  a.observe('qq', { eventId: 'onebot:v11:message:9', streamId: G1, actorId: actor(A), role: 'user', text: TEXT.group, at: NOW - HOUR });
  a.disableGroup({ capabilityId: 'qq', streamId: G1 });
  a.close();
  const group = opaqueStream('qq', G1);
  assert.throws(() => buildExport(options(f, { stream: group }), NOW), error => error.code === 'DIAG_STREAM_NOT_EXPORTABLE');
  assert.ok(!everything(buildExport(options(f, { person: f.personA }), NOW)).includes(TEXT.group));
  const b = new Authority({ file: path.join(f.base, 'authority-data/authority.sqlite'), clock: () => NOW });
  b.enableGroup({ capabilityId: 'qq', streamId: G1 }); b.close();
  const built = buildExport(options(f, { stream: group }), NOW), line = JSON.parse(built.files['observations.jsonl'].trim());
  assert.equal(line.text, TEXT.group); assert.match(line.member, /^m-[a-f0-9]{6}$/);
  assert.ok(!everything(built).includes(TEXT.other));
});

test('old exports of this tool are pruned after 48 hours; anything else in the directory stays', t => {
  const f = fixture(t);
  for (const name of ['20261201T000000Z-s-aaaaaa', '20261204T070000Z-s-bbbbbb', 'notes']) fs.mkdirSync(path.join(f.out, name));
  assert.equal(pruneOld(f.out, NOW), 1);
  assert.deepEqual(fs.readdirSync(f.out).sort(), ['20261204T070000Z-s-bbbbbb', 'notes']);
});

test('the WeChat ids computed here match capabilities/wechat (not in a release)', () => {
  const observation = { streamId: 'wechat:private:MOCK', eventId: 'wechat:event:1' };
  assert.equal(wechatRequestId(observation), sourceWechatRequestId(observation));
  for (const index of [0, 1, 7]) assert.equal(wechatSendId(wechatRequestId(observation), index), sendIdOf(wechatRequestId(observation), index));
});

test('in a release layout the script needs only files a release carries', t => {
  const f = fixture(t), release = path.join(f.temp, 'authority-0.0.0-000000000000');
  // The modules diag-export imports, at the paths build-release.mjs gives them.
  for (const [from, to] of [['authority/src', 'authority/src'], ['capabilities/conversation/sessions.js', 'capabilities/conversation/sessions.js'], ['capabilities/qq/worker-route.js', 'capabilities/qq/worker-route.js'], ['deploy/authority/diag-export.mjs', 'ops/diag-export.mjs']]) {
    fs.cpSync(path.join(project, from), path.join(release, to), { recursive: true });
  }
  fs.writeFileSync(path.join(release, 'source-manifest.json'), JSON.stringify({ productVersion: '0.0.0', releaseName: 'authority-0.0.0-000000000000', sourceRevision: '0'.repeat(40) }));
  const list = spawnSync(process.execPath, [path.join(release, 'ops/diag-export.mjs'), '--list', '--base', f.base], { encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr); assert.ok(list.stdout.includes(f.owner));
  const r = spawnSync(process.execPath, [path.join(release, 'ops/diag-export.mjs'), '--stream', f.owner, '--base', f.base, '--out', f.out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(f.out, fs.readdirSync(f.out)[0], 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.release, { name: 'authority-0.0.0-000000000000', version: '0.0.0', sourceRevision: '0'.repeat(40) });
  // build-release.mjs copies all of them.
  const builder = fs.readFileSync(path.join(project, 'deploy/authority/build-release.mjs'), 'utf8');
  for (const needle of ["'authority/src'", "'capabilities/qq'", "'sessions.js'", "'diag-export.mjs'"]) assert.ok(builder.includes(needle), needle);
});
