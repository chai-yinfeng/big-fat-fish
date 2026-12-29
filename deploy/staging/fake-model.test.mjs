import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createModelGateway } from '../../model-gateway/server.mjs';
import { webPages } from '../../capabilities/media/service.js';
import { consolidationRows, diaryRows, openDiaryRows, reflectionRows, nightLines, DEFAULT_NIGHT, relationsRows, DEFAULT_DIARY, DEFAULT_DIGEST, planReply, renderReply, evidenceRef, createFakeUpstream, DEFAULT_REPLY, MOCK_LONG_PAGE, MOCK_SELF_QUERY } from './fake-model.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const system = 'persona';
test('scripted model: `delayMs` holds the answer of that rule back and is logged with when it was asked', async t => {
  const root = fs.mkdtempSync('/tmp/fmodel-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'script.json'), log = path.join(root, 'log.jsonl');
  fs.writeFileSync(script, JSON.stringify([{ match: '慢', reply: 'MOCK-慢', delayMs: 300 }, { match: '快', reply: 'MOCK-快', delayMs: 0 }]));
  const upstream = createFakeUpstream({ scriptFile: script, logFile: log });
  const ask = async text => { const started = Date.now(); await (await upstream('https://api.deepseek.com/chat/completions', { body: JSON.stringify({ stream: true, messages: [{ role: 'system', content: system }, { role: 'user', content: text }] }) })).text(); return Date.now() - started; };
  assert.ok(await ask('慢一点') >= 290);
  assert.ok(await ask('快一点') < 290);
  const entries = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(entries.map(entry => entry.delayMs), [300, undefined]);
  assert.ok(entries.every(entry => Number.isSafeInteger(entry.at)));
});
// The executor's request shape: the memory-hub note is the first text block of the newest user message.
const note = '<<<记忆中枢附注开始>>>\n[记忆中枢版本 revision=3; personaRevision=2]\n"MOCK 记忆"\n本轮可引用的聊天证据：[{"ref":"obs-1","eventId":"onebot:v11:message:1","role":"user"}]\n<<<记忆中枢附注结束>>>\n';
const user = text => ({ role: 'user', content: [{ type: 'text', text: note }, { type: 'text', text }] });
const tools = ['recall', 'remember'].map(name => ({ type: 'function', function: { name } }));
const rules = [
  { match: '记住', propose: { type: 'fact.report', payload: { key: '代号', value: '蓝鲸', quote: '我是蓝鲸' } }, reply: 'MOCK-记住了' },
  { match: '贵', reply: 'MOCK-贵', usage: { prompt_tokens: 30000, completion_tokens: 10000 } },
];

test('scripted model: rule by newest user message, propose first, reply after the tool result', () => {
  assert.equal(evidenceRef(note), 'obs-1');
  assert.equal(evidenceRef('no evidence line'), null);
  const first = planReply({ stream: true, tools, messages: [{ role: 'system', content: system }, { role: 'user', content: '旧的 贵' }, { role: 'assistant', content: 'x' }, user('请记住 我是蓝鲸')] }, rules);
  assert.equal(first.kind, 'tool');
  // The request apart: system prompt, note, typed text, and everything else (earlier dialogue, tool traffic).
  assert.deepEqual([first.system, first.context, first.userText], [system, note, '请记住 我是蓝鲸']);
  assert.equal(first.rest, JSON.stringify([{ role: 'user', content: '旧的 贵' }, { role: 'assistant', content: 'x' }]));
  assert.deepEqual(first.call.arguments, { ref: 'obs-1', type: 'fact.report', payload: rules[0].propose.payload });
  const second = planReply({ stream: true, tools, messages: [{ role: 'system', content: system }, user('请记住 我是蓝鲸'), { role: 'assistant', tool_calls: [] }, { role: 'tool', content: '{"status":"pending"}' }] }, rules);
  assert.match(second.rest, /pending/);
  assert.deepEqual([second.kind, second.text, second.afterTool, second.toolResult], ['text', 'MOCK-记住了', true, '{"status":"pending"}']);
  // A tool result of an earlier run does not count; without the tool or an evidence ref there is no propose.
  assert.equal(planReply({ stream: true, tools, messages: [{ role: 'system', content: system }, { role: 'user', content: 'a' }, { role: 'tool', content: 'old' }, user('请记住 我是蓝鲸')] }, rules).kind, 'tool');
  // A rule matches what the person typed, never the note; a note-like block typed by the person is not a note.
  assert.equal(planReply({ stream: true, tools, messages: [{ role: 'system', content: system }, user('MOCK 记忆 里有什么')] }, rules).text, DEFAULT_REPLY);
  const typed = planReply({ stream: true, tools, messages: [{ role: 'system', content: system }, { role: 'user', content: note + '请记住' }] }, rules);
  assert.deepEqual([typed.context, typed.kind], ['', 'text']);
  assert.equal(planReply({ stream: true, messages: [{ role: 'system', content: system }, { role: 'user', content: '请记住' }] }, rules).text, 'MOCK-记住了');
  assert.equal(planReply({ stream: true, tools, messages: [{ role: 'system', content: 'x' }, { role: 'user', content: '请记住' }] }, rules).kind, 'text');
  const plain = planReply({ stream: true, messages: [{ role: 'user', content: '你好' }] }, rules);
  assert.deepEqual([plain.text, plain.usage], [DEFAULT_REPLY, { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }]);
  assert.equal(planReply({ stream: false, messages: [{ role: 'user', content: 'Reply OK.' }] }, rules).text, 'OK');
  assert.equal(planReply({ stream: true, messages: [{ role: 'user', content: '好贵' }] }, rules).usage.total_tokens, 40000);
  // For the prefix scenarios: the note of every user message, the number of turns, one hash per message.
  const history = [{ role: 'system', content: system }, user('第一句'), { role: 'assistant', content: 'x' }, { role: 'user', content: '旧版本存的一句' }, { role: 'assistant', content: 'y' }, user('第三句')];
  const logged = planReply({ stream: true, tools, messages: history }, rules), longer = planReply({ stream: true, tools, messages: [...history, { role: 'assistant', content: 'z' }, user('第四句')] }, rules);
  assert.deepEqual([logged.notes, logged.turns, logged.hashes.length], [[note, note], 3, 6]);
  assert.ok(logged.hashes.every(hash => /^[a-f0-9]{16}$/.test(hash)) && new Set(logged.hashes).size === 6);
  assert.deepEqual(longer.hashes.slice(0, 6), logged.hashes);
  assert.notEqual(planReply({ stream: true, messages: [{ role: 'system', content: system + ' ' }, ...history.slice(1)] }, rules).hashes[0], logged.hashes[0]);
  const sse = renderReply(first).split('\n\n');
  assert.equal(JSON.parse(sse[0].slice(6)).choices[0].delta.tool_calls[0].function.name, 'remember');
  assert.equal(JSON.parse(sse[1].slice(6)).choices[0].finish_reason, 'tool_calls');
  assert.equal(sse[2], 'data: [DONE]');
});

test('scripted model: a consolidation request is answered by a `consolidate` rule, with refs taken from its rows', async () => {
  const { consolidationMessages, parseConsolidation } = await import('../../capabilities/memory/consolidation.js');
  const task = { taskId: 't', personaText: 'MOCK 人设', items: { facts: [], intents: [] }, knownKeys: [], lastDigest: '', observations: [
    { ref: 'o1', role: 'user', time: '2026-11-10 21:03', text: 'MOCK-甲 我的生日是MOCK-三月' }, { ref: 'o2', role: 'assistant', time: '2026-11-10 21:04', text: 'MOCK-REPLY 好' }] };
  const body = { stream: false, messages: consolidationMessages(task) };
  const scripted = [{ match: 'MOCK-甲', reply: 'MOCK-聊天回复' }, { match: 'MOCK-乙', consolidate: { summary: 'MOCK-别人的' } },
    { match: 'MOCK-甲', consolidate: { summary: 'MOCK-DIGEST 甲', feeling: 'MOCK-感受', facts: [{ key: '生日', value: 'MOCK-三月', quote: '我的生日是MOCK-三月' }, { key: '生日', value: 'MOCK-三月', quote: '我生日是MOCK-三月', in: 'MOCK-甲' }, { key: '话', value: 'MOCK-REPLY 好', quote: 'MOCK-REPLY 好' }, { key: '无', value: 'x', quote: '没有这句' }] } }];
  const plan = planReply(body, scripted);
  // What the worker makes of it: the refs point at the rows the script named; a quote found nowhere gets a ref outside the batch.
  assert.deepEqual(parseConsolidation(plan.text), { digest: { summary: 'MOCK-DIGEST 甲', feeling: 'MOCK-感受' }, intents: [], ops: [], portrait: [], facts: [
    { key: '生日', value: 'MOCK-三月', quote: '我的生日是MOCK-三月', ref: 'o1' }, { key: '生日', value: 'MOCK-三月', quote: '我生日是MOCK-三月', ref: 'o1' }, { key: '话', value: 'MOCK-REPLY 好', quote: 'MOCK-REPLY 好', ref: 'o2' }, { key: '无', value: 'x', quote: '没有这句', ref: 'o999' }] });
  // Logged apart from chats: no `userText` for the chat steps to match, the whole input under `maintenance`.
  assert.deepEqual([plan.consolidation, plan.userText, plan.stream, plan.maintenance], [true, '', false, body.messages[1].content]);
  assert.deepEqual(parseConsolidation(planReply(body, []).text), { digest: { summary: DEFAULT_DIGEST.summary, feeling: '' }, intents: [], ops: [], portrait: [], facts: [] });
  // A chat is never answered by a `consolidate` rule, and other non-streamed requests are not consolidations.
  assert.equal(planReply({ stream: true, messages: [{ role: 'user', content: 'MOCK-乙 在吗' }] }, scripted).text, DEFAULT_REPLY);
  assert.equal(planReply({ stream: true, messages: [{ role: 'user', content: 'MOCK-甲 在吗' }] }, scripted).text, 'MOCK-聊天回复');
  for (const content of ['Reply OK.', JSON.stringify({ persona: '', sources: [] }), JSON.stringify({ messages: [['o1', '对方']] })]) assert.deepEqual([consolidationRows({ stream: false }, content), planReply({ stream: false, messages: [{ role: 'user', content }] }, scripted).consolidation], [null, undefined]);
});

test('scripted model: a `consolidate` rule gives ops and portrait changes, "@text" resolved against the rows, the offered items and the portrait', async () => {
  const { consolidationMessages, parseConsolidation } = await import('../../capabilities/memory/consolidation.js');
  const task = { taskId: 't', personaText: '', knownKeys: [], knownIntents: [], lastDigest: '', items: { facts: [{ id: 'f1', key: '住处', value: 'MOCK-旧城' }, { id: 'f2', key: '宠物', value: 'MOCK-煤球' }], intents: [{ id: 'i1', text: 'MOCK-推荐书' }] },
    portrait: [{ id: 'p1', text: 'MOCK-画像 住在旧城。' }], observations: [{ ref: 'o1', role: 'user', time: '2026-11-10 21:03', text: 'MOCK-甲 我搬到MOCK-新城了' }] };
  const body = { stream: false, messages: consolidationMessages(task) };
  const scripted = [{ match: 'MOCK-甲', consolidate: { summary: 'MOCK-DIGEST', ops: [{ op: 'update', id: '@MOCK-旧城', value: 'MOCK-新城', ref: '@我搬到' }, { op: 'confirm', id: '@煤球', ref: 'o1' }, { op: 'settle', id: '@推荐书' }, { op: 'fade', id: '@没有这条' }],
    portrait: [{ op: 'update', id: '@住在旧城', text: 'MOCK-画像 住在新城。', from: ['@住处', 'd'] }, { op: 'remove', id: '@没有这句' }] } }];
  const answer = JSON.parse(planReply(body, scripted).text);
  assert.deepEqual(answer.ops, [{ op: 'update', id: 'f1', value: 'MOCK-新城', ref: 'o1' }, { op: 'confirm', id: 'f2', ref: 'o1' }, { op: 'settle', id: 'i1' }, { op: 'fade', id: 'x999' }]);
  assert.deepEqual(answer.portrait, [{ op: 'update', id: 'p1', text: 'MOCK-画像 住在新城。', from: ['f1', 'd'] }, { op: 'remove', id: 'x999' }]);
  // The worker drops what names nothing it was offered and hands the rest to Authority.
  const parsed = parseConsolidation(planReply(body, scripted).text);
  assert.deepEqual([parsed.ops.length, parsed.portrait.length], [3, 1]);
  // A rule without them answers as before.
  assert.deepEqual(Object.keys(JSON.parse(planReply(body, [{ match: 'MOCK-甲', consolidate: { summary: 'MOCK-DIGEST' } }]).text)), ['summary', 'feeling', 'facts']);
});

function post(socketPath, token, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method: body === undefined ? 'GET' : 'POST', agent: false, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, res => { let raw = ''; res.setEncoding('utf8'); res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, raw })); });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('the real gateway meters the scripted upstream: usage is charged, the cap refuses, requests are logged', async t => {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/fmod-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'model'), { mode: 0o700 });
  const script = path.join(root, 'script.json'), log = path.join(root, 'requests.jsonl'), inference = 'inference-token-for-test-only-0000000', operator = 'operator-token-for-test-only-0000000000';
  fs.writeFileSync(script, JSON.stringify(rules));
  const upstream = createFakeUpstream({ scriptFile: script, logFile: log });
  assert.equal((await upstream('https://api.deepseek.com/v1/tools/fetch', { body: '{}' })).status, 503);
  let paused = true;
  const gateway = createModelGateway({ settingsFile: path.join(root, 'model/settings.json'), inferenceSocket: path.join(root, 'model/infer.sock'), controlSocket: path.join(root, 'model/control.sock'), inferenceTokenHash: sha(inference), operatorTokenHash: sha(operator), worldStatus: async () => ({ paused }), fetchImpl: upstream });
  await gateway.start(); t.after(() => gateway.close());
  const control = path.join(root, 'model/control.sock'), infer = path.join(root, 'model/infer.sock');
  assert.equal((await post(control, operator, '/model', { model: 'deepseek-flash', apiKey: 'MOCK-KEY-not-a-real-key' })).status, 200);
  assert.equal(JSON.parse((await post(control, operator, '/model/test', {})).raw).value.ok, true);
  assert.equal((await post(control, operator, '/spend/settings', { dailyCapYuan: 0.01 })).status, 200);
  paused = false;
  const chat = text => post(infer, inference, '/v1/chat/completions', { model: 'deepseek', stream: true, messages: [{ role: 'system', content: system }, { role: 'user', content: text }] });
  const cheap = await chat('你好');
  assert.equal(cheap.status, 200);
  assert.match(cheap.raw, /MOCK-REPLY/);
  const spend = async () => JSON.parse((await post(control, operator, '/spend')).raw).value;
  assert.deepEqual([(await spend()).tier, (await spend()).unreportedUsage, (await spend()).calls], ['normal', 0, 1]);
  assert.match((await chat('这个好贵')).raw, /MOCK-贵/);
  assert.equal((await spend()).tier, 'exhausted');
  const refused = await chat('到顶以后');
  assert.equal(refused.status, 429);
  assert.equal(JSON.parse(refused.raw).error.code, 'BUDGET_EXHAUSTED');
  const entries = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(entries.map(entry => [entry.stream, entry.userText]), [[false, 'Reply OK.'], [true, '你好'], [true, '这个好贵']]);
  assert.ok(!fs.readFileSync(log, 'utf8').includes('MOCK-KEY'));
  // A web search through the gateway gets the fixed MOCK result, is charged per call and is logged with its query.
  assert.equal((await post(control, operator, '/spend/settings', { dailyCapYuan: 5 })).status, 200);
  const found = await post(infer, inference, '/v1/web/search', { query: 'MOCK-搜一下' });
  assert.deepEqual([found.status, JSON.parse(found.raw).value.results], [200, [{ title: 'MOCK-SEARCH-RESULT', url: 'https://example.com/mock', excerpt: 'MOCK-SEARCH-SNIPPET' }]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)), { at: JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)).at, stream: false, search: true, userText: 'MOCK-搜一下' });
  assert.equal((await spend()).byTier.web, 0.005);
});

