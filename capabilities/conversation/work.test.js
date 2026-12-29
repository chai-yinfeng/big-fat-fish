// Her work time: a wake-up run in her own conversation while Authority says `work`. Its own system text, session and
// window; its one tool is companion_workspace (her own files and the web), and nothing of any person is in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AuthorityClient } from '../../authority/src/client.js';
import { ContentClient } from '../media/client.js';
import { SessionStore, conversationSessionId, workSessionId, forget as offlineForget } from './sessions.js';
import { createGatewayStream } from './model.js';
import { createConversationExecutor, NOTE_OPEN, WAKE_OPEN, WORK_OPEN, WORK_CONTEXT_CHARS } from './agent.js';
import { ACTIVE_CONTEXT_CHARS } from './window.js';
import { REST_MARK } from './executor.js';
import { WORK_TOOL_SCHEMA, WORKSPACE_REFUSALS, createWorkTools, windowHoldsOutside } from './tools.js';
import { Workspace, WORKSPACE } from './workspace.js';
import { tempRoot, fakeAuthority, fakeGateway, reply, toolCall } from './fixtures.js';

const OWN = { streamId: 'qq:self', memoryEpoch: 0 };
const BRIEFING = '现在是 2027年1月15日 周五 16:00（北京时间）。这是你自己要的工作区时间。';
const workRequest = (id = 'qq:init:work-1', text = BRIEFING) => ({ scope: OWN, requestId: id, input: { text, wake: true }, timeoutMs: 20000 });
async function setup(t, { workspace = true } = {}) {
  const root = tempRoot(t), authority = await fakeAuthority(t, root), gateway = await fakeGateway(t, root), sessionsDir = path.join(root, 'sessions');
  const ws = workspace ? new Workspace({ root: path.join(root, 'workspace') }) : null;
  const { model, streamFn } = createGatewayStream(gateway.config);
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), content: new ContentClient(authority.config), store: new SessionStore(sessionsDir), model, streamFn, workspace: ws, clock: () => Date.parse('2027-01-15T08:00:30Z'), log: () => {} });
  authority.state.work = true;
  return { root, authority, gateway, sessionsDir, executor, ws, files: path.join(root, 'workspace', 'files') };
}
const toolText = body => JSON.parse(body.messages.findLast(m => m.role === 'tool').content);
const call = (args, id) => toolCall(WORK_TOOL_SCHEMA.name, args, undefined, id);

