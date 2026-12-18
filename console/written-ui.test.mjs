import test from 'node:test';
import assert from 'node:assert/strict';
import { mountConsole } from './test-harness.mjs';
import { writtenQuery, writtenExport, validWritten, operatorRequest } from './operator-client.js';

// "她写的东西" and the itemized forget preview. Synthetic data only.
const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const world = { world: { paused: true, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 1, notes: 0, experiences: 0, pending: 0, memory: { facts: 1, digests: 0, essays: 0, diary: 0, selfDoc: 0, selfNotes: 0 } }, channels: [], bindings: [],
  model: { provider: 'deepseek', model: 'deepseek-flash', configured: false, status: 'unconfigured' } };
const rules = [{ name: 'person_tag', group: 'leak', description: 'x' }, { name: 'test_marker', group: 'leak', description: 'x' }];
const entry = (type, id, text, extra = {}) => ({ type, id, at: 1_800_000_000_000, day: '2027-01-15', text, sources: [], person: null, personIsOwner: false, people: [], meta: {}, flags: [], ...extra });
const page = (items, extra = {}) => ({ entityId: 'entity:test', total: items.length, offset: 0, limit: 50, more: false, flaggedTotal: items.filter(item => item.flags.length).length, counts: {}, items, types: [], rules, people: [{ label: 'p-0a0b0c', owner: true }], ...extra });

async function harness(preset, respond) {
  const calls = [];
  const storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} };
  const h = await mountConsole({ window: { location, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => { const path = url.slice(url.indexOf('3082') + 4), payload = options.body && JSON.parse(options.body); calls.push([options.method, path, payload]); return { ok: true, status: 200, json: async () => ({ ok: true, value: respond(path, payload) }) }; } },
  { state: { token: 'operator-test', input: '', data: world, draft: {}, ...preset } });
  return { ...h, calls };
}

test('written query: kinds, days, keyword, person, marked only and the page, checked before anything is sent', () => {
  assert.equal(writtenQuery({}), '');
  assert.equal(writtenQuery({ types: ['diary', 'mood'], from: '2026-12-01', to: '2026-12-16', q: ' 山 ', person: 'p-0a0b0c', flagged: true, offset: 50, limit: 50 }),
    `?types=diary%2Cmood&from=2026-12-01&to=2026-12-16&q=${encodeURIComponent('山')}&person=p-0a0b0c&flagged=1&offset=50&limit=50`);
  for (const bad of [{ types: ['secret'] }, { from: '12/01' }, { person: 'person:owner' }, { limit: 101 }, { offset: -1 }, { q: 'x'.repeat(101) }]) assert.throws(() => writtenQuery(bad), /invalid_written_query/);
  // GET only.
  return assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/self/written', payload: {}, fetchImpl: async () => { throw new Error('sent'); } }), /operator_get_required/);
});

