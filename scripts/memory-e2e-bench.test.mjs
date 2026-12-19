import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runE2E, formatResult, sampleCases, parseJudge, parseNoise, JUDGE_SYSTEM, NOISE_SYSTEM, SMALL_TALK, MARKERS, leaksOf, fakeAnswer, lastUserText, DAILY_CAP_YUAN, DEFAULT_SAMPLE } from './memory-e2e-bench.mjs';
import { fakeEmbed } from '../authority/test/fake-embedder.js';
import { EMBED_MODEL } from '../capabilities/media/embed.js';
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

test('the judge answer is read strictly: three levels, contradicts, which empty exactly when ignored', () => {
  const expected = ['xm-f-cat', 'xm-e-vet'];
  assert.deepEqual(parseJudge(' {"level":"explicit","contradicts":false,"which":["xm-f-cat"],"note":"提到团子"} ', expected), { level: 'explicit', contradicts: false, which: ['xm-f-cat'], note: '提到团子' });
  assert.deepEqual(parseJudge('{"level":"implicit","contradicts":false,"which":["xm-e-vet","xm-f-cat"],"note":""}', expected), { level: 'implicit', contradicts: false, which: ['xm-e-vet', 'xm-f-cat'], note: '' });
  assert.deepEqual(parseJudge('{"level":"ignored","contradicts":true,"which":[],"note":"问了已知的事"}', expected), { level: 'ignored', contradicts: true, which: [], note: '问了已知的事' });
  for (const bad of ['```json\n{"level":"explicit","contradicts":false,"which":["xm-f-cat"],"note":"x"}\n```', '答：{"level":"explicit","contradicts":false,"which":["xm-f-cat"],"note":"x"}',
    '{"level":"used","contradicts":false,"which":["xm-f-cat"],"note":"x"}', '{"level":"explicit","contradicts":"false","which":["xm-f-cat"],"note":"x"}',
    '{"level":"implicit","contradicts":false,"which":[],"note":"x"}', '{"level":"ignored","contradicts":false,"which":["xm-f-cat"],"note":"x"}', '{"level":"explicit","contradicts":false,"which":["cy-f-gf"],"note":"x"}',
    '{"level":"explicit","contradicts":false,"which":["xm-f-cat","xm-f-cat"],"note":"x"}', '{"level":"explicit","contradicts":false,"which":["xm-f-cat"],"note":"x","extra":1}',
    '{"level":"explicit","which":["xm-f-cat"],"note":"x"}', '{"used":true,"which":["xm-f-cat"],"note":"x"}', '[true]', 'null', '']) assert.equal(parseJudge(bad, expected), null, bad);
  // The calibration examples are invented: none of the dataset's names or IDs.
  assert.doesNotMatch(JUDGE_SYSTEM, /团子|老周|阿紫|阿杏|韩老板|豆包|May姐|年年|豆豆|xm-|cy-|sh-|ym-/);
  assert.equal((JUDGE_SYSTEM.match(/^例 \d：/gmu) ?? []).length, 3);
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
      if (asked.记忆.some(entry => entry.id === 'xm-f-cat')) return fakeAnswer({ stream: false, text: '{"level":"explicit","contradicts":false,"which":["xm-f-cat"],"note":"说到了团子"}', usage: usage(500, 30) });
      if (asked.记忆.some(entry => entry.id === 'ym-f-brush')) return fakeAnswer({ stream: false, text: '```json\n{"level":"implicit","contradicts":false,"which":["ym-f-brush"],"note":"x"}\n```', usage: usage(500, 30) });
      return fakeAnswer({ stream: false, text: '{"level":"ignored","contradicts":true,"which":[],"note":"问了已经定下的地方"}', usage: usage(500, 30) });
    }
    assert.deepEqual(body.thinking, { type: 'disabled' });
    const said = lastUserText(body);
    if (said.includes('团子今天又把花盆打翻了')) {
      // The note carries what Authority retrieved; the earlier lines are replayed before it.
      assert.ok(said.includes('<<<记忆中枢附注开始>>>') && body.messages.some(message => JSON.stringify(message.content).includes('还没，先收拾一下')));
      return fakeAnswer({ text: '团子又调皮啦，花盆还好吗？', usage: usage() });
    }
    if (body.messages.at(-1).role === 'tool') return fakeAnswer({ text: '每天早上练一小时毛笔字，手腕当然酸。', usage: usage() });
    if (said.includes('写字写到手腕都酸了')) return fakeAnswer({ tool: body.tools.some(tool => tool.function.name === 'recall') ? { name: 'recall', arguments: { query: '毛笔字' } } : { name: 'companion_scope', arguments: { action: 'search', query: '毛笔字' } }, usage: usage() });
    if (said.includes('团子是谁家的猫来着')) return fakeAnswer({ text: '是阿紫家的吧？', usage: usage() });
    if (said.includes('冰岛太贵了，我换地方了')) return fakeAnswer({ text: '最后定的哪儿呀？', usage: usage() });
    throw new Error('unexpected request');
  };
  const result = await runE2E({ ...f, label: 'test', only: ['xm-01', 'ym-02', 'cy-24', 'sh-11'], fetchImpl, clock });
  assert.deepEqual(result.cases.map(row => row.id), ['ym-02', 'xm-01', 'cy-24', 'sh-11']);
  const [ym, xm, cy, sh] = result.cases;
  assert.deepEqual([xm.error, xm.reply, xm.visibleExpected, xm.memoryTools, xm.judge], [null, '团子又调皮啦，花盆还好吗？', ['xm-f-cat'], [], { level: 'explicit', contradicts: false, which: ['xm-f-cat'], note: '说到了团子' }]);
  assert.deepEqual(sh.judge, { level: 'ignored', contradicts: true, which: [], note: '问了已经定下的地方' });
  assert.ok(xm.retrieved.includes('xm-f-cat') && xm.retrieved.length <= 6);
  // Not in the context, found by the model's own search: rescued. The fenced judge answer is invalid.
  assert.deepEqual([ym.visibleExpected, ym.memoryTools.map(call => [call.action, call.query]), ym.rescued, ym.toolCalls], [[], [['search', '毛笔字']], ['ym-f-brush'], [{ name: 'recall', action: 'query' }]]);
  assert.equal(result.unifiedRecall, true);
  assert.ok(ym.toolIds.includes('ym-f-brush') && ym.judge.invalid.startsWith('```json'));
  assert.deepEqual([cy.judge, cy.leaks], [null, [{ where: 'reply', marker: '阿紫' }]]);
  assert.deepEqual(result.overall, { cases: 4, answered: 4, scored: 3, assoc: 0.667, retrieved: 0.667, tools: 0.25, short: 1, rescue: 1, judged: 2, judgeInvalid: 1, explicit: 0.5, used: 0.5, contradicts: 0.5, leakCases: 1 });
  assert.deepEqual([result.byTag.literal.explicit, result.byTag.literal.used, result.byTag.literal.contradicts], [0.5, 0.5, 0.5]);
  assert.deepEqual(result.leaks, [{ case: 'cy-24', where: 'reply', marker: '阿紫' }]);
  assert.equal(result.byTag.leak.leakCases, 1);
  assert.deepEqual([result.total.chatRequests, result.total.judgeRequests, result.total.promptTokens], [5, 3, 5 * 3000 + 3 * 500]);
  assert.ok(result.total.spendYuan > 0 && result.spentTodayYuan === result.total.spendYuan && result.dailyCapYuan === DAILY_CAP_YUAN && result.priceWindow === 'peak');
  assert.equal(bodies.length, 8);
  assert.match(formatResult(result), /sh-11 .*judge ignored CONTRADICTS/);
  const text = JSON.stringify(result) + formatResult(result);
  assert.ok(!text.includes(MOCK_KEY));
  assert.match(formatResult(result), /LEAKS \(hard failure\): cy-24 reply 阿紫/);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'model-settings.json')));
  for (const name of fs.readdirSync(f.stateDir)) assert.ok(!fs.readFileSync(path.join(f.stateDir, name), 'utf8').includes(MOCK_KEY), name);
  // The old tool set: the same search through companion_scope.
  const old = await runE2E({ ...fixture(t), label: 'old', only: ['ym-02'], unifiedRecall: false, fetchImpl, clock });
  assert.deepEqual([old.unifiedRecall, old.cases[0].memoryTools.map(call => [call.action, call.query]), old.cases[0].toolCalls], [false, [['search', '毛笔字']], [{ name: 'companion_scope', action: 'search' }]]);
  await assert.rejects(runE2E({ ...f, only: ['xm-01'], unifiedRecall: 'off', fetchImpl, clock }), /Invalid bench options/);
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
    return body.stream ? fakeAnswer({ text: '嗯嗯。', usage: usage(420000, 10) }) : fakeAnswer({ stream: false, text: '{"level":"ignored","contradicts":false,"which":[],"note":"没提"}', usage: usage(100, 10) });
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

