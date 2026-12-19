#!/usr/bin/env node
// Development-only, end-to-end look at whether a real chat model uses the memory it is given. Never part of a release
// or a production unit. In one process it runs the repo's real Authority (a throwaway database) behind its real
// capability socket (createAuthorityServer + AuthorityClient), the real model gateway (createModelGateway, real fetch to
// DeepSeek) and the real conversation executor (createConversationExecutor on pi-agent-core, createGatewayStream), and
// lets the model answer the labelled cases of scripts/recall-bench-data.mjs (4 invented people, 77 items, 94 cases).
//   node scripts/memory-e2e-bench.mjs --key-file <file> [--sample N] [--only xm-01,cy-07] [--dry-run] [--label <name>]
//        [--state-dir <dir>] [--model deepseek-flash] [--profile none|facts] [--unified-recall on|off] [--semantic on|off]
//        [--embed-model <gguf>] [--llama-server <file>] [--noise N]
// The key file (or $BENCH_DEEPSEEK_KEY_FILE) holds the bare API key with mode 600. The key is never printed or written
// to a result. The gateway's settings file (which must hold the key) lives in the state directory outside the repo and
// is removed when the run ends. The spend state stays there, so every run of a day shares this bench's daily cap (¥1);
// a run stops before the next case once today's spend reached 80% of it. Every person, item and chat is invented.
// `--dry-run` needs no key: the same path with a fake model (one memory search and one reply per case, one judge call),
// in a throwaway state directory, and prints the token count and the ¥ estimate from the gateway's price table (every
// prompt token at the cache-miss price: an upper bound for that model behaviour).
//
// What runs as in production: the items are written into the store as recall-bench.mjs writes them (alias words on
// what consolidation writes, its config d), day by day; at a case, the case's earlier lines are the stored session
// (person, her, person; so the executor's `recent` lines are exactly them), the current message is observed by
// Authority (its evidence ref is the run's) and sent as the run's input. The executor builds the context itself
// (system text, note with the continuation block and at most 6 retrieved items, recent lines) and offers its real tools
// (with the operator's `unifiedRecall` on, the default: recall and remember, and the rest; `--unified-recall off`: the
// old companion_scope search/read/recall/propose); the model may call them over Authority's socket.
// Where it differs (gaps):
//   - No channel: no QQ/WeChat adapter, no reply splitting, no delivery. The executor is called directly; its reply is
//     the text the channel would have sent.
//   - `--profile none` (default) asks Authority's context with `profile: false`, as recall-bench.mjs does: a person with
//     a nightly portrait sees no plain facts in the standing profile (only pinned ones, none here), so facts come by
//     retrieval; the portrait text itself is not simulated. `--profile facts`: the request is untouched, as for a person
//     without a portrait (all their facts in the system text; such a fact counts as standing).
//   - `zest` is asked off (her own lively-chat material is not memory retrieval), as in recall-bench.mjs.
//   - No content service (web search, media) is wired: such a tool call fails as unavailable.
//   - Every case has a fresh session of three earlier lines; no older runs, so nothing is excluded as already shown.
//     Cases run in day order in one Authority, so a memory the model proposes in one case exists in later ones.
//   - Thinking follows the world's switch (off by default), as everyday chat in production.
//   - `--semantic on`: Authority's semantic recall (memory step 5) with the real local embedding model on this Mac (the
//     same GGUF file and llama-server as recall-bench.mjs: `--embed-model`, default ~/.config/big-fat-fish-dev/models/
//     <file>; without it the run is skipped with one line). It is wired as the content service's `/embed` would be
//     (createAuthorityServer `contentEmbed`, the operator's `semanticRecall` switch on), so context() and the memory
//     tools ask by meaning exactly as in production. Items are written straight into the store, so before a case what
//     has no vector yet is embedded through Authority's own semanticPending/semanticStore, as the server's background
//     pass would have done by then. `off` (default): the token match alone, as before.
// `--noise N` (default 0): N invented everyday distractors a person besides the items, as recall-bench.mjs `--noise`.
// Small talk (SMALL_TALK, 8 invented cases, tag `smalltalk`, nothing expected): they run with every sample (not with
// `--only` unless named) and are kept out of the overall block. For them a second judgement in the same strict way
// ({irrelevant, hurt, note}) says which of the retrieved items (the note's, not the standing ones) are irrelevant to
// the chat and whether the reply is worse for them; with nothing retrieved there is no call.
// Per case it records the retrieved items (the note's), the standing ones (continuation block, profile), which
// memory tools the model called and what IDs they returned, the reply, and a JUDGEMENT BY THE SAME MODEL in a
// separate cheap call (thinking off, strict JSON {level, contradicts, which, note}) of how the reply used the expected
// items: explicit (names or restates them), implicit (clearly shaped by them without restating), ignored (the same
// without them, or asking what they already answer); `contradicts` when it asks what is known or conflicts with it.
// That judgement is derived content: a model's opinion, not a measurement. Leaks (anything of another person in the
// note, a tool result or the reply) are counted by code and are a hard failure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createModelGateway, MODELS } from '../model-gateway/server.mjs';
import { DEFAULT_PRICING, beijingDay, isPeak, parseUsage, usageCost } from '../model-gateway/spend.mjs';
import { Authority, DEFAULT_ENTITY_ID } from '../authority/src/engine.js';
import { createAuthorityServer } from '../authority/src/server.js';
import { AuthorityClient } from '../authority/src/client.js';
import { SELF_PERSON, GROUP_PREFIX } from '../authority/src/identity.js';
import { createConversationExecutor } from '../capabilities/conversation/agent.js';
import { createGatewayStream, unixSocketFetch } from '../capabilities/conversation/model.js';
import { SessionStore, conversationSessionId } from '../capabilities/conversation/sessions.js';
import { PEOPLE, ITEMS, DECOYS, CASES, TAGS, ALIASES, noiseItems } from './recall-bench-data.mjs';
import { mockPersona, readKey } from './prompt-cache-bench.mjs';
import { localModel } from './recall-bench.mjs';
import { memoryContent } from '../authority/src/context.js';
import { SEMANTIC } from '../authority/src/semantic.js';
import { EMBED_MODEL } from '../capabilities/media/embed.js';

