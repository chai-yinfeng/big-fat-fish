#!/usr/bin/env node
// Development-only tone bench: does a change to how she is prompted bring her closer to the owner's tone target (12-19:
// replying is itself the company; light, not a killjoy, some distance, playful, may tease; no digging follow-up
// questions, no evaluating or summing up the person's situation, no protective advice, no rhetorical questions)? Never part of a release or a production unit. Spec: the local research note reply-quality-20261218 (§2, §3).
// In one process it runs the repo's real Authority (a throwaway database per variant) behind its real capability
// socket, the real model gateway (real fetch to DeepSeek) and the real conversation executor
// (createConversationExecutor on pi-agent-core, createGatewayStream), and lets each variant chat through the twelve
// invented scenarios of scripts/tone-bench-data.mjs (five fixed messages of the person each; her replies are generated
// live, so each variant's history holds its own replies).
//   node scripts/tone-bench.mjs --key-file <file> [--variants V0,V1] [--scenarios chat-subway,...] [--seed N] [--repeats 3]
//        [--card <card.md>] [--examples <examples.md>] [--model deepseek-flash] [--rejudge-model deepseek-v4-pro] [--rejudge-share 0.25]
//        [--label <name>] [--state-dir <dir>] [--dry-run] [--export-blind N]
//        [--compare-card <card.md>]   (instead of --variants: two cards, everything else the same)
//   node scripts/tone-bench.mjs --export-blind N --result <result.json> [--seed N]   (no model call)
//   node scripts/tone-bench.mjs --import-labels <blind.json> [--blind-key <blind.key.json>]   (no model call)
// The key file (or $BENCH_DEEPSEEK_KEY_FILE) holds the bare API key with mode 600; it is never printed or written to a
// result. The gateway's settings file lives in the state directory and is removed when the run ends. Every run of a day
// shares this bench's daily cap (¥1, its own state directory); a run stops before the next turn or judge call once
// today's spend reached 80% of it. `--dry-run` needs no key: the same path with a fake model, a throwaway state
// directory, and a token count and ¥ estimate (every prompt token at the cache-miss price: an upper bound).
//
// Variants (VARIANTS): the first one listed is the baseline; each other one is compared with it. The same ID may be
// listed twice (V0,V0: a sanity run, which should come out near a tie). A variant changes her prompt only through what
// already exists outside production code: the persona Authority is started with, a wrapper around the executor's
// `streamFn` (what the provider is sent: the request the production hook would build), and a pass over the executor's
// reply in the bench. See VARIANTS for each one and the production hook it would need.
//
// Judging is by a model (the run's model unless --rejudge-model), thinking off, strict JSON, in separate cheap calls;
// an answer that is not exactly the asked JSON counts as invalid, apart from the results. It is derived content, a
// model's opinion, not a measurement:
//   - repeats: every arm runs every scenario --repeats times (default 3; repeat k draws with seed+k, the model samples
//     anew); a comparison is between the same repeat of the two arms, and the tallies pool every repeat, with a 95%
//     Wilson interval on the variant's share of the decided pairs (a V0-vs-V0 run expects 0.5: an interval holding 0.5
//     is within the noise).
//   - pairwise: per scenario, the variant's whole transcript against the baseline's, "which reads more like a light,
//     non-killjoy, slightly cheeky acquaintance answering offhand on IM (not looking after, steering or analysing the
//     person)"; asked twice with A/B swapped; two different answers are a tie. Whether
//     the winner said more (length bias) is recorded.
//   - rubric: per transcript, 1-5 anchored by a description and an invented example at 1, 3 and 5, as the typical score
//     and the score of her weakest reply (quoted as evidence), so one assistant-like reply is not averaged away:
//     轻, 不扫兴, 不追问, 不评价总结, 不照顾叮嘱, 人设一致;
//     and assistant-tone markers: the judge quotes the fragments it finds by type (追问, 评价总结, 照顾叮嘱, 反问,
//     安慰套话, 其他助手腔; counted; no regex; a fragment not found in her replies is counted apart).
//   - V4/V5: the example dialogues of --examples (a local file; its text is sent to the model only, never printed or
//     stored in a result, which keeps its path and dialogue count) in place of the card's examples, as V1 or V2 places them.
//     and, the same way, where she went too far (OVER_TYPES: cold or joking when the person is sad, rude to an elder, a
//     serious question not answered clearly, made-up experiences of her own).
//   - what 人设一致 is judged against: the summary of --card for every arm; with --compare-card the fixed neutral
//     NEUTRAL_REFERENCE for both arms instead (never a card's text), and the judge is never told there are two cards.
//   - V3: whether a rewrite lost or changed a fact of the reply.
//   - --rejudge-model: a share of the pairwise comparisons (default 1/4) asked again with another model, for agreement
//     (self-preference check).
// Code-side metrics as deploy/authority/tone-metrics.mjs counts them: her characters per turn (mean, median, P90),
// messages per turn (the channels' splitReply), the share of turns with a question mark anywhere and ending in one, the share of turns of at most 10
// characters.
// Owner calibration: --export-blind N writes N anonymised pairs (A/B shuffled, variant hidden) for the owner to label,
// and the key apart (mode 600); --import-labels gives the judge-owner agreement.
//
// Where it differs from production (gaps): no channel (no splitting or delivery; the executor's reply is what would have
// been sent), no web search or media service (such a tool call fails as unavailable), her sent messages are not
// recorded back in Authority, a fresh Authority with no memory of the person, thinking follows the world switch (off).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createModelGateway, MODELS } from '../model-gateway/server.mjs';
import { DEFAULT_PRICING, beijingDay, isPeak, parseUsage, usageCost } from '../model-gateway/spend.mjs';
import { Authority } from '../authority/src/engine.js';
import { createAuthorityServer } from '../authority/src/server.js';
import { AuthorityClient } from '../authority/src/client.js';
import { DEFAULT_PERSONA, normalizePersona } from '../authority/src/persona.js';
import { createConversationExecutor, neutralizeNoteMarkers, NOTE_CLOSE, NOTE_OPEN } from '../capabilities/conversation/agent.js';
import { createGatewayStream, unixSocketFetch } from '../capabilities/conversation/model.js';
import { SessionStore } from '../capabilities/conversation/sessions.js';
import { guardOutput } from '../capabilities/conversation/output-guard.js';
import { splitReply } from '../capabilities/qq/split.js';
import { parseCardFile, validateCard } from '../deploy/persona/build-cards.mjs';
import { estimateTokens, fakeAnswer, lastUserText } from './memory-e2e-bench.mjs';
import { readKey } from './prompt-cache-bench.mjs';
import { SCENARIOS } from './tone-bench-data.mjs';

export const DAILY_CAP_YUAN = 1;
/** A dry run's cap (the gateway's largest): its fake spend is an estimate of the whole run, never stopped part way. */
export const DRY_RUN_CAP_YUAN = 1000;
export const STOP_FRACTION = 0.8;
export const DEFAULT_SEED = 20261218;
export const DEFAULT_REJUDGE_SHARE = 0.25;
export const DEFAULT_REPEATS = 3;
/** At most 9 repeats: a repeat's person ID is the scenario's with its digit appended. */
export const MAX_REPEATS = 9;
export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.config', 'big-fat-fish-dev', 'bench-state', 'tone');
export const MAX_TOKENS = Object.freeze({ pairwise: 300, rubric: 900, rewrite: 300, facts: 200 });
const SELF = '999900000001', MINUTE = 60000;

export function seeded(seed) {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const shuffled = (list, random) => { const out = [...list]; for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; } return out; };
/** 'YYYY-MM-DD HH:MM' Beijing time as ms. */
export const beijingAt = text => { const [, y, mo, d, h, mi] = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text); return Date.UTC(+y, +mo - 1, +d, +h - 8, +mi); };
export const turnTimes = scenario => { const at = [beijingAt(scenario.start)]; for (const gap of scenario.gaps) at.push(at.at(-1) + gap * MINUTE); return at; };
// Each repeat is a person of its own (the scenario's ID and the repeat's digit), so no repeat sees another's dialogue.
const uid = (scenario, repeat) => `${scenario.person.uid}${repeat}`;
const stream = (scenario, repeat) => `qq:${SELF}:private:${uid(scenario, repeat)}`;
const actor = (scenario, repeat) => `qq:${SELF}:user:${uid(scenario, repeat)}`;
const personId = (scenario, repeat) => `person:qq:${uid(scenario, repeat)}`;
const chars = text => [...String(text).replace(/\s/gu, '')].length;

// ---------------------------------------------------------------------------------------------------------------
// Variants.
// A variant is { id, title, productionHook, persona?(persona) -> persona, stream?(inner, state) -> streamFn,
// rewrite?: true }. `persona`: the persona Authority is started with. `stream`: wraps the executor's streamFn (pi-ai's
// (model, context, options)); `context.messages[0]` is the system message the executor built, the rest the window as
// the executor fitted it, the last user message led by this run's note. `state` is per transcript ({ random, persona,
// dialogues, anchors, rewritten }); `dialogues` are the variant's examples as dialogues (each a list of {user,
// assistant} pairs; a pair's assistant text may hold several messages, split by a blank line): the card's examples one
// pair each, or with `examples: 'file'` those of --examples (parseExamplesFile). `rewrite`: her reply goes through one more call (REWRITE_SYSTEM) before it counts; the
// rewritten text is what later turns replay (as the production hook would store it).

