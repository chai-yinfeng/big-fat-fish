import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Authority } from '../src/engine.js';
import { createOperatorServer } from '../src/operator.js';
import { readInbox, INBOX_FILE, INBOX_MAX_BYTES, INBOX_KEY } from '../src/persona-inbox.js';

const BUNDLE = { kind: 'big-fat-fish/persona-cards', version: 1, cards: [{ title: 'MOCK-乙卡', tags: ['MOCK-嘴直'], summary: 'MOCK-简介', persona: { name: 'MOCK-乙', userCallName: '你' } }] };
const sha = text => createHash('sha256').update(text).digest('hex');
const token = 'o'.repeat(43);

async function fixture(t, { inbox = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-inbox-')));
  const dir = path.join(root, 'inbox'), socketPath = path.join(root, 'operator.sock');
  fs.mkdirSync(dir);
  const authority = new Authority({ file: path.join(root, 'world.sqlite'), persona: { name: 'MOCK-甲' } });
  const app = createOperatorServer({ authority, socketPath, tokenHash: sha(token), origins: [], ...(inbox ? { personaInboxDir: dir } : {}) });
  await app.start();
  t.after(async () => { await app.close(); authority.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const call = (method, target, data, key = token) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: target, method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }); req.on('error', reject); req.end(data ? JSON.stringify(data) : undefined);
  });
  const write = text => fs.writeFileSync(path.join(dir, INBOX_FILE), text, { mode: 0o640 });
  return { root, dir, authority, call, write };
}

test('persona inbox: not configured, the route says so and confirming is an unknown operation', async t => {
  const f = await fixture(t, { inbox: false });
  f.write(JSON.stringify(BUNDLE));
  assert.deepEqual((await f.call('GET', '/persona/inbox')).body, { ok: true, value: { enabled: false } });
  const confirm = await f.call('POST', '/persona/inbox/confirm', { sha256: sha(JSON.stringify(BUNDLE)) });
  assert.equal(confirm.status, 404);
  assert.equal(f.authority.personaInboxImported(), null);
});

test('persona inbox: the operator token is required, like the card routes', async t => {
  const f = await fixture(t);
  f.write(JSON.stringify(BUNDLE));
  assert.equal((await f.call('GET', '/persona/inbox', undefined, 'x'.repeat(43))).status, 401);
  assert.equal((await f.call('POST', '/persona/inbox/confirm', { sha256: sha(JSON.stringify(BUNDLE)) }, 'x'.repeat(43))).status, 401);
  assert.equal(f.authority.personaInboxImported(), null);
});

test('persona inbox: an empty inbox, then a bundle pending with its sha256, time and text', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.call('GET', '/persona/inbox')).body.value, { enabled: true, state: 'none' });
  const text = JSON.stringify(BUNDLE, null, 2) + '\n';
  f.write(text);
  const mtime = Math.floor(fs.statSync(path.join(f.dir, INBOX_FILE)).mtimeMs);
  assert.deepEqual((await f.call('GET', '/persona/inbox')).body.value, { enabled: true, state: 'pending', sha256: sha(text), mtime, source: text });
});

test('persona inbox: a link, something not a file, an oversized file and invalid JSON are refused', async t => {
  const f = await fixture(t);
  const target = path.join(f.root, 'elsewhere.json'), file = path.join(f.dir, INBOX_FILE);
  fs.writeFileSync(target, JSON.stringify(BUNDLE));
  fs.symlinkSync(target, file);
  assert.deepEqual((await f.call('GET', '/persona/inbox')).body.value, { enabled: true, state: 'invalid', reason: 'symlink' });
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.deepEqual((await f.call('GET', '/persona/inbox')).body.value, { enabled: true, state: 'invalid', reason: 'not_file' });
  fs.rmdirSync(file);
  f.write(' '.repeat(INBOX_MAX_BYTES - 2) + '{}');
  assert.equal(readInbox(f.dir).state, 'ready');
  f.write(' '.repeat(INBOX_MAX_BYTES - 1) + '{}');
  assert.deepEqual((await f.call('GET', '/persona/inbox')).body.value, { enabled: true, state: 'invalid', reason: 'too_large' });
  f.write('{"kind":');
  assert.deepEqual((await f.call('GET', '/persona/inbox')).body.value, { enabled: true, state: 'invalid', reason: 'invalid_json' });
  f.write(Buffer.from([0x7b, 0xff, 0x7d]));
  assert.deepEqual((await f.call('GET', '/persona/inbox')).body.value, { enabled: true, state: 'invalid', reason: 'invalid_json' });
  // None of them can be confirmed.
  assert.equal((await f.call('POST', '/persona/inbox/confirm', { sha256: sha('{"kind":') })).status, 409);
  assert.equal(f.authority.personaInboxImported(), null);
});

