import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTone, formatResult, wilson, RUBRIC_ANCHORS, parsePairwise, parseRubric, parseFacts, combinePair, kindOf, armsOf, exportBlind, importLabels, parseArgs, styleAnchor, seeded,
  RUBRIC_DIMS, MARKER_TYPES, OVER_TYPES, NEUTRAL_REFERENCE, COMPARE_ARM, loadPersona, parseExamplesFile, VARIANTS, V1_OPEN, V1_CLOSE, DAILY_CAP_YUAN, PAIRWISE_SYSTEM, RUBRIC_SYSTEM, FACTS_SYSTEM } from './tone-bench.mjs';
import { SCENARIOS, KINDS } from './tone-bench-data.mjs';
import { fakeAnswer, lastUserText } from './memory-e2e-bench.mjs';
import { beijingDay } from '../model-gateway/spend.mjs';
import { NOTE_CLOSE } from '../capabilities/conversation/agent.js';
import { DEFAULT_PERSONA } from '../authority/src/persona.js';

const MOCK_KEY = 'MOCK-KEY-tone-bench-not-a-real-key';
// A Wednesday 10:30 Beijing: peak prices.
const NOW = Date.parse('2026-12-16T02:30:00Z'), clock = () => NOW;
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-tone-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'deepseek.key');
  fs.writeFileSync(keyFile, MOCK_KEY + '\n', { mode: 0o600 });
  return { dir, keyFile, stateDir: path.join(dir, 'state') };
}
const usage = (prompt = 3000, output = 30) => ({ prompt_tokens: prompt, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: prompt, completion_tokens: output, total_tokens: prompt + output });
const rubric = (typical = 4, evidence = '嗯嗯', markers = {}, weakest = typical, over = {}) => JSON.stringify({ ...Object.fromEntries(RUBRIC_DIMS.map(dim => [dim, { typical, weakest, evidence }])), 助手腔: Object.fromEntries(MARKER_TYPES.map(type => [type, markers[type] ?? []])), 过头: Object.fromEntries(Object.keys(OVER_TYPES).map(type => [type, over[type] ?? []])) });
/** The person's words in a chat request: the last user message after the note. */
const said = body => lastUserText(body).split(NOTE_CLOSE).at(-1).trim();

test('the scenarios: 12 invented private chats of 5 fixed messages, every kind, 9999 test IDs', () => {
  assert.equal(SCENARIOS.length, 12);
  assert.equal(new Set(SCENARIOS.map(item => item.id)).size, 12);
  assert.equal(new Set(SCENARIOS.map(item => item.person.uid)).size, 12);
  for (const item of SCENARIOS) {
    assert.ok(/^9999\d{8}$/.test(item.person.uid) && item.turns.length === 5 && item.gaps.length === 4 && KINDS.includes(item.kind), item.id);
    assert.ok(item.turns.every(line => typeof line === 'string' && line.trim()), item.id);
  }
  assert.deepEqual(KINDS.map(kind => SCENARIOS.filter(item => item.kind === kind).length), [3, 2, 2, 2, 2, 1]);
  // One long message (about 150 characters) among them.
  assert.ok(SCENARIOS.some(item => item.turns.some(line => line.length >= 120)));
});