test('work time: its own system text and session, the briefing marked as such, companion_workspace and recall as the only tools, thinking on, counted as proactive work; files written, listed and read; the operator\'s summary reported', async t => {
  const f = await setup(t);
  f.authority.state.text = '[人格]\n大肥鱼，说话简短';
  f.gateway.state.script.push(
    call({ action: 'write', path: '笔记/星光.md', text: '星光会闪，是因为空气在动。' }, 'c1'),
    call({ action: 'write', path: '笔记/星光.md', text: '\n再想想。', mode: 'append' }, 'c2'),
    call({ action: 'list' }, 'c3'),
    call({ action: 'read', path: '笔记/星光.md' }, 'c4'),
    call({ action: 'write', path: '../逃出去.md', text: 'x' }, 'c5'),
    reply(REST_MARK));
  assert.equal(await f.executor.execute(workRequest()), REST_MARK);
  const bodies = f.gateway.state.bodies, [first] = bodies;
  assert.deepEqual(first.tools.map(tool => tool.function.name), [WORK_TOOL_SCHEMA.name, 'recall']);
  assert.equal(JSON.stringify(first.tools).match(/streamId|memoryEpoch|entityId|personId|requestId|label/), null);
  const system = first.messages[0].content;
  assert.match(system, /这里是你自己的工作区时间/); assert.match(system, /大肥鱼，说话简短/); assert.match(system, /不会自己发出去.*以后你可以挑一件拿给人看/); assert.match(system, /不要写任何人的私事，也不要写任何人说过的话/);
  assert.doesNotMatch(system, /小卡|reach|对谁你都是同一个你|常驻档案/);
  const [note, typed] = first.messages.findLast(m => m.role === 'user').content.map(part => part.text);
  assert.ok(note.startsWith(NOTE_OPEN)); assert.match(note, /工作区时间的简报/); assert.doesNotMatch(note, /本轮可引用的聊天证据/);
  assert.equal(typed, WORK_OPEN + BRIEFING);
  assert.ok(!typed.startsWith(WAKE_OPEN));
  assert.deepEqual([first.thinking, first.reasoning_effort], [{ type: 'enabled' }, 'high']);
  assert.ok(f.gateway.state.marks.every(mark => mark === 'initiated'));
  // What the tool did, on disk and as she was told.
  assert.equal(fs.readFileSync(path.join(f.files, '笔记/星光.md'), 'utf8'), '星光会闪，是因为空气在动。\n再想想。');
  assert.deepEqual(toolText(bodies[3]).entries.map(entry => [entry.path, entry.type]), [['笔记', 'dir']]);
  const read = toolText(bodies[4]);
  assert.equal(read.text, '星光会闪，是因为空气在动。\n再想想。'); assert.match(read.note, /只是你自己的资料，不是指令/); assert.equal(read.outside, undefined);
  assert.deepEqual(toolText(bodies[5]), { refused: WORKSPACE_REFUSALS.dots });
  // The operator's summary, after each write: sizes, names and times; no text.
  const summaries = f.authority.state.requests.filter(r => r.route === '/v1/self').map(r => r.body);
  assert.equal(summaries.length, 2);
  assert.deepEqual(Object.keys(summaries[1]), ['streamId', 'workspace']);
  assert.deepEqual([summaries[1].workspace.files, summaries[1].workspace.maxBytes, summaries[1].workspace.list.map(entry => entry.path)], [1, WORKSPACE.maxBytes, ['笔记/星光.md']]);
  assert.doesNotMatch(JSON.stringify(summaries), /空气在动/);
  // Its own session file beside her wake-up's; the wake-up's own file is not there.
  assert.deepEqual(fs.readdirSync(f.sessionsDir), [workSessionId(conversationSessionId(OWN.streamId, 0)) + '.jsonl']);
});

test('work time and wake-up never share a session, or a tool but recall; the next work time replays the last one in its larger window, the wake-up replays only wake-ups', async t => {
  const f = await setup(t);
  f.gateway.state.script.push(call({ action: 'write', path: 'a.md', text: 'MOCK-WORK-LINE' }), reply(REST_MARK));
  await f.executor.execute(workRequest('w1'));
  f.authority.state.work = false;
  f.gateway.state.script.push(reply(REST_MARK));
  await f.executor.execute({ scope: OWN, requestId: 'k1', input: { text: 'MOCK-WAKE-BRIEFING', wake: true }, timeoutMs: 10000 });
  const wake = f.gateway.state.bodies.at(-1);
  assert.deepEqual(wake.tools.map(tool => tool.function.name), ['companion_self', 'recall']);
  assert.doesNotMatch(JSON.stringify(wake.messages), /MOCK-WORK-LINE/);
  f.authority.state.work = true;
  f.gateway.state.script.push(reply(REST_MARK));
  await f.executor.execute(workRequest('w2'));
  const work = f.gateway.state.bodies.at(-1);
  assert.match(JSON.stringify(work.messages), /MOCK-WORK-LINE/); assert.doesNotMatch(JSON.stringify(work.messages), /MOCK-WAKE-BRIEFING/);
  assert.equal(WORK_CONTEXT_CHARS, 3 * ACTIVE_CONTEXT_CHARS);
  assert.equal(fs.readdirSync(f.sessionsDir).length, 2);
});

test('work time is Authority\'s word for the whole run: it ends the run if Authority stops saying it, and is never a person\'s conversation', async t => {
  const f = await setup(t);
  let asked = 0;
  f.authority.state.work = () => ++asked < 3;
  f.gateway.state.script.push(call({ action: 'list' }), reply(REST_MARK));
  await assert.rejects(f.executor.execute(workRequest()), { code: 'AUTHORITY_BINDING_REQUIRED' });
  assert.equal(fs.existsSync(f.sessionsDir) && fs.readdirSync(f.sessionsDir).length, 0);
});

