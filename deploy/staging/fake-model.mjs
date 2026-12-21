#!/usr/bin/env node
// Staging-only model gateway launcher: the release's real createModelGateway (spend meter,
// daily cap, pause checks, sockets) with a scripted, deterministic stand-in for DeepSeek injected
// as fetchImpl. No provider is ever called. Never part of a release or a production unit;
// the production gateway has no configurable upstream.
//   node fake-model.mjs --release <release dir> --config <model-gateway.json> --script <rules.json> --log <requests.jsonl>
// Script file: [{ match, reply?, propose?: { type, payload }, retry?: { type, payload }, activity?: { capability, action, input? }, scope?: { action, query?|id?|from?,to? }, self?: { mood?, note?, outreach? }, workspace?: { action, ... } | [...], usage?: { prompt_tokens, completion_tokens }, delayMs? }]
// `delayMs` (1..10000): every answer of that rule comes that much later (logged as `delayMs`; `at` is when it was asked),
// so a scenario can tell two turns that overlapped from two that ran one after the other.
// The first rule whose `match` occurs in the newest user message applies. `propose` makes the
// first answer a companion_scope propose tool call (evidence ref taken from the memory-hub note
// that leads the newest user message); the answer after the tool result is `reply`. `retry` (with `propose`)
// makes the answer to the first tool result a second propose, without an id; `reply` follows its result.
// `activity` makes the first answer a companion_activity tool call with exactly these arguments (only when the
// request offers that tool); the answer after its result is `reply`.
// A rule with both `propose` and `activity` makes the propose call first and the activity call after its result.
// `scope` makes the first answer a companion_scope call with exactly these arguments (a search, read or recall);
// the answer after its result is `reply`.
// When the request offers `remember` and `recall` instead of companion_scope (the operator's `unifiedRecall`, on by
// default), `propose` and `retry` are a remember call { ref, type, payload } and `scope` a recall call (search: query;
// read: id; recall: from and to).
// `self` makes the first answer a companion_self tool call with exactly these arguments (only when the request offers
// that tool, i.e. in her private wake-up); the answer after its result is `reply`. A list of such arguments makes one
// call after another, each after the result of the one before, and `reply` after the last. In an `activity`,
// `about: "@text"` stands for the ref (i1, i2, ...) of the briefing line under "最近在想的事" that contains that text,
// and `pick: "@text"` for the number (v1, v2, ...) of the video whose title contains it in a tool result of this turn.
// `workspace` does the same with companion_workspace (only when the request offers it, i.e. in her work time): one
// call or a list of them, each after the result of the one before, then `reply`.
// Each logged request also records `tools` (the names of the tools it offered), `notes` (the memory-hub note of every user message, oldest first),
// `turns` (the number of user messages) and `hashes` (one per message, system first), so a scenario can
// compare whole requests without the log holding every request in full.
// A consolidation request of the memory worker (not streamed; its user message is JSON with a `messages`
// list of [ref, speaker, time, text] rows) is answered by the first rule that has `consolidate` and whose
// `match` occurs in one of those rows: { match, consolidate: { summary, feeling?, facts?: [{ key, value,
// quote, in? }] } }. Each fact gets the ref of the first row containing `in` (default: its quote), so a
// script can point a quote at the wrong row or misquote it. Without such a rule the answer is a plain
// valid digest. Rules with `consolidate` never answer a chat, and chat rules never answer a consolidation.
// It is logged with `consolidation: true`, its user message as `maintenance`, and an empty `userText`.
// With maintenance by id (the request carries `items`), `consolidate` may also give `ops` and `portrait` as the worker
// prompt asks for them, where a value written "@text" stands for: in `ref`, the ref of the first row containing it; in
// `id`/`ids` of an item op, the ref of the first offered fact (key or value) or open intent containing it; in `id` of a
// portrait op, the ref of the first portrait sentence containing it; in `from`, the first offered fact containing it
// (`d` stays the digest). One found nowhere becomes `x999` (an unusable answer, like a misquoted ref).
// A diary request of the memory worker (not streamed; its user message is JSON with `day`, `digests` and `notes`)
// is answered by the first rule that has `diary` and whose `match` occurs in one of its digest or note rows, or in one
// of her own moods and essays of the day (`own.moods`, `own.essays`, from the release that hands them out):
// { match, diary: { private, topics? } }; `usedIds` are the refs of the rows containing `match`, and each of `topics`
// (texts) is answered as `{ text, from }` with those same refs. Without such a rule
// the answer is a plain valid diary using every digest and note row (none of her own). Rules with `diary` answer nothing else. It is logged
// with `diary: true`, its user message as `maintenance`, and an empty `userText`.
// An open diary request (one person's digests of the day: the same JSON without `notes`) is answered the same
// way from the rule's `diary.open`, as `{ open, usedIds }`, and logged with `openDiary: true` instead of `diary`.
// A summary of the earlier messages of her night (not streamed; its user message is JSON with `lines` only) is answered
// by the first rule that has `night` and whose `match` occurs in one of the lines: { match, night: { summary } }.
// Without such a rule the answer is DEFAULT_NIGHT. Logged with `night: true` and its user message as `maintenance`.
// A portrait request (one person's `facts`, `digests` and `current`, no `day`) is answered from the first rule with
// `portrait` whose `match` occurs in one of its rows, and logged with `portrait: true` (see planReply).
// A relations request (everybody's `people` with their facts and the kept `relations`, no `day`) is answered from the
// first rule with `relations` whose `match` occurs in one of the facts, and logged with `relations: true` (see planReply).
// A web search (the gateway's /v1/web/search) gets one fixed MOCK result and is logged with `search: true`
// and the query as `userText`; a query containing "MOCK-自查" also gets the one page the fake web can be read from. A vision request is a non-streamed chat completion and is answered like one.
// A release with provider adapters also gets the mock provider (fake-provider.mjs) and its capability row; its
// upstream requests are logged with `provider: "mock"` and the method and path as `userText`.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FAKE_CAPABILITY, FAKE_PROVIDER, createFakeProviderUpstream } from './fake-provider.mjs';