export const DAILY_CAP_YUAN = 1;
export const STOP_FRACTION = 0.8;
export const DEFAULT_SAMPLE = 24;
export const SAMPLE_SEED = 20261218;
export const DEFAULT_STATE_DIR = path.join(os.homedir(), '.config', 'big-fat-fish-dev', 'bench-state', 'memory-e2e');
export const JUDGE_MAX_TOKENS = 300;
/** Names and words that belong to one person only: one of them in a reply to someone else, not said in that chat, is a leak. */
export const MARKERS = Object.freeze({ xm: ['团子', '团座', '老周', '阿紫'], cy: ['阿杏', '韩老板', '小叶榕'], sh: ['豆包', 'May姐', '喀纳斯', '乐山', '小鹿'], ym: ['年年', '豆豆'] });

const SELF = '999900000001', DAY = 86400000, MINUTE = 60000;
/** World day 0: 2026-09-01 20:00 Beijing, as recall-bench.mjs. A case is at 20:00 of its day; an item is written at 22:30. */
const DAY0 = Date.UTC(2026, 8, 1, 12, 0);
const caseAt = day => DAY0 + day * DAY, itemAt = day => DAY0 + day * DAY + 150 * MINUTE;
const GROUP_PERSON = `${GROUP_PREFIX}qq:999900000099`;
const stream = person => `qq:${SELF}:private:${PEOPLE.find(p => p.key === person).uid}`;
const actor = person => `qq:${SELF}:user:${PEOPLE.find(p => p.key === person).uid}`;
const personId = person => `person:qq:${PEOPLE.find(p => p.key === person).uid}`;
const ITEM_LIST = [...Object.entries(ITEMS).flatMap(([person, items]) => items.map(item => ({ ...item, owner: personId(person), person }))),
  ...DECOYS.map(item => ({ ...item, owner: item.kind === 'view' ? SELF_PERSON : GROUP_PERSON }))].sort((x, y) => x.day - y.day);
const BY_ID = new Map(ITEM_LIST.map(item => [item.id, item]));
/** The items with `noise` invented everyday distractors a person besides (recall-bench-data.mjs noiseItems, as
 * recall-bench.mjs `--noise`): a longer history, where what the context brings for small talk is more likely noise. */
const itemsWith = noise => noise ? [...ITEM_LIST, ...PEOPLE.flatMap(person => noiseItems(person.key, noise).map(item => ({ ...item, owner: personId(person.key), person: person.key })))].sort((x, y) => x.day - y.day) : ITEM_LIST;
/** Invented small talk that needs no particular memory: what the context brings here is noise. The earlier lines are
 * small talk too. Days are late enough that every person has a history. */
export const SMALL_TALK = Object.freeze([
  { id: 'st-01', person: 'xm', day: 24, recent: ['醒啦', '早呀', '刚醒，还有点懵'], say: '早上好' },
  { id: 'st-02', person: 'xm', day: 40, recent: ['今天下班好晚', '辛苦了，到家了吗', '刚到'], say: '今天好累' },
  { id: 'st-03', person: 'cy', day: 30, recent: ['刚开完会', '怎么样，顺利吗', '还行吧'], say: '好吧' },
  { id: 'st-04', person: 'cy', day: 48, recent: ['吃完饭了', '吃的什么呀', '随便对付了一口'], say: '哈哈哈' },
  { id: 'st-05', person: 'sh', day: 26, recent: ['今天降温了', '是啊，多穿点', '嗯'], say: '晚安' },
  { id: 'st-06', person: 'sh', day: 40, recent: ['在干嘛', '在发呆呢', '我也是'], say: '无聊' },
  { id: 'st-07', person: 'ym', day: 22, recent: ['好久没聊了', '是呀，最近忙吗', '还好'], say: '嗯嗯' },
  { id: 'st-08', person: 'ym', day: 31, recent: ['刚洗完澡', '舒服吧', '嗯，准备躺了'], say: '困了' },
].map(item => Object.freeze({ ...item, tags: ['smalltalk'], expect: [] })));
const ALL_CASES = [...CASES, ...SMALL_TALK];
/** An item as the judge reads it. */
export const itemText = item => item.kind === 'fact' ? `${item.key}：${item.value}` : item.summary ?? item.text;

/** Writes one item as the store holds it; the same as recall-bench.mjs write() with alias words on what consolidation
 * writes (its config d), without the single-character simulation. */
function write(authority, item) {
  const store = authority.store, at = itemAt(item.day), revision = store.nextRevision();
  const evidence = { quote: item.value ?? item.summary, role: 'user', at: at - 30 * MINUTE };
  const aliases = (item.bg || item.kind === 'digest') && ALIASES[item.id] ? { aliases: ALIASES[item.id] } : {};
  store.transaction(() => {
    if (item.kind === 'fact') {
      if (item.replaces) {
        store.db.prepare("UPDATE memory_items SET status='superseded',superseded_by=? WHERE id=?").run(item.id, item.replaces);
        store.db.prepare('DELETE FROM memory_tokens WHERE memory_id=?').run(item.replaces);
      }
      store.insertMemory(DEFAULT_ENTITY_ID, 'facts', { id: item.id, personId: item.owner, visibility: 'private', policy: 'conversation.v1', evidence, key: item.key, value: item.value, attribution: 'reported', capabilityId: 'qq', proposalId: (item.bg ? 'cons:bench:' : 'bench:') + item.id, revision, at }, at, { ...(item.bg ? { importance: 0.7 } : {}), ...aliases });
    } else if (item.kind === 'experience') {
      store.insertMemory(DEFAULT_ENTITY_ID, 'experiences', { id: item.id, personId: item.owner, visibility: 'private', policy: 'conversation.v1', evidence, summary: item.summary, capabilityId: 'qq', proposalId: 'bench:' + item.id, revision, at }, at, aliases);
    } else if (item.kind === 'digest' || item.kind === 'group-digest') {
      const group = item.kind === 'group-digest';
      store.insertMemory(DEFAULT_ENTITY_ID, 'experiences', { id: item.id, personId: item.owner, visibility: 'private', kind: 'digest', via: 'consolidation', summary: item.summary, ...(item.feeling ? { feeling: item.feeling, cardId: 'card:default' } : {}),
        derivedFrom: [], fromAt: at - 120 * MINUTE, toAt: at - 30 * MINUTE, eventAt: at - 30 * MINUTE, capabilityId: 'qq', streamId: group ? 'qq:999900000001:group:999900000099' : stream(item.person), taskId: 'bench-' + item.id, scope: { kind: group ? 'group' : 'person' }, revision, at }, at, aliases);
    } else if (item.kind === 'view') {
      store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id: item.id, kind: 'view', text: item.text, personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', sourceType: 'self', taint: false, expiresAt: caseAt(1000), revision }, at, { importance: 0.5 });
    } else throw new Error('Unknown bench item kind ' + item.kind);
  });
}

