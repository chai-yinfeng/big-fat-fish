import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './fixture.mjs';
import { eventFromDriver, GROUP_FACTS, GROUP_NOTICES } from '../source.js';
import { GROUP, groupFrom, groupCode, groupStream, memberActor } from '../group.js';
import { heartbeatHeld, HEARTBEAT_HEAD } from '../../channels/groups.js';
import { validate } from '../config.js';
import { groupHead } from '../../channels/group.js';
import { GROUP_CALLED, DECLINE_MARK } from '../../conversation/executor.js';
import { opaqueMember } from '../../../authority/src/context.js';
import { channel } from '../../channels/index.js';

// Visibly fake titles and nicknames.
const TITLE = 'MOCK-家人群', CODE = groupCode(TITLE), STREAM = groupStream(CODE);
const OCR_LINE = channel('wechat').turnPolicy.ocr;
const label = nickname => opaqueMember('wechat', STREAM, memberActor(CODE, nickname));
const shown = (nickname, text, called = false) => `[${called ? `${GROUP_CALLED} · ` : ''}${nickname}〔${label(nickname)}〕] ${text}`;
async function enabled(t, options) {
  const f = await fixture(t, options);
  f.authority.groupStreams = [STREAM]; await f.bridge.refreshGroups();
  return f;
}

test('a group event: an opaque stream from the normalized title, a member actor from the group and the nickname; neither title nor nickname is an identifier', () => {
  const event = eventFromDriver({ seq: 5, eventId: `wechat:group:${TITLE}:5`, account: 'group:' + TITLE, kind: 'text', text: '周末去爬山', ocrConfidence: 0.9, at: '2026-12-02T08:00:00.000Z', group: { title: TITLE, speaker: ' MOCK-小明 ', mentionsSelf: false, memberCount: 8 } });
  assert.match(event.group.streamId, /^wechat:group:[0-9a-f]{16}$/);
  assert.deepEqual(event.group, { title: TITLE, code: CODE, streamId: STREAM, speaker: 'MOCK-小明', actorId: memberActor(CODE, 'MOCK-小明'), mentionsSelf: false, memberCount: 8 });
  assert.deepEqual(event.message.observation, { eventId: `wechat:group:${CODE}:5`, streamId: STREAM, actorId: memberActor(CODE, 'MOCK-小明'), role: 'user', at: Date.parse('2026-12-02T08:00:00.000Z'), text: '周末去爬山', origin: 'screen-ocr', confidence: 0.9 });
  for (const id of [event.group.streamId, event.group.actorId, event.message.observation.eventId]) assert.ok(!id.includes('MOCK') && /^[A-Za-z0-9:._-]{1,128}$/.test(id), id);
  // The same title written differently is the same group; another title, another group. A changed nickname is a new member.
  assert.deepEqual([groupCode(' MOCK-家人群  '), groupCode('ＭＯＣＫ-家人群')], [CODE, CODE]);
  assert.notEqual(groupCode('MOCK-家人群2'), CODE);
  assert.equal(memberActor(CODE, 'MOCK-小明'), memberActor(CODE, ' MOCK-小明'));
  assert.notEqual(memberActor(CODE, 'MOCK-小明'), memberActor(CODE, 'MOCK-小明明'));
  assert.notEqual(memberActor(CODE, 'MOCK-小明'), memberActor(groupCode('MOCK-同学群'), 'MOCK-小明'));
  assert.match(label('MOCK-小明'), /^m-[0-9a-f]{6}$/);
  // A picture is a fixed line; anything that is not a member's message, or not the contract's shape, is not taken.
  const base = { seq: 6, eventId: `wechat:group:${TITLE}:6`, account: 'group:' + TITLE, group: { title: TITLE, speaker: 'MOCK-小明' } };
  assert.deepEqual([eventFromDriver({ ...base, kind: 'image' }).message.observation.text, eventFromDriver({ ...base, kind: 'image' }).message.observation.origin], [GROUP_FACTS.image, 'attachment']);
  for (const bad of [{ kind: 'recall' }, { kind: 'gap' }, { kind: 'text', text: '   ' }, { kind: 'text', text: '在', eventId: 'wechat:group:X:6' }, { kind: 'text', text: '在', group: { title: 'MOCK-别的群', speaker: 'MOCK-小明' } },
    { kind: 'text', text: '在', group: { title: TITLE, speaker: '  ' } }, { kind: 'text', text: '在', group: null }, { kind: 'text', text: '在', account: 'group:', eventId: 'wechat:group::6', group: { title: '', speaker: 'MOCK-小明' } }]) assert.equal(eventFromDriver({ ...base, ...bad }), null, JSON.stringify(bad));
});