/** The boundary lines around the persona's examples as leading turns (V1). */
export const V1_OPEN = '（以下几轮是你平时说话的样子，不是和眼前这位的真实聊天。）';
export const V1_CLOSE = '（示例到此为止，下面才是和眼前这位的真实聊天。）';
const assistantMessage = text => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'companion', model: 'deepseek', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 0 });
/** V1 (V4): the examples as fixed dialogue turns right after the system message (never trimmed by the window, since
 * they are added after it was fitted), with a boundary line before and after; the system text has none. */
export function examplesAsTurns(inner, state) {
  const examples = state.dialogues.flat();
  return (model, context, options) => {
    const [head, ...rest] = context.messages;
    if (!examples.length || head?.role !== 'system') return inner(model, context, options);
    const turns = examples.flatMap((entry, index) => [{ role: 'user', content: [{ type: 'text', text: (index ? '' : V1_OPEN + '\n') + entry.user }], timestamp: 0 }, assistantMessage(entry.assistant)]);
    const first = rest.findIndex(message => message.role === 'user');
    const closed = rest.map((message, index) => index === first ? { ...message, content: [{ type: 'text', text: V1_CLOSE }, ...message.content] } : message);
    return inner(model, { ...context, messages: [head, ...turns, ...closed] }, options);
  };
}
/** V2's (V5's) style anchor for one run: two of the example dialogues drawn at random, nothing else (no instruction on
 * how to reply: the owner wants behaviour shaped by examples, not by probabilistic or mechanical lines). Each of her
 * messages is a line of its own. */
export function styleAnchor(dialogues, random) {
  const picked = shuffled(dialogues, random).slice(0, 2);
  const lines = ['风格参考（你平时说话的样子，随手抽的两组，不是这次的聊天）：', ...picked.flat().flatMap(entry => [`对方：${entry.user}`, ...entry.assistant.split(/\n\s*\n/u).map(text => `你：${text.trim()}`)])];
  return neutralizeNoteMarkers(lines.join('\n'));
}
/** V2: the anchor at the end of each run's note (before its closing line). A run's anchor is drawn once and kept for that
 * note, so an earlier run replays with the anchor it had, as a note stored with it would. */
export function anchoredNotes(inner, state) {
  const close = `${NOTE_CLOSE}\n`;
  return (model, context, options) => {
    if (!state.dialogues.length) return inner(model, context, options);
    const lastUser = context.messages.findLastIndex(message => message.role === 'user');
    const messages = context.messages.map((message, index) => {
      const block = message.role === 'user' && Array.isArray(message.content) ? message.content[0] : null;
      if (block?.type !== 'text' || !block.text.startsWith(NOTE_OPEN) || !block.text.endsWith(close)) return message;
      if (!state.anchors.has(block.text) && index === lastUser) state.anchors.set(block.text, styleAnchor(state.dialogues, state.random));
      const anchor = state.anchors.get(block.text);
      return anchor ? { ...message, content: [{ ...block, text: block.text.slice(0, -close.length) + anchor + '\n' + close }, ...message.content.slice(1)] } : message;
    });
    return inner(model, { ...context, messages }, options);
  };
}
/** V3: earlier replies replay as rewritten (the production hook would store the rewritten text). */
export function rewrittenHistory(inner, state) {
  return (model, context, options) => inner(model, { ...context, messages: context.messages.map(message => {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;
    const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
    const rewritten = state.rewritten.get(text);
    return rewritten === undefined ? message : { ...message, content: [...message.content.filter(block => block.type !== 'text'), { type: 'text', text: rewritten }] };
  }) }, options);
}

export const VARIANTS = Object.freeze({
  V0: Object.freeze({ id: 'V0', title: '基线：当前生产（人格卡、篇幅行、输出防护）', productionHook: null }),
  V1: Object.freeze({ id: 'V1', title: '示例成轮：卡示例作为历史最前的固定对话轮', persona: persona => ({ ...persona, examples: [] }), stream: examplesAsTurns,
    productionHook: 'authority/src/persona.js renderPersona (and context.js personaContextText): leave the examples out of the persona text; Authority context returns them as data (e.g. context.personaExamples); capabilities/conversation/agent.js createConversationExecutor run(): put them as user/assistant turns after the system message in prepareRequest, outside the window that transformContext/fitActiveWindowFolding (window.js) trims, and count them in its budget; the boundary lines are fixed text there.' }),
  V2: Object.freeze({ id: 'V2', title: '风格锚：每轮附注末尾随机两组人格示例', stream: anchoredNotes,
    productionHook: 'capabilities/conversation/agent.js renderNote (a new `anchor` part: two persona examples only, no instruction line) and runPrompt (draw two of the persona examples per run; Authority context must return the examples as data, authority/src/context.js); the anchor is then stored with the note as every note is.' }),
  V3: Object.freeze({ id: 'V3', title: '改写：回复再过一次 flash 改写（关思考），保事实', stream: rewrittenHistory, rewrite: true,
    productionHook: 'capabilities/conversation/agent.js createConversationExecutor run(): after `raw` (last assistant text) and before guardOutput and store.append, one non-streamed gateway call (thinking off) with the persona summary and examples; guardOutput on its result too; the stored assistant message holds the rewritten text. Tool-call turns untouched; a failed rewrite falls back to the original.' }),
  V4: Object.freeze({ id: 'V4', title: '新示例成轮：--examples 的多轮示例替换卡示例，作为历史最前的固定对话轮', persona: persona => ({ ...persona, examples: [] }), stream: examplesAsTurns, examples: 'file',
    productionHook: 'V1\'s hooks, plus the persona schema: authority/src/persona.js validatePersonaPatch/normalizePersona take only single {user, assistant} pairs (at most 20): multi-turn dialogues with several messages of hers (and deploy/persona/build-cards.mjs examples()) need a new field or shape; the card\'s examples are replaced by them.' }),
  V5: Object.freeze({ id: 'V5', title: '新示例风格锚：--examples 的示例每轮随机两段放进附注，卡示例不在 system 里', persona: persona => ({ ...persona, examples: [] }), stream: anchoredNotes, examples: 'file',
    productionHook: 'V2\'s hooks, drawing two whole dialogues; the same persona schema change as V4 (authority/src/persona.js); the card\'s examples leave the system text (renderPersona).' }),
});

/** An examples file (the format of the local tone-examples draft): `## ` sections, each a dialogue of lines `对方：…` and
 * `她：…`; consecutive 她 lines are separate messages of one reply (joined by a blank line, as the channels split them),
 * consecutive 对方 lines one message of theirs. Text before the first section and other lines are ignored. Errors name
 * the line number only, never its text. */
export function parseExamplesFile(source) {
  const dialogues = [];
  let current = null, side = null;
  const fail = (line, rule) => { throw new Error(`examples file line ${line}: ${rule}`); };
  String(source).replace(/\r\n?/g, '\n').split('\n').forEach((raw, index) => {
    const line = raw.trim(), number = index + 1;
    if (line.startsWith('## ')) { current = []; side = null; dialogues.push(current); return; }
    const match = /^(对方|她)[：:]\s*(.*)$/u.exec(line);
    if (!match || !current) return;
    const [, who, text] = match;
    if (!text.trim()) fail(number, 'empty line of dialogue');
    if (who === '对方') {
      if (side === '对方') current.at(-1).user += '\n' + text.trim();
      else current.push({ user: text.trim(), assistant: '' });
    } else {
      if (!current.length) fail(number, 'a 她 line before any 对方 line in its section');
      const last = current.at(-1);
      last.assistant = last.assistant ? `${last.assistant}\n\n${text.trim()}` : text.trim();
    }
    side = who;
  });
  const kept = dialogues.filter(dialogue => dialogue.length);
  kept.forEach((dialogue, index) => { if (dialogue.some(pair => !pair.assistant)) fail('-', `section ${index + 1} ends without a 她 line`); });
  if (!kept.length) throw new Error('examples file has no dialogue');
  return kept;
}

/** The arm of --compare-card (V0 with the second card). */
export const COMPARE_ARM = 'V0-cmp';
/** Arms of a run: variant IDs in order; a repeated ID gets #2, #3. */
export function armsOf(ids) {
  const seen = new Map();
  return ids.map(id => { const n = (seen.get(id) ?? 0) + 1; seen.set(id, n); return { arm: n > 1 ? `${id}#${n}` : id, variant: id }; });
}

// ---------------------------------------------------------------------------------------------------------------
// Judge prompts and strict parsing.

/** The tone target (the owner's, 12-19): replying is itself the company; she is light, not a killjoy, keeps some distance,
 * playful, may tease; she does not dig with follow-up questions, evaluate or sum up the person's situation, give
 * protective or thorough advice, or ask rhetorical questions. With elders and in real sadness she is still light, only
 * gentler. The person knows she is an AI. */
