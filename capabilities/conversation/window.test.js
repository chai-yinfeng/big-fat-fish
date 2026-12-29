import test from 'node:test';
import assert from 'node:assert/strict';
import { BESIDE_NOTE, MIDDLE_LEFT_OUT, withBesideNotes, withFieldHints, fitActiveWindow, fitRunWindow, storedRun, startRun, activeDialogue, ACTIVE_CONTEXT_CHARS, ACTIVE_CONTEXT_LOW_CHARS, WINDOW_MARKER, WINDOW_MARKER_RESERVE, RUN_RESULTS_CHARS, STORED_RESULT_CHARS, FOLDED_NOTE, UNSEEN_NOTE, SHORTENED_PAGE_NOTE, DROPPED_NOTE } from './window.js';

const system = { role: 'system', content: 'prompt', timestamp: 0 };
const run = (n, size = 400) => [
  { role: 'user', content: [{ type: 'text', text: 'u' + n + 'x'.repeat(size) }] },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'c' + n, name: 'recall', arguments: {} }], stopReason: 'toolUse' },
  { role: 'toolResult', toolCallId: 'c' + n, toolName: 'recall', content: [{ type: 'text', text: 'r' + n }] },
  { role: 'assistant', content: [{ type: 'text', text: 'a' + n }], stopReason: 'stop' },
];

test('within budget the transcript is untouched', () => {
  const messages = [system, ...run(1), ...run(2)];
  assert.equal(fitActiveWindow(messages, 32000), messages);
});

test('old runs are dropped whole, so no tool call loses its result', () => {
  const messages = [system, ...run(1), ...run(2), ...run(3), ...run(4)];
  const fitted = fitActiveWindow(messages, 2700);
  assert.equal(fitted[0].content, 'prompt\n\n' + WINDOW_MARKER);
  assert.deepEqual(fitted.slice(1).filter(m => m.role === 'user').map(m => m.content[0].text.slice(0, 2)), ['u2', 'u3', 'u4']);
  const calls = fitted.flatMap(m => m.role === 'assistant' ? m.content.filter(b => b.type === 'toolCall').map(b => b.id) : []);
  const results = fitted.filter(m => m.role === 'toolResult').map(m => m.toolCallId);
  assert.deepEqual(calls, results);
});

test('when the newest two completed runs and the current run do not fit, completed runs go, oldest first; only an oversized current run fails', () => {
  const kept = fitted => fitted.filter(m => m.role === 'user').map(m => m.content[0].text.slice(0, 2));
  const pairs = fitted => assert.deepEqual(fitted.flatMap(m => m.role === 'assistant' ? m.content.filter(b => b.type === 'toolCall').map(b => b.id) : []), fitted.filter(m => m.role === 'toolResult').map(m => m.toolCallId));
  const big = [system, ...run(1, 2000), ...run(2, 2000), ...run(3, 2000)];
  // Three runs of about 2300 characters: 4000 holds one, 5000 holds two.
  for (const [limit, expected] of [[4000, ['u3']], [5000, ['u2', 'u3']], [32000, ['u1', 'u2', 'u3']]]) {
    const fitted = fitActiveWindow(big, limit);
    assert.deepEqual(kept(fitted), expected); pairs(fitted);
    assert.equal(fitted[0].content, expected.length < 3 ? 'prompt\n\n' + WINDOW_MARKER : 'prompt');
    assert.deepEqual(activeDialogue(big, limit), fitted.slice(1));
  }
  // Request time (the current run is only its user message) and after it was stored: whole runs either way.
  const [user4, ...answer4] = run(4, 100);
  assert.deepEqual(kept(fitActiveWindow([...big, user4], 4000)), ['u3', 'u4']);
  assert.deepEqual(kept(fitActiveWindow([...big, user4, ...answer4], 4000)), ['u3', 'u4']);
  // A stored run that is itself over the limit is dropped on the next run instead of failing every later message.
  assert.deepEqual(kept(fitActiveWindow([system, ...run(1, 100), ...run(2, 6000), ...run(3, 100), user4], 4000)), ['u3', 'u4']);
  assert.deepEqual(kept(fitActiveWindow([system, ...run(1, 100), ...run(2, 100), ...run(3, 6000), user4], 4000)), ['u4']);
  // The current run alone over the limit is the one remaining failure.
  assert.throws(() => fitActiveWindow([system, ...run(1, 100), ...run(2, 100), ...run(3, 6000)], 4000), { code: 'ACTIVE_CONTEXT_LIMIT' });
  assert.throws(() => fitActiveWindow([system, ...run(1, 6000)], 4000), { code: 'ACTIVE_CONTEXT_LIMIT' });
  assert.throws(() => activeDialogue([...run(1, 6000)], 4000), { code: 'ACTIVE_CONTEXT_LIMIT' });
});