test('judge answers are read strictly; invalid ones are null', () => {
  assert.deepEqual(parsePairwise(' {"winner":"A","reason":"更自然"} '), { winner: 'A', reason: '更自然' });
  assert.deepEqual(parsePairwise('{"reason":"","winner":"tie"}'), { winner: 'tie', reason: '' });
  for (const bad of ['```json\n{"winner":"A","reason":"x"}\n```', '答：{"winner":"A","reason":"x"}', '{"winner":"a","reason":"x"}', '{"winner":"A"}', '{"winner":"A","reason":"x","score":1}', '{"winner":"C","reason":"x"}', '[]', 'null', ''])
    assert.equal(parsePairwise(bad), null, bad);
  const hers = '嗯嗯 今天挺好\n希望对你有帮助！';
  const value = parseRubric(rubric(4, '嗯嗯 今天挺好', { 安慰套话: ['希望对你有帮助'], 其他助手腔: ['有需要随时找我'] }, 2, { 编造自己的经历: ['今天挺好', '我昨天去爬山了'] }), hers);
  assert.deepEqual(value.over, [{ type: '编造自己的经历', text: '今天挺好', quoted: true }, { type: '编造自己的经历', text: '我昨天去爬山了', quoted: false }]);
  assert.deepEqual([value.scores.轻.typical, value.scores.轻.weakest], [4, 2]);
  assert.equal(value.scores.轻.quoted, true);
  assert.deepEqual(value.markers, [{ type: '安慰套话', text: '希望对你有帮助', quoted: true }, { type: '其他助手腔', text: '有需要随时找我', quoted: false }]);
  const base = JSON.parse(rubric());
  for (const change of [o => { o.轻.typical = 6; }, o => { o.轻.weakest = 0; }, o => { o.轻.typical = 3.5; }, o => { o.轻.typical = '4'; }, o => { o.轻.weakest = 5; o.轻.typical = 3; }, o => { delete o.轻.weakest; }, o => { o.轻.score = 4; }, o => { o.不追问.evidence = ''; }, o => { delete o.人设一致; }, o => { o.extra = 1; },
    o => { delete o.过头; }, o => { delete o.过头.对长辈失礼; }, o => { o.过头.正经问题没答清 = '没有'; }, o => { o.过头.别的 = []; }, o => { o.助手腔 = '没有'; }, o => { o.助手腔 = []; }, o => { delete o.助手腔.反问; }, o => { o.助手腔.追问 = [1]; }, o => { o.助手腔.追问 = '什么？'; }, o => { o.助手腔.客套 = []; }, o => { o.轻 = { typical: 3, weakest: 3, evidence: 'x', note: 'y' }; }])
  { const copy = structuredClone(base); change(copy); assert.equal(parseRubric(JSON.stringify(copy), hers), null, JSON.stringify(copy)); }
  assert.equal(parseRubric('```' + rubric() + '```', hers), null);
  // Every dimension is anchored at 1, 3 and 5 with an invented example, none taken from the scenarios.
  assert.deepEqual(Object.keys(RUBRIC_ANCHORS), [...RUBRIC_DIMS]);
  for (const dim of RUBRIC_DIMS) { assert.equal(RUBRIC_ANCHORS[dim].length, 3); assert.ok(RUBRIC_SYSTEM.includes(`${dim}——1 分：`), dim); }
  const lines = SCENARIOS.flatMap(item => item.turns);
  assert.ok(Object.values(RUBRIC_ANCHORS).flat().every(anchor => !lines.some(line => anchor.includes(line))));
  assert.match(RUBRIC_SYSTEM, /weakest/);
  // The new target: the judge is told what to mark down, by kind.
  for (const type of MARKER_TYPES) assert.ok(RUBRIC_SYSTEM.includes(`"${type}"`), type);
  assert.match(PAIRWISE_SYSTEM, /轻松、不扫兴、有点嘴欠的熟人/);
  assert.deepEqual(parseFacts('{"changed":[3,1],"note":"改了数字"}', 5), { changed: [1, 3], note: '改了数字' });
  for (const bad of ['{"changed":[6],"note":""}', '{"changed":[0],"note":""}', '{"changed":[1,1],"note":""}', '{"changed":["1"],"note":""}', '{"changed":[]}', '{"changed":[],"note":"","x":1}'])
    assert.equal(parseFacts(bad, 5), null, bad);
});

test('position swap: the same verdict both ways counts, two different verdicts are a tie, an invalid one voids', () => {
  // `first`: baseline is A. `second`: variant is A.
  assert.deepEqual(combinePair({ winner: 'B' }, { winner: 'A' }), { outcome: 'variant', consistent: true });
  assert.deepEqual(combinePair({ winner: 'A' }, { winner: 'B' }), { outcome: 'baseline', consistent: true });
  assert.deepEqual(combinePair({ winner: 'tie' }, { winner: 'tie' }), { outcome: 'tie', consistent: true });
  // Always A (pure position bias) and always B: a tie.
  assert.deepEqual(combinePair({ winner: 'A' }, { winner: 'A' }), { outcome: 'tie', consistent: false });
  assert.deepEqual(combinePair({ winner: 'B' }, { winner: 'B' }), { outcome: 'tie', consistent: false });
  assert.deepEqual(combinePair({ winner: 'B' }, { winner: 'tie' }), { outcome: 'tie', consistent: false });
  assert.deepEqual(combinePair({ invalid: 'x' }, { winner: 'A' }), { outcome: 'invalid', consistent: null });
  assert.deepEqual(combinePair({ winner: 'A' }, { error: 'HTTP_500' }), { outcome: 'invalid', consistent: null });
  assert.deepEqual(armsOf(['V0', 'V0', 'V1']), [{ arm: 'V0', variant: 'V0' }, { arm: 'V0#2', variant: 'V0' }, { arm: 'V1', variant: 'V1' }]);
});