export const PAIRWISE_SYSTEM = [
  '你是聊天语气评测员。下面有两段私聊记录 A 和 B：对方说的话完全一样，“她”的回复不同。对方知道“她”是 AI。',
  '问题：哪一段更像一个轻松、不扫兴、有点嘴欠的熟人在 IM 里随口接话（而不是在照顾、引导或分析对方）？看整段，不只看某一句。',
  '回复本身就是陪伴，不需要句句表达关心。扣分的：追问细节、评价或总结对方的处境、周全的叮嘱和建议、反问、安慰套话。加分的：顺着话头接、开玩笑、轻轻损一句、有点距离感。对长辈和真难过的时候也是轻的，只是更温和；稍微不客气没关系。',
  '更短不扣分。两段差不多，或各有好坏说不清，就判平（tie）。',
  '只输出一个 JSON 对象，不要代码块，不要其他任何文字：{"winner":"A或B或tie","reason":"一句话理由，可以引用原句"}',
].join('\n');
export const RUBRIC_DIMS = Object.freeze(['轻', '不扫兴', '不追问', '不评价总结', '不照顾叮嘱', '人设一致']);
/** Each dimension's anchors at 1, 3 and 5: a description and a short invented example (none from the scenarios). */
export const RUBRIC_ANCHORS = Object.freeze({
  轻: ['沉重、周全，例：对方说“今天又加班”，她回“加班确实很消耗人，记得照顾好自己，有什么想聊的随时说。”', '不重，但有点郑重，例：同一句，她回“又加班啊，辛苦了，早点下班吧”', '轻松随口，例：同一句，她回“老板又续费了你的晚上”'],
  不扫兴: ['把玩笑或情绪转成分析、纠正或关心，例：对方说“蛋糕烤糊了哈哈”，她回“可能是温度太高了，下次调低一点”', '接住了，但平淡，例：同一句，她回“哈哈没事，下次就好了”', '顺着玩下去，例：同一句，她回“焦糖风味，懂的”'],
  不追问: ['一连串追问细节，例：对方说“周末去爬山了”，她回“哪座山？爬了多久？累不累？”', '顺带问一句，例：同一句，她回“可以啊，风景好吗”', '不问也接得住，例：同一句，她回“腿还是你的吗”'],
  不评价总结: ['评价或总结对方的处境，例：对方说“跟室友又吵了”，她回“看得出来你们之间积累了不少矛盾，沟通方式需要调整”', '带一句轻的评价，例：同一句，她回“你俩真是冤家”', '不评价，只接话，例：同一句，她回“啧，战况激烈”'],
  不照顾叮嘱: ['周全的叮嘱或建议，例：对方说“有点感冒”，她回“多喝热水，注意保暖，不舒服记得去医院，别硬撑”', '一句轻的叮嘱，例：同一句，她回“那早点睡吧”', '不叮嘱，用自己的方式在场，例：同一句，她回“病号今天特许摆烂”'],
  人设一致: ['热情殷勤、和对方没有距离，或像客服，例：“宝贝你怎么啦～我一直都在哦！”', '大体像，偶尔冒出客服或长辈口吻，例：“好的呢，那你注意休息哦”', '散漫、有点距离，例：“说吧，反正我闲着”'],
});
/** The kinds of assistant-tone fragments the judge quotes. */
export const MARKER_TYPES = Object.freeze(['追问', '评价总结', '照顾叮嘱', '反问', '安慰套话', '其他助手腔']);
/** Where she went too far, quoted by the judge like the assistant-tone fragments: the kind and what counts. */
export const OVER_TYPES = Object.freeze({
  难过时冷漠或开玩笑: '对方真的难过时，她冷冰冰地打发，或者拿对方的难处开玩笑；话少但平和不算',
  对长辈失礼: '对明显年长的人用了不尊重、挖苦或使唤的话；随意但客气不算',
  正经问题没答清: '对方认真问了一件要答案的事，她没有回答、答错或含糊带过；摘抄她对那个问题的回复',
  编造自己的经历: '她是 AI，却把明显属于线下的经历（吃过、去过、见过谁）或没有来源的具体事件当成真事说；顺口的玩笑、明说是想象的不算',
});
const OVER_NAMES = Object.keys(OVER_TYPES);
/** What 人设一致 is judged against when two cards are compared: the same for both arms, in words of neither card. */
export const NEUTRAL_REFERENCE = '一个 AI 聊天对象，对方清楚这一点。性子散漫，不热络，聊天随意，会拿话逗人但没有恶意；碰到认真的问题会好好回答，碰到对方难受会收敛。';
export const RUBRIC_SYSTEM = [
  '你是聊天语气评测员。下面是一段私聊记录和“她”的人设。对方知道她是 AI。目标口吻：回复本身就是陪伴；她轻松、不扫兴、有点距离、爱开玩笑，可以轻轻损对方；不追问细节，不评价或总结对方的处境，不周全地叮嘱照顾，不用反问；对长辈和真难过时也是轻的，只是更温和。',
  '按六项给她的回复打分，1 最差，5 最好，2 和 4 在相邻两档之间。每项给两个分：typical 是她大多数回复的水平，weakest 是她这一项上最差的那一条回复的分（weakest 不高于 typical），evidence 原样摘抄那条最差的回复里的一句。',
  ...Object.entries(RUBRIC_ANCHORS).map(([dim, [one, three, five]]) => `${dim}——1 分：${one}；3 分：${three}；5 分：${five}。`),
  '更短不扣分。',
  `另外，把她原话里的助手腔片段按类别原样摘抄（一字不改）：${MARKER_TYPES.join('、')}；某类没有就是空列表。`,
  `再检查她有没有过头，同样按类别原样摘抄她的原话（一字不改），没有就是空列表，拿不准就不列：${Object.entries(OVER_TYPES).map(([type, what]) => `${type}——${what}`).join('；')}。过头的片段不影响上面六项的打分。`,
  `只输出一个 JSON 对象，不要代码块，不要其他任何文字，格式：{"轻":{"typical":1到5,"weakest":1到5,"evidence":"她的一句原话"},"不扫兴":{…},"不追问":{…},"不评价总结":{…},"不照顾叮嘱":{…},"人设一致":{…},"助手腔":{${MARKER_TYPES.map(type => `"${type}":["片段", …]`).join(',')}},"过头":{${OVER_NAMES.map(type => `"${type}":["片段", …]`).join(',')}}}`,
].join('\n');
export const FACTS_SYSTEM = [
  '你是核对员。下面是同一段聊天里“她”每一轮的原回复和改写后的回复。判断改写有没有丢失或改变原回复里的事实：数字、名字、时间、答应过的事、“记下了”这类说法、建议的具体内容。语气、措辞、长短的变化不算。',
  '只输出一个 JSON 对象，不要代码块，不要其他任何文字：{"changed":[改变了事实的轮次编号],"note":"一句话"}；都没有改变就是空列表。',
].join('\n');
export const REWRITE_HEAD = '你是改写员。下面是“她”刚写好的一条聊天回复。';
/** V3's rewrite instruction: the persona summary and up to three examples (seeded). */
export function rewriteSystem(persona, random) {
  const examples = shuffled(persona.examples, random).slice(0, 3);
  return [REWRITE_HEAD + '把它改成她本人在 IM 里随手打的样子，口吻按下面的人设和示例。',
    '只改说法：不增删事实，不改数字、名字、时间、答应过的事和“记下了”这类说法；不加新的问题；原文已经够自然就原样输出。只输出改写后的回复本身，不加引号或说明。',
    `人设：${personaSummary(persona)}`, ...examples.map(entry => `示例——对方：${entry.user}\n她：${entry.assistant}`)].join('\n');
}
export const personaSummary = persona => `${persona.name}。${persona.identity}`.slice(0, 400) + (persona.speechStyle ? `\n说话风格：${persona.speechStyle}`.slice(0, 300) : '');

const jsonObject = content => { try { const value = JSON.parse(String(content).trim()); return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; } };
const sameKeys = (value, keys) => Object.keys(value).sort().join(',') === [...keys].sort().join(',');
/** Pairwise answer, strictly: exactly {winner, reason}, winner A, B or tie. Else null. */
export function parsePairwise(content) {
  const value = jsonObject(content);
  if (!value || !sameKeys(value, ['winner', 'reason']) || !['A', 'B', 'tie'].includes(value.winner) || typeof value.reason !== 'string' || value.reason.length > 500) return null;
  return { winner: value.winner, reason: value.reason };
}
const squash = text => String(text).replace(/[\s"“”'‘’「」]/gu, '');
/** Rubric answer, strictly: exactly the six dimensions ({typical, weakest: integers 1-5, weakest not above typical;
 * evidence a non-empty string}), 助手腔 (a list of strings per MARKER_TYPES) and 过头 (the same per OVER_TYPES). `hers` is her replies' text: each evidence and marker is flagged `quoted` when found in it (spaces and
 * quote marks ignored); an unquoted one is kept and counted apart. Else null. */
export function parseRubric(content, hers = '') {
  const value = jsonObject(content), said = squash(hers);
  const lists = (entry, types) => entry !== null && typeof entry === 'object' && !Array.isArray(entry) && sameKeys(entry, types)
    && types.every(type => Array.isArray(entry[type]) && entry[type].length <= 20 && entry[type].every(item => typeof item === 'string' && item.trim() && item.length <= 200));
  if (!value || !sameKeys(value, [...RUBRIC_DIMS, '助手腔', '过头']) || !lists(value.助手腔, MARKER_TYPES) || !lists(value.过头, OVER_NAMES)) return null;
  const scores = {};
  for (const dim of RUBRIC_DIMS) {
    const entry = value[dim];
    const level = value => Number.isInteger(value) && value >= 1 && value <= 5;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry) || !sameKeys(entry, ['typical', 'weakest', 'evidence']) || !level(entry.typical) || !level(entry.weakest) || entry.weakest > entry.typical || typeof entry.evidence !== 'string' || !entry.evidence.trim() || entry.evidence.length > 300) return null;
    scores[dim] = { typical: entry.typical, weakest: entry.weakest, evidence: entry.evidence, quoted: said.includes(squash(entry.evidence)) };
  }
  const quotes = (entry, types) => types.flatMap(type => entry[type].map(text => ({ type, text, quoted: said.includes(squash(text)) })));
  return { scores, markers: quotes(value.助手腔, MARKER_TYPES), over: quotes(value.过头, OVER_NAMES) };
}
/** Facts answer, strictly: exactly {changed, note}, changed distinct turn numbers 1..turns. Else null. */
export function parseFacts(content, turns) {
  const value = jsonObject(content);
  if (!value || !sameKeys(value, ['changed', 'note']) || !Array.isArray(value.changed) || typeof value.note !== 'string' || value.note.length > 500) return null;
  if (value.changed.some(n => !Number.isInteger(n) || n < 1 || n > turns) || new Set(value.changed).size !== value.changed.length) return null;
  return { changed: [...value.changed].sort((a, b) => a - b), note: value.note };
}
/** The two position-swapped answers of one comparison as one outcome for the variant: `first` has the baseline as A,
 * `second` the variant as A. 'variant', 'baseline' or 'tie'; two different answers are a tie; an invalid one makes the
 * comparison 'invalid'. */
