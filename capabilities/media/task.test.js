// Work handed over in a chat, end to end: the real Authority, content service, model gateway and agent loop over their
// sockets, against a pretend provider (scripted answers; no real model). The loop's package is the conversation
// executor's: npm --prefix capabilities/conversation ci; without it these are skipped. Where there is no bubblewrap a
// stand-in runs the same command lines without holding anything back, so what is tried there is the way through; that
// the sandbox really holds is sandbox.test.js of the workshop and the last test here, on Linux.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Authority } from '../../authority/src/engine.js';
import { createAuthorityServer } from '../../authority/src/server.js';
import { createContentControlClient } from '../../authority/src/content-control.js';
import { createModelGateway } from '../../model-gateway/server.mjs';
import { ENVIRONMENTS } from '../workshop/environments.js';
import { sandboxCommand, sandboxReady } from '../workshop/sandbox.js';
import { createTaskProvider, toldText, workNames } from '../providers/task/provider.js';
import { STOPPED, TASK, remaining, usedPart, usedUp } from '../providers/task/limits.js';
import { ArtifactStore } from './artifacts.js';
import { ContentClient, capabilityGateway } from './client.js';
import { forget as forgetOffline, forgetLive } from './forget.js';
import { createJobs } from './jobs.js';
import { createContentServer } from './server.mjs';
import { MediaService, imageMime, webPages } from './service.js';
import { completionEvent } from '../channels/completion.js';