test('written export: JSON keeps the entries as given; Markdown has one section an entry with kind, time, person, marks, ID, sources and the full text', () => {
  const items = [entry('diary', 'd1', '第一行\n第二行', { sources: ['m1'], person: 'p-0a0b0c', flags: [{ rule: 'person_tag', match: 'p-1a2b3c' }] }), entry('mood', 'mood-1', '想看海')];
  const json = JSON.parse(writtenExport(items, 'json', key => key, { types: ['diary'] }));
  assert.deepEqual([json.items, json.filters], [items, { types: ['diary'] }]);
  const md = writtenExport(items, 'md', key => key);
  assert.match(md, /^# written\.exportTitle/);
  assert.match(md, /## written\.type\.diary · 2027-01-15 \d\d:\d\dZ · p-0a0b0c/);
  assert.match(md, /- written\.flags: written\.rule\.person_tag（p-1a2b3c）/);
  assert.match(md, /- written\.sources: `m1`/);
  assert.match(md, /> 第一行\n> 第二行/);
  assert.match(md, /## written\.type\.mood/);
});

test('written page: read when opened, entries with their marks; filters, marked only, full text on request, and the next page', async () => {
  const first = page([entry('note', 'n1', '和 p-1a2b3c 聊完' + '很长'.repeat(80), { sources: ['w1'], flags: [{ rule: 'person_tag', match: 'p-1a2b3c' }] }), entry('digest', 'g1', '对方在学琴。', { person: 'p-0a0b0c', personIsOwner: true })], { total: 60, more: true });
  const h = await harness({ tab: 'overview' }, path => path.startsWith('/self/written') ? first : world);
  h.press('page.written');
  await new Promise(resolve => setTimeout(resolve, 5));
  // Opening the page does not read it by itself in the fake React (effects do not run): ask explicitly.
  await h.press('written.query');
  assert.deepEqual(h.calls.at(-1), ['GET', '/self/written?limit=50', undefined]);
  assert.ok(validWritten(h.state.written));
  let text = h.textOf(h.render());
  assert.match(text, /written\.type\.note/);
  assert.match(text, /written\.rule\.person_tag：p-1a2b3c/);
  assert.match(text, /对方在学琴/);
  assert.match(text, /written\.total: 60 · written\.flaggedTotal: 1/);
  assert.doesNotMatch(text, /w1/, 'sources only with the full text');
  // Full text on request.
  await h.buttons('written.expand')[0].props.onClick();
  text = h.textOf(h.render());
  assert.match(text, /written\.sources: w1/);
  assert.match(text, /ID: n1/);
  // Filters: a kind, marked only, a keyword; the query sends them.
  const input = name => h.nodes(h.render()).find(node => node.props.name === name);
  input('written-note').props.onChange({ target: { checked: true } });
  input('writtenFlagged').props.onChange({ target: { checked: true } });
  input('writtenQ').props.onChange({ target: { value: '海' } });
  input('writtenPerson').props.onChange({ target: { value: 'p-0a0b0c' } });
  await h.press('written.query');
  assert.deepEqual(h.calls.at(-1), ['GET', `/self/written?types=note&q=${encodeURIComponent('海')}&person=p-0a0b0c&flagged=1&limit=50`, undefined]);
  // The next page of the list as queried.
  await h.press('written.next');
  assert.deepEqual(h.calls.at(-1), ['GET', `/self/written?types=note&q=${encodeURIComponent('海')}&person=p-0a0b0c&flagged=1&offset=50&limit=50`, undefined]);
  // Leaving the page drops what was read.
  h.press('page.overview');
  assert.equal(h.state.written, null);
});

test('forget preview: counts on top, then each category item by item with date, first words and why; long lists show more on request', async () => {
  const items = Array.from({ length: 25 }, (_, index) => ({ category: 'message', id: `o${index}`, at: 1_800_000_000_000, head: `原话${index}`, why: index ? { via: { category: 'facts', id: 'm1', head: '喜欢:海' } } : { direct: true } }));
  const forgetPreview = { entityId: 'entity:test', memoryEpoch: 0, revision: 4, ids: ['o0'], expandedIds: ['m1'], sourceObservationIds: items.map(item => item.id),
    groups: [{ category: 'facts', total: 1, items: [{ category: 'facts', id: 'm1', at: 1_800_000_000_000, head: '喜欢 海', why: { via: { category: 'message', id: 'o0', head: '原话0' } } }] }, { category: 'message', total: 25, items },
      { category: 'portraitEdit', total: 1, items: [{ category: 'portraitEdit', id: 'pt1', at: null, head: '喜欢海边。', removed: 1, left: 2, why: { via: { category: 'facts', id: 'm1', head: '喜欢 海' } } }] },
      // A memory that stays with a source fewer, and an earlier version that is current again.
      { category: 'fewerSources', total: 1, items: [{ category: 'fewerSources', id: 'm2', at: 1_800_000_000_000, head: '猫 煤球', dropped: 1, left: 1, why: { via: { category: 'message', id: 'o0', head: '原话0' } } }] },
      { category: 'restored', total: 1, items: [{ category: 'restored', id: 'm3', at: 1_800_000_000_000, head: '住处 旧城', why: { via: { category: 'facts', id: 'm1', head: '喜欢 海' } } }] }] };
  const memory = { entityId: 'entity:test', memoryEpoch: 0, items: [], diaries: [], people: [], unowned: 0, more: false };
  const h = await harness({ tab: 'memory', memory, forgetPreview }, () => world);
  let text = h.textOf(h.render()).replace(/\s+/g, ' ');
  assert.match(text, /memoryAffected: 1 · memorySources: 25/);
  assert.match(text, /forgetItems\.category\.facts · 1/);
  assert.match(text, /喜欢 海 — forgetItems\.via forgetItems\.category\.message「原话0」/);
  assert.match(text, /原话0 — forgetItems\.direct/);
  assert.match(text, /forgetItems\.sentences/);
  assert.match(text, /forgetItems\.category\.fewerSources · 1 forgetItems\.action\.fewerSources/);
  assert.match(text, /猫 煤球 forgetItems\.sources — forgetItems\.via/);
  assert.match(text, /forgetItems\.category\.restored · 1/);
  assert.match(text, /住处 旧城 — forgetItems\.via/);
  assert.match(text, /原话9/);
  assert.doesNotMatch(text, /原话10/);
  await h.press('forgetItems.more');
  text = h.textOf(h.render()).replace(/\s+/g, ' ');
  assert.match(text, /原话24/);
  assert.equal(h.buttons('forgetItems.more').length, 0);
});
