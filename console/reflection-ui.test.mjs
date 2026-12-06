import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole } from './test-harness.mjs';
import { operatorRequest, validReflection, textChange } from './operator-client.js';

const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const persona = { name: 'MOCK', identity: 'MOCK 身份', traits: [], boundaries: [], principles: [], examples: [] };
const world = { world: { paused: true, revision: 1 }, persona: { revision: 1, value: persona }, counts: { facts: 0, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: true, status: 'configured' }, spend: null };
// Hook positions in view.js: the wake-up page, and the two states of this page (appended last).
const DRAFT = 3, TAB = 4, NOTICE = 7, PREVIEW = 11, CARD_EDIT = 35, WAKE = 48, SELF = 55, CONFIRM = 56, MEMORY_TAB = 58;
const AT = 1794000000000;
const item = (id, kind, text, extra = {}) => ({ id, kind, text, sourceType: 'diary', taint: false, refreshCount: 0, at: AT, refreshedAt: AT, expiresAt: AT + 864000000, state: kind === 'want' ? 'open' : 'active', ...extra });
const reflection = (extra = {}) => ({ entityId: 'entity:test', reflection: { lastDay: '2026-11-27', lastAt: AT, skipped: 1, last: { day: '2026-11-27', added: 2, refreshed: 1, dropped: 0, doc: 'doc_taint', rejected: { 'sensitive:health': 1, limit: 2 } } },
  cards: [{ cardId: 'card:default', title: 'MOCK 卡', current: true, locked: false, clearedAt: null,
    doc: { id: 'd2', text: 'MOCK 我好像更愿意等', at: AT, by: 'reflection' }, versions: [{ id: 'd1', text: 'MOCK 我好像更有耐心', at: AT - 86400000, by: 'reflection' }],
    items: [item('w1', 'wonder', 'MOCK 想多了解耐心', { refreshCount: 2 }), item('n1', 'want', 'MOCK 想找一篇文章', { state: 'done' }), item('v1', 'view', 'MOCK 那篇说得有点满', { sourceType: 'web', taint: true, state: 'expired' })] }], ...extra });

function harness(states, respond) {
  const refs = [], calls = [];
  let cursor = 0, refCursor = 0;
  const React = { Fragment: 'fragment', useState: initial => { const i = cursor++; if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial; return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }]; },
    useRef: initial => refs[refCursor++] ||= { current: initial }, useEffect() {}, createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }) };
  const storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} };
  return loadConsole({ window: { location, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => { const path = url.slice(url.indexOf('3082') + 4), payload = options.body && JSON.parse(options.body); calls.push([options.method, path, payload]); return { ok: true, status: 200, json: async () => ({ ok: true, value: respond(path, payload) }) }; } })
    .then(loaded => {
      const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React);
      const render = (t = key => key) => { cursor = 0; refCursor = 0; return component({ t }); };
      const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
      const textOf = node => typeof node === 'boolean' || node == null ? '' : typeof node !== 'object' ? String(node) : node.children.map(textOf).join(' ');
      const section = (tree, title) => nodes(tree).find(node => node.type === 'section' && node.props.className === 'bff-card' && nodes(node).some(part => part.type === 'h2' && textOf(part).includes(title)));
      const press = (tree, key, index = 0) => nodes(tree).filter(node => node.type === 'button' && node.children.includes(key))[index].props.onClick();
      const dialog = () => nodes(render()).find(node => node.props.role === 'alertdialog');
      return { render, nodes, calls, textOf, section, press, dialog, flattenDictionary };
    });
}
const squeezed = text => text.replace(/\s+/g, ' ').trim();

