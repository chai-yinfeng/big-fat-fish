import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionStore, conversationSessionId, forget, COMPACT_BYTES, KEEP_BYTES } from './sessions.js';
import { activeDialogue } from './window.js';

function dir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-sessions-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^fish-sessions-/); fs.rmSync(root, { recursive: true }); });
  const sessions = path.join(root, 'sessions'); fs.mkdirSync(sessions, { mode: 0o700 });
  return { root, sessions };
}
const SESSION = conversationSessionId('MOCK-stream', 0);
/** One stored run: the person's message and her reply, `pad` characters of MOCK text each. */
const run = (n, pad = 200) => ({ requestId: 'req-' + n, at: 1000 + n, messages: [
  { role: 'user', content: [{ type: 'text', text: `MOCK ${n} ` + 'x'.repeat(pad) }], timestamp: 1000 + n },
  { role: 'assistant', content: [{ type: 'text', text: `MOCK reply ${n} ` + '好'.repeat(pad) }] },
] });
const append = (store, value) => store.append(SESSION, store.load(SESSION).validBytes, value);

test('the defaults: a session file is rewritten past 8 MB and keeps 1 MB, far more than any replay window', () => {
  assert.deepEqual([COMPACT_BYTES, KEEP_BYTES], [8 * 1024 * 1024, 1024 * 1024]);
  // Her work time's window (3 × 16000 serialized characters) at 4 bytes a character is still well inside what is kept.
  assert.ok(3 * 16000 * 4 * 2 < KEEP_BYTES);
  assert.throws(() => new SessionStore('/tmp/x', { compactBytes: 10, keepBytes: 10 }), { code: 'SESSION_STORE_CONFIG' });
});

test('past its size a session file is rewritten with its newest whole runs only; the window, the latest run and its delivery are unchanged', t => {
  const { sessions } = dir(t), logs = [];
  const store = new SessionStore(sessions, { compactBytes: 40000, keepBytes: 12000, log: line => logs.push(line) });
  const file = store.file(SESSION);
  // The same runs, never rewritten, to compare with.
  const whole = new SessionStore(fs.mkdtempSync(path.join(sessions, '..', 'whole-')));
  for (let n = 0; n < 60; n++) {
    for (const each of [store, whole]) {
      append(each, run(n));
      if (n % 7 === 0) append(each, { requestId: 'req-' + n, at: 2000 + n, messages: [], delivery: { parts: [{ status: 'sent' }] } });
    }
    assert.ok(fs.statSync(file).size <= 40000 + 2000, 'never much past the size');
  }
  const full = whole.load(SESSION).messages, loaded = store.load(SESSION);
  assert.equal(loaded.validBytes, fs.statSync(file).size);
  assert.ok(loaded.messages.length < full.length, 'older runs went');
  // What is kept is the end of the transcript, whole runs, beginning with a person's message.
  assert.deepEqual(loaded.messages, full.slice(-loaded.messages.length));
  assert.equal(loaded.messages[0].role, 'user');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).delivery, undefined, 'the kept part starts at a run');
  // The replay window lies inside what is kept.
  const window = activeDialogue(full, 4000), kept = activeDialogue(loaded.messages, 4000);
  assert.deepEqual(kept.slice(-window.length), window);
  // The latest run is still the one replayed after a channel restart, and takes its delivery report.
  assert.deepEqual(loaded.last, { requestId: 'req-59', delivered: false, text: 'MOCK reply 59 ' + '好'.repeat(200) });
  append(store, { requestId: 'req-59', at: 3000, messages: [], delivery: { parts: [{ status: 'sent' }] } });
  assert.equal(store.load(SESSION).last.delivered, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual([fs.readdirSync(sessions), logs], [[path.basename(file)], []]);
  assert.ok(fs.statSync(whole.file(SESSION)).size > 40000);
});

test('a rewrite that fails leaves the file as it was and the run stored; a rewrite a crash left behind goes when the session is forgotten', t => {
  const { root, sessions } = dir(t), logs = [];
  const store = new SessionStore(sessions, { compactBytes: 4000, keepBytes: 1500, log: line => logs.push(line) });
  const file = store.file(SESSION);
  fs.mkdirSync(file + '.compacting');
  for (let n = 0; n < 12; n++) append(store, run(n, 100));
  assert.equal(store.load(SESSION).messages.length, 24, 'every run is stored');
  assert.ok(logs.length > 0 && logs.every(line => /^conversation session not compacted: /.test(line)));
  fs.rmdirSync(file + '.compacting');
  append(store, run(12, 100));
  assert.ok(store.load(SESSION).messages.length < 26, 'the next append rewrites it');
  // As a crash between writing and renaming leaves it: the old file and a complete rewrite beside it.
  fs.writeFileSync(file + '.compacting', fs.readFileSync(file), { mode: 0o600 });
  assert.equal(store.remove(SESSION), true);
  assert.deepEqual(fs.readdirSync(sessions), []);
  // Offline forgetting (purge-execution) removes one too, and counts sessions only.
  fs.writeFileSync(file, '', { mode: 0o600 });
  fs.writeFileSync(file + '.compacting', '', { mode: 0o600 });
  const plan = { memoryEpoch: 1, affectedStreams: [{ capabilityId: 'qq', streamId: 'MOCK-stream' }] };
  const storage = { sessionsRoot: 'conversation-data/sessions' }, base = path.join(root, 'base');
  fs.mkdirSync(path.join(base, 'conversation-data'), { recursive: true });
  fs.renameSync(sessions, path.join(base, 'conversation-data/sessions'));
  const inside = (_, target) => target;
  assert.deepEqual(forget(plan, { base, storage, inside, dryRun: true }), { sessionsRemoved: 1 });
  assert.deepEqual(forget(plan, { base, storage, inside }), { sessionsRemoved: 1 });
  assert.deepEqual(fs.readdirSync(path.join(base, 'conversation-data/sessions')), []);
});