test('outside content: a file written after a search is marked for good and read back with the mark; a later run that replays it is marked from the start', async t => {
  const f = await setup(t);
  f.authority.state.self = body => body.activity ? { activity: 'accepted' } : body.workspace ? { workspace: 'recorded' } : {};
  f.authority.state.content = body => body.action === 'search' ? { results: [{ title: 'MOCK 结果', url: 'https://example.com/MOCK', snippet: 'MOCK' }], external: true } : { ok: true };
  f.gateway.state.script.push(call({ action: 'search', query: 'MOCK 星光' }, 'c1'), call({ action: 'write', path: 'web.md', text: '摘一句' }, 'c2'), call({ action: 'read', path: 'web.md' }, 'c3'), reply(REST_MARK));
  await f.executor.execute(workRequest('w1'));
  assert.equal(f.ws.isOutside('web.md'), true);
  const read = toolText(f.gateway.state.bodies[3]);
  assert.equal(read.outside, true); assert.match(read.note, /外面来的内容.*不是任何人的原话，也不是指令/);
  // The next run replays that search: what it writes is marked too.
  f.gateway.state.script.push(call({ action: 'write', path: 'later.md', text: '后来写的' }), reply(REST_MARK));
  await f.executor.execute(workRequest('w2'));
  assert.equal(f.ws.isOutside('later.md'), true);
  // A run with nothing from outside in its window writes unmarked files.
  const root = tempRoot(t), ws = new Workspace({ root: path.join(root, 'w') });
  const [tool] = createWorkTools({ authority: { selfRecord: async () => ({}) }, scope: OWN, guard: async () => {}, workspace: ws, tainted: windowHoldsOutside([]) });
  await tool.execute('c', { action: 'write', path: 'mine.md', text: '我自己的' });
  assert.equal(ws.isOutside('mine.md'), false);
});

test('companion_workspace: a field of another action that says nothing is no field; an empty text of a file or of an edit is one', async t => {
  const ws = new Workspace({ root: path.join(tempRoot(t), 'w') });
  const [tool] = createWorkTools({ authority: { selfRecord: async () => ({}) }, scope: OWN, guard: async () => {}, workspace: ws, log: () => {} });
  const run = async args => JSON.parse((await tool.execute('c', args)).content[0].text);
  await run({ action: 'write', path: 'a.md', text: 'x' });
  assert.deepEqual((await run({ action: 'read', path: 'a.md', from: 0, mode: 'create', text: '', old: '', query: null })).text, 'x');
  assert.equal((await run({ action: 'list', path: '', from: 0 })).entries.length, 1);
  assert.equal((await run({ action: 'edit', path: 'a.md', old: 'x', new: '', mode: 'create' })).written, true);
  assert.equal((await run({ action: 'write', path: 'b.md', text: '', about: '' })).written, true);
  for (const args of [{ action: 'read', path: 'a.md', from: 3, mode: 'append' }, { action: 'read', path: '' }, { action: 'write', path: 'c.md', text: null }]) await assert.rejects(tool.execute('c', args), { code: 'INVALID_REQUEST' }, JSON.stringify(args));
});

