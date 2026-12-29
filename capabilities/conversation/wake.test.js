// Her private wake-up (`input.wake`): a run in her own conversation, which is nobody's. Its request carries the
// briefing the channel handed over and nothing of any person; its one tool is companion_self.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AuthorityClient } from '../../authority/src/client.js';
import { ContentClient } from '../media/client.js';
import { SessionStore, conversationSessionId } from './sessions.js';
import { createGatewayStream } from './model.js';
import { createConversationExecutor, thinkingFor, briefingRecall, NOTE_OPEN, NOTE_CLOSE, EVENT_OPEN, WAKE_OPEN } from './agent.js';
import { renderBriefing, renderCard } from '../../authority/src/wake.js';
import { renderWorkBriefing } from '../../authority/src/work.js';
import { REST_MARK } from './executor.js';
import { BESIDE_NOTE } from './window.js';
import { SELF_TOOL_SCHEMA, REMEMBER_TOOL_SCHEMA, CONTENT_TOOL_SCHEMA, ACTIVITY_TOOL_SCHEMA, createCompanionTools, createSelfTools, createWorkTools } from './tools.js';
import { tempRoot, fakeAuthority, fakeGateway, reply, toolCall, saidWithCall } from './fixtures.js';

const OWN = { streamId: 'qq:self', memoryEpoch: 0 }, PERSON = { streamId: 'qq:100:private:200', memoryEpoch: 0 };
const BRIEFING = '现在是 2027年1月15日 周五 16:00（北京时间）。这次醒来是因为：到点了。\n你还没有写过日记。\n你还没有写过心情。\n今天你已经主动找过 0 个人。\n现在可以去找的人有 1 个，每人一张小卡，方括号里是这个人的代号；卡上的数字只是事实，不是要你做什么：\n[p-0a1b2c] 上次聊天是 3 天前；最近 14 天对方说了 12 句；你还没有主动找过对方；最近 7 天你主动找过对方 0 次；认识 40 天了。\n  你没有给这个人留下打算。';
const wakeRequest = (id = 'qq:init:wake-1', text = BRIEFING) => ({ scope: OWN, requestId: id, input: { text, wake: true }, timeoutMs: 10000 });
async function setup(t) {
  const root = tempRoot(t), authority = await fakeAuthority(t, root), gateway = await fakeGateway(t, root), sessionsDir = path.join(root, 'sessions');
  const { model, streamFn } = createGatewayStream(gateway.config);
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), content: new ContentClient(authority.config), store: new SessionStore(sessionsDir), model, streamFn, clock: () => Date.parse('2027-01-15T08:00:30Z'), log: () => {} });
  return { authority, gateway, sessionsDir, executor };
}
const lastUser = body => body.messages.findLast(m => m.role === 'user');
const blocks = message => message.content.map(part => part.text);

/** The log line of a failed companion_self call: fixed words only. */
const OWN_LINE = /^conversation tool failed: companion_self - (?:INVALID_REQUEST field=[a-z.?]+ why=[a-z_]+|(?!INVALID_REQUEST)[A-Z_]+)$/;

test('wake-up: words beside a call get no line about them, since nothing there goes to anyone', async t => {
  const f = await setup(t);
  f.gateway.state.script.push(saidWithCall('MOCK 想想', toolCall('recall', { query: 'MOCK' })), reply('好'));
  await f.executor.execute(wakeRequest());
  assert.ok(!JSON.stringify(f.gateway.state.bodies.at(-1)).includes(BESIDE_NOTE));
});

