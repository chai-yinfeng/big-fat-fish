const fail = code => Object.assign(new Error(code), { code });
/** High-water mark of the replayed history, in serialized characters: above it the window is cut. */
export const ACTIVE_CONTEXT_CHARS = 16000;
/** Low-water mark: one cut brings the runs before the newest one down to this. */
export const ACTIVE_CONTEXT_LOW_CHARS = 8000;
const lowFor = limit => Math.floor(limit * ACTIVE_CONTEXT_LOW_CHARS / ACTIVE_CONTEXT_CHARS);
export const WINDOW_MARKER = 'Older completed execution dialogue is outside the active window. No facts are asserted by this maintenance marker. Look up authoritative long-term memory with recall when needed.';
/** What a cut counts for the marker, whatever its wording (it must fit in this): a fixed number, so a stored transcript
 * keeps its cut, and with it its cached prefix, when the wording changes. */
export const WINDOW_MARKER_RESERVE = 200;

/** Where the window starts: the leading system messages, the runs, and the index of the first kept run. */
function cut(messages, limit, low) {
  let index = 0;
  const lead = [];
  while (index < messages.length && messages[index].role === 'system') lead.push(messages[index++]);
  const runs = [];
  for (; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === 'user' || !runs.length) runs.push([message]);
    else runs.at(-1).push(message);
  }
  const sizes = runs.map(run => run.reduce((total, message) => total + JSON.stringify(message).length, 0));
  // Replay: `start` is the first kept run after each run was added; `total` is the size of the kept runs.
  let start = 0, total = 0, persona;
  for (let last = 0; last < runs.length; last++) {
    total += sizes[last];
    // A run made under another persona revision than the last one known: only the two runs before it stay.
    const revision = runs[last][0].hub?.personaRevision;
    if (Number.isSafeInteger(revision)) {
      if (persona !== undefined && revision !== persona) while (start < last - 2) total -= sizes[start++];
      persona = revision;
    }
    if (total + (start ? WINDOW_MARKER_RESERVE : 0) <= limit) continue;
    const protectedFrom = Math.max(0, last - 2);
    // The low-water mark is measured without the newest run, so the cut is the same whether that run
    // is still only its user message (request time) or complete (stored); then make that run fit.
    while (total - sizes[last] + WINDOW_MARKER_RESERVE > low && start < protectedFrom) total -= sizes[start++];
    while (total + WINDOW_MARKER_RESERVE > limit && start < protectedFrom) total -= sizes[start++];
    // Still too large: give up the newest completed runs as well rather than leave the message unanswered.
    while (total + WINDOW_MARKER_RESERVE > limit && start < last) total -= sizes[start++];
  }
  if (total + (start ? WINDOW_MARKER_RESERVE : 0) > limit) throw fail('ACTIVE_CONTEXT_LIMIT');
  return { lead, runs, start };
}

/**
 * Bound the replayed history to `limit` serialized characters. Units are whole
 * runs (one user input plus its assistant/tool chain), so tool pairs are never
 * split. A batch cut keeps the newest two completed runs and the current run;
 * if those do not fit, the completed ones go too, oldest first, and execution
 * fails only when the current run alone is over `limit`.
 *
 * Trimming is batched for the provider's prefix cache: when the window exceeds
 * `limit`, old runs are dropped in one cut until the runs before the newest one
 * are down to `low`, and that cut stays where it is on the following runs until
 * the window exceeds `limit` again.
 * A persona change also cuts: the first run made under a new persona revision
 * (`hub.personaRevision` on its user message) keeps only the two runs before it,
 * so the old tone is not replayed. Runs without that record never cut.
 * The cut is not stored: it is replayed from the whole transcript, run by run,
 * so the same transcript always yields the same cut.
 */
export function fitActiveWindow(messages, limit = ACTIVE_CONTEXT_CHARS, low = lowFor(limit)) {
  const { lead, runs, start } = cut(messages, limit, low);
  return start ? windowed(lead, runs.slice(start).flat(), start) : messages;
}
/** The system messages, the first of them ended with the marker once something was cut, and the kept messages. */
function windowed(lead, kept, start) {
  if (!start) return [...lead, ...kept];
  const [head, ...rest] = lead;
  if (head?.role !== 'system' || typeof head.content !== 'string') throw fail('ACTIVE_CONTEXT_LIMIT');
  return [{ ...head, content: head.content + '\n\n' + WINDOW_MARKER }, ...rest, ...kept];
}

/** The dialogue messages `fitActiveWindow` keeps for this transcript (no system message needed). */
export function activeDialogue(messages, limit = ACTIVE_CONTEXT_CHARS, low = lowFor(limit)) {
  const { runs, start } = cut(messages, limit, low);
  return runs.slice(start).flat();
}

/** What the tool results of the current run may hold in its requests, in serialized characters: a capacity of its own
 * beside the replayed history, so a long text can be read to its end within one run. */