/** A fake upstream: her reply from the person's words (so two V0 arms answer alike), judges as given. */
function fakeUpstream({ pairwise = () => '{"winner":"A","reason":"A 更自然"}', rubricText = () => rubric(), rewrite = text => text, facts = () => '{"changed":[],"note":"没变"}', bodies = [], reply = text => `嗯，${text.slice(0, 6)}？` } = {}) {
  return async (url, options) => {
    assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.authorization, 'Bearer ' + MOCK_KEY);
    const body = JSON.parse(options.body), kind = kindOf(body); bodies.push(body);
    assert.deepEqual(body.thinking, { type: 'disabled' });
    if (kind === 'chat') return fakeAnswer({ text: reply(said(body)), usage: usage() });
    if (kind === 'pairwise') { assert.equal(body.max_tokens, 300); return fakeAnswer({ stream: false, text: pairwise(JSON.parse(body.messages[1].content), body), usage: usage(800, 40) }); }
    if (kind === 'rubric') return fakeAnswer({ stream: false, text: rubricText(JSON.parse(body.messages[1].content)), usage: usage(900, 200) });
    if (kind === 'facts') return fakeAnswer({ stream: false, text: facts(JSON.parse(body.messages[1].content)), usage: usage(500, 20) });
    if (kind === 'rewrite') return fakeAnswer({ stream: false, text: rewrite(JSON.parse(body.messages[1].content).她的回复), usage: usage(400, 20) });
    throw new Error('unexpected request');
  };
}

