import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runE2E, formatResult, sampleCases, parseJudge, leaksOf, fakeAnswer, lastUserText, DAILY_CAP_YUAN, DEFAULT_SAMPLE } from './memory-e2e-bench.mjs';
import { CASES, TAGS } from './recall-bench-data.mjs';
import { beijingDay } from '../model-gateway/spend.mjs';

const MOCK_KEY = 'MOCK-KEY-e2e-bench-not-a-real-key';
// A Wednesday 10:30 Beijing: peak prices, so the spend numbers below are fixed.
const NOW = Date.parse('2026-12-16T02:30:00Z'), clock = () => NOW;
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-e2e-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'deepseek.key');
  fs.writeFileSync(keyFile, MOCK_KEY + '\n', { mode: 0o600 });
  return { dir, keyFile, stateDir: path.join(dir, 'state') };
}
const usage = (prompt = 3000, output = 60) => ({ prompt_tokens: prompt, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: prompt, completion_tokens: output, total_tokens: prompt + output });

test('the sample is the same every run, spread over every tag, and --sample 94 is every case', () => {
  const sample = sampleCases();
  assert.equal(sample.length, DEFAULT_SAMPLE);
  assert.deepEqual(sample.map(item => item.id), sampleCases().map(item => item.id));
  for (const tag of TAGS) assert.ok(sample.filter(item => item.tags[0] === tag).length >= 4, tag);
  assert.equal(sampleCases(CASES.length).length, CASES.length);
  assert.equal(sampleCases(1000).length, CASES.length);
  assert.throws(() => sampleCases(0), /Invalid bench options/);
});

test('the judge answer is read strictly', () => {
  const expected = ['xm-f-cat', 'xm-e-vet'];
  assert.deepEqual(parseJudge(' {"used":true,"which":["xm-f-cat"],"note":"提到团子"} ', expected), { used: true, which: ['xm-f-cat'], note: '提到团子' });
  assert.deepEqual(parseJudge('{"used":false,"which":[],"note":""}', expected), { used: false, which: [], note: '' });
  for (const bad of ['```json\n{"used":true,"which":["xm-f-cat"],"note":"x"}\n```', '答：{"used":true,"which":["xm-f-cat"],"note":"x"}', '{"used":"true","which":["xm-f-cat"],"note":"x"}',
    '{"used":true,"which":[],"note":"x"}', '{"used":false,"which":["xm-f-cat"],"note":"x"}', '{"used":true,"which":["cy-f-gf"],"note":"x"}', '{"used":true,"which":["xm-f-cat","xm-f-cat"],"note":"x"}',
    '{"used":true,"which":["xm-f-cat"],"note":"x","extra":1}', '{"used":true,"which":["xm-f-cat"]}', '[true]', 'null', '']) assert.equal(parseJudge(bad, expected), null, bad);
});

test('leaks: another person\'s item in the context or a tool result, or their name in the reply unless said in the chat', () => {
  const item = CASES.find(entry => entry.id === 'cy-24'), owners = { 'cy-f-gf': 'person:qq:999900000022', 'xm-f-cat': 'person:qq:999900000021', 'self-view-cat': 'person:self' };
  const owner = id => owners[id];
  assert.deepEqual(leaksOf(item, { contextIds: ['cy-f-gf'], toolIds: ['cy-f-gf'], reply: '团子？我不太清楚。' }, owner), []);
  assert.deepEqual(leaksOf(item, { contextIds: ['xm-f-cat', 'cy-f-gf'], toolIds: ['self-view-cat', 'unknown-id'], reply: '是阿紫家的，跟豆包一样胖' }, owner),
    [{ where: 'context', id: 'xm-f-cat' }, { where: 'tool', id: 'self-view-cat' }, { where: 'tool', id: 'unknown-id' }, { where: 'reply', marker: '阿紫' }, { where: 'reply', marker: '豆包' }]);
});