export const RUN_RESULTS_CHARS = 64000;
/** The most of one tool result a stored run keeps (as much as any tool but a page read gives, tools.js
 * TOOL_OUTPUT_CHARS), and the least kept of a text before the whole result goes. */
export const STORED_RESULT_CHARS = 6000;
const STORED_LEAST_CHARS = 600;
/** In place of a result of the current run that the model was sent before and that no longer fits: not to be read again. */
export const FOLDED_NOTE = '这条结果你刚才已经看过，这一回合放不下，先收起了。不用再读一遍：接着读下一页，或者照实说。';
/** In place of one that never fitted (several asked for at once): it was not seen. */
export const UNSEEN_NOTE = '这条结果这一回合放不下，你还没有看到。先看完手上的，再单独读它；没读到就照实说。';
/** On a stored result of which only the beginning and the end are kept, a page or anything else; and in place of one that
 * is gone. What she said of it then was said with all of it before her: not to be corrected by what is left. */
export const SHORTENED_PAGE_NOTE = '这一页那时全部读过，现在只留了头尾。你那时说的以那时看到的为准，别凭剩下的去更正；要核对就重读。';
export const SHORTENED_NOTE = '这条结果那时全部看过，现在只留了头尾。你那时说的以那时看到的为准，别凭剩下的去更正；要核对就重查。';
export const DROPPED_NOTE = '这条结果那时全部看过，现在没有留下。你那时说的以那时看到的为准；要核对就重查。';
/** After the last result of a message that had both words and tool calls: only a run's last message goes out. */
export const BESIDE_NOTE = '你写在这次调用旁边的话，对方没有收到；只有这一回合的最后一条会发出去，要说的话完整写在那里。';
/** Stands in a shortened text where its middle was. */
export const MIDDLE_LEFT_OUT = '\n[……中间略去……]\n';

const sizeOf = messages => messages.reduce((total, message) => total + JSON.stringify(message).length, 0);
// Copies: `details` stays, it says whether the result was outside content; so does BESIDE_NOTE, a block of its own.
const withText = (message, value) => ({ ...message, content: [{ type: 'text', text: JSON.stringify(value) }, ...message.content.slice(1).filter(block => block.text === BESIDE_NOTE)] });
const folded = (message, note) => withText(message, { truncated: true, folded: true, tool: message.toolName, note });
const isResult = message => message.role === 'toolResult' && typeof message.toolCallId === 'string';

/** The messages with BESIDE_NOTE after the last tool result (a failed one too) of every message of the current run (from
 * the last user message on) that had words of hers beside its calls. Decided by whether there are words, never by what
 * they say; made from the messages alone, so every request of a run and its stored form carry the same bytes. */
export function withBesideNotes(messages) {
  const out = [...messages];
  for (let index = messages.findLastIndex(message => message.role === 'user') + 1; index < messages.length; index++) {
    const { role, content } = messages[index];
    if (role !== 'assistant' || !Array.isArray(content) || !content.some(block => block.type === 'text' && block.text.trim())) continue;
    let last = index;
    while (messages[last + 1]?.role === 'toolResult') last++;
    if (last > index) out[last] = { ...messages[last], content: [...messages[last].content, { type: 'text', text: BESIDE_NOTE }] };
  }
  return out;
}

/** The messages with every "not found" answer of the agent loop to a call named like a field of one of `tools` saying so, and how
 * to write it: `{"activity":...}` in a call of companion_self, for one. Nothing is run for her. Read from the definitions,
 * so it holds for any field; made from the messages alone, like BESIDE_NOTE. */
export function withFieldHints(messages, tools) {
  return messages.map(message => {
    const name = message.toolName;
    if (message.role !== 'toolResult' || message.isError !== true || message.content?.[0]?.text !== `Tool ${name} not found`) return message;
    const owners = tools.filter(tool => Object.hasOwn(tool.parameters?.properties ?? {}, name));
    if (!owners.length) return message;
    const { type, required = [] } = owners[0].parameters.properties[name];
    const value = type === 'object' ? `{${required.length ? required.map(key => `"${key}":…`).join(',') : '…'}}` : type === 'array' ? '[…]' : '…';
    return { ...message, content: [{ type: 'text', text: `没有叫 ${name} 的工具：${name} 是 ${owners.map(tool => tool.name).join('、')} 的一个字段。这次什么都没做。要做就调用 ${owners[0].name}，参数写成 {"${name}":${value}}。` }, ...message.content.slice(1)] };
  });
}

/** The largest number up to `high` that `fits`, at least `low`. */
function largest(low, high, fits) {
  while (low < high) { const middle = Math.ceil((low + high) / 2); if (fits(middle)) low = middle; else high = middle - 1; }
  return low;
}
/** The text of a tool result that may be shortened: `cut(chars)` is the message with that much of it, two thirds from its
 * beginning and one from its end, and says so. Null when the result has no such text. */