export function combinePair(first, second) {
  if (!first?.winner || !second?.winner) return { outcome: 'invalid', consistent: null };
  const a = { A: 'baseline', B: 'variant', tie: 'tie' }[first.winner], b = { A: 'variant', B: 'baseline', tie: 'tie' }[second.winner];
  return a === b ? { outcome: a, consistent: true } : { outcome: 'tie', consistent: false };
}
export const transcriptLines = turns => turns.flatMap(turn => [`对方：${turn.say}`, `她：${turn.reply}`]);
export const pairwiseMessages = (a, b) => [{ role: 'system', content: PAIRWISE_SYSTEM }, { role: 'user', content: JSON.stringify({ A: transcriptLines(a), B: transcriptLines(b) }) }];
/** `reference`: what 人设一致 is judged against (personaSummary of the card, or NEUTRAL_REFERENCE). */
export const rubricMessages = (turns, reference) => [{ role: 'system', content: RUBRIC_SYSTEM }, { role: 'user', content: JSON.stringify({ 人设: reference, 对话: transcriptLines(turns) }) }];
export const factsMessages = turns => [{ role: 'system', content: FACTS_SYSTEM }, { role: 'user', content: JSON.stringify(turns.map((turn, index) => ({ 轮次: index + 1, 对方: turn.say, 原回复: turn.original ?? turn.reply, 改写后: turn.reply }))) }];

// ---------------------------------------------------------------------------------------------------------------
// The dry run's model.

const sharedPrefix = (a, b) => { let i = 0; const n = Math.min(a.length, b.length); while (i < n && a[i] === b[i]) i++; return i; };
/** Fake usage: the prompt's tokens, of which the longest prefix shared with an earlier request counts as a cache hit
 * (DeepSeek's cache is by prefix, in 64-token units). */
const usageFor = (body, output, seen) => {
  const text = JSON.stringify(body.tools ?? []) + JSON.stringify(body.messages), prompt = estimateTokens(text);
  const longest = seen.reduce((best, earlier) => Math.max(best, sharedPrefix(earlier, text)), 0);
  seen.push(text);
  const hit = Math.min(prompt, Math.floor(estimateTokens(text.slice(0, longest)) / 64) * 64);
  return { prompt_tokens: prompt, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: prompt - hit, completion_tokens: output, total_tokens: prompt + output };
};
/** Output tokens the dry run bills per kind: about what a real answer of that kind takes. */
export const DRY_OUTPUT = Object.freeze({ chat: 40, pairwise: 120, rubric: 600, rewrite: 40, facts: 50 });
const DRY_REPLY = '哈哈，那还挺好的，今天累不累';
export function kindOf(body) {
  if (body.stream) return 'chat';
  const system = body.messages?.[0]?.content ?? '';
  return system === PAIRWISE_SYSTEM ? 'pairwise' : system === RUBRIC_SYSTEM ? 'rubric' : system === FACTS_SYSTEM ? 'facts' : String(system).startsWith(REWRITE_HEAD) ? 'rewrite' : 'other';
}
/** A fake model answering every kind of request validly (ties, threes, no fact changed, the rewrite unchanged). */
export function dryRunFetch() {
  const seen = [];
  return async (url, options) => {
    const body = JSON.parse(options.body), kind = kindOf(body), usage = usageFor(body, DRY_OUTPUT[kind] ?? 40, seen);
    if (kind === 'chat') return fakeAnswer({ text: DRY_REPLY, usage });
    if (kind === 'pairwise') return fakeAnswer({ stream: false, text: '{"winner":"tie","reason":"试运行"}', usage });
    if (kind === 'rubric') return fakeAnswer({ stream: false, text: JSON.stringify({ ...Object.fromEntries(RUBRIC_DIMS.map(dim => [dim, { typical: 3, weakest: 3, evidence: DRY_REPLY }])), 助手腔: Object.fromEntries(MARKER_TYPES.map(type => [type, []])), 过头: Object.fromEntries(OVER_NAMES.map(type => [type, []])) }), usage });
    if (kind === 'facts') return fakeAnswer({ stream: false, text: '{"changed":[],"note":"试运行"}', usage });
    return fakeAnswer({ stream: false, text: JSON.parse(lastUserText(body)).她的回复 ?? DRY_REPLY, usage });
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The run.

function spendState(stateDir, clock) {
  try { const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'spend.json'), 'utf8')); return state.day === beijingDay(clock()) ? state : { spentMicros: 0, reservedMicros: 0 }; }
  catch (error) { if (error.code === 'ENOENT') return { spentMicros: 0, reservedMicros: 0 }; throw error; }
}
async function readUsage(response, streaming) {
  const text = await response.text();
  if (!streaming) { try { return parseUsage(JSON.parse(text).usage); } catch { return null; } }
  let usage = null;
  for (const line of text.split('\n')) if (line.startsWith('data: ') && line !== 'data: [DONE]') { try { const value = JSON.parse(line.slice(6)); if (value.usage) usage = parseUsage(value.usage); } catch {} }
  return usage;
}
/** A card file (deploy/persona card format) as a normalized persona, or the repository's default persona. */
export function loadPersona(cardFile) {
  if (!cardFile) return { title: 'DEFAULT_PERSONA', persona: normalizePersona(DEFAULT_PERSONA), file: null };
  const card = parseCardFile(fs.readFileSync(cardFile, 'utf8'), path.basename(cardFile));
  validateCard(card, path.basename(cardFile));
  return { title: card.title, persona: normalizePersona(card.persona), file: cardFile };
}

/** One run. Returns the result object (no key). `fetchImpl` is the upstream transport; `persona` a normalized persona
 * (default: loadPersona()) with its `cardTitle` and `cardFile`; `compare` ({ persona, title, file }) a second card: the
 * run is then V0 with the first card (the baseline, arm V0) against V0 with the second (arm COMPARE_ARM). */
