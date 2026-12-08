import test from 'node:test';
import assert from 'node:assert/strict';
import { fitActiveWindow, fitActiveWindowFolding, withFolded, activeDialogue, ACTIVE_CONTEXT_CHARS, ACTIVE_CONTEXT_LOW_CHARS, WINDOW_MARKER, FOLDED_NOTE } from './window.js';

const system = { role: 'system', content: 'prompt', timestamp: 0 };
const run = (n, size = 400) => [
  { role: 'user', content: [{ type: 'text', text: 'u' + n + 'x'.repeat(size) }] },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'c' + n, name: 'companion_scope', arguments: {} }], stopReason: 'toolUse' },
  { role: 'toolResult', toolCallId: 'c' + n, toolName: 'companion_scope', content: [{ type: 'text', text: 'r' + n }] },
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
    assert.ok(size(fitted) + (fitted === transcript ? 0 : WINDOW_MARKER.length) <= limit);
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
    assert.ok(size(from(move.sent, previous.cut)) + (previous.cut > 1 ? WINDOW_MARKER.length : 0) > limit, `run ${move.n}`);
    assert.ok(move.cut - previous.cut >= 2);
    // (The mark is measured without the run that was newest when the cut was made: this one or the one before.)
    assert.ok(move.kept - size(from(move.sent, move.n - 1).slice(0, -1)) + WINDOW_MARKER.length <= low);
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
  assert.ok(size(kept) - size(newest) + WINDOW_MARKER.length <= ACTIVE_CONTEXT_LOW_CHARS);
  // Not more than needed: one more run would have been above the low-water mark.
  assert.ok(size(kept) - size(newest) + size(run(1, 700)) + WINDOW_MARKER.length > ACTIVE_CONTEXT_LOW_CHARS);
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

test('folding: the current run\'s tool results, oldest first, until it fits; never the person\'s message; still too large is the old error', () => {
  const big = (n, size) => [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'big' + n, name: 'companion_scope', arguments: {} }], stopReason: 'toolUse' },
    { role: 'toolResult', toolCallId: 'big' + n, toolName: 'companion_scope', content: [{ type: 'text', text: 'r'.repeat(size) }], details: { outside: true } },
  ];
  const current = [{ role: 'user', content: [{ type: 'text', text: 'MOCK-问' }] }, ...big(1, 3000), ...big(2, 3000), ...big(3, 1000)];
  const folded = new Set();
  // Within the window: nothing folded.
  assert.equal(fitActiveWindowFolding([system, ...run(1), ...current], folded, 32000).length, 2 + run(1).length + current.length - 1);
  assert.equal(folded.size, 0);
  const sent = fitActiveWindowFolding([system, ...run(1), ...current], folded, 6000);
  assert.deepEqual([...folded], ['big1']);
  const results = sent.filter(m => m.role === 'toolResult' && m.toolCallId.startsWith('big'));
  assert.deepEqual(JSON.parse(results[0].content[0].text), { truncated: true, folded: true, tool: 'companion_scope', note: FOLDED_NOTE });
  assert.deepEqual(results[0].details, { outside: true });
  assert.equal(results[1].content[0].text.length, 3000);
  assert.equal(sent.find(m => m.role === 'user' && m.content[0].text === 'MOCK-问').content[0].text, 'MOCK-问');
  // Folded once, folded on every later request of the run; the stored copy is the same.
  assert.deepEqual(withFolded(current, folded)[2], results[0]);
  // A person's message alone over the window: folding nothing helps.
  assert.throws(() => fitActiveWindowFolding([system, { role: 'user', content: [{ type: 'text', text: 'x'.repeat(7000) }] }, ...big(4, 10)], new Set(), 6000), { code: 'ACTIVE_CONTEXT_LIMIT' });
});