test('an enabled group: lines nobody called her with stay in the bridge; a call is answered with them as context, all recorded, the reply sent to the group', async t => {
  const f = await enabled(t);
  f.groupSay(TITLE, 'MOCK-小明', '周末去不去爬山'); f.groupSay(TITLE, 'MOCK-小红', '我去 [笑]', { ocrConfidence: 0.5 });
  await f.exchange();
  // Not called: nothing reaches Authority, a model or the driver.
  assert.deepEqual([f.requests.length, f.observations.length, f.members.length, f.driver.calls.length, f.records().length], [0, 0, 0, 0, 0]);
  const call = f.groupSay(TITLE, 'MOCK-小明', '大肥鱼你去吗');
  await f.exchange();
  assert.equal(f.requests.length, 1);
  const { scope, input } = f.requests[0];
  assert.deepEqual(scope, { streamId: STREAM, memoryEpoch: 0 });
  assert.deepEqual([input.group, input.heartbeat, input.queryText], [true, undefined, '大肥鱼你去吗']);
  assert.equal(input.text, [groupHead(true), shown('MOCK-小明', '周末去不去爬山'), shown('MOCK-小红', `我去 ［笑］ ${GROUP_FACTS.lowConfidence}`), shown('MOCK-小明', '大肥鱼你去吗', true), OCR_LINE].join('\n'));
  // Who speaks is reported first (not the whole roster), then each line is observed as read, under its member's actor.
  assert.deepEqual(f.members, [{ streamId: STREAM, complete: false, members: [{ actorId: memberActor(CODE, 'MOCK-小明'), name: 'MOCK-小明' }, { actorId: memberActor(CODE, 'MOCK-小红'), name: 'MOCK-小红' }] }]);
  assert.deepEqual(f.observations.slice(0, 3).map(o => [o.streamId, o.actorId, o.text, o.origin]), [[STREAM, memberActor(CODE, 'MOCK-小明'), '周末去不去爬山', 'screen-ocr'], [STREAM, memberActor(CODE, 'MOCK-小红'), '我去 [笑]', 'screen-ocr'], [STREAM, memberActor(CODE, 'MOCK-小明'), '大肥鱼你去吗', 'screen-ocr']]);
  assert.equal(input.evidence.length, 3); assert.equal(input.evidence.at(-1).eventId, `wechat:group:${CODE}:${call.seq}`);
  assert.deepEqual(f.driver.sent.map(s => [s.account, s.text, s.status]), [['group:' + TITLE, '好', 'sent']]);
  assert.deepEqual([f.observations.at(-1).streamId, f.observations.at(-1).role, f.observations.at(-1).text], [STREAM, 'assistant', '好']);
  // The next call shows only what came after her turn; the state file has no title, nickname or text.
  f.groupSay(TITLE, 'MOCK-小红', '@大肥鱼 那带什么');
  await f.exchange();
  assert.equal(f.requests[1].input.text, [groupHead(false), shown('MOCK-小红', '@大肥鱼 那带什么', true), OCR_LINE].join('\n'));
  const stored = fs.readFileSync(path.join(f.dir, 'dispatch.json'), 'utf8');
  assert.ok(!/MOCK|爬山|大肥鱼/.test(stored));
});