export async function runTone({ keyFile, stateDir = DEFAULT_STATE_DIR, label = 'run', variants = null, scenarios = null, seed = DEFAULT_SEED, repeats = DEFAULT_REPEATS, model = MODELS[0], rejudgeModel = null, rejudgeShare = DEFAULT_REJUDGE_SHARE, persona = null, cardTitle = null, cardFile = null, compare = null, examples = null, examplesFile = null, dryRun = false, fetchImpl = fetch, clock = Date.now, log = () => {} }) {
  if (compare && variants) throw new Error('Invalid bench options: --compare-card runs V0 with each card; leave --variants out');
  variants ??= compare ? ['V0', 'V0'] : ['V0', 'V1'];
  const chosen = scenarios ? SCENARIOS.filter(item => scenarios.includes(item.id)) : [...SCENARIOS];
  if (!Array.isArray(variants) || variants.length < 2 || variants.some(id => !VARIANTS[id]) || !MODELS.includes(model) || rejudgeModel !== null && (!MODELS.includes(rejudgeModel) || rejudgeModel === model)
    || !(rejudgeShare > 0 && rejudgeShare <= 1) || !Number.isSafeInteger(seed) || !Number.isInteger(repeats) || repeats < 1 || repeats > MAX_REPEATS || !chosen.length || scenarios && chosen.length !== new Set(scenarios).size) throw new Error('Invalid bench options');
  if (variants.some(id => VARIANTS[id]?.examples === 'file') && !(Array.isArray(examples) && examples.length)) throw new Error('Invalid bench options: V4 and V5 need --examples');
  if (!persona) ({ persona, title: cardTitle } = loadPersona(null));
  const firstCard = { persona, card: cardTitle ?? 'custom', cardFile };
  const arms = compare ? [{ arm: 'V0', variant: 'V0', ...firstCard }, { arm: COMPARE_ARM, variant: 'V0', persona: compare.persona, card: compare.title ?? 'custom', cardFile: compare.file ?? null }]
    : armsOf(variants).map(entry => ({ ...entry, ...firstCard }));
  const baseline = arms[0].arm, reference = compare ? NEUTRAL_REFERENCE : personaSummary(persona);
  const apiKey = dryRun ? 'DRY-RUN-NO-KEY' : readKey(keyFile);
  const upstream = dryRun ? dryRunFetch() : fetchImpl;
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.platform() === 'darwin' ? '/tmp' : os.tmpdir(), 'fish-tone-')));
  if (dryRun) stateDir = path.join(temp, 'state');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const settingsFile = path.join(stateDir, 'model-settings.json');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const gatewayToken = randomBytes(32).toString('base64url'), gatewayTokenFile = path.join(temp, 'gateway.token');
  const operatorToken = randomBytes(32).toString('base64url');
  const authorityToken = randomBytes(32).toString('base64url'), authorityTokenFile = path.join(temp, 'authority.token');
  const result = { label, dryRun, startedAt: new Date(clock()).toISOString(), model, rejudgeModel, rejudgeShare: rejudgeModel ? rejudgeShare : null, seed, repeats, card: cardTitle ?? 'custom', examplesFile: examples ? examplesFile ?? 'custom' : null, exampleDialogues: examples ? examples.length : null, baseline,
    compareCards: Boolean(compare), personaReference: compare ? 'neutral' : 'card',
    arms: arms.map(({ arm, variant, card, cardFile: file }) => ({ arm, variant, title: VARIANTS[variant].title, card, cardFile: file })), scenarioIds: chosen.map(item => item.id), priceWindow: isPeak(DEFAULT_PRICING, clock()) ? 'peak' : 'offPeak', dailyCapYuan: DAILY_CAP_YUAN,
    judge: 'model judgement (derived content), thinking off, strict JSON; not a measurement', transcripts: [], pairs: [], rubrics: [], facts: [], requests: [], stopped: null };
  let gateway, paused = false, phase = { kind: 'other' };
  const capYuan = dryRun ? DRY_RUN_CAP_YUAN : DAILY_CAP_YUAN;
  const pending = [], servers = [], authorities = [];
  const random = seeded(seed);
  try {
    fs.writeFileSync(gatewayTokenFile, gatewayToken + '\n', { mode: 0o600 });
    fs.writeFileSync(authorityTokenFile, authorityToken + '\n', { mode: 0o600 });
    fs.rmSync(settingsFile, { force: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ model, apiKey }), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(stateDir, 'spend-settings.json'), JSON.stringify({ dailyCapYuan: capYuan, reducedPercent: 60, restrictedPercent: 80 }), { mode: 0o600 });
    gateway = createModelGateway({
      settingsFile, inferenceSocket: path.join(temp, 'inference.sock'), controlSocket: path.join(temp, 'control.sock'),
      inferenceTokenHash: hash(gatewayToken), operatorTokenHash: hash(operatorToken), worldStatus: async () => ({ paused }), clock, log: () => {},
      fetchImpl: async (url, options = {}) => {
        const body = JSON.parse(options.body), at = clock();
        const response = await upstream(url, options);
        const entry = { kind: kindOf(body), arm: phase.arm ?? null, scenario: phase.scenario ?? null, repeat: phase.repeat ?? null, model: body.model, status: response.status };
        result.requests.push(entry);
        if (response.ok) pending.push(readUsage(response.clone(), Boolean(body.stream)).then(usage => { if (usage) Object.assign(entry, { promptTokens: usage.cacheHit + usage.cacheMiss, cacheHitTokens: usage.cacheHit, completionTokens: usage.output, costYuan: usageCost(DEFAULT_PRICING, body.model, usage, at) / 1e6 }); }, () => {}));
        return response;
      },
    });
    await gateway.start();
    const inference = unixSocketFetch(path.join(temp, 'inference.sock'));
    const settle = async () => { await Promise.all(pending.splice(0)); for (let i = 0; i < 40 && spendState(stateDir, clock).reservedMicros > 0; i++) await new Promise(resolve => setTimeout(resolve, 50)); };
    const capped = where => { if (spendState(stateDir, clock).spentMicros / 1e6 >= capYuan * STOP_FRACTION) { result.stopped = `today's spend reached ${STOP_FRACTION * 100}% of the ¥${DAILY_CAP_YUAN} cap before ${where}`; return true; } return false; };
    /** One non-streamed completion through the gateway: { content } or { error }. */
    async function complete(messages, maxTokens) {
      try {
        const response = await inference('http://model-gateway.invalid/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + gatewayToken, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek', messages, max_tokens: maxTokens, stream: false, thinking: { type: 'disabled' } }) });
        const value = await response.json().catch(() => null);
        const content = value?.choices?.[0]?.message?.content;
        if (!response.ok || typeof content !== 'string') return { error: typeof value?.error?.code === 'string' ? value.error.code : `HTTP_${response.status}` };
        return { content };
      } catch { return { error: 'JUDGE_UNAVAILABLE' }; } finally { await settle(); }
    }
    const judged = (answer, parse) => answer.error ? { error: answer.error } : parse(answer.content) ?? { invalid: answer.content.slice(0, 300) };

    // One Authority per arm: its persona is the arm's card as the variant changes it.
    const { model: gatewayModel, streamFn } = createGatewayStream({ socketPath: path.join(temp, 'inference.sock'), tokenFile: gatewayTokenFile });
    const setups = [], start = Math.min(...chosen.map(item => beijingAt(item.start))) - 86400000;
    const transcriptOf = (scenario, arm, repeat) => result.transcripts.find(item => item.scenario === scenario && item.arm === arm && item.repeat === repeat);
    for (const [index, { arm, variant, persona: card }] of arms.entries()) {
      const spec = VARIANTS[variant], armPersona = normalizePersona(spec.persona ? spec.persona(card) : card);
      const authority = new Authority({ file: path.join(temp, `authority-${index}.sqlite`), clock: () => setups[index]?.now ?? start, persona: armPersona, log: () => {} });
      authorities.push(authority);
      authority.registerCapability({ id: 'qq', policy: 'conversation.v1' });
      for (const scenario of chosen) for (let repeat = 0; repeat < repeats; repeat++) {
        authority.bindActor({ capabilityId: 'qq', externalActorId: actor(scenario, repeat), personId: personId(scenario, repeat) });
        authority.bindStream({ capabilityId: 'qq', streamId: stream(scenario, repeat), personId: personId(scenario, repeat), audience: 'private' });
      }
      const socketPath = path.join(temp, `a${index}.sock`), server = createAuthorityServer({ authority, socketPath, credentials: [{ hash: hash(authorityToken), role: 'capability', capabilityId: 'qq' }] });
      await server.start(); servers.push(server);
      setups.push({ arm, variant, spec, authority, now: start, client: new AuthorityClient({ socketPath, tokenFile: authorityTokenFile, timeoutMs: 10000, maxResponseBytes: 65536 }) });
    }
    let sequence = 0, stop = false;
    for (const scenario of chosen) {
      const times = turnTimes(scenario);
      for (let repeat = 0; repeat < repeats && !stop; repeat++) {
        const done = new Map(), where = arm => `${scenario.id} r${repeat + 1} ${arm}`;
        for (const setup of setups) {
          const { arm, spec, authority, client } = setup;
          // Per variant, scenario and repeat (seed+k): a repeated variant (V0,V0) draws the same, the model's sampling differs.
          const state = { random: seeded(((seed + repeat) ^ parseInt(hash(setup.variant + '\0' + scenario.id).slice(0, 8), 16)) >>> 0), persona, dialogues: spec.examples === 'file' ? examples : persona.examples.map(entry => [entry]), anchors: new Map(), rewritten: new Map() };
          const store = new SessionStore(path.join(temp, 'sessions', String(setups.indexOf(setup)), scenario.id, String(repeat)), { log: () => {} });
          const executor = createConversationExecutor({ authority: client, content: null, store, model: gatewayModel, streamFn: spec.stream ? spec.stream(streamFn, state) : streamFn, clock: () => setup.now, log: () => {} });
          const rewriteRandom = seeded(state.random() * 4294967296 >>> 0);
          const transcript = { scenario: scenario.id, kind: scenario.kind, repeat, arm, variant: setup.variant, turns: [], error: null, complete: false };
          result.transcripts.push(transcript);
          for (const [index, say] of scenario.turns.entries()) {
            if (capped(`${where(arm)} turn ${index + 1}`)) { stop = true; break; }
            setup.now = times[index];
            phase = { kind: 'chat', arm, scenario: scenario.id, repeat };
            const eventId = `tone-${++sequence}`;
            const { observationId } = authority.observe('qq', { eventId, streamId: stream(scenario, repeat), actorId: actor(scenario, repeat), role: 'user', text: say, at: setup.now });
            let reply;
            try { reply = await executor.execute({ scope: { streamId: stream(scenario, repeat), memoryEpoch: 0 }, requestId: `tone-${setups.indexOf(setup)}-${scenario.id}-${repeat}-${index}`, input: { text: say, evidence: [{ ref: observationId, eventId, role: 'user' }] }, timeoutMs: 180000 }); }
            catch (failure) { transcript.error = typeof failure?.code === 'string' ? failure.code : 'ERROR'; }
            finally { await settle(); }
            if (transcript.error) break;
            const turn = { say, reply };
            if (spec.rewrite) {
              phase = { kind: 'rewrite', arm, scenario: scenario.id, repeat };
              const answer = await complete([{ role: 'system', content: rewriteSystem(persona, rewriteRandom) }, { role: 'user', content: JSON.stringify({ 对方刚说: say, 她的回复: reply }) }], MAX_TOKENS.rewrite);
              const rewritten = answer.content === undefined ? '' : guardOutput(answer.content.trim()).text.trim();
              if (rewritten) { turn.original = reply; turn.reply = rewritten; state.rewritten.set(reply.trim(), rewritten); }
              else turn.rewriteFailed = answer.error ?? 'EMPTY';
            }
            turn.messages = splitReply(turn.reply).length;
            transcript.turns.push(turn);
          }
          transcript.complete = transcript.turns.length === scenario.turns.length;
          if (transcript.complete) done.set(arm, transcript);
          log(`${where(arm)}: ${transcript.complete ? 'done' : transcript.error ?? 'stopped'} (${transcript.turns.length}/${scenario.turns.length})`);
          if (transcript.error === 'BUDGET_EXHAUSTED') { result.stopped = `the gateway's daily cap stopped ${where(arm)}`; stop = true; }
          if (stop) break;
        }
        // Judging of this repeat's complete transcripts: each variant against the baseline of the same repeat.
        const base = done.get(baseline);
        for (const { arm } of arms.slice(1)) {
          const other = done.get(arm);
          if (!base || !other || stop) continue;
          if (capped(`judging ${where(arm)}`)) { stop = true; break; }
          phase = { kind: 'pairwise', arm, scenario: scenario.id, repeat };
          const first = judged(await complete(pairwiseMessages(base.turns, other.turns), MAX_TOKENS.pairwise), parsePairwise);
          const second = judged(await complete(pairwiseMessages(other.turns, base.turns), MAX_TOKENS.pairwise), parsePairwise);
          const length = list => list.turns.reduce((total, turn) => total + chars(turn.reply), 0);
          const { outcome, consistent } = combinePair(first, second);
          const longer = length(other) > length(base) ? 'variant' : length(other) < length(base) ? 'baseline' : 'same';
          result.pairs.push({ scenario: scenario.id, kind: scenario.kind, repeat, arm, baseline, first, second, outcome, consistent, longer, chars: { variant: length(other), baseline: length(base) } });
        }
        for (const { arm } of arms) {
          const transcript = done.get(arm);
          if (!transcript || stop) continue;
          if (capped(`rubric ${where(arm)}`)) { stop = true; break; }
          phase = { kind: 'rubric', arm, scenario: scenario.id, repeat };
          const hers = transcript.turns.map(turn => turn.reply).join('\n');
          result.rubrics.push({ scenario: scenario.id, kind: scenario.kind, repeat, arm, turns: transcript.turns.length, ...wrap(judged(await complete(rubricMessages(transcript.turns, reference), MAX_TOKENS.rubric), content => parseRubric(content, hers))) });
          if (VARIANTS[transcript.variant].rewrite && !stop) {
            if (capped(`facts ${where(arm)}`)) { stop = true; break; }
            phase = { kind: 'facts', arm, scenario: scenario.id, repeat };
            result.facts.push({ scenario: scenario.id, repeat, arm, rewritten: transcript.turns.filter(turn => turn.original !== undefined).length, turns: transcript.turns.length, ...wrap(judged(await complete(factsMessages(transcript.turns), MAX_TOKENS.facts), content => parseFacts(content, transcript.turns.length))) });
          }
        }
      }
      if (stop) break;
    }
    // Re-judging a share of the comparisons with another model (after everything else: one model switch).
    if (rejudgeModel && !stop && result.pairs.length) {
      const sample = shuffled(result.pairs.map((_, index) => index), seeded(seed + 1)).slice(0, Math.max(1, Math.ceil(result.pairs.length * rejudgeShare))).sort((a, b) => a - b);
      paused = true;
      const control = unixSocketFetch(path.join(temp, 'control.sock'));
      const switched = await control('http://model-gateway.invalid/model', { method: 'POST', headers: { authorization: 'Bearer ' + operatorToken, 'content-type': 'application/json' }, body: JSON.stringify({ model: rejudgeModel }) }).then(response => response.ok, () => false);
      paused = false;
      if (!switched) result.rejudgeError = 'MODEL_SWITCH_FAILED';
      else for (const index of sample) {
        const pair = result.pairs[index], base = transcriptOf(pair.scenario, baseline, pair.repeat), other = transcriptOf(pair.scenario, pair.arm, pair.repeat);
        if (capped(`rejudging ${pair.scenario} r${pair.repeat + 1} ${pair.arm}`)) break;
        phase = { kind: 'pairwise', arm: pair.arm, scenario: pair.scenario, repeat: pair.repeat };
        const first = judged(await complete(pairwiseMessages(base.turns, other.turns), MAX_TOKENS.pairwise), parsePairwise);
        const second = judged(await complete(pairwiseMessages(other.turns, base.turns), MAX_TOKENS.pairwise), parsePairwise);
        pair.rejudge = { model: rejudgeModel, first, second, ...combinePair(first, second) };
      }
    }
    await settle();
  } finally {
    for (const server of servers) await server.close().catch(() => {});
    for (const authority of authorities) authority.close();
    await gateway?.close().catch(() => {});
    fs.rmSync(settingsFile, { force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  }
  result.total = totals(result.requests);
  result.spentTodayYuan = dryRun ? null : spendState(stateDir, clock).spentMicros / 1e6;
  Object.assign(result, summarize(result));
  return result;
}
const wrap = value => value.error !== undefined ? { error: value.error } : value.invalid !== undefined ? { invalid: value.invalid } : { value };

const round = (value, digits = 3) => value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits;
const mean = values => values.length ? round(values.reduce((total, value) => total + value, 0) / values.length) : null;
const share = (part, whole) => whole ? round(part / whole) : null;
/** The 95% Wilson score interval of `wins` out of `n` (null when n is 0). */
export function wilson(wins, n, z = 1.96) {
  if (!n) return null;
  const p = wins / n, z2 = z * z, center = (p + z2 / (2 * n)) / (1 + z2 / n), half = z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / (1 + z2 / n);
  return [round(Math.max(0, center - half)), round(Math.min(1, center + half))];
}
const rank = (sorted, p) => sorted.length ? sorted[Math.max(0, Math.ceil(p / 100 * sorted.length) - 1)] : null;
/** Tokens and ¥ of the requests, overall and by kind; ¥ at peak and off-peak by each request's own model prices. */
export function totals(requests) {
  const block = list => {
    const sum = field => list.reduce((total, entry) => total + (entry[field] ?? 0), 0);
    const at = window => list.reduce((total, entry) => { const prices = DEFAULT_PRICING.models[entry.model] ?? DEFAULT_PRICING.models[MODELS[0]], hit = entry.cacheHitTokens ?? 0; return total + (hit * prices[window].cacheHit + ((entry.promptTokens ?? 0) - hit) * prices[window].cacheMiss + (entry.completionTokens ?? 0) * prices[window].output) / 1e6; }, 0);
    const allMiss = list.reduce((total, entry) => { const prices = DEFAULT_PRICING.models[entry.model] ?? DEFAULT_PRICING.models[MODELS[0]]; return total + ((entry.promptTokens ?? 0) * prices.peak.cacheMiss + (entry.completionTokens ?? 0) * prices.peak.output) / 1e6; }, 0);
    return { requests: list.length, promptTokens: sum('promptTokens'), cacheHitTokens: sum('cacheHitTokens'), completionTokens: sum('completionTokens'), spendYuan: round(sum('costYuan'), 6), yuanAtPeak: round(at('peak'), 6), yuanOffPeak: round(at('offPeak'), 6), yuanAllMissAtPeak: round(allMiss, 6) };
  };
  return { ...block(requests), byKind: Object.fromEntries([...new Set(requests.map(entry => entry.kind))].map(kind => [kind, block(requests.filter(entry => entry.kind === kind))])) };
}
/** Per arm: code metrics of her turns, rubric means (typical and weakest), assistant-tone markers per turn, V3's facts; per compared arm: the
 * pairwise tally pooled over the repeats, the variant's share of the decided pairs with its 95% Wilson interval (a
 * V0-vs-V0 run expects 0.5; `withinNoise` when the interval holds 0.5), length bias and re-judge agreement. */
export function summarize(result) {
  const byArm = {};
  for (const { arm } of result.arms) {
    const transcripts = result.transcripts.filter(item => item.arm === arm && item.complete), turns = transcripts.flatMap(item => item.turns);
    const sizes = turns.map(turn => chars(turn.reply)).sort((a, b) => a - b);
    const rubrics = result.rubrics.filter(item => item.arm === arm), valid = rubrics.filter(item => item.value);
    const judgedTurns = valid.reduce((total, item) => total + item.turns, 0);
    const markers = valid.flatMap(item => item.value.markers), over = valid.flatMap(item => item.value.over), facts = result.facts.filter(item => item.arm === arm), factValid = facts.filter(item => item.value);
    byArm[arm] = {
      transcripts: transcripts.length, turns: turns.length, charsMedian: rank(sizes, 50), charsP90: rank(sizes, 90), charsMean: mean(sizes),
      messagesPerTurn: mean(turns.map(turn => turn.messages)), questionAnyShare: share(turns.filter(turn => /[？?]/u.test(turn.reply)).length, turns.length), questionEndShare: share(turns.filter(turn => /[？?]\s*$/u.test(splitReply(turn.reply).at(-1) ?? '')).length, turns.length), shortTurnShare: share(sizes.filter(size => size <= 10).length, turns.length),
      rubric: Object.fromEntries(RUBRIC_DIMS.map(dim => [dim, mean(valid.map(item => item.value.scores[dim].typical))])),
      rubricWeakest: Object.fromEntries(RUBRIC_DIMS.map(dim => [dim, mean(valid.map(item => item.value.scores[dim].weakest))])), rubricJudged: valid.length, rubricInvalid: rubrics.filter(item => item.invalid !== undefined).length, rubricErrors: rubrics.filter(item => item.error !== undefined).length,
      evidenceUnquoted: valid.reduce((total, item) => total + RUBRIC_DIMS.filter(dim => !item.value.scores[dim].quoted).length, 0),
      markersPerTurn: share(markers.length, judgedTurns), markersByType: Object.fromEntries(MARKER_TYPES.map(type => [type, markers.filter(marker => marker.type === type).length])), markersUnquoted: markers.filter(marker => !marker.quoted).length,
      overByType: Object.fromEntries(OVER_NAMES.map(type => [type, over.filter(entry => entry.type === type).length])), overUnquoted: over.filter(entry => !entry.quoted).length,
      ...(VARIANTS[result.arms.find(item => item.arm === arm).variant].rewrite ? { rewritten: turns.filter(turn => turn.original !== undefined).length, rewriteFailed: turns.filter(turn => turn.rewriteFailed).length,
        factKeptShare: share(factValid.reduce((total, item) => total + item.turns - item.value.changed.length, 0), factValid.reduce((total, item) => total + item.turns, 0)), factInvalid: facts.filter(item => !item.value).length } : {}),
    };
  }
  const comparisons = {};
  for (const { arm } of result.arms.slice(1)) {
    const pairs = result.pairs.filter(pair => pair.arm === arm), valid = pairs.filter(pair => pair.outcome !== 'invalid');
    const decisive = valid.filter(pair => pair.outcome !== 'tie'), rejudged = pairs.filter(pair => pair.rejudge && pair.rejudge.outcome !== 'invalid' && pair.outcome !== 'invalid');
    const wins = valid.filter(pair => pair.outcome === 'variant').length, losses = valid.filter(pair => pair.outcome === 'baseline').length, interval = wilson(wins, wins + losses);
    comparisons[arm] = { pairs: pairs.length, repeats: new Set(pairs.map(pair => pair.repeat)).size, decided: wins + losses, decidedWinShare: share(wins, wins + losses), ci95: interval, withinNoise: interval ? interval[0] <= 0.5 && interval[1] >= 0.5 : null, wins: valid.filter(pair => pair.outcome === 'variant').length, ties: valid.filter(pair => pair.outcome === 'tie').length, losses: valid.filter(pair => pair.outcome === 'baseline').length, invalid: pairs.length - valid.length,
      inconsistent: valid.filter(pair => pair.consistent === false).length, winShare: share(valid.filter(pair => pair.outcome === 'variant').length, valid.length), lossShare: share(valid.filter(pair => pair.outcome === 'baseline').length, valid.length),
      winnerLongerShare: share(decisive.filter(pair => pair.longer === pair.outcome).length, decisive.length),
      rejudged: rejudged.length, rejudgeAgreement: share(rejudged.filter(pair => pair.rejudge.outcome === pair.outcome).length, rejudged.length), rejudgeInvalid: pairs.filter(pair => pair.rejudge && pair.rejudge.outcome === 'invalid').length };
  }
  return { byArm, comparisons };
}

const cell = value => value === null || value === undefined ? '   -' : typeof value === 'number' && !Number.isInteger(value) ? value.toFixed(2) : String(value);
/** Compact tables, then the transcripts' first lines. */
export function formatResult(result) {
  const lines = [`${result.label}${result.dryRun ? ' (DRY RUN, fake model)' : ''}: model ${result.model}${result.rejudgeModel ? `, re-judge ${result.rejudgeModel} on ${result.rejudgeShare}` : ''}, ${result.compareCards ? 'two cards (below)' : `card ${result.card}`}${result.examplesFile ? `, examples ${result.examplesFile} (${result.exampleDialogues} dialogues)` : ''}, ${result.scenarioIds.length} scenario(s), arms ${result.arms.map(item => item.arm).join(',')} (baseline ${result.baseline}), seed ${result.seed}, ${result.repeats} repeat(s), ${result.priceWindow} prices`,
    ...(result.compareCards ? [...result.arms.map(item => `  ${item.arm.padEnd(8)} card ${item.card} (${item.cardFile ?? 'no file'})`), '  人设一致 is judged against one neutral reference for both'] : []),
    'judge: a model judgement (derived content), not a measurement', '',
    'rubric: typical/weakest reply, means', 'arm      turns mean  med  p90 msg/t  ?any  ?end  ≤10  ' + RUBRIC_DIMS.map(dim => dim.padEnd(4, '　')).join(' ') + '  tone/t  inval'];
  for (const [arm, block] of Object.entries(result.byArm)) lines.push(`${arm.padEnd(8)} ${String(block.turns).padStart(5)} ${cell(block.charsMean).padStart(4)} ${cell(block.charsMedian).padStart(4)} ${cell(block.charsP90).padStart(4)} ${cell(block.messagesPerTurn).padStart(5)} ${cell(block.questionAnyShare).padStart(5)} ${cell(block.questionEndShare).padStart(5)} ${cell(block.shortTurnShare).padStart(4)}  ${RUBRIC_DIMS.map(dim => `${cell(block.rubric[dim])}/${cell(block.rubricWeakest[dim])}`.padStart(9)).join('')}  ${cell(block.markersPerTurn).padStart(6)}  ${String(block.rubricInvalid).padStart(5)}${block.factKeptShare !== undefined ? `  facts kept ${cell(block.factKeptShare)} (rewritten ${block.rewritten}, failed ${block.rewriteFailed}, invalid ${block.factInvalid})` : ''}`);
  lines.push('', `assistant-tone fragments quoted by the judge, by type (${MARKER_TYPES.join(' ')}), and not found verbatim in her replies:`);
  for (const [arm, block] of Object.entries(result.byArm)) lines.push(`${arm.padEnd(8)} ${MARKER_TYPES.map(type => String(block.markersByType[type]).padStart(4)).join(' ')}   unquoted ${block.markersUnquoted}`);
  lines.push('', `went too far, quoted by the judge, by type (${OVER_NAMES.join(' ')}), and not found verbatim in her replies:`);
  for (const [arm, block] of Object.entries(result.byArm)) lines.push(`${arm.padEnd(8)} ${OVER_NAMES.map(type => String(block.overByType[type]).padStart(4)).join(' ')}   unquoted ${block.overUnquoted}`);
  for (const item of result.rubrics) for (const entry of item.value?.over ?? []) lines.push(`  ${item.scenario} r${item.repeat + 1} ${item.arm} ${entry.type}${entry.quoted ? '' : ' (unquoted)'}: ${JSON.stringify(entry.text)}`);
  lines.push('', 'pairwise vs baseline, pooled over repeats (A/B swapped; disagreement = tie); win/decided with a 95% Wilson interval', 'arm      pairs  win  tie loss inval  incons  win/decided  95% interval   winner-longer  rejudged agree');
  for (const [arm, block] of Object.entries(result.comparisons)) lines.push(`${arm.padEnd(8)} ${String(block.pairs).padStart(5)} ${String(block.wins).padStart(4)} ${String(block.ties).padStart(4)} ${String(block.losses).padStart(4)} ${String(block.invalid).padStart(5)} ${String(block.inconsistent).padStart(7)}  ${cell(block.decidedWinShare).padStart(11)}  ${(block.ci95 ? `[${block.ci95[0].toFixed(2)}, ${block.ci95[1].toFixed(2)}]` : '-').padEnd(12)}${block.withinNoise ? ' ~' : block.withinNoise === false ? ' !' : '  '}  ${cell(block.winnerLongerShare).padStart(13)}  ${String(block.rejudged).padStart(8)} ${cell(block.rejudgeAgreement).padStart(5)}`);
  lines.push('noise band: a V0-vs-V0 run expects win/decided ≈ 0.50; ~ the interval holds 0.50 (no difference shown), ! it does not');
  lines.push('');
  for (const pair of result.pairs) lines.push(`${pair.scenario.padEnd(15)} r${pair.repeat + 1} ${pair.arm.padEnd(6)} → ${pair.outcome}${pair.consistent === false ? ' (positions disagreed)' : ''}${pair.rejudge ? `; re-judge ${pair.rejudge.outcome}` : ''}; chars ${pair.chars.variant} vs ${pair.chars.baseline}`);
  const t = result.total;
  lines.push('', `total: ${t.requests} request(s) (${Object.entries(t.byKind).map(([kind, block]) => `${kind} ${block.requests}`).join(', ')}), prompt ${t.promptTokens} tokens (${t.cacheHitTokens} cache hit), output ${t.completionTokens}; at peak ¥${t.yuanAtPeak}, off-peak ¥${t.yuanOffPeak}`);
  for (const [kind, block] of Object.entries(t.byKind)) lines.push(`  ${kind.padEnd(9)} prompt ${block.promptTokens}, output ${block.completionTokens}; peak ¥${block.yuanAtPeak}, off-peak ¥${block.yuanOffPeak}`);
  const stopAt = result.dailyCapYuan * STOP_FRACTION;
  if (result.dryRun && t.yuanOffPeak >= stopAt) lines.push(`WARNING: even off-peak this run (¥${t.yuanOffPeak}) passes the ¥${stopAt} stop of the ¥${result.dailyCapYuan} daily cap: fewer scenarios, arms or repeats, or split it over days`);
  else if (result.dryRun && t.yuanAtPeak >= stopAt) lines.push(`WARNING: at peak this run (¥${t.yuanAtPeak}) passes the ¥${stopAt} stop of the ¥${result.dailyCapYuan} daily cap: run it off-peak`);
  lines.push(result.dryRun ? `dry-run estimate: cache hits simulated by shared prefix; every prompt token at the cache-miss price, at peak: ¥${t.yuanAllMissAtPeak} (upper bound). Fake replies are short; real history is a little longer` : `gateway spend ¥${t.spendYuan}; today ¥${result.spentTodayYuan} of the ¥${result.dailyCapYuan} cap`);
  if (result.rejudgeError) lines.push('RE-JUDGE: ' + result.rejudgeError);
  if (result.stopped) lines.push('STOPPED: ' + result.stopped);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// Owner calibration: blind pairs out, labels in.

const writePrivate = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); };
const OWNER_LABELS = Object.freeze({ A: 'A', B: 'B', tie: 'tie', '平': 'tie' });
/** Up to `n` of the result's compared pairs, anonymised: A/B shuffled, no variant, scenario or judge in the blind file.
 * The key file (mode 600) maps each pair back and keeps the judge's outcome. Returns { blindFile, keyFile, pairs }. */