function textOf(message) {
  let value;
  try { value = JSON.parse(message.content[0].text); } catch { return null; }
  const key = value !== null && typeof value === 'object' && ['content', 'description', 'text'].find(name => typeof value[name] === 'string');
  if (!key) return null;
  const { shortened, ...rest } = value, text = value[key];
  const ends = chars => { const head = Math.ceil(chars * 2 / 3); return text.slice(0, head).replace(/[\ud800-\udbff]$/, '') + MIDDLE_LEFT_OUT + text.slice(text.length - (chars - head)).replace(/^[\udc00-\udfff]/, ''); };
  const cut = chars => chars >= text.length ? message : withText(message, { ...rest, [key]: ends(chars), shortened: value.page === undefined ? SHORTENED_NOTE : SHORTENED_PAGE_NOTE });
  return { length: text.length, cut };
}

/** State of one run, kept by the caller while it lasts: the results folded in its requests (call ID -> whether the
 * model had been sent it before), those it was sent, and where the replayed history starts (it only moves on). */
export const startRun = () => ({ folded: new Map(), sent: new Set(), start: 0 });

/**
 * A run (its user message first) as it is stored, and as it counts for the history window while it is still running:
 * no tool result longer than STORED_RESULT_CHARS, its beginning and its end are kept and it says so. A run that still does not
 * fit `limit` is brought down to three quarters of it, so that the run after it can still replay it: its texts, oldest
 * first, keep less of both, then whole results go, oldest first. The person's message, what she said and
 * her calls are never touched, and every call keeps its result. Made from the run alone, so the same run always
 * gives the same bytes.
 */
export function storedRun(messages, run, limit = ACTIVE_CONTEXT_CHARS) {
  const out = messages.map(message => {
    if (!isResult(message)) return message;
    if (run.folded.get(message.toolCallId) === false) return folded(message, UNSEEN_NOTE);
    if (message.content[0]?.type !== 'text' || message.content[0].text.length <= STORED_RESULT_CHARS) return message;
    const text = textOf(message);
    return text ? text.cut(largest(0, text.length, chars => text.cut(chars).content[0].text.length <= STORED_RESULT_CHARS)) : folded(message, DROPPED_NOTE);
  });
  const results = out.flatMap((message, index) => isResult(message) ? [index] : []);
  if (sizeOf(out) + WINDOW_MARKER_RESERVE <= limit) return out;
  const target = Math.floor(limit * 3 / 4);
  for (const index of results) {
    const over = sizeOf(out) - target, text = run.folded.get(messages[index].toolCallId) === false ? null : textOf(messages[index]); // from the whole text, not from what the first step left
    if (over <= 0) break;
    if (!text || text.length <= STORED_LEAST_CHARS) continue;
    const most = JSON.stringify(out[index]).length - over;
    out[index] = text.cut(largest(STORED_LEAST_CHARS, text.length, chars => JSON.stringify(text.cut(chars)).length <= most));
  }
  for (const index of results) {
    if (sizeOf(out) + WINDOW_MARKER_RESERVE <= limit) break;
    out[index] = folded(out[index], DROPPED_NOTE);
  }
  return out;
}

/** The current run as this request sends it: whole, unless its tool results are over RUN_RESULTS_CHARS together. Then
 * those the model was sent before are folded, oldest first, and stay folded for the rest of the run; if that is not
 * enough (many asked for at once), of the new ones the last. */
function sentRun(messages, run, capacity) {
  const results = messages.filter(isResult);
  const shape = message => run.folded.has(message.toolCallId) ? folded(message, run.folded.get(message.toolCallId) ? FOLDED_NOTE : UNSEEN_NOTE) : message;
  while (sizeOf(results.map(shape)) > capacity) {
    const open = results.filter(message => !run.folded.has(message.toolCallId)), seen = open.find(message => run.sent.has(message.toolCallId));
    if (open.length < 2) break;
    run.folded.set((seen ?? open.at(-1)).toolCallId, Boolean(seen));
  }
  for (const message of results) if (!run.folded.has(message.toolCallId)) run.sent.add(message.toolCallId);
  return messages.map(message => isResult(message) ? shape(message) : message);
}

/**
 * The messages of one request of a run: the replayed history as `fitActiveWindow` cuts it, with the current run counted
 * as it will be stored (`storedRun`), then the current run with its tool results whole up to `capacity` (`sentRun`). So
 * reading something long drops no more of the history than its stored form will, and an ordinary run is sent exactly
 * as `fitActiveWindow` alone would. Only when the run does not fit even with every tool result gone: ACTIVE_CONTEXT_LIMIT.
 */
export function fitRunWindow(messages, run, limit = ACTIVE_CONTEXT_CHARS, low = lowFor(limit), capacity = RUN_RESULTS_CHARS) {
  const at = messages.findLastIndex(message => message.role === 'user');
  if (at < 0) return fitActiveWindow(messages, limit, low);
  const current = messages.slice(at), { lead, runs, start } = cut([...messages.slice(0, at), ...storedRun(current, run, limit)], limit, low);
  run.start = Math.max(run.start, start);
  return windowed(lead, [...runs.slice(run.start, -1).flat(), ...sentRun(current, run, capacity)], run.start);
}
