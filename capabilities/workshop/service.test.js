// The workshop service with a pretend executor: what is taken in, one at a time, what comes out of a work directory,
// and what is left after a stop. The real executor and the sandbox are in pi.test.js and sandbox.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createWorkshop } from './service.js';
import { createWorkshopServer } from './server.js';
import { WorkshopClient } from './client.js';
import { loadClientConfig, loadServiceConfig, validServiceConfig } from './config.js';
import { createExecutor } from './executors/index.js';
import { WORKSHOP, FAILURES, REFUSALS } from './limits.js';

const tempRoot = t => { const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'))); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; };
const NOW = Date.parse('2027-01-15T08:00:00Z'), DAY = 86400000;
const ID = n => `mock-job-${n}`;
function setup(t, { run = async () => ({ status: 'done', note: 'MOCK 说明' }), limits = {}, root = tempRoot(t) } = {}) {
  const clock = { now: NOW }, lines = [], seen = [];
  const executor = { run: async input => { seen.push({ ...input, had: fs.readdirSync(input.workDir) }); return run(input); } };
  const service = createWorkshop({ root, executor, limits: { ...WORKSHOP, ...limits }, clock: () => clock.now, log: line => lines.push(line) });
  t.after(() => service.close());
  const ended = async id => { for (;;) { const job = (await service.call({ action: 'list' })).jobs.find(item => item.id === id); if (job.state !== 'running') return job; await new Promise(resolve => setTimeout(resolve, 5)); } };
  return { root, clock, lines, seen, service, ended, submit: (n = 1, extra = {}) => service.call({ action: 'submit', id: ID(n), name: '星图', task: 'MOCK-TASK 画一张星图', ...extra }) };
}
const until = signal => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

test('a piece from handing in to collecting: the executor gets the task and the named files only; the product waits until it is marked taken; nothing of the task is kept or logged', async t => {
  const f = setup(t, { run: async ({ workDir }) => {
    fs.mkdirSync(path.join(workDir, 'src')); fs.writeFileSync(path.join(workDir, 'src/main.py'), 'print(1)\n'); fs.writeFileSync(path.join(workDir, 'index.html'), '<p>MOCK-HTML');
    return { status: 'done', note: 'MOCK-NOTE', usage: { inputTokens: 120, outputTokens: 30, model: 'x' } };
  } });
  const { job } = await f.submit(1, { files: [{ path: '笔记/星光.md', text: '星光' }] });
  assert.deepEqual(job, { id: ID(1), name: '星图', state: 'running', at: NOW });
  const done = await f.ended(ID(1));
  assert.deepEqual([done.state, done.files, done.usage], ['done', 3, { inputTokens: 120, outputTokens: 30 }]);
  assert.deepEqual([Object.keys(f.seen[0]).sort(), f.seen[0].task, f.seen[0].had], [['had', 'signal', 'task', 'workDir'], 'MOCK-TASK 画一张星图', ['笔记']]);
  assert.equal(fs.existsSync(f.seen[0].workDir), false);
  for (let again = 0; again < 2; again++) {
    const { product } = await f.service.call({ action: 'collect', id: ID(1) });
    assert.deepEqual(product, { note: 'MOCK-NOTE', files: [{ path: 'index.html', text: '<p>MOCK-HTML' }, { path: 'src/main.py', text: 'print(1)\n' }, { path: '笔记/星光.md', text: '星光' }], skipped: [], more: 0, over: false });
  }
  assert.equal((await f.service.call({ action: 'collect', id: ID(1), taken: true })).job.taken, true);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'products')), []);
  await assert.rejects(f.service.call({ action: 'collect', id: ID(1) }), { code: 'WORKSHOP_REQUEST' });
  const kept = fs.readFileSync(path.join(f.root, 'jobs.json'), 'utf8');
  assert.doesNotMatch(kept + f.lines.join('\n'), /MOCK/); assert.doesNotMatch(f.lines.join('\n'), /星图/);
  assert.equal(fs.statSync(path.join(f.root, 'jobs.json')).mode & 0o777, 0o600);
});