test('paths: her page is a GET; the lock, the clear and the two deletes are POSTs; the page is checked before it is shown; a change between versions is the part that went and the part that came', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => { seen.push(`${options.method} ${url.slice(url.indexOf('3082') + 4)} ${options.body ?? ''}`.trim()); return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }; };
  await operatorRequest({ location, token: 'operator-test', path: '/self/reflection', fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/self/doc/lock', payload: { cardId: 'card:default', locked: true }, fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/self/doc/clear', payload: { cardId: 'card:default' }, fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/self/item/delete', payload: { id: 'w1' }, fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/self/initiative/delete', payload: { kind: 'mood', id: 'm1' }, fetchImpl });
  assert.deepEqual(seen, ['GET /self/reflection', 'POST /self/doc/lock {"cardId":"card:default","locked":true}', 'POST /self/doc/clear {"cardId":"card:default"}', 'POST /self/item/delete {"id":"w1"}', 'POST /self/initiative/delete {"kind":"mood","id":"m1"}']);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/self/reflection', payload: {}, fetchImpl }), /operator_get_required/);
  for (const path of ['/self/doc/lock', '/self/doc/clear', '/self/item/delete', '/self/initiative/delete']) await assert.rejects(operatorRequest({ location, token: 'operator-test', path, fetchImpl }), /operator_post_required/);
  assert.equal(validReflection(reflection()), true);
  assert.equal(validReflection(reflection({ cards: [{ ...reflection().cards[0], doc: null, versions: [], items: [] }] })), true);
  const card = reflection().cards[0];
  for (const value of [null, {}, { ...reflection(), cards: null }, { ...reflection(), reflection: null }, reflection({ cards: [{ ...card, locked: 'no' }] }), reflection({ cards: [{ ...card, doc: { id: 'd' } }] }), reflection({ cards: [{ ...card, items: [item('x', 'selfdoc', 'MOCK')] }] }), reflection({ cards: [{ ...card, versions: [{ text: 'MOCK' }] }] })])
    assert.equal(validReflection(value), false, JSON.stringify(value)?.slice(0, 100));
  assert.deepEqual([textChange('MOCK 我好像更有耐心', 'MOCK 我好像更愿意等'), textChange('甲乙', '甲乙丙'), textChange('甲乙', '甲乙'), textChange('', '甲')], [{ removed: '有耐心', added: '愿意等' }, { removed: '', added: '丙' }, { removed: '', added: '' }, { removed: '', added: '甲' }]);
});

