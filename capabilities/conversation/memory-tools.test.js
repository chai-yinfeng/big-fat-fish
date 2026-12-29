// The memory tools: `recall` and `remember` in a chat, and `recall` in her wake-ups. (The definitions'
// bytes are pinned in service.test.js.)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { AuthorityClient } from '../../authority/src/client.js';
import { ContentClient } from '../media/client.js';
import { SessionStore, conversationSessionId } from './sessions.js';
import { createGatewayStream } from './model.js';
import { createConversationExecutor } from './agent.js';
import { WINDOW_MARKER, WINDOW_MARKER_RESERVE } from './window.js';
import { Workspace } from './workspace.js';
import { createCompanionTools, createSelfTools, createOwnTools, windowHoldsOutside, proposalIdFor, RECALL_TOOL_SCHEMA, REMEMBER_TOOL_SCHEMA, REMEMBER_HINTS, SELF_TOOL_SCHEMA, WORKSPACE_TOOL_SCHEMA } from './tools.js';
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

test('a chat offers recall, remember, companion_content and companion_activity, in every kind of run; the prefix stable from run to run', async t => {
  const f = await setup(t, () => ({}));
  f.gateway.state.script.push(reply('一'), reply('二'), reply('三'));
  await f.executor.execute(chat('MOCK 第一轮'));
  await f.executor.execute(chat('MOCK 第二轮', { event: 'MOCK-EVENT' }));
  await f.executor.execute(chat('MOCK 第三轮'));
  const bodies = f.gateway.state.bodies;
  for (const body of bodies) {
    assert.deepEqual(names(body), ['recall', 'remember', 'companion_content', 'companion_activity']);
    for (const tool of body.tools) assert.equal(JSON.stringify(tool.function.parameters).match(/streamId|memoryEpoch|entityId|personId|requestId|path/), null);
  }
  for (let n = 1; n < bodies.length; n++) assert.equal(JSON.stringify(bodies[n].messages.slice(0, bodies[n - 1].messages.length)), JSON.stringify(bodies[n - 1].messages));
});

test('a stored session with calls of companion_scope, a tool no longer offered, is replayed as it was: the call, its result and the reply', async t => {
  const f = await setup(t, () => ({}));
  f.gateway.state.script.push(toolCall('recall', { query: 'MOCK 茶' }, undefined, 'call_old'), reply('记得'), reply('还记得'));
  await f.executor.execute(chat('MOCK 以前'));
  // The same run as a release that offered companion_scope stored it.
  const file = path.join(f.root, 'sessions', conversationSessionId(PERSON.streamId, 0) + '.jsonl'), stored = fs.readFileSync(file, 'utf8');
  const old = stored.replaceAll('"name":"recall","arguments":{"query":"MOCK 茶"}', '"name":"companion_scope","arguments":{"action":"search","query":"MOCK 茶"}').replaceAll('"toolName":"recall"', '"toolName":"companion_scope"');
  assert.notEqual(old, stored); assert.ok(!old.includes('"recall"'));
  fs.writeFileSync(file, old);
  const { model, streamFn } = createGatewayStream(f.gateway.config);
  const restarted = createConversationExecutor({ authority: new AuthorityClient(f.authority.config), content: new ContentClient(f.authority.config), store: new SessionStore(path.join(f.root, 'sessions')), model, streamFn, log: () => {} });
  assert.equal(await restarted.execute(chat('MOCK 现在')), '还记得');
  const body = f.gateway.state.bodies.at(-1), [call] = body.messages.find(m => m.tool_calls).tool_calls;
  assert.deepEqual([call.function.name, JSON.parse(call.function.arguments)], ['companion_scope', { action: 'search', query: 'MOCK 茶' }]);
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
  assert.equal(body.messages[3].tool_call_id, call.id);
  assert.deepEqual(names(body), ['recall', 'remember', 'companion_content', 'companion_activity']);
});