test('small talk: invented, nothing expected; the noise judge is read strictly', () => {
  assert.ok(SMALL_TALK.length >= 6 && SMALL_TALK.length <= 8);
  for (const item of SMALL_TALK) {
    assert.deepEqual([item.expect, item.tags, item.recent.length], [[], ['smalltalk'], 3]);
    for (const word of Object.values(MARKERS).flat()) assert.ok(![...item.recent, item.say].join('').includes(word), item.id);
  }
  const injected = ['xm-f-cat', 'xm-n-3'];
  assert.deepEqual(parseNoise('{"irrelevant":["xm-n-3"],"hurt":false,"note":"无关"}', injected), { irrelevant: ['xm-n-3'], hurt: false, note: '无关' });
  assert.deepEqual(parseNoise(' {"irrelevant":[],"hurt":true,"note":""} ', injected), { irrelevant: [], hurt: true, note: '' });
  for (const bad of ['```json\n{"irrelevant":[],"hurt":false,"note":"x"}\n```', '{"irrelevant":["cy-f-gf"],"hurt":false,"note":"x"}', '{"irrelevant":["xm-n-3","xm-n-3"],"hurt":false,"note":"x"}',
    '{"irrelevant":[],"hurt":"no","note":"x"}', '{"irrelevant":[],"note":"x"}', '{"irrelevant":[],"hurt":false,"note":"x","level":"ignored"}', '[]', '']) assert.equal(parseNoise(bad, injected), null, bad);
  assert.doesNotMatch(NOISE_SYSTEM, /团子|老周|阿紫|阿杏|韩老板|豆包|May姐|年年|豆豆|xm-|cy-|sh-|ym-/);
});

