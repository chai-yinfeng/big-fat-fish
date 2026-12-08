import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { groupCode, groupStream } from '../group.js';

// Her night on WeChat, as on QQ (capabilities/qq/test/sleep.test.js). Visibly fake titles and accounts.
const TITLE = 'MOCK-家人群', STREAM = groupStream(groupCode(TITLE));
const NIGHT_TEXT = '[你睡着时对方发来的消息，夜里收下的，你还没有回过：]\nMOCK 睡了吗';
const morning = (id, account, extra) => ({ id, kind: 'morning', streamId: 'wechat:private:' + account, memoryEpoch: 0, text: NIGHT_TEXT, queryText: 'MOCK 睡了吗', evidence: [{ ref: 'obs-1', eventId: 'wechat:e1', role: 'user' }], ...extra });

test('asleep: a private message is kept by Authority and nothing else happens; a call in a group is silence; no heartbeat', async t => {
  const f = await fixture(t);
  f.authority.groupStreams = [STREAM]; await f.bridge.refreshGroups();
  f.authority.asleep = true;
  f.say('Z01', 'MOCK 睡了吗'); f.say('Z01', 'MOCK 晚安'); await f.exchange();
  assert.deepEqual(f.authority.kept.map(value => [value.streamId, value.role, value.text]), [['wechat:private:Z01', 'user', 'MOCK 睡了吗'], ['wechat:private:Z01', 'user', 'MOCK 晚安']]);
  assert.deepEqual([f.requests.length, f.observations.length, f.driver.sent.length, f.records().map(record => record.status)], [0, 0, 0, ['night', 'night']]);
  for (const text of ['MOCK 一', 'MOCK 二', '大肥鱼在吗']) f.groupSay(TITLE, 'MOCK-小明', text);
  await f.exchange();
  assert.deepEqual([f.requests.length, f.logs.filter(line => line === 'wechat group limited: asleep').length, await f.beat()], [0, 1, 0]);
  // Awake: the next message gets its turn as usual.
  f.authority.asleep = false;
  f.say('Z01', 'MOCK 早'); await f.exchange();
  assert.deepEqual([f.requests.length, f.driver.sent.length], [1, 1]);
  // And the group's lines of the night would make a heartbeat now.
  assert.equal(await f.beat(), 1);
});

test('her morning turn: the night\'s messages are the turn, nothing observed again; she may say nothing; never a malformed one', async t => {
  const f = await fixture(t);
  const later = f.now + 600000;
  f.executor.reply = () => 'MOCK 早';
  f.authority.initiations.push(morning('m1', 'Z05', { expiresAt: later }));
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual(f.requests[0].input, { text: NIGHT_TEXT, queryText: 'MOCK 睡了吗', evidence: [{ ref: 'obs-1', eventId: 'wechat:e1', role: 'user' }], morning: true });
  assert.deepEqual([f.driver.sent.map(s => [s.account, s.text]), f.observations.map(o => o.role), f.acks], [[['Z05', 'MOCK 早']], ['assistant'], [{ id: 'm1', outcome: 'sent' }]]);
  f.executor.reply = () => '<不说>';
  f.authority.initiations.push(morning('m2', 'Z00', { expiresAt: later }));
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual([f.driver.sent.length, f.acks.at(-1)], [1, { id: 'm2', outcome: 'declined' }]);
  f.authority.initiations.push(morning('b1', 'Z05', { expiresAt: later, evidence: [{ ref: 'x', eventId: 'wechat:sent:1', role: 'assistant' }] }), morning('b2', 'Z05', { expiresAt: later, streamId: 'qq:1:private:2' }));
  await f.bridge.pollInitiations(); await f.settle(); await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual([f.requests.length, f.acks.slice(2)], [2, [{ id: 'b1', outcome: 'dropped:target' }, { id: 'b2', outcome: 'dropped:target' }]]);
});