test('the launcher refuses a data root outside companion-staging', () => {
  const launcher = fileURLToPath(new URL('./fake-model.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [launcher, '--release', '/tmp/r', '--config', '/home/companion/.local/share/companion-world-v1/operator/model-gateway.json', '--script', '/tmp/s.json', '--log', '/tmp/l.jsonl'], { encoding: 'utf8', timeout: 15000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing a path outside companion-staging/);
});

test('scripted model: `retry` answers the first tool result with a second remember call, then replies', () => {
  const retry = { type: 'fact.report', payload: { key: '代号', value: '蓝鲸', quote: '我是蓝鲸' } };
  const script = [{ match: '记住', propose: { type: 'fact.report', payload: { ...retry.payload, value: '蓝鲸队长' } }, retry, reply: 'MOCK-记住了' }];
  const turn = [{ role: 'system', content: system }, user('请记住 我是蓝鲸')], call = { role: 'assistant', tool_calls: [] }, result = text => ({ role: 'tool', content: text });
  assert.equal(planReply({ stream: true, tools, messages: turn }, script).call.arguments.payload.value, '蓝鲸队长');
  const second = planReply({ stream: true, tools, messages: [...turn, call, result('{"status":"rejected"}')] }, script);
  assert.deepEqual([second.kind, second.afterTool, second.toolResult], ['tool', true, '{"status":"rejected"}']);
  assert.deepEqual(second.call.arguments, { ref: 'obs-1', type: 'fact.report', payload: retry.payload });
  const third = planReply({ stream: true, tools, messages: [...turn, call, result('{"status":"rejected"}'), call, result('{"status":"accepted"}')] }, script);
  assert.deepEqual([third.kind, third.text, third.toolResult], ['text', 'MOCK-记住了', '{"status":"accepted"}']);
  // Without `retry` the first tool result is answered with the reply, as before.
  assert.equal(planReply({ stream: true, tools, messages: [...turn, call, result('{"status":"rejected"}')] }, rules).kind, 'text');
});

test('scripted model: `activity` is a companion_activity call with the scripted arguments, only when that tool is offered, then the reply', () => {
  const activity = { capability: 'video', action: 'watch', input: { url: 'https://video.mock.invalid/v/MOCK001' } };
  const script = [{ match: '看看这个', activity, reply: 'MOCK-我去看看' }], offered = [...tools, { type: 'function', function: { name: 'companion_activity' } }];
  const turn = [{ role: 'system', content: system }, user('看看这个 https://video.mock.invalid/v/MOCK001')];
  const first = planReply({ stream: true, tools: offered, messages: turn }, script);
  assert.deepEqual([first.kind, first.call], ['tool', { name: 'companion_activity', arguments: activity }]);
  assert.match(renderReply(first), /"name":"companion_activity","arguments":"\{\\"capability\\":\\"video\\"/);
  const second = planReply({ stream: true, tools: offered, messages: [...turn, { role: 'assistant', tool_calls: [] }, { role: 'tool', content: '{"status":"processing"}' }] }, script);
  assert.deepEqual([second.kind, second.text, second.toolResult], ['text', 'MOCK-我去看看', '{"status":"processing"}']);
  // A release whose executor does not offer the tool (or a request that is not a chat turn) just gets the reply.
  assert.deepEqual([planReply({ stream: true, tools, messages: turn }, script).kind, planReply({ stream: false, tools: offered, messages: turn }, script).kind], ['text', 'text']);
});

test('scripted model: `self` is a companion_self call with the scripted arguments, only in a request that offers that tool (her private wake-up), then the reply', () => {
  const self = { mood: 'MOCK 有点想找人说话', reach: [{ label: 'p-0a1b2c', reason: 'MOCK 想聊聊' }] }, script = [{ match: '私下时间', self, reply: '<休息>' }], own = [{ type: 'function', function: { name: 'companion_self' } }];
  const turn = [{ role: 'system', content: system }, user('[私下时间 · 这不是任何人发来的话] 现在是 MOCK')];
  const first = planReply({ stream: true, tools: own, messages: turn }, script);
  assert.deepEqual([first.kind, first.call], ['tool', { name: 'companion_self', arguments: self }]);
  const second = planReply({ stream: true, tools: own, messages: [...turn, { role: 'assistant', tool_calls: [] }, { role: 'tool', content: '{"mood":"记下了。"}' }] }, script);
  assert.deepEqual([second.kind, second.text, second.toolResult], ['text', '<休息>', '{"mood":"记下了。"}']);
  // A conversation with a person never offers the tool: the same words there just get the reply.
  assert.equal(planReply({ stream: true, tools, messages: turn }, script).kind, 'text');
});

test('scripted model: a rule with `propose` and `activity` proposes first, calls the activity after that result, then replies', () => {
  const activity = { capability: 'video', action: 'watch', input: { url: 'https://video.mock.invalid/v/MOCK001' } };
  const script = [{ match: '记住再看看', propose: { type: 'fact.report', payload: { key: '代号', value: '蓝鲸', quote: '我是蓝鲸' } }, activity, reply: 'MOCK-记下了，我去看看' }];
  const offered = [...tools, { type: 'function', function: { name: 'companion_activity' } }], turn = [{ role: 'system', content: system }, user('记住再看看：我是蓝鲸')];
  const result = content => [{ role: 'assistant', tool_calls: [] }, { role: 'tool', content }];
  const first = planReply({ stream: true, tools: offered, messages: turn }, script);
  assert.deepEqual([first.kind, first.call.name, first.call.arguments.type], ['tool', 'remember', 'fact.report']);
  const second = planReply({ stream: true, tools: offered, messages: [...turn, ...result('{"status":"accepted"}')] }, script);
  assert.deepEqual([second.kind, second.call], ['tool', { name: 'companion_activity', arguments: activity }]);
  const third = planReply({ stream: true, tools: offered, messages: [...turn, ...result('{"status":"accepted"}'), ...result('{"status":"processing"}')] }, script);
  assert.deepEqual([third.kind, third.text], ['text', 'MOCK-记下了，我去看看']);
  // Without the activity tool on offer the reply follows the propose result.
  assert.equal(planReply({ stream: true, tools, messages: [...turn, ...result('{"status":"accepted"}')] }, script).kind, 'text');
});

test('scripted model: `scope` is a recall call with the scripted words, then the reply', () => {
  const scope = { action: 'search', query: 'MOCK 仓鼠' };
  const script = [{ match: '查一查', scope, reply: 'MOCK-查到了' }];
  const turn = [{ role: 'system', content: system }, user('查一查')];
  const first = planReply({ stream: true, tools, messages: turn }, script);
  assert.deepEqual([first.kind, first.call], ['tool', { name: 'recall', arguments: { query: scope.query } }]);
  const second = planReply({ stream: true, tools, messages: [...turn, { role: 'assistant', tool_calls: [] }, { role: 'tool', content: '{"items":[]}' }] }, script);
  assert.deepEqual([second.kind, second.text, second.toolResult], ['text', 'MOCK-查到了', '{"items":[]}']);
});

test('scripted model: `propose` and `retry` are remember calls and `scope` a recall call', () => {
  const offered = [...tools, { type: 'function', function: { name: 'companion_activity' } }];
  const result = content => [{ role: 'assistant', tool_calls: [] }, { role: 'tool', content }];
  const propose = { type: 'experience.remember', payload: { summary: 'MOCK 笔记', quote: '我是蓝鲸' } }, retry = { type: 'fact.report', payload: { key: '代号', value: '蓝鲸', quote: '我是蓝鲸' } };
  const turn = [{ role: 'system', content: system }, user('记住 我是蓝鲸')];
  const once = [{ match: '记住', propose: retry, reply: 'MOCK-记住了' }], twice = [{ match: '记住', propose, retry, reply: 'MOCK-记住了' }];
  assert.deepEqual(planReply({ stream: true, tools: offered, messages: turn }, once).call, { name: 'remember', arguments: { ref: 'obs-1', ...retry } });
  assert.equal(planReply({ stream: true, tools: offered, messages: [...turn, ...result('{"status":"accepted"}')] }, once).text, 'MOCK-记住了');
  assert.deepEqual(planReply({ stream: true, tools: offered, messages: turn }, twice).call.arguments.type, 'experience.remember');
  assert.deepEqual(planReply({ stream: true, tools: offered, messages: [...turn, ...result('{"status":"rejected"}')] }, twice).call, { name: 'remember', arguments: { ref: 'obs-1', ...retry } });
  assert.equal(planReply({ stream: true, tools: offered, messages: [...turn, ...result('{"status":"rejected"}'), ...result('{"status":"accepted"}')] }, twice).text, 'MOCK-记住了');
  const look = scope => planReply({ stream: true, tools: offered, messages: [{ role: 'system', content: system }, user('查一查')] }, [{ match: '查一查', scope, reply: 'MOCK-查到了' }]).call;
  assert.deepEqual(look({ action: 'search', query: 'MOCK 仓鼠' }), { name: 'recall', arguments: { query: 'MOCK 仓鼠' } });
  assert.deepEqual(look({ action: 'read', id: 'mem-1' }), { name: 'recall', arguments: { id: 'mem-1' } });
  assert.deepEqual(look({ action: 'recall', from: '2027-01-01T00:00:00+08:00', to: '2027-01-02T00:00:00+08:00' }), { name: 'recall', arguments: { from: '2027-01-01T00:00:00+08:00', to: '2027-01-02T00:00:00+08:00' } });
});

test('scripted model: `maintain` is a remember call by the ID last given in the request, with a ref only where the turn has evidence', () => {
  const event = { role: 'user', content: [{ type: 'text', text: 'MOCK-EVENT 盯票价（target 是 "11111111-2222"，不用 ref）' }] }, script = [{ match: '盯票价', maintain: { op: 'update', progress: 'MOCK' }, reply: '<不说>' }, { match: '再看', maintain: { op: 'settle' } }];
  const plan = messages => planReply({ stream: true, tools, messages: [{ role: 'system', content: system }, ...messages] }, script);
  assert.deepEqual(plan([event]).call, { name: 'remember', arguments: { target: '11111111-2222', op: 'update', progress: 'MOCK' } });
  assert.equal(plan([event, { role: 'assistant', tool_calls: [] }, { role: 'tool', content: '{}' }]).text, '<不说>');
  assert.deepEqual(plan([event, user('再看')]).call.arguments, { ref: 'obs-1', target: '11111111-2222', op: 'settle' });
});

test('scripted model: `content` is a companion_content call with the scripted arguments, then the reply; the fake web has one long page', async () => {
  const content = { action: 'read', url: MOCK_LONG_PAGE.url, page: 2 };
  const script = [{ match: '读第二页', content, reply: 'MOCK-读完了' }], offered = [...tools, { type: 'function', function: { name: 'companion_content' } }];
  const turn = [{ role: 'system', content: system }, user('读第二页')];
  assert.deepEqual(planReply({ stream: true, tools: offered, messages: turn }, script).call, { name: 'companion_content', arguments: content });
  assert.equal(planReply({ stream: true, tools, messages: turn }, script).kind, 'text');
  assert.equal(planReply({ stream: true, tools: offered, messages: [...turn, { role: 'assistant', tool_calls: [] }, { role: 'tool', content: '{}' }] }, script).text, 'MOCK-读完了');
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/fmod-')), log = path.join(root, 'requests.jsonl');
  try {
    const upstream = createFakeUpstream({ scriptFile: path.join(root, 'none.json'), logFile: log });
    const page = await (await upstream('https://api.deepseek.com/v1/tools/fetch', { body: JSON.stringify({ url: MOCK_LONG_PAGE.url }) })).json();
    assert.deepEqual(page, { title: MOCK_LONG_PAGE.title, content: MOCK_LONG_PAGE.content });
    assert.ok(webPages(MOCK_LONG_PAGE.content).length === 2 && MOCK_LONG_PAGE.content.startsWith('MOCK-LONG-PAGE-HEAD') && MOCK_LONG_PAGE.content.endsWith('MOCK-LONG-PAGE-TAIL'));
    assert.equal((await upstream('https://api.deepseek.com/v1/tools/fetch', { body: JSON.stringify({ url: 'https://example.com/other' }) })).status, 503);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(line => { const { at, ...entry } = JSON.parse(line); return entry; }), [{ stream: false, fetch: true, userText: MOCK_LONG_PAGE.url }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scripted model: a diary request is answered by a `diary` rule with the refs of the rows that matched; nothing else is', async () => {
  const { diaryMessages, parseDiaries } = await import('../../capabilities/memory/diary.js');
  const task = { taskId: 't', day: '2026-11-18', personaText: 'MOCK 人设', own: {}, previous: [{ day: '2026-11-17', text: 'MOCK-甲 昨天的私密日记' }],
    digests: [{ ref: 'd1', person: 'p-aaaaaa', time: '21:03', summary: 'MOCK-甲 摘要' }, { ref: 'd2', person: 'p-bbbbbb', time: '21:09', summary: 'MOCK-别的 摘要', feeling: 'MOCK-甲 感受' }, { ref: 'd3', person: 'p-cccccc', time: '22:00', summary: 'MOCK-丙 摘要' }],
    notes: [{ ref: 'n1', kind: 'inner', text: 'MOCK-甲 内心话' }] };
  const body = { stream: false, messages: diaryMessages(task) };
  const scripted = [{ match: 'MOCK-甲', reply: 'MOCK-聊天回复' }, { match: 'MOCK-乙', diary: { private: 'MOCK-别人的' } }, { match: 'MOCK-甲', consolidate: { summary: 'MOCK-DIGEST' } },
    { match: 'MOCK-甲', diary: { private: 'MOCK-DIARY 私密甲' } }];
  const plan = planReply(body, scripted);
  // The rows that contain the rule's `match` (in any of their fields) are the ones "used"; an earlier diary is not a row.
  assert.deepEqual(parseDiaries(plan.text), { private: { text: 'MOCK-DIARY 私密甲' }, usedIds: ['d1', 'd2', 'n1'] });
  // Logged apart from chats and consolidation: no `userText`, the whole input under `maintenance`.
  assert.deepEqual([plan.diary, plan.consolidation, plan.userText, plan.stream, plan.maintenance], [true, undefined, '', false, body.messages[1].content]);
  // Without a rule: a plain valid diary that used every row.
  assert.deepEqual(parseDiaries(planReply(body, []).text), { private: { text: DEFAULT_DIARY.private }, usedIds: ['d1', 'd2', 'd3', 'n1'] });
  // A chat or a consolidation batch is never answered by a `diary` rule, and neither is a diary request.
  assert.equal(planReply({ stream: true, messages: [{ role: 'user', content: 'MOCK-乙 在吗' }] }, scripted).text, DEFAULT_REPLY);
  assert.equal(planReply({ stream: true, messages: [{ role: 'user', content: 'MOCK-甲 在吗' }] }, [scripted[3], scripted[0]]).text, 'MOCK-聊天回复');
  for (const content of ['Reply OK.', JSON.stringify({ persona: '', sources: [] }), JSON.stringify({ messages: [['o1', '对方', '21:03', 'x']] }), JSON.stringify({ day: '2026-11-18', digests: [] })]) assert.equal(diaryRows({ stream: false }, content), null, content);
  assert.equal(diaryRows({ stream: true }, body.messages[1].content), null);
  assert.equal(consolidationRows(body, body.messages[1].content), null);
  // Her own moods and essays of the day are rows too: a rule matching only an essay uses that essay alone,
  // and a plain diary uses none of them.
  const own = { moods: [{ ref: 'm1', time: '09:00', text: 'MOCK-心情 平静' }], essays: [{ ref: 'e1', time: '10:00', text: 'MOCK-随笔 想看看深海' }] };
  const mine = { stream: false, messages: diaryMessages({ ...task, own }) };
  assert.deepEqual(diaryRows(mine, mine.messages[1].content).map(row => row.ref), ['d1', 'd2', 'd3', 'n1', 'm1', 'e1']);
  assert.deepEqual(parseDiaries(planReply(mine, [{ match: '想看看深海', diary: { private: 'MOCK-DIARY 深海' } }]).text),
    { private: { text: 'MOCK-DIARY 深海' }, usedIds: ['e1'] });
  assert.deepEqual(parseDiaries(planReply(mine, []).text).usedIds, ['d1', 'd2', 'd3', 'n1']);
});

test('scripted model: an open diary request (one person\'s digests, no notes) is answered in `open` by a `diary` rule, and logged apart from the private diary', async () => {
  const { openDiaryMessages, diaryMessages, parseDiaries } = await import('../../capabilities/memory/diary.js');
  const task = { kind: 'open', taskId: 't', day: '2026-11-18', personaText: 'MOCK 人设', digests: [{ ref: 'd1', time: '21:03', summary: 'MOCK-甲 摘要' }, { ref: 'd2', time: '21:09', summary: 'MOCK-别的 摘要' }] };
  const body = { stream: false, messages: openDiaryMessages(task) };
  const scripted = [{ match: 'MOCK-甲', reply: 'MOCK-聊天回复' }, { match: 'MOCK-乙', diary: { private: 'MOCK-别人的', open: 'MOCK-别人的明面' } }, { match: 'MOCK-甲', diary: { private: 'MOCK-DIARY 私密甲', open: 'MOCK-OPEN 明面甲' } }];
  const plan = planReply(body, scripted);
  assert.deepEqual(parseDiaries(plan.text, 'open'), { open: { text: 'MOCK-OPEN 明面甲' }, usedIds: ['d1'] });
  assert.ok(!plan.text.includes('private'));
  assert.deepEqual([plan.openDiary, plan.diary, plan.consolidation, plan.userText, plan.stream, plan.maintenance], [true, undefined, undefined, '', false, body.messages[1].content]);
  // Without a rule, or with a rule that scripts no open text: a plain valid open diary.
  assert.deepEqual(parseDiaries(planReply(body, []).text, 'open'), { open: { text: DEFAULT_DIARY.open }, usedIds: ['d1', 'd2'] });
  assert.deepEqual(parseDiaries(planReply(body, [{ match: 'MOCK-甲', diary: { private: 'MOCK-只有私密' } }]).text, 'open'), { open: { text: DEFAULT_DIARY.open }, usedIds: ['d1'] });
  // A private diary request is not an open one, and the other way round; a chat is neither.
  const secret = { stream: false, messages: diaryMessages({ ...task, digests: task.digests.map(row => ({ ...row, person: 'p-aaaaaa' })), notes: [], previous: [], own: {} }) };
  assert.deepEqual([openDiaryRows(secret, secret.messages[1].content), diaryRows(body, body.messages[1].content), planReply(secret, scripted).diary, planReply(secret, scripted).openDiary], [null, null, true, undefined]);
  for (const content of ['Reply OK.', JSON.stringify({ persona: '', sources: [] }), JSON.stringify({ messages: [['o1', '对方', '21:03', 'x']] }), JSON.stringify({ day: '2026-11-18', digests: [] })]) assert.equal(openDiaryRows({ stream: false }, content), null, content);
  assert.equal(openDiaryRows({ stream: true }, body.messages[1].content), null);
});

test('scripted model: a reflection request is answered by a `reflection` rule, "@text" standing for the ref of the last row that holds the text; without a rule nothing is kept', async () => {
  const { reflectionMessages, parseReflection } = await import('../../capabilities/memory/reflection.js');
  const items = [{ ref: 'i1', kind: 'wonder', text: 'MOCK-好奇', ageDays: 1, refreshed: 0 }];
  const task = { taskId: 't', day: '2026-11-28', kind: 'own', persona: 'MOCK 人设', seen: [{ ref: 's1', kind: 'web', time: '11-27 19:00', title: 'MOCK-页面', note: 'MOCK-同一段' }, { ref: 's2', kind: 'web', time: '11-28 19:00', title: 'MOCK-页面甲', note: 'MOCK-同一段' }], items, doc: { text: '', locked: false } };
  const body = { stream: false, messages: reflectionMessages(task) };
  assert.deepEqual(reflectionRows(body, body.messages[1].content).map(row => row.ref), ['s1', 's2', 'i1']);
  // A person's part: its digests and items; it is no diary request of either kind.
  const chat = { stream: false, messages: reflectionMessages({ taskId: 't', day: '2026-11-28', kind: 'chat', persona: 'MOCK 人设', digests: [{ ref: 'd1', time: '11-28 19:00', text: 'MOCK-摘要' }], items }) }, content = chat.messages[1].content;
  assert.deepEqual([reflectionRows(chat, content).map(row => row.ref), diaryRows(chat, content), openDiaryRows(chat, content)], [['d1', 'i1'], null, null]);
  assert.equal(reflectionRows({ stream: true, messages: body.messages }, body.messages[1].content), null);
  assert.equal(diaryRows(body, body.messages[1].content), null);
  // Of several rows holding the text, the last one (the newest) is meant.
  const rules = [{ match: 'MOCK-页面甲', reply: 'MOCK-聊天回复' }, { match: 'MOCK-别的', reflection: { drop: ['i1'] } },
    { match: 'MOCK-页面甲', reflection: { add: [{ kind: 'wonder', text: 'MOCK-新的', from: ['@MOCK-同一段', 's1'] }], refresh: [{ ref: '@MOCK-好奇', from: ['@MOCK-页面甲'] }], drop: ['@MOCK-没有这行'], doc: { text: 'MOCK-文档' }, docFrom: ['@MOCK-好奇'] } }];
  const plan = planReply(body, rules);
  assert.deepEqual([plan.reflection, plan.diary, plan.userText, plan.stream, plan.maintenance], [true, undefined, '', false, body.messages[1].content]);
  assert.deepEqual(parseReflection(plan.text), { add: [{ kind: 'wonder', text: 'MOCK-新的', from: ['s2', 's1'] }], refresh: [{ ref: 'i1', from: ['s2'] }], drop: ['x999'], doc: { text: 'MOCK-文档' }, docFrom: ['i1'] });
  assert.deepEqual(parseReflection(planReply(body, [{ match: 'MOCK-页面甲', reply: 'MOCK-聊天回复' }]).text), {});
  // A rule with `reflection` answers no chat.
  assert.equal(planReply({ stream: true, messages: [{ role: 'user', content: 'MOCK-页面甲' }] }, rules.slice(1)).text, DEFAULT_REPLY);
});

test('scripted model: a night summary request is answered by a `night` rule whose match is in one of its lines, otherwise by the default; nothing else is', async () => {
  const { nightMessages, parseNight } = await import('../../capabilities/memory/night.js');
  const body = { stream: false, messages: nightMessages({ taskId: 't', lines: [{ text: 'MOCK-夜里一' }, { text: 'MOCK-夜里二' }] }) };
  assert.deepEqual(nightLines(body, body.messages[1].content), ['MOCK-夜里一', 'MOCK-夜里二']);
  assert.equal(nightLines({ stream: true, messages: body.messages }, body.messages[1].content), null);
  assert.deepEqual([reflectionRows(body, body.messages[1].content), diaryRows(body, body.messages[1].content), consolidationRows(body, body.messages[1].content)], [null, null, null]);
  const rules = [{ match: 'MOCK-夜里二', reply: 'MOCK-聊天回复' }, { match: 'MOCK-夜里二', night: { summary: 'MOCK-NIGHT 对方问了一件事' } }];
  const plan = planReply(body, rules);
  assert.deepEqual([plan.night, plan.userText, plan.stream, plan.maintenance, parseNight(plan.text)], [true, '', false, body.messages[1].content, 'MOCK-NIGHT 对方问了一件事']);
  assert.equal(parseNight(planReply(body, rules.slice(0, 1)).text), DEFAULT_NIGHT);
  assert.equal(planReply({ stream: true, messages: [{ role: 'user', content: 'MOCK-夜里二' }] }, rules.slice(1)).text, DEFAULT_REPLY);
});

test('scripted model: a relations request is answered by a `relations` rule, "@text" standing for the fact (or its person) that holds the text; without a rule no relation', async () => {
  const { relationsMessages, parseRelations } = await import('../../capabilities/memory/relations.js');
  const task = { taskId: 't', day: '2026-12-07', people: [{ ref: 'r1', facts: [{ ref: 'r1.f1', key: 'MOCK-儿子', value: 'MOCK-周屿' }, { ref: 'r1.f2', key: 'MOCK-名字', value: 'MOCK-林岚' }] }, { ref: 'r2', facts: [{ ref: 'r2.f1', key: 'MOCK-称呼', value: 'MOCK-周屿' }, { ref: 'r2.f2', key: 'MOCK-妈妈', value: 'MOCK-林岚' }] }], relations: [] };
  const body = { stream: false, messages: relationsMessages(task) };
  assert.deepEqual(relationsRows(body, body.messages[1].content).map(row => [row.person, row.ref]), [['r1', 'r1.f1'], ['r1', 'r1.f2'], ['r2', 'r2.f1'], ['r2', 'r2.f2']]);
  assert.equal(relationsRows({ stream: true, messages: body.messages }, body.messages[1].content), null);
  for (const other of [diaryRows, openDiaryRows, reflectionRows, consolidationRows]) assert.equal(other(body, body.messages[1].content), null);
  const rules = [{ match: 'MOCK-周屿', reply: 'MOCK-聊天回复' }, { match: 'MOCK-周屿', relations: { relations: [{ a: '@MOCK-儿子', b: '@MOCK-妈妈', relation: '妈妈', inverse: '儿子', aName: '@MOCK-名字', bName: '@MOCK-称呼', from: ['@MOCK-儿子', '@MOCK-妈妈', '@MOCK-没有这行'] }] } }];
  const plan = planReply(body, rules);
  assert.deepEqual([plan.relations, plan.userText, plan.stream, plan.maintenance], [true, '', false, body.messages[1].content]);
  assert.deepEqual(parseRelations(plan.text), { relations: [{ a: 'r1', b: 'r2', relation: '妈妈', inverse: '儿子', aName: 'r1.f2', bName: 'r2.f1', from: ['r1.f1', 'r2.f2', 'x999'] }], remove: [] });
  assert.deepEqual(parseRelations(planReply(body, rules.slice(0, 1)).text), { relations: [], remove: [] });
  // A rule with `relations` answers no chat.
  assert.equal(planReply({ stream: true, messages: [{ role: 'user', content: 'MOCK-周屿' }] }, rules.slice(1)).text, DEFAULT_REPLY);
});
test('scripted model: "@text" in a `pick` is the number of the video whose title holds it, as a tool result of this turn lists it', () => {
  const script = [{ match: '私下时间', self: [{ action: 'videos' }, { action: 'watch', pick: 'v7' }, { action: 'watch', pick: '@MOCK 乙' }, { action: 'watch', pick: '@没有的' }], reply: '<休息>' }], own = [{ type: 'function', function: { name: 'companion_self' } }];
  const listed = JSON.stringify({ status: 'done', videos: [{ pick: 'v1', title: 'MOCK 甲', minutes: 2 }, { pick: 'v2', title: 'MOCK 乙', minutes: 2 }] }), answers = [listed, '{"status":"failed"}', '{"status":"processing"}'];
  const plan = results => planReply({ stream: true, tools: own, messages: [{ role: 'system', content: system }, user('[私下时间 · 这不是任何人发来的话] MOCK'), ...answers.slice(0, results).flatMap(content => [{ role: 'assistant', tool_calls: [] }, { role: 'tool', content }])] }, script).call.arguments;
  assert.deepEqual([0, 1, 2, 3].map(plan), [{ action: 'videos' }, { action: 'watch', pick: 'v7' }, { action: 'watch', pick: 'v2' }, { action: 'watch', pick: '@没有的' }]);
});

test('scripted model: a list under `self` is one call of her own tools after another, each of the tool its arguments are of, then the reply; "@text" in an `about` is the ref of the briefing line holding it; a search marked for it also finds the one readable page', async t => {
  const calls = [{ action: 'search', query: 'MOCK-自查 星光', about: '@讲星光的文章' }, { action: 'read', url: MOCK_LONG_PAGE.url, about: '@不在简报里' }, { mood: 'MOCK 读完了' }, { reach: [{ label: 'p-0a1b2c', reason: 'MOCK', about: '@问问面试' }] }];
  const script = [{ match: '私下时间', self: calls, reply: '<休息>' }], own = [{ type: 'function', function: { name: 'companion_self' } }];
  const briefing = '[私下时间 · 这不是任何人发来的话] 现在是 MOCK\n最近在想的事（MOCK）：\n- [i1] MOCK 想多了解星星（好奇 · 来自你自己 · 0 天前）\n- [i2] MOCK 想找一篇讲星光的文章（想做的事 · 来自你自己 · 0 天前）\n[p-0a1b2c] MOCK\n  - [c3] （没定日子）"MOCK 问问面试"';
  const turn = [{ role: 'system', content: system }, user(briefing)], result = { role: 'tool', content: '{}' }, asked = { role: 'assistant', tool_calls: [] };
  const plan = results => planReply({ stream: true, tools: own, messages: [...turn, ...Array.from({ length: results }, () => [asked, result]).flat()] }, script);
  assert.deepEqual([plan(0).kind, plan(0).call.arguments], ['tool', { action: 'search', query: 'MOCK-自查 星光', about: 'i2' }]);
  assert.deepEqual(plan(1).call.arguments, { action: 'read', url: MOCK_LONG_PAGE.url, about: '@不在简报里' }, 'a text that is on no line stays as written (Authority refuses it)');
  assert.deepEqual(plan(2).call.arguments, { mood: 'MOCK 读完了' });
  assert.deepEqual(plan(3).call.arguments, { reach: [{ label: 'p-0a1b2c', reason: 'MOCK', about: 'c3' }] }, 'a line on a card as well');
  assert.deepEqual([plan(4).kind, plan(4).text], ['text', '<休息>']);
  assert.deepEqual([0, 1, 2, 3].map(n => plan(n).call.name), ['companion_content', 'companion_content', 'companion_self', 'companion_self']);
  const files = [{ action: 'list' }, { action: 'read', path: 'a.md' }, { action: 'write', path: 'a.md', text: 'x' }].map(self => planReply({ stream: true, tools: own, messages: turn }, [{ match: '私下时间', self }]).call.name);
  assert.deepEqual(files, Array(3).fill('companion_workspace'));
  // Without the tool on offer nothing is called, as with a single `self`.
  assert.equal(planReply({ stream: true, tools, messages: turn }, script).kind, 'text');
  const root = fs.mkdtempSync('/tmp/fmodel-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const upstream = createFakeUpstream({ scriptFile: path.join(root, 'script.json'), logFile: path.join(root, 'log.jsonl') });
  const search = async query => (await (await upstream('https://api.deepseek.com/v1/tools/search', { body: JSON.stringify({ query }) })).json()).results.map(row => row.url);
  assert.deepEqual([await search('MOCK-搜一下'), await search(`${MOCK_SELF_QUERY} 星光`)], [['https://example.com/mock'], ['https://example.com/mock', MOCK_LONG_PAGE.url]]);
});

test('a task\'s agent makes its calls one after another and then answers; an attached file is named by what the turn was told of it', () => {
  const rules = [{ match: 'MOCK-活', task: [['write', { path: 'deliver/a.txt', content: 'MOCK' }], ['bash', { command: 'ls' }]], reply: 'MOCK 好了' }, { match: 'MOCK-完', content: { action: 'attach', ref: '@a.txt' }, reply: 'MOCK 发你' }];
  const tools = names => names.map(name => ({ type: 'function', function: { name } })), result = { role: 'tool', content: 'MOCK' };
  const agent = answered => planReply({ stream: true, tools: tools(['bash', 'write']), messages: [{ role: 'user', content: 'MOCK-活' }, ...Array(answered).fill(result)] }, rules);
  assert.deepEqual([agent(0).call, agent(1).call.name, agent(2).text], [{ name: 'write', arguments: { path: 'deliver/a.txt', content: 'MOCK' } }, 'bash', 'MOCK 好了']);
  assert.equal(planReply({ stream: true, tools: tools(['companion_content']), messages: [{ role: 'user', content: 'MOCK-活' }] }, rules).text, 'MOCK 好了');
  const told = text => planReply({ stream: true, tools: tools(['companion_content']), messages: [{ role: 'user', content: text }] }, rules).call.arguments;
  assert.deepEqual([told('MOCK-完\n- b.txt（1 KB）：media:b\n- a.txt（1 KB）：media:a'), told('MOCK-完')], [{ action: 'attach', ref: 'media:a' }, { action: 'attach', ref: 'media:none' }]);
});