test('trimming is batched: one cut down to the low-water mark, then the cut stays until the window overflows again', () => {
  const limit = 6000, low = 3000, transcript = [system], requests = [];
  const size = messages => messages.filter(m => m.role !== 'system').reduce((total, m) => total + JSON.stringify(m).length, 0);
  const firstKept = fitted => Number(fitted.find(m => m.role === 'user').content[0].text.match(/^u(\d+)/)[1]);
  const from = (messages, n) => messages.slice(messages.findIndex(m => m.role === 'user' && m.content[0].text.startsWith('u' + n + 'x')));
  for (let n = 1; n <= 40; n++) {
    const [user, ...answer] = run(n, 300 + (n * 37) % 200);
    // The request for run n is sent with only its user message; the stored transcript then gains the answer.
    transcript.push(user);
    const fitted = fitActiveWindow(transcript, limit, low);
    assert.ok(size(fitted) + (fitted === transcript ? 0 : WINDOW_MARKER_RESERVE) <= limit);
    assert.deepEqual(fitActiveWindow([...transcript], limit, low), fitted, 'the same transcript always gives the same cut');
    requests.push({ n, cut: firstKept(fitted), sent: [...transcript], kept: size(fitted) - JSON.stringify(user).length });
    transcript.push(...answer);
  }
  const moves = requests.filter((request, i) => i > 0 && request.cut !== requests[i - 1].cut);
  // Consecutive requests share their cut; it moved a handful of times in 40 runs (one run at a time would move it on every run).
  assert.ok(moves.length >= 3 && moves.length <= 13, `moved ${moves.length} times`);
  for (let i = 1; i < moves.length; i++) assert.ok(moves[i].n - moves[i - 1].n >= 3, `cuts at runs ${moves[i - 1].n} and ${moves[i].n}`);
  for (const move of moves) {
    const previous = requests[move.n - 2];
    // It moved only because keeping the previous cut would have overflowed, by several runs, down to the low-water mark.
    assert.ok(size(from(move.sent, previous.cut)) + (previous.cut > 1 ? WINDOW_MARKER_RESERVE : 0) > limit, `run ${move.n}`);
    assert.ok(move.cut - previous.cut >= 2);
    // (The mark is measured without the run that was newest when the cut was made: this one or the one before.)
    assert.ok(move.kept - size(from(move.sent, move.n - 1).slice(0, -1)) + WINDOW_MARKER_RESERVE <= low);
  }
});

test('a batch cut never reaches into the newest two completed runs', () => {
  // Three large runs: getting under the low-water mark would need to drop protected runs, so only the oldest goes.
  const fitted = fitActiveWindow([system, ...run(1, 900), ...run(2, 900), ...run(3, 900), ...run(4, 900)], 4500, 1000);
  assert.deepEqual(fitted.filter(m => m.role === 'user').map(m => m.content[0].text.slice(0, 2)), ['u2', 'u3', 'u4']);
});