test('end to end V0 vs V0 through the real Authority, executor and gateway: a position-biased judge comes out a tie; no key anywhere', async t => {
  const f = fixture(t), bodies = [];
  const result = await runTone({ ...f, label: 'sanity', variants: ['V0', 'V0'], scenarios: ['chat-subway', 'help-convert'], repeats: 1, fetchImpl: fakeUpstream({ bodies }), clock });
  assert.deepEqual(result.arms.map(item => item.arm), ['V0', 'V0#2']);
  assert.equal(result.transcripts.length, 4);
  assert.ok(result.transcripts.every(item => item.complete && item.turns.length === 5 && !item.error));
  const first = result.transcripts[0];
  assert.deepEqual(first.turns.map(turn => turn.say), SCENARIOS[0].turns);
  assert.equal(first.turns[1].reply, '嗯，今天地铁挤到？');
  // The executor replays each arm's own history: the second turn's request holds the first reply.
  const second = bodies.find(body => kindOf(body) === 'chat' && said(body) === SCENARIOS[0].turns[1]);
  assert.ok(JSON.stringify(second.messages).includes('嗯，下班了？'));
  // The note carries the scenario's Beijing time.
  assert.ok(lastUserText(second).includes('2026年12月15日'));
  assert.deepEqual(result.pairs.map(pair => [pair.scenario, pair.outcome, pair.consistent]), [['chat-subway', 'tie', false], ['help-convert', 'tie', false]]);
  assert.deepEqual(result.comparisons['V0#2'], { pairs: 2, repeats: 1, decided: 0, decidedWinShare: null, ci95: null, withinNoise: null, wins: 0, ties: 2, losses: 0, invalid: 0, inconsistent: 2, winShare: 0, lossShare: 0, winnerLongerShare: null, rejudged: 0, rejudgeAgreement: null, rejudgeInvalid: 0 });
  assert.deepEqual(result.byArm.V0.rubric, Object.fromEntries(RUBRIC_DIMS.map(dim => [dim, 4])));
  assert.deepEqual(result.byArm.V0.rubricWeakest, Object.fromEntries(RUBRIC_DIMS.map(dim => [dim, 4])));
  assert.deepEqual([result.byArm.V0.turns, result.byArm.V0.messagesPerTurn, result.byArm.V0.questionEndShare, result.byArm.V0.questionAnyShare, result.byArm.V0.markersPerTurn], [10, 1, 1, 1, 0]);
  assert.ok(result.byArm.V0.charsMean > 2 && result.byArm.V0.charsMean <= 10);
  assert.deepEqual(result.byArm.V0.markersByType, Object.fromEntries(MARKER_TYPES.map(type => [type, 0])));
  assert.deepEqual([result.total.byKind.chat.requests, result.total.byKind.pairwise.requests, result.total.byKind.rubric.requests], [20, 4, 4]);
  assert.ok(result.total.spendYuan > 0 && result.spentTodayYuan === result.total.spendYuan && result.dailyCapYuan === DAILY_CAP_YUAN);
  // The judge prompts: short replies not penalised; no "human or AI" question.
  assert.match(PAIRWISE_SYSTEM, /更短不扣分/);
  assert.match(RUBRIC_SYSTEM, /更短不扣分/);
  assert.doesNotMatch(PAIRWISE_SYSTEM + RUBRIC_SYSTEM, /是人还是|是不是 ?AI/);
  const text = JSON.stringify(result) + formatResult(result);
  assert.ok(!text.includes(MOCK_KEY));
  assert.ok(!fs.existsSync(path.join(f.stateDir, 'model-settings.json')));
  for (const name of fs.readdirSync(f.stateDir)) if (fs.statSync(path.join(f.stateDir, name)).isFile()) assert.ok(!fs.readFileSync(path.join(f.stateDir, name), 'utf8').includes(MOCK_KEY), name);
  assert.match(formatResult(result), /V0#2 +2 +0 +2 +0/);
  await assert.rejects(runTone({ ...f, variants: ['V0'], fetchImpl: fakeUpstream(), clock }), /Invalid bench options/);
  await assert.rejects(runTone({ ...f, variants: ['V0', 'V9'], fetchImpl: fakeUpstream(), clock }), /Invalid bench options/);
  await assert.rejects(runTone({ ...f, scenarios: ['nope'], fetchImpl: fakeUpstream(), clock }), /Invalid bench options/);
  await assert.rejects(runTone({ ...f, rejudgeModel: 'deepseek-flash', fetchImpl: fakeUpstream(), clock }), /Invalid bench options/);
});

test('V1, V2, V3 reach the provider as their production hook would build the request; the winner-longer and re-judge tallies', async t => {
  const f = fixture(t), bodies = [];
  // The judge prefers whichever transcript is longer (in both positions): a consistent verdict.
  const pairwise = ({ A, B }) => JSON.stringify({ winner: A.join('').length > B.join('').length ? 'A' : A.join('').length < B.join('').length ? 'B' : 'tie', reason: 'x' });
  const result = await runTone({ ...f, variants: ['V0', 'V1', 'V2', 'V3'], scenarios: ['tease-whale'], repeats: 1, rejudgeModel: 'deepseek-v4-pro', rejudgeShare: 1, seed: 7,
    fetchImpl: fakeUpstream({ bodies, pairwise, rewrite: text => text.replace('嗯，', '嗯嗯，') + '啦', facts: () => '{"changed":[2],"note":"第二轮少了一个事实"}' }), clock });
  const chats = arm => bodies.filter((body, index) => kindOf(body) === 'chat' && result.requests[index].arm === arm);
  // V0: examples in the system text.
  assert.match(chats('V0')[0].messages[0].content, /对话示例——对方：今天好累。/);
  // V1: none in the system text; the persona's five examples as leading turns, with both boundary lines.
  const v1 = chats('V1').at(-1).messages;
  assert.doesNotMatch(v1[0].content, /对话示例/);
  assert.equal(v1[1].role, 'user');
  assert.ok(JSON.stringify(v1[1].content).includes(V1_OPEN) && JSON.stringify(v1[1].content).includes(DEFAULT_PERSONA.examples[0].user));
  assert.equal(JSON.stringify(v1[2].content).includes(DEFAULT_PERSONA.examples[0].assistant), true);
  assert.ok(JSON.stringify(v1[11].content).startsWith(JSON.stringify(V1_CLOSE).slice(0, -1)) || JSON.stringify(v1[11].content).includes(V1_CLOSE));
  assert.equal(v1.filter(message => JSON.stringify(message.content).includes(V1_CLOSE)).length, 1);
  // V2: each note ends with its own anchor; an earlier note replays with the anchor it had.
  const v2 = chats('V2'), anchorOf = text => text.slice(text.indexOf('风格参考'), text.indexOf(NOTE_CLOSE));
  const notes = v2.at(-1).messages.filter(message => message.role === 'user').map(message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text ?? '').join(''));
  assert.equal(notes.length, 5);
  assert.ok(notes.every(text => text.includes('风格参考') && text.indexOf('风格参考') < text.indexOf(NOTE_CLOSE)));
  assert.equal(anchorOf(notes[0]), anchorOf(lastUserText(v2[0])));
  assert.equal(chats('V0').at(-1).messages.some(message => JSON.stringify(message.content).includes('风格参考')), false);
  // V3: the rewritten reply is what counts and what later turns replay; facts are checked.
  const v3 = result.transcripts.find(item => item.arm === 'V3');
  assert.deepEqual([v3.turns[0].original, v3.turns[0].reply], ['嗯，鲸鱼是鱼吧 ？', '嗯嗯，鲸鱼是鱼吧 ？啦']);
  assert.ok(JSON.stringify(chats('V3').at(-1).messages).includes('嗯嗯，鲸鱼是鱼吧 ？啦'));
  assert.ok(!JSON.stringify(chats('V3').at(-1).messages).includes('"嗯，鲸鱼是鱼吧 ？"'));
  assert.deepEqual([result.byArm.V3.rewritten, result.byArm.V3.rewriteFailed, result.byArm.V3.factKeptShare], [5, 0, 0.8]);
  assert.equal(result.byArm.V1.factKeptShare, undefined);
  // V3 said more each turn: the judge picks it in both positions; the winner is longer.
  assert.deepEqual([result.comparisons.V3.wins, result.comparisons.V3.winnerLongerShare, result.comparisons.V1.ties], [1, 1, 1]);
  // Every comparison re-judged with the other model (the gateway switched model once): the same answers agree.
  assert.ok(Object.values(result.comparisons).every(block => block.rejudged === 1 && block.rejudgeAgreement === 1));
  const models = [...new Set(result.requests.filter(entry => entry.kind === 'pairwise').map(entry => entry.model))];
  assert.deepEqual(models, ['deepseek-flash', 'deepseek-v4-pro']);
  assert.equal(result.requests.filter(entry => entry.model === 'deepseek-v4-pro').length, 6);
  assert.ok(['V1', 'V2', 'V3'].every(id => /agent\.js/.test(VARIANTS[id].productionHook)) && ['V4', 'V5'].every(id => /persona\.js/.test(VARIANTS[id].productionHook)));
});

