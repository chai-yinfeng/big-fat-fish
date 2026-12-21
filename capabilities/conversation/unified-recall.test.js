// The unified memory tools (the operator's `unifiedRecall`, Authority context): `recall` and `remember` in a chat in
// place of companion_scope, and `recall` in her wake-up and work time. Off (or an Authority that sends nothing), every
// request is byte for byte what it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AuthorityClient } from '../../authority/src/client.js';
import { ContentClient } from '../media/client.js';
import { SessionStore } from './sessions.js';
import { createGatewayStream } from './model.js';
import { createConversationExecutor } from './agent.js';
import { WINDOW_MARKER, UNIFIED_WINDOW_MARKER } from './window.js';
import { Workspace } from './workspace.js';
import { createCompanionTools, createSelfTools, createWorkTools, windowHoldsOutside, proposalIdFor, RECALL_TOOL_SCHEMA, REMEMBER_TOOL_SCHEMA, REMEMBER_HINTS, SCOPE_TOOL_SCHEMA, SELF_TOOL_SCHEMA, WORK_TOOL_SCHEMA } from './tools.js';
import { tempRoot, fakeAuthority, fakeGateway, reply, toolCall } from './fixtures.js';

const PERSON = { streamId: 'qq:100:private:200', memoryEpoch: 0 }, OWN = { streamId: 'qq:self', memoryEpoch: 0 };
const evidence = [{ ref: 'obs-1', eventId: 'onebot:v11:message:7', role: 'user' }];
const sha = value => createHash('sha256').update(value).digest('hex');
const chat = (text, extra = {}) => ({ scope: PERSON, requestId: 'qq-message-' + sha(text).slice(0, 16), input: { text, evidence, ...extra }, timeoutMs: 10000 });
const own = (id, text = '现在是 2027年1月15日 周五 16:00（北京时间）。') => ({ scope: OWN, requestId: id, input: { text, wake: true }, timeoutMs: 10000 });
async function setup(t, options = {}) {
  const root = tempRoot(t), authority = await fakeAuthority(t, root), gateway = await fakeGateway(t, root);
  const { model, streamFn } = createGatewayStream(gateway.config);
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), content: new ContentClient(authority.config), store: new SessionStore(path.join(root, 'sessions')), model, streamFn, clock: () => Date.parse('2027-01-15T08:00:30Z'), log: () => {}, ...options(root) });
  return { root, authority, gateway, executor };
}
const names = body => body.tools.map(tool => tool.function.name);
const toolResult = body => JSON.parse(body.messages.findLast(m => m.role === 'tool').content);

// The tool definitions with the switch on. Changing them is a deliberate act: every conversation pays one cache miss.
// They changed once, deliberately (owner-approved memory redesign step 4): `recall` and `remember` in place of
// companion_scope; companion_content and companion_activity follow them unchanged. The system text is the same bytes
// either way (service.test.js PINNED_SYSTEM_SHA256). And once more for timed tasks: `remember` takes at, repeat and
// night, and the op settle.
const PINNED_UNIFIED_TOOLS_SHA256 = '282364b2b082ab02483697bd039fc7d06ec09587b58b2c6c40dda890e463e7aa';
const PINNED_SYSTEM_SHA256 = '2df6033d2df3068853c885677867df3dcde8b0b49ffe06bd9776bacc33c0cb3c', PINNED_ALL_TOOLS_SHA256 = '57b9eda9df6b98e7322bf31b2aa1cf1c8641d696f142b868e54e30be059574db';

test('switch off, or an Authority that says nothing: the system text and the tools are byte for byte the pinned ones of the release before', async t => {
  for (const unifiedRecall of [undefined, false]) {
    const f = await setup(t, () => ({}));
    f.authority.state.unifiedRecall = unifiedRecall;
    f.gateway.state.script.push(reply('好'));
    await f.executor.execute(chat('MOCK 你好'));
    const [body] = f.gateway.state.bodies;
    assert.deepEqual([sha(body.messages[0].content), sha(JSON.stringify(body.tools))], [PINNED_SYSTEM_SHA256, PINNED_ALL_TOOLS_SHA256]);
    assert.deepEqual(names(body), ['companion_scope', 'companion_content', 'companion_activity']);
  }
});