test('default marks: above 16000 characters one cut brings the earlier runs down to 8000', () => {
  assert.deepEqual([ACTIVE_CONTEXT_CHARS, ACTIVE_CONTEXT_LOW_CHARS], [16000, 8000]);
  const size = messages => messages.filter(m => m.role !== 'system').reduce((total, m) => total + JSON.stringify(m).length, 0);
  const transcript = [system];
  let n = 0;
  while (size(transcript) <= ACTIVE_CONTEXT_CHARS) {
    assert.equal(fitActiveWindow(transcript), transcript, 'nothing is cut up to the high-water mark');
    transcript.push(...run(++n, 700));
  }
  const fitted = fitActiveWindow(transcript), kept = fitted.slice(1), newest = run(n, 700);
  assert.ok(fitted[0].content.endsWith(WINDOW_MARKER));
  assert.ok(size(kept) - size(newest) + WINDOW_MARKER_RESERVE <= ACTIVE_CONTEXT_LOW_CHARS);
  // Not more than needed: one more run would have been above the low-water mark.
  assert.ok(size(kept) - size(newest) + size(run(1, 700)) + WINDOW_MARKER_RESERVE > ACTIVE_CONTEXT_LOW_CHARS);
  assert.deepEqual(activeDialogue(transcript), kept);
  // A custom limit keeps the same proportion.
  assert.deepEqual(fitActiveWindow(transcript, 6000), fitActiveWindow(transcript, 6000, 3000));
});

test('persona change: the first run under a new revision keeps two earlier runs; runs without a record never cut', () => {
  const at = (n, personaRevision) => { const [user, ...rest] = run(n, 100); return [{ ...user, ...(personaRevision === undefined ? {} : { hub: { personaRevision, memoryIds: [] } }) }, ...rest]; };
  const first = messages => messages.find(m => m.role === 'user').content[0].text.slice(0, 2);
  const old = [system, ...at(1, 7), ...at(2, 7), ...at(3, 7), ...at(4, 7)];
  assert.equal(fitActiveWindow(old, 32000), old);
  // Request time (only the user message of the new run) and after it was stored: the same cut.
  const [user5, ...answer5] = at(5, 8);
  for (const messages of [[...old, user5], [...old, user5, ...answer5], [...old, user5, ...answer5, ...at(6, 8), ...at(7, 8)]]) {
    const fitted = fitActiveWindow(messages, 32000);
    assert.equal(first(fitted), 'u3');
    assert.ok(fitted[0].content.endsWith(WINDOW_MARKER));
  }
  // A second change cuts again, relative to the run that saw it.
  assert.equal(first(fitActiveWindow([...old, ...at(5, 8), ...at(6, 8), ...at(7, 8), ...at(8, 9)], 32000)), 'u6');
  // Lines of the previous release carry no revision: they neither cut nor hide a later change.
  const legacy = [system, ...at(1), ...at(2), ...at(3), ...at(4, 7), ...at(5)];
  assert.equal(fitActiveWindow(legacy, 32000), legacy);
  assert.equal(first(fitActiveWindow([...legacy, ...at(6, 8)], 32000)), 'u4');
  // With one or two earlier runs there is nothing to cut.
  const short = [system, ...at(1, 7), ...at(2, 7), ...at(3, 8)];
  assert.equal(fitActiveWindow(short, 32000), short);
});

const page = (n, chars, extra = {}) => [
  { role: 'assistant', content: [{ type: 'toolCall', id: 'page' + n, name: 'companion_content', arguments: { page: n } }], stopReason: 'toolUse' },
  { role: 'toolResult', toolCallId: 'page' + n, toolName: 'companion_content', content: [{ type: 'text', text: JSON.stringify({ content: `${n}`.repeat(chars), page: n, pages: 9, isNewEvidence: false }) }], details: { outside: true }, ...extra },
];
const ask = { role: 'user', content: [{ type: 'text', text: 'MOCK-问' }] };
const answer = { role: 'assistant', content: [{ type: 'text', text: 'MOCK-答' }], stopReason: 'stop' };
const sizeOf = messages => messages.reduce((total, message) => total + JSON.stringify(message).length, 0);
const told = message => JSON.parse(message.content[0].text);
const resultsOf = messages => messages.filter(message => message.role === 'toolResult' && message.toolCallId.startsWith('page'));
const paired = messages => assert.deepEqual(messages.filter(m => m.role === 'toolResult').map(m => m.toolCallId), messages.flatMap(m => m.role === 'assistant' ? m.content.filter(b => b.type === 'toolCall').map(b => b.id) : []));

