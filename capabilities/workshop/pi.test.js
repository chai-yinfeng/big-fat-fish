// The Pi executor against a pretend model (a local endpoint of the same shape; no login, no real model). The agent's
// package is not of this repository: npm --prefix deploy/authority/workshop-runtime ci --ignore-scripts; without it these
// are skipped. Where there is no bubblewrap a stand-in runs the same command lines without holding anything back, so
// what is tried there is the way through, not the sandbox (sandbox.test.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPiExecutor, failureOf, runnerEnv } from './executors/pi.js';
import { sandboxReady } from './sandbox.js';

const modules = fileURLToPath(new URL('../../deploy/authority/workshop-runtime/node_modules', import.meta.url));
const needs = fs.existsSync(path.join(modules, '@earendil-works/pi-coding-agent')) ? {} : { skip: 'the agent is not installed (deploy/authority/workshop-runtime)' };

const STAND_IN = `#!${process.execPath}
const { spawnSync } = require('node:child_process'), fs = require('node:fs');
const args = process.argv.slice(2), end = args.indexOf('--'), env = {}, map = [];
for (let i = 0; i < end; i++) { if (args[i] === '--setenv') env[args[i + 1]] = args[i + 2]; if (args[i] === '--bind' || args[i] === '--ro-bind' && /^\\/(opt|run)\\//.test(args[i + 2])) map.push([args[i + 2], args[i + 1]]); }
const out = value => { for (const [inside, outside] of map) if (value === inside || value.startsWith(inside + '/')) return outside + value.slice(inside.length); return value; };
const inner = args.slice(end + 1), argv = inner.slice(inner.indexOf('--') + 1).map(out), cwd = map.find(item => item[0] === '/work')[1];
if (!args.includes('--unshare-net')) process.exit(99);
const done = spawnSync(argv[0].startsWith('/usr/bin/') ? argv[0].slice(9) : argv[0], argv.slice(1).map(item => item.startsWith('/usr/bin/') ? item.slice(9) : item), { cwd, env: { ...env, HOME: cwd }, stdio: 'inherit' });
process.exit(done.status ?? 1);
`;
async function setup(t, script, extra = {}, model = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-'))), agentDir = path.join(root, 'agent'), workDir = path.join(root, 'work'), bodies = [], headers = [];
  fs.mkdirSync(agentDir); fs.mkdirSync(workDir);
  const server = http.createServer((req, res) => {
    let text = ''; req.on('data', chunk => { text += chunk; }); req.on('end', () => {
      bodies.push(JSON.parse(text)); headers.push(req.headers);
      const step = script[Math.min(bodies.length, script.length) - 1];
      if (step.status) { res.writeHead(step.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: step.error })); return; }
      if (step.hang) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish = null, usage) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'mock-1', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
      if (step.call) send({ role: 'assistant', tool_calls: [{ index: 0, id: 'c' + bodies.length, type: 'function', function: { name: step.call[0], arguments: JSON.stringify(step.call[1]) } }] }); else send({ role: 'assistant', content: step.text });
      send({}, step.call ? 'tool_calls' : 'stop', { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { mock: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'MOCK-LOGIN', models: [{ id: 'mock-1', ...model }] } } }));
  let sandbox = null;
  if (!sandboxReady()) { const bwrap = path.join(root, 'bwrap'); fs.writeFileSync(bwrap, STAND_IN, { mode: 0o755 }); sandbox = { bwrap }; }
  const executor = createPiExecutor({ kind: 'pi', modules, agentDir, provider: 'mock', model: 'mock-1', thinking: 'off', ...extra }, { runRoot: path.join(root, 'run'), sandbox });
  return { root, workDir, bodies, headers, executor, run: (signal = new AbortController().signal) => executor.run({ task: 'MOCK-TASK', workDir, signal }) };
}
const resultOf = body => { const message = body.messages.findLast(item => item.role === 'tool'); return typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join(''); };

