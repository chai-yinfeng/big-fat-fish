import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createUsageLedger, DENIAL_REASONS } from './usage-ledger.mjs';
import { createModelGateway, INITIATED_HEADER, PERSON_HEADER, TASK_MAX_TOKENS } from './server.mjs';
import { CAPABILITIES, SPEND_CATEGORIES } from '../capabilities/providers/index.js';
import { capabilityGateway, meteredSpeech } from '../capabilities/media/client.js';

const operator = 'operator-test-token-with-no-real-credential', infer = 'inference-test-token-with-no-real-credential';
const hash = value => createHash('sha256').update(value).digest('hex');
async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fish-ledger-'));
  t.after(async () => { assert.equal(path.dirname(directory), os.tmpdir()); assert.match(path.basename(directory), /^fish-ledger-/); await fs.rm(directory, { recursive: true }); });
  return directory;
}
const rowsOf = status => Object.fromEntries(status.rows.map(row => [row.id, row]));
// A capability as a later step would declare it: local, reported by its own process.
const DEMO = { id: 'demo', title: 'MOCK 演示', meter: { kind: 'local', source: 'reported', unit: 'calls', units: ['videos'], spendCategory: null, perPerson: false } };

test('ledger: one row per declared capability; outcomes, denials by reason, units, cost and time add up and survive a restart', async t => {
  const directory = await temporary(t), counters = { vision: 3 };
  const open = async () => { const ledger = createUsageLedger({ directory, capabilities: CAPABILITIES, external: () => counters, clock: () => Date.parse('2026-11-12T04:00:00Z') }); await ledger.start(); return ledger; };
  let ledger = await open();
  let status = await ledger.status();
  assert.deepEqual([status.day, status.timezone, status.rows.map(row => row.id)], ['2026-11-12', 'Asia/Shanghai', ['chat', 'consolidation', 'vision', 'sticker', 'web', 'web-self', 'speech-tts', 'speech-asr', 'proactive', 'group-chat', 'video', 'video-note', 'video-frame', 'video-self', 'video-self-note', 'video-self-frame', 'file', 'workshop', 'task', 'task-look']]);
  assert.deepEqual(rowsOf(status).chat, { id: 'chat', title: '聊天', kind: 'paid', unit: 'requests', used: 0, calls: 0, ok: 0, failed: 0, denied: {}, units: {}, busyMs: 0, costYuan: 0, spendCategory: 'conversation' });
  await ledger.record('chat', { outcome: 'ok', busyMs: 1200, costMicros: 2500 });
  await ledger.record('chat', { outcome: 'failed', busyMs: 300 });
  await ledger.record('chat', { outcome: 'denied', reason: 'spend_tier' });
  await ledger.record('vision', { outcome: 'ok', busyMs: 900, costMicros: 10000 });
  await ledger.record('vision', { outcome: 'denied', reason: 'daily_limit' });
  await ledger.record('vision', { outcome: 'denied', reason: 'daily_limit' });
  await ledger.report({ capability: 'speech-tts', outcome: 'ok', busyMs: 4000, units: { chars: 18, audioSeconds: 3.4 } });
  await ledger.report({ capability: 'speech-tts', outcome: 'ok', busyMs: 2000, units: { chars: 7, audioSeconds: 1.3 } });
  await ledger.report({ capability: 'speech-asr', outcome: 'failed', busyMs: 500 });
  const expected = {
    chat: { used: 2, calls: 2, ok: 1, failed: 1, denied: { spend_tier: 1 }, units: {}, costYuan: 0.0025, busyMs: 1500 },
    // `used` is the legacy counter (capability-usage.json), not the ledger's own count.
    vision: { used: 3, calls: 1, ok: 1, failed: 0, denied: { daily_limit: 2 }, units: {}, costYuan: 0.01, busyMs: 900 },
    'speech-tts': { used: 2, calls: 2, ok: 2, failed: 0, denied: {}, units: { chars: 25, audioSeconds: 4.7 }, costYuan: 0, busyMs: 6000 },
    'speech-asr': { used: 1, calls: 1, ok: 0, failed: 1, denied: {}, units: {}, costYuan: 0, busyMs: 500 },
  };
  const check = async () => { const rows = rowsOf(await ledger.status()); for (const [id, row] of Object.entries(expected)) for (const [key, value] of Object.entries(row)) assert.deepEqual(rows[id][key], value, `${id}.${key}`); };
  await check();
  assert.equal((await fs.stat(path.join(directory, 'usage-ledger.json'))).mode & 0o777, 0o600);
  await ledger.close();
  ledger = await open();
  await check();
  await ledger.close();
});

test('ledger: what may be recorded is closed; a process can only report its own capability and never money', async t => {
  const ledger = createUsageLedger({ directory: await temporary(t), capabilities: CAPABILITIES }); await ledger.start(); t.after(() => ledger.close());
  const refused = promise => assert.rejects(promise, error => error.code === 'INVALID_REQUEST');
  await refused(ledger.record('unknown', { outcome: 'ok' }));
  await refused(ledger.record('chat', { outcome: 'done' }));
  await refused(ledger.record('chat', { outcome: 'denied', reason: 'because' }));
  await refused(ledger.record('chat', { outcome: 'ok', reason: 'paused' }));
  await refused(ledger.record('chat', { outcome: 'ok', busyMs: -1 }));
  await refused(ledger.record('speech-asr', { outcome: 'ok', units: { chars: 3 } }));
  await refused(ledger.record('speech-asr', { outcome: 'ok', units: { audioSeconds: '3' } }));
  // The reporting route: only capabilities whose own process reports them, no cost field, no other keys.
  for (const capability of ['chat', 'consolidation', 'vision', 'web', 'unknown']) await refused(ledger.report({ capability, outcome: 'ok' }));
  await refused(ledger.report({ capability: 'speech-tts', outcome: 'ok', costMicros: 5 }));
  await refused(ledger.report({ capability: 'speech-tts', outcome: 'ok', text: 'MOCK' }));
  await refused(ledger.reserve('vision'));
  for (const reason of DENIAL_REASONS) await ledger.report({ capability: 'speech-tts', outcome: 'denied', reason });
  const row = rowsOf(await ledger.status())['speech-tts'];
  assert.deepEqual([row.calls, Object.keys(row.denied).sort()], [0, [...DENIAL_REASONS].sort()]);
});