test('a run within the window is sent and stored exactly as before', () => {
  const messages = [system, ...run(1), ...run(2), ask, ...page(1, 4000)], state = startRun();
  assert.deepEqual(fitRunWindow(messages, state), fitActiveWindow(messages));
  assert.deepEqual(fitRunWindow(messages, state), messages);
  assert.deepEqual(storedRun(messages.slice(messages.indexOf(ask)), state), messages.slice(messages.indexOf(ask)));
  // Over the window with the history: the same cut.
  const long = [system, ...run(1), ...run(2), ...run(3), ...run(4), ask, ...page(1, 4000)];
  assert.deepEqual(fitRunWindow(long, startRun(), 6000), fitActiveWindow(long, 6000));
});

test('a long text is whole in the requests of its run, drops only what its stored form drops, and is stored as its beginning and its end', () => {
  const history = [...run(1), ...run(2)], current = [ask, ...page(1, 15000), ...page(2, 8000)], state = startRun();
  const sent = fitRunWindow([system, ...history, ...current], state);
  assert.deepEqual(sent.slice(-current.length), current);
  assert.equal(state.folded.size, 0);
  const stored = storedRun([...current, answer], state);
  assert.ok(sizeOf(stored) <= ACTIVE_CONTEXT_CHARS);
  paired(stored);
  for (const [index, message] of resultsOf(stored).entries()) {
    const value = told(message);
    assert.ok(message.content[0].text.length <= STORED_RESULT_CHARS && message.content[0].text.length > STORED_RESULT_CHARS - 10);
    const [head, tail, ...more] = value.content.split(MIDDLE_LEFT_OUT);
    assert.ok(more.length === 0 && Math.abs(head.length - 2 * tail.length) <= 2);
    assert.match(head + tail, new RegExp(`^${index + 1}+$`));
    assert.equal(value.shortened, SHORTENED_PAGE_NOTE);
    assert.deepEqual([value.page, value.pages, message.details], [index + 1, 9, { outside: true }]);
  }
  // The same run, the same bytes; and once stored it is not cut again.
  assert.deepEqual(storedRun([...current, answer], startRun()), stored);
  assert.deepEqual(storedRun(stored, startRun()), stored);
  // The next run keeps the history this one's last request had, and this run as stored.
  const next = activeDialogue([...history, ...stored, { role: 'user', content: [{ type: 'text', text: 'MOCK-再问' }] }]);
  assert.deepEqual(next.slice(0, -1), [...sent.slice(1, -current.length), ...stored]);
});

test('a shortened text keeps its real beginning and end and never half a character, whatever the length', () => {
  for (const pad of ['', 'x', 'xx', 'xxx']) for (const chars of [6000, 7001, 15000]) for (const times of [1, 4]) {
    const text = `头${pad}${'🐟'.repeat(chars / 2)}${pad}尾`, results = Array.from({ length: times }, (_, n) => page(n + 1, 1).map(message => message.role === 'toolResult' ? { ...message, content: [{ type: 'text', text: JSON.stringify({ page: n + 1, content: text }) }] } : message)).flat();
    for (const message of resultsOf(storedRun([ask, ...results, answer], startRun()))) {
      const value = told(message), [head, tail] = value.content.split(MIDDLE_LEFT_OUT);
      assert.ok(value.content.isWellFormed() && text.startsWith(head) && text.endsWith(tail) && head.length > tail.length && tail.length > 100);
    }
  }
});