export const DEFAULT_REPLY = 'MOCK-REPLY';
export const DEFAULT_USAGE = Object.freeze({ prompt_tokens: 100, completion_tokens: 20 });
export const DEFAULT_DIGEST = Object.freeze({ summary: 'MOCK-DIGEST 一段没有编排的闲聊', feeling: '', facts: [] });
export const DEFAULT_DIARY = Object.freeze({ private: 'MOCK-DIARY 私密：没有编排的一天', open: 'MOCK-DIARY 明面：没有编排的一天' });
export const DEFAULT_NIGHT = 'MOCK-NIGHT 对方夜里说了几件事';

/** The rows of a consolidation request ([ref, speaker, time, text]), or null for any other request. */
export function consolidationRows(body, userText) {
  if (body?.stream === true) return null;
  try { const rows = JSON.parse(userText)?.messages; return Array.isArray(rows) && rows.every(row => Array.isArray(row) && row.length === 4 && row.every(cell => typeof cell === 'string')) ? rows : null; } catch { return null; }
}
/** The material rows of a reflection request of the memory worker (her diaries, moods, notes, what she read and her
 * own items, each with a `ref`), or null for any other request. */
export function reflectionRows(body, userText) {
  if (body?.stream === true) return null;
  const lists = ['diaries', 'moods', 'essays', 'seen', 'items'];
  // `topics` (the topics of chats her diaries named) only from the release that hands them out.
  try { const input = JSON.parse(userText); return typeof input?.day === 'string' && lists.every(key => Array.isArray(input[key])) ? [...lists, 'topics'].flatMap(key => input[key] ?? []).filter(row => typeof row?.ref === 'string') : null; } catch { return null; }
}
/** The lines of a night summary request of the memory worker (the person's messages), or null for any other request. */
export function nightLines(body, userText) {
  if (body?.stream === true) return null;
  try { const input = JSON.parse(userText); return input && Object.keys(input).length === 1 && Array.isArray(input.lines) && input.lines.length && input.lines.every(line => typeof line === 'string') ? input.lines : null; } catch { return null; }
}
/** `ops` and `portrait` of a scripted consolidation with "@text" resolved against the request (see the header). */
function maintenanceOf(scripted, rows, userText) {
  let input = {};
  try { input = JSON.parse(userText) ?? {}; } catch {}
  const facts = input.items?.facts ?? [], intents = input.items?.intents ?? [], portrait = input.portrait ?? [];
  const at = value => typeof value === 'string' && value.startsWith('@') ? value.slice(1) : null;
  const ref = value => at(value) === null ? value : rows.find(row => row[3].includes(at(value)))?.[0] ?? 'x999';
  const fact = value => at(value) === null ? value : facts.find(row => `${row.key} ${row.value}`.includes(at(value)))?.id ?? 'x999';
  const item = value => at(value) === null ? value : facts.find(row => `${row.key} ${row.value}`.includes(at(value)))?.id ?? intents.find(row => row.text.includes(at(value)))?.id ?? 'x999';
  const sentence = value => at(value) === null ? value : portrait.find(row => row.text.includes(at(value)))?.id ?? 'x999';
  const ops = (scripted.ops ?? []).map(op => ({ ...op, ...(op.id !== undefined ? { id: item(op.id) } : {}), ...(Array.isArray(op.ids) ? { ids: op.ids.map(item) } : {}), ...(op.ref !== undefined ? { ref: ref(op.ref) } : {}) }));
  const revised = (scripted.portrait ?? []).map(op => ({ ...op, ...(op.id !== undefined ? { id: sentence(op.id) } : {}), ...(Array.isArray(op.from) ? { from: op.from.map(fact) } : {}) }));
  return { ...(scripted.ops ? { ops } : {}), ...(scripted.portrait ? { portrait: revised } : {}) };
}
/** The material rows of a portrait request of the memory worker (one person's facts and digests, each with a `ref`;
 * no day, unlike a diary), or null for any other request. */