test('one at a time, so many a Beijing day; what does not fit is refused and not counted; the same ID again gets the same piece', async t => {
  let release; const f = setup(t, { run: () => new Promise(resolve => { release = () => resolve({ status: 'done' }); }), limits: { perDay: 2, taskChars: 20, inputFiles: 1, inputBytes: 4 } });
  assert.deepEqual(await f.submit(1, { task: 'x'.repeat(21) }), { refused: 'task_too_long' });
  assert.deepEqual(await f.submit(1, { files: [{ path: 'a', text: '' }, { path: 'b', text: '' }] }), { refused: 'too_many_files' });
  assert.deepEqual(await f.submit(1, { files: [{ path: 'a', text: '五字节' }] }), { refused: 'files_too_big' });
  await f.submit(1, { task: 'a' });
  assert.deepEqual(await f.submit(2, { task: 'a' }), { refused: 'busy' });
  assert.equal((await f.submit(1, { task: 'a' })).job.state, 'running');
  release(); await f.ended(ID(1));
  await f.submit(2, { task: 'a' }); release(); await f.ended(ID(2));
  assert.deepEqual(await f.submit(3, { task: 'a' }), { refused: 'daily_limit' });
  assert.deepEqual(await f.service.call({ action: 'health' }), { running: false, today: 2, perDay: 2 });
  // 16:00 in Beijing: eight hours later it is the next day there.
  f.clock.now += 8 * 3600000;
  assert.equal((await f.submit(3, { task: 'a' })).job.state, 'running'); release(); await f.ended(ID(3));
  assert.deepEqual([...REFUSALS].sort(), ['busy', 'daily_limit', 'files_too_big', 'task_too_long', 'too_many_files']);
  for (const bad of [{ id: '../x-------' }, { name: 'a/b' }, { name: '..' }, { task: ' ' }, { files: [{ path: '../a', text: '' }] }, { files: [{ path: '/etc/a', text: '' }] }, { files: [{ path: 'a', text: '', mode: 1 }] }, { files: [{ path: 'a', text: '' }, { path: 'a', text: '' }] }, { briefing: 'x' }])
    await assert.rejects(f.submit(9, bad), { code: 'WORKSHOP_REQUEST' }, JSON.stringify(bad));
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'work')), []);
});

test('stopped: by its time, by a cancel, by a work directory that grew too big; whatever the executor says then, the reason is why it was stopped, and nothing is taken out', async t => {
  const f = setup(t, { limits: { runMs: 30 }, run: async ({ signal, workDir }) => { fs.writeFileSync(path.join(workDir, 'half.txt'), 'x'); await until(signal).catch(() => {}); return { status: 'done' }; } });
  await f.submit(1);
  assert.deepEqual((({ state, code, files }) => [state, code, files])(await f.ended(ID(1))), ['failed', 'timeout', undefined]);
  const g = setup(t, { run: ({ signal }) => until(signal) });
  await g.submit(1);
  assert.equal((await g.service.call({ action: 'cancel', id: ID(1) })).job.code, 'cancelled');
  const h = setup(t, { limits: { watchMs: 5, workEntries: 3 }, run: async ({ signal, workDir }) => { for (const name of ['a', 'b', 'c', 'd']) fs.writeFileSync(path.join(workDir, name), ''); await until(signal); } });
  await h.submit(1);
  assert.equal((await h.ended(ID(1))).code, 'too_big');
  // An executor's own codes come through; any other word of its is `failed`.
  for (const [n, status] of [...FAILURES.slice(0, 5), 'MOCK 出错', undefined].entries()) {
    const one = setup(t, { run: async () => ({ status }) }); await one.submit(n);
    assert.equal((await one.ended(ID(n))).code, FAILURES.includes(status) ? status : 'failed');
  }
  const broken = setup(t, { run: async () => { throw new Error('MOCK-SECRET'); } }); await broken.submit(1);
  assert.equal((await broken.ended(ID(1))).code, 'failed'); assert.doesNotMatch(broken.lines.join(), /MOCK/);
});