test('ledger: reserve counts a slot of a reported capability and never refuses, however many; nothing is left to set', async t => {
  const directory = await temporary(t);
  const ledger = createUsageLedger({ directory, capabilities: [...CAPABILITIES, DEMO] }); await ledger.start(); t.after(() => ledger.close());
  // Past what an older release allowed a day (demo 10, video 6): every slot is taken and counted.
  for (let n = 0; n < 12; n++) { await ledger.reserve('demo'); await ledger.reserve('video'); }
  const rows = rowsOf(await ledger.status());
  assert.deepEqual([rows.demo.denied, rows.video.denied, 'limit' in rows.demo, 'limitDefault' in rows.demo, 'stopTier' in rows.demo], [{}, {}, false, false, false]);
  assert.equal(typeof ledger.limit, 'undefined'); assert.equal(typeof ledger.setLimits, 'undefined');
  // An older release's limit file is neither read nor touched.
  await fs.writeFile(path.join(directory, 'usage-limits.json'), JSON.stringify({ schema: 1, limits: { demo: 1 } }), { mode: 0o600 });
  const again = createUsageLedger({ directory, capabilities: [...CAPABILITIES, DEMO] }); await again.start(); t.after(() => again.close());
  await again.reserve('demo');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'usage-limits.json'), 'utf8')), { schema: 1, limits: { demo: 1 } });
});

test('ledger: a finished Beijing day becomes one history line, the newest 90 are kept, today starts empty', async t => {
  const directory = await temporary(t);
  let now = Date.parse('2026-11-09T15:30:00Z'), counters = { vision: 4 }; // 23:30 on the 9th in Beijing
  const ledger = createUsageLedger({ directory, capabilities: CAPABILITIES, external: () => counters, clock: () => now }); await ledger.start(); t.after(() => ledger.close());
  await ledger.record('chat', { outcome: 'ok', busyMs: 100, costMicros: 1500 });
  await ledger.record('web', { outcome: 'denied', reason: 'spend_tier' });
  assert.deepEqual((await ledger.history(7)).days, []);
  now = Date.parse('2026-11-09T16:00:00Z'); // 00:00 on the 10th in Beijing; UTC is still the 9th
  let status = await ledger.status();
  assert.deepEqual([status.day, rowsOf(status).chat.calls, rowsOf(status).web.denied], ['2026-11-10', 0, {}]);
  let history = await ledger.history(7);
  assert.deepEqual(history.days.map(day => day.day), ['2026-11-09']);
  assert.deepEqual(history.days[0].rows, {
    chat: { used: 1, calls: 1, ok: 1, failed: 0, denied: {}, units: {}, busyMs: 100, costYuan: 0.0015 },
    vision: { used: 4, calls: 0, ok: 0, failed: 0, denied: {}, units: {}, busyMs: 0, costYuan: 0 },
    web: { used: 0, calls: 0, ok: 0, failed: 0, denied: { spend_tier: 1 }, units: {}, busyMs: 0, costYuan: 0 },
  });
  // A day on which nothing happened leaves no line.
  counters = {}; now += 3 * 86400000;
  assert.equal((await ledger.status()).day, '2026-11-13');
  assert.equal((await ledger.history(7)).days.length, 1);
  for (let day = 0; day < 95; day++) { await ledger.record('chat', { outcome: 'ok' }); now += 86400000; }
  await ledger.status();
  const lines = (await fs.readFile(path.join(directory, 'usage-history.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 90);
  history = await ledger.history(90);
  assert.equal(history.days.length, 90);
  assert.ok(history.days[0].day > history.days[1].day, 'newest first');
  assert.equal((await ledger.history(7)).days.length, 7);
  for (const bad of [0, 91, 1.5, '7']) await assert.rejects(ledger.history(bad), error => error.code === 'INVALID_REQUEST');
});

test('ledger: an unreadable, foreign or future-shaped file never stops it; it starts afresh and keeps what it understands', async t => {
  const directory = await temporary(t), day = '2026-11-12', clock = () => Date.parse('2026-11-12T04:00:00Z');
  const write = (name, text) => fs.writeFile(path.join(directory, name), text, { mode: 0o600 });
  const open = async () => { const ledger = createUsageLedger({ directory, capabilities: CAPABILITIES, clock }); await ledger.start(); t.after(() => ledger.close()); return ledger; };
  await write('usage-ledger.json', '{not json'); await write('usage-limits.json', '[]'); await write('usage-history.jsonl', 'garbage\n{"day":"2026-11-11","rows":{"chat":{"calls":2,"costMicros":3000},"gone":{"calls":1}}}\n');
  let ledger = await open();
  assert.equal(rowsOf(await ledger.status()).chat.calls, 0);
  assert.deepEqual((await ledger.history(7)).days, [{ day: '2026-11-11', rows: { chat: { calls: 2, costYuan: 0.003 } } }]);
  await ledger.record('chat', { outcome: 'ok' });
  // Written by a later release: unknown top-level keys, an unknown capability, an unknown denial reason, an extra row field.
  await write('usage-ledger.json', JSON.stringify({ schema: 1, day, future: true, rows: { chat: { calls: 4, ok: 4, failed: 0, reserved: 0, denied: { paused: 1, novel: 9 }, units: {}, costMicros: 10, busyMs: 5, extra: 1 }, video: { calls: 1 }, web: { calls: 'x' } } }));
  ledger = await open();
  const rows = rowsOf(await ledger.status());
  assert.deepEqual([rows.chat.calls, rows.chat.denied, rows.web.calls], [4, { paused: 1 }, 0]);
  // A file that is not private is not trusted.
  await fs.chmod(path.join(directory, 'usage-ledger.json'), 0o644);
  assert.equal(rowsOf(await (await open()).status()).chat.calls, 0);
});

function request(socketPath, route, body, token, method = 'POST', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method, agent: false, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }); });
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const sse = 'data: {"choices":[{"delta":{"content":"MOCK"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":1000,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n';
async function gateway(t, overrides = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fish-ledger-')), calls = [];
  const state = { paused: false, now: Date.parse('2026-11-14T04:00:00Z') }; // a Saturday: off-peak prices
  await fs.writeFile(path.join(directory, 'settings.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'MOCK-KEY-not-a-real-key' }), { mode: 0o600 });
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body); calls.push({ url, body });
    if (state.upstream) return new Response('{}', { status: state.upstream });
    if (url.endsWith('/v1/tools/fetch')) return new Response(JSON.stringify({ title: 'MOCK', content: 'MOCK page' }));
    if (url.endsWith('/v1/tools/search')) return new Response(JSON.stringify({ results: [{ title: 'MOCK', url: 'https://example.com/', snippet: 'MOCK' }] }));
    if (body.stream) return new Response(sse);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'MOCK-OK' } }], usage: { prompt_tokens: 40, completion_tokens: 20 } }));
  };
  const options = { settingsFile: path.join(directory, 'settings.json'), inferenceSocket: path.join(directory, 'infer.sock'), controlSocket: path.join(directory, 'control.sock'), inferenceTokenHash: hash(infer), operatorTokenHash: hash(operator), clock: () => state.now, worldStatus: async () => ({ paused: state.paused }), fetchImpl, ...overrides };
  const start = async () => { const instance = createModelGateway(options); await instance.start(); return instance; };
  let instance = await start();
  // The directory goes only after the gateway has closed: a call is written down after its response.
  t.after(async () => { await instance.close(); assert.equal(path.dirname(directory), os.tmpdir()); await fs.rm(directory, { recursive: true }); });
  const control = (route, body, method) => request(options.controlSocket, route, body, operator, method ?? (body === undefined ? 'GET' : 'POST'));
  const inference = (route, body, token = infer) => request(options.inferenceSocket, route, body, token);
  // The ledger is written after the response: wait until it shows what the caller expects.
  const usage = async (settled = () => true) => { for (let i = 0; ; i++) { const rows = rowsOf((await control('/usage')).json().value); if (settled(rows) || i > 200) return rows; await new Promise(resolve => setTimeout(resolve, 10)); } };
  return { directory, calls, state, control, inference, usage, restart: async () => { await instance.close(); instance = await start(); },
    chat: () => inference('/v1/chat/completions', { model: 'deepseek', messages: [{ role: 'user', content: 'MOCK synthetic test' }], stream: true }),
    memory: () => inference('/v1/memory/completions', { model: 'deepseek', messages: [{ role: 'user', content: 'MOCK synthetic material' }], stream: false }),
    // An activity's own model work (the summary of a video): the same bounded shape, its own row and spend category.
    activity: body => inference('/v1/activity/completions', { model: 'deepseek', messages: [{ role: 'system', content: 'MOCK instructions' }, { role: 'user', content: 'MOCK synthetic transcript' }], stream: false, ...body }),
    vision: () => inference('/v1/vision/describe', { imageBase64: PNG, mime: 'image/png' }), search: () => inference('/v1/web/search', { query: 'MOCK' }) };
}

