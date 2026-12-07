import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createModelGateway } from '../../model-gateway/server.mjs';
import { AuthorityClient } from '../../authority/src/client.js';
import { SessionStore } from './sessions.js';
import { createGatewayStream } from './model.js';
import { createConversationExecutor } from './agent.js';
import { tempRoot, tokenFile, fakeAuthority, reply, toolCall } from './fixtures.js';

const sha = value => createHash('sha256').update(value).digest('hex');

// The real gateway (fake upstream fetch, no provider): pi-ai's request must pass
// the gateway's validation, and reasoning_content must survive the round trip.
test('through the real model gateway: thinking is on with the switch and reasoning_content is replayed upstream', async t => {
  const root = tempRoot(t);
  const authority = await fakeAuthority(t, root);
  authority.state.chatThinking = true;
  const inference = tokenFile(root, 'inference.token'), operator = 'operator-token-for-test-only-0000000000';
  const upstream = [], script = [toolCall('companion_scope', { action: 'evidence' }, 'R1-upstream'), reply('好的', 'R2')];
  const gateway = createModelGateway({
    settingsFile: path.join(root, 'model/settings.json'), usageFile: path.join(root, 'model/usage.json'),
    inferenceSocket: path.join(root, 'model/infer.sock'), controlSocket: path.join(root, 'model/control.sock'),
    inferenceTokenHash: sha(inference.token), operatorTokenHash: sha(operator), worldStatus: async () => ({ paused: authority.state.paused }),
    fetchImpl: async (url, options) => { upstream.push(JSON.parse(options.body)); return new Response(script.shift().map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n'); },
  });
  fs.mkdirSync(path.join(root, 'model'), { mode: 0o700 });
  await gateway.start(); t.after(() => gateway.close());
  authority.state.paused = true;
  const configured = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: 'deepseek-flash', apiKey: 'synthetic-key-not-a-real-secret' });
    const req = http.request({ socketPath: path.join(root, 'model/control.sock'), path: '/model', method: 'POST', headers: { authorization: 'Bearer ' + operator, 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end(body);
  });
  assert.equal(configured, 200);
  authority.state.paused = false;
  const { model, streamFn } = createGatewayStream({ socketPath: path.join(root, 'model/infer.sock'), tokenFile: inference.file });
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), store: new SessionStore(path.join(root, 'sessions')), model, streamFn });
  const text = await executor.execute({ scope: { streamId: 'qq:1:private:2', memoryEpoch: 0 }, requestId: 'r-1', input: { text: '你好', evidence: [{ ref: 'obs', eventId: 'e', role: 'user' }] }, timeoutMs: 10000 });
  assert.equal(text, '好的');
  assert.equal(upstream.length, 2);
  for (const body of upstream) {
    assert.equal(body.model, 'deepseek-flash'); assert.deepEqual(body.thinking, { type: 'enabled' }); assert.equal(body.reasoning_effort, 'high');
    assert.ok(body.max_tokens <= 4096);
  }
  const assistant = upstream[1].messages.find(message => message.role === 'assistant');
  assert.equal(assistant.reasoning_content, 'R1-upstream');
  assert.equal(assistant.tool_calls[0].id, 'call_1');
  assert.equal(upstream[1].messages.find(message => message.role === 'tool').tool_call_id, 'call_1');
  // A paused world fails at the Authority context step; nothing reaches the provider.
  authority.state.paused = true;
  await assert.rejects(executor.execute({ scope: { streamId: 'qq:1:private:2', memoryEpoch: 0 }, requestId: 'r-2', input: { text: '在吗' }, timeoutMs: 10000 }), { code: 'WORLD_PAUSED' });
  assert.equal(upstream.length, 2);
});

