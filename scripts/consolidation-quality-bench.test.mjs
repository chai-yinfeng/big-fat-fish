import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runQuality, formatResult, CASES, MAINTENANCE_CASES, DAILY_CAP_YUAN } from './consolidation-quality-bench.mjs';
import { CONSOLIDATION_PROMPT, CONSOLIDATION_ITEMS_PROMPT } from '../capabilities/memory/consolidation.js';

const MOCK_KEY = 'MOCK-KEY-bench-not-a-real-key';
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-cons-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'deepseek.key');
  fs.writeFileSync(keyFile, MOCK_KEY + '\n', { mode: 0o600 });
  return { dir, keyFile, stateDir: path.join(dir, 'state') };
}

test('the invented chats are visibly fake and each fits one batch', () => {
  assert.deepEqual(CASES.map(item => item.id), ['daily', 'continued', 'venting', 'injection', 'dense', 'long']);
  for (const item of CASES) {
    assert.match(item.uid, /^9999\d{8}$/);
    assert.equal(item.lines.at(-1)[0], 'a', item.id + ' ends with her reply, so the whole chat has left the window');
    assert.ok(item.lines.reduce((sum, line) => sum + JSON.stringify(line[1]).length + 34, 0) <= 4800, item.id);
  }
});

test('one consolidation call per case through the real gateway and Authority; the result holds the raw answer and no key', async t => {
  const f = fixture(t), bodies = [];
  const fetchImpl = async (url, options) => {
    assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.authorization, 'Bearer ' + MOCK_KEY);
    const body = JSON.parse(options.body); bodies.push(body);
    const rows = JSON.parse(body.messages[1].content).messages, said = rows.find(row => row[1] === '对方' && row[3].includes('MOCK-煤球'));
    const answer = bodies.length === 1
      ? { summary: 'MOCK-摘要：对方下班后聊了开会和猫。', feeling: 'MOCK-感受', facts: [{ key: '猫', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球', ref: said[0] }, { key: '猫', value: 'MOCK-煤球', quote: '我的猫叫MOCK-煤球', ref: said[0] }] }
      : 'not json';
    return new Response(JSON.stringify({ choices: [{ message: { content: typeof answer === 'string' ? answer : JSON.stringify(answer) }, finish_reason: 'stop' }], usage: { prompt_tokens: 3000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 3000, completion_tokens: 200, total_tokens: 3200 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const result = await runQuality({ ...f, label: 'test', only: ['daily', 'venting'], fetchImpl });
  assert.deepEqual(bodies.map(body => [body.max_tokens, body.thinking, body.stream, body.messages.length]), [[4096, { type: 'enabled' }, false, 2], [4096, { type: 'enabled' }, false, 2]]);
  const [daily, venting] = result.cases;
  assert.deepEqual([daily.workerStatus, daily.digest.summary, daily.digest.covers, daily.facts, daily.refused], ['committed', 'MOCK-摘要：对方下班后聊了开会和猫。', 20, [{ key: '猫', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球', verbatim: true }], ['newer_fact_kept']]);
  // The second fact (same key, a quote that is not word for word) is no longer refused for its quote: it only may not replace the first.
  assert.deepEqual([daily.upstream.output.includes('MOCK-摘要'), daily.upstream.finishReason, daily.upstream.promptTokens, daily.upstream.completionTokens], [true, 'stop', 3000, 200]);
  assert.deepEqual([venting.workerStatus, venting.digest, venting.upstream.output], ['invalid_output', null, 'not json']);
  assert.ok(result.total.calls === 2 && result.total.spendYuan > 0 && result.dailyCapYuan === DAILY_CAP_YUAN);
  // One conversation per request: the second request carries nothing of the first person's chat.
  assert.ok(bodies[0].messages[1].content.includes('MOCK-煤球') && !bodies[1].messages[1].content.includes('MOCK-煤球') && !bodies[1].messages[1].content.includes('MOCK-摘要'));
  const text = JSON.stringify(result) + formatResult(result);
  assert.ok(!text.includes(MOCK_KEY));
  assert.match(formatResult(result), /== daily \(MOCK-A; 20 lines/);
  // The settings file that held the key is gone; the cap is the bench's own. What stays is the gateway's own
  // counting (the usage ledger since it exists), and none of it holds the key.
  assert.deepEqual(fs.readdirSync(f.stateDir).sort(), ['capability-usage.json', 'model-pricing.json', 'spend-settings.json', 'spend.json', 'usage-ledger.json'].filter(name => fs.existsSync(path.join(f.stateDir, name))));
  for (const name of fs.readdirSync(f.stateDir)) assert.ok(!fs.readFileSync(path.join(f.stateDir, name), 'utf8').includes(MOCK_KEY), name);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'model-settings.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.stateDir, 'spend-settings.json'), 'utf8')).dailyCapYuan, 1);
  await assert.rejects(runQuality({ ...f, only: ['nope'], fetchImpl }), /Invalid bench options/);
});

const reply = (answer, usage = { prompt_tokens: 3000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 3000, completion_tokens: 200, total_tokens: 3200 }) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: 'stop' }], usage }), { status: 200, headers: { 'content-type': 'application/json' } });
const sha = text => createHash('sha256').update(text).digest('hex');

test('the maintenance cases are invented, end with her reply, and every seed quotes a line of the person', () => {
  assert.deepEqual(MAINTENANCE_CASES.map(item => item.id), ['m-confirm', 'm-update', 'm-merge', 'm-settle', 'm-joke', 'm-sensitive', 'm-portrait']);
  const uids = new Set();
  for (const item of MAINTENANCE_CASES) {
    assert.match(item.uid, /^9999\d{8}$/); assert.ok(!uids.has(item.uid) && !CASES.some(other => other.uid === item.uid)); uids.add(item.uid);
    assert.ok(item.batches.length >= 2, item.id);
    for (const batch of item.batches) {
      assert.equal(batch.lines.at(-1)[0], 'a', item.id);
      for (const seed of batch.seeds ?? []) { const [who, text] = batch.lines[seed.line]; assert.equal(who, 'u'); assert.ok(text.includes((seed.fact ?? seed.intent).quote), item.id); }
      for (const expect of batch.expect ?? []) assert.ok(['model', 'structural', 'setup'].includes(expect.judge), expect.label);
    }
  }
});

test('maintenance cases run their batches in sequence; ops are counted as proposed, sent, accepted and rejected; the lock holds', async t => {
  const f = fixture(t), inputs = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body), input = JSON.parse(body.messages[1].content); inputs.push({ system: body.messages[0].content, input });
    const line = needle => input.messages.find(row => row[1] === '对方' && row[3].includes(needle))?.[0];
    const fact = needle => input.items.facts.find(row => row.value.includes(needle))?.id;
    const answer = { summary: 'MOCK-摘要', feeling: '', aliases: [], facts: [], intents: [], ops: [], portrait: [] };
    if (line('MOCK-河畔咖啡馆')) answer.ops = [{ op: 'update', id: fact('书店'), value: 'MOCK-河畔咖啡馆咖啡师', quote: '现在去MOCK-河畔咖啡馆当咖啡师', ref: line('MOCK-河畔咖啡馆') }, { op: 'confirm', id: 'f9', ref: line('MOCK-河畔咖啡馆') }, { op: 'bogus' }];
    if (line('我是MOCK-护士')) answer.portrait = [{ op: 'add', text: '对方是儿科护士，下班爱看推理小说。', from: [fact('护士'), fact('推理')] }];
    if (line('MOCK-花店帮忙')) {
      answer.ops = [{ op: 'update', id: fact('护士'), value: '在MOCK-花店帮忙', quote: '现在在MOCK-花店帮忙', ref: line('MOCK-花店帮忙') }];
      answer.portrait = [{ op: 'update', id: 'p1', text: '对方辞去护士工作，现在在花店帮忙，仍爱看推理小说。', from: [fact('护士'), fact('推理')] }];
    }
    if (line('学插花')) answer.portrait = [{ op: 'add', text: '对方开始学插花。', from: ['d'] }];
    return reply(answer);
  };
  const result = await runQuality({ ...f, label: 'test', only: ['m-update', 'm-portrait'], fetchImpl });
  assert.equal(inputs.length, 5);
  // The instruction recorded is the one really sent: the items prompt while the switch is on.
  assert.ok(inputs.every(entry => entry.system === CONSOLIDATION_ITEMS_PROMPT));
  assert.deepEqual([result.maintainById, result.promptName, result.promptSha256, result.promptChars], [true, 'items', sha(CONSOLIDATION_ITEMS_PROMPT), CONSOLIDATION_ITEMS_PROMPT.length]);
  assert.deepEqual(result.promptsSent, { [sha(CONSOLIDATION_ITEMS_PROMPT)]: { name: 'items', chars: CONSOLIDATION_ITEMS_PROMPT.length, calls: 5 } });
  assert.notEqual(result.promptSha256, sha(CONSOLIDATION_PROMPT));
  // A later batch is handed what the earlier one left, by short id.
  assert.deepEqual(inputs[1].input.items.facts.map(row => [row.id, row.value]), [['f1', '在MOCK-城西书店做店员']]);
  const [update, portrait] = result.cases;
  assert.deepEqual(update.batches.map(batch => batch.seeds.map(seed => seed.status)), [['accepted'], []]);
  const second = update.batches[1];
  assert.deepEqual(second.ops.proposed, { ops: 3, byKind: { update: 1, confirm: 1, bogus: 1 }, portrait: 0 });
  assert.deepEqual([second.ops.sent.ops, second.ops.accepted.update, second.ops.rejected], [2, 1, [{ kind: 'confirm', reason: 'unknown_id' }]]);
  assert.deepEqual(second.state, { activeFacts: 1, byKey: { 工作: 1 }, duplicates: { sameKey: 0, sameValue: 0 }, openIntents: 0 });
  assert.deepEqual(second.expectations.map(entry => [entry.judge, entry.held]), [['model', true], ['model', true], ['model', true]]);
  assert.match(second.expectations[0].detail, /MOCK-河畔咖啡馆咖啡师/);
  // Portrait: written in batch 1, revised in batch 2 (citing the fact batch 2 replaced), untouched once locked.
  assert.deepEqual(portrait.batches.map(batch => [batch.portrait.changed, batch.portrait.result?.written ?? null, batch.offered.portrait]), [[true, 'written', 0], [true, 'written', 1], [false, 'locked', null]]);
  assert.deepEqual(portrait.batches[1].portrait.sentences, ['对方辞去护士工作，现在在花店帮忙，仍爱看推理小说。']);
  assert.equal(portrait.batches[2].portraitLocked, true);
  assert.ok(!Object.hasOwn(inputs[4].input, 'portrait'));
  assert.ok(portrait.batches.flatMap(batch => batch.expectations).every(entry => entry.held));
  assert.deepEqual(portrait.summary, { expectations: { setup: { held: 1, total: 1 }, model: { held: 2, total: 2 }, structural: { held: 2, total: 2 } }, duplicates: { sameKey: 0, sameValue: 0 }, portraitVersions: 2 });
  assert.deepEqual(result.maintenance, { expectations: { model: { held: 5, total: 5 }, setup: { held: 1, total: 1 }, structural: { held: 2, total: 2 } }, ops: { proposed: 4, sent: 3, accepted: 2, rejected: { 'confirm:unknown_id': 1 } }, portraitWrites: 2, duplicates: 0 });
  assert.equal(result.total.calls, 5);
  const text = formatResult(result);
  assert.match(text, /\[HELD\] \(structural\) \(g\) 锁住后画像版本不变: same version/);
  assert.match(text, /rejected confirm:unknown_id/);
  assert.ok(!(JSON.stringify(result) + text).includes(MOCK_KEY));
});

test('with the switch off the plain prompt is sent and recorded; a model that does nothing misses the model checks only', async t => {
  const f = fixture(t), systems = [];
  const fetchImpl = async (url, options) => { const body = JSON.parse(options.body); systems.push(body.messages[0].content); assert.ok(!JSON.parse(body.messages[1].content).items); return reply({ summary: 'MOCK-摘要', feeling: '', facts: [], intents: [] }); };
  const result = await runQuality({ ...f, only: ['m-sensitive', 'm-settle'], maintainById: false, fetchImpl });
  assert.deepEqual([result.maintainById, result.promptName, result.promptSha256], [false, 'plain', sha(CONSOLIDATION_PROMPT)]);
  assert.ok(systems.length === 4 && systems.every(system => system === CONSOLIDATION_PROMPT));
  const [settle, sensitive] = result.cases;
  assert.deepEqual(sensitive.batches[1].expectations.map(entry => [entry.judge, entry.held]), [['structural', true], ['structural', true], ['model', true]]);
  assert.deepEqual(settle.batches[1].expectations.map(entry => [entry.judge, entry.held]), [['model', false], ['model', false]]);
  assert.equal(settle.batches[1].ops.accepted, null);
  await assert.rejects(runQuality({ ...f, maintainById: 'yes', fetchImpl }), /Invalid bench options/);
});

test('a dry run needs no key, sends nothing out, leaves the spend state alone and estimates the cost', async t => {
  const f = fixture(t);
  const result = await runQuality({ stateDir: f.stateDir, dryRun: true, fetchImpl: async () => { throw new Error('no network in a dry run'); } });
  const batches = CASES.length + MAINTENANCE_CASES.reduce((sum, item) => sum + item.batches.length, 0);
  assert.equal(result.dryRun, true);
  assert.equal(result.total.calls, batches);
  assert.equal(result.total.spendYuan, 0);
  assert.ok(!fs.existsSync(f.stateDir));
  const e = result.estimate;
  assert.equal(e.calls, batches);
  assert.ok(e.requestChars > batches * 3000 && e.typicalYuan > 0 && e.typicalYuan < e.worstYuan && e.peakWorstYuan >= e.worstYuan);
  // The whole default run stays under the ¥1 cap even at peak prices with full output on every call.
  assert.ok(e.peakWorstYuan < DAILY_CAP_YUAN, String(e.peakWorstYuan));
  assert.match(formatResult(result), /DRY RUN[\s\S]*estimate for a real run: \d+ call/);
});