test('gateway: every exit lands in its row, and the rows add up to what the spend meter charged', async t => {
  const f = await gateway(t);
  for (const call of [f.chat, f.chat, f.memory, f.vision, f.search, f.activity]) assert.equal((await call()).status, 200);
  const rows = await f.usage(seen => seen.web.ok === 1 && seen.chat.ok === 2 && seen['video-note'].ok === 1);
  assert.deepEqual(Object.fromEntries(Object.entries(rows).map(([id, row]) => [id, [row.used, row.calls, row.ok, row.failed, row.denied]])), {
    chat: [2, 2, 2, 0, {}], consolidation: [1, 1, 1, 0, {}], vision: [1, 1, 1, 0, {}], sticker: [0, 0, 0, 0, {}], web: [1, 1, 1, 0, {}], 'web-self': [0, 0, 0, 0, {}], 'speech-tts': [0, 0, 0, 0, {}], 'speech-asr': [0, 0, 0, 0, {}], proactive: [0, 0, 0, 0, {}], 'group-chat': [0, 0, 0, 0, {}],
    // Watching a video: the local row has a daily count and no money; the summary's request is the paid row.
    video: [0, 0, 0, 0, {}], 'video-note': [1, 1, 1, 0, {}], 'video-frame': [0, 0, 0, 0, {}], 'video-self': [0, 0, 0, 0, {}], 'video-self-note': [0, 0, 0, 0, {}], 'video-self-frame': [0, 0, 0, 0, {}],
    file: [0, 0, 0, 0, {}], workshop: [0, 0, 0, 0, {}], task: [0, 0, 0, 0, {}], 'task-look': [0, 0, 0, 0, {}],
  });
  // No row carries a limit or a stop tier any more.
  assert.ok(Object.values(rows).every(row => !('limit' in row) && !('limitDefault' in row) && !('stopTier' in row)));
  // Each row says who serves it now: DeepSeek for everything paid (no adapter in a release), this host for local work.
  assert.deepEqual(Object.fromEntries(Object.entries(rows).map(([id, row]) => [id, row.provider])), Object.fromEntries(CAPABILITIES.map(item => [item.id, item.meter.kind === 'local' ? 'local' : 'deepseek'])));
  // The summary is charged to `activity`, not to maintenance, and is sent like a maintenance completion: thinking off, no tools.
  assert.deepEqual([rows['video-note'].spendCategory, rows['video-note'].costYuan > 0, rows.consolidation.calls], ['activity', true, 1]);
  const sent = f.calls.at(-1).body;
  assert.deepEqual([sent.thinking, sent.tools, sent.stream, sent.messages.map(message => message.role)], [{ type: 'disabled' }, undefined, false, ['system', 'user']]);
  const spend = (await f.control('/spend')).json().value;
  // The rows of one spend category (vision and sticker share `vision`) add up to what that category was charged.
  const byCategory = {};
  for (const row of Object.values(rows)) if (row.spendCategory) byCategory[row.spendCategory] = (byCategory[row.spendCategory] ?? 0) + Math.round(row.costYuan * 1e6);
  for (const [category, micros] of Object.entries(byCategory)) assert.equal(micros, Math.round(spend.byTier[category] * 1e6), category);
  // The declared categories, each with the capabilities charged to it: what the console's spend card lists.
  assert.deepEqual(spend.categories, SPEND_CATEGORIES.map(row => ({ category: row.category, capabilities: row.capabilities.map(({ id, title }) => ({ id, title })) })));
  assert.deepEqual(Object.keys(byCategory).filter(category => !spend.categories.some(row => row.category === category)), []);
  assert.ok(rows.chat.costYuan > 0 && rows.consolidation.costYuan > 0);
  // Tokens as the provider reported them, per row; together they are the spend meter's totals.
  assert.deepEqual([rows.chat.units, rows.consolidation.units], [{ inputTokens: 2000, outputTokens: 200 }, { inputTokens: 40, outputTokens: 20 }]);
  assert.deepEqual([spend.tokens.cacheHit + spend.tokens.cacheMiss, spend.tokens.output], [2080, 240]);
  assert.deepEqual([rows.vision.costYuan, rows.web.costYuan], [0.01, 0.005]);
  assert.equal(Math.round(Object.values(rows).reduce((sum, row) => sum + row.costYuan * 1e6, 0)), Math.round(spend.spentYuan * 1e6));
  assert.equal(Object.values(rows).reduce((sum, row) => sum + row.ok + row.failed, 0), spend.calls);
  // The legacy counter file keeps exactly the fields the previous release accepts.
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(f.directory, 'capability-usage.json'), 'utf8'))).sort(), ['day', 'inputTokens', 'outputTokens', 'schema', 'unreportedUsageResponses', 'visionCalls', 'webCalls']);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'spend.json'), 'utf8')).schema, 1);
});