test('a restart: what was being made is not made and is not started again; what was finished still waits; old ones go', async t => {
  const root = tempRoot(t), f = setup(t, { root, run: async ({ workDir }) => { fs.writeFileSync(path.join(workDir, 'a.txt'), 'x'); return { status: 'done' }; } });
  await f.submit(1); await f.ended(ID(1));
  // As a killed process leaves it.
  const file = path.join(root, 'jobs.json'), state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.jobs.push({ id: ID(2), name: '半件', state: 'running', at: NOW }); fs.writeFileSync(file, JSON.stringify(state));
  fs.mkdirSync(path.join(root, 'work', ID(2), 'sub'), { recursive: true }); fs.chmodSync(path.join(root, 'work', ID(2), 'sub'), 0);
  const g = setup(t, { root });
  assert.deepEqual((await g.service.call({ action: 'list' })).jobs.map(job => [job.id, job.state, job.code]), [[ID(1), 'done', undefined], [ID(2), 'failed', 'interrupted']]);
  assert.deepEqual([g.seen.length, fs.readdirSync(path.join(root, 'work'))], [0, []]);
  assert.equal((await g.service.call({ action: 'collect', id: ID(1) })).product.files.length, 1);
  g.clock.now = NOW + (WORKSHOP.keepDays + 1) * DAY; g.service.sweep();
  assert.deepEqual([(await g.service.call({ action: 'list' })).jobs, fs.readdirSync(path.join(root, 'products'))], [[], []]);
  // Stopping the service while one is being made says the same.
  const h = setup(t, { run: ({ signal }) => until(signal) }); await h.submit(1); await h.service.close();
  assert.equal((await h.service.call({ action: 'list' })).jobs[0].code, 'interrupted');
});

test('what is taken out: text files only; a link, a pipe and a binary are named and not followed; hidden names and installed packages are left; the bounds hold', async t => {
  const root = tempRoot(t), secret = path.join(root, 'secret.txt'); fs.writeFileSync(secret, 'MOCK-SECRET'); fs.mkdirSync(path.join(root, 'outside')); fs.writeFileSync(path.join(root, 'outside/in.txt'), 'MOCK-SECRET');
  const f = setup(t, { run: async ({ workDir }) => {
    const at = name => path.join(workDir, name);
    fs.writeFileSync(at('ok.md'), '好'); fs.symlinkSync(secret, at('link.txt')); fs.symlinkSync(path.join(root, 'outside'), at('dir')); execFileSync('mkfifo', [at('pipe')]);
    fs.writeFileSync(at('image.png'), Buffer.from([137, 80, 0, 1])); fs.writeFileSync(at('latin.txt'), Buffer.from([0xe9, 0x20])); fs.writeFileSync(at('big.txt'), 'x'.repeat(WORKSHOP.productFileBytes + 1));
    for (const dir of ['node_modules', '.git', '__pycache__', 'locked']) { fs.mkdirSync(at(dir)); fs.writeFileSync(at(`${dir}/x.txt`), 'x'); }
    fs.chmodSync(at('locked'), 0);
    return { status: 'done' };
  } });
  await f.submit(1); await f.ended(ID(1));
  const { product } = await f.service.call({ action: 'collect', id: ID(1) });
  assert.deepEqual(product.files.map(file => file.path), ['locked/x.txt', 'ok.md']);
  assert.deepEqual(product.skipped, [{ path: 'big.txt', why: 'big' }, { path: 'dir', why: 'link' }, { path: 'image.png', why: 'not_text' }, { path: 'latin.txt', why: 'not_text' }, { path: 'link.txt', why: 'link' }, { path: 'pipe', why: 'special' }]);
  assert.doesNotMatch(JSON.stringify(product), /MOCK-SECRET/);
  assert.equal(fs.readFileSync(secret, 'utf8'), 'MOCK-SECRET'); assert.ok(fs.existsSync(path.join(root, 'outside/in.txt')));
  const g = setup(t, { limits: { productFiles: 2, skippedNames: 1 }, run: async ({ workDir }) => { for (const name of ['1', '2', '3', '4']) fs.writeFileSync(path.join(workDir, name), name); return { status: 'done' }; } });
  await g.submit(1); await g.ended(ID(1));
  assert.deepEqual((({ files, skipped, more, over }) => [files.length, skipped, more, over])((await g.service.call({ action: 'collect', id: ID(1) })).product), [2, [{ path: '3', why: 'too_much' }], 1, true]);
});