export function portraitRows(body, userText) {
  if (body?.stream === true) return null;
  try { const input = JSON.parse(userText); return input?.day === undefined && ['facts', 'digests', 'current'].every(key => Array.isArray(input?.[key])) ? [...input.facts, ...input.digests].filter(row => typeof row?.ref === 'string') : null; } catch { return null; }
}
/** The fact rows of a relations request of the memory worker (`people` with their facts, each fact with a `ref` and
 * the person's `ref` as `person`; no day), or null for any other request. */
export function relationsRows(body, userText) {
  if (body?.stream === true) return null;
  try { const input = JSON.parse(userText); return input?.day === undefined && Array.isArray(input?.people) && Array.isArray(input?.relations) ? input.people.flatMap(person => (Array.isArray(person?.facts) ? person.facts : []).map(row => ({ ...row, person: person.ref }))).filter(row => typeof row?.ref === 'string') : null; } catch { return null; }
}
/** The material rows of a diary request (its digests and notes, and her own moods and essays of the day; each with a
 * `ref`), or null for any other request. */
export function diaryRows(body, userText) {
  if (body?.stream === true) return null;
  try { const input = JSON.parse(userText), own = input?.own ?? {}; return typeof input?.day === 'string' && Array.isArray(input.digests) && Array.isArray(input.notes) ? [...input.digests, ...input.notes, ...(Array.isArray(own.moods) ? own.moods : []), ...(Array.isArray(own.essays) ? own.essays : [])].filter(row => typeof row?.ref === 'string') : null; } catch { return null; }
}
/** Whether a diary row is one of her own moods or essays (refs m1…, e1…). */
const ownRow = row => /^[me]\d+$/.test(row.ref);
/** The digest rows of an open diary request (a day and one person's digests, no notes), or null for any other request. */
export function openDiaryRows(body, userText) {
  if (body?.stream === true) return null;
  try { const input = JSON.parse(userText); return typeof input?.day === 'string' && Array.isArray(input.digests) && input.digests.length > 0 && input.notes === undefined && input.messages === undefined ? input.digests.filter(row => typeof row?.ref === 'string') : null; } catch { return null; }
}
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text).join('') : '';

// The executor's note delimiter (capabilities/conversation/agent.js NOTE_OPEN). This staging tool is
// uploaded on its own, so it cannot import the release's constant.
const NOTE_OPEN = '<<<记忆中枢附注开始>>>';

/** The observation ref the executor offers as evidence for this run (the evidence line of its note). */
export function evidenceRef(note) {
  const match = /^本轮可引用的聊天证据：(\[.*\])\s*$/m.exec(note);
  try { return JSON.parse(match[1]).find(item => item.role === 'user')?.ref ?? null; } catch { return null; }
}