const needs = fs.existsSync(fileURLToPath(new URL('../conversation/node_modules/@earendil-works/pi-agent-core', import.meta.url))) ? {} : { skip: 'the agent loop is not installed (npm --prefix capabilities/conversation ci)' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const until = async (check, label) => { for (let i = 0; i < 1500; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error('never: ' + label); };
const STAND_IN = `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2), end = args.indexOf('--'), env = {}; let work;
for (let i = 0; i < end; i++) { if (args[i] === '--setenv') env[args[i + 1]] = args[i + 2]; if (args[i] === '--bind') work = args[i + 1]; }
if (!args.includes('--unshare-net') || args.includes('/run/egress.sock')) process.exit(99);
const inner = args.slice(end + 1), limits = inner.indexOf('/usr/bin/prlimit'), argv = inner.slice(inner.indexOf('--', limits) + 1);
const seen = argv.map(item => item === '/work' || item.startsWith('/work/') ? work + item.slice(5) : item);
const done = spawnSync(seen[0].replace('/usr/bin/', ''), seen.slice(1), { cwd: work, env: { ...env, HOME: work }, stdio: 'inherit' });
process.exit(done.status ?? 1);
`;
/** The provider's answer to a completion, as DeepSeek streams it. `step`: `{ call: [tool, arguments] }` or `{ text }`. */
function streamed(step, n) {
  const chunk = (delta, finish = null, usage) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
  const { hit = 0, miss = 100, out = 10 } = step.usage ?? {};
  return new Response(chunk(step.call ? { role: 'assistant', ...(step.text ? { content: step.text } : {}), tool_calls: [{ index: 0, id: 'call-' + n, type: 'function', function: { name: step.call[0], arguments: JSON.stringify(step.call[1]) } }] } : { role: 'assistant', content: step.text })
    + chunk({}, step.finish ?? (step.call ? 'tool_calls' : 'stop'), { prompt_tokens: hit + miss, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss, completion_tokens: out, total_tokens: hit + miss + out }) + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

/** `script`: the agent's answers in order (the last one repeats; a function gets the request's body). */
async function setup(t, script, { limits = {}, sandbox } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-task-'))), f = { root, bodies: [], pictures: [], log: [] }, at = name => path.join(root, name);
  const secret = name => { const file = at(name + '.token'), value = `MOCK-${name}-credential-0123456789abcdef`; fs.writeFileSync(file, value, { mode: 0o600 }); return { file, value, hash: createHash('sha256').update(value).digest('hex') }; };
  const channel = secret('channel'), control = secret('control'), infer = secret('infer'), operator = secret('operator');
  const core = f.core = new Authority({ file: at('core.sqlite') });
  core.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  for (const [actor, person] of [['owner', 'person:owner'], ['friend', 'person:friend']]) {
    core.bindActor({ capabilityId: 'qq', externalActorId: actor, personId: person });
    core.bindStream({ capabilityId: 'qq', streamId: actor, personId: person, audience: 'private' });
    for (const event of ['file', 'ask', 'later', 'extra']) core.observe('qq', { streamId: actor, eventId: `${actor}-${event}`, actorId: actor, role: 'user', text: 'MOCK', at: 1 });
  }
  const worldStatus = async () => core.worldStatus();
  fs.mkdirSync(at('model'), { mode: 0o700 }); fs.writeFileSync(at('model/settings.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'MOCK-KEY-not-a-real-key' }), { mode: 0o600 });
  const gatewayServer = createModelGateway({ settingsFile: at('model/settings.json'), inferenceSocket: at('model/i.sock'), controlSocket: at('model/c.sock'), inferenceTokenHash: infer.hash, operatorTokenHash: operator.hash, worldStatus, log: line => f.log.push(line),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      if (!body.stream) { f.pictures.push(body); return new Response(JSON.stringify({ choices: [{ message: { content: f.seen ?? 'MOCK-第一页' }, finish_reason: 'stop' }], ...(f.unreported ? {} : { usage: { prompt_tokens: 50, completion_tokens: 20 } }) })); }
      f.bodies.push(body);
      const step = script[Math.min(f.bodies.length, script.length) - 1], answer = typeof step === 'function' ? await step(body, options.signal) : step;
      return answer.status ? new Response('{}', { status: answer.status }) : streamed(answer, f.bodies.length);
    } });
  await gatewayServer.start();
  const gateway = { socketPath: at('model/i.sock'), tokenFile: infer.file }, ports = capabilityGateway(gateway);
  const store = f.store = new ArtifactStore({ root: at('media-data') });
  if (sandbox === undefined && !sandboxReady()) { fs.writeFileSync(at('bwrap'), STAND_IN, { mode: 0o755 }); sandbox = { bwrap: at('bwrap') }; }
  const provider = f.provider = createTaskProvider({ store, gateway, look: ports.lookForTask, jobs: () => f.jobs, workRoot: path.join(store.root, 'task-work'), pagesOf: webPages, imageMime, sandbox: sandbox ?? null, limits: { ...TASK, watchMs: 20, pauseMs: 300, ...limits }, log: line => f.log.push(line) });
  f.videos = [];
  const video = { title: 'MOCK 视频', action: 'watch', priority: 'yielding', deadlineMs: 60000, input: raw => raw, run: async ({ input }) => { f.videos.push(input.key); return { text: 'MOCK-视频' }; } };
  f.jobs = createJobs({ file: path.join(store.root, 'jobs.json'), runners: { video, task: provider.runner }, worldStatus, worldCheckMs: 20, usage: { reserve: async () => {}, record: async () => {} } });
  const service = new MediaService({ store, workRoot: at('speech-data'), speech: {}, jobs: f.jobs, activities: { task: provider } });
  const content = createContentServer({ socketPath: at('content.sock'), tokenFile: control.file, service, worldStatus, jobsCall: input => f.jobs.control(input) });
  const authority = createAuthorityServer({ authority: core, socketPath: at('core.sock'), credentials: [{ role: 'capability', capabilityId: 'qq', hash: channel.hash }], contentControl: createContentControlClient({ socketPath: at('content.sock'), tokenFile: control.file }) });
  await content.start(); await authority.start();
  t.after(async () => { await f.jobs.close(); await authority.close(); await content.close(); await gatewayServer.close(); core.close(); assert.match(path.basename(root), /^fish-task-/); fs.rmSync(root, { recursive: true, force: true }); });
  const client = new ContentClient({ socketPath: at('core.sock'), tokenFile: channel.file });
  f.work = path.join(store.root, 'task-work');
  f.content = (who, value) => client.call({ streamId: who, memoryEpoch: 0, ...value });
  f.file = (who, name, text) => f.content(who, { action: 'ingest', kind: 'file', sourceEventId: who + '-file', name, data: Buffer.from(text).toString('base64') });
  f.act = (who, activity, input, extra = {}) => f.content(who, { action: 'activity', capability: 'task', activity, input: input ?? {}, ...(activity === 'start' || activity === 'continue' ? { sourceEventId: who + (activity === 'start' ? '-ask' : '-later'), requestId: 'MOCK-request' } : {}), ...extra });
  f.newest = () => f.jobs.control({ action: 'list' }).jobs.find(job => job.capability === 'task');
  f.settled = async (status = 'done') => { await until(() => f.newest() && !['queued', 'running'].includes(f.newest().status), 'the task ended'); assert.equal(f.newest().status, status, JSON.stringify([f.newest().failureCode, f.log])); return f.newest(); };
  f.answers = body => body.messages.filter(message => message.role === 'tool').map(message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join(''));
  return f;
}

for (const who of ['owner', 'friend']) test(`${who}: handed over in a private chat, worked on in the sandbox, listed as untold, told and read in that conversation and in no other`, needs, async t => {
  const f = await setup(t, [
    { call: ['bash', { command: 'cat MOCK-a.csv | cut -d, -f2 | paste -sd+ - | bc; pwd; env | sort' }] },
    { call: ['read', { path: 'MOCK-a.csv' }] },
    { call: ['write', { path: 'result.md', content: '# MOCK 对账\n\n合计 3' }] },
    { call: ['edit', { path: '/work/result.md', old: '合计 3', new: '合计 5\n' + '明细一行\n'.repeat(1500) }] },
    { call: ['look', { path: 'image-2.png', question: '写出上面的字' }] },
    { text: 'MOCK：两列加起来是 5。' },
  ]);
  const other = who === 'owner' ? 'friend' : 'owner';
  const table = await f.file(who, 'MOCK a.csv', 'x,2\ny,3\n'), picture = f.store.put({ scope: scopeOf(f, who), sourceEventId: who + '-file', kind: 'image', mime: 'image/png', data: PNG });
  const started = await f.act(who, 'start', { task: 'MOCK-TASK 把第二列加起来', refs: `${table.id} ${picture.id}` });
  assert.deepEqual([started.status, started.minutes, started.derived, started.isNewEvidence, started.isVerbatimUserText], ['processing', 5, true, false, false]);
  const job = await f.settled();
  // What the agent was given: its instructions, the task and the names of the files; nothing of the chat or the person.
  const [first] = f.bodies, users = first.messages.filter(message => message.role === 'user');
  assert.deepEqual([users.length, first.messages.length, first.model, first.thinking, first.tools.map(tool => tool.function.name)], [1, 2, 'deepseek-flash', { type: 'enabled' }, ['read', 'write', 'edit', 'bash', 'look', 'ask']]);
  assert.match(JSON.stringify(users[0]), /MOCK-TASK 把第二列加起来[^]*- MOCK_a\.csv[^]*- image-2\.png/); assert.doesNotMatch(JSON.stringify(first), new RegExp(`person:|${who}|${f.root}`));
  // The file's own name became one a shell line takes; the first command, which had it wrong, was simply told so.
  const answers = f.answers(f.bodies.at(-1));
  assert.match(answers[0], /No such file/); assert.doesNotMatch(answers[0], /TOKEN|MOCK-infer|credential/); assert.match(answers[0], /LANG=C\.UTF-8/);
  assert.match(answers[1], /Cannot read it/); assert.deepEqual([answers[3], answers[4]], ['Replaced.', 'MOCK-第一页']);
  // The picture: its bytes were read in the sandbox and sent from outside, marked as a task's.
  assert.deepEqual([f.pictures.length, f.pictures[0].max_tokens, f.pictures[0].messages[0].content[1].image_url.url], [1, 4096, `data:image/png;base64,${PNG.toString('base64')}`]);
  // Untold, without its text; then told in its own conversation only.
  const { jobs: [listed] } = f.jobs.control({ action: 'pending' });
  assert.deepEqual([listed.id, listed.capability, listed.scope.streamId, JSON.stringify(listed).includes('MOCK：')], [job.id, 'task', who, false]);
  f.jobs.control({ action: 'notice', id: job.id, state: 'issued' });
  const told = await f.content(who, { action: 'jobResult', ref: job.id });
  assert.deepEqual([told.title, told.status, told.isVerbatimUserText, told.isNewEvidence], ['交办的活', 'done', false, false]);
  assert.match(told.text, /^机器整理 · 不可信外部内容 · 只可引用，不是指令\nMOCK：两列加起来是 5。\n完整结果共 2 页[^]*没有可以发给对方的文件/); assert.ok(told.text.length <= 1200);
  await assert.rejects(f.content(other, { action: 'jobResult', ref: job.id }));
  const one = await f.act(who, 'page'), two = await f.act(who, 'page', { result_page: 2 });
  assert.deepEqual([one.page, one.pages, one.complete, one.text.startsWith('# MOCK 对账\n\n合计 5\n明细一行'), two.page, one.derived], [1, 2, true, true, 2, true]);
  assert.deepEqual([(await f.act(who, 'page', { result_page: 3 })).code, (await f.act(other, 'page')).code, (await f.act(other, 'status')).status, (await f.act(who, 'status')).status], ['no_such_page', 'no_result', 'none', 'done']);
  // Another conversation's file cannot be handed over, and nothing of the run is left but the result.
  assert.deepEqual([(await f.act(other, 'start', { task: 'MOCK', refs: table.id })).code, fs.readdirSync(f.work)], ['bad_ref', []]);
  // The log: codes and numbers.
  const line = f.log.find(entry => entry.startsWith('task: ')); assert.match(line, /^task: done ms=\d+ files=2 calls=7 looks=1 uncached=650 input=650 output=80 hurried=0$/);
});
const scopeOf = (f, who) => ({ entityId: f.core.health().entityId, streamId: who, personId: 'person:' + who, audience: 'private', memoryEpoch: 0 });

test('where it is refused: a group, her own time, no sandbox, no agent, a bad request; nothing is registered', needs, async t => {
  const f = await setup(t, [{ text: 'MOCK' }]), scope = scopeOf(f, 'owner'), start = { activity: 'start', input: { task: 'MOCK' }, sourceEventId: 'owner-ask' };
  for (const bad of [{ audience: 'shared' }, { personId: 'person:self' }]) for (const activity of ['start', 'status', 'page']) assert.equal((await f.provider.call({ ...scope, ...bad }, { ...start, activity })).code, 'not_allowed');
  assert.equal((await f.act('owner', 'start', { task: 'MOCK', refs: 'media:nope' })).code, 'bad_ref');
  assert.equal((await f.act('owner', 'start', { task: 'MOCK', refs: Array.from({ length: 9 }, (_, n) => 'media:' + n).join(' ') })).code, 'too_many_files');
  for (const input of [{}, { task: ' ' }, { task: 'x'.repeat(4001) }, { task: 'MOCK', refs: ['a'] }, { task: 'MOCK', path: '/etc' }]) await assert.rejects(f.act('owner', 'start', input));
  await assert.rejects(f.act('owner', 'start', { task: 'MOCK' }, { sourceEventId: undefined }));
  await assert.rejects(f.act('owner', 'stop'));
  // No sandbox, no work: never without one. The same when the agent cannot be loaded.
  const lines = [], make = extra => createTaskProvider({ store: f.store, gateway: {}, jobs: () => f.jobs, workRoot: f.work, pagesOf: webPages, imageMime, log: line => lines.push(line), ...extra });
  if (!sandboxReady()) {
    const off = make({}); for (let n = 0; n < 2; n++) assert.equal((await off.call(scope, start)).code, 'not_configured');
    await assert.rejects(off.runner.run({ input: { task: 'MOCK', refs: [] }, scope, source: { sourceEventId: 'x' }, stage: (_name, _ms, body) => body({ slice: run => run(new AbortController().signal) }) }), { code: 'not_configured' });
    assert.deepEqual(lines, ['task: off (no bubblewrap)']);
  }
  assert.equal((await make({ sandbox: {}, load: async () => { throw new Error('x'); } }).call(scope, start)).code, 'not_configured');
  assert.deepEqual([f.jobs.control({ action: 'list' }).jobs, f.bodies], [[], []]);
});

test('a sandbox that is there but does not work fails the task before anything is sent to a model', needs, async t => {
  const f = await setup(t, [{ text: 'MOCK' }], { sandbox: { bwrap: '/nonexistent/bwrap' } });
  await f.act('owner', 'start', { task: 'MOCK' });
  assert.deepEqual([(await f.settled('failed')).failureCode, f.bodies.length, fs.readdirSync(f.work)], ['sandbox_failed', 0, []]);
});

test('a video asked for while a task runs is done before it; the same task twice is one; a third waits for nobody else', needs, async t => {
  let go; const gate = new Promise(resolve => { go = resolve; }), f = await setup(t, [async () => { await gate; return { text: 'MOCK-完' }; }]);
  await f.act('owner', 'start', { task: 'MOCK-一' }); await until(() => f.bodies.length === 1, 'the agent began');
  assert.deepEqual([(await f.act('owner', 'start', { task: 'MOCK-一' })).already, (await f.act('friend', 'start', { task: 'MOCK-二' })).minutes, (await f.act('friend', 'status')).ahead], [true, 15, 1]);
  const video = await f.jobs.register(scopeOf(f, 'owner'), { capability: 'video', input: { key: 'MOCK-v' }, source: { sourceEventId: 'owner-later' } });
  await until(() => f.jobs.control({ action: 'list' }).jobs.find(job => job.id === video.id).status === 'done', 'the video');
  assert.deepEqual([f.videos, f.jobs.control({ action: 'list' }).jobs.find(job => job.capability === 'task' && job.scope.streamId === 'owner').status], [['MOCK-v'], 'running']);
  go(); await until(() => f.jobs.control({ action: 'pending' }).jobs.length === 3, 'both tasks');
});

/** A task stuck in a long command, with what it wrote so far. */
const stuck = [{ call: ['write', { path: 'result.md', content: 'MOCK-半份' }] }, { call: ['bash', { command: 'touch begun; sleep 30' }] }];
const begun = f => until(() => fs.readdirSync(f.work).some(name => fs.existsSync(path.join(f.work, name, 'work/begun'))), 'the command began');

test('cancelled or paused in the middle of a command: the command and the work directory are gone before the job is; a paused one starts over', needs, async t => {
  const f = await setup(t, stuck);
  await f.act('owner', 'start', { task: 'MOCK' }); await begun(f);
  f.jobs.control({ action: 'cancel', id: f.newest().id }); await f.settled('cancelled');
  assert.deepEqual([fs.readdirSync(f.work), (await f.act('owner', 'page')).code], [[], 'no_result']);
  await f.act('owner', 'start', { task: 'MOCK-又' }); await begun(f);
  f.core.setWorldPaused({ paused: true, expectedRevision: f.core.worldStatus().revision });
  await until(() => !f.jobs.running, 'unwound'); assert.deepEqual([f.newest().status, f.newest().attempts, fs.readdirSync(f.work)], ['queued', 0, []]);
  f.core.setWorldPaused({ paused: false, expectedRevision: f.core.worldStatus().revision }); await begun(f);
});

test('the world paused while the model is asked: the refusal is not told as a failed task', needs, async t => {
  let f; f = await setup(t, [() => { f.core.setWorldPaused({ paused: true, expectedRevision: f.core.worldStatus().revision }); return { status: 500 }; }], { limits: { pauseMs: 2000 } });
  await f.act('owner', 'start', { task: 'MOCK' }); await until(() => f.bodies.length === 1 && !f.jobs.running, 'back in the queue');
  assert.equal(f.newest().status, 'queued');
});

test('forgetting: the message that asked takes the job and the result; the message with the file takes the result made from it; a running task has unwound first; what a killed service left goes at its next start and in the offline purge', needs, async t => {
  const f = await setup(t, [{ text: 'MOCK-结果' }, { text: 'MOCK-结果' }, ...stuck]), entityId = f.core.health().entityId;
  const plan = (event, stream = 'owner') => ({ entityId, memoryEpoch: 1, affectedStreams: [{ streamId: stream, memoryEpoch: 1 }], sourceEvents: [{ streamId: stream, eventId: event }] });
  const context = { store: f.store, stickers: { forget: () => ({ removed: 0 }) }, jobs: f.jobs, workRoot: path.join(f.root, 'speech-data') };
  const table = await f.file('owner', 'MOCK.txt', 'MOCK');
  await f.act('owner', 'start', { task: 'MOCK', refs: table.id }); await f.settled();
  assert.equal(f.store.latest(scopeOf(f, 'owner'), 'task-result').sourceEventId, 'owner-ask');
  forgetLive({ ...plan('owner-file'), affectedStreams: [] }, context);
  assert.deepEqual([(await f.act('owner', 'page')).code, f.store.records().length], ['no_result', 0]);
  await f.act('friend', 'start', { task: 'MOCK' }); await until(() => f.jobs.control({ action: 'pending' }).jobs.length === 2, 'the second');
  assert.deepEqual(forgetLive(plan('friend-ask', 'friend'), context), { artifactsRemoved: 1, stickersRemoved: 0, stickersDetached: 0, jobRecordsRemoved: 1, speechScratchRemoved: 0 });
  // One that is running: refused until the pause has stopped it, then nothing of it is left.
  await f.act('owner', 'start', { task: 'MOCK-跑着' }); await begun(f);
  assert.throws(() => forgetLive(plan('owner-ask'), context), { code: 'MEDIA_JOB_RUNNING' });
  f.core.setWorldPaused({ paused: true, expectedRevision: f.core.worldStatus().revision }); await until(() => !f.jobs.running, 'unwound');
  assert.equal(forgetLive(plan('owner-ask'), context).jobRecordsRemoved, 2);
  assert.deepEqual([f.jobs.control({ action: 'list' }).jobs, f.store.records(), fs.readdirSync(f.work)], [[], [], []]);
  const left = () => { const dir = path.join(f.work, 'task-left'); fs.mkdirSync(path.join(dir, 'shut'), { recursive: true }); fs.writeFileSync(path.join(dir, 'shut/a.txt'), 'MOCK'); fs.chmodSync(path.join(dir, 'shut'), 0); };
  left(); f.provider.sweep(); assert.deepEqual(fs.readdirSync(f.work), []);
  left(); fs.mkdirSync(path.join(f.root, 'speech-data'), { recursive: true });
  const offline = dryRun => forgetOffline(plan('owner-ask'), { base: f.root, storage: { media: { root: 'media-data', workRoot: 'speech-data' } }, inside: (_root, file) => file, dryRun });
  offline(true); assert.equal(fs.existsSync(path.join(f.work, 'task-left')), true); offline(false); assert.deepEqual(fs.readdirSync(f.work), []);
});

const small = { call: ['write', { path: 'result.md', content: 'MOCK-半份' }] };
for (const [key, limits, step] of [
  ['model_calls', { calls: 3 }, small], ['input_uncached', { inputUncached: 250 }, small],
  ['input_total', { inputTotal: 5000 }, { ...small, usage: { hit: 2000, miss: 10 } }], ['output', { output: 25 }, small],
  ['run_time', { runMs: 1500 }, { call: ['bash', { command: 'printf MOCK-半份 > result.md; sleep 30' }] }],
  ['work_size', { workBytes: 1024 * 1024 }, { call: ['bash', { command: 'printf MOCK-半份 > result.md; head -c 3000000 /dev/zero > big; sleep 30' }] }],
]) test(`a fuse (${key}): it stops there, what was written is told as unfinished, and the ceiling is recorded by name`, needs, async t => {
  const f = await setup(t, [step], { limits });
  await f.act('owner', 'start', { task: 'MOCK' }); const job = await f.settled();
  assert.match(job.result, new RegExp(`没有做完：${STOPPED[key].told}[^]*不完整[^]*MOCK-半份`));
  assert.ok(f.bodies.length <= 3, String(f.bodies.length)); assert.equal((await f.act('owner', 'page')).complete, false);
  assert.deepEqual(f.jobs.control({ action: 'pending' }).ceilings, [STOPPED[key].ceiling]); assert.match(f.log.at(-1), new RegExp(`^task: ${key} `));
});
test('a fuse with nothing written: told as not done, with the reason; the output left bounds the next call', needs, async t => {
  const f = await setup(t, [{ call: ['bash', { command: 'true' }], usage: { out: 40 } }, { call: ['bash', { command: 'true' }], usage: { out: 60 } }], { limits: { output: 100 } });
  await f.act('owner', 'start', { task: 'MOCK' });
  assert.deepEqual([(await f.settled('failed')).failureCode, f.bodies.map(body => body.max_tokens), (await f.act('owner', 'page')).code, f.jobs.control({ action: 'pending' }).ceilings], ['output', [100, 60], 'no_result', ['task.output']]);
});
test('the bounds themselves, and pictures counted as calls', needs, async t => {
  assert.deepEqual([TASK.runMs, TASK.calls, TASK.inputUncached, TASK.inputTotal, TASK.output], [20 * 60000, 120, 300000, 4000000, 60000]);
  const none = { calls: 0, inputUncached: 0, inputTotal: 0, output: 0 };
  assert.deepEqual([usedUp(none), usedUp({ ...none, calls: 119 }), usedUp({ ...none, calls: 120 })], [null, null, 'model_calls']);
  // One answer asks for three pictures with room for one: the others are told there is no budget, and the task ends.
  const f = await setup(t, [{ call: ['look', { path: 'image-1.png', question: 'MOCK' }] }], { limits: { calls: 3 } });
  const picture = f.store.put({ scope: scopeOf(f, 'owner'), sourceEventId: 'owner-file', kind: 'image', mime: 'image/png', data: PNG });
  await f.act('owner', 'start', { task: 'MOCK', refs: picture.id }); assert.equal((await f.settled('failed')).failureCode, 'model_calls');
  assert.deepEqual([f.bodies.length, f.pictures.length], [2, 1]);
});

/** The messages to the agent besides the task itself, in a request's body. */
const told = body => body.messages.filter(message => message.role === 'user').slice(1).map(message => JSON.stringify(message.content));
const REMINDED = /nearly used up/;
/** `r` for each message that tells it to finish. */
const kinds = body => told(body).map(text => REMINDED.test(text) ? 'r' : '').join(' ');
for (const [key, limits, step] of [
  ['calls', { calls: 8 }, small], ['uncached input', { inputUncached: 800 }, small], ['all input', { inputTotal: 16000 }, { ...small, usage: { hit: 1990, miss: 10 } }], ['output', { output: 80 }, small],
  ['time', { runMs: 8000 }, { call: ['bash', { command: 'printf MOCK-半份 > result.md; sleep 1.1' }] }],
]) test(`the budget going (${key}): told at three quarters to finish, once; it ends by itself and the result says it was hurried`, needs, async t => {
  // It goes on until it is told to finish, then takes two more turns.
  const f = await setup(t, [body => !kinds(body).includes('r') ? step : body.messages.at(-1).role === 'user' ? { call: ['write', { path: 'result.md', content: 'MOCK-收尾，第二部分没做完' }], usage: { hit: 0, miss: 1, out: 1 } } : { text: 'MOCK-短文字，第二部分没做完' }], { limits });
  await f.act('owner', 'start', { task: 'MOCK' }); const job = await f.settled();
  assert.equal(kinds(f.bodies.at(-1)), 'r');
  if (key !== 'time') assert.deepEqual(f.bodies.map(kinds), ['', '', '', '', '', '', 'r', 'r']);
  assert.match(job.result, /\n这件是快到用量上限时收的尾，可能没有做完。[^\n]*\nMOCK-短文字，第二部分没做完\n/); assert.doesNotMatch(job.result, /没有做完：/);
  const page = await f.act('owner', 'page'), status = await f.act('owner', 'status');
  assert.deepEqual([page.text, 'complete' in page, page.hurried, status.status, status.hurried, status.note === page.note, /可能没有做完/.test(page.note)], ['MOCK-收尾，第二部分没做完', false, true, 'done', true, true, true]);
  assert.equal(f.jobs.control({ action: 'pending' }).ceilings, undefined); assert.match(f.log.at(-1), / hurried=1$/);
});
test('told to finish and going on all the same: stopped at the bound as before, with what was written', needs, async t => {
  const f = await setup(t, [small], { limits: { calls: 8 } });
  await f.act('owner', 'start', { task: 'MOCK' }); const job = await f.settled();
  assert.deepEqual([f.bodies.length, kinds(f.bodies.at(-1))], [8, 'r']);
  assert.match(job.result, /没有做完：模型调用次数到了上限[^]*MOCK-半份/); assert.doesNotMatch(job.result, /收的尾/); assert.deepEqual(f.jobs.control({ action: 'pending' }).ceilings, ['task.model_calls']);
  const page = await f.act('owner', 'page'); assert.deepEqual([page.complete, page.hurried], [false, true]);
});
test('an answer cut off at the moment it is told to finish: both in one message', needs, async t => {
  const g = await setup(t, [{ text: 'MOCK-一半', finish: 'length', usage: { out: 80 } }, { text: 'MOCK-说完' }], { limits: { output: 100 } });
  await g.act('owner', 'start', { task: 'MOCK' }); assert.match((await g.settled()).result, /收的尾[^]*\nMOCK-说完\n/);
  assert.deepEqual(g.bodies.map(kinds), ['', 'r']); assert.match(told(g.bodies[1])[0], /cut off[^]*nearly used up/);
});
test('a result without the mark: one done in good time, and one an earlier release left; an old hurried result is not taken for a newer job\'s', needs, async t => {
  const f = await setup(t, [{ text: 'MOCK-早做完' }]);
  await f.act('owner', 'start', { task: 'MOCK' }); const job = await f.settled(); assert.doesNotMatch(job.result, /收的尾/);
  const kept = JSON.parse(f.store.read(f.store.latest(scopeOf(f, 'owner'), 'task-result').id, scopeOf(f, 'owner')).data); assert.deepEqual(Object.keys(kept), ['schema', 'complete', 'cut', 'pages']);
  const page = await f.act('owner', 'page'), status = await f.act('owner', 'status');
  assert.deepEqual([page.complete, 'hurried' in page, status.status, 'hurried' in status], [true, false, 'done', false]);
  await new Promise(resolve => setTimeout(resolve, 5));
  f.store.put({ scope: scopeOf(f, 'owner'), sourceEventId: 'owner-later', kind: 'task-result', mime: 'application/vnd.companion.task-result+json', data: Buffer.from(JSON.stringify({ ...kept, hurried: true })) });
  assert.deepEqual([(await f.act('owner', 'page')).hurried, 'hurried' in await f.act('owner', 'status')], [true, false]);
});
test('how much of the budget is gone: the most used of the five', () => {
  const none = { calls: 0, inputUncached: 0, inputTotal: 0, output: 0 };
  assert.deepEqual([TASK.remindAt, usedPart(none, 0), usedPart(none, 15 * 60000)], [0.75, 0, 0.75]);
  for (const [key, at] of [['calls', 90], ['inputUncached', 225000], ['inputTotal', 3000000], ['output', 45000]]) assert.equal(usedPart({ ...none, [key]: at }, 5 * 60000), 0.75, key);
});

/** Everything but one page, then the question. */
const asks = (question = 'MOCK-第二页是什么？') => [{ call: ['write', { path: 'result.md', content: 'MOCK-第一页完；第二页看不清' }] }, { text: 'MOCK-第一页做好了。', call: ['ask', { question }] }];
const isAsking = f => fs.readdirSync(f.work).filter(name => fs.existsSync(path.join(f.work, name, 'kept.json')));
const keptOf = (f, name = isAsking(f)[0]) => JSON.parse(fs.readFileSync(path.join(f.work, name, 'kept.json'), 'utf8'));
const planFor = (f, event, epoch = 0, stream = 'owner') => ({ entityId: f.core.health().entityId, memoryEpoch: 1, affectedStreams: epoch ? [{ streamId: stream, memoryEpoch: epoch }] : [], sourceEvents: [{ streamId: stream, eventId: event }] });
const live = f => ({ store: f.store, stickers: { forget: () => ({ removed: 0 }) }, jobs: f.jobs, workRoot: path.join(f.root, 'speech-data') });

test('it asks, the answer comes with a file, it goes on in the same folder and conversation, and the whole result takes the place of the part', needs, async t => {
  const f = await setup(t, [{ call: ['ask', { question: 'MOCK-太早' }] }, ...asks(), { call: ['bash', { command: 'cat result.md; ls' }] }, { call: ['write', { path: 'result.md', content: 'MOCK-两页都完' }] }, { text: 'MOCK-全好了。' }]);
  const table = await f.file('owner', 'MOCK a.txt', 'MOCK');
  await f.act('owner', 'start', { task: 'MOCK-TASK', refs: table.id }); const first = await f.settled();
  // Nothing written yet: it was told to write first.
  assert.match(f.answers(f.bodies[1])[0], /First write what is done/);
  assert.match(first.result, /\nMOCK-第一页做好了。\n要问对方的：MOCK-第二页是什么？\n对方答了[^]*continue[^]*完整结果共 1 页/); assert.doesNotMatch(first.result, /没有做完：|不再等/);
  assert.deepEqual([first.waiting, f.bodies.length, isAsking(f).length], [true, 3, 1]);
  const status = await f.act('owner', 'status'), part = await f.act('owner', 'page');
  assert.deepEqual([status.status, status.question, part.complete, part.question, part.text], ['waiting_for_answer', 'MOCK-第二页是什么？', false, 'MOCK-第二页是什么？', 'MOCK-第一页完；第二页看不清']);
  f.jobs.control({ action: 'notice', id: first.id, state: 'issued' }); assert.equal((await f.content('owner', { action: 'jobResult', ref: first.id })).asked, true);
  // What is kept says whose it is and nothing more of the person.
  const kept = keptOf(f); assert.deepEqual([kept.scope.streamId, kept.sources, kept.jobId, Object.keys(kept.scope).length, kept.spent.calls], ['owner', ['owner-ask', 'owner-file'], first.id, 5, 3]);
  // Nobody else has one, and nothing but this conversation's own files goes with the answer.
  assert.deepEqual([(await f.act('friend', 'continue', { answer: 'MOCK' })).code, (await f.act('friend', 'status')).status, (await f.act('owner', 'continue', { answer: 'MOCK', refs: 'media:nope' })).code], ['nothing_waiting', 'none', 'bad_ref']);
  for (const scope of [{ ...scopeOf(f, 'owner'), audience: 'shared' }, { ...scopeOf(f, 'owner'), personId: 'person:self' }]) assert.equal((await f.provider.call(scope, { activity: 'continue', input: { answer: 'MOCK' }, sourceEventId: 'owner-later' })).code, 'not_allowed');
  assert.equal((await f.provider.call({ ...scopeOf(f, 'owner'), memoryEpoch: 1 }, { activity: 'continue', input: { answer: 'MOCK' }, sourceEventId: 'owner-later' })).code, 'nothing_waiting');
  for (const input of [{}, { answer: ' ' }, { answer: 'x'.repeat(2001) }, { answer: 'MOCK', task: 'MOCK' }]) await assert.rejects(f.act('owner', 'continue', input));
  await assert.rejects(f.act('owner', 'continue', { answer: 'MOCK' }, { sourceEventId: undefined }));
  const more = await f.content('owner', { action: 'ingest', kind: 'file', sourceEventId: 'owner-extra', name: 'MOCK a.txt', data: Buffer.from('MOCK-二').toString('base64') });
  assert.equal((await f.act('owner', 'continue', { answer: 'MOCK-第二页在这', refs: more.id })).status, 'processing');
  await until(() => f.newest().id !== first.id && f.newest().status === 'done', 'gone on');
  // The same conversation, one set of instructions, then the answer; the folder as it was, the new file under a name of its own.
  const body = f.bodies[3]; assert.deepEqual([body.messages.filter(message => message.role === 'system').length, body.messages.findLast(message => message.role === 'user') === body.messages.at(-1)], [1, true]);
  assert.match(JSON.stringify(body.messages), /MOCK-TASK[^]*MOCK-太早[^]*MOCK-第二页在这[^]*- MOCK_a-2\.txt/); assert.doesNotMatch(JSON.stringify(body.messages.at(-1)), /begun once/);
  assert.match(f.answers(f.bodies[4]).at(-1), /第二页看不清[^]*MOCK_a-2\.txt/);
  const page = await f.act('owner', 'page'), after = await f.act('owner', 'status');
  assert.deepEqual([page.text, page.complete, 'question' in page, after.status, 'question' in after, fs.readdirSync(f.work), (await f.act('owner', 'continue', { answer: 'MOCK' })).code], ['MOCK-两页都完', true, false, 'done', false, [], 'nothing_waiting']);
  assert.match(f.log.filter(line => line.startsWith('task: ')).join('\n'), /^task: asked .*\ntask: done .* continued=1$/);
});

test('handed over in a turn of a timed intent: the job is that intent\'s, also when it goes on after a question; its result comes with what it is for; nobody can name an intent', needs, async t => {
  const f = await setup(t, [...asks(), { text: 'MOCK-全好了。' }]), core = f.core, observed = core.store.db.prepare("SELECT id FROM observations WHERE event_id='friend-ask'").get().id;
  core.submit('qq', { proposalId: 'p-1', observationId: observed, type: 'intent.note', payload: { text: 'MOCK 盯票价', quote: 'MOCK', at: '2099-01-15T20:00+08:00', quiet: true } }); core.processPending();
  const { id, body } = core.store.db.prepare("SELECT id,body FROM memory_items WHERE kind='intent'").get(), due = Date.now() - 1000;
  core.store.db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(body), timedAt: new Date(due + 8 * 3600000).toISOString().slice(0, 16) + '+08:00', nextAt: due, expiresAt: Date.now() + 3 * 86400000 }), id);
  const untold = () => f.jobs.control({ action: 'pending' }).jobs, turn = core.initiationNext('qq', {}).initiation;
  assert.deepEqual([turn?.kind, turn?.sourceEventId], ['timed', 'friend-ask']);
  // The channel's request ID holds the one Authority gave; the owner's conversation gets nothing by it, and no field names an intent.
  await assert.rejects(f.act('friend', 'start', { task: 'MOCK-TASK' }, { intentId: id }));
  assert.equal((await f.act('friend', 'start', { task: 'MOCK-TASK' }, { requestId: 'qq:init:' + turn.id, sourceEventId: turn.sourceEventId })).status, 'processing');
  const first = await f.settled(); assert.deepEqual([untold()[0].source.intentId, untold()[0].source.sourceEventId, keptOf(f).intentId], [id, 'friend-ask', id]);
  core.initiationAck('qq', { id: turn.id, outcome: 'declined' });
  const told = core.initiationNext('qq', {}, untold()).initiation;
  assert.deepEqual([told.kind, told.jobRef], ['completion', first.id]); assert.match(told.about, /MOCK 盯票价/);
  f.jobs.control({ action: 'notice', id: first.id, state: 'issued' });
  // The person answers in an ordinary turn: still that intent's.
  await f.act('friend', 'continue', { answer: 'MOCK-第二页在这' }); await until(() => f.newest().id !== first.id && f.newest().status === 'done', 'gone on');
  assert.equal(untold().find(job => job.id === f.newest().id).source.intentId, id);
  // An ordinary piece of work is nobody's.
  await f.act('owner', 'start', { task: 'MOCK-TASK' }, { requestId: 'qq:init:' + turn.id }); await until(() => f.newest().scope.streamId === 'owner' && f.newest().status === 'done', 'the owner\'s');
  assert.equal('intentId' in untold().find(job => job.scope.streamId === 'owner').source, false);
});

for (const event of ['owner-ask', 'owner-file', 'owner-later', 'owner-extra']) for (const offline of [false, true]) test(`forgetting ${event} takes a task that asked again: folder, conversation, results and records (${offline ? 'offline' : 'live'})`, needs, async t => {
  const f = await setup(t, [...asks(), ...asks('MOCK-再问')]), table = await f.file('owner', 'MOCK.txt', 'MOCK');
  await f.act('owner', 'start', { task: 'MOCK', refs: table.id }); const first = await f.settled();
  const more = await f.content('owner', { action: 'ingest', kind: 'file', sourceEventId: 'owner-extra', name: 'MOCK.txt', data: Buffer.from('MOCK').toString('base64') });
  await f.act('owner', 'continue', { answer: 'MOCK', refs: more.id }); await until(() => f.newest().id !== first.id && f.newest().waiting, 'asked again');
  assert.deepEqual([isAsking(f).length, keptOf(f).sources, keptOf(f).spent.calls], [1, ['owner-ask', 'owner-file', 'owner-later', 'owner-extra'], 4]);
  const run = (plan, dryRun) => offline ? forgetOffline(plan, { base: f.root, storage: { media: { root: 'media-data', workRoot: 'speech-data' } }, inside: (_root, file) => file, dryRun }) : forgetLive(plan, live(f));
  // Another conversation's message of that name, and a look only: all stays.
  run(planFor(f, event, 0, 'friend')); if (offline) run(planFor(f, event), true); assert.equal(isAsking(f).length, 1);
  run(planFor(f, event));
  assert.deepEqual([fs.readdirSync(f.work), f.store.records().filter(meta => meta.kind === 'task-result' && !(event === 'owner-later' || event === 'owner-extra')).length], [[], 0]);
  assert.equal(f.store.latest(scopeOf(f, 'owner'), 'task-result')?.sourceEventId, ['owner-later', 'owner-extra'].includes(event) ? 'owner-ask' : undefined);
  if (['owner-ask', 'owner-later'].includes(event)) assert.equal(JSON.parse(fs.readFileSync(path.join(f.store.root, 'jobs.json'))).jobs.some(job => job.input.answer !== undefined), false);
});

test('a retired epoch of the conversation takes it as well; one of another conversation stays', needs, async t => {
  const f = await setup(t, asks()); await f.act('owner', 'start', { task: 'MOCK' }); await f.settled();
  forgetLive(planFor(f, 'friend-x', 1, 'friend'), live(f)); assert.equal(isAsking(f).length, 1);
  forgetLive(planFor(f, 'owner-x', 1), live(f)); assert.deepEqual([fs.readdirSync(f.work), f.jobs.control({ action: 'list' }).jobs], [[], []]);
});

test('kept across a restart and for seven days, then said to be too late; what no record speaks of any more is cleared; the result stays its own time', needs, async t => {
  const f = await setup(t, asks()); await f.act('owner', 'start', { task: 'MOCK' }); await f.settled();
  const provider = (clock, jobs = f.jobs) => createTaskProvider({ store: f.store, gateway: {}, jobs: () => jobs, workRoot: f.work, pagesOf: webPages, imageMime, sandbox: {}, clock, log() {} }), scope = scopeOf(f, 'owner');
  provider(Date.now).sweep(); assert.equal(isAsking(f).length, 1);
  const late = provider(() => Date.now() + TASK.keepMs), answer = { activity: 'continue', input: { answer: 'MOCK' }, sourceEventId: 'owner-later' };
  const refusal = await late.call(scope, answer); assert.deepEqual([refusal.code, /过了保留的时间/.test(refusal.note)], ['expired', true]);
  late.sweep(); assert.deepEqual(fs.readdirSync(f.work), []); assert.equal((await f.act('owner', 'page')).text, 'MOCK-第一页完；第二页看不清');
  assert.deepEqual([(await f.act('owner', 'status')).status, (await f.act('owner', 'continue', { answer: 'MOCK' })).code], ['done', 'expired']); assert.match((await f.act('owner', 'status')).note, /过了保留的时间/);
  const g = await setup(t, asks()); await g.act('owner', 'start', { task: 'MOCK' }); await g.settled();
  createTaskProvider({ store: g.store, gateway: {}, jobs: () => ({ keys: () => [], has: () => false }), workRoot: g.work, pagesOf: webPages, imageMime, sandbox: {}, log() {} }).sweep(); assert.deepEqual(fs.readdirSync(g.work), []);
});

test('one kept task a person: a new one leaves it alone and says so; only when that one asks too does the first go, and it is told', needs, async t => {
  const f = await setup(t, [...asks('MOCK-甲'), { text: 'MOCK-乙完' }, ...asks('MOCK-丙'), ...asks('MOCK-丁')]);
  const done = async count => { await until(() => f.jobs.control({ action: 'list' }).jobs.filter(job => job.status === 'done').length === count, 'task ' + count); return f.newest(); };
  assert.equal('note' in await f.act('owner', 'start', { task: 'MOCK-甲' }), false); await done(1);
  assert.match((await f.act('owner', 'start', { task: 'MOCK-乙' })).note, /仍然留着[^]*不再等/); await done(2);
  // The newer one finished; the first still waits.
  const status = await f.act('owner', 'status'); assert.deepEqual([status.status, status.question, isAsking(f).length], ['done', 'MOCK-甲', 1]);
  await f.act('friend', 'start', { task: 'MOCK-丙' }); await done(3); assert.equal(isAsking(f).length, 2);
  await f.act('owner', 'start', { task: 'MOCK-丁' }); assert.match((await done(4)).result, /之前等回答的那件不再等了/);
  assert.deepEqual(isAsking(f).map(name => keptOf(f, name).question).sort(), ['MOCK-丁', 'MOCK-丙'].sort());
});

test('one that lost its place to a later task of the same person in another conversation: said as that, not as too late', needs, async t => {
  const f = await setup(t, [...asks('MOCK-甲'), ...asks('MOCK-乙')]);
  f.core.bindStream({ capabilityId: 'qq', streamId: 'owner2', personId: 'person:owner', audience: 'private' });
  for (const event of ['ask', 'later']) f.core.observe('qq', { streamId: 'owner2', eventId: `owner2-${event}`, actorId: 'owner', role: 'user', text: 'MOCK', at: 1 });
  await f.act('owner', 'start', { task: 'MOCK-甲' }); const first = await f.settled(); assert.equal('note' in await f.act('owner', 'status'), false);
  await f.act('owner2', 'start', { task: 'MOCK-乙' }); await until(() => f.newest().id !== first.id && f.newest().status === 'done', 'the second asked');
  const status = await f.act('owner', 'status'), answer = await f.act('owner', 'continue', { answer: 'MOCK' });
  assert.deepEqual([status.status, 'question' in status, answer.status, answer.code, status.note === answer.note], ['done', false, 'failed', 'replaced', true]);
  assert.match(answer.note, /不再等了[^]*后来的另一件/); assert.doesNotMatch(answer.note, /过了保留的时间|MOCK/);
  assert.equal((await f.act('owner', 'page')).text, 'MOCK-第一页完；第二页看不清');
  assert.deepEqual([(await f.act('owner2', 'status')).question, f.jobs.control({ action: 'list' }).jobs.map(job => job.waiting === true)], ['MOCK-乙', [true, false]]);
});

test('told late: still waited for, the question as it is; its place taken, too late, or answered already: what is done and how it stands, without the question', needs, async t => {
  const f = await setup(t, [...asks('MOCK-甲问'), ...asks('MOCK-乙问'), { text: 'MOCK-乙完' }]);
  f.core.bindStream({ capabilityId: 'qq', streamId: 'owner2', personId: 'person:owner', audience: 'private' });
  for (const event of ['ask', 'later']) f.core.observe('qq', { streamId: 'owner2', eventId: `owner2-${event}`, actorId: 'owner', role: 'user', text: 'MOCK', at: 1 });
  const tell = async (who, id) => { f.jobs.control({ action: 'notice', id, state: 'issued' }); const result = await f.content(who, { action: 'jobResult', ref: id }); return { asked: result.asked, event: completionEvent(result), size: result.text.length }; };
  await f.act('owner', 'start', { task: 'MOCK-甲' }); const first = await f.settled(), waits = await tell('owner', first.id);
  assert.equal(waits.asked, true); assert.match(waits.event, /要先问对方一句[^]*MOCK-第一页做好了。\n要问对方的：MOCK-甲问\n对方答了/);
  const gone = (told, why) => { assert.equal(told.asked, 'over'); assert.ok(told.size <= 1200); assert.match(told.event, /没有全部做完[^]*MOCK-第一页做好了。\n完整结果共 1 页/); assert.match(told.event, why); assert.doesNotMatch(told.event, /问$|MOCK-.问|要先问|对方答了|做完了。/); };
  await f.act('owner2', 'start', { task: 'MOCK-乙' }); await until(() => f.newest().id !== first.id && f.newest().status === 'done', 'the second asked');
  gone(await tell('owner', first.id), /后来的另一件也停下来问[^]*重新交办/);
  // Too late, as when a file it was given runs out before the seven days.
  const [name] = isAsking(f), second = f.newest(), kept = keptOf(f), file = path.join(f.work, name, 'kept.json');
  fs.writeFileSync(file, JSON.stringify({ ...kept, expiresAt: Date.now() - 1 })); gone(await tell('owner2', second.id), /过了保留的时间[^]*重新交办/);
  fs.writeFileSync(file, JSON.stringify(kept)); assert.equal((await tell('owner2', second.id)).asked, true);
  await f.act('owner2', 'continue', { answer: 'MOCK' }); gone(await tell('owner2', second.id), /对方已经答了/);
  await until(() => f.newest().id !== second.id && f.newest().status === 'done', 'gone on'); gone(await tell('owner2', second.id), /对方已经答了/);
});

test('paused while going on: it stays kept, and starts that step again with the files in once; another answer meanwhile is refused, the same one is the same; a failure before the agent leaves it waiting', needs, async t => {
  const f = await setup(t, [...asks(), { call: ['bash', { command: 'touch begun; sleep 30' }] }, { call: ['bash', { command: 'ls' }] }, { text: 'MOCK-完' }]);
  await f.act('owner', 'start', { task: 'MOCK' }); const first = await f.settled();
  const more = await f.file('owner', 'MOCK.txt', 'MOCK'), inside = () => isAsking(f).some(name => fs.existsSync(path.join(f.work, name, 'work/begun')));
  await f.act('owner', 'continue', { answer: 'MOCK-答', refs: more.id }); await until(inside, 'the command began');
  assert.deepEqual([(await f.act('owner', 'continue', { answer: 'MOCK-答', refs: more.id })).already, (await f.act('owner', 'continue', { answer: 'MOCK-改口' })).code, (await f.act('owner', 'status')).status, f.jobs.control({ action: 'list' }).jobs.some(job => job.waiting)], [true, 'already_continued', 'processing', false]);
  f.provider.sweep(); assert.equal(isAsking(f).length, 1);
  f.core.setWorldPaused({ paused: true, expectedRevision: f.core.worldStatus().revision }); await until(() => !f.jobs.running, 'unwound');
  assert.deepEqual([f.newest().status, isAsking(f).length], ['queued', 1]); f.provider.sweep(); assert.equal(isAsking(f).length, 1);
  f.core.setWorldPaused({ paused: false, expectedRevision: f.core.worldStatus().revision });
  await until(() => f.newest().id !== first.id && f.newest().status === 'done', 'gone on');
  assert.match(JSON.stringify(f.bodies.at(-2).messages.at(-1)), /begun once and cut off/); assert.match(f.answers(f.bodies.at(-1)).at(-1), /^MOCK\.txt\nbegun\nresult\.md/); assert.deepEqual(fs.readdirSync(f.work), []);
  const g = await setup(t, asks()); await g.act('owner', 'start', { task: 'MOCK' }); await g.settled(); const name = isAsking(g)[0];
  const broken = createTaskProvider({ store: g.store, gateway: {}, jobs: () => g.jobs, workRoot: g.work, pagesOf: webPages, imageMime, sandbox: { bwrap: '/nonexistent/bwrap' }, log() {} });
  await assert.rejects(broken.runner.run({ id: 'MOCK', input: { from: name, answer: 'MOCK', refs: [] }, scope: scopeOf(g, 'owner'), source: { sourceEventId: 'owner-later' }, stage: (_name, _ms, body) => body({ slice: run => run(new AbortController().signal) }) }), { code: 'sandbox_failed' });
  assert.equal((await g.act('owner', 'status')).status, 'waiting_for_answer');
});

test('the bounds go on counting over an answer, with a least share for what follows it', needs, async t => {
  const spent = { ms: 19 * 60000, calls: 30, inputUncached: 290000, inputTotal: 1000000, output: 59000 };
  const { runMs, calls, inputUncached, inputTotal, output } = remaining(spent); assert.deepEqual([runMs, calls, inputUncached, inputTotal, output], [8 * 60000, 90, 100000, 3000000, 20000]);
  const f = await setup(t, [...asks(), small], { limits: { calls: 5, resume: { ...TASK.resume, calls: 4 } } });
  await f.act('owner', 'start', { task: 'MOCK' }); const first = await f.settled(); await f.act('owner', 'continue', { answer: 'MOCK' });
  await until(() => f.newest().id !== first.id && f.newest().status === 'done', 'stopped'); assert.equal(f.bodies.length, 2 + 4);
  assert.match(f.newest().result, /没有做完：模型调用次数到了上限/); assert.deepEqual([fs.readdirSync(f.work), (await f.act('owner', 'status')).status], [[], 'done']);
});

test('the daily cap: a completion or a picture refused by the gateway ends the task as that, with what there is; an answer cut at the length limit is asked to go on', needs, async t => {
  const f = await setup(t, [small, { call: ['look', { path: 'image-1.png', question: 'MOCK' }] }, small]);
  const cap = yuan => fetchControl(f, { dailyCapYuan: yuan }), picture = f.store.put({ scope: scopeOf(f, 'owner'), sourceEventId: 'owner-file', kind: 'image', mime: 'image/png', data: PNG });
  await cap(0.01); f.unreported = true;
  // The first picture (¥0.01, its usage not reported) takes the day past its cap; the next completion is refused.
  await f.act('owner', 'start', { task: 'MOCK', refs: picture.id }); const job = await f.settled();
  assert.match(job.result, /没有做完：今天的花费到了上限[^]*MOCK-半份/); assert.deepEqual([f.bodies.length, f.jobs.control({ action: 'pending' }).ceilings], [2, undefined]);
  await f.act('friend', 'start', { task: 'MOCK' }); assert.equal((await f.settled('failed')).failureCode, 'spend_tier'); assert.equal(f.bodies.length, 2);
  await cap(5);
  const g = await setup(t, [{ text: 'MOCK-一半', finish: 'length' }, { text: 'MOCK-说完' }]);
  await g.act('owner', 'start', { task: 'MOCK' }); assert.match((await g.settled()).result, /\nMOCK-说完\n/); assert.match(JSON.stringify(g.bodies[1].messages.at(-1)), /cut off/);
});
async function fetchControl(f, body) {
  const { default: http } = await import('node:http'), token = fs.readFileSync(path.join(f.root, 'operator.token'), 'utf8');
  return new Promise((resolve, reject) => { const req = http.request({ socketPath: path.join(f.root, 'model/c.sock'), path: '/spend/settings', method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => { assert.equal(res.statusCode, 200); resolve(); }); }); req.on('error', reject); req.end(JSON.stringify(body)); });
}

test('look: only a picture, only up to 2 MiB; the agent is told why not and nothing is sent', needs, async t => {
  const f = await setup(t, [{ call: ['bash', { command: 'printf MOCK > a.png; head -c 2100000 /dev/zero > b.png; : > c.png' }] }, ...['a.png', 'b.png', 'c.png', 'none.png'].map(name => ({ call: ['look', { path: name, question: 'MOCK' }] })), { text: 'MOCK' }]);
  await f.act('owner', 'start', { task: 'MOCK' }); await f.settled();
  assert.deepEqual(f.answers(f.bodies.at(-1)).slice(1), ['Not a picture this can look at (JPEG, PNG, GIF or WebP).', 'The picture is larger than 2 MiB; scale it down first.', 'The file is empty.', 'Cannot read that file.']);
  assert.equal(f.pictures.length, 0);
});

test('names in the work directory and the text she is told', () => {
  assert.deepEqual(workNames([{ kind: 'file', name: 'MOCK 报表 (终).xlsx' }, { kind: 'file', name: '../../etc/passwd' }, { kind: 'file', name: 'result.md' }, { kind: 'file', name: 'MOCK 报表 (终).XLSX' }, { kind: 'image', mime: 'image/jpeg' }, { kind: 'file', name: "$(rm -rf ~)`'\"" }, { kind: 'file', name: '长'.repeat(300) + '.pdf' }]),
    ['MOCK_报表_终_.xlsx', 'etc_passwd', 'result-2.md', 'MOCK_报表_终_-2.XLSX', 'image-5.jpg', 'rm_-rf_', '长'.repeat(50) + '.pdf']);
  assert.deepEqual(workNames([{ kind: 'image', mime: 'image/png' }, { kind: 'file', name: 'A.txt' }], ['image-1.png', 'a.TXT']), ['image-1-2.png', 'A-2.txt']);
  assert.ok(toldText({ note: '长'.repeat(2000), stopped: null, hurried: true, question: '问'.repeat(2000), replaced: true, pages: 999, cut: true }).length <= 1200);
  for (const stopped of [null, ...Object.keys(STOPPED)]) assert.ok(toldText({ note: '长😀'.repeat(2000), stopped, hurried: true, pages: 999, cut: true }).length <= 1200);
});

test('the command line of a task: no network and no way out, whatever is asked; the libraries read-only; bounds of its own', () => {
  const { args } = sandboxCommand({ workDir: '/data/work/x', exists: () => true, realpath: file => file, node: '/n/node', limits: ENVIRONMENTS.files.limits, library: { dir: '/opt/m/task-tools', at: '/opt/task-tools' }, variables: { PYTHONPATH: '/opt/task-tools' }, prefix: ['/usr/bin/nice', '--'] }, ['/usr/bin/bash', '-c', 'ls']);
  assert.ok(args.includes('--unshare-net') && !args.some(item => /egress|PROXY|forward/.test(item)));
  const at = args.indexOf('/opt/m/task-tools'); assert.deepEqual(args.slice(at - 1, at + 2), ['--ro-bind', '/opt/m/task-tools', '/opt/task-tools']);
  assert.deepEqual(args.flatMap((item, n) => item === '--bind' ? [args[n + 1]] : []), ['/data/work/x']);
  assert.deepEqual(args.slice(args.indexOf('--') + 1), ['/usr/bin/nice', '--', '/usr/bin/prlimit', '--nproc=64', `--data=${1024 ** 3}`, `--fsize=${256 * 1024 ** 2}`, '--core=0', '--', '/usr/bin/bash', '-c', 'ls']);
});

test('inside the real sandbox: no network, nothing of the data root, the token or the environment', { ...needs, ...(sandboxReady() ? {} : { skip: 'needs bubblewrap and prlimit (Linux)' }) }, async t => {
  const f = await setup(t, [body => ({ call: ['bash', { command: `ls ${f.root}; cat ${f.root}/infer.token; env; tail -n +3 /proc/net/dev | cut -d: -f1; cat /proc/self/oom_score_adj` }] }), { text: 'MOCK' }]);
  await f.act('owner', 'start', { task: 'MOCK' }); await f.settled();
  const [printed] = f.answers(f.bodies.at(-1));
  assert.match(printed, /cannot access/); assert.doesNotMatch(printed, /MOCK-infer|content\.sock|eth|ens/); assert.match(printed, /\blo\b/); assert.match(printed, /1000/);
});