test('the socket: its own token and nothing else opens it; private; a second service does not take it over; the client\'s answers', async t => {
  const f = setup(t), socketPath = path.join(f.root, 's.sock'), tokenFile = path.join(f.root, 'token');
  fs.writeFileSync(tokenFile, 'mock_'.repeat(8), { mode: 0o600 });
  const server = createWorkshopServer({ socketPath, tokenFile, service: f.service }); await server.start(); t.after(() => server.close());
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  await assert.rejects(createWorkshopServer({ socketPath, tokenFile, service: f.service }).start(), { code: 'WORKSHOP_ACTIVE' });
  const client = new WorkshopClient({ socketPath, tokenFile });
  assert.equal((await client.call({ action: 'health' })).running, false);
  assert.equal((await client.call({ action: 'submit', id: ID(1), name: 'a', task: 'b' })).job.state, 'running');
  await assert.rejects(client.call({ action: 'collect', id: 'unknown-job' }), { code: 'CONTENT_OPERATION_UNAVAILABLE' });
  const status = (headers, body = '{"action":"health"}', url = '/workshop') => new Promise((resolve, reject) => { const req = http.request({ socketPath, path: url, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(body); });
  const good = { authorization: 'Bearer ' + 'mock_'.repeat(8) };
  assert.deepEqual([await status({}), await status({ authorization: 'Bearer ' + 'x'.repeat(40) }), await status(good), await status(good, '[]'), await status(good, 'x'), await status(good, '{"action":"run"}'), await status(good, undefined, '/content')], [401, 401, 200, 400, 400, 400, 400]);
});

test('shared with the companion\'s account: only through a directory made for it, 2750 and nothing wider; the token is asked for all the same', async t => {
  const f = setup(t), dir = path.join(f.root, 'run'), socketPath = path.join(dir, 's.sock'), tokenFile = path.join(f.root, 'token');
  fs.writeFileSync(tokenFile, 'mock_'.repeat(8), { mode: 0o600 });
  const server = createWorkshopServer({ socketPath, tokenFile, service: f.service, shared: true });
  await assert.rejects(server.start(), { code: 'WORKSHOP_SOCKET_DIRECTORY' }); assert.equal(fs.existsSync(dir), false);
  fs.mkdirSync(dir);
  for (const mode of [0o700, 0o750, 0o2755, 0o2770]) { fs.chmodSync(dir, mode); await assert.rejects(server.start(), { code: 'WORKSHOP_SOCKET_DIRECTORY' }, mode.toString(8)); }
  fs.chmodSync(dir, 0o2750); await server.start(); t.after(() => server.close());
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o660); assert.equal(fs.statSync(socketPath).gid, fs.statSync(dir).gid);
  assert.equal((await new WorkshopClient({ socketPath, tokenFile }).call({ action: 'health' })).running, false);
  fs.writeFileSync(tokenFile, 'other'.repeat(8)); await assert.rejects(new WorkshopClient({ socketPath, tokenFile }).call({ action: 'health' }));
});

test('configuration: private files, closed shapes; no client file is no workshop; a real executor is refused without the sandbox', t => {
  const root = tempRoot(t), file = path.join(root, 'workshop.json'), put = (value, mode = 0o600) => { fs.rmSync(file, { force: true }); fs.writeFileSync(file, JSON.stringify(value), { mode }); };
  assert.equal(loadClientConfig(file), null);
  put({ socketPath: '/a/s', tokenFile: '/a/t' }); assert.deepEqual(loadClientConfig(file), { socketPath: '/a/s', tokenFile: '/a/t' });
  put({ socketPath: '/a/s', tokenFile: '/a/t' }, 0o644); assert.throws(() => loadClientConfig(file), { code: 'WORKSHOP_CONFIG' });
  put({ socketPath: 'a', tokenFile: '/a/t' }); assert.throws(() => loadClientConfig(file), { code: 'WORKSHOP_CONFIG' });
  const base = { socketPath: '/a/s', tokenFile: '/a/t', root: '/a/r', executor: { kind: 'pi', modules: '/m', agentDir: '/g', provider: 'mock', model: 'mock-1' } };
  put(base); assert.deepEqual(loadServiceConfig(file), base);
  validServiceConfig({ ...base, egress: { upstream: { host: '127.0.0.1', port: 7890 }, suffixes: ['github.com'] }, shared: true });
  for (const bad of [{ ...base, extra: 1 }, { ...base, shared: 1 }, { ...base, root: 'r' }, { ...base, executor: 'pi' }, { ...base, egress: { suffixes: [] } }, { ...base, egress: { upstream: { host: 'a b', port: 1 }, suffixes: [] } }, { ...base, egress: { upstream: { host: 'a', port: 1 }, suffixes: ['*.x'] } }]) assert.throws(() => validServiceConfig(bad), { code: 'WORKSHOP_CONFIG' }, JSON.stringify(bad));
  assert.throws(() => createExecutor({ kind: 'fake' }, { runRoot: root }), { code: 'WORKSHOP_CONFIG' });
  if (!fs.existsSync('/usr/bin/bwrap')) assert.throws(() => createExecutor(base.executor, { runRoot: path.join(root, 'run') }), { code: 'WORKSHOP_SANDBOX_REQUIRED' });
});
