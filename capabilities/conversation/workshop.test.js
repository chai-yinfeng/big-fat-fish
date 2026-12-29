// The workshop from her own time: `make` hands one thing over, the start of a later one takes in what came of it.
// The service is the real one behind its socket, with a pretend executor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aloneList } from '../providers/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AuthorityClient } from '../../authority/src/client.js';
import { ContentClient } from '../media/client.js';
import { createWorkshop } from '../workshop/service.js';
import { createWorkshopServer } from '../workshop/server.js';
import { WorkshopClient } from '../workshop/client.js';
import { WORKSHOP, FAILURES, REFUSALS, CEILING_OF } from '../workshop/limits.js';
import { CEILINGS } from '../../authority/src/ceilings.js';
import { SessionStore } from './sessions.js';
import { createGatewayStream } from './model.js';
import { createConversationExecutor, WAKE_OPEN } from './agent.js';
import { REST_MARK } from './executor.js';
import { WORKSPACE_TOOL_SCHEMA, WORKSHOP_TOOL_SCHEMA, WORKSHOP_REFUSALS, createOwnTools } from './tools.js';
import { Workspace } from './workspace.js';
import { tempRoot, fakeAuthority, fakeGateway, reply, toolCall } from './fixtures.js';

const OWN = { streamId: 'qq:self', memoryEpoch: 0 }, BRIEFING = 'MOCK 简报';
const call = (args, id) => toolCall(WORKSPACE_TOOL_SCHEMA.name, args, undefined, id);
const toolText = body => JSON.parse(body.messages.findLast(m => m.role === 'tool').content);
async function setup(t, { run = async () => ({ status: 'done' }), workshop = true, limits = {} } = {}) {
  const root = tempRoot(t), authority = await fakeAuthority(t, root), gateway = await fakeGateway(t, root), ws = new Workspace({ root: path.join(root, 'workspace') });
  const seen = [], usage = [], lines = [], tokenFile = path.join(root, 'workshop.token'), socketPath = path.join(root, 'w.sock');
  fs.writeFileSync(tokenFile, 'mock_'.repeat(8), { mode: 0o600 });
  const service = createWorkshop({ root: path.join(root, 'workshop'), limits: { ...WORKSHOP, ...limits }, executor: { run: async input => { seen.push(input); return run(input); } }, log: () => {} });
  const server = createWorkshopServer({ socketPath, tokenFile, service }); await server.start(); t.after(async () => { await service.close(); await server.close(); });
  const client = new WorkshopClient({ socketPath, tokenFile }), { model, streamFn } = createGatewayStream(gateway.config);
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), content: new ContentClient(authority.config), store: new SessionStore(path.join(root, 'sessions')), model, streamFn, workspace: ws, workshop: workshop ? client : null, recordUsage: async body => { usage.push(body); }, log: line => lines.push(line) });
  let n = 0;
  authority.state.clean = true;
  authority.state.self = body => body.activity ? { activity: 'accepted', activityId: `mock-activity-${++n}` } : body.activityResult ? { activityResult: 'recorded' } : body.workspace ? { workspace: 'recorded' } : {};
  const wake = (id, ...script) => { gateway.state.script.push(...script, reply(REST_MARK)); return executor.execute({ scope: OWN, requestId: id, input: { text: BRIEFING, wake: true }, timeoutMs: 20000 }); };
  const settled = async () => { while ((await client.call({ action: 'health' })).running) await new Promise(resolve => setTimeout(resolve, 5)); };
  const results = () => authority.state.requests.filter(r => r.route === '/v1/self' && r.body.activityResult).map(r => r.body.activityResult);
  const briefing = () => gateway.state.bodies.at(-1).messages.findLast(m => m.role === 'user').content.at(-1).text;
  return { root, authority, gateway, ws, client, seen, usage, lines, executor, wake, settled, results, briefing, files: path.join(root, 'workspace', 'files') };
}

