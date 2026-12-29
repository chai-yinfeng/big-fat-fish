// What she makes in her clean time (Authority's `clean`) and may show somebody: which files get the mark `own`, how it is
// lost, the sessions of clean time, and the two ways a chat reaches such a file (`mine`, `attach`). No other file is there.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AuthorityClient } from '../../authority/src/client.js';
import { ContentClient } from '../media/client.js';
import { SessionStore, besideSessions, conversationSessionId, ownTimeSessionId, workSessionId, forget as offlineForget } from './sessions.js';
import { createGatewayStream } from './model.js';
import { createConversationExecutor, briefingRecall } from './agent.js';
import { REST_MARK } from './executor.js';
import { WORK_TOOL_SCHEMA, createCompanionTools, createWorkTools, summaryOf } from './tools.js';
import { collectWorkshop } from './workshop.js';
import { Workspace } from './workspace.js';
import { tempRoot, fakeAuthority, fakeGateway, reply, toolCall } from './fixtures.js';

const OWN = { streamId: 'qq:self', memoryEpoch: 0 }, CHAT = { streamId: 'wechat:private:Z11', memoryEpoch: 0 };
const call = (args, id) => toolCall(WORK_TOOL_SCHEMA.name, args, undefined, id);
const marks = ws => Object.fromEntries(ws.files().map(file => [file.path, file.own === true]));
const space = t => { const root = path.join(tempRoot(t), 'w'); return Object.assign(new Workspace({ root }), { root }); };
/** Her workspace as an earlier work time left it: one file with the mark, one without. */
const kept = t => { const ws = space(t); ws.write('诗/MOCK.md', 'MOCK-诗的内容', 'create', { own: true }); ws.write('旧的.md', 'MOCK-旧文件的内容'); return ws; };
async function setup(t) {
  const root = tempRoot(t), authority = await fakeAuthority(t, root), gateway = await fakeGateway(t, root), sessionsDir = path.join(root, 'sessions'), ws = new Workspace({ root: path.join(root, 'workspace') });
  const { model, streamFn } = createGatewayStream(gateway.config);
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), content: new ContentClient(authority.config), store: new SessionStore(sessionsDir), model, streamFn, workspace: ws, log: () => {} });
  const wake = (id, text, ...script) => { gateway.state.script.push(...script, reply(REST_MARK)); return executor.execute({ scope: OWN, requestId: id, input: { text, wake: true }, timeoutMs: 20000 }); };
  return { authority, gateway, sessionsDir, executor, ws, wake };
}

test('the mark: a file made new in clean time has it and keeps it through her own edits; a file without it never gets it; one written after an unmarked file was read, in this run or a replayed one, has none; the report to Authority says which', async t => {
  const f = await setup(t);
  f.authority.state.work = true;
  f.ws.write('旧的.md', 'MOCK 旧');
  await f.wake('w1', 'MOCK', call({ action: 'write', path: '新的.md', text: '一' }, 'a'), call({ action: 'write', path: '新的.md', text: '二', mode: 'append' }, 'b'), call({ action: 'edit', path: '新的.md', old: '一', new: '三' }, 'c'),
    call({ action: 'write', path: '旧的.md', text: '全改过', mode: 'replace' }, 'd'), call({ action: 'read', path: '新的.md' }, 'e'), call({ action: 'write', path: '又一个.md', text: 'x' }, 'f'));
  assert.deepEqual(marks(f.ws), { '新的.md': true, '又一个.md': true, '旧的.md': false });
  const reported = f.authority.state.requests.findLast(r => r.route === '/v1/self').body.workspace.list;
  assert.deepEqual(Object.fromEntries(reported.map(file => [file.path, file.own])), { '新的.md': true, '又一个.md': true, '旧的.md': undefined });
  // She reads an old one: what she writes after it has no mark, and one that had it loses it for good.
  await f.wake('w2', 'MOCK', call({ action: 'read', path: '旧的.md' }, 'a'), call({ action: 'write', path: '之后的.md', text: 'x' }, 'b'), call({ action: 'edit', path: '新的.md', old: '三', new: '四' }, 'c'));
  assert.deepEqual(marks(f.ws), { '新的.md': false, '又一个.md': true, '之后的.md': false, '旧的.md': false });
  // The next work time replays that read.
  await f.wake('w3', 'MOCK', call({ action: 'write', path: '下一次.md', text: 'x' }, 'a'));
  assert.equal(f.ws.isOwn('下一次.md'), false);
});