/** The newest user message apart: the executor's memory-hub note (its first text block) and what the person typed. */
function splitUser(content) {
  const parts = Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text) : [textOf(content)];
  return parts.length > 1 && parts[0].startsWith(NOTE_OPEN) ? { context: parts[0], userText: parts.slice(1).join('') } : { context: '', userText: parts.join('') };
}

/** Pure decision: what the scripted model answers to one upstream chat-completions body. */
export function planReply(body, rules = []) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages.findLastIndex(message => message?.role === 'user');
  const { context, userText } = last < 0 ? { context: '', userText: '' } : splitUser(messages[last].content), system = messages[0]?.role === 'system' ? textOf(messages[0].content) : '';
  // Everything else the model was sent: earlier dialogue, and this run's tool calls and results.
  const rest = JSON.stringify(messages.filter((message, index) => index !== last && !(index === 0 && message?.role === 'system')));
  const toolResult = last < 0 ? undefined : messages.slice(last + 1).findLast(message => message?.role === 'tool');
  const afterTool = toolResult !== undefined;
  const rows = consolidationRows(body, userText);
  if (rows) {
    const scripted = rules.find(item => typeof item?.match === 'string' && item.match && item.consolidate && rows.some(row => row[3].includes(item.match)))?.consolidate ?? DEFAULT_DIGEST;
    const facts = (scripted.facts ?? []).map(({ in: where, ...fact }) => ({ ...fact, ref: rows.find(row => row[3].includes(where ?? fact.quote))?.[0] ?? 'o999' }));
    const usage = { ...DEFAULT_USAGE, total_tokens: DEFAULT_USAGE.prompt_tokens + DEFAULT_USAGE.completion_tokens };
    const maintained = scripted.ops || scripted.portrait ? maintenanceOf(scripted, rows, userText) : {};
    return { kind: 'text', consolidation: true, maintenance: userText, userText: '', system, context: '', rest: '', notes: [], turns: 1, hashes: [], afterTool: false, usage, stream: false, text: JSON.stringify({ summary: scripted.summary, feeling: scripted.feeling ?? '', facts, ...maintained }) };
  }
  // A reflection request is answered by the first rule that has `reflection` and whose `match` occurs in one of its
  // rows: { match, reflection: { add?, refresh?, drop?, doc?, docFrom? } }, the answer as Authority takes it, where a
  // ref written "@text" stands for the ref of the first row containing that text. Without such a rule the answer
  // is `{}` (nothing kept). Logged with `reflection: true` and its user message as `maintenance`.
  const reflected = reflectionRows(body, userText);
  if (reflected) {
    const holds = (row, text) => Object.values(row).some(value => typeof value === 'string' && value.includes(text));
    const scripted = rules.find(item => typeof item?.match === 'string' && item.match && item.reflection && reflected.some(row => holds(row, item.match)))?.reflection ?? {};
    const ref = value => typeof value === 'string' && value.startsWith('@') ? reflected.find(row => holds(row, value.slice(1)))?.ref ?? 'x999' : value, refs = list => Array.isArray(list) ? list.map(ref) : list;
    const answer = {
      ...(scripted.add ? { add: scripted.add.map(entry => ({ ...entry, from: refs(entry.from) })) } : {}), ...(scripted.refresh ? { refresh: scripted.refresh.map(entry => ({ ref: ref(entry.ref), from: refs(entry.from) })) } : {}),
      ...(scripted.drop ? { drop: refs(scripted.drop) } : {}), ...(scripted.doc ? { doc: scripted.doc, docFrom: refs(scripted.docFrom) } : {}),
    };
    const usage = { ...DEFAULT_USAGE, total_tokens: DEFAULT_USAGE.prompt_tokens + DEFAULT_USAGE.completion_tokens };
    return { kind: 'text', reflection: true, maintenance: userText, userText: '', system, context: '', rest: '', notes: [], turns: 1, hashes: [], afterTool: false, usage, stream: false, text: JSON.stringify(answer) };
  }
  const night = nightLines(body, userText);
  if (night) {
    const scripted = rules.find(item => typeof item?.match === 'string' && item.match && item.night && night.some(line => line.includes(item.match)))?.night;
    const usage = { ...DEFAULT_USAGE, total_tokens: DEFAULT_USAGE.prompt_tokens + DEFAULT_USAGE.completion_tokens };
    return { kind: 'text', night: true, maintenance: userText, userText: '', system, context: '', rest: '', notes: [], turns: 1, hashes: [], afterTool: false, usage, stream: false, text: JSON.stringify({ summary: scripted?.summary ?? DEFAULT_NIGHT }) };
}
  // A portrait request is answered by the first rule that has `portrait` and whose `match` occurs in one of its rows
  // (that person's facts and digests): { match, portrait: { sentences: [{ text, from }] } }, where a ref written
  // "@text" stands for the ref of the first row containing that text. Without such a rule the answer has no sentence
  // (nothing is written). Logged with `portrait: true` and its user message as `maintenance`.
  const portrayed = portraitRows(body, userText);
  if (portrayed) {
    const holds = (row, text) => Object.values(row).some(value => typeof value === 'string' && value.includes(text));
    const scripted = rules.find(item => typeof item?.match === 'string' && item.match && item.portrait && portrayed.some(row => holds(row, item.match)))?.portrait ?? {};
    const ref = value => typeof value === 'string' && value.startsWith('@') ? portrayed.find(row => holds(row, value.slice(1)))?.ref ?? 'x999' : value;
    const answer = { sentences: (scripted.sentences ?? []).map(sentence => ({ text: sentence.text, from: Array.isArray(sentence.from) ? sentence.from.map(ref) : sentence.from })) };
    const usage = { ...DEFAULT_USAGE, total_tokens: DEFAULT_USAGE.prompt_tokens + DEFAULT_USAGE.completion_tokens };
    return { kind: 'text', portrait: true, maintenance: userText, userText: '', system, context: '', rest: '', notes: [], turns: 1, hashes: [], afterTool: false, usage, stream: false, text: JSON.stringify(answer) };
  }
  // A relations request is answered by the first rule that has `relations` and whose `match` occurs in one of its facts:
  // { match, relations: { relations: [{ a, b, relation, inverse, aName, bName, from }], remove } }, where "@text" in
  // `from`, `aName` or `bName` stands for the ref of the first fact containing that text, and in `a` or `b` for the
  // person whose fact it is. Without such a rule the answer has no relation. Logged with `relations: true`.
  const related = relationsRows(body, userText);
  if (related) {
    const holds = (row, text) => [row.key, row.value].some(value => typeof value === 'string' && value.includes(text));
    const scripted = rules.find(item => typeof item?.match === 'string' && item.match && item.relations && related.some(row => holds(row, item.match)))?.relations ?? {};
    const at = (value, field) => typeof value === 'string' && value.startsWith('@') ? related.find(row => holds(row, value.slice(1)))?.[field] ?? 'x999' : value;
    const answer = { relations: (scripted.relations ?? []).map(item => ({ ...item, a: at(item.a, 'person'), b: at(item.b, 'person'), aName: at(item.aName, 'ref'), bName: at(item.bName, 'ref'), from: Array.isArray(item.from) ? item.from.map(value => at(value, 'ref')) : item.from })), remove: scripted.remove ?? [] };
    const usage = { ...DEFAULT_USAGE, total_tokens: DEFAULT_USAGE.prompt_tokens + DEFAULT_USAGE.completion_tokens };
    return { kind: 'text', relations: true, maintenance: userText, userText: '', system, context: '', rest: '', notes: [], turns: 1, hashes: [], afterTool: false, usage, stream: false, text: JSON.stringify(answer) };
  }
  const openMaterial = openDiaryRows(body, userText), material = openMaterial ?? diaryRows(body, userText);
  if (material) {
    const holds = (row, text) => Object.values(row).some(value => typeof value === 'string' && value.includes(text));
    const scripted = rules.find(item => typeof item?.match === 'string' && item.match && item.diary && material.some(row => holds(row, item.match)));
    const usage = { ...DEFAULT_USAGE, total_tokens: DEFAULT_USAGE.prompt_tokens + DEFAULT_USAGE.completion_tokens };
    const field = openMaterial ? 'open' : 'private';
    const usedIds = material.filter(row => scripted ? holds(row, scripted.match) : !ownRow(row)).map(row => row.ref);
    const answer = { [field]: { text: scripted?.diary[field] ?? DEFAULT_DIARY[field] }, ...(!openMaterial && Array.isArray(scripted?.diary.topics) ? { topics: scripted.diary.topics.map(text => ({ text, from: usedIds })) } : {}), usedIds };
    return { kind: 'text', ...(openMaterial ? { openDiary: true } : { diary: true }), maintenance: userText, userText: '', system, context: '', rest: '', notes: [], turns: 1, hashes: [], afterTool: false, usage, stream: false, text: JSON.stringify(answer) };
  }
  const rule = rules.find(item => typeof item?.match === 'string' && item.match && !item.consolidate && !item.diary && !item.reflection && !item.night && !item.portrait && !item.relations && userText.includes(item.match)) ?? {};
  const usage = { ...DEFAULT_USAGE, ...rule.usage };
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  const users = messages.filter(message => message?.role === 'user');
  const shape = { notes: users.map(message => splitUser(message.content).context).filter(Boolean), turns: users.length, hashes: messages.map(message => createHash('sha256').update(JSON.stringify(message)).digest('hex').slice(0, 16)) };
  const base = { userText, system, context, rest, ...shape, afterTool, ...(afterTool ? { toolResult: textOf(toolResult.content) } : {}), usage, stream: body?.stream === true, ...(Number.isInteger(rule.delayMs) && rule.delayMs >= 1 && rule.delayMs <= 10000 ? { delayMs: rule.delayMs } : {}) };
  const ref = evidenceRef(context), offers = name => body.tools?.some(tool => tool?.function?.name === name);
  // The unified memory tools in place of companion_scope.
  if (base.stream && !offers('companion_scope') && offers('remember')) {
    const tools = messages.slice(last + 1).filter(message => message?.role === 'tool').length;
    if (rule.propose && ref && (!afterTool || rule.retry && tools === 1)) {
      const { type, payload } = afterTool ? rule.retry : rule.propose;
      return { ...base, kind: 'tool', call: { name: 'remember', arguments: { ref, type, payload } } };
    }
  }
  if (base.stream && rule.scope && !afterTool && !offers('companion_scope') && offers('recall')) {
    const { action, query, id, from, to } = rule.scope;
    return { ...base, kind: 'tool', call: { name: 'recall', arguments: action === 'search' ? { query } : action === 'read' ? { id } : { from, to } } };
  }
  if (base.stream && rule.propose && !afterTool && ref && body.tools?.some(tool => tool?.function?.name === 'companion_scope')) {
    const id = 'mock-' + createHash('sha256').update(ref).digest('hex').slice(0, 16);
    return { ...base, kind: 'tool', call: { name: 'companion_scope', arguments: { action: 'propose', id, ref, type: rule.propose.type, payload: rule.propose.payload } } };
  }
  if (base.stream && rule.scope && !afterTool && body.tools?.some(tool => tool?.function?.name === 'companion_scope')) return { ...base, kind: 'tool', call: { name: 'companion_scope', arguments: rule.scope } };
  if (base.stream && rule.activity && !afterTool && body.tools?.some(tool => tool?.function?.name === 'companion_activity')) return { ...base, kind: 'tool', call: { name: 'companion_activity', arguments: rule.activity } };
  if (base.stream && rule.content && !afterTool && body.tools?.some(tool => tool?.function?.name === 'companion_content')) return { ...base, kind: 'tool', call: { name: 'companion_content', arguments: rule.content } };
  const selfCalls = rule.self === undefined ? [] : Array.isArray(rule.self) ? rule.self : [rule.self], answered = last < 0 ? 0 : messages.slice(last + 1).filter(message => message?.role === 'tool').length;
  if (base.stream && answered < selfCalls.length && body.tools?.some(tool => tool?.function?.name === 'companion_self')) {
    const args = selfCalls[answered], about = args.activity?.about, pick = args.activity?.pick;
    if (typeof pick === 'string' && pick.startsWith('@')) {
      const shown = [...messages.slice(last + 1).filter(message => message?.role === 'tool').map(message => textOf(message.content)).join('\n').matchAll(/"pick":"(v\d+)","title":"([^"]*)"/g)].find(([, , title]) => title.includes(pick.slice(1)));
      return { ...base, kind: 'tool', call: { name: 'companion_self', arguments: { ...args, activity: { ...args.activity, pick: shown?.[1] ?? pick } } } };
    }
    // "@text": the ref of the briefing line that holds it ("- [i2] ...text..."); one that is nowhere stays as written.
    const ref = typeof about === 'string' && about.startsWith('@') ? /^- \[(i\d+)\] /.exec(userText.split('\n').find(line => /^- \[i\d+\] /.test(line) && line.includes(about.slice(1))) ?? '')?.[1] ?? about : about;
    return { ...base, kind: 'tool', call: { name: 'companion_self', arguments: about === undefined ? args : { ...args, activity: { ...args.activity, about: ref } } } };
  }
  // Her work time: the same, one companion_workspace call after another (only when the request offers that tool).
  const workCalls = rule.workspace === undefined ? [] : Array.isArray(rule.workspace) ? rule.workspace : [rule.workspace];
  if (base.stream && answered < workCalls.length && body.tools?.some(tool => tool?.function?.name === 'companion_workspace')) return { ...base, kind: 'tool', call: { name: 'companion_workspace', arguments: workCalls[answered] } };
  if (base.stream && rule.propose && rule.activity && !rule.retry && ref && messages.slice(last + 1).filter(message => message?.role === 'tool').length === 1 && body.tools?.some(tool => tool?.function?.name === 'companion_activity')) return { ...base, kind: 'tool', call: { name: 'companion_activity', arguments: rule.activity } };
  if (base.stream && rule.propose && rule.retry && ref && messages.slice(last + 1).filter(message => message?.role === 'tool').length === 1) {
    return { ...base, kind: 'tool', call: { name: 'companion_scope', arguments: { action: 'propose', ref, type: rule.retry.type, payload: rule.retry.payload } } };
  }
  return { ...base, kind: 'text', text: typeof rule.reply === 'string' ? rule.reply : base.stream ? DEFAULT_REPLY : 'OK' };
}