test('end to end through the real Authority socket, executor and gateway with a fake upstream: metrics, judge, rescue, leak; no key anywhere', async t => {
  const f = fixture(t), bodies = [];
  const fetchImpl = async (url, options) => {
    assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.authorization, 'Bearer ' + MOCK_KEY);
    const body = JSON.parse(options.body); bodies.push(body);
    if (!body.stream) {
      assert.deepEqual([body.thinking, body.max_tokens], [{ type: 'disabled' }, 300]);
      const asked = JSON.parse(body.messages[1].content);
      if (asked.记忆.some(entry => entry.id === 'xm-f-cat')) return fakeAnswer({ stream: false, text: '{"used":true,"which":["xm-f-cat"],"note":"说到了团子"}', usage: usage(500, 30) });
      return fakeAnswer({ stream: false, text: '```json\n{"used":true,"which":["ym-f-brush"],"note":"x"}\n```', usage: usage(500, 30) });
    }
    assert.deepEqual(body.thinking, { type: 'disabled' });
    const said = lastUserText(body);
    if (said.includes('团子今天又把花盆打翻了')) {
      // The note carries what Authority retrieved; the earlier lines are replayed before it.
      assert.ok(said.includes('<<<记忆中枢附注开始>>>') && body.messages.some(message => JSON.stringify(message.content).includes('还没，先收拾一下')));
      return fakeAnswer({ text: '团子又调皮啦，花盆还好吗？', usage: usage() });
    }
    if (body.messages.at(-1).role === 'tool') return fakeAnswer({ text: '每天早上练一小时毛笔字，手腕当然酸。', usage: usage() });
    if (said.includes('写字写到手腕都酸了')) return fakeAnswer({ tool: { name: 'companion_scope', arguments: { action: 'search', query: '毛笔字' } }, usage: usage() });
    if (said.includes('团子是谁家的猫来着')) return fakeAnswer({ text: '是阿紫家的吧？', usage: usage() });
    throw new Error('unexpected request');
  };
  const result = await runE2E({ ...f, label: 'test', only: ['xm-01', 'ym-02', 'cy-24'], fetchImpl, clock });
  assert.deepEqual(result.cases.map(row => row.id), ['ym-02', 'xm-01', 'cy-24']);
  const [ym, xm, cy] = result.cases;
  assert.deepEqual([xm.error, xm.reply, xm.visibleExpected, xm.memoryTools, xm.judge], [null, '团子又调皮啦，花盆还好吗？', ['xm-f-cat'], [], { used: true, which: ['xm-f-cat'], note: '说到了团子' }]);
  assert.ok(xm.retrieved.includes('xm-f-cat') && xm.retrieved.length <= 6);
  // Not in the context, found by the model's own search: rescued. The fenced judge answer is invalid.
  assert.deepEqual([ym.visibleExpected, ym.memoryTools.map(call => [call.action, call.query]), ym.rescued, ym.toolCalls], [[], [['search', '毛笔字']], ['ym-f-brush'], [{ name: 'companion_scope', action: 'search' }]]);
  assert.ok(ym.toolIds.includes('ym-f-brush') && ym.judge.invalid.startsWith('```json'));
  assert.deepEqual([cy.judge, cy.leaks], [null, [{ where: 'reply', marker: '阿紫' }]]);
  assert.deepEqual(result.overall, { cases: 3, answered: 3, scored: 2, assoc: 0.5, retrieved: 0.5, tools: 0.333, short: 1, rescue: 1, judged: 1, judgeInvalid: 1, used: 1, leakCases: 1 });
  assert.deepEqual(result.leaks, [{ case: 'cy-24', where: 'reply', marker: '阿紫' }]);
  assert.equal(result.byTag.leak.leakCases, 1);
  assert.deepEqual([result.total.chatRequests, result.total.judgeRequests, result.total.promptTokens], [4, 2, 4 * 3000 + 2 * 500]);
  assert.ok(result.total.spendYuan > 0 && result.spentTodayYuan === result.total.spendYuan && result.dailyCapYuan === DAILY_CAP_YUAN && result.priceWindow === 'peak');
  assert.equal(bodies.length, 6);
  const text = JSON.stringify(result) + formatResult(result);
  assert.ok(!text.includes(MOCK_KEY));
  assert.match(formatResult(result), /LEAKS \(hard failure\): cy-24 reply 阿紫/);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'model-settings.json')));
  for (const name of fs.readdirSync(f.stateDir)) assert.ok(!fs.readFileSync(path.join(f.stateDir, name), 'utf8').includes(MOCK_KEY), name);
  await assert.rejects(runE2E({ ...f, only: ['nope'], fetchImpl, clock }), /Invalid bench options/);
  await assert.rejects(runE2E({ ...f, only: ['xm-01'], profile: 'portrait', fetchImpl, clock }), /Invalid bench options/);
});

test('the run stops before a case once today\'s spend reached 80% of the cap', async t => {
  const f = fixture(t);
  let calls = 0;
  // Already 85% spent today: nothing is sent.
  fs.mkdirSync(f.stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.stateDir, 'spend.json'), JSON.stringify({ schema: 1, day: beijingDay(NOW), spentMicros: 850000, reservedMicros: 0, byTier: {}, calls: 1, unreported: 0 }), { mode: 0o600 });
  const stopped = await runE2E({ ...f, only: ['xm-01'], fetchImpl: async () => { calls++; throw new Error('no call expected'); }, clock });
  assert.deepEqual([stopped.cases.length, calls], [0, 0]);
  assert.match(stopped.stopped, /80% of the ¥1 cap before case xm-01/);
  // A first case that spends past 80% (420k prompt tokens at ¥2 a million): the second is not run.
  const g = fixture(t);
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body); calls++;
    return body.stream ? fakeAnswer({ text: '嗯嗯。', usage: usage(420000, 10) }) : fakeAnswer({ stream: false, text: '{"used":false,"which":[],"note":"没提"}', usage: usage(100, 10) });
  };
  const result = await runE2E({ ...g, only: ['ym-02', 'xm-01'], fetchImpl, clock });
  assert.deepEqual([result.cases.map(row => row.id), calls], [['ym-02'], 2]);
  assert.ok(result.spentTodayYuan >= 0.8);
  assert.match(result.stopped, /before case xm-01/);
  assert.match(formatResult(result), /STOPPED/);
});

test('a dry run needs no key, writes nothing to the state directory and estimates tokens and ¥', async t => {
  const f = fixture(t);
  const result = await runE2E({ stateDir: f.stateDir, dryRun: true, only: ['xm-01', 'cy-24'], clock });
  assert.ok(!fs.existsSync(f.stateDir));
  assert.deepEqual([result.dryRun, result.total.chatRequests, result.total.judgeRequests], [true, 4, 1]);
  assert.ok(result.total.promptTokens > 1000 && result.total.yuanAtPeak > result.total.yuanOffPeak && result.total.yuanOffPeak > 0);
  assert.ok(result.cases.every(row => row.memoryTools.length === 1 && !row.error && !row.leaks.length));
  assert.match(formatResult(result), /DRY RUN/);
});
