import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const PRIVATE = 'qq:100:private:MOCK-200', GROUP = 'qq:100:group:MOCK-999', WECHAT = 'wechat:MOCK-acct:private:MOCK-小红';
const DAY = 86400000, now = Date.now();

/** A temporary database with the observations table as Authority has it, and rows of three conversations. */
function database(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-tone-metrics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'authority.sqlite'), db = new DatabaseSync(file);
  db.exec("CREATE TABLE observations(id TEXT PRIMARY KEY,capability_id TEXT NOT NULL,stream_id TEXT NOT NULL,event_id TEXT NOT NULL,canonical TEXT NOT NULL,body TEXT NOT NULL,entity_id TEXT NOT NULL DEFAULT 'e',forgotten INTEGER NOT NULL DEFAULT 0)");
  let n = 0;
  const add = (streamId, role, eventId, text, at, extra = {}) => {
    const body = JSON.stringify({ eventId, streamId, actorId: role === 'assistant' ? 'qq:model' : 'qq:100:user:MOCK-200', role, text, at, ...extra.body });
    db.prepare('INSERT INTO observations(id,capability_id,stream_id,event_id,canonical,body,forgotten) VALUES(?,?,?,?,?,?,?)').run(`o${++n}`, 'qq', streamId, eventId, body, body, extra.forgotten ? 1 : 0);
  };
  let at = now - DAY / 2;
  const user = (streamId, text, extra) => add(streamId, 'user', `onebot:v11:message:${++at}`, text, at, extra);
  const her = (streamId, text) => add(streamId, 'assistant', `qq:sent:${++at}`, text, at);
  // Private QQ: four turns of hers.
  user(PRIVATE, 'MOCK-在吗'); user(PRIVATE, 'MOCK-吃了没');          // a burst: one turn of theirs, 15 characters
  her(PRIVATE, '在呢（笑）');                                          // 5 characters, an aside, one message
  user(PRIVATE, 'MOCK-今天好累啊');
  her(PRIVATE, '辛苦了。'); her(PRIVATE, '其实你可以早点睡？');         // two messages, 13 characters, ends with a question
  user(PRIVATE, '[QQ图片消息]', { body: { origin: 'attachment' } });  // nothing typed
  her(PRIVATE, '好看。'); her(PRIVATE, '不过说实话……'); her(PRIVATE, '哪拍的');  // three messages
  add(PRIVATE, 'assistant', 'qq:undelivered:x', '[送达情况：没有发出]', ++at);  // not a sent message: ignored
  user(PRIVATE, 'MOCK-秘密', { forgotten: true });                     // forgotten: ignored
  user(PRIVATE, 'MOCK-几点见');
  her(PRIVATE, '下午（3点）见');                                       // a bracket with a digit is not an aside
  // A group: one turn.
  user(GROUP, 'MOCK-群里的话'); her(GROUP, '好呀');
  // WeChat: one turn of hers, and an older one outside a one-day window.
  add(WECHAT, 'user', 'wechat:recv:old', 'MOCK-很久以前', now - 3 * DAY);
  add(WECHAT, 'assistant', 'wechat:sent:old', '很久以前的回复。', now - 3 * DAY + 1);
  user(WECHAT, 'MOCK-你好'); add(WECHAT, 'assistant', `wechat:sent:${++at}`, '你好呀', at);
  db.close();
  return file;
}
const run = (...args) => spawnSync(process.execPath, [path.join(here, 'tone-metrics.mjs'), ...args], { encoding: 'utf8' });

test('tone metrics: numbers per conversation and in total, from a database opened read-only', t => {
  const file = database(t), before = fs.readFileSync(file);
  const result = run(file, '--salt', 'MOCK-salt');
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.days, null);
  assert.deepEqual(out.conversations.map(c => [c.channel, c.kind, c.herTurns]), [['qq', 'private', 4], ['wechat', 'private', 2], ['qq', 'group', 1]]);
  const qq = out.conversations[0];
  assert.match(qq.label, /^[0-9a-f]{6}$/);
  assert.deepEqual(qq.messagesPerTurn, { one: 2, two: 1, threeOrMore: 1 });
  // Her turns: 5, 13, 13 (好看。不过说实话……哪拍的), 7 characters; nearest-rank median and P90.
  assert.deepEqual([qq.herCharsMedian, qq.herCharsP90], [7, 13]);
  assert.equal(qq.shortTurnShare, 0.5);
  assert.equal(qq.questionEndShare, 0.25);
  assert.equal(qq.periodEndMessageShare, round(2 / 7));
  assert.equal(qq.asideTurnShare, 0.25);
  assert.deepEqual(qq.catchphraseTurnShare, { 不过: 0.25, 说实话: 0.25, 说真的: 0, 其实: 0.25, '……': 0.25 });
  // Their turns: a burst (15), 10, nothing typed (0), 8; the forgotten line is not there.
  assert.deepEqual([qq.theirTurns, qq.theirCharsMedian], [4, 8]);
  assert.equal(out.total.herTurns, 7);
  assert.deepEqual(out.total.messagesPerTurn, { one: 5, two: 1, threeOrMore: 1 });
  // The same salt gives the same labels; the database file is untouched.
  assert.deepEqual(JSON.parse(run(file, '--salt', 'MOCK-salt').stdout).conversations.map(c => c.label), out.conversations.map(c => c.label));
  assert.ok(fs.readFileSync(file).equals(before));
});

test('tone metrics: a day window; never a message text, an account, a stream id or a name in the output', t => {
  const file = database(t);
  const out = JSON.parse(run(file, '--days', '1').stdout);
  assert.equal(out.days, 1);
  assert.equal(out.conversations.find(c => c.channel === 'wechat').herTurns, 1);
  const all = run(file).stdout;
  for (const secret of ['MOCK', '在呢', '辛苦', '好看', '你好呀', '100', '200', '999', 'qq:', 'wechat:', '小红', 'private:', 'sent:']) assert.ok(!all.includes(secret), secret);
  // Labels differ between runs without a salt: they cannot be traced back.
  assert.notDeepEqual(JSON.parse(run(file).stdout).conversations.map(c => c.label), JSON.parse(all).conversations.map(c => c.label));
});

test('tone metrics: a bad argument or an unreadable database says only so', t => {
  assert.equal(run().status, 2);
  assert.equal(run('x.sqlite', '--days', 'abc').status, 2);
  const missing = run(path.join(os.tmpdir(), 'fish-no-such-dir', 'none.sqlite'));
  assert.equal(missing.status, 1); assert.equal(missing.stdout, ''); assert.match(missing.stderr, /^DATABASE_UNREADABLE\n$/);
});

function round(value) { return Math.round(value * 1000) / 1000; }