test('the mark is Authority\'s word: a work time that is not said to be clean gives none', async t => {
  const ws = space(t);
  const tool = own => createWorkTools({ authority: { selfRecord: async () => ({}) }, scope: OWN, guard: async () => {}, workspace: ws, ...(own === undefined ? {} : { own }) })[0];
  await tool().execute('c', { action: 'write', path: 'a.md', text: 'x' }); await tool(true).execute('c', { action: 'write', path: 'b.md', text: 'x' });
  await tool(true).execute('c', { action: 'edit', path: 'a.md', old: 'x', new: 'y' }); await tool(false).execute('c', { action: 'edit', path: 'b.md', old: 'x', new: 'y' });
  assert.deepEqual(marks(ws), { 'a.md': false, 'b.md': false });
});

test('the record of marks: beside state.json, which stays as earlier releases read and write it; a file changed by one that does not know the mark, or gone and made anew, has none; a broken record means no mark', t => {
  const ws = space(t), root = ws.root;
  for (const name of ['a.md', 'b.md', 'c.md']) ws.write(name, `MOCK ${name}`, 'create', { own: true, outside: name === 'a.md' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')), { v: 1, outside: { 'a.md': true } });
  // An earlier release: writes the files and its own record, never this one.
  fs.writeFileSync(path.join(root, 'files/a.md'), 'MOCK 甲说过的事'); fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({ v: 1, outside: {} }));
  fs.unlinkSync(path.join(root, 'files/b.md')); fs.writeFileSync(path.join(root, 'files/b.md'), 'MOCK 别的'); fs.writeFileSync(path.join(root, 'files/d.md'), 'MOCK');
  const again = new Workspace({ root });
  assert.deepEqual(marks(again), { 'a.md': false, 'b.md': false, 'c.md': true, 'd.md': false });
  // Written on in clean time: still none.
  again.write('a.md', '!', 'append', { own: true }); assert.equal(again.isOwn('a.md'), false);
  again.remove('c.md'); again.write('c.md', 'MOCK c.md'); assert.equal(again.isOwn('c.md'), false);
  again.write('e.md', 'x', 'create', { own: true }); assert.equal(again.isOwn('e.md'), true);
  fs.writeFileSync(path.join(root, 'own.json'), '{'); assert.deepEqual(Object.values(marks(again)), Array(5).fill(false));
  again.write('f.md', 'x', 'create', { own: true }); again.addOwnJob('j'); again.clear();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'own.json'), 'utf8')), { v: 1, files: {}, jobs: [] });
});