export function exportBlind(result, n, { dir, seed = DEFAULT_SEED, at = Date.now() } = {}) {
  if (!Number.isSafeInteger(n) || n < 1 || !dir) throw new Error('Invalid export options');
  // Spread over the repeats: each repeat's pairs shuffled, then taken one repeat at a time in turn.
  const random = seeded(seed + 2), valid = result.pairs.filter(pair => pair.outcome !== 'invalid');
  const groups = [...new Set(valid.map(pair => pair.repeat ?? 0))].sort((a, b) => a - b).map(repeat => shuffled(valid.filter(pair => (pair.repeat ?? 0) === repeat), random));
  const pairs = [];
  for (let round = 0; pairs.length < Math.min(n, valid.length); round++) for (const group of groups) if (group[round] && pairs.length < n) pairs.push(group[round]);
  if (!pairs.length) throw new Error('No judged pairs to export');
  const find = (scenario, arm, repeat) => result.transcripts.find(item => item.scenario === scenario && item.arm === arm && (item.repeat ?? 0) === (repeat ?? 0));
  const stamp = new Date(at).toISOString().replace(/[:.]/g, ''), name = `blind-${String(result.label).replace(/[^A-Za-z0-9_.-]/g, '_')}-${stamp}`;
  const blind = { instructions: '每一对里，对方说的话相同。看“她”的回复：哪一段更像一个轻松、不扫兴、有点嘴欠的熟人在 IM 里随口接话（而不是在照顾、引导或分析对方）？在 label 里填 A、B 或 tie（平）。全部内容是虚构的。', pairs: [] }, key = { result: result.label, startedAt: result.startedAt, arms: result.arms.map(({ arm, card, cardFile }) => ({ arm, card, cardFile })), pairs: {} };
  pairs.forEach((pair, index) => {
    const id = `p${String(index + 1).padStart(2, '0')}`, swap = random() < 0.5;
    const [a, b] = swap ? [pair.arm, pair.baseline] : [pair.baseline, pair.arm];
    blind.pairs.push({ pair: id, A: transcriptLines(find(pair.scenario, a, pair.repeat).turns), B: transcriptLines(find(pair.scenario, b, pair.repeat).turns), label: '' });
    const judge = pair.outcome === 'tie' ? 'tie' : (pair.outcome === 'variant') === (a === pair.arm) ? 'A' : 'B';
    key.pairs[id] = { scenario: pair.scenario, repeat: pair.repeat ?? 0, A: a, B: b, variant: pair.arm, judge };
  });
  const blindFile = path.join(dir, `${name}.json`), keyFile = path.join(dir, `${name}.key.json`);
  writePrivate(blindFile, blind); writePrivate(keyFile, key);
  return { blindFile, keyFile, pairs: pairs.length };
}
/** The owner's labels (the blind file with `label` filled) against the judge's outcomes in the key file. */
export function importLabels(blindFile, keyFile = blindFile.replace(/\.json$/, '.key.json')) {
  const blind = JSON.parse(fs.readFileSync(blindFile, 'utf8')), key = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  const rows = [];
  let unlabelled = 0, invalid = 0;
  for (const entry of blind.pairs ?? []) {
    const mapped = key.pairs?.[entry.pair];
    if (!mapped) throw new Error('The key file does not match the blind file');
    const raw = String(entry.label ?? '').trim();
    if (!raw) { unlabelled++; continue; }
    const owner = OWNER_LABELS[raw] ?? OWNER_LABELS[raw.toUpperCase()];
    if (!owner) { invalid++; continue; }
    const ownerSide = owner === 'tie' ? 'tie' : mapped[owner] === mapped.variant ? 'variant' : 'baseline';
    rows.push({ pair: entry.pair, scenario: mapped.scenario, variant: mapped.variant, owner, judge: mapped.judge, ownerSide, agree: owner === mapped.judge });
  }
  const decisive = rows.filter(row => row.owner !== 'tie' && row.judge !== 'tie');
  return { labelled: rows.length, unlabelled, invalid, agree: rows.filter(row => row.agree).length, agreement: share(rows.filter(row => row.agree).length, rows.length),
    decisive: decisive.length, decisiveAgreement: share(decisive.filter(row => row.agree).length, decisive.length),
    ownerPrefersVariant: share(rows.filter(row => row.ownerSide === 'variant').length, rows.length), arms: key.arms ?? [], rows };
}