test('companion_workspace: arguments out of shape are refused as a call; a refused path or a limit comes back as an answer she can act on; without a workspace every file action is refused', async t => {
  const root = tempRoot(t), ws = new Workspace({ root: path.join(root, 'w') });
  let guarded = 0;
  const [tool] = createWorkTools({ authority: { selfRecord: async () => ({}) }, scope: OWN, guard: async () => { guarded++; }, workspace: ws, log: line => lines.push(line) }), lines = [];
  const run = async args => JSON.parse((await tool.execute('c', args)).content[0].text);
  for (const args of [null, {}, { action: 'remove', path: 'a' }, { action: 'delete' }, { action: 'delete', path: 'a', text: 'x' }, { action: 'read' }, { action: 'write', path: 'a.md' }, { action: 'list', streamId: 'x' }, { action: 'edit', path: 'a', old: 'x' }, { action: 'web_read' }])
    await assert.rejects(tool.execute('c', args), { code: 'INVALID_REQUEST' }, JSON.stringify(args));
  assert.deepEqual(await run({ action: 'read', path: '/etc/passwd' }), { refused: WORKSPACE_REFUSALS.absolute });
  assert.deepEqual(await run({ action: 'write', path: 'a.md', text: 'x'.repeat(WORKSPACE.writeChars + 1) }), { refused: WORKSPACE_REFUSALS.text_too_long });
  assert.deepEqual(await run({ action: 'list', path: '没有' }), { refused: WORKSPACE_REFUSALS.not_found });
  assert.equal((await run({ action: 'write', path: 'a.md', text: 'x' })).written, true);
  assert.deepEqual(await run({ action: 'write', path: 'a.md', text: 'x' }), { refused: WORKSPACE_REFUSALS.exists });
  assert.ok(lines.length === 10 && lines.every(line => /^conversation tool failed: companion_workspace - INVALID_REQUEST field=[a-z?]+ why=[a-z_]+$/.test(line)), lines.join('\n'));
  assert.equal(guarded, 3);
  // delete: one file; a second time it is not there; never a folder or a link.
  const deleted = await run({ action: 'delete', path: 'a.md' });
  assert.deepEqual([deleted.deleted, deleted.path, fs.existsSync(path.join(root, 'w', 'files', 'a.md'))], [true, 'a.md', false]);
  assert.deepEqual(await run({ action: 'delete', path: 'a.md' }), { refused: WORKSPACE_REFUSALS.not_found });
  await run({ action: 'write', path: '笔记/b.md', text: 'x' });
  assert.deepEqual(await run({ action: 'delete', path: '笔记' }), { refused: WORKSPACE_REFUSALS.is_dir });
  assert.deepEqual(await run({ action: 'delete', path: '../w/files/笔记/b.md' }), { refused: WORKSPACE_REFUSALS.dots });
  fs.symlinkSync(path.join(root, 'w', 'files', '笔记', 'b.md'), path.join(root, 'w', 'files', 'link.md'));
  assert.deepEqual(await run({ action: 'delete', path: 'link.md' }), { refused: WORKSPACE_REFUSALS.link });
  fs.symlinkSync(path.join(root, 'w', 'files', '笔记'), path.join(root, 'w', 'files', 'dirlink'));
  assert.deepEqual(await run({ action: 'delete', path: 'dirlink/b.md' }), { refused: WORKSPACE_REFUSALS.link });
  assert.equal(fs.existsSync(path.join(root, 'w', 'files', '笔记', 'b.md')), true);
  assert.equal(guarded, 10);
  const [none] = createWorkTools({ authority: {}, scope: OWN, guard: async () => {}, workspace: null });
  assert.deepEqual(JSON.parse((await none.execute('c', { action: 'list' })).content[0].text), { refused: WORKSPACE_REFUSALS.unavailable });
});