test('wake-up: her own system text and session, the briefing where a message would be, companion_self and recall as the only tools, thinking on, counted as proactive work', async t => {
  const f = await setup(t);
  f.authority.state.text = '[人格]\n大肥鱼，说话简短';
  f.gateway.state.script.push(toolCall(SELF_TOOL_SCHEMA.name, { mood: 'MOCK 有点想出去走走', reach: [{ label: 'p-0a1b2c', reason: 'MOCK 想问问近况' }] }, 'MOCK thinking'), reply('记好了，再眯一会儿。'));
  assert.equal(await f.executor.execute(wakeRequest()), '记好了，再眯一会儿');
  const [body, second] = f.gateway.state.bodies;
  // Her own tool (then recall), with nothing in it that could name anyone.
  assert.deepEqual(body.tools.map(tool => tool.function.name), ['companion_self', 'recall']);
  assert.deepEqual(Object.keys(body.tools[0].function.parameters.properties), ['mood', 'note', 'reach', 'activity', 'work', 'timer']);
  assert.equal(JSON.stringify(body.tools[0]).match(/streamId|memoryEpoch|entityId|personId|requestId|target|to"/), null);
  // Her own stable system text: the persona, no channel part, no sentence about the people she chats with.
  const system = body.messages[0].content;
  // It holds for both kinds of wake-up: one with cards, and one that is her own.
  assert.match(system, /有的完全留给你自己，简报里会写明这次不找人，也没有任何人的小卡；有的很短，是你之前自己挑的视频看完了.*不找人；其余的还有你最近一篇日记，和现在可以去找的每个人一张小卡/);
  assert.match(system, /这里是你自己的时间/); assert.match(system, /大肥鱼，说话简短/); assert.match(system, /只回复 <休息>/);
  assert.doesNotMatch(system, /对谁你都是同一个你|语音|QQ|常驻档案/);
  // The note says nobody wrote; there is no evidence line; then the briefing, marked.
  const [note, typed] = blocks(lastUser(body));
  assert.ok(note.startsWith(NOTE_OPEN) && note.endsWith(NOTE_CLOSE + '\n'));
  assert.match(note, /这一条不是任何人发来的消息/); assert.match(note, /^现在是 2027年1月15日 周五 16:00（北京时间）$/m);
  assert.doesNotMatch(note, /本轮可引用的聊天证据|对方/);
  assert.equal(typed, WAKE_OPEN + BRIEFING);
  assert.ok(!typed.startsWith(EVENT_OPEN));
  // Nothing that identifies a person outside Authority anywhere in the request (the cards carry opaque labels only).
  assert.doesNotMatch(JSON.stringify(body), /owner|person:|private:|9999\d{8}/i);
  // Thinking on; every provider request of the run carries the gateway's mark for proactive work.
  assert.deepEqual([body.thinking, body.reasoning_effort], [{ type: 'enabled' }, 'high']);
  assert.deepEqual(f.gateway.state.marks, ['initiated', 'initiated']);
  // Authority was asked first whether this is her work time (a bare context of her own conversation), then for her own
  // conversation's context, without a query and without a profile.
  const [probe, { windowFromAt, ...asked }] = f.authority.state.requests.filter(r => r.route === '/v1/context').map(r => r.body);
  assert.deepEqual(probe, { streamId: OWN.streamId, query: '', budgetChars: 1 });
  assert.deepEqual(asked, { streamId: OWN.streamId, query: '', budgetChars: 4000, exclude: [], profile: false, selfDoc: false });
  assert.ok(Number.isSafeInteger(windowFromAt));
  // What she wrote down went to Authority under the bound conversation, and she was told how it went.
  assert.deepEqual(f.authority.state.requests.filter(r => r.route === '/v1/self').map(r => r.body), [{ streamId: OWN.streamId, mood: 'MOCK 有点想出去走走', reach: [{ label: 'p-0a1b2c', reason: 'MOCK 想问问近况' }] }]);
  assert.deepEqual(JSON.parse(second.messages.findLast(m => m.role === 'tool').content), { mood: '记下了。', reach: ['p-0a1b2c：记下了。这次醒来结束以后，你会在对方自己的聊天里得到一次开口的机会；到时候说不说仍然由你决定。'] });
  // Its own session file; no other conversation's file exists or is touched.
  assert.deepEqual(fs.readdirSync(f.sessionsDir), [conversationSessionId(OWN.streamId, 0) + '.jsonl']);
  const run = JSON.parse(fs.readFileSync(path.join(f.sessionsDir, conversationSessionId(OWN.streamId, 0) + '.jsonl'), 'utf8'));
  assert.deepEqual(run.messages.map(m => m.role), ['user', 'assistant', 'toolResult', 'assistant']);
  assert.doesNotMatch(JSON.stringify(run), /MOCK thinking/);
});

test('wake-up: she may do nothing (<休息>), or write something down and say no more; the next wake-up extends the same conversation', async t => {
  const f = await setup(t);
  f.gateway.state.script.push(reply(REST_MARK), toolCall(SELF_TOOL_SCHEMA.name, { note: 'MOCK 随笔' }), reply(''), reply(REST_MARK));
  assert.equal(await f.executor.execute(wakeRequest('qq:init:wake-1')), REST_MARK);
  assert.equal(f.authority.state.requests.filter(r => r.route === '/v1/self').length, 0);
  // No words after the tool: a rest, not a failure.
  assert.equal(await f.executor.execute(wakeRequest('qq:init:wake-2')), REST_MARK);
  assert.equal(await f.executor.execute(wakeRequest('qq:init:wake-3')), REST_MARK);
  const bodies = f.gateway.state.bodies;
  assert.equal(bodies.length, 4);
  // Same system text and tool on every wake-up, and each request is the one before it plus new messages.
  for (const body of bodies) assert.deepEqual([body.messages[0].content, JSON.stringify(body.tools)], [bodies[0].messages[0].content, JSON.stringify(bodies[0].tools)]);
  const flat = messages => JSON.stringify(messages.map(m => m.role === 'assistant' ? { ...m, reasoning_content: '' } : m));
  for (let n = 1; n < bodies.length; n++) assert.equal(flat(bodies[n].messages.slice(0, bodies[n - 1].messages.length)), flat(bodies[n - 1].messages), `request ${n + 1} extends request ${n}`);
  // What is replayed for the wordless run is the rest mark.
  assert.equal(bodies[3].messages.filter(m => m.role === 'assistant').at(-1).content, REST_MARK);
});

test('wake-up and a conversation with a person share no tool but recall, no system text and no session', async t => {
  const f = await setup(t);
  f.gateway.state.script.push(reply('你好呀'), reply(REST_MARK), reply('在呢'));
  const ordinary = text => ({ scope: PERSON, requestId: 'qq-message-' + text.length, input: { text, evidence: [{ ref: 'obs-1', eventId: 'onebot:v11:message:7', role: 'user' }] }, timeoutMs: 10000 });
  await f.executor.execute(ordinary('MOCK-PERSON 你好'));
  await f.executor.execute(wakeRequest());
  await f.executor.execute(ordinary('MOCK-PERSON 还在吗'));
  const [first, wake, later] = f.gateway.state.bodies;
  for (const body of [first, later]) {
    assert.deepEqual(body.tools.map(tool => tool.function.name), ['recall', 'remember', 'companion_content', 'companion_activity']);
    assert.doesNotMatch(JSON.stringify(body), /companion_self|私下时间|这里是你自己的时间|现在可以去找的人/);
  }
  assert.deepEqual(wake.tools.map(tool => tool.function.name), ['companion_self', 'recall']);
  // The person's words are in their own conversation only; the wake-up request has none of them.
  assert.doesNotMatch(JSON.stringify(wake), /MOCK-PERSON|你好呀|remember|companion_content|companion_activity/);
  assert.equal(later.messages.length, first.messages.length + 2);
  assert.deepEqual(fs.readdirSync(f.sessionsDir).sort(), [conversationSessionId(OWN.streamId, 0), conversationSessionId(PERSON.streamId, 0)].map(id => id + '.jsonl').sort());
  // Her own tool is not one of a chat's, and a chat does not offer it.
  assert.ok(![REMEMBER_TOOL_SCHEMA.name, CONTENT_TOOL_SCHEMA.name, ACTIVITY_TOOL_SCHEMA.name].includes(SELF_TOOL_SCHEMA.name));
  assert.ok(!createCompanionTools({ authority: {}, scope: PERSON, requestId: 'r', evidence: [], guard: async () => {} }).some(tool => tool.name === SELF_TOOL_SCHEMA.name));
});

test('wake-up: only the channel can mark one, and with nothing but the briefing text', async t => {
  const f = await setup(t);
  for (const input of [{ text: 'x', wake: false }, { text: 'x', wake: 'true' }, { text: '', wake: true }, { text: 'x', wake: true, initiated: true }, { text: 'x', wake: true, light: true }, { text: 'x', wake: true, event: 'y' },
    { text: 'x', wake: true, queryText: 'MOCK' }, { text: 'x', wake: true, evidence: [] }, { text: 'x', wake: true, mediaRefs: [] }, { text: 'x', wake: true, streamId: PERSON.streamId }]) {
    await assert.rejects(f.executor.execute({ scope: OWN, requestId: 'r-bad', input, timeoutMs: 10000 }), { code: 'INVALID_EXECUTION_REQUEST' });
  }
  // Where it may run is Authority's word, not the channel's: a wake-up aimed at a person's conversation is refused
  // before anything is stored or sent to the model, and so is any other kind of run aimed at her own conversation.
  await assert.rejects(f.executor.execute({ ...wakeRequest(), scope: PERSON }), { code: 'AUTHORITY_BINDING_REQUIRED' });
  for (const input of [{ text: 'MOCK 你好', evidence: [{ ref: 'obs-1', eventId: 'e-1', role: 'user' }] }, { text: 'MOCK-EVENT', initiated: true }, { text: 'MOCK 你好', event: 'MOCK-EVENT' }])
    await assert.rejects(f.executor.execute({ scope: OWN, requestId: 'r-own', input, timeoutMs: 10000 }), { code: 'AUTHORITY_BINDING_REQUIRED' });
  assert.equal(f.gateway.state.bodies.length, 0);
  assert.deepEqual(fs.readdirSync(f.sessionsDir), []);
  assert.deepEqual([thinkingFor({ wake: true }), thinkingFor({ wake: true, chatThinking: false })], ['high', 'high']);
  // A paused world or a retired epoch stops it like any run.
  f.authority.state.paused = true;
  await assert.rejects(f.executor.execute(wakeRequest()), { code: 'WORLD_PAUSED' });
  f.authority.state.paused = false; f.authority.state.epoch = 1;
  await assert.rejects(f.executor.execute(wakeRequest()), { code: 'EXECUTION_EPOCH_RETIRED' });
});

test('companion_self: a call must carry something within its bounds; a refusal comes back with what to do about it; the world is re-checked first', async () => {
  const sent = [], lines = [];
  let guarded = 0, answer = body => ({ ...(body.mood === undefined ? {} : { mood: 'accepted' }), ...(body.note === undefined ? {} : { note: 'rejected:unsafe_text' }), ...(body.reach === undefined ? {} : { reach: body.reach.map((_, index) => ['accepted', 'rejected:unsafe_text'][index]) }) });
  const [tool] = createSelfTools({ authority: { selfRecord: async body => { sent.push(body); return answer(body); } }, scope: OWN, guard: async () => { guarded++; }, log: line => lines.push(line) });
  const call = async args => JSON.parse((await tool.execute('call', args)).content[0].text);
  const one = { label: 'p-0a1b2c', reason: 'MOCK 想问问近况' };
  const bad = [{}, { mood: '' }, { mood: '   ' }, { mood: '长'.repeat(121) }, { note: '长'.repeat(401) }, { outreach: 'yes' }, { mood: 'x', person: 'p-0a1b2c' }, { mood: 'x', streamId: PERSON.streamId }, null, 'x',
    { reach: one }, { reach: [one, one] }, { reach: ['p-0a1b2c'] }, { reach: [{ label: 'p-0a1b2c' }] }, { reach: [{ ...one, streamId: PERSON.streamId }] }, { reach: [{ about: 'c1' }] }, { reach: [{ label: '', reason: 'x' }] }, { reach: [{ label: 'p-0a1b2c', reason: '长'.repeat(81) }] }, { reach: [{ label: 'p-0a1b2c', reason: ' ' }] }];
  for (const args of bad) await assert.rejects(tool.execute('call', args), { code: 'INVALID_REQUEST' }, JSON.stringify(args));
  assert.deepEqual([sent.length, guarded], [0, 0]);
  const told = await call({ mood: '长'.repeat(120), note: 'MOCK 随笔', reach: [one] });
  assert.deepEqual([told.mood, told.note], ['记下了。', '没有记下：里面有记忆中枢附注的标记，没有记下；去掉以后可以再试一次。']);
  assert.match(told.reach[0], /^p-0a1b2c：记下了。.*说不说仍然由你决定。$/);
  assert.deepEqual(sent, [{ streamId: OWN.streamId, mood: '长'.repeat(120), note: 'MOCK 随笔', reach: [one] }]);
  assert.equal(guarded, 1);
  // The label is trimmed; a refused reason says why.
  answer = () => ({ reach: ['rejected:unsafe_text'] });
  assert.match((await call({ reach: [{ label: ' p-1b2c3d ', reason: 'MOCK 第二个理由' }] })).reach[0], /^p-1b2c3d：没有记下：里面有记忆中枢附注的标记/);
  assert.deepEqual(sent.at(-1), { streamId: OWN.streamId, reach: [{ label: 'p-1b2c3d', reason: 'MOCK 第二个理由' }] });
  // What she wants to pick up: its short number, with or without the brackets it stands in; an empty one is none. She is
  // told when it was left out.
  answer = () => ({ reach: ['accepted'] });
  for (const [about, passed] of [['c1', { about: 'c1' }], [' [c1] ', { about: 'c1' }], ['', {}]]) {
    assert.doesNotMatch((await call({ reach: [{ ...one, about }] })).reach[0], /about/);
    assert.deepEqual(sent.at(-1), { streamId: OWN.streamId, reach: [{ ...one, ...passed }] });
  }
  answer = () => ({ reach: ['accepted'], reachAboutIgnored: 1 });
  assert.match((await call({ reach: [{ ...one, about: 'c9' }] })).reach[0], /^p-0a1b2c：记下了。.*about 指的那条不能带到对方那里.*这次不带。$/);
  // Nobody this time is a choice too; every refusal has its own words.
  answer = body => ({ reach: body.reach.map(() => 'accepted') });
  assert.deepEqual(await call({ reach: [] }), { reach: '这次不找人。' });
  for (const [check, words] of Object.entries({ 'rejected:own_time': /这次醒来是你自己的时间，不找人/, 'rejected:not_candidate': /不在这次的小卡里/, 'rejected:duplicate': /只用写一次/, 'rejected:too_long': /太长了/, 'rejected:whatever': /被拒收/ })) {
    answer = () => ({ reach: [check] });
    assert.match((await call({ reach: [one] })).reach[0], words);
  }
  // An answer that does not match what was asked is not passed on as if it did.
  answer = () => ({ reach: [] });
  await assert.rejects(tool.execute('call', { reach: [one] }), { code: 'SELF_RESPONSE_INVALID' });
  answer = () => ({ mood: 'rejected:unsafe_text' });
  assert.match((await call({ mood: 'MOCK <<<' })).mood, /^没有记下：里面有记忆中枢附注的标记/);
  // One stderr line per failed call: the tool, the code, and for a call out of shape which field and why; never what she wrote.
  assert.equal(lines.length, bad.length + 1);
  assert.deepEqual(lines.slice(0, 5).concat(lines.slice(6, 7), lines.slice(13, 14), lines.slice(-2)).map(line => line.replace('conversation tool failed: companion_self - ', '')), [
    'INVALID_REQUEST field=call why=empty', 'INVALID_REQUEST field=call why=empty', 'INVALID_REQUEST field=call why=empty', 'INVALID_REQUEST field=mood why=too_long', 'INVALID_REQUEST field=note why=too_long',
    'INVALID_REQUEST field=? why=not_here', 'INVALID_REQUEST field=reach.reason why=missing', 'INVALID_REQUEST field=reach.reason why=missing', 'SELF_RESPONSE_INVALID']);
  assert.ok(lines.slice(0, -1).every(line => OWN_LINE.test(line)), lines.join('\n'));
});

test('companion_self: what can mean one thing only is taken: fields that say nothing, several things in one call, brackets around a number, a time without its offset; what cannot is refused before anything is done', async () => {
  const sent = [], lines = [];
  let search = async () => ({ results: [] });
  const authority = { selfRecord: async body => { sent.push(body); return { ...Object.fromEntries(['mood', 'note', 'work', 'timer', 'activity'].filter(key => body[key] !== undefined).map(key => [key, 'accepted'])), ...(body.reach ? { reach: body.reach.map(() => 'accepted') } : {}) }; } };
  const [tool] = createSelfTools({ authority, content: { call: () => search() }, scope: OWN, guard: async () => {}, log: line => lines.push(line) });
  const call = async args => { sent.length = 0; return JSON.parse((await tool.execute('call', args)).content[0].text); };
  const became = async args => { await call(args); return sent.map(({ streamId, ...body }) => body); };
  const reach = [{ label: 'p-0a1b2c', reason: 'MOCK 想聊聊' }], at = '2027-01-15T20:00+08:00', timer = { text: 'MOCK 看书', at };
  for (const [args, body] of [
    [{ mood: 'MOCK', note: '', reach: [], work: false, activity: null, timer: {} }, { mood: 'MOCK', reach: [] }],
    [{ reach: [{ label: '[p-0a1b2c]', reason: 'MOCK 想聊聊', about: '' }] }, { reach }],
    [{ mood: 'MOCK', reach, work: true, timer }, { mood: 'MOCK', reach, work: true, timer }],
    ...['2027-01-15 20:00', '2027-01-15T20:00', '2027-01-15T20:00:00+08:00', ' 2027-01-15T20:00+0800'].map(value => [{ timer: { ref: '', text: 'MOCK 看书', at: value, cancel: false } }, { timer }]),
    [{ timer: { ref: '[t1]', cancel: true, text: '' } }, { timer: { ref: 't1', cancel: true } }],
    [{ activity: { action: 'search', query: 'MOCK', url: '', pick: null, about: '[i1]' } }, { activity: { action: 'search', query: 'MOCK', about: 'i1' } }],
    [{ activity: { action: 'videos', query: '', about: 'i1' } }, { activity: { action: 'videos' } }],
  ]) assert.deepEqual(await became(args), [body], JSON.stringify(args));
  // Written down first, then the activity; a search that fails afterwards does not hide that the rest is kept.
  assert.deepEqual([Object.keys(await call({ mood: 'MOCK', activity: { action: 'search', query: 'MOCK' } })).slice(0, 2), sent.map(body => Object.keys(body)[1])], [['mood', 'results'], ['mood', 'activity']]);
  assert.deepEqual(lines, []);
  search = async () => { throw Object.assign(new Error('MOCK 内情'), { code: 'CONTENT_OPERATION_UNAVAILABLE' }); };
  assert.deepEqual(await call({ mood: 'MOCK', activity: { action: 'search', query: 'MOCK' } }), { mood: '记下了。', activity: '上面的已经记下，不用再写；查或看的这一步没有做成（CONTENT_OPERATION_UNAVAILABLE）。' });
  await assert.rejects(call({ activity: { action: 'search', query: 'MOCK' } }), { code: 'CONTENT_OPERATION_UNAVAILABLE' });
  assert.deepEqual(lines.splice(0), Array(2).fill('conversation tool failed: companion_self - CONTENT_OPERATION_UNAVAILABLE'));
  // Refused as a whole, with nothing written down and a line that names the field and never what stood in it.
  for (const [args, field, why, words] of [
    [{ mood: 'MOCK', activity: { action: 'read', url: 'https://example.com/MOCK-SECRET' } }, 'activity.url', 'not_shown', /先 search，再 read/],
    [{ mood: 'MOCK', activity: { action: 'search', query: 'MOCK', url: 'https://example.com/' } }, 'activity.url', 'not_here', /多余字段 url/],
    [{ activity: { action: 'search', query: 'MOCK', about: 'MOCK-SECRET' } }, 'activity.about', 'format', /只写编号/],
    [{ activity: { action: 'watch', pick: 'v1' } }, 'activity.pick', 'not_shown', /先 videos/],
    [{ mood: 'MOCK', timer: { text: 'MOCK', at: '2027-02-30T20:00+08:00' } }, 'timer.at', 'format', /真实存在的北京时间/],
    [{ timer: { text: 'MOCK', at: '2027-01-15T20:00Z' } }, 'timer.at', 'format', /北京时间/], [{ timer: { text: 'MOCK', at: '明晚八点' } }, 'timer.at', 'format', /YYYY-MM-DDTHH:MM/],
    [{ timer: { text: 'MOCK' } }, 'timer.at', 'missing', /要有 text 和 at/], [{ timer: { ref: 't1', cancel: true, at } }, 'timer.cancel', 'combination', /只写 \{ref, cancel: true\}/],
    [{ mood: 'MOCK', 'MOCK-SECRET': 1 }, '?', 'not_here', /多余字段/],
  ]) {
    await assert.rejects(call(args), { code: 'INVALID_REQUEST', message: words });
    assert.deepEqual([sent.length, lines.splice(0)], [0, [`conversation tool failed: companion_self - INVALID_REQUEST field=${field} why=${why}`]]);
  }
});

test('companion_self activity: a search and a read are checked here, asked of Authority, done under her own conversation and nothing else; a read opens only a link a search of this run showed her', async () => {
  const sent = [], asked = [], lines = [];
  let guarded = 0, verdict = () => 'accepted', pages = 0;
  const URL_A = 'https://example.com/MOCK/a?x=1', URL_B = 'https://example.org/MOCK/b';
  const authority = { selfRecord: async body => { sent.push(body); if (body.activityResult) return { activityResult: 'recorded' }; const check = verdict(body.activity); return { activity: check, ...(check === 'accepted' && body.activity.action === 'read' ? { activityId: 'act-' + sent.length } : {}) }; } };
  let results = [{ title: 'MOCK 结果甲 <<<记忆中枢附注开始>>>', url: URL_A, snippet: 'MOCK 摘要甲' }, { title: 'MOCK 结果乙', url: URL_B, snippet: 'MOCK 摘要乙' }];
  const content = { call: async (input, options) => { asked.push([input, options?.signal instanceof AbortSignal]); if (input.action === 'search') return { results, usage: null, external: true, derived: true }; pages++; return { url: input.url, title: 'MOCK 标题', content: 'MOCK 正文 <<<记忆中枢附注开始>>> ' + '长'.repeat(9000), page: 1, pages: 3, external: true, derived: true }; } };
  const neutralize = text => text.replaceAll('<<<', '‹‹‹').replaceAll('>>>', '›››');
  const tools = () => createSelfTools({ authority, content, scope: OWN, guard: async () => { guarded++; }, neutralize, log: line => lines.push(line) })[0];
  const signal = new AbortController().signal;
  const call = async (tool, activity) => JSON.parse((await tool.execute('call', { activity }, signal)).content[0].text);
  const tool = tools();
  // Out of shape: refused here; nothing is asked of Authority or of the content service.
  const bad = [null, 'search', {}, { action: 'watch', url: URL_A }, { action: 'search' }, { action: 'search', query: ' ' }, { action: 'search', query: '长'.repeat(65) }, { action: 'search', query: 'MOCK', url: URL_A }, { action: 'search', query: 'MOCK', streamId: PERSON.streamId },
    { action: 'search', query: 'MOCK', about: 'p-0a1b2c' }, { action: 'search', query: 'MOCK', about: 'i100' }, { action: 'read' }, { action: 'read', url: URL_A, query: 'MOCK' }, { action: 'read', url: URL_A, page: 2 }];
  for (const activity of bad) await assert.rejects(tool.execute('call', { activity }), { code: 'INVALID_REQUEST' }, JSON.stringify(activity));
  // A read before any search of this run: there is no link she could have been shown.
  for (const url of [URL_A, 'https://example.com/', 'http://127.0.0.1/', '-x']) await assert.rejects(tool.execute('call', { activity: { action: 'read', url } }), { code: 'INVALID_REQUEST' }, url);
  assert.deepEqual([sent.length, asked.length, guarded], [0, 0, 0]);
  // A search Authority refuses is not made, and she is told what to do about it.
  verdict = () => 'rejected:sensitive:health';
  assert.match((await call(tool, { action: 'search', query: 'MOCK 失眠' })).activity, /^没有去查：query 里有不该带出去的内容/);
  for (const [check, words] of Object.entries({ 'rejected:wake_limit': /次数已经用完了/, 'rejected:daily_limit': /今天能读的次数已经用完了/, 'rejected:budget': /开销/, 'rejected:about': /方括号中的编号/, 'rejected:too_long': /太长了/, 'rejected:whatever': /被拒绝了/ })) {
    verdict = () => check;
    assert.match((await call(tool, { action: 'search', query: 'MOCK 冬眠' })).activity, words);
  }
  assert.deepEqual([asked.length, guarded], [0, 7]);
  // An accepted search: asked of Authority first, then made under her own conversation's scope; the outside text
  // comes back marked and with note delimiters replaced, the links untouched.
  verdict = () => 'accepted'; sent.length = 0;
  const searched = await call(tool, { action: 'search', query: ' MOCK 冬眠 ', about: 'i1' });
  assert.deepEqual(sent, [{ streamId: OWN.streamId, activity: { action: 'search', query: 'MOCK 冬眠', about: 'i1' } }]);
  assert.deepEqual(asked, [[{ action: 'search', query: 'MOCK 冬眠', streamId: OWN.streamId, memoryEpoch: OWN.memoryEpoch }, true]]);
  assert.deepEqual([searched.results.map(row => row.url), searched.results[0].title, searched.isNewEvidence, searched.isVerbatimUserText], [[URL_A, URL_B], 'MOCK 结果甲 ‹‹‹记忆中枢附注开始›››', false, false]);
  // A read: only a link exactly as a search of this run showed it.
  for (const url of [URL_A + '&y=2', URL_A.replace('https', 'http'), 'https://example.com/MOCK/a', URL_A + ' ', 'https://example.net/other']) await assert.rejects(tool.execute('call', { activity: { action: 'read', url } }), { code: 'INVALID_REQUEST' }, url);
  assert.deepEqual([sent.length, asked.length], [1, 1], 'a refused link reserves nothing and fetches nothing');
  const read = await call(tool, { action: 'read', url: URL_A, about: 'i1' });
  assert.deepEqual(sent.slice(1).map(body => Object.keys(body)), [['streamId', 'activity'], ['streamId', 'activityResult']]);
  assert.deepEqual(sent[1], { streamId: OWN.streamId, activity: { action: 'read', url: URL_A, about: 'i1' } });
  assert.deepEqual([sent[2].activityResult.id, sent[2].activityResult.title, sent[2].activityResult.excerpt.length, sent[2].activityResult.excerpt.startsWith('MOCK 正文')], ['act-2', 'MOCK 标题', 2000, true]);
  assert.deepEqual(asked[1], [{ action: 'fetch', url: URL_A, streamId: OWN.streamId, memoryEpoch: OWN.memoryEpoch }, true]);
  assert.ok(read.content.startsWith('MOCK 正文 ‹‹‹记忆中枢附注开始››› ') && read.content.endsWith('长'.repeat(9000)) && read.truncated === undefined && read.isNewEvidence === false);
  // Authority's limit, not the tool's: a second read is asked and refused there; nothing is fetched.
  verdict = activity => activity.action === 'read' ? 'rejected:wake_limit' : 'accepted';
  assert.match((await call(tool, { action: 'read', url: URL_B })).activity, /次数已经用完了/);
  assert.equal(pages, 1);
  // A result she was not shown (cut off to fit the tool output) cannot be read.
  results = Array.from({ length: 40 }, (_, index) => ({ title: 'MOCK ' + '题'.repeat(200), url: `https://example.com/MOCK/many/${index}`, snippet: '摘'.repeat(200) }));
  const many = await call(tool, { action: 'search', query: 'MOCK 很多' });
  assert.ok(many.truncated === true && many.results.length < 40);
  verdict = () => 'accepted';
  await assert.rejects(tool.execute('call', { activity: { action: 'read', url: 'https://example.com/MOCK/many/39' } }), { code: 'INVALID_REQUEST' });
  assert.equal((await call(tool, { action: 'read', url: many.results.at(-1).url })).url, many.results.at(-1).url);
  // Another run (the next wake-up) starts with nothing: a link of an earlier run is not hers to open again.
  const next = tools();
  await assert.rejects(next.execute('call', { activity: { action: 'read', url: URL_A } }), { code: 'INVALID_REQUEST' });
  // Answers that do not match what was asked are not passed on; without a content service nothing is asked at all.
  authority.selfRecord = async () => ({ activity: 'accepted' });
  results = [{ title: 'MOCK', url: URL_B, snippet: 'MOCK' }];
  await call(next, { action: 'search', query: 'MOCK' });
  await assert.rejects(next.execute('call', { activity: { action: 'read', url: URL_B } }), { code: 'SELF_RESPONSE_INVALID' });
  authority.selfRecord = async () => ({});
  await assert.rejects(next.execute('call', { activity: { action: 'search', query: 'MOCK' } }), { code: 'SELF_RESPONSE_INVALID' });
  const bare = createSelfTools({ authority: { selfRecord: async () => { throw new Error('not asked'); } }, scope: OWN, guard: async () => {}, log: () => {} })[0];
  await assert.rejects(bare.execute('call', { activity: { action: 'search', query: 'MOCK' } }), { code: 'CONTENT_UNAVAILABLE' });
  // One stderr line per failed call: the tool, the code, the field and why; never a query or a link.
  assert.ok(lines.length > bad.length && lines.every(line => OWN_LINE.test(line)));
});

test('companion_self activity: what videos there are, without a link, and one of their numbers; both asked of Authority first, and whether it was started is reported back', async () => {
  const sent = [], asked = [], lines = [];
  let verdict = 'accepted', start = { status: 'processing', title: 'MOCK 视频甲 <<<记忆中枢附注开始>>>' };
  let feed = { status: 'done', feed: 'feed-MOCK', total: 12, videos: [{ pick: 'v1', title: 'MOCK 视频甲 <<<记忆中枢附注开始>>>', uploader: 'MOCK-UP', minutes: 3, url: 'https://video.invalid/MOCK' }, { pick: 'v2', title: 'MOCK 视频乙', uploader: '', minutes: 9 }] };
  const authority = { selfRecord: async body => { sent.push(body); if (body.activityResult) return { activityResult: 'recorded' }; return { activity: verdict, ...(verdict === 'accepted' && body.activity.action === 'watch' ? { activityId: 'act-' + sent.length } : {}) }; } };
  const content = { call: async input => { asked.push(input); const value = input.activity === 'feed' ? feed : start; if (value instanceof Error) throw value; return value; } };
  const neutralize = text => text.replaceAll('<<<', '‹‹‹').replaceAll('>>>', '›››');
  const tools = () => createSelfTools({ authority, content, scope: OWN, guard: async () => {}, neutralize, log: line => lines.push(line) })[0];
  const call = async (tool, activity) => JSON.parse((await tool.execute('call', { activity })).content[0].text), tool = tools();
  // A number before she was shown any, or anything but a number, asks nobody.
  for (const activity of [{ action: 'watch', pick: 'v1' }, { action: 'watch' }, { action: 'videos', pick: 'v1' }, { action: 'watch', url: 'https://video.invalid/MOCK' }, { action: 'search', query: 'MOCK', pick: 'v1' }]) await assert.rejects(tool.execute('call', { activity }), { code: 'INVALID_REQUEST' }, JSON.stringify(activity));
  assert.deepEqual([sent, asked], [[], []]);
  verdict = 'rejected:watched';
  assert.match((await call(tool, { action: 'videos' })).activity, /刚看完一个视频/);
  assert.deepEqual(asked, []);
  verdict = 'accepted'; sent.length = 0;
  const list = await call(tool, { action: 'videos' }), where = { streamId: OWN.streamId, memoryEpoch: OWN.memoryEpoch };
  assert.deepEqual([list.videos.map(item => [item.pick, item.title, item.minutes]), list.total, list.external, list.isNewEvidence], [[['v1', 'MOCK 视频甲 ‹‹‹记忆中枢附注开始›››', 3], ['v2', 'MOCK 视频乙', 9]], 12, true, false]);
  assert.doesNotMatch(JSON.stringify(list), /https?:|feed-MOCK/);
  // Seeing the list is reported as nothing more than that.
  assert.deepEqual([sent, asked], [[{ streamId: OWN.streamId, activity: { action: 'videos' } }], [{ action: 'activity', capability: 'video-self', activity: 'feed', input: {}, ...where }]]);
  for (const pick of ['v3', 'v0', '1', 'MOCK 视频甲', 'https://video.invalid/MOCK']) await assert.rejects(tool.execute('call', { activity: { action: 'watch', pick } }), { code: 'INVALID_REQUEST' }, pick);
  sent.length = asked.length = 0;
  const started = await call(tool, { action: 'watch', pick: 'v1', about: 'i1' });
  assert.deepEqual([started.activity.startsWith('开始看了。'), started.title, started.isNewEvidence], [true, 'MOCK 视频甲 ‹‹‹记忆中枢附注开始›››', false]);
  assert.deepEqual(sent, [{ streamId: OWN.streamId, activity: { action: 'watch', about: 'i1' } }, { streamId: OWN.streamId, activityResult: { id: 'act-1', outcome: 'watching' } }]);
  assert.deepEqual(asked, [{ action: 'activity', capability: 'video-self', activity: 'watch', input: { feed: 'feed-MOCK', pick: 'v1', activityId: 'act-1' }, ...where }]);
  // Not started after all, whatever the reason: Authority is told, so nothing is counted or marked.
  for (const [value, words] of [[{ status: 'failed', code: 'busy' }, /排满了/], [{ status: 'failed', code: 'unavailable' }, /可以换一个/]]) {
    start = value; sent.length = 0;
    assert.match((await call(tool, { action: 'watch', pick: 'v2' })).activity, words);
    assert.deepEqual(sent.at(-1).activityResult.outcome, 'refused');
  }
  start = Object.assign(new Error('MOCK'), { code: 'CONTENT_UNAVAILABLE' }); sent.length = 0;
  await assert.rejects(tool.execute('call', { activity: { action: 'watch', pick: 'v2' } }), { code: 'CONTENT_UNAVAILABLE' });
  assert.deepEqual(sent.at(-1).activityResult.outcome, 'refused');
  for (const [check, words] of [['rejected:wake_limit', /已经挑过视频了/], ['rejected:daily_limit', /明天再说/], ['rejected:budget', /开销/], ['rejected:whatever', /被拒绝了/]]) { verdict = check; assert.match((await call(tool, { action: 'watch', pick: 'v1' })).activity, words); }
  verdict = 'accepted'; feed = { status: 'none' };
  assert.match((await call(tool, { action: 'videos' })).activity, /没有可以看的/);
  // Another run starts with nothing.
  await assert.rejects(tools().execute('call', { activity: { action: 'watch', pick: 'v1' } }), { code: 'INVALID_REQUEST' });
  assert.ok(lines.every(line => OWN_LINE.test(line)));
  // Her work time has the web and not this.
  const work = createWorkTools({ authority, content, scope: OWN, guard: async () => {}, workspace: null, log: () => {} })[0];
  assert.doesNotMatch(JSON.stringify(work.parameters), /videos|watch|pick/);
});

test('wake-up with an activity: the searches and the read of one run, through Authority and the content route of her own conversation; the next wake-up cannot open a link it only remembers', async t => {
  const f = await setup(t), URL_A = 'https://example.com/MOCK/a';
  f.authority.state.self = body => body.activityResult ? { activityResult: 'recorded' } : body.activity ? { activity: 'accepted', ...(body.activity.action === 'read' ? { activityId: 'act-1' } : {}) } : { mood: 'accepted' };
  f.authority.state.content = body => body.action === 'search' ? { results: [{ title: 'MOCK 结果', url: URL_A, snippet: 'MOCK 摘要' }], external: true, derived: true } : { url: body.url, title: 'MOCK 标题', content: 'MOCK 正文', page: 1, pages: 1, external: true, derived: true };
  f.gateway.state.script.push(toolCall(SELF_TOOL_SCHEMA.name, { activity: { action: 'search', query: 'MOCK 冬眠', about: 'i1' } }), toolCall(SELF_TOOL_SCHEMA.name, { activity: { action: 'read', url: URL_A, about: 'i1' } }), toolCall(SELF_TOOL_SCHEMA.name, { mood: 'MOCK 读完了' }), reply(REST_MARK));
  assert.equal(await f.executor.execute(wakeRequest('qq:init:wake-1')), REST_MARK);
  const routes = () => f.authority.state.requests.filter(r => r.route !== '/v1/context').map(r => [r.route, r.body.activity?.action ?? r.body.action ?? Object.keys(r.body).filter(key => key !== 'streamId')[0], r.body.streamId]);
  assert.deepEqual(routes(), [['/v1/self', 'search', 'qq:self'], ['/v1/content', 'search', 'qq:self'], ['/v1/self', 'read', 'qq:self'], ['/v1/content', 'fetch', 'qq:self'], ['/v1/self', 'activityResult', 'qq:self'], ['/v1/self', 'mood', 'qq:self']]);
  // Nothing of a person's conversation is named in any of it, and the content calls carry no source message.
  for (const request of f.authority.state.requests.filter(r => r.route === '/v1/content')) assert.deepEqual(Object.keys(request.body).sort(), request.body.action === 'search' ? ['action', 'memoryEpoch', 'query', 'streamId'] : ['action', 'memoryEpoch', 'streamId', 'url']);
  const [, afterSearch, afterRead] = f.gateway.state.bodies, tool = body => JSON.parse(body.messages.findLast(m => m.role === 'tool').content);
  assert.deepEqual([tool(afterSearch).results[0].url, tool(afterRead).content, tool(afterRead).isNewEvidence], [URL_A, 'MOCK 正文', false]);
  // Every provider request of the run is still counted as proactive work, with her tools and no other.
  assert.deepEqual([f.gateway.state.marks, f.gateway.state.bodies.every(body => body.tools.map(item => item.function.name).join() === 'companion_self,recall')], [['initiated', 'initiated', 'initiated', 'initiated'], true]);
  // The next wake-up replays the earlier run, link included, and still cannot read it: no search of this run returned it.
  f.authority.state.requests.length = 0;
  f.gateway.state.script.push(toolCall(SELF_TOOL_SCHEMA.name, { activity: { action: 'read', url: URL_A } }), reply(REST_MARK));
  assert.equal(await f.executor.execute(wakeRequest('qq:init:wake-2')), REST_MARK);
  assert.ok(JSON.stringify(f.gateway.state.bodies.at(-1).messages).includes(URL_A), 'the link is in the session she replays');
  assert.deepEqual(routes(), []);
  assert.match(f.gateway.state.bodies.at(-1).messages.findLast(m => m.role === 'tool').content, /必须是这次醒来里你自己 search 返回的结果中的一个链接/);
});

test('association at a wake-up and at work time: retrieval asks by her briefing as Authority wrote it (cards, essays, what she thinks about, her mood; files and what she thinks about), weakest first', async t => {
  const now = Date.parse('2027-01-15T08:00:00Z'), DAY = 86400000;
  const card = renderCard({ label: 'p-0a1b2c', stats: { lastAt: now - DAY }, intents: [{ ref: 'c1', text: 'MOCK 问问游泳课', dueDate: null }], digests: [{ ref: 'c2', day: '2027-01-14', summary: 'MOCK 对方说起第一节游泳课' }] }, now);
  const items = [{ ref: 'i1', kind: 'wonder', text: 'MOCK 想知道极光怎么形成', sourceType: 'self', at: now - DAY }];
  const briefing = renderBriefing({ now, reason: 'schedule', diary: { day: '2027-01-14', text: 'MOCK 日记不算' }, mood: { text: 'MOCK 有点想出去走走', at: now - DAY }, cards: [card], essays: [{ text: 'MOCK 写过一篇关于雪的随笔', at: now - DAY }], items });
  assert.deepEqual(briefingRecall(briefing), ['MOCK 问问游泳课 MOCK 对方说起第一节游泳课', 'MOCK 写过一篇关于雪的随笔', 'MOCK 想知道极光怎么形成', 'MOCK 有点想出去走走']);
  // Her own time: no card; nothing at all to ask by in a bare briefing.
  assert.deepEqual(briefingRecall(renderBriefing({ now, reason: 'schedule', ownTime: true, mood: { text: 'MOCK 很安静', at: now - DAY } })), ['MOCK 很安静']);
  assert.deepEqual(briefingRecall(BRIEFING), []);
  const work = renderWorkBriefing({ now, workspace: { bytes: 10, files: 2, maxBytes: 1000, list: [{ path: 'notes/极光.md', bytes: 5, at: now }, { path: 'swim-plan.txt', bytes: 5, at: now }] }, items });
  assert.deepEqual(briefingRecall(work, true), ['notes/极光.md swim-plan.txt', 'MOCK 想知道极光怎么形成']);
  assert.deepEqual(briefingRecall(renderWorkBriefing({ now }), true), []);
  // The run sends them beside its empty query; Authority decides what her own conversation may see by them.
  const f = await setup(t);
  f.gateway.state.script.push(reply(REST_MARK));
  await f.executor.execute(wakeRequest('qq:init:wake-assoc', briefing));
  const asked = f.authority.state.requests.filter(r => r.route === '/v1/context').map(r => r.body).find(body => body.budgetChars === 4000);
  assert.deepEqual([asked.query, asked.recent], ['', briefingRecall(briefing)]);
});

test('companion_self timer: one of her own; checked before Authority; the answer says when it next comes, or what to do', async () => {
  const sent = [];
  const [tool] = createSelfTools({ authority: { selfRecord: async body => { sent.push(body); return body.timer.at === '2027-01-16T03:00+08:00' && !body.timer.night ? { timer: 'rejected:night' } : { timer: 'accepted', ...(body.timer.cancel ? {} : { timerNextAt: Date.parse('2027-01-15T12:00:00Z') }) }; } }, scope: OWN, guard: async () => {}, log: () => {} });
  const call = async args => JSON.parse((await tool.execute('call', args)).content[0].text);
  for (const args of [{ timer: { text: 'MOCK' } }, { timer: { at: '2027-01-15T20:00+08:00' } }, { timer: { text: 'MOCK', at: '2027-01-15T20:00+09:00' } }, { timer: { text: 'MOCK', at: '2027-01-15T20:00+08:00', repeat: 'hourly' } },
    { timer: { ref: 'x1', cancel: true } }, { timer: { ref: 't1', cancel: true, text: 'MOCK' } }, { timer: { text: 'MOCK', at: '2027-01-15T20:00+08:00', every: 'day' } }, { timer: { text: '长'.repeat(201), at: '2027-01-15T20:00+08:00' } }])
    await assert.rejects(tool.execute('call', args), { code: 'INVALID_REQUEST' }, JSON.stringify(args));
  assert.equal(sent.length, 0);
  assert.deepEqual(await call({ timer: { text: 'MOCK 看书', at: '2027-01-15T20:00+08:00', repeat: 'daily' } }), { timer: '定好了：下一次在北京时间 2027-01-15 20:00，之后每天这个时间。到时候你会醒一次，这件事会在你面前。' });
  assert.match((await call({ timer: { text: 'MOCK 看星星', at: '2027-01-16T03:00+08:00' } })).timer, /^没有定上：这时候你一般睡了：选 night=stay（晚点睡）或 rise（到点起来一趟）/);
  assert.deepEqual(await call({ timer: { ref: 't1', cancel: true } }), { timer: '取消了。' });
  assert.deepEqual(sent.map(body => [body.streamId, Object.keys(body.timer).sort().join(',')]), [[OWN.streamId, 'at,repeat,text'], [OWN.streamId, 'at,text'], [OWN.streamId, 'cancel,ref']]);
});