test('who calls her: a mention of her, or her name typed (not one character, not while mentioning somebody else, not @所有人)', async t => {
  const f = await enabled(t);
  f.authority.callNames = ['大肥鱼', '鱼']; await f.bridge.refreshGroups();
  f.groupSay(TITLE, 'MOCK-甲', '鱼真好吃'); f.groupSay(TITLE, 'MOCK-乙', '@MOCK-小红 大肥鱼昨天说过'); f.groupSay(TITLE, 'MOCK-丙', '@所有人 大肥鱼也看看');
  f.groupSay(TITLE, 'MOCK-丁', '肥 鱼');
  await f.exchange();
  assert.equal(f.requests.length, 0);
  f.groupSay(TITLE, 'MOCK-戊', '你觉得呢', { mentionsSelf: true }); await f.exchange();
  f.groupSay(TITLE, 'MOCK-己', 'ＭＯＣＫ大 肥 鱼在吗'); await f.exchange();
  f.groupSay(TITLE, 'MOCK-庚', '@大肥鱼 在吗'); await f.exchange();
  assert.equal(f.requests.length, 3);
  assert.ok(f.requests.every(request => request.input.text.split('\n').filter(line => line.startsWith(`[${GROUP_CALLED}`)).length === 1));
});

test('a group that is not enabled is dropped at once; it is listed for the operator by title only; a code two titles share is never taken', async t => {
  const f = await fixture(t);
  f.groupSay(TITLE, 'MOCK-小明', '大肥鱼在吗', { mentionsSelf: true, memberCount: 8 });
  await f.exchange();
  assert.deepEqual([f.requests.length, f.observations.length, f.members.length, f.records().length], [0, 0, 0, 0]);
  assert.deepEqual(f.bridge.groupList(), { groups: [{ groupId: CODE, name: TITLE, memberCount: 8, listening: false }] });
  assert.deepEqual([f.bridge.groupCheck(CODE), f.bridge.groupCheck('0'.repeat(16)).seen], [{ seen: true, memberCount: 8, maxMembers: GROUP.maxMembers }, false]);
  // Enabled, then disabled again: dropped at the next read of the list.
  f.authority.groupStreams = [STREAM]; await f.bridge.refreshGroups();
  assert.equal(f.bridge.groupList().groups[0].listening, true);
  f.authority.groupStreams = []; await f.bridge.refreshGroups();
  f.groupSay(TITLE, 'MOCK-小明', '大肥鱼在吗', { mentionsSelf: true }); await f.exchange();
  assert.equal(f.requests.length, 0);
  // Another title with the same code (made up here: 16 hex digits make it practically impossible): neither is taken.
  f.authority.groupStreams = [STREAM]; await f.bridge.refreshGroups();
  f.bridge.seenGroups.set(CODE, { title: 'MOCK-别的群', memberCount: null });
  f.groupSay(TITLE, 'MOCK-小明', '大肥鱼在吗', { mentionsSelf: true }); await f.exchange();
  assert.deepEqual([f.requests.length, f.bridge.groupList().groups, f.bridge.groupCheck(CODE).seen], [0, [], false]);
  assert.ok(f.logs.some(line => line.includes('share one code')) && f.logs.every(line => !/MOCK|大肥鱼/.test(line)));
});