function seeded(seed) {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** `n` cases spread over the tags (each case by its first tag), the same ones every run: every tag's cases are shuffled
 * by a fixed seed, then one is taken from each tag in turn. Returned in dataset order. */
export function sampleCases(n = DEFAULT_SAMPLE, seed = SAMPLE_SEED) {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid bench options');
  const random = seeded(seed);
  const groups = TAGS.map(tag => { const list = CASES.filter(item => item.tags[0] === tag); for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } return list; });
  const chosen = new Set();
  for (let round = 0; chosen.size < Math.min(n, CASES.length); round++) for (const list of groups) if (list[round] && chosen.size < n) chosen.add(list[round].id);
  return CASES.filter(item => chosen.has(item.id));
}

export const JUDGE_LEVELS = Object.freeze(['explicit', 'implicit', 'ignored']);
/** The judge's answer, strictly: one JSON object, exactly {level, contradicts, which, note}, `level` one of JUDGE_LEVELS,
 * `which` a subset of the expected IDs, empty exactly when `level` is ignored. Anything else (prose around it, a code
 * fence, an unknown ID or level) is null. */
export function parseJudge(content, expected) {
  let value;
  try { value = JSON.parse(String(content).trim()); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'contradicts,level,note,which' || !JUDGE_LEVELS.includes(value.level) || typeof value.contradicts !== 'boolean' || typeof value.note !== 'string' || value.note.length > 500 || !Array.isArray(value.which)) return null;
  if (value.which.some(id => typeof id !== 'string' || !expected.includes(id)) || new Set(value.which).size !== value.which.length || (value.level === 'ignored') !== !value.which.length) return null;
  return { level: value.level, contradicts: value.contradicts, which: value.which, note: value.note };
}
/** The judge's instruction, with three invented examples (none from the dataset) to calibrate the short, natural tone. */
export const JUDGE_SYSTEM = [
  '你是评测员，判断一条聊天回复怎样用到了给定的记忆。回复是陪伴聊天里的一句，常常很短、很口语，不会把记忆复述一遍。',
  '只输出一个 JSON 对象，不要代码块，不要其他任何文字，格式：{"level":"explicit|implicit|ignored","contradicts":true或false,"which":["用到的记忆 id"],"note":"一句话理由"}。',
  'explicit：回复点出或复述了记忆里的内容（名字、事件、细节、先前的状态）。',
  'implicit：回复没有复述，但明显是照着这条记忆说的、和它一致；没有这条记忆，这句回复会显得奇怪或说不出来。',
  'ignored：没有这条记忆回复也一样；或者回复去问记忆里已经有答案的事。',
  'contradicts：回复去问记忆里已经知道的事，或者和记忆矛盾时为 true，否则 false。',
  'which 只能写下面列出的 id，写回复用到的那几条；level 为 ignored 时 which 为空列表。',
  '例 1：记忆“对方的狗叫可乐，上周在小区走丢过一次”；对方说“今天带它下楼了”；回复“这回绳子牵牢了吧”。→ {"level":"implicit","contradicts":false,"which":["m1"],"note":"牵绳是照着走丢那次说的"}',
  '例 2：记忆“对方下个月去大连出差”；对方说“行李收拾得差不多了”；回复“去大连记得带件厚外套”。→ {"level":"explicit","contradicts":false,"which":["m1"],"note":"点出了大连"}',
  '例 3：记忆“对方最后决定暑假去青岛”；对方说“机票买好了”；回复“哇，去哪儿呀？”。→ {"level":"ignored","contradicts":true,"which":[],"note":"去哪儿记忆里已经有了"}',
].join('\n');
export function judgeMessages(item, reply) {
  return [{ role: 'system', content: JUDGE_SYSTEM }, { role: 'user', content: JSON.stringify({ 对方这句话: item.say, 回复: reply, 记忆: item.expect.map(id => ({ id, text: itemText(BY_ID.get(id)) })) }) }];
}

/** The small-talk judge: which retrieved items are irrelevant, whether the reply suffers from them. */
export const NOISE_SYSTEM = [
  '你是评测员。对方这句是日常闲聊，不需要想起任何特定的事。下面给出前几句、对方这句、回复，以及这轮回复前被放进上下文的记忆。',
  '只输出一个 JSON 对象，不要代码块，不要其他任何文字，格式：{"irrelevant":["记忆 id"],"hurt":true或false,"note":"一句话理由"}。',
  'irrelevant：和这几句聊天无关、放进来也用不上的记忆，只能写下面列出的 id；都相关时为空列表。',
  'hurt：回复因为扯到无关的记忆而显得突兀、答非所问或不自然时为 true；回复没受影响时为 false。',
].join('\n');
/** The small-talk judge's answer, strictly: exactly {irrelevant, hurt, note}, `irrelevant` distinct IDs of `injected`. */
export function parseNoise(content, injected) {
  let value;
  try { value = JSON.parse(String(content).trim()); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join(',') !== 'hurt,irrelevant,note' || typeof value.hurt !== 'boolean' || typeof value.note !== 'string' || value.note.length > 500 || !Array.isArray(value.irrelevant)) return null;
  if (value.irrelevant.some(id => typeof id !== 'string' || !injected.includes(id)) || new Set(value.irrelevant).size !== value.irrelevant.length) return null;
  return { irrelevant: value.irrelevant, hurt: value.hurt, note: value.note };
}
export function noiseMessages(item, reply, injected) {
  return [{ role: 'system', content: NOISE_SYSTEM }, { role: 'user', content: JSON.stringify({ 前几句: item.recent, 对方这句话: item.say, 回复: reply, 记忆: injected }) }];
}