test('a run whose tool results still do not fit the window is stored at three quarters of it, so the next run replays it; the start never moves back while it lasts', () => {
  const state = startRun(), current = [ask], starts = [];
  for (let n = 1; n <= 4; n++) { current.push(...page(n, 15000)); fitRunWindow([system, ...run(1), ...run(2), ...current], state); starts.push(state.start); }
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
  const stored = storedRun([...current, answer], state);
  assert.ok(sizeOf(stored) <= ACTIVE_CONTEXT_CHARS * 3 / 4);
  paired(stored);
  assert.ok(resultsOf(stored).every(message => told(message).shortened === SHORTENED_PAGE_NOTE && message.details.outside));
  // Shortened a second time, still one gap in the middle of the whole text, in the same proportion.
  for (const message of resultsOf(stored)) { const parts = told(message).content.split(MIDDLE_LEFT_OUT); assert.ok(parts.length === 2 && Math.abs(parts[0].length - 2 * parts[1].length) <= 2); }
  assert.ok(activeDialogue([...stored, { role: 'user', content: [{ type: 'text', text: 'x'.repeat(3000) }] }]).includes(ask));
  // Results without a text to cut go whole, oldest first; the rest and the calls stay.
  const rows = Array.from({ length: 4 }, (_, n) => page(n, 1).map(message => message.role === 'toolResult' ? { ...message, content: [{ type: 'text', text: JSON.stringify({ results: ['r'.repeat(5000)] }) }] } : message)).flat();
  const kept = resultsOf(storedRun([ask, ...rows, answer], startRun())).map(message => told(message).note);
  assert.deepEqual(kept, [DROPPED_NOTE, DROPPED_NOTE, undefined, undefined]);
});

test('over the capacity of a run: what she has seen is folded, oldest first, and says not to read it again; what never fitted says it was not seen', () => {
  const state = startRun(), current = [ask];
  let sent;
  for (let n = 1; n <= 6; n++) {
    current.push(...page(n, 15000)); sent = fitRunWindow([system, ...current], state);
    assert.ok(sizeOf(resultsOf(sent)) <= RUN_RESULTS_CHARS);
    // The newest is always there, whole.
    assert.equal(told(resultsOf(sent).at(-1)).content.length, 15000);
  }
  const notes = resultsOf(sent).map(message => told(message).note);
  assert.deepEqual(notes, [FOLDED_NOTE, FOLDED_NOTE, undefined, undefined, undefined, undefined]);
  assert.ok(resultsOf(sent).every(message => message.details.outside));
  assert.doesNotMatch(FOLDED_NOTE, /再调用/);
  // Asked again with nothing new: the same bytes.
  assert.deepEqual(fitRunWindow([system, ...current], state), sent);
  // Six at once: none was seen before, so the last ones wait, and the stored run does not call them read.
  const batch = startRun(), all = [ask, ...Array.from({ length: 6 }, (_, n) => page(n + 1, 15000)).flat()];
  assert.deepEqual(resultsOf(fitRunWindow([system, ...all], batch)).map(message => told(message).note), [undefined, undefined, undefined, undefined, UNSEEN_NOTE, UNSEEN_NOTE]);
  assert.deepEqual(resultsOf(storedRun([...all, answer], batch)).slice(-2).map(message => told(message).note), [UNSEEN_NOTE, UNSEEN_NOTE]);
  // Then the fifth alone: seen ones make room for it.
  const again = resultsOf(fitRunWindow([system, ...all, ...page(7, 15000)], batch));
  assert.deepEqual([told(again[0]).note, told(again.at(-1)).content.length], [FOLDED_NOTE, 15000]);
});