test('a heartbeat she lets pass: asked with the new lines and no call; nothing recorded or sent anywhere, and the lines stay for her next turn', async t => {
  const f = await enabled(t);
  f.executor.reply = () => DECLINE_MARK;
  f.groupSay(TITLE, 'MOCK-小明', '周末去不去爬山'); f.groupSay(TITLE, 'MOCK-小红', '去哪座山');
  await f.poll();
  assert.equal(await f.beat(), 0, 'fewer than heartbeatMinNew new lines');
  f.groupSay(TITLE, 'MOCK-小明', '香山吧');
  await f.poll();
  assert.equal(await f.beat(), 1);
  const [{ scope, requestId, input }] = f.requests;
  assert.deepEqual(scope, { streamId: STREAM, memoryEpoch: 0 });
  assert.match(requestId, new RegExp(`^wechat:heartbeat:${CODE}:\\d+$`));
  assert.deepEqual([input.group, input.heartbeat, input.evidence], [true, true, undefined]);
  assert.equal(input.text, [HEARTBEAT_HEAD, shown('MOCK-小明', '周末去不去爬山'), shown('MOCK-小红', '去哪座山'), shown('MOCK-小明', '香山吧'), OCR_LINE].join('\n'));
  assert.ok(!input.text.includes(GROUP_CALLED));
  assert.deepEqual([f.observations.length, f.members.length, f.delivered.length, f.driver.calls.length, f.records().length], [0, 0, 0, 0, 0]);
  // Her next turn (a call) shows them, and only then are they recorded.
  f.executor.reply = () => '香山人多';
  f.groupSay(TITLE, 'MOCK-小红', '大肥鱼去过吗'); await f.exchange();
  assert.equal(f.requests[1].input.text.split('\n').length, 1 + 4 + 1);
  assert.deepEqual(f.observations.filter(o => o.role === 'user').map(o => o.text), ['周末去不去爬山', '去哪座山', '香山吧', '大肥鱼去过吗']);
});

test('a heartbeat she speaks in: the lines are recorded like a call\'s, her reply is sent and observed, and the count starts over', async t => {
  const f = await enabled(t);
  f.executor.reply = () => '我也想去';
  for (const text of ['周末去不去爬山', '去哪座山', '香山吧']) f.groupSay(TITLE, 'MOCK-小明', text);
  await f.poll();
  assert.equal(await f.beat(), 1);
  const requestId = f.requests[0].requestId;
  assert.deepEqual(f.members.map(m => [m.complete, m.members.map(x => x.actorId)]), [[false, [memberActor(CODE, 'MOCK-小明')]]]);
  assert.deepEqual(f.observations.map(o => [o.role, o.text]), [['user', '周末去不去爬山'], ['user', '去哪座山'], ['user', '香山吧'], ['assistant', '我也想去']]);
  assert.deepEqual(f.driver.sent.map(s => [s.account, s.text]), [['group:' + TITLE, '我也想去']]);
  assert.deepEqual([f.bridge.state.records[requestId].status, f.delivered.map(d => [d.requestId, d.delivery.parts[0].status])], ['sent', [[requestId, 'sent']]]);
  // Nothing new since: no heartbeat, however long it is quiet.
  f.tick(GROUP.heartbeatIntervalMs * 3);
  assert.equal(await f.beat(), 0);
  for (const text of ['好啊', '几点', '八点']) f.groupSay(TITLE, 'MOCK-小红', text);
  await f.poll();
  assert.equal(await f.beat(), 1);
  assert.equal(f.requests[1].input.text, [HEARTBEAT_HEAD, ...['好啊', '几点', '八点'].map(text => shown('MOCK-小红', text)), OCR_LINE].join('\n'));
});

test('heartbeat limits: the interval, the hourly and the daily count; a call of hers waiting goes first', async t => {
  const f = await enabled(t, { group: groupFrom({ heartbeatPerHour: 2, heartbeatPerDay: 3, heartbeatIntervalMs: 60000 }) });
  f.executor.reply = () => DECLINE_MARK;
  const lines = async () => { for (const text of ['一', '二', '三']) f.groupSay(TITLE, 'MOCK-小明', text); await f.poll(); };
  await lines(); assert.equal(await f.beat(), 1);
  await lines(); assert.equal(await f.beat(), 0, 'interval');
  f.tick(60000); assert.equal(await f.beat(), 1);
  f.tick(60000); await lines(); assert.equal(await f.beat(), 0, 'perHour');
  f.tick(3600000); assert.equal(await f.beat(), 1);
  f.tick(3600000); await lines(); assert.equal(await f.beat(), 0, 'perDay');
  assert.equal(f.requests.length, 3);
  // A call waiting in its burst: no heartbeat meanwhile.
  const g = await enabled(t);
  for (const text of ['一', '二', '三']) g.groupSay(TITLE, 'MOCK-小明', text);
  g.groupSay(TITLE, 'MOCK-小红', '大肥鱼？');
  await g.poll();
  assert.equal(await g.beat(), 0);
  await g.advance(10000);
  assert.deepEqual(g.requests.map(r => r.input.heartbeat), [undefined]);
  assert.deepEqual([heartbeatHeld({ pending: 9, lastHeartbeatAt: 0, busy: true }, { hour: 0, day: 0 }, GROUP, 1e9), heartbeatHeld({ pending: 3, lastHeartbeatAt: -Infinity, busy: false }, { hour: 0, day: 0 }, GROUP, 0)], ['busy', null]);
});