test('her card on the memory page is read on request: the last reflection, each card\'s document, versions and items; the lock is a POST; a delete and a clear ask first and are not a forget', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  let view = reflection();
  const h = await harness(states, (path, payload) => {
    if (path === '/self/doc/lock') { view = reflection({ cards: [{ ...view.cards[0], locked: payload.locked }] }); return { cardId: payload.cardId, locked: payload.locked }; }
    if (path === '/self/item/delete') { view = reflection({ cards: [{ ...view.cards[0], items: view.cards[0].items.filter(entry => entry.id !== payload.id) }] }); return { id: payload.id, deleted: true }; }
    if (path === '/self/doc/clear') { view = reflection({ cards: [{ ...view.cards[0], doc: null, clearedAt: AT, versions: [view.cards[0].doc, ...view.cards[0].versions] }] }); return { cleared: true }; }
    return view;
  });
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8'))), t = key => zh[key] || key;
  // Her card and the consolidation status share the memory page's third tab.
  assert.equal(h.section(h.render(), 'selfPanel.title'), undefined);
  h.nodes(h.render()).find(node => node.type === 'button' && node.props.name === 'memoryTab' && node.children.includes('memoryPage.tab.self')).props.onClick();
  const titles = h.nodes(h.render()).filter(node => node.type === 'h2').map(node => h.textOf(node));
  assert.equal(titles.indexOf('selfPanel.title'), titles.indexOf('consolidation.title') + 1);
  assert.equal(h.calls.length, 0, 'nothing is read before the click');
  assert.ok(!JSON.stringify(h.render()).includes('MOCK 想多了解耐心'));
  await h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.read');
  assert.deepEqual(h.calls, [['GET', '/self/reflection', undefined]]);
  const shown = squeezed(h.textOf(h.section(h.render(t), zh['selfPanel.title'])));
  for (const part of ['自省整理: 上次整理的一天 2026-11-27 · 放弃的夜数 1 · 上次结果 2026-11-27: 新增 2 · 刷新 1 · 丢弃 0 · self 文档: 只来自外部内容', '涉及健康 ×1、条数已满 ×2', '人格卡: MOCK 卡', '当前人格卡', 'MOCK 我好像更愿意等', '之前的版本 (1)', 'MOCK 我好像更有耐心', '下一版改了: − 有耐心 · + 愿意等'])
    assert.ok(shown.includes(part), part);
  const table = h.nodes(h.section(h.render(t), zh['selfPanel.title'])).find(node => node.type === 'table'), cells = table.children[1].children.map(row => row.children.slice(0, 6).map(cell => squeezed(h.textOf(cell))));
  assert.deepEqual(cells.map(row => [row[0], row[1], row[2], row[3], row[5]]), [['好奇', 'MOCK 想多了解耐心', '日记', '2', '有效'], ['想做的事', 'MOCK 想找一篇文章', '日记', '0', '已做'], ['看法', 'MOCK 那篇说得有点满', '读过的网页 只来自外部内容', '0', '已过期']]);
  assert.equal(cells[1][4], '—', 'a want that is done does not lapse');
  // Nothing of what an item was made from, no label, no account.
  assert.doesNotMatch(JSON.stringify(h.render()), /derivedFrom|p-[0-9a-f]{6}|9999/);
  // The lock.
  const lock = () => h.nodes(h.render()).find(node => node.type === 'input' && node.props.name === 'selfDocLocked');
  assert.equal(lock().props.checked, false);
  lock().props.onChange({ target: { checked: true } }); await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(h.calls.slice(1), [['POST', '/self/doc/lock', { cardId: 'card:default', locked: true }], ['GET', '/self/reflection', undefined]]);
  assert.equal(lock().props.checked, true);
  assert.ok(squeezed(h.textOf(h.section(h.render(), 'selfPanel.title'))).includes('selfPanel.locked'));
  // An item: the dialog names it; cancel sends nothing; confirm deletes it and reads the page again.
  h.calls.length = 0;
  h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.delete');
  for (const part of ['selfPanel.confirm.item', 'MOCK 想多了解耐心', 'selfPanel.confirmWarning.item']) assert.ok(JSON.stringify(h.dialog()).includes(part), part);
  h.press(h.dialog(), 'cardsPanel.cancel');
  assert.deepEqual([h.dialog(), h.calls.length], [undefined, 0]);
  h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.delete');
  await h.press(h.dialog(), 'selfPanel.confirmDelete');
  assert.deepEqual(h.calls, [['POST', '/self/item/delete', { id: 'w1' }], ['GET', '/self/reflection', undefined]]);
  assert.deepEqual([h.dialog(), states[SELF].cards[0].items.length, states[NOTICE]], [undefined, 2, 'saved']);
  // The document: cleared after a confirmation; the versions stay listed and the card says it was cleared.
  h.calls.length = 0;
  h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.clear');
  assert.ok(JSON.stringify(h.dialog()).includes('selfPanel.confirm.doc') && JSON.stringify(h.dialog()).includes('MOCK 我好像更愿意等'));
  await h.press(h.dialog(), 'selfPanel.confirmDelete');
  assert.deepEqual(h.calls, [['POST', '/self/doc/clear', { cardId: 'card:default' }], ['GET', '/self/reflection', undefined]]);
  const cleared = squeezed(h.textOf(h.section(h.render(), 'selfPanel.title')));
  assert.ok(cleared.includes('selfPanel.docCleared') && cleared.includes('selfPanel.versions (2)') && !cleared.includes('selfPanel.raise'));
  assert.ok(!h.calls.some(([, path]) => path.startsWith('/memory/forget') || path === '/world/pause'), 'none of it is a forget');
  // Leaving the page drops what was read.
  h.press(h.render(), 'overview');
  assert.deepEqual([states[SELF], states[CONFIRM]], [null, null]);
});

test('"take into the persona editor" only fills a draft: the document is added to the identity field of that card\'s editor and nothing is sent', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  states[SELF] = reflection(); states[MEMORY_TAB] = 'self';
  const h = await harness(states, () => null);
  await h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.raise');
  assert.deepEqual([states[TAB], states[CARD_EDIT], states[DRAFT].identity, states[NOTICE], h.calls.length], ['persona', 'card:default', 'MOCK 身份\nMOCK 我好像更愿意等', 'selfPanel.raised', 0]);
});