test('the workshop: all of it her own is looked through for real secrets only and comes back marked; with one unmarked file, or after one was read, private words are looked for and nothing that comes back is marked', async t => {
  const ws = kept(t), sent = [], refused = /不该带出去/;
  ws.write('页面.md', 'password 输入框、银行卡样式、抑郁量表', 'create', { own: true });
  let n = 0;
  const authority = { selfRecord: async body => body.activity ? { activity: 'accepted', activityId: `job-${++n}` } : {} };
  const workshop = { call: async input => { sent.push(input); return { job: { id: input.id } }; } };
  const tool = own => { const [item] = createWorkTools({ authority, scope: OWN, guard: async () => {}, workspace: ws, workshop, own }); return async args => JSON.parse((await item.execute('c', args)).content[0].text); };
  const make = (run, args) => run({ action: 'make', name: '甲', task: '做一个有 password 输入框的页面', ...args });
  const clean = tool(true);
  assert.equal((await make(clean, { files: ['页面.md'] })).started, true);
  for (const bad of [{ task: 'MOCK 4111 1111 1111 1111' }, { files: ['旧的.md'] }]) assert.match((await make(clean, bad)).refused, refused, JSON.stringify(bad));
  assert.match((await make(tool(false))).refused, refused);
  await clean({ action: 'read', path: '旧的.md' });
  assert.match((await make(clean)).refused, refused);
  assert.equal((await make(clean, { task: '做一个页面' })).started, true);
  assert.deepEqual([ws.ownJob('job-1'), ws.ownJob('job-2')], [true, false]);
  // Taken in later, by the word given when it was handed over.
  const done = ['job-1', 'job-2'].map((id, index) => ({ id, name: ['干净', '不干净'][index], state: 'done' })), taken = [];
  await collectWorkshop({ workspace: ws, authority, scope: OWN, guard: async () => {}, neutralize: text => text, log: () => {},
    workshop: { call: async input => input.action === 'list' ? { jobs: done } : input.taken ? taken.push(input.id) : { product: { note: 'MOCK', files: [{ path: 'index.md', text: 'MOCK' }], skipped: [], more: 0 } } } });
  const all = marks(ws);
  assert.deepEqual(['干净', '不干净'].map(name => [all[`projects/${name}/index.md`], all[`projects/${name}/工坊说明.md`], ws.isOutside(`projects/${name}/index.md`)]), [[true, true, true], [false, false, true]]);
  assert.deepEqual([taken, ws.ownJob('job-1')], [['job-1', 'job-2'], false]);
});

test('sessions: her own time and her work time each replay only their own kind; neither sees a wake-up with cards or a work time of the release before; a forget takes them all, the old one too, online and offline', async t => {
  const f = await setup(t), conversation = conversationSessionId(OWN.streamId, 0), [, , former] = besideSessions(conversation);
  fs.writeFileSync(path.join(f.sessionsDir, former + '.jsonl'), JSON.stringify({ v: 1, requestId: 'old', at: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'MOCK-FORMER' }], timestamp: 1 }, { role: 'assistant', content: [{ type: 'text', text: REST_MARK }] }] }) + '\n', { mode: 0o600 });
  const seen = () => { const text = JSON.stringify(f.gateway.state.bodies.at(-1).messages); return ['MOCK-CARDS', 'MOCK-OWNTIME', 'MOCK-WORK', 'MOCK-FORMER'].filter(word => text.includes(word)); };
  const run = async (id, text, { clean = false, work = false }) => { Object.assign(f.authority.state, { clean, work }); await f.wake(id, text); return seen(); };
  assert.deepEqual(await run('1', 'MOCK-CARDS', {}), ['MOCK-CARDS']);
  assert.deepEqual(await run('2', 'MOCK-OWNTIME', { clean: true }), ['MOCK-OWNTIME']);
  assert.deepEqual(await run('3', 'MOCK-WORK', { clean: true, work: true }), ['MOCK-WORK']);
  for (const [id, state, expected] of [['4', {}, 'MOCK-CARDS'], ['5', { clean: true }, 'MOCK-OWNTIME'], ['6', { clean: true, work: true }, 'MOCK-WORK']]) assert.deepEqual(await run(id, 'MOCK', state), [expected]);
  const names = [conversation, ownTimeSessionId(conversation), workSessionId(conversation), former].map(id => id + '.jsonl').sort();
  assert.deepEqual(fs.readdirSync(f.sessionsDir).sort(), names);
  assert.deepEqual(await f.executor.forget({ memoryEpoch: 1, affectedStreams: [{ streamId: OWN.streamId, memoryEpoch: 1 }] }), { sessionsRemoved: 4 });
  assert.deepEqual(fs.readdirSync(f.sessionsDir), []);
  const base = tempRoot(t), sessions = path.join(base, 'conversation-data/sessions'); fs.mkdirSync(sessions, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(sessions, name), '');
  assert.deepEqual(offlineForget({ memoryEpoch: 1, affectedStreams: [{ capabilityId: 'qq', streamId: OWN.streamId, memoryEpoch: 1 }] }, { base, storage: { sessionsRoot: 'conversation-data/sessions' }, inside: (_root, file) => file }), { sessionsRemoved: 4 });
});