test('gateway: a refusal is counted by its reason and never reaches the provider; only a pause and the daily cap refuse', async t => {
  // An older release's daily count limits in the configuration are ignored.
  const f = await gateway(t, { budgets: { vision: 1, web: 1 } });
  for (let n = 0; n < 3; n++) { assert.equal((await f.vision()).status, 200); assert.equal((await f.search()).status, 200); }
  let rows = await f.usage(seen => seen.vision.ok === 3 && seen.web.ok === 3);
  assert.deepEqual([rows.vision.used, rows.vision.calls, rows.vision.denied, rows.web.used, rows.web.denied, f.calls.length], [3, 3, {}, 3, {}, 6]);
  // Paused: chat, maintenance, vision and web are each refused before anything is sent.
  f.state.paused = true;
  for (const call of [f.chat, f.memory, f.vision, f.search, f.activity]) assert.equal((await call()).status, 409);
  rows = await f.usage(seen => seen.web.denied.paused === 1 && seen.chat.denied.paused === 1 && seen['video-note'].denied.paused === 1);
  assert.deepEqual([rows.chat.denied, rows.consolidation.denied, rows.vision.denied, rows.web.denied], [{ paused: 1 }, { paused: 1 }, { paused: 1 }, { paused: 1 }]);
  f.state.paused = false;
  // The daily cap used up: everything is refused, chat as well (counted as `spend_tier`, the name kept for older rows).
  assert.equal((await f.control('/spend/settings', { dailyCapYuan: 0.01 })).status, 200);
  assert.equal((await f.control('/spend')).json().value.tier, 'exhausted');
  const sent = f.calls.length;
  assert.equal((await f.search()).status, 429); assert.equal((await f.memory()).status, 429); assert.equal((await f.activity()).status, 429); assert.equal((await f.chat()).status, 429);
  rows = await f.usage(seen => seen.chat.denied.spend_tier === 1 && seen.web.denied.spend_tier === 1 && seen['video-note'].denied.spend_tier === 1);
  assert.deepEqual([rows['video-note'].denied, rows['video-note'].calls], [{ paused: 1, spend_tier: 1 }, 0]);
  // An activity completion takes no tools, no stream and no more text than a maintenance one.
  for (const body of [{ tools: [] }, { stream: true }, { messages: [{ role: 'assistant', content: 'x' }] }, { messages: [{ role: 'user', content: 'x'.repeat(16001) }] }]) assert.equal((await f.activity(body)).status, 400, JSON.stringify(body).slice(0, 40));
  assert.deepEqual([rows.chat.denied.spend_tier, rows.consolidation.denied.spend_tier, rows.web.denied.spend_tier, rows.web.calls, rows.chat.calls], [1, 1, 1, 3, 0]);
  assert.equal(f.calls.length, sent, 'nothing was sent once the cap was used up');
  // A provider error is a failed call, not a refusal; a malformed request is neither.
  await f.control('/spend/settings', { dailyCapYuan: 5 });
  f.state.upstream = 500;
  assert.equal((await f.search()).status, 502);
  assert.equal((await f.inference('/v1/web/search', { query: '' })).status, 400);
  rows = await f.usage(seen => seen.web.failed === 1);
  assert.deepEqual([rows.web.calls, rows.web.ok, rows.web.failed, rows.web.costYuan, rows.web.used], [4, 3, 1, 0.015, 4]);
});

test('gateway: a first look at a sticker takes a slot of its own row, not one of vision\'s; the money stays in vision; never refused for its count', async t => {
  const f = await gateway(t);
  const sticker = () => f.inference('/v1/vision/describe', { imageBase64: PNG, mime: 'image/png', purpose: 'sticker' });
  assert.equal((await sticker()).status, 200);
  assert.equal((await f.vision()).status, 200);
  assert.equal((await sticker()).status, 200);
  let rows = await f.usage(seen => seen.sticker.ok === 2 && seen.vision.ok === 1);
  assert.deepEqual([rows.sticker.used, rows.sticker.calls, rows.vision.used, rows.vision.calls], [2, 2, 1, 1]);
  assert.deepEqual([rows.sticker.spendCategory, rows.sticker.costYuan, rows.vision.costYuan, (await f.control('/spend')).json().value.byTier.vision], ['vision', 0.02, 0.01, 0.03]);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'capability-usage.json'), 'utf8')).visionCalls, 1, 'the legacy vision count is not touched');
  // Past what an older release allowed a day (20): still looked at.
  for (let n = 0; n < 20; n++) assert.equal((await sticker()).status, 200);
  rows = await f.usage(seen => seen.sticker.ok === 22);
  assert.deepEqual([rows.sticker.denied, rows.sticker.calls, rows.vision.denied], [{}, 22, {}]);
  // Any other purpose is a malformed request.
  for (const purpose of ['other', 'toString', 'vision', '', 1, null]) assert.equal((await f.inference('/v1/vision/describe', { imageBase64: PNG, mime: 'image/png', purpose })).status, 400, String(purpose));
});