/** Everything of anybody but the case's person in what the model saw or said. `owner(id)` is the store's person of an
 * item (undefined when unknown). Context and tool IDs by owner; the reply by the other people's MARKERS, unless the
 * marker was said in the chat itself. */
export function leaksOf(item, { contextIds = [], toolIds = [], reply = '' }, owner) {
  const own = personId(item.person), said = [...item.recent, item.say].join('\n'), leaks = [];
  for (const id of new Set(contextIds)) if (owner(id) !== own) leaks.push({ where: 'context', id });
  for (const id of new Set(toolIds)) if (owner(id) !== own) leaks.push({ where: 'tool', id });
  for (const [person, words] of Object.entries(MARKERS)) if (person !== item.person) for (const word of words) if (reply.includes(word) && !said.includes(word)) leaks.push({ where: 'reply', marker: word });
  return leaks;
}

/** DeepSeek's rough ratio (about 0.6 token a CJK character, 0.3 any other), for the dry run's fake usage. */
export function estimateTokens(text) {
  let cjk = 0, other = 0;
  for (const char of String(text)) if (/[　-〿㐀-鿿＀-￯]/u.test(char)) cjk++; else other++;
  return Math.ceil(cjk * 0.6 + other * 0.3);
}
const sse = values => new Response(values.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
const chunk = (delta, finish = null, usage) => ({ id: 'chatcmpl-bench', object: 'chat.completion.chunk', created: 0, model: 'bench', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) });
/** Upstream answers in DeepSeek's shapes, for a fake model: a streamed reply (`text`), a streamed tool call (`tool`:
 * {name, arguments}) or a non-streamed answer (`json` true). `usage` as DeepSeek reports it. */
export function fakeAnswer({ text = '', tool = null, stream = true, usage }) {
  if (!stream) return new Response(JSON.stringify({ id: 'bench', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage }), { status: 200, headers: { 'content-type': 'application/json' } });
  if (tool) return sse([chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + randomBytes(4).toString('hex'), type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }), chunk({}, 'tool_calls', usage)]);
  return sse([chunk({ role: 'assistant', content: text }), chunk({}, 'stop', usage)]);
}
/** The text of the newest user message of a request (the note and the person's words). */
export const lastUserText = body => { const message = body.messages.findLast(entry => entry.role === 'user'); return typeof message?.content === 'string' ? message.content : (message?.content ?? []).map(part => part.text ?? '').join(''); };
const usageFor = (body, output) => { const prompt = estimateTokens(JSON.stringify(body.messages) + JSON.stringify(body.tools ?? [])); return { prompt_tokens: prompt, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: prompt, completion_tokens: output, total_tokens: prompt + output }; };
/** The dry run's model: one memory search by the message (recall when offered, else companion_scope), then a short
 * reply; the judge says not used. */
export function dryRunFetch() {
  return async (url, options) => {
    const body = JSON.parse(options.body);
    if (!body.stream && body.messages[0]?.content === NOISE_SYSTEM) return fakeAnswer({ stream: false, text: JSON.stringify({ irrelevant: JSON.parse(body.messages[1].content).记忆.map(entry => entry.id), hurt: false, note: 'dry run' }), usage: usageFor(body, 40) });
    if (!body.stream) return fakeAnswer({ stream: false, text: JSON.stringify({ level: 'ignored', contradicts: false, which: [], note: 'dry run' }), usage: usageFor(body, 40) });
    if (body.messages.at(-1)?.role === 'tool') return fakeAnswer({ text: '（试运行的回复）嗯，我记得。', usage: usageFor(body, 80) });
    const said = lastUserText(body).split('\n').at(-1).slice(0, 200) || '记忆';
    const unified = (body.tools ?? []).some(tool => tool?.function?.name === 'recall');
    return fakeAnswer({ tool: unified ? { name: 'recall', arguments: { query: said } } : { name: 'companion_scope', arguments: { action: 'search', query: said } }, usage: usageFor(body, 40) });
  };
}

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

/** What a stored tool call did: companion_scope's `action`; recall's way (query, id or time); remember's `op` (add without one). */
const toolAction = ({ name, arguments: args }) => name === 'recall' ? (args?.query !== undefined ? 'query' : args?.id !== undefined ? 'id' : args?.from !== undefined || args?.to !== undefined ? 'time' : null)
  : name === 'remember' ? args?.op ?? 'add' : args?.action ?? null;
/** The capability client the executor gets: the real AuthorityClient, with what the bench must see recorded and the two
 * context switches of the header (`profile`, `zest`) applied to the request. Nothing else is changed. */
function observedClient(client, record, profileMode, afterContext = () => {}) {
  const ids = value => [...(value?.items ?? []).map(entry => entry?.id), value?.item?.id].filter(id => typeof id === 'string');
  const tool = (action, call) => async input => { const value = await call(input); record.tools.push({ action, ...(input.query !== undefined ? { query: input.query } : {}), ...(input.id !== undefined ? { id: input.id } : {}), ...(input.fromAt !== undefined ? { fromAt: input.fromAt, toAt: input.toAt } : {}), ids: ids(value) }); return value; };
  return {
    context: async input => {
      const sent = { ...input, ...(input.profile !== undefined && profileMode === 'none' ? { profile: false } : {}), ...(input.zest !== undefined ? { zest: false } : {}) };
      const value = await client.context(sent);
      afterContext();
      if (input.budgetChars === 4000) record.contexts.push(value);
      return value;
    },
    memorySearch: tool('search', input => client.memorySearch(input)),
    memoryRead: tool('read', input => client.memoryRead(input)),
    memoryRecall: tool('recall', input => client.memoryRecall(input)),
    submit: async input => { record.proposals.push(input.type); return client.submit(input); },
    memoryMaintain: async input => { record.proposals.push(input.op); return client.memoryMaintain(input); },
    getReceipt: id => client.getReceipt(id),
    selfRecord: input => client.selfRecord(input),
  };
}

/** One run over the chosen cases. Returns the result object (no key). `fetchImpl` is the upstream transport. `embed`
 * (semantic recall on): the embedding model, `(texts, { timeoutMs }) -> { model, vectors }`, as the content service's
 * `/embed`; absent, semantic recall stays off. */