test('the definitions: short, no nudge, no retired appraisal kind, no learning.note, nothing that selects a scope', () => {
  const text = JSON.stringify([RECALL_TOOL_SCHEMA, REMEMBER_TOOL_SCHEMA]);
  assert.doesNotMatch(text, /gratitude|support|repair|learning\.note|remember to|always|must search|记得先/i);
  assert.deepEqual(REMEMBER_TOOL_SCHEMA.parameters.properties.payload.properties.kind.enum, ['boundary', 'outer', 'inner']);
  assert.deepEqual(REMEMBER_TOOL_SCHEMA.parameters.properties.type.enum, ['fact.report', 'experience.remember', 'appraisal.record', 'self.note', 'intent.note']);
  assert.deepEqual(Object.keys(RECALL_TOOL_SCHEMA.parameters.properties), ['query', 'from', 'to', 'id']);
  assert.ok(RECALL_TOOL_SCHEMA.description.length < 300 && REMEMBER_TOOL_SCHEMA.description.length < 500);
});

test('her wake-up and her own time each offer her own tools, recall last, the same bytes in both', async t => {
  const f = await setup(t, root => ({ workspace: new Workspace({ root: path.join(root, 'workspace') }) }));
  f.gateway.state.script.push(reply('<休息>'), reply('<休息>'));
  await f.executor.execute(own('qq:init:wake-1'));
  f.authority.state.clean = true;
  await f.executor.execute(own('qq:init:own-1'));
  const [wake, own2] = f.gateway.state.bodies;
  assert.deepEqual(names(wake), [SELF_TOOL_SCHEMA.name, 'companion_content', 'recall']);
  assert.deepEqual(names(own2), [SELF_TOOL_SCHEMA.name, 'companion_content', WORKSPACE_TOOL_SCHEMA.name, 'recall']);
  assert.equal(JSON.stringify(wake.tools.at(-1)), JSON.stringify(own2.tools.at(-1)));
});