test('persona inbox: confirming another sha256 is refused; the previewed one is recorded and no longer pending', async t => {
  const f = await fixture(t);
  const first = JSON.stringify(BUNDLE), second = JSON.stringify({ ...BUNDLE, cards: [{ ...BUNDLE.cards[0], summary: 'MOCK-换了' }] });
  f.write(first);
  const previewed = (await f.call('GET', '/persona/inbox')).body.value;
  assert.equal(previewed.sha256, sha(first));
  // The file was replaced after the preview: the previewed sha256 no longer matches what is there.
  f.write(second);
  const stale = await f.call('POST', '/persona/inbox/confirm', { sha256: previewed.sha256 });
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.reason], [409, 'CONFLICT', 'inbox_changed']);
  assert.equal(f.authority.personaInboxImported(), null);
  assert.equal((await f.call('POST', '/persona/inbox/confirm', { sha256: 'x' })).status, 409);
  assert.equal((await f.call('POST', '/persona/inbox/confirm', { sha256: sha(second), extra: 1 })).status, 400);
  // The file there now, confirmed with its own sha256.
  const cardsBefore = JSON.stringify(f.authority.listPersonaCards());
  const done = await f.call('POST', '/persona/inbox/confirm', { sha256: sha(second) });
  assert.equal(done.status, 200);
  assert.equal(done.body.value.sha256, sha(second));
  assert.ok(Number.isSafeInteger(done.body.value.importedAt));
  // Recording changes no card.
  assert.equal(JSON.stringify(f.authority.listPersonaCards()), cardsBefore);
  const after = (await f.call('GET', '/persona/inbox')).body.value;
  assert.deepEqual(after, { enabled: true, state: 'imported', sha256: sha(second), mtime: after.mtime, importedAt: done.body.value.importedAt });
  assert.equal(after.source, undefined);
  assert.ok(f.authority.snapshot().audit.some(entry => entry.type === 'persona.inbox.imported' && entry.sha256 === sha(second)));
  // A new file is pending again.
  f.write(first);
  assert.equal((await f.call('GET', '/persona/inbox')).body.value.state, 'pending');
});

test('persona inbox: Authority never writes, removes or moves anything in the inbox', async t => {
  const f = await fixture(t);
  const text = JSON.stringify(BUNDLE);
  f.write(text);
  // Read-only for the test process too, as the inbox is for the Authority (group read, no write).
  fs.chmodSync(f.dir, 0o550);
  try {
    const before = fs.readdirSync(f.dir).map(name => [name, fs.statSync(path.join(f.dir, name)).mtimeMs]);
    await f.call('GET', '/persona/inbox');
    assert.equal((await f.call('POST', '/persona/inbox/confirm', { sha256: sha(text) })).status, 200);
    await f.call('GET', '/persona/inbox');
    assert.deepEqual(fs.readdirSync(f.dir).map(name => [name, fs.statSync(path.join(f.dir, name)).mtimeMs]), before);
  } finally { fs.chmodSync(f.dir, 0o750); }
  assert.equal(fs.readFileSync(path.join(f.dir, INBOX_FILE), 'utf8'), text);
  assert.equal(JSON.parse(f.authority.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(INBOX_KEY).value).sha256, sha(text));
});

test('persona inbox: an inbox directory that is not absolute is refused', () => {
  assert.throws(() => createOperatorServer({ authority: {}, socketPath: '/tmp/x.sock', tokenHash: 'b'.repeat(64), origins: [], personaInboxDir: 'relative' }), /Invalid operator configuration/);
});