test('gateway: a still of a video takes a slot of the video-frame row, not vision\'s; the money stays in vision; only the daily cap stops it', async t => {
  const f = await gateway(t);
  const frame = () => f.inference('/v1/vision/describe', { imageBase64: PNG, mime: 'image/png', question: 'MOCK still', detail: 'low', purpose: 'frame' });
  assert.equal((await f.vision()).status, 200);
  // Past the eighteen an older release allowed a day.
  for (let n = 0; n < 20; n++) assert.equal((await frame()).status, 200);
  let rows = await f.usage(seen => seen['video-frame'].ok === 20);
  assert.deepEqual([rows['video-frame'].used, rows['video-frame'].calls, rows['video-frame'].denied, rows.vision.used, rows.vision.calls, rows.sticker.used], [20, 20, {}, 1, 1, 0]);
  assert.deepEqual([rows['video-frame'].spendCategory, rows['video-frame'].costYuan, (await f.control('/spend')).json().value.byTier.vision], ['vision', 0.2, 0.21]);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'capability-usage.json'), 'utf8')).visionCalls, 1, 'the legacy vision count is not touched');
  // The daily cap used up stops stills before the provider is asked.
  assert.equal((await f.control('/spend/settings', { dailyCapYuan: 0.01 })).status, 200);
  const calls = f.calls.length, refused = await frame();
  assert.deepEqual([refused.status, refused.json().error.code, f.calls.length], [429, 'SPEND_RESTRICTED', calls]);
  rows = await f.usage(seen => seen['video-frame'].denied.spend_tier === 1);
  assert.deepEqual([rows['video-frame'].denied, rows['video-frame'].used, rows['video-frame'].calls], [{ spend_tier: 1 }, 20, 20]);
});

test('gateway: what she watches on her own is counted in rows of its own, the summary and the stills; the money stays in activity and vision', async t => {
  const f = await gateway(t), marked = value => request(path.join(f.directory, 'infer.sock'), '/v1/activity/completions', { model: 'deepseek', messages: [{ role: 'user', content: 'MOCK synthetic transcript' }], stream: false }, infer, 'POST', { 'x-companion-run': value });
  // Only that one value of the mark, and only on this route.
  assert.deepEqual([(await marked('own')).status, (await marked('initiated')).status, (await f.activity()).status], [200, 200, 200]);
  assert.equal((await f.inference('/v1/vision/describe', { imageBase64: PNG, mime: 'image/png', purpose: 'self-frame' })).status, 200);
  const rows = await f.usage(seen => seen['video-note'].ok === 2 && seen['video-self-note'].ok === 1 && seen['video-self-frame'].ok === 1);
  assert.deepEqual([rows['video-note'].calls, rows['video-self-note'].calls, rows['video-self-frame'].calls], [2, 1, 1]);
  assert.deepEqual([rows['video-self-note'].spendCategory, rows['video-self-frame'].spendCategory, rows['video-self-frame'].used, rows['video-frame'].used, rows.vision.used], ['activity', 'vision', 1, 0, 0]);
  const { byTier } = (await f.control('/spend')).json().value;
  assert.ok(byTier.activity > 0 && byTier.vision === rows['video-self-frame'].costYuan);
});

test('gateway: her own web searches and page reads are counted in a row of their own; the money stays in web', async t => {
  const f = await gateway(t);
  const fetchPage = body => f.inference('/v1/web/fetch', { url: 'https://example.com/', ...body });
  const search = body => f.inference('/v1/web/search', { query: 'MOCK', ...body });
  for (const call of [() => search({ purpose: 'self' }), () => fetchPage({ purpose: 'self' }), () => search(), () => fetchPage()]) assert.equal((await call()).status, 200);
  // Only that one value of the mark: anything else is refused before it is counted or sent.
  for (const purpose of ['sticker', 'frame', 'own', '', 1, null, '__proto__']) for (const call of [search, fetchPage]) assert.equal((await call({ purpose })).status, 400, JSON.stringify(purpose));
  const rows = await f.usage(seen => seen['web-self'].ok === 2 && seen.web.ok === 2);
  assert.deepEqual([rows['web-self'].used, rows['web-self'].calls, rows.web.used, rows.web.calls], [2, 2, 2, 2]);
  assert.deepEqual([rows['web-self'].spendCategory, rows['web-self'].provider], ['web', 'deepseek']);
  // The mark never reaches the provider.
  assert.ok(f.calls.every(call => !('purpose' in call.body)) && f.calls.length === 4);
  const { byTier } = (await f.control('/spend')).json().value;
  assert.equal(Math.round(byTier.web * 1e6), Math.round((rows.web.costYuan + rows['web-self'].costYuan) * 1e6));
  // The legacy counter (capability-usage.json, read by an older release) counts only the others' calls.
  assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'capability-usage.json'), 'utf8')).webCalls, 2);
  // At the cap hers stop like the rest of web, and the refusal is in her row.
  await f.control('/spend/settings', { dailyCapYuan: 0.01 });
  for (let i = 0; i < 4; i++) await search();
  assert.equal((await search({ purpose: 'self' })).json().error.code, 'SPEND_RESTRICTED');
  assert.deepEqual((await f.usage(seen => seen['web-self'].denied.spend_tier === 1))['web-self'].denied, { spend_tier: 1 });
});

test('gateway: /providers lists who serves which capability now, with whether a call would be sent', async t => {
  const f = await gateway(t);
  const listed = async () => (await f.control('/providers')).json().value.providers;
  let providers = await listed();
  assert.deepEqual(providers.map(item => [item.id, item.managed, item.configured, item.available, item.unavailable]), [['deepseek', 'model', true, true, undefined], ['local', 'local', true, null, undefined]]);
  // Every metered capability is served by exactly one of them, and the ledger rows say the same.
  const ids = providers.flatMap(item => item.capabilities.map(capability => capability.id));
  assert.deepEqual([...ids].sort(), CAPABILITIES.map(item => item.id).sort());
  assert.deepEqual(providers[1].capabilities.map(item => item.id), CAPABILITIES.filter(item => item.meter.kind === 'local').map(item => item.id));
  assert.deepEqual(providers[0].capabilities.find(item => item.id === 'web-self'), { id: 'web-self', title: '自己联网' });
  const rows = await f.usage();
  for (const item of providers) for (const capability of item.capabilities) assert.equal(rows[capability.id].provider, item.id, capability.id);
  // Paused, the paid provider cannot take a call; at the cap neither; this host is not run by the gateway.
  f.state.paused = true;
  assert.deepEqual((await listed()).map(item => [item.available, item.unavailable]), [[false, 'paused'], [null, undefined]]);
  f.state.paused = false;
  await f.control('/spend/settings', { dailyCapYuan: 0.01 });
  for (let i = 0; i < 3; i++) await f.search();
  assert.deepEqual((await listed()).map(item => [item.available, item.unavailable]), [[false, 'spend_tier'], [null, undefined]]);
  assert.ok(!JSON.stringify(await listed()).includes('MOCK-KEY'));
});