test('her own items in the memory list say whose they are and where they came from, and cannot be made public', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  const memory = { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, diaries: [], items: [
    { id: 'w1', revision: 3, type: 'notes', status: 'active', visibility: 'private', kind: 'wonder', text: 'MOCK 想多了解耐心', personId: 'person:self', personLabel: 'p-5e1f00', personIsOwner: false, personIsSelf: true, state: 'active', source: { channel: null, role: null, proposal: null, machine: 'reflection' } },
    { id: 'n1', revision: 2, type: 'notes', status: 'active', visibility: 'private', kind: 'outer', text: 'MOCK-自述', personLabel: 'p-aaaaaa', personIsOwner: false, source: { channel: 'qq', role: 'assistant', proposal: 'self.note' } }] };
  const h = await harness(states, () => memory);
  await h.press(h.render(), 'memoryReadExplicitly');
  const rows = () => h.nodes(h.render()).filter(node => node.type === 'button' && node.props.name === 'memoryItem');
  const pane = index => { rows()[index].props.onClick(); return h.nodes(h.render()).find(node => node.type === 'article'); };
  assert.ok(JSON.stringify(rows()[0]).includes('selfPanel.hers') && !JSON.stringify(rows()[0]).includes('p-5e1f00'), 'her own in the list too');
  const [own, other] = [pane(0), pane(1)], buttons = card => h.nodes(card).filter(node => node.type === 'button').map(node => node.children.filter(child => typeof child === 'string').join(''));
  assert.ok(JSON.stringify(own).includes('selfPanel.hers') && !JSON.stringify(own).includes('p-5e1f00'), 'shown as her own, not under a label');
  assert.ok(h.textOf(own).includes('memoryPanel.source: memoryPanel.machine.reflection'));
  assert.ok(!buttons(own).includes('memoryPublicAuthorize') && buttons(other).includes('memoryPublicAuthorize'));
});