// Thinking on and off in one conversation, through the real gateway: runs that thought (with a tool step), runs
// that did not, a run she starts herself and a poke. Every request passes the gateway; the reasoning is replayed only
// inside the run that produced it; nothing of it is stored in the session file.
test('through the real model gateway: a history of runs with and without thinking replays; thinking follows each run; no reasoning is stored', async t => {
  const root = tempRoot(t);
  const authority = await fakeAuthority(t, root);
  const inference = tokenFile(root, 'inference.token'), operator = 'operator-token-for-test-only-0000000000';
  const MARK = 'MOCK-THINKING-MARK-c41e';
  const upstream = [], script = [
    toolCall('companion_scope', { action: 'evidence' }, `${MARK}-1`), reply('一号', `${MARK}-2`),
    reply('二号'), reply('三号', `${MARK}-3`), reply('四号'), reply('五号', `${MARK}-4`)];
  const gateway = createModelGateway({
    settingsFile: path.join(root, 'model/settings.json'), usageFile: path.join(root, 'model/usage.json'),
    inferenceSocket: path.join(root, 'model/infer.sock'), controlSocket: path.join(root, 'model/control.sock'),
    inferenceTokenHash: sha(inference.token), operatorTokenHash: sha(operator), worldStatus: async () => ({ paused: authority.state.paused }),
    fetchImpl: async (url, options) => { upstream.push({ body: JSON.parse(options.body) }); return new Response(script.shift().map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n'); },
  });
  fs.mkdirSync(path.join(root, 'model'), { mode: 0o700 });
  await gateway.start(); t.after(() => gateway.close());
  authority.state.paused = true;
  const configured = await new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, 'model/control.sock'), path: '/model', method: 'POST', headers: { authorization: 'Bearer ' + operator, 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end(JSON.stringify({ model: 'deepseek-flash', apiKey: 'synthetic-key-not-a-real-secret' }));
  });
  assert.equal(configured, 200);
  authority.state.paused = false;
  const { model, streamFn } = createGatewayStream({ socketPath: path.join(root, 'model/infer.sock'), tokenFile: inference.file });
  const sessions = path.join(root, 'sessions');
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), store: new SessionStore(sessions), model, streamFn });
  const scope = { streamId: 'qq:1:private:2', memoryEpoch: 0 }, evidence = [{ ref: 'obs', eventId: 'e', role: 'user' }];
  const run = (requestId, input) => executor.execute({ scope, requestId, input, timeoutMs: 10000 });
  authority.state.chatThinking = true;
  assert.equal(await run('r-1', { text: '帮我记一下', evidence }), '一号');
  authority.state.chatThinking = false;
  assert.equal(await run('r-2', { text: '在吗', evidence }), '二号');
  assert.equal(await run('r-3', { text: '[MOCK 事件]', initiated: true }), '三号');
  assert.equal(await run('r-4', { text: '[MOCK 戳一戳]', initiated: true, light: true }), '四号');
  authority.state.chatThinking = true;
  assert.equal(await run('r-5', { text: '还记得吗', evidence }), '五号');
  const thinking = upstream.map(({ body }) => body.thinking.type === 'disabled' ? 'off' : body.reasoning_effort);
  assert.deepEqual(thinking, ['high', 'high', 'off', 'high', 'off', 'high']);
  for (const { body } of upstream) {
    assert.equal(body.model, 'deepseek-flash');
    // Every earlier assistant message carries reasoning_content (pi-ai's DeepSeek rule), thinking on or off.
    for (const message of body.messages.filter(message => message.role === 'assistant')) assert.equal(typeof message.reasoning_content, 'string');
  }
  // Inside run 1 the tool step's reasoning is replayed to its own continuation; no later run sees any reasoning.
  assert.equal(upstream[1].body.messages.find(message => message.tool_calls).reasoning_content, `${MARK}-1`);
  for (const { body } of upstream.slice(2)) assert.doesNotMatch(JSON.stringify(body.messages), new RegExp(MARK));
  assert.deepEqual(upstream[5].body.messages.filter(message => message.role === 'assistant').map(message => message.content ?? null), [null, '一号', '二号', '三号', '四号']);
  // The session file has every reply and tool call, and none of the reasoning.
  const [file] = fs.readdirSync(sessions), stored = fs.readFileSync(path.join(sessions, file), 'utf8');
  for (const said of ['一号', '二号', '三号', '四号', '五号', 'companion_scope']) assert.ok(stored.includes(said), said);
  assert.doesNotMatch(stored, new RegExp(MARK));
  assert.doesNotMatch(stored, /"type":"thinking"/);
});