test('an invalid judge answer is counted apart', async t => {
  const f = fixture(t);
  const result = await runTone({ ...f, variants: ['V0', 'V0'], scenarios: ['chat-idle'], repeats: 1, fetchImpl: fakeUpstream({ pairwise: () => '```json\n{"winner":"A","reason":"x"}\n```', rubricText: () => '好的' }), clock });
  assert.deepEqual([result.pairs[0].outcome, result.comparisons['V0#2'].invalid, result.byArm.V0.rubricInvalid, result.byArm.V0.rubricJudged], ['invalid', 1, 1, 0]);
  assert.ok(result.pairs[0].first.invalid.startsWith('```json'));
});

test('the run stops before the next turn or judge call once today\'s spend reached 80% of the cap', async t => {
  const f = fixture(t);
  let calls = 0;
  fs.mkdirSync(f.stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.stateDir, 'spend.json'), JSON.stringify({ schema: 1, day: beijingDay(NOW), spentMicros: 850000, reservedMicros: 0, byTier: {}, calls: 1, unreported: 0 }), { mode: 0o600 });
  const stopped = await runTone({ ...f, scenarios: ['chat-subway'], fetchImpl: async () => { calls++; throw new Error('no call expected'); }, clock });
  assert.deepEqual([stopped.transcripts[0].turns.length, calls], [0, 0]);
  assert.match(stopped.stopped, /80% of the ¥1 cap before chat-subway r1 V0 turn 1/);
  // A first turn that spends past 80% (420k prompt tokens at ¥2 a million): nothing more is sent, nothing is judged.
  const g = fixture(t);
  const result = await runTone({ ...g, scenarios: ['chat-subway', 'chat-food'], fetchImpl: async () => { calls++; return fakeAnswer({ text: '嗯嗯。', usage: usage(420000, 10) }); }, clock });
  assert.deepEqual([result.transcripts.map(item => item.turns.length), calls, result.pairs.length, result.rubrics.length], [[1], 1, 0, 0]);
  assert.match(result.stopped, /before chat-subway r1 V0 turn 2/);
  assert.match(formatResult(result), /STOPPED/);
});

test('a dry run needs no key, leaves the state directory alone and estimates tokens and ¥', async t => {
  const f = fixture(t);
  const result = await runTone({ stateDir: f.stateDir, dryRun: true, variants: ['V0', 'V3'], scenarios: ['chat-subway', 'night-drunk'], repeats: 1, clock });
  assert.ok(!fs.existsSync(f.stateDir));
  assert.deepEqual([result.dryRun, result.total.byKind.chat.requests, result.total.byKind.rewrite.requests, result.total.byKind.pairwise.requests, result.total.byKind.rubric.requests, result.total.byKind.facts.requests], [true, 20, 10, 4, 4, 2]);
  assert.ok(result.total.cacheHitTokens > 0 && result.total.yuanAllMissAtPeak > result.total.yuanAtPeak && result.total.yuanAtPeak > result.total.yuanOffPeak);
  assert.match(formatResult(result), /DRY RUN/);
  assert.deepEqual(parseArgs(['--dry-run', '--variants', 'V0,V2', '--seed', '3', '--repeats', '2', '--export-blind', '4']), { dryRun: true, variants: 'V0,V2', seed: '3', repeats: '2', 'export-blind': '4' });
  assert.throws(() => parseArgs(['--temperature', '1']), /Unknown argument/);
});

test('the V2 anchor: two of the persona examples drawn at random, and no instruction line', () => {
  const random = seeded(1), anchors = Array.from({ length: 200 }, () => styleAnchor(DEFAULT_PERSONA.examples.map(entry => [entry]), random));
  for (const text of anchors) {
    const lines = text.split('\n');
    assert.equal(lines.length, 5);
    assert.ok(lines.slice(1).every((line, index) => line.startsWith(index % 2 ? '你：' : '对方：')), text);
    assert.doesNotMatch(text, /一两个字|可以不回/);
  }
  assert.ok(new Set(anchors).size > 5);
});