test('switch on: recall and remember in place of companion_scope, the other two unchanged after them; the system text unchanged; the prefix stable from run to run', async t => {
  const off = await setup(t, () => ({}));
  off.gateway.state.script.push(reply('〇'));
  await off.executor.execute(chat('MOCK 第一轮'));
  const offTools = off.gateway.state.bodies[0].tools.slice(1);
  const f = await setup(t, () => ({}));
  f.authority.state.unifiedRecall = true;
  f.gateway.state.script.push(reply('一'), reply('二'), reply('三'));
  await f.executor.execute(chat('MOCK 第一轮'));
  await f.executor.execute(chat('MOCK 第二轮', { event: 'MOCK-EVENT' }));
  await f.executor.execute(chat('MOCK 第三轮'));
  const bodies = f.gateway.state.bodies;
  for (const body of bodies) {
    assert.deepEqual(names(body), ['recall', 'remember', 'companion_content', 'companion_activity']);
    assert.deepEqual([sha(body.messages[0].content), sha(JSON.stringify(body.tools))], [PINNED_SYSTEM_SHA256, PINNED_UNIFIED_TOOLS_SHA256]);
    // The last two are the old definitions, byte for byte.
    assert.equal(JSON.stringify(body.tools.slice(2)), JSON.stringify(offTools));
    for (const tool of body.tools) assert.equal(JSON.stringify(tool.function.parameters).match(/streamId|memoryEpoch|entityId|personId|requestId|path/), null);
  }
  for (let n = 1; n < bodies.length; n++) assert.equal(JSON.stringify(bodies[n].messages.slice(0, bodies[n - 1].messages.length)), JSON.stringify(bodies[n - 1].messages));
});

test('the new definitions: short, no nudge, no retired appraisal kind, no learning.note, nothing that selects a scope', () => {
  const text = JSON.stringify([RECALL_TOOL_SCHEMA, REMEMBER_TOOL_SCHEMA]);
  assert.doesNotMatch(text, /gratitude|support|repair|learning\.note|remember to|always|must search|记得先/i);
  assert.deepEqual(REMEMBER_TOOL_SCHEMA.parameters.properties.payload.properties.kind.enum, ['boundary', 'outer', 'inner']);
  assert.deepEqual(REMEMBER_TOOL_SCHEMA.parameters.properties.type.enum, ['fact.report', 'experience.remember', 'appraisal.record', 'self.note', 'intent.note']);
  assert.deepEqual(Object.keys(RECALL_TOOL_SCHEMA.parameters.properties), ['query', 'from', 'to', 'id']);
  assert.ok(RECALL_TOOL_SCHEMA.description.length < 300 && REMEMBER_TOOL_SCHEMA.description.length < 500);
  // The old definition is untouched.
  assert.deepEqual(SCOPE_TOOL_SCHEMA.parameters.properties.payload.properties.kind.enum, ['gratitude', 'support', 'repair', 'boundary', 'outer', 'inner']);
});

test('switch on: her wake-up offers companion_self then recall, her work time companion_workspace then recall; off, their one tool as before', async t => {
  for (const unifiedRecall of [true, false]) {
    const f = await setup(t, root => ({ workspace: new Workspace({ root: path.join(root, 'workspace') }) }));
    f.authority.state.unifiedRecall = unifiedRecall;
    f.gateway.state.script.push(reply('<休息>'), reply('<休息>'));
    await f.executor.execute(own('qq:init:wake-1'));
    f.authority.state.work = true;
    await f.executor.execute(own('qq:init:work-1'));
    const [wake, work] = f.gateway.state.bodies;
    assert.deepEqual(names(wake), unifiedRecall ? [SELF_TOOL_SCHEMA.name, 'recall'] : [SELF_TOOL_SCHEMA.name]);
    assert.deepEqual(names(work), unifiedRecall ? [WORK_TOOL_SCHEMA.name, 'recall'] : [WORK_TOOL_SCHEMA.name]);
    if (unifiedRecall) assert.equal(JSON.stringify(wake.tools[1]), JSON.stringify(f.gateway.state.bodies[1].tools[1]));
  }
});