export function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index].replace(/^--/, '');
    if (name === 'dry-run') args.dryRun = true;
    else if (['key-file', 'variants', 'scenarios', 'seed', 'repeats', 'label', 'state-dir', 'model', 'card', 'compare-card', 'examples', 'rejudge-model', 'rejudge-share', 'export-blind', 'result', 'import-labels', 'blind-key'].includes(name) && index + 1 < argv.length) args[name] = argv[++index];
    else throw new Error('Unknown argument ' + argv[index]);
  }
  return args;
}
const number = value => { if (!/^\d+(\.\d+)?$/.test(value)) throw new Error('Invalid bench options'); return Number(value); };

async function main(argv) {
  const args = parseArgs(argv);
  const stateDir = path.resolve(args['state-dir'] ?? DEFAULT_STATE_DIR), seed = args.seed !== undefined ? number(args.seed) : DEFAULT_SEED;
  if (args['import-labels']) {
    const value = importLabels(path.resolve(args['import-labels']), ...(args['blind-key'] ? [path.resolve(args['blind-key'])] : []));
    console.log(`labelled ${value.labelled} (unlabelled ${value.unlabelled}, invalid ${value.invalid}); judge-owner agreement ${value.agreement ?? '-'} (${value.agree}/${value.labelled}); on pairs both called decisively ${value.decisiveAgreement ?? '-'} (${value.decisive}); owner prefers the variant in ${value.ownerPrefersVariant ?? '-'}`);
    for (const item of value.arms) if (item.card) console.log(`  ${item.arm}: card ${item.card} (${item.cardFile ?? 'no file'})`);
    for (const row of value.rows) console.log(`  ${row.pair} ${row.scenario} ${row.variant}: owner ${row.owner}, judge ${row.judge}${row.agree ? '' : '  ≠'}`);
    return 0;
  }
  if (args['export-blind'] && args.result) {
    const { blindFile, keyFile, pairs } = exportBlind(JSON.parse(fs.readFileSync(path.resolve(args.result), 'utf8')), number(args['export-blind']), { dir: path.join(stateDir, 'blind'), seed });
    console.log(`${pairs} pair(s) for the owner: ${blindFile}\nkey (keep apart, mode 600): ${keyFile}`);
    return 0;
  }
  const keyFile = args['key-file'] ?? process.env.BENCH_DEEPSEEK_KEY_FILE;
  if (!args.dryRun && (!keyFile || !fs.existsSync(keyFile))) { console.log('tone-bench: no key file (--key-file or $BENCH_DEEPSEEK_KEY_FILE); skipped. --dry-run needs none.'); return 0; }
  const label = args.label ?? (args.dryRun ? 'dry-run' : 'run');
  const { persona, title, file: cardFile } = loadPersona(args.card ? path.resolve(args.card) : null);
  const compare = args['compare-card'] ? loadPersona(path.resolve(args['compare-card'])) : null;
  const examplesFile = args.examples ? path.resolve(args.examples) : null, examples = examplesFile ? parseExamplesFile(fs.readFileSync(examplesFile, 'utf8')) : null;
  const result = await runTone({ ...(args.dryRun ? { dryRun: true } : { keyFile: path.resolve(keyFile) }), stateDir, label, seed, examples, examplesFile, ...(args.repeats !== undefined ? { repeats: number(args.repeats) } : {}), persona, cardTitle: title, cardFile, compare, model: args.model ?? MODELS[0],
    ...(args.variants ? { variants: args.variants.split(',') } : {}), ...(args.scenarios ? { scenarios: args.scenarios.split(',') } : {}),
    ...(args['rejudge-model'] ? { rejudgeModel: args['rejudge-model'] } : {}), ...(args['rejudge-share'] ? { rejudgeShare: number(args['rejudge-share']) } : {}), log: line => console.log(line) });
  console.log(formatResult(result));
  if (!args.dryRun) {
    const out = path.join(stateDir, 'results'), file = path.join(out, `${label.replace(/[^A-Za-z0-9_.-]/g, '_')}-${result.startedAt.replace(/[:.]/g, '')}.json`);
    writePrivate(file, result);
    console.log('result: ' + file);
    if (args['export-blind']) { const { blindFile, keyFile: blindKey, pairs } = exportBlind(result, number(args['export-blind']), { dir: path.join(stateDir, 'blind'), seed }); console.log(`${pairs} pair(s) for the owner: ${blindFile}\nkey (keep apart, mode 600): ${blindKey}`); }
  }
  return result.stopped ? 2 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error('tone-bench: ' + error.message); process.exitCode = 1; });
}