test('clean time is Authority\'s word for the whole run: when it stops or begins to say it, the run ends and stores nothing; a request cannot say it', async t => {
  const f = await setup(t);
  for (const says of [n => n < 3, n => n >= 3]) {
    let asked = 0; f.authority.state.clean = () => says(++asked);
    await assert.rejects(f.wake('w', 'MOCK', toolCall('companion_self', { mood: 'MOCK' })), { code: 'AUTHORITY_BINDING_REQUIRED' });
    f.gateway.state.script.length = 0;
  }
  assert.deepEqual(fs.readdirSync(f.sessionsDir), []);
  await assert.rejects(f.executor.execute({ scope: OWN, requestId: 'w', input: { text: 'MOCK', wake: true, clean: true }, timeoutMs: 1000 }), { code: 'INVALID_EXECUTION_REQUEST' });
});

test('what a briefing asks memory by leaves out the files she may show', () => {
  assert.deepEqual(briefingRecall('最近在想的事：\n- [i1] MOCK 星光（好奇，今天）\n你做好的东西（你自己做的）：\n- [w1] MOCK-诗.md（今天）'), ['MOCK 星光']);
});

/** The content tool of a chat, with the workspace `ws`. */
function chat(ws, { files = true, scope = CHAT, evidence = [{ ref: 'obs-1', eventId: 'e-1', role: 'user' }], sendable = true, initiated = false } = {}) {
  const asked = []; let guarded = 0;
  const content = { call: async request => { asked.push(request); return request.action === 'ownFile' ? { id: sendable ? 'media:mock' : null } : { queued: true, delivered: false, ref: request.ref }; } };
  const tool = createCompanionTools({ authority: {}, content, workspace: ws, scope, requestId: 'r-1', evidence, guard: async () => { guarded++; }, turn: { text: 'MOCK', initiated, ...(files ? { files: true } : {}) }, neutralize: text => text.replaceAll('<<<', '‹‹‹'), log: () => {} }).find(item => item.name === 'companion_content');
  return { asked, guarded: () => guarded, run: async args => JSON.parse((await tool.execute('c', args)).content[0].text) };
}

test('in any chat she can list, read and attach what has the mark: her own work, not the person\'s words; the bytes go under the message of the turn, once a run, and queued is not delivered', async t => {
  const ws = kept(t);
  ws.write('网页摘录.md', 'MOCK <<<外面', 'create', { own: true, outside: true });
  for (const scope of [CHAT, { streamId: 'wechat:private:Z12', memoryEpoch: 4 }]) {
    const { run, asked, guarded } = chat(ws, { scope });
    const list = await run({ action: 'mine' });
    assert.deepEqual(list.results.map(({ ref, outside }) => [ref, outside]).sort(), [['own:网页摘录.md', true], ['own:诗/MOCK.md', undefined]]);
    const read = await run({ action: 'mine', ref: 'own:诗/MOCK.md' });
    assert.deepEqual([read.text, read.page, read.pages, read.external, read.isNewEvidence, read.isVerbatimUserText], ['MOCK-诗的内容', 1, 1, undefined, false, false]);
    assert.match(read.note, /你自己做的，不是对方说的话/);
    const outside = await run({ action: 'mine', ref: 'own:网页摘录.md' });
    assert.deepEqual([outside.text, outside.external], ['MOCK ‹‹‹外面', true]); assert.match(outside.note, /外面来的内容/);
    assert.deepEqual([asked, guarded()], [[], 3]);
    for (let n = 0; n < 2; n++) { const queued = await run({ action: 'attach', ref: 'own:诗/MOCK.md' }); assert.deepEqual([queued.queued, queued.delivered, queued.ref], [true, false, 'own:诗/MOCK.md']); }
    const bound = { requestId: 'r-1', ...scope };
    const attach = { action: 'attach', ref: 'media:mock', files: true, ...bound };
    assert.deepEqual(asked, [{ action: 'ownFile', name: 'MOCK.md', data: Buffer.from('MOCK-诗的内容').toString('base64'), sourceEventId: 'e-1', ...bound }, attach, attach]);
  }
  // In a turn she starts there is no message of theirs: the request alone goes with it.
  const started = chat(ws, { evidence: [], initiated: true });
  await started.run({ action: 'attach', ref: 'own:诗/MOCK.md' });
  assert.deepEqual([started.asked[0].sourceEventId, started.asked[0].requestId], [undefined, 'r-1']);
});