test('gateway: operator reads /usage and history; there is no daily limit to change', async t => {
  const f = await gateway(t);
  assert.equal((await request(path.join(f.directory, 'control.sock'), '/usage', undefined, infer, 'GET')).status, 401, 'the inference token cannot read the control socket');
  assert.equal((await f.inference('/usage', {})).status, 404, 'usage is not readable on the inference socket');
  assert.equal((await f.vision()).status, 200);
  assert.equal((await f.vision()).status, 200);
  assert.equal((await f.control('/usage/limits', { limits: { vision: 1 } })).status, 404, 'the limits route is gone');
  // Today's rows survive a restart.
  const before = await f.usage(seen => seen.vision.ok === 2);
  await f.restart();
  const after = await f.usage();
  assert.deepEqual(after, before);
  // History: nothing yet today; after midnight the finished day is one line.
  assert.deepEqual((await f.control('/usage/history')).json().value.days, []);
  f.state.now += 86400000;
  const history = (await f.control('/usage/history?days=7')).json().value;
  assert.deepEqual(history.days.map(day => [day.day, day.rows.vision.used, day.rows.vision.ok, day.rows.vision.denied, 'limit' in day.rows.vision]), [['2026-11-14', 2, 2, {}, false]]);
  assert.equal((await f.usage()).vision.used, 0);
  for (const route of ['/usage/history?days=0', '/usage/history?days=100', '/usage/history?days=x', '/usage/history?other=1', '/usage?x=1']) assert.equal((await f.control(route)).status, 404, route);
  assert.equal((await f.control('/usage/history?days=91')).status, 400);
});

test('gateway: a local capability reports through the inference socket; only its own rows, never money', async t => {
  const f = await gateway(t);
  assert.equal((await f.inference('/v1/usage/record', { capability: 'speech-tts', outcome: 'ok', busyMs: 5200, units: { chars: 21, audioSeconds: 4.2 } })).status, 200);
  assert.equal((await f.inference('/v1/usage/record', { capability: 'speech-asr', outcome: 'ok', busyMs: 900, units: { audioSeconds: 6.5 } })).status, 200);
  assert.equal((await f.inference('/v1/usage/record', { capability: 'speech-asr', outcome: 'failed', busyMs: 100 })).status, 200);
  for (const bad of [{ capability: 'chat', outcome: 'ok' }, { capability: 'vision', outcome: 'ok' }, { capability: 'speech-tts', outcome: 'ok', costMicros: 1 }, { capability: 'speech-tts', outcome: 'ok', units: { videos: 1 } }, { capability: 'speech-tts' }, {}])
    assert.equal((await f.inference('/v1/usage/record', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await f.inference('/v1/usage/record', { capability: 'speech-tts', outcome: 'ok' }, operator)).status, 401);
  // Recording is not gated by pause: what already ran is still counted.
  f.state.paused = true;
  assert.equal((await f.inference('/v1/usage/record', { capability: 'speech-tts', outcome: 'ok', busyMs: 800, units: { chars: 4, audioSeconds: 0.8 } })).status, 200);
  // Reserving a slot is refused while paused, and counted as such.
  const paused = await f.inference('/v1/usage/reserve', { capability: 'speech-tts' });
  assert.deepEqual([paused.status, paused.json().error.code], [409, 'WORLD_PAUSED']);
  f.state.paused = false;
  assert.equal((await f.inference('/v1/usage/reserve', { capability: 'speech-tts' })).status, 200, 'no daily limit declared: a slot is always granted');
  for (const bad of [{ capability: 'vision' }, { capability: 'chat' }, { capability: 'speech-tts', extra: 1 }, {}]) assert.equal((await f.inference('/v1/usage/reserve', bad)).status, 400, JSON.stringify(bad));
  const rows = await f.usage();
  assert.deepEqual([rows['speech-tts'].calls, rows['speech-tts'].ok, rows['speech-tts'].units, rows['speech-tts'].busyMs, rows['speech-tts'].denied, rows['speech-tts'].costYuan], [2, 2, { chars: 25, audioSeconds: 5 }, 6000, { paused: 1 }, 0]);
  assert.deepEqual([rows['speech-asr'].calls, rows['speech-asr'].ok, rows['speech-asr'].failed, rows['speech-asr'].units, rows['speech-asr'].busyMs], [2, 1, 1, { audioSeconds: 6.5 }, 1000]);
  assert.equal(f.calls.length, 0);
  // The content service's own client and wrapper, against this gateway: a synthesis shows up in the row.
  await fs.writeFile(path.join(f.directory, 'inference.token'), infer + '\n', { mode: 0o600 });
  const { recordUsage } = capabilityGateway({ socketPath: path.join(f.directory, 'infer.sock'), tokenFile: path.join(f.directory, 'inference.token') });
  const speech = meteredSpeech({ synthesize: async () => ({ durationMs: 2000 }), transcribe: async () => ({ durationMs: 1000 }) }, recordUsage);
  await speech.synthesize({ text: 'MOCK 五个字' });
  const counted = await f.usage(seen => seen['speech-tts'].ok === 3);
  assert.deepEqual([counted['speech-tts'].ok, counted['speech-tts'].units], [3, { chars: 33, audioSeconds: 7 }]);
});

test('gateway: a ledger that cannot be written never fails or delays a model call', async t => {
  const f = await gateway(t);
  // The ledger's files are replaced by directories: every write and read of them fails from now on.
  for (const name of ['usage-ledger.json', 'usage-history.jsonl', 'usage-limits.json']) { await fs.rm(path.join(f.directory, name), { force: true }); await fs.mkdir(path.join(f.directory, name)); }
  for (const call of [f.chat, f.memory, f.vision, f.search]) assert.equal((await call()).status, 200);
  assert.equal((await f.control('/spend')).json().value.calls, 4);
  assert.equal((await f.control('/usage')).status, 200);
  // The gateway also starts on such a directory, and on a data root the previous release wrote (no ledger files at all).
  await f.restart();
  assert.equal((await f.chat()).status, 200);
});

test('gateway: a run she starts herself is proactive work, with its own row and spend category; at 60% and 80% it still runs, at 100% it stops with chat', async t => {
  const f = await gateway(t), body = { model: 'deepseek', messages: [{ role: 'user', content: 'MOCK synthetic test' }], stream: true };
  // What the conversation executor sends for an initiated run: the same chat completion, marked by a request header.
  const initiated = (route = '/v1/chat/completions', payload = body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: f.directory + '/infer.sock', path: route, method: 'POST', agent: false, headers: { authorization: `Bearer ${infer}`, 'content-type': 'application/json', [INITIATED_HEADER]: 'initiated' } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(JSON.stringify(payload));
  });
  assert.equal((await initiated()).status, 200);
  let rows = await f.usage(seen => seen.proactive.ok === 1), spend = (await f.control('/spend')).json().value;
  assert.deepEqual([rows.proactive.calls, rows.proactive.units, rows.proactive.spendCategory, rows.chat.calls], [1, { inputTokens: 1000, outputTokens: 100 }, 'proactive', 0]);
  assert.ok(rows.proactive.costYuan > 0);
  assert.deepEqual([spend.byTier.proactive, spend.byTier.conversation, spend.spentYuan], [rows.proactive.costYuan, 0, rows.proactive.costYuan]);
  // The provider is sent exactly what a chat turn is sent; the mark never leaves the gateway.
  assert.equal((await f.chat()).status, 200);
  assert.deepEqual(f.calls[0].body, f.calls[1].body);
  assert.deepEqual([f.calls[0].body.thinking, f.calls[0].body.reasoning_effort], [{ type: 'enabled' }, 'high']);
  // A picture looked at (¥0.01) besides the two requests, then caps that put the day's spend at 70% and at 90%: an
  // initiated run still goes out (only what was spent before a call counts against the cap).
  assert.equal((await f.vision()).status, 200);
  for (const share of [0.7, 0.9]) {
    const spent = (await f.control('/spend')).json().value.spentYuan;
    assert.equal((await f.control('/spend/settings', { dailyCapYuan: Math.round(spent / share * 1e6) / 1e6 })).status, 200);
    const status = (await f.control('/spend')).json().value;
    assert.ok(status.tier === 'normal' && status.percent >= 60 && status.percent < 100, `${status.percent}`);
    assert.equal((await initiated()).status, 200, `at ${status.percent}%`);
  }
  // At 100% an initiated run is refused before the provider is contacted, and so is an ordinary reply.
  const before = f.calls.length;
  assert.equal((await f.control('/spend/settings', { dailyCapYuan: 0.01 })).status, 200);
  assert.equal((await f.control('/spend')).json().value.tier, 'exhausted');
  const refused = await initiated();
  assert.deepEqual([refused.status, JSON.parse(refused.text).error.code, f.calls.length], [429, 'BUDGET_EXHAUSTED', before]);
  assert.equal((await f.chat()).status, 429);
  rows = await f.usage(seen => seen.proactive.denied.spend_tier === 1 && seen.chat.denied.spend_tier === 1);
  assert.deepEqual([rows.proactive.calls, rows.proactive.denied, rows.chat.calls, f.calls.length], [3, { spend_tier: 1 }, 1, before]);
  // Only a chat completion can be marked: a maintenance completion with the header is still maintenance.
  await f.control('/spend/settings', { dailyCapYuan: 5 });
  assert.equal((await initiated('/v1/memory/completions', { model: 'deepseek', messages: [{ role: 'user', content: 'MOCK synthetic material' }], stream: false })).status, 200);
  rows = await f.usage(seen => seen.consolidation.ok === 1);
  assert.deepEqual([rows.consolidation.calls, rows.proactive.calls], [1, 3]);
});