test('the forget preview counts what goes of her own and lists the moods and notes that stay; one of those is deleted after a confirmation and the preview is read again', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  const memory = { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, diaries: [], items: [{ id: 'm1', revision: 2, type: 'facts', status: 'active', key: 'MOCK', value: 'MOCK 喜欢海' }] };
  const wake = { wake: { enabled: true, times: ['10:00'] }, reach: { enabled: false, people: [] }, fuse: null, log: [],
    moods: [{ id: 'mood-1', text: 'MOCK 心情 想起海', at: AT, wakeId: 'w-1', cardId: 'card:default' }], notes: [{ id: 'note-1', text: 'MOCK 随笔 海边', at: AT, wakeId: 'w-1', cardId: 'card:default' }] };
  let preview = { entityId: 'entity:test', memoryEpoch: 0, revision: 4, ids: ['m1'], expandedIds: ['m1', 's1', 's2', 'doc1'], sourceObservationIds: ['o1'], selfItemIds: ['s1', 's2'], selfDocIds: ['doc1'], selfDocCleared: true,
    initiative: { wakeIds: ['w-1'], moodIds: ['mood-0'], noteIds: [], reasons: 2, requestIds: ['r-1'] }, mentionInitiative: [{ kind: 'mood', id: 'mood-1' }, { kind: 'note', id: 'note-1' }] };
  const h = await harness(states, (path, payload) => {
    if (path === '/self/initiative/delete') { preview = { ...preview, mentionInitiative: preview.mentionInitiative.filter(record => record.id !== payload.id) }; wake.moods = wake.moods.filter(record => record.id !== payload.id); return { deleted: true, selfItemIds: [] }; }
    return path === '/memory/forget-preview' ? preview : path === '/initiative' ? wake : memory;
  });
  await h.press(h.render(), 'memoryReadExplicitly');
  await h.press(h.render(), 'memoryForgetPreview');
  assert.deepEqual(h.calls.slice(1).map(([method, path]) => `${method} ${path}`), ['POST /memory/forget-preview', 'GET /initiative'], 'her moods and notes are read for their words');
  const shown = squeezed(h.textOf(h.dialog()));
  for (const part of ['selfPanel.forgetItems: 2 · selfPanel.forgetDocs: 1', 'selfPanel.forgetDocCleared', 'selfPanel.forgetWakes: 1 · selfPanel.forgetMoods: 1 · selfPanel.forgetNotes: 0 · selfPanel.forgetReasons: 2 · selfPanel.forgetRequests: 1', 'selfPanel.forgetMentions', 'selfPanel.mood: MOCK 心情 想起海', 'selfPanel.note: MOCK 随笔 海边'])
    assert.ok(shown.includes(part), part);
  // Deleting one of the listed moods: its own confirmation, then the preview again without it. Nothing is forgotten.
  h.calls.length = 0;
  h.press(h.dialog(), 'selfPanel.delete');
  for (const part of ['selfPanel.confirm.record', 'MOCK 心情 想起海', 'selfPanel.confirmWarning.record']) assert.ok(JSON.stringify(h.dialog()).includes(part), part);
  await h.press(h.dialog(), 'selfPanel.confirmDelete');
  assert.deepEqual(h.calls.map(([method, path, payload]) => [method, path, payload]), [['POST', '/self/initiative/delete', { kind: 'mood', id: 'mood-1' }], ['GET', '/initiative', undefined], ['POST', '/memory/forget-preview', { entityId: 'entity:test', ids: ['m1'] }]]);
  const after = squeezed(h.textOf(h.dialog()));
  assert.ok(after.includes('memoryForgetConfirm') && after.includes('MOCK 随笔 海边') && !after.includes('MOCK 心情 想起海'));
  assert.deepEqual(states[PREVIEW].mentionInitiative, [{ kind: 'note', id: 'note-1' }]);
  // A preview of an Authority before these fields shows none of the lines.
  states[PREVIEW] = { entityId: 'entity:test', memoryEpoch: 0, revision: 4, ids: ['m1'], expandedIds: ['m1'], sourceObservationIds: [] };
  assert.ok(!squeezed(h.textOf(h.dialog())).includes('selfPanel.'));
});

test('her moods and notes on the wake-up card can be deleted one by one after a confirmation; one without an ID (an older Authority) has no button', async () => {
  const states = ['operator-test', '', world, {}, 'channels'];
  let wake = { wake: { enabled: true, times: ['10:00', '19:00'], maxTimes: 2, jitterMinutes: 30 }, reach: { enabled: false, recentMinutes: 30, fuses: {}, people: [] }, fuse: null, nextAt: null, lastWakeAt: AT, out: null, wokeToday: 0, log: [],
    moods: [{ id: 'mood-1', text: 'MOCK 心情 安静', at: AT, wakeId: 'w-1', cardId: 'card:default' }, { text: 'MOCK 心情 旧的', at: AT - 5, wakeId: 'w-0', cardId: 'card:default' }], notes: [{ id: 'note-1', text: 'MOCK 随笔 窗外', at: AT, wakeId: 'w-1', cardId: 'card:default' }] };
  states[WAKE] = wake;
  const h = await harness(states, (path, payload) => { if (path === '/self/initiative/delete') { wake = { ...wake, notes: wake.notes.filter(record => record.id !== payload.id) }; return { deleted: true, selfItemIds: [] }; } return wake; });
  const card = () => h.section(h.render(), 'wake.title');
  assert.equal(h.nodes(card()).filter(node => node.type === 'button' && node.children.includes('selfPanel.delete')).length, 2);
  h.press(card(), 'selfPanel.delete', 1);
  assert.ok(JSON.stringify(h.dialog()).includes('MOCK 随笔 窗外'));
  await h.press(h.dialog(), 'selfPanel.confirmDelete');
  assert.deepEqual(h.calls, [['POST', '/self/initiative/delete', { kind: 'note', id: 'note-1' }], ['GET', '/initiative', undefined]]);
  assert.deepEqual([h.dialog(), states[WAKE].notes.length], [undefined, 0]);
});