test('recall in her wake-up asks Authority in her own conversation, by each of the three ways; Authority decides what that reaches', async t => {
  const f = await setup(t, () => ({}));
  f.authority.state.unifiedRecall = true;
  f.authority.state.search = () => ({ items: [{ id: 'r1', kind: 'essay', label: '你自己写的随笔', text: 'MOCK 随笔' }], text: '' });
  f.authority.state.read = () => ({ item: { id: 'd1', kind: 'diary', label: '你自己写的私密日记', text: 'MOCK 日记' } });
  f.gateway.state.script.push(toolCall('recall', { query: 'MOCK 星光' }, undefined, 'a'), toolCall('recall', { id: 'd1' }, undefined, 'b'), toolCall('recall', { from: '2027-01-14T00:00:00+08:00', to: '2027-01-15T00:00:00+08:00' }, undefined, 'c'), reply('<休息>'));
  await f.executor.execute(own('qq:init:wake-2'));
  const asked = f.authority.state.requests.filter(r => r.route.startsWith('/v1/memory/'));
  assert.deepEqual(asked.map(r => r.route), ['/v1/memory/search', '/v1/memory/read', '/v1/memory/recall']);
  assert.deepEqual(asked.map(r => r.body), [
    { streamId: OWN.streamId, query: 'MOCK 星光', limit: 4, budgetChars: 1600 },
    { streamId: OWN.streamId, id: 'd1' },
    { streamId: OWN.streamId, fromAt: Date.parse('2027-01-14T00:00:00+08:00'), toAt: Date.parse('2027-01-15T00:00:00+08:00'), limit: 4, budgetChars: 1600 },
  ]);
});

test('recall in a chat asks in that person\'s conversation with the window start, as companion_scope did', async t => {
  const f = await setup(t, () => ({}));
  f.authority.state.unifiedRecall = true;
  f.gateway.state.script.push(toolCall('recall', { query: 'MOCK 猫' }), reply('好'));
  await f.executor.execute(chat('MOCK 我的猫'));
  const [search] = f.authority.state.requests.filter(r => r.route === '/v1/memory/search');
  assert.equal(search.body.streamId, PERSON.streamId);
  assert.ok(Number.isSafeInteger(search.body.windowFromAt));
});

test('a cut window says to use recall when the tools are the unified ones, and is no longer than the old marker', async t => {
  const f = await setup(t, () => ({ limit: 3500 }));
  f.authority.state.unifiedRecall = true;
  for (let i = 0; i < 4; i++) f.gateway.state.script.push(reply('答' + i + '。'.repeat(150)));
  for (let i = 0; i < 4; i++) await f.executor.execute(chat('问' + i + '。'.repeat(150)));
  const last = f.gateway.state.bodies[3].messages;
  assert.ok(last[0].content.endsWith('\n\n' + UNIFIED_WINDOW_MARKER), last[0].content.slice(-220));
  assert.ok(!last[0].content.includes(WINDOW_MARKER));
  assert.ok(UNIFIED_WINDOW_MARKER.length <= WINDOW_MARKER.length);
});