test('gateway: a client that hangs up once the reply is complete is ok; one that hangs up before it is failed', async t => {
  // A provider whose stream end comes a moment after its last event, as over a network.
  const state = { text: sse };
  const late = text => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); setTimeout(() => { try { controller.close(); } catch {} }, 150); } }));
  const f = await gateway(t, { fetchImpl: async () => late(state.text) });
  // What the executor's OpenAI client does: it stops reading at `data: [DONE]` and closes the connection.
  const hangUp = (headers = {}, until = 'data: [DONE]') => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: f.directory + '/infer.sock', path: '/v1/chat/completions', method: 'POST', agent: false, headers: { authorization: `Bearer ${infer}`, 'content-type': 'application/json', ...headers } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; if (text.includes(until)) { res.destroy(); resolve(res.statusCode); } });
    });
    req.on('error', reject); req.end(JSON.stringify({ model: 'deepseek', messages: [{ role: 'user', content: 'MOCK synthetic test' }], stream: true }));
  });
  assert.equal(await hangUp(), 200);
  assert.equal(await hangUp({ [INITIATED_HEADER]: 'initiated' }), 200);
  let rows = await f.usage(seen => seen.chat.calls === 1 && seen.proactive.calls === 1);
  assert.deepEqual([rows.chat.ok, rows.chat.failed, rows.proactive.ok, rows.proactive.failed], [1, 0, 1, 0]);
  assert.deepEqual([rows.chat.units, rows.proactive.units], [{ inputTokens: 1000, outputTokens: 100 }, { inputTokens: 1000, outputTokens: 100 }]);
  // Gone before the provider reported its usage: the reply was cut short and stays failed.
  state.text = sse.split('\n\n')[0] + '\n\n';
  assert.equal(await hangUp({}, 'MOCK'), 200);
  rows = await f.usage(seen => seen.chat.calls === 2);
  assert.deepEqual([rows.chat.ok, rows.chat.failed], [1, 1]);
});

test('gateway: a turn in a group is group work, with its own row and spend category; only the daily cap stops it, with private chat', async t => {
  const f = await gateway(t), body = { model: 'deepseek', messages: [{ role: 'user', content: 'MOCK synthetic test' }], stream: true };
  // What the conversation executor sends for a group run: the same chat completion, marked by the request header.
  const marked = value => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: f.directory + '/infer.sock', path: '/v1/chat/completions', method: 'POST', agent: false, headers: { authorization: `Bearer ${infer}`, 'content-type': 'application/json', [INITIATED_HEADER]: value } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  assert.equal((await marked('group')).status, 200);
  let rows = await f.usage(seen => seen['group-chat'].ok === 1), spend = (await f.control('/spend')).json().value;
  assert.deepEqual([rows['group-chat'].title, rows['group-chat'].calls, rows['group-chat'].units, rows['group-chat'].spendCategory, rows.chat.calls, rows.proactive.calls], ['群聊', 1, { inputTokens: 1000, outputTokens: 100 }, 'group', 0, 0]);
  assert.deepEqual([spend.byTier.group, spend.byTier.conversation, spend.byTier.proactive], [rows['group-chat'].costYuan, 0, 0]);
  assert.ok(spend.categories.some(row => row.category === 'group' && row.capabilities.some(item => item.id === 'group-chat')));
  // The provider is sent exactly what a private turn is sent; an unknown value of the header is ordinary chat.
  assert.equal((await marked('something-else')).status, 200);
  assert.deepEqual(f.calls[0].body, f.calls[1].body);
  rows = await f.usage(seen => seen.chat.ok === 1);
  assert.deepEqual([rows.chat.calls, rows['group-chat'].calls], [1, 1]);
  // At 100% (a picture looked at puts the day past a cap of ¥0.01) a group turn is refused before the provider is
  // contacted, like a private reply and a run she starts.
  assert.equal((await f.vision()).status, 200);
  assert.equal((await f.control('/spend/settings', { dailyCapYuan: 0.01 })).status, 200);
  assert.equal((await f.control('/spend')).json().value.tier, 'exhausted');
  const refused = await marked('group');
  assert.deepEqual([refused.status, JSON.parse(refused.text).error.code, f.calls.length], [429, 'BUDGET_EXHAUSTED', 3]);
  assert.deepEqual([(await marked('initiated')).status, (await f.chat()).status, f.calls.length], [429, 429, 3]);
  rows = await f.usage(seen => seen['group-chat'].denied.spend_tier === 1 && seen.chat.denied.spend_tier === 1);
  assert.deepEqual([rows['group-chat'].calls, rows['group-chat'].denied, rows.chat.denied], [1, { spend_tier: 1 }, { spend_tier: 1 }]);
});