test('a call of a tool there is not, named like a field of one there is: the answer says which tool has it and how it is written, for any field; every other answer stays', () => {
  const missing = (name, extra = {}) => ({ role: 'toolResult', toolCallId: 'c', toolName: name, isError: true, content: [{ type: 'text', text: `Tool ${name} not found` }], details: {}, ...extra });
  const said = (name, tools) => withFieldHints([missing(name)], tools)[0].content[0].text;
  const field = (name, properties) => ({ name, parameters: { type: 'object', properties } });
  const one = field('MOCK-one', { deed: { type: 'object', required: ['action', 'at'] }, loose: { type: 'object' }, many: { type: 'array' }, word: { type: 'string' }, both: { type: 'string' } }), two = field('MOCK-two', { both: { type: 'string' } });
  assert.equal(said('deed', [one, two]), '没有叫 deed 的工具：deed 是 MOCK-one 的一个字段。这次什么都没做。要做就调用 MOCK-one，参数写成 {"deed":{"action":…,"at":…}}。');
  for (const [name, written] of [['loose', '{"loose":{…}}'], ['many', '{"many":[…]}'], ['word', '{"word":…}']]) assert.ok(said(name, [one, two]).endsWith(`参数写成 ${written}。`), name);
  assert.match(said('both', [one, two]), /both 是 MOCK-one、MOCK-two 的一个字段/);
  // No such field, no tool at all, a field's name in an answer that is something else.
  for (const [message, tools] of [[missing('toString'), [one]], [missing('elsewhere'), [one]], [missing('deed'), []], [missing('deed', { isError: false }), [one]], [missing('deed', { content: [{ type: 'text', text: 'MOCK 别的' }] }), [one]]]) assert.equal(withFieldHints([message], tools)[0], message);
});

test('words beside calls: the note stands after the last result only, and stays when that result is folded, shortened or gone', () => {
  const beside = messages => messages.map(message => message.role === 'assistant' && message !== answer ? { ...message, content: [{ type: 'text', text: 'MOCK-旁白' }, ...message.content] } : message);
  const noted = message => message.content.slice(1).map(block => block.text);
  // Two calls in one message: the second result has it; the messages of earlier runs and the input are left alone.
  const [one, first] = page(1, 5), [two, second] = page(2, 5), both = { ...one, content: [{ type: 'text', text: 'MOCK-旁白' }, ...one.content, ...two.content] };
  const input = [system, ...beside(run(1)), ask, both, first, second, answer], out = withBesideNotes(input);
  assert.deepEqual(out, [...input.slice(0, -2), { ...second, content: [...second.content, { type: 'text', text: BESIDE_NOTE }] }, answer]);
  assert.equal(input.at(-2), second);
  const quiet = [ask, ...page(1, 5), answer];
  assert.deepEqual(withBesideNotes(quiet), quiet);
  // Folded in the requests; shortened, then gone, in the stored run: still there once, `details` untouched, the same bytes.
  const state = startRun(), current = [ask];
  let sent;
  for (let n = 1; n <= 6; n++) { current.push(...beside(page(n, 15000))); sent = fitRunWindow([system, ...withBesideNotes(current)], state); }
  assert.equal(state.folded.size, 2);
  const rows = Array.from({ length: 4 }, (_, n) => beside(page(n, 1)).map(message => message.role === 'toolResult' ? { ...message, content: [{ type: 'text', text: JSON.stringify({ results: ['r'.repeat(5000)] }) }] } : message)).flat();
  const stored = storedRun(withBesideNotes([...current, answer]), state), gone = storedRun(withBesideNotes([ask, ...rows, answer]), startRun());
  assert.ok(resultsOf(stored).every(message => told(message).shortened)); assert.equal(told(resultsOf(gone)[0]).note, DROPPED_NOTE);
  for (const messages of [sent, stored, gone]) assert.ok(resultsOf(messages).every(message => noted(message).join() === BESIDE_NOTE && message.details.outside));
  assert.ok(sizeOf(stored) <= ACTIVE_CONTEXT_CHARS);
  assert.deepEqual(storedRun(withBesideNotes([...current, answer]), state), stored);
});

test('a person\'s message over the window alone is still the old error', () => {
  assert.throws(() => fitRunWindow([system, { role: 'user', content: [{ type: 'text', text: 'x'.repeat(7000) }] }, ...page(1, 10)], startRun(), 6000), { code: 'ACTIVE_CONTEXT_LIMIT' });
});
