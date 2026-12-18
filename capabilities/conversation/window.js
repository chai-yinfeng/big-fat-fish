const fail = code => Object.assign(new Error(code), { code });
/** High-water mark of the replayed history, in serialized characters: above it the window is cut. */
export const ACTIVE_CONTEXT_CHARS = 16000;
/** Low-water mark: one cut brings the runs before the newest one down to this. */
export const ACTIVE_CONTEXT_LOW_CHARS = 8000;
const lowFor = limit => Math.floor(limit * ACTIVE_CONTEXT_LOW_CHARS / ACTIVE_CONTEXT_CHARS);
export const WINDOW_MARKER = 'Older completed execution dialogue is outside the active window. No facts are asserted by this maintenance marker. Retrieve authoritative long-term memory with companion_scope search/read when needed.';
/** The same marker where the memory tool is `recall` (the operator's `unifiedRecall`). Not longer than WINDOW_MARKER,
 * so a window cut by WINDOW_MARKER's length still fits with it. */
export const UNIFIED_WINDOW_MARKER = 'Older completed execution dialogue is outside the active window. No facts are asserted by this maintenance marker. Look up authoritative long-term memory with recall when needed.';
/** `fitActiveWindow`'s output with UNIFIED_WINDOW_MARKER in place of WINDOW_MARKER (only where the cut put it). */
export function withUnifiedMarker(messages) {
  const [head, ...rest] = messages;
  return head?.role === 'system' && typeof head.content === 'string' && head.content.endsWith('\n\n' + WINDOW_MARKER) ? [{ ...head, content: head.content.slice(0, -WINDOW_MARKER.length) + UNIFIED_WINDOW_MARKER }, ...rest] : messages;
}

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
    if (total + (start ? WINDOW_MARKER.length : 0) <= limit) continue;
    const protectedFrom = Math.max(0, last - 2);
    // The low-water mark is measured without the newest run, so the cut is the same whether that run
    // is still only its user message (request time) or complete (stored); then make that run fit.
    while (total - sizes[last] + WINDOW_MARKER.length > low && start < protectedFrom) total -= sizes[start++];
    while (total + WINDOW_MARKER.length > limit && start < protectedFrom) total -= sizes[start++];
    // Still too large: give up the newest completed runs as well rather than leave the message unanswered.
    while (total + WINDOW_MARKER.length > limit && start < last) total -= sizes[start++];
  }
  if (total + (start ? WINDOW_MARKER.length : 0) > limit) throw fail('ACTIVE_CONTEXT_LIMIT');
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
  if (!start) return messages;
  const [head, ...rest] = lead;
  if (head?.role !== 'system' || typeof head.content !== 'string') throw fail('ACTIVE_CONTEXT_LIMIT');
  return [{ ...head, content: head.content + '\n\n' + WINDOW_MARKER }, ...rest, ...runs.slice(start).flat()];
}

/** The dialogue messages `fitActiveWindow` keeps for this transcript (no system message needed). */
export function activeDialogue(messages, limit = ACTIVE_CONTEXT_CHARS, low = lowFor(limit)) {
  const { runs, start } = cut(messages, limit, low);
  return runs.slice(start).flat();
}

/** What stands in a tool result of the current run that was folded to make the run fit: which tool it was, that it was
 * cut (`truncated`), and that it can be asked for again. */
export const FOLDED_NOTE = '这条工具结果太长，这一回合放不下，已经收起；需要的话可以再调用一次。';
/** A folded copy of a tool result message (`details` kept: it says whether the result was outside content). */
export function foldToolResult(message) {
  return { ...message, content: [{ type: 'text', text: JSON.stringify({ truncated: true, folded: true, tool: message.toolName, note: FOLDED_NOTE }) }] };
}
/** `messages` with the tool results whose call IDs are in `folded` folded. */
export const withFolded = (messages, folded) => messages.map(message => message?.role === 'toolResult' && folded.has(message.toolCallId) ? foldToolResult(message) : message);

/**
 * `fitActiveWindow`, and when the current run alone does not fit: its tool results, oldest first, folded one at a time
 * (foldToolResult) until it fits. `folded` (a Set of tool call IDs) is kept by the caller for the whole run: a result
 * folded once stays folded on every later request of the run, and the caller stores the run with the same results
 * folded, so what is stored is what the model was sent. The person's message and what she said are never touched.
 * Still too large with every tool result of the run folded: ACTIVE_CONTEXT_LIMIT, as before.
 */
export function fitActiveWindowFolding(messages, folded, limit = ACTIVE_CONTEXT_CHARS, low = lowFor(limit)) {
  let lastUser = -1;
  messages.forEach((message, index) => { if (message.role === 'user') lastUser = index; });
  const current = messages.slice(lastUser + 1).filter(message => message.role === 'toolResult' && typeof message.toolCallId === 'string');
  for (;;) {
    try { return fitActiveWindow(withFolded(messages, folded), limit, low); }
    catch (error) {
      const next = current.find(message => !folded.has(message.toolCallId));
      if (error?.code !== 'ACTIVE_CONTEXT_LIMIT' || !next) throw error;
      folded.add(next.toolCallId);
    }
  }
}