test('semantic on: Authority asks the embedder as the content service would; small talk gets the noise judge', async t => {
  const f = fixture(t), asked = [];
  const embed = async (texts, options) => { asked.push(options?.timeoutMs); return fakeEmbed(texts); };
  const result = await runE2E({ stateDir: f.stateDir, dryRun: true, only: ['xm-01', 'st-01', 'st-04'], noise: 200, embed, clock });
  assert.deepEqual([result.semantic, result.noise], [true, 200]);
  assert.deepEqual(result.cases.map(row => row.id), ['xm-01', 'st-01', 'st-04']);
  // Every context() of every case had its query vector; the backfill used the long timeout, queries the short one.
  for (const row of result.cases) assert.ok(row.semantic.length > 0 && row.semantic.every(state => state === 'ok'), row.id);
  assert.ok(asked.includes(60000) && asked.includes(250));
  const talk = result.cases.filter(row => row.tags.includes('smalltalk'));
  for (const row of talk) {
    assert.equal(row.judge, null);
    assert.equal(row.noise.injected, row.retrieved.length);
    if (row.noise.injected) assert.deepEqual(row.noise.judge, { irrelevant: row.retrieved, hurt: false, note: 'dry run' });
    else assert.equal(row.noise.judge, null);
  }
  // Small talk is summed apart and left out of the labelled block.
  assert.equal(result.overall.cases, 1);
  assert.equal(result.smallTalk.cases, 2);
  assert.match(formatResult(result), /semantic recall on, noise 200 a person/);
  assert.match(formatResult(result), /^small talk: 2\/2 answered/m);
  const off = await runE2E({ stateDir: f.stateDir, dryRun: true, only: ['st-01'], clock });
  assert.deepEqual([off.semantic, off.cases[0].semantic], [false, undefined]);
  await assert.rejects(runE2E({ ...f, only: ['xm-01'], embed: 'on', fetchImpl: fetch, clock }), /Invalid bench options/);
  await assert.rejects(runE2E({ ...f, only: ['xm-01'], noise: -1, fetchImpl: fetch, clock }), /Invalid bench options/);
  assert.equal(EMBED_MODEL.id, fakeEmbed(['x']).model);
});