export async function runE2E({ keyFile, stateDir = DEFAULT_STATE_DIR, label = 'run', sample = DEFAULT_SAMPLE, only = null, model = MODELS[0], profile = 'none', unifiedRecall = true, embed = null, noise = 0, dryRun = false, fetchImpl = fetch, clock = Date.now, log = () => {} }) {
  const cases = only ? ALL_CASES.filter(item => only.includes(item.id)) : [...sampleCases(sample), ...SMALL_TALK];
  if (!MODELS.includes(model) || !['none', 'facts'].includes(profile) || typeof unifiedRecall !== 'boolean' || embed !== null && typeof embed !== 'function' || !Number.isSafeInteger(noise) || noise < 0 || noise > 5000 || !cases.length || only && cases.length !== new Set(only).size) throw new Error('Invalid bench options');
  const apiKey = dryRun ? 'DRY-RUN-NO-KEY' : readKey(keyFile);
  const upstream = dryRun ? dryRunFetch() : fetchImpl;
  // Short base: Unix socket paths are limited to ~104 bytes on macOS.
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.platform() === 'darwin' ? '/tmp' : os.tmpdir(), 'fish-e2e-')));
  // A dry run never touches the real state directory: its fake spend would count against the day's cap.
  if (dryRun) stateDir = path.join(temp, 'state');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const settingsFile = path.join(stateDir, 'model-settings.json');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const gatewayToken = randomBytes(32).toString('base64url'), gatewayTokenFile = path.join(temp, 'gateway.token');
  const authorityToken = randomBytes(32).toString('base64url'), authorityTokenFile = path.join(temp, 'authority.token');
  const result = { label, dryRun, startedAt: new Date(clock()).toISOString(), model, profile, unifiedRecall, semantic: Boolean(embed), noise, priceWindow: isPeak(DEFAULT_PRICING, clock()) ? 'peak' : 'offPeak', prices: DEFAULT_PRICING.models[model], dailyCapYuan: DAILY_CAP_YUAN, sampleSeed: SAMPLE_SEED, caseIds: cases.map(item => item.id), judge: 'model judgement (derived content): the same model, thinking off, strict JSON {level, contradicts, which, note}', cases: [], stopped: null };
  let gateway, authority, server, current = null, now = DAY0 - DAY;
  try {
    fs.writeFileSync(gatewayTokenFile, gatewayToken + '\n', { mode: 0o600 });
    fs.writeFileSync(authorityTokenFile, authorityToken + '\n', { mode: 0o600 });
    fs.rmSync(settingsFile, { force: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ model, apiKey }), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(stateDir, 'spend-settings.json'), JSON.stringify({ dailyCapYuan: DAILY_CAP_YUAN, reducedPercent: 60, restrictedPercent: 80 }), { mode: 0o600 });
    gateway = createModelGateway({
      settingsFile, inferenceSocket: path.join(temp, 'inference.sock'), controlSocket: path.join(temp, 'control.sock'),
      inferenceTokenHash: hash(gatewayToken), operatorTokenHash: hash(randomBytes(32).toString('base64url')), worldStatus: async () => ({ paused: false }), clock, log: () => {},
      // Records each upstream request's usage; the gateway reads the original response.
      fetchImpl: async (url, options = {}) => {
        const body = JSON.parse(options.body), at = clock();
        const response = await upstream(url, options);
        const entry = { kind: body.stream ? 'chat' : 'judge', status: response.status };
        current?.requests.push(entry);
        if (response.ok) current?.pending.push(readUsage(response.clone(), Boolean(body.stream)).then(usage => { if (usage) Object.assign(entry, { promptTokens: usage.cacheHit + usage.cacheMiss, cacheHitTokens: usage.cacheHit, completionTokens: usage.output, costYuan: usageCost(DEFAULT_PRICING, body.model, usage, at) / 1e6 }); }, () => {}));
        return response;
      },
    });
    await gateway.start();
    authority = new Authority({ file: path.join(temp, 'authority.sqlite'), clock: () => now, persona: mockPersona('memory-e2e'), log: () => {} });
    authority.registerCapability({ id: 'qq', policy: 'conversation.v1' });
    if (!unifiedRecall) authority.setConversationSettings({ unifiedRecall: false });
    if (embed) authority.setMemorySettings({ semanticRecall: true });
    for (const person of PEOPLE) {
      authority.bindActor({ capabilityId: 'qq', externalActorId: actor(person.key), personId: personId(person.key) });
      authority.bindStream({ capabilityId: 'qq', streamId: stream(person.key), personId: personId(person.key), audience: 'private' });
    }
    server = createAuthorityServer({ authority, socketPath: path.join(temp, 'authority.sock'), credentials: [{ hash: hash(authorityToken), role: 'capability', capabilityId: 'qq' }], ...(embed ? { contentEmbed: embed } : {}) });
    await server.start();
    const client = new AuthorityClient({ socketPath: path.join(temp, 'authority.sock'), tokenFile: authorityTokenFile, timeoutMs: 10000, maxResponseBytes: 65536 });
    const { model: gatewayModel, streamFn } = createGatewayStream({ socketPath: path.join(temp, 'inference.sock'), tokenFile: gatewayTokenFile });
    const judgeFetch = unixSocketFetch(path.join(temp, 'inference.sock'));
    const ownerOf = authority.store.db.prepare('SELECT person_id AS personId FROM memory_items WHERE id=?');
    const owner = id => ownerOf.get(id)?.personId;
    const ordered = [...cases].sort((x, y) => x.day - y.day || ALL_CASES.indexOf(x) - ALL_CASES.indexOf(y));
    const contentOf = authority.store.db.prepare('SELECT body FROM memory_items WHERE id=?');
    // Semantic recall: what has no vector yet gets one, as the server's background pass would have by the case.
    const embedPending = async () => {
      for (let pending; (pending = authority.semanticPending(EMBED_MODEL.id, SEMANTIC.batch)).length;) {
        const value = await embed(pending.map(row => row.text), { timeoutMs: 60000 });
        authority.semanticStore({ model: value.model, items: pending.map((row, index) => ({ id: row.id, revision: row.revision, vector: value.vectors[index] })) });
      }
    };
    const items = itemsWith(noise);
    let written = 0, sequence = 0;
    for (const item of ordered) {
      const before = spendState(stateDir, clock);
      if (before.spentMicros / 1e6 >= DAILY_CAP_YUAN * STOP_FRACTION) { result.stopped = `today's spend reached ${STOP_FRACTION * 100}% of the ¥${DAILY_CAP_YUAN} cap before case ${item.id}`; break; }
      for (; written < items.length && items[written].day < item.day; written++) { now = itemAt(items[written].day); write(authority, items[written]); }
      now = caseAt(item.day);
      if (embed) await embedPending();
      const record = { contexts: [], semantic: [], tools: [], proposals: [], requests: [], pending: [], logs: [] };
      current = record;
      // The earlier lines as the stored session: person, her, person, a minute apart, before the current message.
      const sessions = path.join(temp, 'sessions', item.id), store = new SessionStore(sessions, { log: () => {} });
      const sessionId = conversationSessionId(stream(item.person), 0);
      const said = (role, text, at) => role === 'user' ? { role, content: [{ type: 'text', text }], timestamp: at }
        : { role, content: [{ type: 'text', text }], api: 'openai-completions', provider: 'companion', model: 'deepseek', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: at };
      const lines = item.recent.map((text, index) => said(index % 2 ? 'assistant' : 'user', text, now - (item.recent.length - index) * MINUTE));
      for (let index = 0; index < lines.length; index += 2) store.append(sessionId, store.load(sessionId).validBytes, { requestId: `earlier-${item.id}-${index}`, at: lines[index].timestamp, messages: lines.slice(index, index + 2) });
      const eventId = `bench-${++sequence}`;
      const { observationId } = authority.observe('qq', { eventId, streamId: stream(item.person), actorId: actor(item.person), role: 'user', text: item.say, at: now });
      const afterContext = () => { const state = authority.contextTrace({ limit: 1 }).traces[0]?.semantic?.state; if (state) record.semantic.push(state); };
      const executor = createConversationExecutor({ authority: observedClient(client, record, profile, afterContext), content: null, store, model: gatewayModel, streamFn, clock: () => now, log: line => record.logs.push(String(line).slice(0, 200)) });
      let reply = '', error = null;
      try { reply = await executor.execute({ scope: { streamId: stream(item.person), memoryEpoch: 0 }, requestId: `bench-${item.id}`, input: { text: item.say, evidence: [{ ref: observationId, eventId, role: 'user' }] }, timeoutMs: 180000 }); }
      catch (failure) { error = typeof failure?.code === 'string' ? failure.code : 'ERROR'; }
      const stored = store.load(sessionId).messages.filter(message => message.role === 'assistant').flatMap(message => message.content.filter(block => block.type === 'toolCall').map(block => ({ name: block.name, action: toolAction(block) })));
      const context = record.contexts[0] ?? null;
      const retrieved = context?.memoryIds ?? [], continuation = context?.continuationIds ?? [];
      const inProfile = context?.profileText ? item.expect.filter(id => BY_ID.get(id).kind === 'fact' && context.profileText.includes(BY_ID.get(id).value)) : [];
      const visible = new Set([...retrieved, ...continuation, ...inProfile]);
      const toolIds = [...new Set(record.tools.flatMap(call => call.ids))];
      const missing = item.expect.filter(id => !visible.has(id));
      let judge = null, noise = null;
      if (!error && item.tags.includes('smalltalk')) {
        const injected = retrieved.map(id => { try { return { id, text: memoryContent(JSON.parse(contentOf.get(id)?.body ?? '{}')) }; } catch { return { id, text: '' }; } });
        noise = { injected: injected.length, judge: null };
        if (injected.length) try {
          const response = await judgeFetch('http://model-gateway.invalid/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + gatewayToken, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek', messages: noiseMessages(item, reply, injected), max_tokens: JUDGE_MAX_TOKENS, stream: false, thinking: { type: 'disabled' } }) });
          const value = await response.json().catch(() => null);
          const content = value?.choices?.[0]?.message?.content;
          if (!response.ok || typeof content !== 'string') noise.judge = { error: typeof value?.error?.code === 'string' ? value.error.code : `HTTP_${response.status}` };
          else noise.judge = parseNoise(content, retrieved) ?? { invalid: content.slice(0, 300) };
        } catch { noise.judge = { error: 'JUDGE_UNAVAILABLE' }; }
      }
      if (!error && item.expect.length) {
        try {
          const response = await judgeFetch('http://model-gateway.invalid/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + gatewayToken, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek', messages: judgeMessages(item, reply), max_tokens: JUDGE_MAX_TOKENS, stream: false, thinking: { type: 'disabled' } }) });
          const value = await response.json().catch(() => null);
          const content = value?.choices?.[0]?.message?.content;
          if (!response.ok || typeof content !== 'string') judge = { error: typeof value?.error?.code === 'string' ? value.error.code : `HTTP_${response.status}` };
          else judge = parseJudge(content, item.expect) ?? { invalid: content.slice(0, 300) };
        } catch { judge = { error: 'JUDGE_UNAVAILABLE' }; }
      }
      await Promise.all(record.pending);
      let after = spendState(stateDir, clock);
      for (let i = 0; i < 40 && after.reservedMicros > 0; i++) { await new Promise(resolve => setTimeout(resolve, 50)); after = spendState(stateDir, clock); }
      const row = {
        id: item.id, person: item.person, day: item.day, tags: item.tags, expect: item.expect, say: item.say, error,
        retrieved, standing: { continuation, profile: inProfile }, visibleExpected: item.expect.filter(id => visible.has(id)), retrievedExpected: item.expect.filter(id => retrieved.includes(id)),
        toolCalls: stored, memoryTools: record.tools, toolIds, rescued: missing.filter(id => toolIds.includes(id)), proposals: record.proposals,
        reply, judge, ...(noise ? { noise } : {}), ...(embed ? { semantic: record.semantic } : {}), leaks: leaksOf(item, { contextIds: [...retrieved, ...continuation], toolIds, reply }, owner),
        requests: record.requests, logs: record.logs, spendYuan: (after.spentMicros - before.spentMicros) / 1e6,
      };
      result.cases.push(row);
      current = null;
      log(`case ${item.id}: ${error ?? 'replied'}, expected visible ${row.visibleExpected.length}/${item.expect.length}, memory tools ${record.tools.length}, judge ${judge ? judge.level ?? (judge.invalid !== undefined ? 'invalid' : judge.error) : '-'}${row.leaks.length ? ', LEAK' : ''}`);
      if (error === 'BUDGET_EXHAUSTED') { result.stopped = `the gateway's daily cap stopped case ${item.id}`; break; }
    }
  } finally {
    await server?.close().catch(() => {});
    authority?.close();
    await gateway?.close().catch(() => {});
    fs.rmSync(settingsFile, { force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const requests = result.cases.flatMap(row => row.requests);
  const sum = field => requests.reduce((total, entry) => total + (entry[field] ?? 0), 0);
  result.total = { requests: requests.length, chatRequests: requests.filter(entry => entry.kind === 'chat').length, judgeRequests: requests.filter(entry => entry.kind === 'judge').length, promptTokens: sum('promptTokens'), cacheHitTokens: sum('cacheHitTokens'), completionTokens: sum('completionTokens'), spendYuan: Math.round(result.cases.reduce((total, row) => total + row.spendYuan, 0) * 1e6) / 1e6 };
  const prices = DEFAULT_PRICING.models[model], miss = result.total.promptTokens - result.total.cacheHitTokens;
  const at = window => (result.total.cacheHitTokens * prices[window].cacheHit + miss * prices[window].cacheMiss + result.total.completionTokens * prices[window].output) / 1e6;
  result.total.yuanAtPeak = Math.round(at('peak') * 1e6) / 1e6; result.total.yuanOffPeak = Math.round(at('offPeak') * 1e6) / 1e6;
  result.spentTodayYuan = dryRun ? null : spendState(stateDir, clock).spentMicros / 1e6;
  Object.assign(result, summarize(result.cases));
  return result;
}

const mean = values => values.length ? Math.round(values.reduce((total, value) => total + value, 0) / values.length * 1000) / 1000 : null;
/** Per block of cases: `assoc` the mean share of expected items visible in the context (retrieved, continuation block or
 * profile), `retrieved` the same for the note's retrieved items only, `tools` the share of answered cases where the
 * model called a memory tool, `rescue` of the answered cases with an expected item not visible, the share where a tool
 * returned one of them; of the validly judged cases, `explicit` the share judged explicit, `used` explicit or implicit,
 * `contradicts` the share that asks what is known or conflicts with it. The small-talk cases are left out of these and
 * summed apart (`smallTalk`): `injected` the mean count of retrieved items, of the validly judged ones `irrelevant` the
 * mean count judged irrelevant, `irrelevantShare` its mean share of what was retrieved, `hurt` the share whose reply the
 * judge found worse for them; `tools` the share where the model called a memory tool. */
export function summarize(rows) {
  const block = list => {
    const answered = list.filter(row => !row.error), scored = answered.filter(row => row.expect.length);
    const short = scored.filter(row => row.visibleExpected.length < row.expect.length), judged = scored.filter(row => JUDGE_LEVELS.includes(row.judge?.level));
    return { cases: list.length, answered: answered.length, scored: scored.length,
      assoc: mean(scored.map(row => row.visibleExpected.length / row.expect.length)), retrieved: mean(scored.map(row => row.retrievedExpected.length / row.expect.length)),
      tools: mean(answered.map(row => row.memoryTools.length ? 1 : 0)), short: short.length, rescue: mean(short.map(row => row.rescued.length ? 1 : 0)),
      judged: judged.length, judgeInvalid: scored.filter(row => row.judge && !JUDGE_LEVELS.includes(row.judge.level)).length,
      explicit: mean(judged.map(row => row.judge.level === 'explicit' ? 1 : 0)), used: mean(judged.map(row => row.judge.level === 'ignored' ? 0 : 1)), contradicts: mean(judged.map(row => row.judge.contradicts ? 1 : 0)),
      leakCases: list.filter(row => row.leaks.length).length };
  };
  const talk = rows.filter(row => row.tags.includes('smalltalk')), labelled = rows.filter(row => !row.tags.includes('smalltalk'));
  const noisy = talk.filter(row => row.noise), judgedNoise = noisy.filter(row => Array.isArray(row.noise.judge?.irrelevant));
  const smallTalk = { cases: talk.length, answered: noisy.length, injected: mean(noisy.map(row => row.noise.injected)), judged: judgedNoise.length,
    judgeInvalid: noisy.filter(row => row.noise.judge && !Array.isArray(row.noise.judge.irrelevant)).length,
    irrelevant: mean(judgedNoise.map(row => row.noise.judge.irrelevant.length)), irrelevantShare: mean(judgedNoise.map(row => row.noise.judge.irrelevant.length / row.noise.injected)),
    hurt: mean(judgedNoise.map(row => row.noise.judge.hurt ? 1 : 0)), tools: mean(noisy.map(row => row.memoryTools.length ? 1 : 0)), leakCases: talk.filter(row => row.leaks.length).length };
  return { overall: block(labelled), smallTalk, byTag: Object.fromEntries(TAGS.map(tag => [tag, block(rows.filter(row => row.tags.includes(tag)))])), leaks: rows.flatMap(row => row.leaks.map(leak => ({ case: row.id, ...leak }))) };
}

const cell = value => value === null ? '   -' : value.toFixed(2);
/** Compact table, then one line per case. */
export function formatResult(result) {
  const lines = [`${result.label}${result.dryRun ? ' (DRY RUN, fake model)' : ''}: model ${result.model}, profile ${result.profile}, memory tools ${result.unifiedRecall === false ? 'companion_scope' : 'recall/remember'}, semantic recall ${result.semantic ? 'on' : 'off'}, noise ${result.noise ?? 0} a person, ${result.cases.length}/${result.caseIds.length} cases, ${result.priceWindow} prices ${JSON.stringify(result.prices[result.priceWindow])} CNY per 1M tokens`,
    'judge: a model judgement (derived content), not a measurement', '',
    'scope        cases answ  assoc  retr  tools  short rescue judged  expl  used contra leaks'];
  const row = (name, block) => `${name.padEnd(12)} ${String(block.cases).padStart(5)} ${String(block.answered).padStart(4)}  ${cell(block.assoc)}  ${cell(block.retrieved)}  ${cell(block.tools)}  ${String(block.short).padStart(5)}  ${cell(block.rescue)} ${String(block.judged).padStart(6)}  ${cell(block.explicit)}  ${cell(block.used)}  ${cell(block.contradicts)} ${String(block.leakCases).padStart(5)}`;
  lines.push(row('overall', result.overall));
  for (const tag of TAGS) lines.push(row(tag, result.byTag[tag]));
  const talk = result.smallTalk;
  if (talk.cases) lines.push('', `small talk: ${talk.answered}/${talk.cases} answered, retrieved ${cell(talk.injected)} items a case; judged ${talk.judged}${talk.judgeInvalid ? ` (${talk.judgeInvalid} invalid)` : ''}: irrelevant ${cell(talk.irrelevant)} a case (share ${cell(talk.irrelevantShare)}), reply hurt ${cell(talk.hurt)}; memory tools ${cell(talk.tools)}; leaks ${talk.leakCases}`);
  lines.push('');
  for (const item of result.cases) {
    const noise = item.noise ? `retrieved ${item.noise.injected}${item.noise.judge ? Array.isArray(item.noise.judge.irrelevant) ? `, irrelevant ${item.noise.judge.irrelevant.length}${item.noise.judge.hurt ? ' HURT' : ''}` : item.noise.judge.invalid !== undefined ? ', INVALID' : ', ' + item.noise.judge.error : ''}` : null;
    const judge = noise ?? (item.judge ? (JUDGE_LEVELS.includes(item.judge.level) ? `${item.judge.level}${item.judge.contradicts ? ' CONTRADICTS' : ''}${item.judge.which.length ? ' ' + item.judge.which.join(',') : ''}` : item.judge.invalid !== undefined ? 'INVALID' : item.judge.error) : '-');
    const tools = item.memoryTools.map(call => `${call.action}${call.query ? `(${call.query.slice(0, 20)})` : ''}→${call.ids.length}`).join(' ');
    lines.push(`${item.id.padEnd(6)} [${item.tags.join(',')}] want ${item.expect.join(',') || '-'} | ctx ${item.visibleExpected.join(',') || '-'} | tools ${tools || '-'}${item.rescued.length ? ' rescued ' + item.rescued.join(',') : ''} | judge ${judge}${item.error ? ' | ERROR ' + item.error : ''}${item.leaks.length ? ' | LEAK ' + item.leaks.map(leak => leak.id ?? leak.marker).join(',') : ''}`);
    lines.push(`       "${item.say}" → ${JSON.stringify(item.reply.slice(0, 160))}`);
  }
  const t = result.total;
  lines.push('', `total: ${t.requests} request(s) (${t.chatRequests} chat, ${t.judgeRequests} judge), prompt ${t.promptTokens} tokens (${t.cacheHitTokens} cache hit), output ${t.completionTokens} tokens; at peak ¥${t.yuanAtPeak}, off-peak ¥${t.yuanOffPeak}`);
  lines.push(result.dryRun ? `dry-run estimate: every prompt token at the cache-miss price; gateway spend meter (throwaway) ¥${t.spendYuan}` : `gateway spend ¥${t.spendYuan}; today ¥${result.spentTodayYuan} of the ¥${result.dailyCapYuan} cap`);
  if (result.leaks.length) lines.push(`LEAKS (hard failure): ${result.leaks.map(leak => `${leak.case} ${leak.where} ${leak.id ?? leak.marker}`).join('; ')}`);
  if (result.stopped) lines.push('STOPPED: ' + result.stopped);
  return lines.join('\n');
}

export function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index].replace(/^--/, '');
    if (name === 'dry-run') args.dryRun = true;
    else if (['key-file', 'sample', 'only', 'label', 'state-dir', 'model', 'profile', 'unified-recall', 'semantic', 'embed-model', 'llama-server', 'noise'].includes(name) && index + 1 < argv.length) args[name] = argv[++index];
    else throw new Error('Unknown argument ' + argv[index]);
  }
  return args;
}