test('recall in her wake-up asks Authority in her own conversation, by each of the three ways; Authority decides what that reaches', async t => {
  const f = await setup(t, () => ({}));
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

test('recall in a chat asks in that person\'s conversation with the window start', async t => {
  const f = await setup(t, () => ({}));
  f.gateway.state.script.push(toolCall('recall', { query: 'MOCK 猫' }), reply('好'));
  await f.executor.execute(chat('MOCK 我的猫'));
  const [search] = f.authority.state.requests.filter(r => r.route === '/v1/memory/search');
  assert.equal(search.body.streamId, PERSON.streamId);
  assert.ok(Number.isSafeInteger(search.body.windowFromAt));
});

test('a cut window says to use recall; the marker fits in what a cut counts for it', async t => {
  const f = await setup(t, () => ({ limit: 3500 }));
  for (let i = 0; i < 4; i++) f.gateway.state.script.push(reply('答' + i + '。'.repeat(150)));
  for (let i = 0; i < 4; i++) await f.executor.execute(chat('问' + i + '。'.repeat(150)));
  const last = f.gateway.state.bodies[3].messages;
  assert.ok(last[0].content.endsWith('\n\n' + WINDOW_MARKER), last[0].content.slice(-220));
  assert.ok(WINDOW_MARKER.length <= WINDOW_MARKER_RESERVE);
});

// The tools over a stand-in Authority.
function chatTools({ review = () => ({ status: 'accepted', revision: 7 }), maintain = () => ({ status: 'accepted', id: 'm-new' }), seen = evidence, turn } = {}) {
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
  const tools = createCompanionTools({ authority, scope: PERSON, requestId: 'r1', evidence: seen, ...(turn ? { turn } : {}), guard: async () => { calls.push(['guard']); }, sleep: async () => {}, log: line => logs.push(line) });
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  const run = async (name, args) => JSON.parse((await byName[name].execute('c', args)).content[0].text);
  return { tools, run, calls, logs };
}
const fact = { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' };

test('remember without a target: a proposal, keyed by its content, aliases only with a fact', async () => {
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
  assert.match(REMEMBER_HINTS.not_visible, /recall 或附注给的、关于对方本人的/);
});

test('a timed intent that is to be done and spoken of only when needed (`quiet`): set with a time, changed with one, and said back', async () => {
  const t = chatTools(), payload = { text: 'MOCK 盯票价', quote: 'MOCK 帮我盯着', at: '2027-01-15T20:00+08:00' };
  const plain = await t.run('remember', { ref: 'obs-1', type: 'intent.note', payload }), quiet = await t.run('remember', { ref: 'obs-1', type: 'intent.note', payload: { ...payload, quiet: true, repeat: 'daily' } });
  assert.match(plain.hint, /得到一次开口的机会。$/); assert.match(quiet.hint, /20:00[^]*你会在这个聊天里做这一步，有必要才说。$/);
  assert.deepEqual(t.calls.filter(call => call[0] === 'submit').map(([, body]) => body.payload.quiet), [undefined, true]);
  await t.run('remember', { ref: 'obs-1', op: 'update', target: 'i1', at: payload.at, quiet: false });
  assert.deepEqual(t.calls.find(call => call[0] === 'maintain')[1], { streamId: PERSON.streamId, observationId: 'obs-1', op: 'update', target: 'i1', at: payload.at, quiet: false });
  await assert.rejects(t.run('remember', { ref: 'obs-1', type: 'intent.note', payload: { text: 'x', quote: 'x', quiet: true, due: '2027-01-15' } }), /payload\.at 没给[^]*把 at 补上[^]*由你定第一次[^]*别把 quiet 删掉[^]*只有 due 的话，到那天不会叫你/);
  await assert.rejects(t.run('remember', { ref: 'obs-1', type: 'intent.note', payload: { ...payload, quiet: 'yes' } }), /quiet 只能是 true 或 false/);
  await assert.rejects(t.run('remember', { ref: 'obs-1', op: 'update', target: 'i1', value: 'x', quiet: true }), /quiet/);
});

test('in a turn about a timed intent, `remember` goes by the request and not by a message: progress, her next time, settle; anywhere else progress is refused', async () => {
  const turn = { text: '', initiated: true, timed: true, request: { id: 't-1', sourceEventId: 'e-0' } }, at = '2027-01-15T20:00+08:00', nextAt = Date.UTC(2027, 0, 15, 12);
  const t = chatTools({ seen: [], turn, maintain: body => ({ status: 'accepted', id: body.target, ...(body.at ? { nextAt } : {}) }) });
  assert.deepEqual(await t.run('remember', { op: 'update', target: 'i-1', progress: 'MOCK 还是 900', at }), { status: 'accepted', id: 'i-1', remembered: true, hint: '进度记下了。下一次在北京时间 2027-01-15 20:00。' });
  assert.deepEqual((await t.run('remember', { op: 'settle', target: 'i-1' })).hint, '这件事了结了，不会再到点了。');
  // Both in one call: noted, then settled.
  assert.equal((await chatTools({ seen: [], turn, maintain: body => { assert.deepEqual(body, { streamId: PERSON.streamId, requestId: 't-1', op: 'settle', target: 'i-1', progress: 'MOCK 到了' }); return { status: 'accepted', id: 'i-1' }; } }).run('remember', { op: 'settle', target: 'i-1', progress: 'MOCK 到了' })).hint, '进度记下了。这件事了结了，不会再到点了。');
  // A ref she made up in a turn that has none is left out; the request is never in her hands.
  await t.run('remember', { ref: 'obs-1', op: 'update', target: 'i-1', progress: 'MOCK' });
  assert.deepEqual(t.calls.filter(call => call[0] === 'maintain').map(([, body]) => body), [
    { streamId: PERSON.streamId, requestId: 't-1', op: 'update', target: 'i-1', progress: 'MOCK 还是 900', at },
    { streamId: PERSON.streamId, requestId: 't-1', op: 'settle', target: 'i-1' }, { streamId: PERSON.streamId, requestId: 't-1', op: 'update', target: 'i-1', progress: 'MOCK' }]);
  for (const [args, pattern] of [
    [{ op: 'update', target: 'i-1' }, /op 只能是 update/], [{ op: 'settle', target: 'i-1', progress: 'x', at }, /op 只能是 update/], [{ op: 'fade', target: 'i-1' }, /op 只能是 update/],
    [{ op: 'update', progress: 'x' }, /缺少字段 target/], [{ op: 'update', target: 'i-1', progress: ' ' }, /progress 必须是非空/], [{ op: 'update', target: 'i-1', progress: 'x'.repeat(601) }, /最多 600 个字，没有记下[^]*这次有 601 个字/],
    [{ op: 'update', target: 'i-1', progress: 'x', value: 'y' }, /多余字段 value/], [{ op: 'update', target: 'i-1', progress: 'x', requestId: 't-2' }, /多余字段 requestId/], [{ op: 'update', target: 'i-1', at: '明天' }, /at 必须是北京时间/],
    [{ type: 'intent.note', payload: { text: 'x', quote: 'x' } }, /缺少字段 ref/], [{ ref: 'obs-1', type: 'fact.report', payload: fact }, /UNOBSERVED_EVIDENCE/],
  ]) await assert.rejects(t.run('remember', args), pattern, JSON.stringify(args).slice(0, 80));
  assert.equal(t.calls.filter(call => call[0] === 'maintain').length, 3);
  // Authority's refusals, each with what to do.
  for (const [reason, hint] of [['not_visible', /只能记这一回合的那件事/], ['request_closed', /这一回合已经结束了/], ['timed_too_soon', /至少要在一小时以后/], ['timed_at_night', /night=stay/], ['progress_too_long', /最多 600 个字/], ['unsafe_text', /附注的标记/]]) {
    const told = await chatTools({ seen: [], turn, maintain: () => ({ status: 'rejected', reason }) }).run('remember', { op: 'update', target: 'i-1', progress: 'x' });
    assert.deepEqual([told.remembered, told.reason, told.hint.startsWith('没有记下。')], [false, reason, true]); assert.match(told.hint, hint);
  }
  // A person's message that carries a finished job: what they say goes by their message as ever, her record by the request.
  const chat = chatTools({ turn: { text: 'MOCK', initiated: false, request: { id: 'c-1' } } });
  await chat.run('remember', { ref: 'obs-1', op: 'settle', target: 'i-1' }); await chat.run('remember', { ref: 'obs-1', op: 'update', target: 'i-1', progress: 'x' });
  assert.deepEqual(chat.calls.filter(call => call[0] === 'maintain').map(([, body]) => [body.observationId, body.requestId]), [['obs-1', undefined], [undefined, 'c-1']]);
  // Settled by a message of theirs in an ordinary turn: a last note with it is left out, and it is settled.
  const over = chatTools({ turn: { text: 'MOCK', initiated: false } });
  assert.equal((await over.run('remember', { ref: 'obs-1', op: 'settle', target: 'i-1', progress: 'MOCK 不用了' })).remembered, true);
  assert.deepEqual(over.calls.filter(call => call[0] === 'maintain').map(([, body]) => body), [{ streamId: PERSON.streamId, observationId: 'obs-1', op: 'settle', target: 'i-1' }]);
  // No such request: an ordinary turn, and one she starts for another reason.
  for (const other of [{ text: 'MOCK', initiated: false }, { text: '', initiated: true }]) {
    const plain = chatTools({ turn: other });
    await assert.rejects(plain.run('remember', { ref: 'obs-1', op: 'update', target: 'i-1', progress: 'x' }), /progress 只在到点做事的回合/);
    assert.deepEqual(plain.calls.filter(call => call[0] === 'maintain'), []);
  }
});

test('an operation by id with no ref goes by the one message of theirs in this turn; with several, with none, in a turn of hers, or with a wrong ref it is refused, and a new memory always names one', async () => {
  const one = chatTools(); assert.equal((await one.run('remember', { op: 'settle', target: 'i-1' })).status, 'accepted');
  assert.deepEqual(one.calls.find(call => call[0] === 'maintain')[1], { streamId: PERSON.streamId, observationId: 'obs-1', op: 'settle', target: 'i-1' });
  await assert.rejects(one.run('remember', { ref: 'obs-2', op: 'settle', target: 'i-1' }), /UNOBSERVED_EVIDENCE/);
  await assert.rejects(one.run('remember', { type: 'intent.note', payload: { text: 'x', quote: 'x' } }), /缺少字段 ref/);
  const two = [...evidence, { ref: 'obs-9', eventId: 'e-9', role: 'user' }];
  for (const options of [{ seen: two }, { seen: [] }, { seen: evidence.map(item => ({ ...item, role: 'assistant' })) }, { turn: { text: '', initiated: true } }]) {
    const t = chatTools(options); await assert.rejects(t.run('remember', { op: 'settle', target: 'i-1' }), /缺少字段 ref/); assert.equal(t.calls.some(call => call[0] === 'maintain'), false);
  }
});

test('an intent without a time: accepted, and the answer says nothing will bring her back', async () => {
  const t = chatTools(), payload = { text: 'MOCK 考试', quote: 'MOCK 我要考试' };
  assert.match((await t.run('remember', { ref: 'obs-1', type: 'intent.note', payload: { ...payload, due: '2027-01-15' } })).hint, /^已经记住，但没有定时间：到 2027-01-15 那天不会叫你。[^]*update 给 at。$/);
  assert.match((await t.run('remember', { ref: 'obs-1', type: 'intent.note', payload })).hint, /以后不会叫你/);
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
  const big = createSelfTools({ authority: { memorySearch: async () => ({ items: [{ id: 'x', text: '长'.repeat(9000) }] }) }, scope: OWN, guard: async () => {}, log: () => {} });
  const value = JSON.parse((await big.at(-1).execute('c', { query: '长' })).content[0].text);
  assert.equal(value.truncated, true);
});

test('her own time: a recall that brings what she read or watched marks the run as holding outside content, so a file written after it is marked', async t => {
  const root = tempRoot(t), ws = new Workspace({ root: path.join(root, 'workspace') });
  const authority = { memorySearch: async ({ query }) => ({ items: query === 'web' ? [{ id: 'a1', kind: 'activity', label: '你自己读过、看过的东西', text: 'MOCK 外面的摘录' }] : [{ id: 'v1', text: 'MOCK 看法' }] }), selfRecord: async () => ({}) };
  const [, , workspace, recall] = createOwnTools({ authority, scope: OWN, guard: async () => {}, workspace: ws, log: () => {} });
  assert.equal(recall.name, 'recall');
  const plain = await recall.execute('a', { query: 'own' });
  assert.deepEqual(plain.details, {});
  await workspace.execute('b', { action: 'write', path: '一.md', text: '一' });
  const marked = await recall.execute('c', { query: 'web' });
  assert.deepEqual(marked.details, { outside: true });
  await workspace.execute('d', { action: 'write', path: '二.md', text: '二' });
  assert.deepEqual([ws.read('一.md').outside ?? false, ws.read('二.md').outside], [false, true]);
  assert.equal(windowHoldsOutside([{ role: 'toolResult', toolName: 'recall', details: { outside: true } }]), true);
  // A wake-up with cards has no workspace: nothing is marked there.
  const [, , wakeRecall] = createSelfTools({ authority, scope: OWN, guard: async () => {}, log: () => {} });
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
    [{ ...intent, repeat: 'daily' }, /payload\.at 没给/], [{ ...intent, at: '2027-01-15T20:00+08:00', repeat: 'hourly' }, /repeat 只能是/],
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