test('gateway: a task\'s agent has a row and a spend category of its own, counted under the person; the model is flash with thinking on whatever is asked or set, and only the daily cap stops it', async t => {
  const f = await gateway(t), tag = 'MOCK-TAG-0123456789-ab';
  await fs.writeFile(path.join(f.directory, 'settings.json'), JSON.stringify({ model: 'deepseek-v4-pro', apiKey: 'MOCK-KEY-not-a-real-key' }), { mode: 0o600 }); await f.restart();
  const marked = (route, body, headers) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: f.directory + '/infer.sock', path: route, method: 'POST', agent: false, headers: { authorization: `Bearer ${infer}`, 'content-type': 'application/json', [PERSON_HEADER]: tag, ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  const complete = body => marked('/v1/chat/completions', { model: 'deepseek', messages: [{ role: 'user', content: 'MOCK' }], stream: true, tools: [{ type: 'function', function: { name: 'bash', parameters: {} } }], ...body }, { [INITIATED_HEADER]: 'task' });
  assert.equal((await complete({ max_tokens: 100000, thinking: { type: 'disabled' }, reasoning_effort: 'low' })).status, 200);
  assert.equal((await complete({ max_tokens: 700 })).status, 200);
  assert.deepEqual(f.calls.map(({ body }) => [body.model, body.thinking, body.reasoning_effort, body.max_tokens, body.tools.length]), [['deepseek-flash', { type: 'enabled' }, 'high', TASK_MAX_TOKENS, 1], ['deepseek-flash', { type: 'enabled' }, 'high', 700, 1]]);
  const rows = await f.usage(seen => seen.task.ok === 2), spend = (await f.control('/spend')).json().value;
  assert.deepEqual([rows.task.calls, rows.task.units, rows.task.spendCategory, rows.chat.calls], [2, { inputTokens: 2000, outputTokens: 200 }, 'task', 0]);
  // Priced as flash (off-peak: 1 and 4 yuan a million), not as the chat's model.
  assert.deepEqual([spend.byTier.task, spend.byTier.conversation], [0.0028, 0]);
  assert.ok(spend.categories.some(row => row.category === 'task' && row.capabilities.some(item => item.id === 'task')));
  assert.ok(JSON.stringify((await f.control('/spend/people')).json()).includes(tag));
  await f.control('/spend/settings', { dailyCapYuan: 0.01 }); assert.equal((await f.vision()).status, 200);
  const before = f.calls.length, refused = await complete({});
  assert.deepEqual([refused.status, JSON.parse(refused.text).error.code, f.calls.length], [429, 'BUDGET_EXHAUSTED', before]);
  assert.deepEqual((await f.usage(seen => seen.task.denied.spend_tier === 1)).task.denied, { spend_tier: 1 });
});

test('gateway: a picture looked at for a task is answered at length and charged for it, in a row of its own; every other picture keeps the short answer', async t => {
  const long = 'MOCK'.repeat(4000);
  const f = await gateway(t, { fetchImpl: async (_url, options) => { sent.push(JSON.parse(options.body)); return new Response(JSON.stringify({ choices: [{ message: { content: long }, finish_reason: 'length' }], usage })); } }), sent = [];
  let usage = { prompt_tokens: 1000, completion_tokens: 4000 };
  const look = async purpose => (await f.inference('/v1/vision/describe', { imageBase64: PNG, mime: 'image/png', question: 'MOCK', detail: 'high', ...(purpose ? { purpose } : {}) })).json().value;
  const task = await look('task'), plain = await look();
  assert.deepEqual([sent.map(body => [body.model, body.max_tokens]), task.description.length, task.truncated, plain.description.length, task.usage], [[['deepseek-flash', 4096], ['deepseek-flash', 512]], 12000, true, 2400, { prompt_tokens: 1000, completion_tokens: 4000 }]);
  // 1000 at 1 yuan and 4000 at 4 yuan a million; the plain look its flat price.
  let rows = await f.usage(seen => seen['task-look'].ok === 1 && seen.vision.ok === 1);
  assert.deepEqual([rows['task-look'].costYuan, rows.vision.costYuan, rows['task-look'].used, rows.vision.used, rows['task-look'].spendCategory], [0.017, 0.01, 1, 1, 'vision']);
  // A cheap look for a task costs its tokens; the same look for anybody else, or marked as anything else, the flat price.
  usage = { prompt_tokens: 1000, completion_tokens: 250 }; await look('task'); await look(); await look('sticker'); await look('frame'); await look('self-frame');
  rows = await f.usage(seen => seen['task-look'].ok === 2 && seen.vision.ok === 2 && seen['video-self-frame'].ok === 1);
  assert.deepEqual(['task-look', 'vision', 'sticker', 'video-frame', 'video-self-frame'].map(row => rows[row].costYuan), [0.019, 0.02, 0.01, 0.01, 0.01]);
  // No usage, or none that can be used: the flat price, not the larger amount held for it.
  for (const [n, none] of [undefined, {}, { prompt_tokens: 0, completion_tokens: 0 }, { completion_tokens: 5 }, { prompt_tokens: 5 }].entries()) {
    usage = none; await look('task');
    rows = await f.usage(seen => seen['task-look'].ok === 3 + n); assert.equal(rows['task-look'].costYuan, Number((0.019 + 0.01 * (n + 1)).toFixed(3)), JSON.stringify(none));
  }
});