test('strings of her page exist in both locales, for every kind, source, state and reason code Authority can produce', async () => {
  const view = await readFile(new URL('./view.js', import.meta.url), 'utf8');
  const keys = [...new Set([...view.matchAll(/'(selfPanel\.[A-Za-z.]+)'/g)].map(match => match[1]).filter(key => !key.endsWith('.')))];
  const codes = ['written', 'empty', 'too_long', 'sensitive', 'unsafe_text', 'sensitive:health', 'sensitive:finance', 'sensitive:romance', 'sensitive:account', 'sensitive:quote', 'sensitive:label', 'sensitive:name', 'source', 'limit', 'no_new_material', 'not_live', 'doc_locked', 'doc_taint', 'doc_not_recurring', 'doc_same', 'doc_too_much'];
  const wanted = [...keys, 'memoryPanel.machine.reflection', ...['wonder', 'want', 'view'].map(kind => `selfPanel.kind.${kind}`), ...['chat', 'diary', 'video', 'web', 'self'].map(source => `selfPanel.source.${source}`), ...['active', 'open', 'done', 'expired'].map(state => `selfPanel.state.${state}`),
    ...['record', 'item', 'doc'].flatMap(type => [`selfPanel.confirm.${type}`, `selfPanel.confirmWarning.${type}`]), ...['kind', 'text', 'source', 'refreshed', 'lapses', 'state', 'action'].map(key => `selfPanel.columns.${key}`), ...codes.map(code => `selfPanel.rejected.${code}`)];
  assert.ok(keys.length > 20);
  for (const locale of ['zh', 'en']) {
    const dictionary = JSON.parse(await readFile(new URL(`./locale/${locale}.json`, import.meta.url), 'utf8')), flat = {};
    const walk = (value, prefix) => { for (const [key, entry] of Object.entries(value)) { const path = prefix ? `${prefix}.${key}` : key; if (typeof entry === 'string') flat[path] = entry; else walk(entry, path); } };
    walk(dictionary, '');
    for (const key of wanted) assert.equal(typeof flat[key], 'string', `${locale} ${key}`);
  }
});

test('what she read on her own: listed on her card with the host and what was kept, never a link; the wake log counts her searches and reads', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  states[MEMORY_TAB] = 'self';
  states[SELF] = reflection({ activities: [{ id: 'a2', at: AT, kind: 'web', host: 'example.com', title: 'MOCK 海的颜色', excerpt: 'MOCK 海为什么是蓝的', status: 'done', cardId: 'card:default' }, { id: 'a1', at: AT - 3600000, kind: 'web', host: 'example.org', title: '', excerpt: '', status: 'started', cardId: 'card:default' }] });
  const h = await harness(states, () => null);
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8'))), t = key => zh[key] || key;
  const tables = h.nodes(h.section(h.render(t), zh['selfPanel.title'])).filter(node => node.type === 'table'), rows = tables.at(-1).children[1].children.map(row => row.children.slice(1).map(cell => squeezed(h.textOf(cell))));
  assert.deepEqual(rows, [['example.com', 'MOCK 海的颜色 MOCK 海为什么是蓝的', '读完', '删除'], ['example.org', '没有留下内容', '没有回报读完', '删除']]);
  assert.doesNotMatch(JSON.stringify(h.render()), /https?:/);
  assert.equal(validReflection(reflection({ activities: [{ id: 'a1', at: 'x', status: 'done' }] })), false);
  // An Authority before this sends no list: no heading at all; an empty list says so.
  states[SELF] = reflection();
  assert.ok(!squeezed(h.textOf(h.section(h.render(), 'selfPanel.title'))).includes('selfPanel.activities'));
  states[SELF] = reflection({ activities: [] });
  assert.ok(squeezed(h.textOf(h.section(h.render(), 'selfPanel.title'))).includes('selfPanel.activities selfPanel.noActivities'));
  // The wake log.
  states[TAB] = 'channels';
  states[WAKE] = { wake: { enabled: true, times: ['10:00'], maxTimes: 2, jitterMinutes: 30 }, reach: { enabled: false, recentMinutes: 30, fuses: {}, people: [] }, fuse: null, nextAt: null, lastWakeAt: AT, out: null, wokeToday: 1, moods: [], notes: [],
    log: [{ id: 'w-1', type: 'wake', at: AT, endedAt: AT + 4000, reason: 'schedule', outcome: 'done', counts: { cards: 0, excluded: {} }, did: { search: 2, read: 1, activityRefused: 1, mood: 'accepted', rested: false }, reach: [], fuses: [] }] };
  assert.ok(squeezed(h.textOf(h.section(h.render(t), zh['wake.title']))).includes('写了心情、查了 2、读了 1、查或读被拒 1'));
  for (const locale of ['zh', 'en']) {
    const flat = h.flattenDictionary(JSON.parse(await readFile(new URL(`./locale/${locale}.json`, import.meta.url), 'utf8')));
    for (const key of ['wake.did.search', 'wake.did.read', 'wake.did.activityRefused', 'selfPanel.activities', 'selfPanel.noActivities', 'selfPanel.nothingKept', 'selfPanel.activityStatus.started', 'selfPanel.activityStatus.done', ...['time', 'host', 'kept', 'status'].map(key => `selfPanel.activityColumns.${key}`)]) assert.equal(typeof flat[key], 'string', `${locale} ${key}`);
  }
});