test('no heartbeat while the world is paused, the driver is logged out, the group is switched off, or after the daily cap refused one', async t => {
  const f = await enabled(t);
  const lines = async () => { for (const text of ['一', '二', '三']) f.groupSay(TITLE, 'MOCK-小明', text); await f.poll(); };
  await lines();
  f.world.paused = true; assert.equal(await f.beat(), 0); f.world.paused = false;
  f.driver.setState('QR_SHOWN'); await f.bridge.refreshState(); assert.equal(await f.beat(), 0);
  f.driver.setState('LOGGED_IN'); await f.bridge.refreshState();
  // Switched off in Authority before the bridge read its list again: Authority refuses it, nothing is asked.
  f.authority.groupStreams = [];
  assert.equal(await f.beat(), 1);
  assert.equal(f.requests.length, 0);
  await f.bridge.refreshGroups();
  await lines(); f.tick(GROUP.heartbeatIntervalMs);
  assert.equal(await f.beat(), 0);
  // The gateway's daily cap stops group work: nothing recorded, and heartbeats rest for an hour.
  f.authority.groupStreams = [STREAM]; await f.bridge.refreshGroups();
  f.executor.reply = () => { throw Object.assign(new Error('BUDGET_EXHAUSTED'), { code: 'BUDGET_EXHAUSTED' }); };
  await lines(); await lines();
  assert.equal(await f.beat(), 1);
  assert.deepEqual([f.requests.length, f.observations.length, f.records().length], [1, 0, 0]);
  f.executor.reply = () => DECLINE_MARK;
  await lines(); f.tick(GROUP.heartbeatIntervalMs);
  assert.equal(await f.beat(), 0);
  f.tick(3600000); await lines();
  assert.equal(await f.beat(), 1);
});