const chunk = (delta, finish = null, extra = {}) => ({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 0, model: 'mock-deepseek', choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
/** A DeepSeek-shaped response body (SSE when streaming) for a plan. */
export function renderReply(plan) {
  if (!plan.stream) return JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion', created: 0, model: 'mock-deepseek', choices: [{ index: 0, message: { role: 'assistant', content: plan.text }, finish_reason: 'stop' }], usage: plan.usage });
  const chunks = plan.kind === 'tool'
    ? [chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_mock_1', type: 'function', function: { name: plan.call.name, arguments: JSON.stringify(plan.call.arguments) } }] }), chunk({}, 'tool_calls', { usage: plan.usage })]
    : [chunk({ role: 'assistant', content: plan.text }), chunk({}, 'stop', { usage: plan.usage })];
  return chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n';
}

/** The one page the fake web has: two pages of a read and longer than the 8000 characters the gateway once cut it to, its first and last lines marked. */
export const MOCK_LONG_PAGE = Object.freeze({ url: 'https://example.com/MOCK-long-page', title: 'MOCK-LONG-PAGE', content: ['MOCK-LONG-PAGE-HEAD', ...Array.from({ length: 130 }, (_, n) => `MOCK-LONG-PAGE-LINE-${String(n).padStart(3, '0')} ` + 'x'.repeat(40)), 'MOCK-LONG-PAGE-TAIL'].join('\n') });
/** A search whose query contains this also finds that page (what she looks up on her own reads a link of her own search). */
export const MOCK_SELF_QUERY = 'MOCK-自查';
/** fetch stand-in. Every request is appended to `logFile`; anything but chat completions, web search and reading the
 * one fake page is refused. */
export function createFakeUpstream({ scriptFile, logFile }) {
  const provider = createFakeProviderUpstream(entry => fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), stream: false, provider: entry.provider, userText: `${entry.method} ${entry.route}` }) + '\n', { mode: 0o600 }));
  return async (url, options = {}) => {
    const provided = await provider(url, options);
    if (provided) return provided;
    if (String(url) === 'https://api.deepseek.com/v1/tools/search') {
      const query = String(JSON.parse(options.body)?.query ?? '');
      fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), stream: false, search: true, userText: query }) + '\n', { mode: 0o600 });
      return new Response(JSON.stringify({ results: [{ title: 'MOCK-SEARCH-RESULT', url: 'https://example.com/mock', snippet: 'MOCK-SEARCH-SNIPPET' }, ...(query.includes(MOCK_SELF_QUERY) ? [{ title: MOCK_LONG_PAGE.title, url: MOCK_LONG_PAGE.url, snippet: 'MOCK-LONG-PAGE-SNIPPET' }] : [])] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url) === 'https://api.deepseek.com/v1/tools/fetch') {
      let asked; try { asked = JSON.parse(options.body)?.url; } catch {}
      if (asked !== MOCK_LONG_PAGE.url) return new Response('{}', { status: 503 });
      fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), stream: false, fetch: true, userText: asked }) + '\n', { mode: 0o600 });
      return new Response(JSON.stringify({ title: MOCK_LONG_PAGE.title, content: MOCK_LONG_PAGE.content }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url) !== 'https://api.deepseek.com/chat/completions') return new Response('{}', { status: 503 });
    const body = JSON.parse(options.body);
    let rules = []; try { rules = JSON.parse(fs.readFileSync(scriptFile, 'utf8')); } catch {}
    const plan = planReply(body, Array.isArray(rules) ? rules : []);
    const entry = { at: Date.now(), stream: plan.stream, tools: Array.isArray(body.tools) ? body.tools.map(tool => tool?.function?.name ?? null) : [], userText: plan.userText, system: plan.system, context: plan.context, rest: plan.rest, notes: plan.notes, turns: plan.turns, hashes: plan.hashes, afterTool: plan.afterTool, ...(plan.afterTool ? { toolResult: plan.toolResult } : {}), ...(plan.consolidation ? { consolidation: true, maintenance: plan.maintenance } : {}), ...(plan.diary ? { diary: true, maintenance: plan.maintenance } : {}), ...(plan.openDiary ? { openDiary: true, maintenance: plan.maintenance } : {}), ...(plan.reflection ? { reflection: true, maintenance: plan.maintenance } : {}), ...(plan.night ? { night: true, maintenance: plan.maintenance } : {}), ...(plan.portrait ? { portrait: true, maintenance: plan.maintenance } : {}), ...(plan.relations ? { relations: true, maintenance: plan.maintenance } : {}), answer: plan.kind === 'tool' ? { tool: plan.call } : { text: plan.text }, usage: plan.usage, ...(plan.delayMs ? { delayMs: plan.delayMs } : {}) };
    fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
    if (plan.delayMs) await new Promise(resolve => setTimeout(resolve, plan.delayMs));
    return new Response(renderReply(plan), { status: 200, headers: { 'content-type': plan.stream ? 'text/event-stream' : 'application/json' } });
  };
}