test('a long one is read in pages, and says what is left', async t => {
  const ws = space(t);
  ws.write('长.md', '长'.repeat(3000), 'create', { own: true }); for (let n = 0; n < 3; n++) ws.write('长.md', '文'.repeat(3000), 'append', { own: true });
  const { run } = chat(ws), first = await run({ action: 'mine', ref: 'own:长.md' }), second = await run({ action: 'mine', ref: 'own:长.md', page: 2 });
  assert.deepEqual([first.pages, [...first.text + second.text].length, first.truncated], [2, 12000, undefined]);
  assert.match(first.unread, /第 1\/2 页.*page=2/); assert.equal(second.unread, undefined);
});

test('a file without the mark is not there in a chat: not listed, not read, not attached, whatever path is guessed, and nothing of it is said; the same when it was deleted or lost its mark, or there is no workspace', async t => {
  const ws = kept(t);
  ws.write('改过.md', 'MOCK', 'create', { own: true }); ws.write('改过.md', 'MOCK-甲的事', 'append');
  ws.write('没了.md', 'MOCK', 'create', { own: true }); ws.remove('没了.md');
  const { run, asked } = chat(ws), missing = await run({ action: 'mine', ref: 'own:从来没有.md' });
  assert.equal(missing.found, false);
  for (const ref of ['own:旧的.md', 'own:改过.md', 'own:没了.md', 'own:../own.json', 'own:../state.json', 'own:/etc/hosts', 'own:诗', 'own:', 'own:诗/../旧的.md', 'media:mock', '旧的.md']) assert.deepEqual(await run({ action: 'mine', ref }), missing, ref);
  for (const ref of ['own:旧的.md', 'own:改过.md', 'own:没了.md', 'own:../own.json']) { const answer = await run({ action: 'attach', ref }); assert.deepEqual([answer.queued, answer.delivered], [false, false], ref); assert.match(answer.note, /没有这一件/); }
  assert.doesNotMatch(JSON.stringify(await run({ action: 'mine' })), /旧的|改过|没了/);
  assert.deepEqual(asked, []);
  const none = chat(null); assert.deepEqual((await none.run({ action: 'mine' })).results, []); assert.deepEqual(await none.run({ action: 'mine', ref: 'own:诗/MOCK.md' }), missing);
});

test('where a file cannot be sent, or not this kind, she is told so and nothing is queued', async t => {
  const ws = kept(t);
  ws.write('页面.html', '<p>MOCK', 'create', { own: true });
  const nowhere = chat(ws, { files: false }), first = await nowhere.run({ action: 'attach', ref: 'own:诗/MOCK.md' });
  assert.deepEqual([first.queued, first.delivered, nowhere.asked], [false, false, []]); assert.match(first.note, /这里发不了文件.*念一段.*别说已经发了/);
  // Looked at first: the list and the text say what this turn can do.
  for (const args of [{ action: 'mine' }, { action: 'mine', ref: 'own:诗/MOCK.md' }]) { assert.match((await nowhere.run(args)).files_here, /这里发不了文件/); assert.match((await chat(ws).run(args)).files_here, /这里现在能发/); }
  assert.equal((await nowhere.run({ action: 'mine', ref: 'own:诗/MOCK.md' })).text, 'MOCK-诗的内容');
  const wrong = chat(ws, { sendable: false }), second = await wrong.run({ action: 'attach', ref: 'own:页面.html' });
  assert.deepEqual([second.queued, wrong.asked.map(request => request.action)], [false, ['ownFile']]); assert.match(second.note, /这种文件发不了.*念一段/);
});