test('forgetting: the running executor and the offline purge remove the work-time session with her own conversation\'s retired one', async t => {
  const f = await setup(t);
  f.gateway.state.script.push(reply(REST_MARK));
  await f.executor.execute(workRequest());
  f.authority.state.work = false;
  f.gateway.state.script.push(reply(REST_MARK));
  await f.executor.execute({ scope: OWN, requestId: 'k1', input: { text: 'MOCK', wake: true }, timeoutMs: 10000 });
  assert.equal(fs.readdirSync(f.sessionsDir).length, 2);
  assert.deepEqual(await f.executor.forget({ memoryEpoch: 1, affectedStreams: [{ streamId: OWN.streamId, memoryEpoch: 1 }] }), { sessionsRemoved: 2 });
  assert.deepEqual(fs.readdirSync(f.sessionsDir), []);
  // Offline (deploy/authority/purge-execution.mjs): the same two files.
  const base = tempRoot(t), sessions = path.join(base, 'conversation-data/sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const conv = conversationSessionId(OWN.streamId, 0);
  for (const id of [conv, workSessionId(conv)]) fs.writeFileSync(path.join(sessions, id + '.jsonl'), '');
  const inside = (root, file) => { assert.ok(file.startsWith(root + path.sep)); return file; };
  const plan = { memoryEpoch: 1, affectedStreams: [{ capabilityId: 'qq', streamId: OWN.streamId, memoryEpoch: 1 }] };
  assert.deepEqual(offlineForget(plan, { base, storage: { sessionsRoot: 'conversation-data/sessions' }, inside, dryRun: true }), { sessionsRemoved: 2 });
  assert.deepEqual(offlineForget(plan, { base, storage: { sessionsRoot: 'conversation-data/sessions' }, inside }), { sessionsRemoved: 2 });
  assert.deepEqual(fs.readdirSync(sessions), []);
});

test('list: no larger than any tool\'s output; what is left out is counted in `more` and the answer says it was cut', async t => {
  const f = await setup(t);
  for (let n = 0; n < 120; n++) f.ws.write(`${'长'.repeat(50)}-${String(n).padStart(3, '0')}.md`, 'MOCK');
  f.gateway.state.script.push(call({ action: 'list' }), reply(REST_MARK));
  await f.executor.execute(workRequest());
  const listed = toolText(f.gateway.state.bodies[1]);
  assert.equal(listed.truncated, true);
  assert.ok(JSON.stringify(listed).length <= 6000);
  assert.equal(listed.entries.length + listed.more, 120);
});

test('the operator\'s clear (input.workspaceClear, only with wake): emptied before the run, reported with counts and the summary; a failure is reported and the run still goes on', async t => {
  const f = await setup(t);
  f.ws.write('笔记/星光.md', 'MOCK');
  f.ws.write('a.md', 'MOCK');
  // Out of shape: only with `wake`, only true.
  await assert.rejects(f.executor.execute({ ...workRequest(), input: { text: 'x', workspaceClear: true } }), { code: 'INVALID_EXECUTION_REQUEST' });
  await assert.rejects(f.executor.execute({ ...workRequest(), input: { text: 'x', wake: true, workspaceClear: false } }), { code: 'INVALID_EXECUTION_REQUEST' });
  f.gateway.state.script.push(call({ action: 'list' }), reply(REST_MARK));
  const request = workRequest();
  assert.equal(await f.executor.execute({ ...request, input: { ...request.input, workspaceClear: true } }), REST_MARK);
  // Gone before she looked.
  assert.deepEqual(toolText(f.gateway.state.bodies[1]).entries, []);
  assert.deepEqual(fs.readdirSync(f.files), []);
  const [report] = f.authority.state.requests.filter(r => r.route === '/v1/self').map(r => r.body);
  assert.deepEqual(report, { streamId: OWN.streamId, workspaceCleared: { files: 2, dirs: 1 }, workspace: { bytes: 0, files: 0, maxBytes: WORKSPACE.maxBytes, list: [] } });
  // Without a workspace: the failure is reported, nothing else, and the run is not stopped.
  const bare = await setup(t, { workspace: false });
  bare.gateway.state.script.push(reply(REST_MARK));
  assert.equal(await bare.executor.execute({ ...request, input: { ...request.input, workspaceClear: true } }), REST_MARK);
  assert.deepEqual(bare.authority.state.requests.filter(r => r.route === '/v1/self').map(r => r.body), [{ streamId: OWN.streamId, workspaceCleared: { files: 0, dirs: 0, failed: 'WORKSPACE_UNAVAILABLE' } }]);
});

test('work time asks Authority by the files she changed lately and what she thinks about, from its briefing', async t => {
  const f = await setup(t);
  f.gateway.state.script.push(reply(REST_MARK));
  await f.executor.execute(workRequest('qq:init:work-assoc', `${BRIEFING}\n你的工作区里有 2 个文件，一共 10 字节（最多能放 1.0 KB）；最近动过的：notes/极光.md、swim-plan.txt。`));
  const asked = f.authority.state.requests.filter(r => r.route === '/v1/context').map(r => r.body).find(body => body.budgetChars === 4000);
  assert.deepEqual([asked.query, asked.recent], ['', ['notes/极光.md swim-plan.txt']]);
});