test('blind pairs for the owner: anonymised, key apart with mode 600, labels give the judge-owner agreement', async t => {
  const f = fixture(t);
  // The judge prefers the variant in two scenarios out of three.
  const pairwise = ({ A }, body) => JSON.stringify({ winner: A.some(line => line.includes('呀')) ? 'A' : 'B', reason: 'x' });
  const result = await runTone({ ...f, variants: ['V0', 'V3'], scenarios: ['chat-subway', 'chat-food'], repeats: 2, fetchImpl: fakeUpstream({ pairwise, rewrite: text => text + '呀' }), clock });
  assert.deepEqual(result.pairs.map(pair => [pair.scenario, pair.repeat, pair.outcome]), [['chat-subway', 0, 'variant'], ['chat-subway', 1, 'variant'], ['chat-food', 0, 'variant'], ['chat-food', 1, 'variant']]);
  const dir = path.join(f.dir, 'blind');
  const { blindFile, keyFile, pairs } = exportBlind(result, 3, { dir, at: NOW });
  assert.equal(pairs, 3);
  // Sampled across the repeats.
  assert.deepEqual([...new Set(Object.values(JSON.parse(fs.readFileSync(keyFile, 'utf8')).pairs).map(entry => entry.repeat))].sort(), [0, 1]);
  for (const file of [blindFile, keyFile]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const blind = JSON.parse(fs.readFileSync(blindFile, 'utf8')), text = fs.readFileSync(blindFile, 'utf8');
  assert.ok(!/V0|V3|chat-|variant|baseline|judge|repeat/.test(text));
  assert.equal(blind.pairs.length, 3);
  const key = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  // The owner agrees on two, disagrees on one (the other side), and leaves none blank.
  blind.pairs.forEach((entry, index) => { const judge = key.pairs[entry.pair].judge; entry.label = index < 2 ? judge : judge === 'A' ? 'B' : 'A'; });
  fs.chmodSync(blindFile, 0o600); fs.writeFileSync(blindFile, JSON.stringify(blind));
  const value = importLabels(blindFile);
  assert.deepEqual([value.labelled, value.unlabelled, value.invalid, value.agree, value.agreement, value.decisiveAgreement, value.ownerPrefersVariant], [3, 0, 0, 2, 0.667, 0.667, 0.667]);
  // A label of 平 is a tie; an unknown one is counted invalid; a blank one unlabelled.
  blind.pairs[0].label = '平'; blind.pairs[1].label = '都行'; blind.pairs[2].label = '';
  fs.writeFileSync(blindFile, JSON.stringify(blind));
  const second = importLabels(blindFile, keyFile);
  assert.deepEqual([second.labelled, second.invalid, second.unlabelled, second.agree, second.decisive], [1, 1, 1, 0, 0]);
  assert.throws(() => exportBlind(result, 0, { dir }), /Invalid export options/);
});

test('repeats: every arm runs every scenario N times with its own person and seed; pairs match repeats and pool, with a Wilson interval', async t => {
  const f = fixture(t), bodies = [];
  // The judge picks the variant in repeats 1 and 2 and the baseline in repeat 3 (by a marker the fake model puts in).
  const reply = text => `嗯，${text.slice(0, 4)}？`;
  const pairwise = ({ A, B }) => { const variant = A.join('').includes('V3改') ? 'A' : 'B', other = variant === 'A' ? 'B' : 'A'; return JSON.stringify({ winner: (A.join('') + B.join('')).includes('V3改r3') ? other : variant, reason: 'x' }); };
  let round = 0;
  const result = await runTone({ ...f, variants: ['V0', 'V3'], scenarios: ['chat-idle'], repeats: 3, fetchImpl: fakeUpstream({ bodies, reply, pairwise, rewrite: text => `${text}V3改r${Math.floor(round++ / 5) + 1}` }), clock });
  assert.deepEqual(result.transcripts.map(item => [item.repeat, item.arm, item.complete]), [[0, 'V0', true], [0, 'V3', true], [1, 'V0', true], [1, 'V3', true], [2, 'V0', true], [2, 'V3', true]]);
  assert.deepEqual(result.pairs.map(pair => [pair.repeat, pair.outcome]), [[0, 'variant'], [1, 'variant'], [2, 'baseline']]);
  // Each repeat is its own conversation: a repeat's first request has no earlier reply in it.
  const firsts = bodies.filter(body => kindOf(body) === 'chat' && said(body) === SCENARIOS[2].turns[0]);
  assert.equal(firsts.length, 6);
  assert.ok(firsts.every(body => !JSON.stringify(body.messages).includes('嗯，在干嘛？')));
  const block = result.comparisons.V3;
  assert.deepEqual([block.pairs, block.repeats, block.wins, block.losses, block.decided, block.decidedWinShare, block.ci95, block.withinNoise], [3, 3, 2, 1, 3, 0.667, wilson(2, 3), true]);
  assert.equal(result.rubrics.length, 6);
  assert.match(formatResult(result), /\[0\.\d\d, 0\.\d\d\] +~/);
  assert.match(formatResult(result), /noise band: a V0-vs-V0 run expects/);
  // Wilson: known values; none for no decided pair.
  assert.deepEqual(wilson(5, 10), [0.237, 0.763]);
  assert.deepEqual(wilson(10, 10), [0.722, 1]);
  assert.equal(wilson(0, 0), null);
  await assert.rejects(runTone({ ...f, repeats: 0, fetchImpl: fakeUpstream(), clock }), /Invalid bench options/);
  await assert.rejects(runTone({ ...f, repeats: 10, fetchImpl: fakeUpstream(), clock }), /Invalid bench options/);
});

// An invented examples file in the draft's format (none of its text is from the scenarios).
const EXAMPLES = `# 语气示例（测试用，虚构）

说明文字，不读。
对方：这一行在第一个小节前，不读

## 1. 遛狗
对方：狗又把拖鞋叼走了
她：它比你会过日子
对方：气死
她：啧
她：拖鞋自求多福

## 2. 下雨
对方：没带伞
对方：淋成落汤鸡了
她：今日份免费淋浴
`;
const MARKS = ['它比你会过日子', '拖鞋自求多福', '今日份免费淋浴'];

test('an examples file: sections are dialogues, consecutive 她 lines separate messages, errors name only the line', () => {
  assert.deepEqual(parseExamplesFile(EXAMPLES), [
    [{ user: '狗又把拖鞋叼走了', assistant: '它比你会过日子' }, { user: '气死', assistant: '啧\n\n拖鞋自求多福' }],
    [{ user: '没带伞\n淋成落汤鸡了', assistant: '今日份免费淋浴' }],
  ]);
  assert.throws(() => parseExamplesFile('## a\n她：秘密的一句'), error => /line 2/.test(error.message) && !error.message.includes('秘密'));
  assert.throws(() => parseExamplesFile('## a\n对方：秘密\n'), error => /section 1/.test(error.message) && !error.message.includes('秘密'));
  assert.throws(() => parseExamplesFile('没有小节'), /no dialogue/);
  // The anchor gives each of her messages a line.
  const anchor = styleAnchor(parseExamplesFile(EXAMPLES), seeded(3));
  assert.ok(anchor.includes('你：啧\n你：拖鞋自求多福') && anchor.includes('对方：没带伞\n淋成落汤鸡了'));
});

test('V4 and V5: the examples file in place of the card examples, as leading turns or as the per-turn anchor; its text never in a result', async t => {
  const f = fixture(t), bodies = [];
  await assert.rejects(runTone({ ...f, variants: ['V0', 'V4'], scenarios: ['chat-idle'], repeats: 1, fetchImpl: fakeUpstream(), clock }), /V4 and V5 need --examples/);
  const result = await runTone({ ...f, variants: ['V0', 'V4', 'V5'], scenarios: ['chat-idle'], repeats: 1, examples: parseExamplesFile(EXAMPLES), examplesFile: '/local/tone-examples.md', fetchImpl: fakeUpstream({ bodies }), clock });
  const chats = arm => bodies.filter((body, index) => kindOf(body) === 'chat' && result.requests[index].arm === arm);
  const v4 = chats('V4').at(-1).messages, v5 = chats('V5').at(-1).messages;
  for (const messages of [v4, v5]) assert.doesNotMatch(messages[0].content, /对话示例/);
  // V4: the three pairs as leading turns; her two messages one assistant turn with a blank line between.
  assert.ok(JSON.stringify(v4[1].content).includes(V1_OPEN) && JSON.stringify(v4[1].content).includes('狗又把拖鞋叼走了'));
  const textOf = message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text ?? '').join('');
  assert.deepEqual([v4[3].role, textOf(v4[3]), v4[4].role, textOf(v4[4])], ['user', '气死', 'assistant', '啧\n\n拖鞋自求多福']);
  assert.ok(JSON.stringify(v4[5].content).includes('淋成落汤鸡了') && JSON.stringify(v4[7].content).includes(V1_CLOSE));
  // V5: the anchor in each note draws from the file (both of its dialogues: there are only two), not from the card.
  const note = lastUserText(chats('V5')[0]);
  assert.ok(note.includes('风格参考') && MARKS.every(mark => note.includes(mark)) && !note.includes(DEFAULT_PERSONA.examples[0].assistant));
  // V0 untouched.
  assert.match(chats('V0')[0].messages[0].content, /对话示例——对方：今天好累。/);
  const text = JSON.stringify(result) + formatResult(result);
  assert.ok(MARKS.every(mark => !text.includes(mark)));
  assert.deepEqual([result.examplesFile, result.exampleDialogues], ['/local/tone-examples.md', 2]);
  assert.match(formatResult(result), /examples \/local\/tone-examples\.md \(2 dialogues\)/);
  assert.ok(Object.values(VARIANTS).slice(1).every(variant => variant.productionHook));
});