test('service entrypoint runs main() through a symlinked release directory', t => {
  const root = tempRoot(t);
  const project = fileURLToPath(new URL('../../', import.meta.url));
  fs.symlinkSync(project, path.join(root, 'current'));
  const result = spawnSync(process.execPath, [path.join(root, 'current/capabilities/conversation/main.mjs'), '--config', path.join(root, 'missing.json')], { encoding: 'utf8', timeout: 15000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Conversation executor could not start/);
});

test('with --idle-without-config and no configuration file the executor stays up idle and stops cleanly; a bad file still fails', async t => {
  const root = tempRoot(t);
  const main = fileURLToPath(new URL('./main.mjs', import.meta.url));
  const child = spawn(process.execPath, [main, '--config', path.join(root, 'missing.json'), '--idle-without-config'], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  for (let i = 0; i < 200 && !stderr.includes('idle'); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(stderr, /not configured yet .*idle until restarted/);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(child.exitCode, null);
  child.kill('SIGTERM');
  assert.equal(await new Promise(resolve => child.once('exit', code => resolve(code))), 0);
  fs.writeFileSync(path.join(root, 'bad.json'), '{}', { mode: 0o600 });
  const bad = spawnSync(process.execPath, [main, '--config', path.join(root, 'bad.json'), '--idle-without-config'], { encoding: 'utf8', timeout: 15000 });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /could not start/);
});

test('a gateway refusal at the daily cap surfaces as BUDGET_EXHAUSTED without any provider call', async t => {
  const root = tempRoot(t);
  const authority = await fakeAuthority(t, root);
  const inference = tokenFile(root, 'inference.token'), operator = 'operator-token-for-test-only-0000000000';
  let upstream = 0;
  const now = Date.parse('2026-11-09T02:00:00Z');
  fs.mkdirSync(path.join(root, 'model'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'model/settings.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'synthetic-key-not-a-real-secret' }), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'model/spend.json'), JSON.stringify({ schema: 1, day: '2026-11-09', spentMicros: 5000000, reservedMicros: 0, byTier: {}, calls: 1, unreported: 0 }), { mode: 0o600 });
  const gateway = createModelGateway({
    settingsFile: path.join(root, 'model/settings.json'), inferenceSocket: path.join(root, 'model/infer.sock'), controlSocket: path.join(root, 'model/control.sock'),
    inferenceTokenHash: sha(inference.token), operatorTokenHash: sha(operator), worldStatus: async () => ({ paused: false }), clock: () => now,
    fetchImpl: async () => { upstream++; return new Response('data: [DONE]\n\n'); },
  });
  await gateway.start(); t.after(() => gateway.close());
  const { model, streamFn } = createGatewayStream({ socketPath: path.join(root, 'model/infer.sock'), tokenFile: inference.file });
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), store: new SessionStore(path.join(root, 'sessions')), model, streamFn });
  await assert.rejects(executor.execute({ scope: { streamId: 'qq:1:private:2', memoryEpoch: 0 }, requestId: 'r-1', input: { text: '你好' }, timeoutMs: 10000 }), { code: 'BUDGET_EXHAUSTED' });
  assert.equal(upstream, 0);
});

test('through the real model gateway: an initiated run is proactive spend, still run below the cap (old tiers gone) and refused with no provider call once the cap is used up, like a reply and a poke', async t => {
  const root = tempRoot(t);
  const authority = await fakeAuthority(t, root);
  const inference = tokenFile(root, 'inference.token'), operator = 'operator-token-for-test-only-0000000000';
  let upstream = 0;
  fs.mkdirSync(path.join(root, 'model'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'model/settings.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'synthetic-key-not-a-real-secret' }), { mode: 0o600 });
  // Each answer reports a large usage, so that a cap of at least ¥0.01 can be set at a chosen share of the day's spend.
  const answer = () => { const chunks = reply('好的'); chunks.at(-1).usage = { prompt_tokens: 100000, completion_tokens: 1000, total_tokens: 101000 }; return chunks; };
  const gateway = createModelGateway({
    settingsFile: path.join(root, 'model/settings.json'), inferenceSocket: path.join(root, 'model/infer.sock'), controlSocket: path.join(root, 'model/control.sock'),
    inferenceTokenHash: sha(inference.token), operatorTokenHash: sha(operator), worldStatus: async () => ({ paused: false }),
    fetchImpl: async () => { upstream++; return new Response(answer().map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n'); },
  });
  await gateway.start(); t.after(() => gateway.close());
  const control = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, 'model/control.sock'), path: route, method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + operator, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve(JSON.parse(raw).value)); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const { model, streamFn } = createGatewayStream({ socketPath: path.join(root, 'model/infer.sock'), tokenFile: inference.file });
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), store: new SessionStore(path.join(root, 'sessions')), model, streamFn });
  const run = (requestId, input) => executor.execute({ scope: { streamId: 'qq:1:private:2', memoryEpoch: 0 }, requestId, input, timeoutMs: 10000 });
  assert.equal(await run('qq:init:1', { text: 'MOCK-EVENT', initiated: true }), '好的');
  let spend = await control('/spend');
  assert.ok(spend.byTier.proactive > 0);
  assert.deepEqual([spend.byTier.conversation, upstream], [0, 1]);
  // At 70% and at 90% of the cap (past the old reduced and restricted tiers) a run she starts still goes out.
  for (const [share, requestId] of [[0.7, 'qq:init:2'], [0.9, 'qq:init:3']]) {
    await control('/spend/settings', { dailyCapYuan: Math.round(spend.spentYuan / share * 1e6) / 1e6 });
    const status = await control('/spend');
    assert.ok(status.tier === 'normal' && status.percent >= 60 && status.percent < 100, `${status.percent}`);
    assert.equal(await run(requestId, { text: 'MOCK-EVENT', initiated: true, ...(requestId === 'qq:init:3' ? { light: true } : {}) }), '好的');
    spend = await control('/spend');
  }
  assert.equal(upstream, 3);
  // A poke is the person's doing: counted as ordinary chat.
  await control('/spend/settings', { dailyCapYuan: 1000 });
  assert.equal(await run('qq:poke:1', { text: 'MOCK-EVENT 戳一戳', initiated: true, light: true, poke: true }), '好的');
  spend = await control('/spend');
  assert.ok(spend.byTier.conversation > 0);
  // The cap used up: a run she starts, a poke and a reply are all refused before the provider is asked.
  await control('/spend/settings', { dailyCapYuan: Math.max(0.01, Math.floor(spend.spentYuan * 1e6) / 1e6) });
  assert.equal((await control('/spend')).tier, 'exhausted');
  await assert.rejects(run('qq:init:4', { text: 'MOCK-EVENT', initiated: true }), { code: 'BUDGET_EXHAUSTED' });
  await assert.rejects(run('qq:poke:2', { text: 'MOCK-EVENT 戳一戳', initiated: true, light: true, poke: true }), { code: 'BUDGET_EXHAUSTED' });
  await assert.rejects(run('r-1', { text: '你好' }), { code: 'BUDGET_EXHAUSTED' });
  assert.equal(upstream, 4);
});