test('a page she read can be deleted from her card after a confirmation, with what was made from it; cancel sends nothing, and it is not a forget', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  const activities = [{ id: 'act-1', at: AT, kind: 'web', host: 'example.com', title: 'MOCK 海的颜色', excerpt: 'MOCK 摘录', status: 'done', cardId: 'card:default' }, { id: 'act-2', at: AT - 5, kind: 'web', host: 'example.org', title: '', excerpt: '', status: 'started', cardId: 'card:default' }];
  let view = reflection({ activities });
  states[MEMORY_TAB] = 'self';
  const h = await harness(states, (path, payload) => {
    if (path === '/self/initiative/delete') { view = reflection({ activities: view.activities.filter(row => row.id !== payload.id), cards: [{ ...view.cards[0], items: view.cards[0].items.filter(entry => entry.id !== 'v1') }] }); return { kind: payload.kind, id: payload.id, deleted: true, selfItemIds: ['v1'] }; }
    return view;
  });
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8'))), en = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/en.json', import.meta.url), 'utf8')));
  for (const key of ['selfPanel.confirm.activity', 'selfPanel.confirmWarning.activity', 'selfPanel.activityColumns.action']) assert.ok(zh[key] && en[key], key);
  await h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.read');
  const card = () => h.section(h.render(), 'selfPanel.title'), deletes = () => h.nodes(card()).filter(node => node.type === 'button' && node.children.includes('selfPanel.delete'));
  // One button per item (three) and one per page she read (two).
  assert.equal(deletes().length, 5);
  assert.ok(h.textOf(card()).includes('selfPanel.activityColumns.action'));
  h.calls.length = 0;
  h.press(card(), 'selfPanel.delete', 3);
  for (const part of ['selfPanel.confirm.activity', 'example.com · MOCK 海的颜色', 'selfPanel.confirmWarning.activity']) assert.ok(JSON.stringify(h.dialog()).includes(part), part);
  h.press(h.dialog(), 'cardsPanel.cancel');
  assert.deepEqual([h.dialog(), h.calls.length], [undefined, 0]);
  h.press(card(), 'selfPanel.delete', 3);
  await h.press(h.dialog(), 'selfPanel.confirmDelete');
  assert.deepEqual(h.calls, [['POST', '/self/initiative/delete', { kind: 'activity', id: 'act-1' }], ['GET', '/self/reflection', undefined]]);
  assert.deepEqual([h.dialog(), states[SELF].activities.map(row => row.id), states[SELF].cards[0].items.length, states[NOTICE]], [undefined, ['act-2'], 2, 'saved']);
  assert.ok(!h.calls.some(([, path]) => path.startsWith('/memory/forget') || path === '/world/pause'), 'not a forget');
  // A page whose read was never reported done is named by its host alone.
  h.press(card(), 'selfPanel.delete', 2);
  assert.ok(JSON.stringify(h.dialog()).includes('"example.org"'));
});