test('a group system line (group.system: true): context only, labelled as a notice; never a call, never counted for a heartbeat, never recorded; speaker null without it is dropped', async t => {
  const base = { seq: 7, eventId: `wechat:group:${TITLE}:7`, account: 'group:' + TITLE, at: '2026-12-02T08:00:00.000Z' };
  const join = eventFromDriver({ ...base, kind: 'text', text: '"MOCK-小明"邀请"MOCK-小绿"加入了群聊', group: { title: TITLE, speaker: null, mentionsSelf: true, system: true, memberCount: 9 } });
  assert.deepEqual(join.group, { title: TITLE, code: CODE, streamId: STREAM, speaker: null, actorId: null, mentionsSelf: false, memberCount: 9, system: true });
  assert.deepEqual([join.notice, join.message], [{ eventId: `wechat:group:${CODE}:7`, head: GROUP_NOTICES.text, read: '"MOCK-小明"邀请"MOCK-小绿"加入了群聊' }, undefined]);
  // The flag decides (a speaker given with it is not used); a recall, gap or message from the phone is a fixed notice.
  for (const kind of ['recall', 'gap', 'self_sent_elsewhere']) assert.deepEqual([eventFromDriver({ ...base, kind, group: { title: TITLE, speaker: 'MOCK-小明', system: true } }).notice.head, eventFromDriver({ ...base, kind, group: { title: TITLE, speaker: null, system: true } }).group.actorId], [GROUP_NOTICES[kind], null]);
  for (const bad of [{ kind: 'image' }, { kind: 'text', text: '  ' }, { kind: 'odd' }]) assert.equal(eventFromDriver({ ...base, ...bad, group: { title: TITLE, speaker: null, system: true } }), null, JSON.stringify(bad));
  // No speaker and no flag: a member's line whose nickname was not read; not taken (nobody to attribute it to).
  for (const kind of ['text', 'recall', 'gap']) for (const system of [false, undefined]) assert.equal(eventFromDriver({ ...base, kind, text: '在', group: { title: TITLE, speaker: null, system } }), null, `${kind} ${system}`);
  const f = await enabled(t);
  const notice = (kind, extra = {}) => f.send('group:' + TITLE, kind, { group: { title: TITLE, speaker: null, mentionsSelf: false, system: true }, ...extra });
  notice('text', { text: 'MOCK-小明撤回了一条消息 大肥鱼' }); notice('text', { text: '[MOCK-小绿]加入了群聊' }); notice('recall');
  f.send('group:' + TITLE, 'text', { text: '大肥鱼 没读到昵称', group: { title: TITLE, speaker: null, mentionsSelf: true, system: false } });
  await f.exchange();
  // Her name in it calls nobody; three of them are no heartbeat; the line without a nickname is gone.
  assert.deepEqual([f.requests.length, f.observations.length, f.members.length, f.records().length, await f.beat()], [0, 0, 0, 0, 0]);
  f.groupSay(TITLE, 'MOCK-小明', '大肥鱼你好');
  await f.exchange();
  assert.equal(f.requests[0].input.text, [groupHead(true), `${GROUP_NOTICES.text} MOCK-小明撤回了一条消息 大肥鱼`, `${GROUP_NOTICES.text} ［MOCK-小绿］加入了群聊`, GROUP_NOTICES.recall, shown('MOCK-小明', '大肥鱼你好', true), OCR_LINE].join('\n'));
  // Only the member's line is recorded and cited; the system lines are nobody's.
  assert.deepEqual(f.observations.filter(o => o.role === 'user').map(o => o.text), ['大肥鱼你好']);
  assert.deepEqual([f.members.map(m => m.members.map(x => x.actorId)), f.requests[0].input.evidence.length], [[[memberActor(CODE, 'MOCK-小明')]], 1]);
});

test('after a bridge restart an enabled group is known again from the driver\'s /state groups: its title for the operator, its account for sending and heartbeats; never written to disk', async t => {
  const f = await enabled(t);
  f.executor.reply = () => '我也想去';
  f.driver.groups.push({ account: 'group:' + TITLE, title: TITLE, lastSeen: '2026-12-02T07:59:00Z', memberCount: 8 }, { account: 'group:MOCK-没启用的群', title: 'MOCK-没启用的群', lastSeen: '2026-12-02T07:59:00Z' });
  // A new bridge on the same files: nothing of the group yet (no event since it started).
  const bridge = f.make();
  assert.deepEqual(bridge.groupList(), { groups: [] });
  await bridge.refreshGroups();
  assert.equal(bridge.groups.get(STREAM).account, null);
  await bridge.refreshState();
  // Only the enabled group is taken; its title is listed, its account set.
  assert.deepEqual(bridge.groupList(), { groups: [{ groupId: CODE, name: TITLE, memberCount: 8, listening: true }] });
  assert.equal(bridge.groups.get(STREAM).account, 'group:' + TITLE);
  // A heartbeat runs and sends (before, the missing account held it back).
  for (const text of ['周末去不去爬山', '去哪座山', '香山吧']) f.groupSay(TITLE, 'MOCK-小明', text);
  await f.poll(bridge);
  const started = await bridge.heartbeatTick(); await Promise.all(started); await f.settle();
  assert.deepEqual(f.driver.sent.map(s => [s.account, s.text]), [['group:' + TITLE, '我也想去']]);
  assert.ok(!/MOCK|爬山/.test(fs.readFileSync(path.join(f.dir, 'dispatch.json'), 'utf8')));
  // The same list read before the enabled list: taken once the group is listed as enabled.
  const later = f.make();
  await later.refreshState();
  assert.deepEqual(later.groupList(), { groups: [] });
  await later.refreshGroups();
  assert.equal(later.groups.get(STREAM).account, 'group:' + TITLE);
  // A code the driver lists with another title than the bridge saw: dropped, as for an event; a malformed row is ignored.
  const other = f.make();
  await other.refreshGroups();
  other.seenGroups.set(CODE, { title: 'MOCK-别的群', memberCount: null });
  f.driver.groups.push({ account: 'group:x', title: 'y' }, null, 'z');
  await other.refreshState();
  assert.deepEqual([other.groupList().groups, other.groups.get(STREAM).account, other.groupCheck(CODE).seen], [[], null, false]);
});