test('a piece: four tools and no more, each going through the sandbox; the note, the files and the tokens come back; nothing of the login is within the commands\' reach', needs, async t => {
  const f = await setup(t, [
    { call: ['write', { path: 'src/a.txt', content: 'one\n' }] },
    { call: ['edit', { path: 'src/a.txt', old: 'one', new: 'two' }] },
    { call: ['read', { path: 'src/a.txt' }] },
    { call: ['bash', { command: 'cat src/a.txt; env | sort; exit 4' }] },
    { call: ['read', { path: 'none.txt' }] },
    { text: 'MOCK 做好了' },
  ]);
  const { status, note, usage } = await f.run();
  assert.deepEqual([status, note, usage], ['done', 'MOCK 做好了', { inputTokens: 600, outputTokens: 60 }]);
  assert.equal(fs.readFileSync(path.join(f.workDir, 'src/a.txt'), 'utf8'), 'two\n');
  // Every request says who it is, and not that it is the package's own agent.
  assert.deepEqual([...new Set(f.headers.map(sent => sent['user-agent']))], ['companion-workshop']); assert.doesNotMatch(JSON.stringify(f.headers), /pi-coding-agent|pi\.dev|"pi["\/ ]/);
  const [first] = f.bodies;
  assert.deepEqual(first.tools.map(tool => tool.function.name).sort(), ['bash', 'edit', 'read', 'write']);
  assert.match(JSON.stringify(first.messages), /MOCK-TASK/); assert.doesNotMatch(JSON.stringify(first.messages), new RegExp(f.root));
  assert.match(resultOf(f.bodies[3]), /two/);
  const shell = resultOf(f.bodies[4]);
  assert.match(shell, /two/); assert.match(shell, /HTTPS_PROXY=http:\/\/127\.0\.0\.1:18080/); assert.match(shell, /code 4/); assert.doesNotMatch(shell, /PI_|MOCK-LOGIN|agent/);
  assert.doesNotMatch(resultOf(f.bodies[5]), /two/);
  // Nothing of the run is left, and no session was written beside the login.
  assert.deepEqual([fs.readdirSync(path.join(f.root, 'run')), fs.readdirSync(path.join(f.root, 'agent')).filter(name => /session/.test(name))], [[], []]);
});

test('why it was not made: a fixed code, from the provider\'s answer; a stop ends the agent and its commands at once', needs, async t => {
  assert.equal((await (await setup(t, [{ status: 429, error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }])).run()).status, 'quota');
  assert.equal((await (await setup(t, [{ status: 401, error: { message: 'Incorrect API key provided' } }])).run()).status, 'login');
  assert.equal((await (await setup(t, [{ text: 'x' }], { model: 'mock-2' })).run()).status, 'login');
  // Nobody logged in: found out at the first request.
  const none = await setup(t, [{ text: 'x' }]), models = path.join(none.root, 'agent/models.json');
  fs.writeFileSync(models, fs.readFileSync(models, 'utf8').replace('"apiKey":"MOCK-LOGIN",', '')); assert.deepEqual([(await none.run()).status, none.bodies.length], ['login', 0]);
  const f = await setup(t, [{ hang: true }]), controller = new AbortController(), run = f.run(controller.signal), from = Date.now();
  while (!f.bodies.length) await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort(Object.assign(new Error('x'), { code: 'timeout' }));
  await assert.rejects(run, { code: 'timeout' }); assert.ok(Date.now() - from < 20000);
});

test('most of its room used up: told once to bring what is there to an end, and it ends by itself', needs, async t => {
  const step = { call: ['bash', { command: 'true' }] }, f = await setup(t, [step, step, { text: 'MOCK 做好了' }], {}, { contextWindow: 140, maxTokens: 20 });
  assert.equal((await f.run()).status, 'done');
  assert.deepEqual(f.bodies.map(body => (JSON.stringify(body.messages).match(/The time for this piece is nearly used up/g) ?? []).length), [0, 1, 1]);
});

test('a request that fails for a passing reason is sent again from where the work was, three times in a row at most; an answer in between starts the count anew', needs, async t => {
  const down = { status: 503, error: { message: 'overloaded' } }, step = { call: ['write', { path: 'a.txt', content: 'one' }] };
  const f = await setup(t, [down, step, down, { text: 'MOCK 做好了' }]), done = await f.run();
  assert.deepEqual([done.status, done.note, done.usage, f.bodies.length], ['done', 'MOCK 做好了', { inputTokens: 200, outputTokens: 20 }, 4]);
  // The failed answer is not in what is sent again.
  assert.deepEqual(f.bodies[3].messages, f.bodies[2].messages);
  const g = await setup(t, [down]); assert.deepEqual([(await g.run()).status, g.bodies.length], ['unavailable', 4]);
});

test('codes and environment, without the agent', () => {
  for (const [text, code] of [['You have hit your ChatGPT usage limit (plus plan). Try again in ~90 min.', 'quota'], ['Provider is not configured: mock', 'login'], ['subscription_sharing_usage_limit_exceeded', 'quota'], ['No API key found for mock.\n\nUse /login', 'login'], ['OAuth token refresh failed', 'login'], ['fetch failed', 'unavailable'], ['503 Service Unavailable', 'unavailable'], ['something else', 'failed'], [undefined, 'failed']]) assert.equal(failureOf(text), code, text);
  process.env.MOCK_OUTER = 'x';
  const env = runnerEnv({ home: '/h', agentDir: '/g', proxy: { host: '127.0.0.1', port: 7890 } }); delete process.env.MOCK_OUTER;
  assert.deepEqual([env.MOCK_OUTER, env.HTTPS_PROXY, env.PI_CODING_AGENT_DIR, runnerEnv({ home: '/h', agentDir: '/g' }).HTTPS_PROXY], [undefined, 'http://127.0.0.1:7890', '/g', undefined]);
});