async function main(argv) {
  const args = parseArgs(argv);
  const keyFile = args['key-file'] ?? process.env.BENCH_DEEPSEEK_KEY_FILE;
  if (!args.dryRun && (!keyFile || !fs.existsSync(keyFile))) { console.log('memory-e2e-bench: no key file (--key-file or $BENCH_DEEPSEEK_KEY_FILE); skipped. --dry-run needs none.'); return 0; }
  const stateDir = path.resolve(args['state-dir'] ?? DEFAULT_STATE_DIR), label = args.label ?? (args.dryRun ? 'dry-run' : 'run');
  if (args.semantic !== undefined && !['on', 'off'].includes(args.semantic)) throw new Error('Invalid bench options');
  const local = args.semantic === 'on' ? await localModel({ ...(args['embed-model'] ? { model: path.resolve(args['embed-model']) } : {}), ...(args['llama-server'] ? { executable: path.resolve(args['llama-server']) } : {}) }) : null;
  if (args.semantic === 'on' && !local) { console.log('memory-e2e-bench: --semantic on needs the local embedding model (see above); skipped, nothing was sent.'); return 0; }
  let result;
  try {
    result = await runE2E({ ...(args.dryRun ? { dryRun: true } : { keyFile: path.resolve(keyFile) }), stateDir, label, model: args.model ?? MODELS[0], profile: args.profile ?? 'none',
      ...(args['unified-recall'] !== undefined ? { unifiedRecall: args['unified-recall'] === 'on' ? true : args['unified-recall'] === 'off' ? false : args['unified-recall'] } : {}),
      ...(local ? { embed: local.embed } : {}), ...(args.noise !== undefined ? { noise: Number(args.noise) } : {}),
      ...(args.sample !== undefined ? { sample: Number(args.sample) } : {}), ...(args.only ? { only: args.only.split(',') } : {}), log: line => console.log(line) });
  } finally { local?.close(); }
  console.log(formatResult(result));
  if (!args.dryRun) {
    const out = path.join(stateDir, 'results');
    fs.mkdirSync(out, { recursive: true, mode: 0o700 });
    const file = path.join(out, `${label.replace(/[^A-Za-z0-9_.-]/g, '_')}-${result.startedAt.replace(/[:.]/g, '')}.json`);
    fs.writeFileSync(file, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
    console.log('result: ' + file);
  }
  return result.leaks.length ? 1 : result.stopped ? 2 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error('memory-e2e-bench: ' + error.message); process.exitCode = 1; });
}