async function main(argv) {
  const args = Object.fromEntries(argv.reduce((pairs, value, index, all) => index % 2 ? pairs : [...pairs, [value.replace(/^--/, ''), all[index + 1]]], []));
  for (const key of ['release', 'config', 'script', 'log']) if (typeof args[key] !== 'string' || !path.isAbsolute(args[key])) throw new Error('Expected --release --config --script --log (absolute paths)');
  // Only ever a staging data root: this launcher must not be pointed at production state.
  if (![args.config, args.script, args.log].every(file => file.split(path.sep).includes('companion-staging'))) throw new Error('Refusing a path outside companion-staging');
  process.umask(0o077);
  const stat = fs.lstatSync(args.config);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe gateway launch configuration');
  const config = JSON.parse(fs.readFileSync(args.config, 'utf8'));
  const release = fs.realpathSync(args.release);
  const { createModelGateway } = await import(pathToFileURL(path.join(release, 'model-gateway/server.mjs')).href);
  const { AuthorityClient } = await import(pathToFileURL(path.join(release, 'authority/src/client.js')).href);
  const authority = new AuthorityClient(config.authority);
  // The mock provider and its usage row, for a release whose gateway takes adapters (an older one ignores both).
  const declared = await import(pathToFileURL(path.join(release, 'capabilities/providers/index.js')).href).then(module => module.CAPABILITIES, () => null);
  const mock = declared ? { providers: [FAKE_PROVIDER], capabilities: [...declared, FAKE_CAPABILITY] } : {};
  const gateway = createModelGateway({ ...config, ...mock, worldStatus: async () => (await authority.health()).world, fetchImpl: createFakeUpstream({ scriptFile: args.script, logFile: args.log }) });
  await gateway.start();
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { if (stopping) return; stopping = true; void gateway.close().catch(() => { process.exitCode = 1; }); });
  process.stdout.write('Model gateway ready with the scripted staging upstream (no provider).\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { process.stderr.write('Staging model gateway failed: ' + error.message + '\n'); process.exitCode = 1; });
}