test('a person\'s spend tag goes with ordinary chat and a poke as a header and nowhere else (it only counts their use)', async t => {
  const root = tempRoot(t);
  const authority = await fakeAuthority(t, root);
  const tag = 'MOCK-TAG-0123456789-ab';
  authority.state.spendTag = tag;
  const inference = tokenFile(root, 'inference.token'), sent = [];
  const answer = () => new Response(reply('好的').map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  const socketPath = path.join(root, 'infer.sock');
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => { sent.push({ person: req.headers['x-companion-person'], body: raw }); const response = answer(); res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(await response.text()); });
  });
  await new Promise(resolve => server.listen(socketPath, resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const { model, streamFn } = createGatewayStream({ socketPath, tokenFile: inference.file });
  const sessions = path.join(root, 'sessions'), logged = [];
  const executor = createConversationExecutor({ authority: new AuthorityClient(authority.config), store: new SessionStore(sessions), model, streamFn, log: line => logged.push(line) });
  const run = (requestId, input) => executor.execute({ scope: { streamId: 'qq:1:private:2', memoryEpoch: 0 }, requestId, input, timeoutMs: 10000 });
  await run('r-1', { text: '你好' });
  await run('qq:poke:1', { text: 'MOCK-EVENT 戳一戳', initiated: true, light: true, poke: true });
  await run('qq:init:1', { text: 'MOCK-EVENT', initiated: true });
  await run('qq:init:2', { text: 'MOCK-EVENT', initiated: true, light: true });
  assert.deepEqual(sent.map(item => item.person), [tag, tag, undefined, undefined]);
  for (const item of sent) assert.doesNotMatch(item.body, new RegExp(tag));
  for (const file of fs.readdirSync(sessions)) assert.doesNotMatch(fs.readFileSync(path.join(sessions, file), 'utf8'), new RegExp(tag));
  // Something that is not a tag is not passed on.
  authority.state.spendTag = 'person:qq:2';
  await run('r-2', { text: '在吗' });
  assert.equal(sent.at(-1).person, undefined);
  assert.doesNotMatch(logged.join('\n'), new RegExp(tag));
});