test('through the executor: a private chat reads the same workspace, a group run has no tool at all', async t => {
  const f = await setup(t);
  f.ws.write('诗.md', 'MOCK-诗', 'create', { own: true }); f.ws.write('旧的.md', 'MOCK-旧'); f.authority.state.groupStreams = ['wechat:group:1'];
  f.gateway.state.script.push(toolCall('companion_content', { action: 'mine' }), reply('有的'), reply('好'));
  await f.executor.execute({ scope: CHAT, requestId: 'c1', input: { text: '你最近写了什么', evidence: [{ ref: 'obs-1', eventId: 'e-1', role: 'user' }] }, timeoutMs: 10000 });
  assert.deepEqual(JSON.parse(f.gateway.state.bodies[1].messages.at(-1).content).results.map(item => item.ref), ['own:诗.md']);
  await f.executor.execute({ scope: { streamId: 'wechat:group:1', memoryEpoch: 0 }, requestId: 'g1', input: { text: '[叫你的人 · MOCK〔m-1〕] 你写了什么', group: true }, timeoutMs: 10000 });
  assert.equal(f.gateway.state.bodies.at(-1).tools, undefined);
  assert.equal(summaryOf(f.ws).list.find(item => item.path === '旧的.md').own, undefined);
});

test('the note of every private run says what Authority says she made, after what she remembers; that line in a wake-up or a group stops the run', async t => {
  const f = await setup(t), line = '你自己在工作区做过、可以给人看的东西有 1 件，最近的：「MOCK.md」（今天改的）。这里只有名字；写了什么，用 companion_content 的 mine 看。';
  const run = (id, input, scope = CHAT) => f.executor.execute({ scope, requestId: id, input, timeoutMs: 10000 });
  const evidence = [{ ref: 'obs-1', eventId: 'e-1', role: 'user' }], lastNote = () => f.gateway.state.bodies.at(-1).messages.findLast(message => message.role === 'user').content[0].text;
  f.gateway.state.script.push(reply('好'));
  await run('c0', { text: 'MOCK', evidence }); assert.doesNotMatch(lastNote(), /做过/);
  f.authority.state.madeText = line; f.authority.state.memory = 'MOCK-记得的';
  for (const [id, input] of [['c1', { text: 'MOCK', evidence }], ['c2', { text: 'MOCK 到点', initiated: true }], ['c3', { text: 'MOCK 找他', initiated: true, light: true }]]) { f.gateway.state.script.push(reply('好')); await run(id, input); assert.ok(lastNote().includes(`MOCK-记得的\n${line}\n`), id); }
  f.authority.state.groupStreams = ['wechat:group:1'];
  await assert.rejects(run('g', { text: '[叫你的人 · MOCK〔m-1〕] MOCK', group: true }, { streamId: 'wechat:group:1', memoryEpoch: 0 }), { code: 'CONTEXT_UNAVAILABLE' });
  await assert.rejects(run('w', { text: 'MOCK', wake: true }, OWN), { code: 'CONTEXT_UNAVAILABLE' });
});

test('activity called as a tool of its own in a wake-up: nothing is run, she is told how it is written, and the session keeps that answer', async t => {
  const f = await setup(t);
  await f.wake('w', 'MOCK', toolCall('activity', { action: 'search', query: 'MOCK' }));
  const told = '没有叫 activity 的工具：activity 是 companion_self 的一个字段。这次什么都没做。要做就调用 companion_self，参数写成 {"activity":{"action":…}}。';
  assert.equal(f.gateway.state.bodies[1].messages.at(-1).content, told);
  assert.ok(!f.authority.state.requests.some(item => item.body?.activity), 'not done for her');
  const stored = fs.readdirSync(f.sessionsDir).map(name => fs.readFileSync(path.join(f.sessionsDir, name), 'utf8')).join('');
  assert.ok(stored.includes(JSON.stringify(told).slice(1, -1)) && !stored.includes('not found'));
});