// The tools over a stand-in Authority.
function chatTools({ review = () => ({ status: 'accepted', revision: 7 }), maintain = () => ({ status: 'accepted', id: 'm-new' }), unified = true } = {}) {
  const calls = [], receipts = new Map();
  const authority = {
    submit: async body => { calls.push(['submit', body]); if (!receipts.has(body.proposalId)) receipts.set(body.proposalId, { proposalId: body.proposalId, policy: 'conversation.v1', ...review(body) }); return { proposalId: body.proposalId, status: 'pending', policy: 'conversation.v1' }; },
    getReceipt: async id => receipts.get(id),
    memoryMaintain: async body => { calls.push(['maintain', body]); return maintain(body); },
    memorySearch: async body => { calls.push(['search', body]); return { items: [], text: '' }; },
    memoryRead: async body => { calls.push(['read', body]); return { item: null }; },
    memoryRecall: async body => { calls.push(['recall', body]); return { items: [] }; },
  };
  const logs = [];
  const tools = createCompanionTools({ authority, scope: PERSON, requestId: 'r1', evidence, guard: async () => { calls.push(['guard']); }, sleep: async () => {}, log: line => logs.push(line), unified });
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  const run = async (name, args) => JSON.parse((await byName[name].execute('c', args)).content[0].text);
  return { tools, run, calls, logs };
}
const fact = { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' };

test('remember without a target: a proposal as companion_scope\'s propose, keyed by its content, aliases only with a fact', async () => {
  const t = chatTools();
  const result = await t.run('remember', { ref: 'obs-1', type: 'fact.report', payload: fact, aliases: ['猫咪', '宠物'] });
  assert.deepEqual(result, { status: 'accepted', policy: 'conversation.v1', revision: 7, remembered: true, hint: '已经记住。' });
  const [[, body]] = t.calls.filter(call => call[0] === 'submit');
  assert.deepEqual(body.payload, { ...fact, aliases: ['猫咪', '宠物'] });
  assert.equal(body.observationId, 'obs-1');
  assert.match(body.proposalId, /^conv:[0-9a-f]{64}$/);
  // The same call again is the same proposal; another alias list is another one.
  await t.run('remember', { ref: 'obs-1', type: 'fact.report', payload: fact, aliases: ['猫咪', '宠物'] });
  await t.run('remember', { ref: 'obs-1', type: 'fact.report', payload: fact });
  const ids = t.calls.filter(call => call[0] === 'submit').map(([, b]) => b.proposalId);
  assert.equal(ids[0], ids[1]); assert.notEqual(ids[0], ids[2]);
  assert.ok(ids[2] === proposalIdFor(PERSON.streamId, 'auto-' + createHash('sha256').update(JSON.stringify(['obs-1', 'fact.report', [fact.key, fact.value, fact.quote], []])).digest('hex').slice(0, 32)));
  // Refused before Authority: an unobserved ref, a retired appraisal kind, learning.note, aliases out of the floor or on another type.
  for (const [args, pattern] of [
    [{ ref: 'obs-9', type: 'fact.report', payload: fact }, /UNOBSERVED_EVIDENCE/],
    [{ ref: 'obs-1', type: 'appraisal.record', payload: { kind: 'gratitude', quote: 'x' } }, /只能是 boundary/],
    [{ ref: 'obs-1', type: 'learning.note', payload: { text: 'x', quote: 'x' } }, /type 必须是/],
    [{ ref: 'obs-1', type: 'fact.report', payload: fact, aliases: ['一', '二', '三', '四', '五', '六', '七'] }, /aliases 是最多 6 个词/],
    [{ ref: 'obs-1', type: 'fact.report', payload: fact, aliases: ['x'.repeat(13)] }, /aliases/],
    [{ ref: 'obs-1', type: 'fact.report', payload: fact, aliases: [' '] }, /aliases/],
    [{ ref: 'obs-1', type: 'experience.remember', payload: { summary: 's', quote: 'q' }, aliases: ['词'] }, /aliases 只跟 fact.report/],
    [{ ref: 'obs-1', type: 'fact.report' }, /缺少字段 payload/],
    [{ ref: 'obs-1', type: 'fact.report', payload: fact, extra: 1 }, /多余字段 extra/],
  ]) await assert.rejects(t.run('remember', args), pattern, JSON.stringify(args));
  assert.equal(t.calls.filter(call => call[0] === 'submit').length, 3);
});

test('remember with a target: one operation by id sent to Authority with this run\'s ref; its refusals told as what to do; the shape checked first', async () => {
  const t = chatTools();
  assert.deepEqual(await t.run('remember', { ref: 'obs-1', op: 'update', target: 'm1', value: 'MOCK-团子', aliases: ['橘猫'] }), { status: 'accepted', id: 'm-new', remembered: true, hint: '已经改过来了。' });
  assert.deepEqual(t.calls.find(call => call[0] === 'maintain')[1], { streamId: PERSON.streamId, observationId: 'obs-1', op: 'update', target: 'm1', value: 'MOCK-团子', aliases: ['橘猫'] });
  assert.equal((await t.run('remember', { ref: 'obs-1', op: 'merge', targets: ['m1', 'm2'], value: 'MOCK-合' })).status, 'accepted');
  assert.equal((await t.run('remember', { ref: 'obs-1', op: 'confirm', target: 'm1' })).status, 'accepted');
  assert.equal((await t.run('remember', { ref: 'obs-1', op: 'fade', target: 'm1' })).status, 'accepted');
  for (const args of [
    { ref: 'obs-1', op: 'update', target: 'm1' },
    { ref: 'obs-1', op: 'confirm', target: 'm1', value: 'x' },
    { ref: 'obs-1', op: 'fade', target: 'm1', aliases: ['词'] },
    { ref: 'obs-1', op: 'merge', target: 'm1', value: 'x' },
    { ref: 'obs-1', op: 'confirm', targets: ['m1', 'm2'] },
  ]) await assert.rejects(t.run('remember', args), /op 和字段对不上/, JSON.stringify(args));
  await assert.rejects(t.run('remember', { ref: 'obs-1', op: 'merge', targets: ['m1', 'm1'], value: 'x' }), /targets 是 2–6 个不同的/);
  await assert.rejects(t.run('remember', { ref: 'obs-1', op: 'erase', target: 'm1' }), /op 必须是/);
  await assert.rejects(t.run('remember', { ref: 'obs-1', op: 'update', target: 'm1', value: 'x', type: 'fact.report' }), /多余字段 type/);
  await assert.rejects(t.run('remember', { ref: 'obs-2', op: 'confirm', target: 'm1' }), /UNOBSERVED_EVIDENCE/);
  assert.equal(t.calls.filter(call => call[0] === 'maintain').length, 4);
  // Authority's refusals.
  for (const reason of ['not_visible', 'not_active', 'pinned', 'already_source', 'ref_unavailable', 'real_user_required']) {
    const told = await chatTools({ maintain: () => ({ status: 'rejected', reason }) }).run('remember', { ref: 'obs-1', op: 'confirm', target: 'm1' });
    assert.equal(told.remembered, false); assert.equal(told.reason, reason);
    assert.ok(told.hint.startsWith('没有改成。') && told.hint.length > 6, reason);
  }
  assert.match(REMEMBER_HINTS.not_visible, /recall 给的、关于对方本人的/);
});

test('recall: one way per call, checked before Authority; every result bounded; each failure one log line without the arguments', async () => {
  const t = chatTools();
  for (const args of [{}, { query: 'a', id: 'b' }, { query: 'a', from: '2027-01-01T00:00:00Z', to: '2027-01-02T00:00:00Z' }, { from: '2027-01-01T00:00:00Z' }, { from: '2027-01-02T00:00:00Z', to: '2027-01-01T00:00:00Z' }, { query: ' ' }, { query: 'a', action: 'search' }]) await assert.rejects(t.run('recall', args), /INVALID_REQUEST/, JSON.stringify(args));
  assert.deepEqual(t.calls.filter(call => call[0] !== 'guard'), []);
  assert.ok(t.logs.every(line => /^conversation tool failed: recall (query|id|time|-) INVALID_REQUEST$/.test(line)), t.logs.join('\n'));
  await t.run('recall', { query: 'MOCK 猫' });
  await t.run('recall', { id: 'm1' });
  await t.run('recall', { from: '2027-01-01T00:00:00+08:00', to: '2027-01-02T00:00:00+08:00' });
  assert.deepEqual(t.calls.filter(call => call[0] !== 'guard').map(call => call[0]), ['search', 'read', 'recall']);
  // Bounded as every tool's output.
  const big = createSelfTools({ authority: { memorySearch: async () => ({ items: [{ id: 'x', text: '长'.repeat(9000) }] }) }, scope: OWN, guard: async () => {}, unified: true, log: () => {} });
  const value = JSON.parse((await big[1].execute('c', { query: '长' })).content[0].text);
  assert.equal(value.truncated, true);
});

test('work time: a recall that brings what she read or watched marks the run as holding outside content, so a file written after it is marked', async t => {
  const root = tempRoot(t), ws = new Workspace({ root: path.join(root, 'workspace') });
  const authority = { memorySearch: async ({ query }) => ({ items: query === 'web' ? [{ id: 'a1', kind: 'activity', label: '你自己读过、看过的东西', text: 'MOCK 外面的摘录' }] : [{ id: 'v1', text: 'MOCK 看法' }] }), selfRecord: async () => ({}) };
  const [workspace, recall] = createWorkTools({ authority, scope: OWN, guard: async () => {}, workspace: ws, unified: true, log: () => {} });
  assert.equal(recall.name, 'recall');
  const plain = await recall.execute('a', { query: 'own' });
  assert.deepEqual(plain.details, {});
  await workspace.execute('b', { action: 'write', path: '一.md', text: '一' });
  const marked = await recall.execute('c', { query: 'web' });
  assert.deepEqual(marked.details, { outside: true });
  await workspace.execute('d', { action: 'write', path: '二.md', text: '二' });
  assert.deepEqual([ws.read('一.md').outside ?? false, ws.read('二.md').outside], [false, true]);
  assert.equal(windowHoldsOutside([{ role: 'toolResult', toolName: 'recall', details: { outside: true } }]), true);
  // Her wake-up has no workspace: nothing is marked there.
  const [, wakeRecall] = createSelfTools({ authority, scope: OWN, guard: async () => {}, unified: true, log: () => {} });
  assert.deepEqual((await wakeRecall.execute('e', { query: 'web' })).details, {});
});

test('remember a timed intent: at, repeat and night checked before Authority; accepted, the answer says when it first goes out; a refusal says what to do; settle and update with at by id', async () => {
  const t = chatTools();
  const intent = { text: 'MOCK 提醒收衣服', quote: 'MOCK 八点提醒我收衣服' };
  const set = await t.run('remember', { ref: 'obs-1', type: 'intent.note', payload: { ...intent, at: '2027-01-15T20:00+08:00', repeat: 'daily' } });
  assert.deepEqual([set.status, set.remembered, set.hint], ['accepted', true, '定好了：第一次在北京时间 2027-01-15 20:00，之后每天这个时间。到时候你会在这个聊天里得到一次开口的机会。']);
  assert.deepEqual(t.calls.find(call => call[0] === 'submit')[1].payload, { ...intent, at: '2027-01-15T20:00+08:00', repeat: 'daily' });
  for (const [payload, pattern] of [
    [{ ...intent, at: '2027-01-15 20:00' }, /at 必须是北京时间/], [{ ...intent, at: '2027-01-15T20:00Z' }, /at 必须是北京时间/],
    [{ ...intent, repeat: 'daily' }, /repeat、night 只跟 at 一起用/], [{ ...intent, at: '2027-01-15T20:00+08:00', repeat: 'hourly' }, /repeat 只能是/],
    [{ ...intent, at: '2027-01-15T20:00+08:00', night: 'maybe' }, /night 只能是/], [{ ...intent, at: '2027-01-15T20:00+08:00', due: '2027-01-15' }, /有 at 就不填 due/],
  ]) await assert.rejects(t.run('remember', { ref: 'obs-1', type: 'intent.note', payload }), pattern, JSON.stringify(payload));
  await assert.rejects(t.run('remember', { ref: 'obs-1', type: 'fact.report', payload: { ...fact, at: '2027-01-15T20:00+08:00' } }), /多余字段 at/);
  // Refused by Authority: what to do.
  for (const [reason, pattern] of [['timed_at_night', /night=stay（晚点睡）或 rise（到点起来一趟）/], ['timed_at_passed', /已经过去/], ['timed_limit_reached', /太多/]]) {
    const told = await chatTools({ review: () => ({ status: 'rejected', reason }) }).run('remember', { ref: 'obs-1', type: 'intent.note', payload: { ...intent, at: '2027-01-16T03:00+08:00' } });
    assert.equal(told.remembered, false); assert.match(told.hint, pattern, reason);
  }
  // By id: cancel (settle), and a new time.
  const ops = chatTools({ maintain: body => ({ status: 'accepted', id: body.target, ...(body.at ? { nextAt: Date.parse('2027-01-16T14:00:00Z') } : {}) }) });
  assert.deepEqual(await ops.run('remember', { ref: 'obs-1', op: 'settle', target: 'i1' }), { status: 'accepted', id: 'i1', remembered: true, hint: '这件打算了结了；定了时间的，也不会再到点了。' });
  assert.deepEqual((await ops.run('remember', { ref: 'obs-1', op: 'update', target: 'i1', at: '2027-01-16T22:00+08:00', night: 'stay' })).hint, '时间改好了：下一次在北京时间 2027-01-16 22:00。');
  assert.deepEqual(ops.calls.filter(call => call[0] === 'maintain').map(([, body]) => body), [
    { streamId: PERSON.streamId, observationId: 'obs-1', op: 'settle', target: 'i1' },
    { streamId: PERSON.streamId, observationId: 'obs-1', op: 'update', target: 'i1', at: '2027-01-16T22:00+08:00', night: 'stay' }]);
  for (const args of [{ ref: 'obs-1', op: 'settle', target: 'i1', value: 'x' }, { ref: 'obs-1', op: 'update', target: 'i1', at: '2027-01-16T22:00+08:00', value: 'x' }, { ref: 'obs-1', op: 'confirm', target: 'i1', repeat: 'daily' }])
    await assert.rejects(ops.run('remember', args), /op 和字段对不上/, JSON.stringify(args));
});