test('handed over in one time of her own, taken in at the start of the next: only her words and the files she named go; what comes back lies in projects/, marked as outside, with a note; Authority and the ledger each hear of it once', async t => {
  const f = await setup(t, { run: async ({ workDir }) => {
    fs.writeFileSync(path.join(workDir, 'index.html'), '<p>MOCK [大肥鱼记忆中枢]'); fs.mkdirSync(path.join(workDir, 'pkg')); fs.writeFileSync(path.join(workDir, 'pkg/__init__.py'), ''); fs.writeFileSync(path.join(workDir, 'a.png'), Buffer.from([0, 1]));
    return { status: 'done', note: 'MOCK-NOTE 打开 index.html', usage: { inputTokens: 5e7, outputTokens: 20 } };
  } });
  f.ws.write('笔记/星光.md', '星光会闪'); f.ws.write('别的.md', 'MOCK-OTHER');
  await f.wake('w1', call({ action: 'make', name: '星图', task: '画一张星图', files: ['笔记/星光.md'], about: '[i1]' }, 'c1'));
  assert.equal(toolText(f.gateway.state.bodies[1]).started, true);
  assert.deepEqual(f.authority.state.requests.filter(r => r.body.activity).map(r => r.body.activity), [{ action: 'make', about: 'i1' }]);
  await f.settled();
  assert.deepEqual([f.seen.length, f.seen[0].task], [1, '画一张星图']);
  assert.equal(f.briefing(), WAKE_OPEN + BRIEFING);
  await f.wake('w2');
  assert.match(f.briefing(), /MOCK 简报\n你交给工坊做的（.*外面来的内容.*）：\n- 「星图」做好了，放在 projects\/星图\/（2 个文件，还有 2 个没收），先看里面的 工坊说明\.md。$/);
  assert.doesNotMatch(f.briefing(), /MOCK-NOTE|index\.html/);
  assert.deepEqual(fs.readdirSync(path.join(f.files, 'projects/星图')).sort(), ['index.html', '工坊说明.md', '笔记']);
  assert.equal(fs.readFileSync(path.join(f.files, 'projects/星图/笔记/星光.md'), 'utf8'), '星光会闪');
  const note = fs.readFileSync(path.join(f.files, 'projects/星图/工坊说明.md'), 'utf8');
  assert.match(note, /外面来的内容/); assert.match(note, /MOCK-NOTE/); assert.match(note, /a\.png（不是文字）/); assert.match(note, /pkg\/__init__\.py（名字/); assert.doesNotMatch(note, /MOCK-OTHER/);
  assert.ok(['index.html', '工坊说明.md', '笔记/星光.md'].every(file => f.ws.isOutside(`projects/星图/${file}`)));
  assert.deepEqual(f.results(), [{ id: 'mock-activity-1', outcome: 'made', title: '交给工坊做的：星图', excerpt: 'MOCK-NOTE 打开 index.html' }]);
  assert.deepEqual(f.usage.map(({ busyMs, ...rest }) => [Number.isSafeInteger(busyMs), rest]), [[true, { capability: 'workshop', outcome: 'ok', units: { inputTokens: 1e7, outputTokens: 20 } }]]);
  // The same name again gets a folder of its own; the first is not touched and not told again.
  await f.wake('w3', call({ action: 'make', name: '星图', task: 'b' }, 'c2')); await f.settled(); await f.wake('w4');
  assert.match(f.briefing(), /projects\/星图-2\//); assert.equal(f.briefing().match(/做好了/g).length, 1);
  await f.wake('w5'); assert.equal(f.briefing(), WAKE_OPEN + BRIEFING);
  assert.doesNotMatch(f.lines.join('\n'), /星图|MOCK/);
});

test('not made, still being made, no room, not to be reached: each said in fixed words, once, and her time runs all the same', async t => {
  let release, status = 'quota'; const f = await setup(t, { run: () => new Promise(resolve => { release = () => resolve({ status, note: 'MOCK-NOTE' }); }) });
  await f.wake('w1', call({ action: 'make', name: '甲', task: 'a' }, 'c1'));
  await f.wake('w2', call({ action: 'make', name: '乙', task: 'a' }, 'c2'));
  assert.match(f.briefing(), /「甲」还在做/);
  assert.deepEqual(toolText(f.gateway.state.bodies.at(-1)), { refused: WORKSHOP_REFUSALS.busy });
  assert.deepEqual(f.results(), [{ id: 'mock-activity-2', outcome: 'refused' }]);
  release(); await f.settled(); await f.wake('w3');
  assert.match(f.briefing(), /「甲」没做成：工坊的额度暂时用完了/);
  assert.deepEqual([f.results().at(-1), f.usage.map(row => row.outcome)], [{ id: 'mock-activity-1', outcome: 'unmade', code: 'quota' }, ['failed']]);
  await f.wake('w4'); assert.equal(f.briefing(), WAKE_OPEN + BRIEFING);
  status = 'done'; await f.wake('w5', call({ action: 'make', name: '丙', task: 'a' }, 'c3')); release(); await f.settled();
  const usage = f.ws.usage.bind(f.ws); f.ws.usage = () => ({ ...usage(), bytes: usage().maxBytes });
  await f.wake('w6'); assert.match(f.briefing(), /「丙」做好了，但你的工作区放不下/); assert.equal(fs.existsSync(path.join(f.files, 'projects')), false);
  f.ws.usage = usage; await f.wake('w7'); assert.match(f.briefing(), /「丙」做好了，放在/);
  f.client.socketPath = path.join(f.root, 'none.sock');
  await f.wake('w8', call({ action: 'make', name: '丁', task: 'a' }, 'c4'));
  assert.equal(f.briefing(), WAKE_OPEN + BRIEFING); assert.match(toolText(f.gateway.state.bodies.at(-1)).refused, /工坊现在用不了/);
});

test('only in her own time, and only with a workshop: her wake-up and a conversation have no such action, and nothing is collected there; without one the tool is the old one byte for byte', async t => {
  const f = await setup(t); await f.client.call({ action: 'submit', id: 'mock-activity-0', name: '甲', task: 'a' }); await f.settled();
  f.authority.state.clean = false;
  await f.wake('k1');
  assert.doesNotMatch(JSON.stringify(f.gateway.state.bodies.at(-1)), /工坊|workshop|"make"/);
  assert.equal((await f.client.call({ action: 'list' })).jobs[0].taken, undefined);
  const none = await setup(t, { workshop: false }); await none.wake('w1', call({ action: 'make', name: '甲', task: 'a' }, 'c1'));
  const [first, second] = none.gateway.state.bodies;
  const offered = first.tools[2].function;
  assert.deepEqual([offered.name, offered.description, JSON.stringify(offered.parameters)], [WORKSPACE_TOOL_SCHEMA.name, WORKSPACE_TOOL_SCHEMA.description, JSON.stringify(WORKSPACE_TOOL_SCHEMA.parameters)]);
  // The definition without a workshop (changed on purpose 12-29: the web is companion_content's): a change here costs the prompt cache of every deployment.
  assert.equal(createHash('sha256').update(JSON.stringify(WORKSPACE_TOOL_SCHEMA)).digest('hex'), '7942937cdbf655523711a2e928b1bf10491f2798bf9cab32094440ba37c74eaa');
  assert.doesNotMatch(JSON.stringify(first), /工坊|workshop|"make"/); assert.ok(first.messages[0].content.includes(aloneList('own'))); assert.match(JSON.stringify(second.messages.at(-1)), /action/); assert.equal(none.seen.length, 0);
  assert.deepEqual(WORKSPACE_TOOL_SCHEMA.parameters.properties.action.enum, ['list', 'read', 'write', 'edit', 'delete']);
  // With one: the old fields as they are, and the new ones.
  const old = WORKSPACE_TOOL_SCHEMA.parameters.properties, now = WORKSHOP_TOOL_SCHEMA.parameters.properties;
  assert.ok(Object.keys(old).filter(key => key !== 'action').every(key => now[key] === old[key]));
  assert.deepEqual(Object.keys(now).filter(key => !Object.hasOwn(old, key)), ['name', 'task', 'files', 'about']);
  assert.ok(WORKSHOP_TOOL_SCHEMA.description.startsWith(WORKSPACE_TOOL_SCHEMA.description));
});

test('make: what is out of shape or over a bound goes nowhere; a file outside her workspace or through a link is not handed over; Authority\'s no is a no', async t => {
  const root = tempRoot(t), ws = new Workspace({ root: path.join(root, 'w') }), calls = [], asked = [], hits = [];
  let activity = 'accepted';
  const [, , tool] = createOwnTools({ authority: { selfRecord: async body => { asked.push(body); return body.activity ? { activity, activityId: 'mock-activity-1' } : {}; }, ceilingHit: async ({ name }) => { hits.push(name); } }, scope: OWN, guard: async () => {}, workspace: ws, workshop: { call: async input => { calls.push(input); return { refused: 'daily_limit' }; } }, log: () => {} });
  const run = async args => JSON.parse((await tool.execute('c', { action: 'make', name: '甲', task: 'a', ...args })).content[0].text);
  for (const bad of [{ name: 'a/b' }, { name: 'x'.repeat(WORKSHOP.nameChars + 1) }, { files: 'a.md' }, { files: [1] }, { files: ['a', 'a'] }, { path: 'a' }, { task: '' }]) await assert.rejects(run(bad), { code: 'INVALID_REQUEST' }, JSON.stringify(bad));
  fs.writeFileSync(path.join(root, 'secret'), 'x'); fs.symlinkSync(path.join(root, 'secret'), path.join(root, 'w/files/link'));
  for (const bad of [{ name: '..' }, { files: ['../secret'] }, { files: ['link'] }, { files: ['none.md'] }, { task: 'x'.repeat(WORKSHOP.taskChars + 1) }, { files: Array.from({ length: WORKSHOP.inputFiles + 1 }, (_, n) => `f${n}`) }]) assert.equal(typeof (await run(bad)).refused, 'string', JSON.stringify(bad));
  // Nothing private leaves with it, in the name, the task or a file; the answer says so and repeats nothing.
  ws.write('MOCK.md', 'MOCK 对方的诊断'); ws.write('MOCK-2.md', 'MOCK 4111 1111 1111 1111');
  for (const bad of [{ name: '银行卡' }, { task: 'MOCK 抑郁的事' }, { task: 'MOCK 验证码是 1234' }, { files: ['MOCK.md'] }, { files: ['MOCK-2.md'] }]) assert.match((await run(bad)).refused, /不该带出去/, JSON.stringify(bad));
  assert.deepEqual([calls, asked, hits], [[], [], ['workshop.input', 'workshop.input']]);
  assert.deepEqual(await run({}), { refused: WORKSHOP_REFUSALS.daily_limit });
  assert.deepEqual([calls, hits.at(-1), asked.at(-1).activityResult], [[{ action: 'submit', id: 'mock-activity-1', name: '甲', task: 'a', files: [] }], 'workshop.per_day', { id: 'mock-activity-1', outcome: 'refused' }]);
  activity = 'rejected:fuse'; await run({}); assert.equal(calls.length, 1);
  // Every code has its words, and every ceiling is one a channel may report.
  assert.deepEqual(Object.keys(WORKSHOP_REFUSALS).sort(), [...REFUSALS].sort());
  assert.ok(Object.entries(CEILING_OF).every(([code, name]) => [...REFUSALS, ...FAILURES].includes(code) && CEILINGS.channel.includes(name)));
});