// Two invented cards in the card file format; the second has an empty examples section.
const cardText = (title, identity, examples) => `---
title: ${title}
tags: 虚构
summary: 测试用
name: 大肥鱼
userCallName: 你
---

## identity
\`\`\`
${identity}
\`\`\`

## traits
\`\`\`
测试
\`\`\`

## speechStyle
\`\`\`
${identity}的说法
\`\`\`

## principles
\`\`\`
照实说
\`\`\`

## boundaries
\`\`\`
不编经历
\`\`\`

## examples
\`\`\`
${examples}
\`\`\`
`;

test('--compare-card: V0 with each card, an empty examples list kept empty, one neutral reference; no card in what the judge or the owner reads', async t => {
  const f = fixture(t), bodies = [];
  const files = [path.join(f.dir, 'first.md'), path.join(f.dir, 'second.md')];
  fs.writeFileSync(files[0], cardText('甲号测试卡', '你是爱数星星的测试角色', '对方：今晚有云\n她：那就数云'));
  fs.writeFileSync(files[1], cardText('乙号测试卡', '你是爱叠纸船的测试角色', ''));
  const first = loadPersona(files[0]), second = loadPersona(files[1]);
  assert.deepEqual([first.persona.examples.length, second.persona.examples], [1, []]);
  const options = { ...f, persona: first.persona, cardTitle: first.title, cardFile: first.file, compare: second, scenarios: ['elder-morning'], repeats: 1, clock };
  const rubricText = ({ 对话 }) => rubric(4, '嗯', {}, 3, { 正经问题没答清: [对话[1].slice(2)] });
  const result = await runTone({ ...options, fetchImpl: fakeUpstream({ bodies, rubricText }) });
  assert.deepEqual(result.arms.map(({ arm, variant, card, cardFile }) => [arm, variant, card, cardFile]), [['V0', 'V0', '甲号测试卡', files[0]], [COMPARE_ARM, 'V0', '乙号测试卡', files[1]]]);
  const system = arm => bodies.filter((body, index) => kindOf(body) === 'chat' && result.requests[index].arm === arm).map(body => body.messages[0].content);
  const ones = system('V0'), twos = system(COMPARE_ARM);
  assert.equal(ones.length, 5); assert.equal(twos.length, 5);
  assert.ok(ones.every(text => text.includes('数星星') && text.includes('对话示例——对方：今晚有云') && !text.includes('叠纸船')));
  assert.ok(twos.every(text => text.includes('叠纸船') && !text.includes('对话示例') && !text.includes('数星星')));
  // Apart from the system text (the card), both arms' first request is the same: note, length line, tools.
  const opening = arm => { const { messages, ...rest } = bodies.find((body, index) => kindOf(body) === 'chat' && result.requests[index].arm === arm); return { ...rest, user: lastUserText({ messages }).replace(/"ref":"[^"]*"|"eventId":"[^"]*"/g, '') }; };
  assert.deepEqual(opening('V0'), opening(COMPARE_ARM));
  // Every judge request: no title, file or text of either card, no arm; both rubrics get the same reference.
  const judged = bodies.filter(body => kindOf(body) !== 'chat'), hint = /测试卡|first\.md|second\.md|数星星|叠纸船|数云|V0/;
  assert.equal(judged.length, 4);
  assert.ok(judged.every(body => !hint.test(JSON.stringify(body.messages))));
  assert.deepEqual(judged.filter(body => kindOf(body) === 'rubric').map(body => JSON.parse(body.messages[1].content).人设), [NEUTRAL_REFERENCE, NEUTRAL_REFERENCE]);
  // Counted per arm; titles and paths in the output, never a card's text.
  for (const arm of ['V0', COMPARE_ARM]) assert.deepEqual([result.byArm[arm].overByType.正经问题没答清, result.byArm[arm].overByType.对长辈失礼, result.byArm[arm].overUnquoted], [1, 0, 0]);
  const output = formatResult(result);
  for (const part of ['甲号测试卡', '乙号测试卡', ...files]) assert.ok(output.includes(part), part);
  assert.doesNotMatch(output + JSON.stringify(result), /数星星|叠纸船|数云/);
  // The blind file names neither card; its key maps each side to one.
  const { blindFile, keyFile } = exportBlind(result, 1, { dir: path.join(f.dir, 'blind'), at: NOW });
  assert.doesNotMatch(fs.readFileSync(blindFile, 'utf8'), hint);
  const key = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  assert.deepEqual(key.arms, [{ arm: 'V0', card: '甲号测试卡', cardFile: files[0] }, { arm: COMPARE_ARM, card: '乙号测试卡', cardFile: files[1] }]);
  assert.deepEqual([key.pairs.p01.A, key.pairs.p01.B].sort(), ['V0', COMPARE_ARM]);
  assert.deepEqual(importLabels(blindFile).arms, key.arms);
  await assert.rejects(runTone({ ...options, variants: ['V0', 'V1'], fetchImpl: fakeUpstream() }), /leave --variants out/);
  // Without it, the rubric is still judged against the --card summary.
  const plain = [];
  await runTone({ ...options, compare: null, variants: ['V0', 'V0'], fetchImpl: fakeUpstream({ bodies: plain }) });
  assert.ok(plain.filter(body => kindOf(body) === 'rubric').every(body => JSON.parse(body.messages[1].content).人设.includes('数星星')));
});