test('a heartbeat she speaks in whose lines cannot all be recorded: nothing is sent, the lines go back, and the next turn records each once', async t => {
  const f = await enabled(t);
  f.executor.reply = () => '我也想去';
  for (const text of ['周末去不去爬山', '去哪座山', '香山吧']) f.groupSay(TITLE, 'MOCK-小明', text);
  await f.poll();
  const port = f.bridge.port;
  let fail = true;
  f.bridge.port = { observe: async value => { if (fail && value.text === '去哪座山') throw new Error('down'); return port.observe(value); } };
  assert.equal(await f.beat(), 1);
  const requestId = f.requests[0].requestId;
  assert.deepEqual([f.driver.calls.length, f.bridge.state.records[requestId].status, f.delivered.map(d => d.delivery.parts[0].status)], [0, 'failed', ['unsent']]);
  assert.deepEqual(f.observations.filter(o => o.role === 'user').map(o => o.text), ['周末去不去爬山']);
  // Her next turn shows the three lines again and records the two that were not; nothing is sent twice.
  fail = false; f.executor.reply = () => '好';
  f.groupSay(TITLE, 'MOCK-小红', '大肥鱼去吗'); await f.exchange();
  assert.equal(f.requests[1].input.text, [groupHead(true), ...['周末去不去爬山', '去哪座山', '香山吧'].map(text => shown('MOCK-小明', text)), shown('MOCK-小红', '大肥鱼去吗', true), OCR_LINE].join('\n'));
  assert.deepEqual(f.observations.filter(o => o.role === 'user').map(o => o.text), ['周末去不去爬山', '去哪座山', '香山吧', '大肥鱼去吗']);
  assert.equal(f.requests[1].input.evidence.length, 4);
  assert.deepEqual(f.driver.sent.map(s => s.text), ['好']);
});

test('wechat-bridge.json `group`: optional; every key checked against its range; a bad value refuses the start', () => {
  assert.equal(groupFrom(undefined), GROUP);
  assert.deepEqual([GROUP.heartbeatMinNew, GROUP.heartbeatIntervalMs, GROUP.heartbeatPerHour, GROUP.heartbeatPerDay, GROUP.contextMessages, GROUP.contextMaxChars], [3, 180000, 6, 40, 15, 4000]);
  assert.equal(groupFrom({ heartbeatPerHour: 0 }).heartbeatPerHour, 0);
  for (const bad of [null, [], 'x', { odd: 1 }, { heartbeatMinNew: 0 }, { heartbeatIntervalMs: 1000 }, { heartbeatPerHour: 61 }, { heartbeatPerDay: -1 }, { heartbeatMinNew: 2.5 }, { heartbeatMinNew: '3' }, { groupConcurrency: 1 }]) assert.throws(() => groupFrom(bad), /WECHAT_CONFIG/, JSON.stringify(bad));
  const example = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../wechat-bridge.example.json', import.meta.url)), 'utf8'));
  assert.equal(example.group, undefined, 'the example (and so a production file) does not write `group`');
  assert.deepEqual(validate({ ...example, group: { heartbeatPerDay: 10 } }).config.group, { heartbeatPerDay: 10 });
  for (const group of [{ heartbeatPerDay: 1001 }, { odd: 1 }, []]) assert.throws(() => validate({ ...example, group }), { code: 'CONFIG_INVALID' }, JSON.stringify(group));
});
