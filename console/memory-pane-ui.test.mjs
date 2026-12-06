import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole } from './test-harness.mjs';

const world = { world: { paused: true, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 2, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: false, status: 'unconfigured' } };
// Hook positions in view.js: the memory page's tab and the picked item and diary (appended last).
const SELF = 55, MEMORY_TAB = 58, MEMORY_PICK = 59, DIARY_PICK = 60;
const LONG = 'MOCK-很长的一条记忆，'.repeat(8);
const item = (id, revision, extra = {}) => ({ id, revision, type: 'facts', status: 'active', visibility: 'private', key: `MOCK-键-${id}`, value: `MOCK-值-${id}`, personLabel: 'p-aaaaaa', personIsOwner: false, source: { channel: 'qq', role: 'user', proposal: 'fact.report' }, ...extra });
const diary = (n, day) => ({ id: `dy-${n}`, type: 'diary', kind: 'private', status: 'private', revision: n, v: 2, day, text: `MOCK-日记-${n}`, cardId: 'card:default', cardTitle: 'MOCK 卡', readDiaryIds: [] });
const dayOf = n => `2026-${String(1 + Math.floor(n / 28) % 12).padStart(2, '0')}-${String(1 + n % 28).padStart(2, '0')}`;

async function harness(states, respond) {
  const refs = [], calls = [];
  let cursor = 0, refCursor = 0;
  const React = { Fragment: 'fragment', useState: initial => { const i = cursor++; if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial; return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }]; },
    useRef: initial => refs[refCursor++] ||= { current: initial }, useEffect() {}, createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }) };
  const storage = { getItem: key => key === 'companion-world:operator:v1' ? 'operator-test' : null, setItem() {}, removeItem() {} };
  const loaded = await loadConsole({ window: { location: { protocol: 'http:', hostname: '127.0.0.1', hash: '' }, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => { const path = url.slice(url.indexOf('3082') + 4); calls.push(`${options.method} ${path}`); return { ok: true, status: 200, json: async () => ({ ok: true, value: respond(path) }) }; } });
  const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React);
  const render = (t = key => key) => { cursor = 0; refCursor = 0; return component({ t }); };
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
  const named = name => nodes(render()).filter(node => node.type === 'button' && node.props.name === name);
  const tab = id => named('memoryTab').find(node => node.children.includes(`memoryPage.tab.${id}`)).props.onClick();
  const press = key => nodes(render()).find(node => node.type === 'button' && node.children.includes(key)).props.onClick();
  const pane = () => nodes(render()).find(node => node.type === 'article');
  return { render, nodes, named, tab, press, pane, calls, flattenDictionary };
}

test('three tabs: memory, diary, consolidation and her own; each part only on its tab', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  const h = await harness(states, () => ({ entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, items: [item('m1', 2)], diaries: [diary(1, '2026-11-20')] }));
  const pressed = () => h.named('memoryTab').filter(node => node.props['aria-pressed']).map(node => node.children.join(''));
  assert.deepEqual(h.named('memoryTab').map(node => node.children.join('')), ['memoryPage.tab.memory', 'memoryPage.tab.diary', 'memoryPage.tab.self']);
  assert.deepEqual(pressed(), ['memoryPage.tab.memory']);
  const page = () => JSON.stringify(h.render());
  // Memory: the read button and the cleanup status; not the diary list, the open diary card or the consolidation card.
  const titles = () => h.nodes(h.render()).filter(node => node.type === 'h2').map(node => node.children.join(''));
  assert.ok(page().includes('memoryReadExplicitly') && page().includes('memoryCleanupRefresh'));
  assert.deepEqual(titles(), ['memoryTitle']);
  await h.press('memoryReadExplicitly');
  assert.ok(page().includes('MOCK-值-m1') && !page().includes('MOCK-日记-1'));
  h.tab('diary');
  assert.deepEqual(pressed(), ['memoryPage.tab.diary']);
  assert.ok(page().includes('MOCK-日记-1') && page().includes('memoryReadExplicitly') && !page().includes('MOCK-值-m1') && !page().includes('memoryPanel.kindFilter'));
  assert.deepEqual(titles(), ['memoryPage.diaryTitle', 'openDiary.title']);
  h.tab('self');
  assert.deepEqual(pressed(), ['memoryPage.tab.self']);
  assert.ok(!page().includes('MOCK-日记-1') && !page().includes('memoryReadExplicitly'));
  assert.deepEqual(titles(), ['consolidation.title', 'selfPanel.title']);
  // Only the explicit read so far.
  assert.deepEqual(h.calls, ['GET /memory']);
  // Leaving the page drops the picks; the tab stays as it was.
  states[MEMORY_PICK] = 'm1'; states[DIARY_PICK] = 'day:2026-11-20';
  h.press('overview');
  assert.deepEqual([states[MEMORY_PICK], states[DIARY_PICK], states[MEMORY_TAB]], [null, null, 'self']);
});

test('the memory list is one compact row an item; picking a row puts the whole item and its actions in the detail pane', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  const h = await harness(states, () => ({ entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, diaries: [],
    items: [item('m2', 5, { key: undefined, value: undefined, type: 'experiences', summary: LONG, recordedAt: 1_800_000_000_000 }), item('m1', 4, { personIsOwner: true, personLabel: 'p-0f0f0f' })] }));
  await h.press('memoryReadExplicitly');
  const rows = () => h.named('memoryItem');
  assert.equal(rows().length, 2);
  // A row: type mark, whose, the first 40 characters, the date; never the whole text or the actions.
  const first = JSON.stringify(rows()[0]);
  assert.ok(first.includes('memoryPanel.kind.experiences') && first.includes('p-aaaaaa') && first.includes(`${LONG.slice(0, 40)}…`) && !first.includes(LONG) && !first.includes('memoryForgetPreview'));
  assert.ok(first.includes(new Date(1_800_000_000_000).toLocaleDateString()));
  // Nothing picked yet: the first row is current and the pane holds it whole, with its actions.
  assert.deepEqual(rows().map(row => row.props['aria-current']), ['true', undefined]);
  assert.ok(JSON.stringify(h.pane()).includes(LONG) && JSON.stringify(h.pane()).includes('memoryForgetPreview') && JSON.stringify(h.pane()).includes('memorySaveEventTime'));
  // Picking the second row.
  rows()[1].props.onClick();
  assert.equal(states[MEMORY_PICK], 'm1');
  assert.deepEqual(rows().map(row => row.props['aria-current']), [undefined, 'true']);
  const pane = JSON.stringify(h.pane());
  assert.ok(pane.includes('MOCK-键-m1: MOCK-值-m1') && pane.includes('peoplePanel.owner') && pane.includes('memoryPublicAuthorize') && !pane.includes(LONG));
  // One pane only, whatever is listed.
  assert.equal(h.nodes(h.render()).filter(node => node.type === 'article').length, 1);
  // A picked item that is no longer listed (a type filter) falls back to the first shown one.
  h.named('memoryKind').find(node => node.children.join('') === 'memoryPanel.kind.experiences').props.onClick();
  assert.ok(JSON.stringify(h.pane()).includes(LONG));
});

test('older diaries: a full page of diaries offers more on the diary tab, paged by the oldest diary; the items stay as they were', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  // Fifty diaries, revisions 200..151; the items are on another cursor (one item, nothing more).
  const first = Array.from({ length: 50 }, (_, index) => diary(200 - index, dayOf(200 - index)));
  const older = Array.from({ length: 11 }, (_, index) => diary(150 - index, dayOf(150 - index)));
  const pages = {
    '/memory': { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, items: [item('m1', 300)], diaries: first },
    '/memory?beforeRevision=151': { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, items: [item('m-old', 100)], diaries: older },
  };
  const h = await harness(states, path => pages[path]);
  await h.press('memoryReadExplicitly');
  // The memory tab has nothing older to load: its own list says so.
  assert.equal(h.nodes(h.render()).some(node => node.type === 'button' && node.children.includes('memoryPanel.loadMore')), false);
  h.tab('diary');
  const rows = () => h.named('diaryItem');
  assert.equal(rows().length, 50);
  await h.press('memoryPage.loadMoreDiaries');
  assert.deepEqual(h.calls, ['GET /memory', 'GET /memory?beforeRevision=151']);
  assert.equal(rows().length, 61);
  assert.ok(JSON.stringify(rows().at(-1)).includes('MOCK-日记-140') && JSON.stringify(rows().at(-1)).includes(dayOf(140)));
  // Fewer than a page came back: no more to load. The item list did not take the item of the diary page.
  assert.equal(h.nodes(h.render()).some(node => node.type === 'button' && node.children.includes('memoryPage.loadMoreDiaries')), false);
  assert.equal(JSON.stringify(states[10].items.map(entry => entry.id)), '["m1"]');
  // An older diary opens in the pane like any other.
  rows()[60].props.onClick();
  assert.ok(JSON.stringify(h.pane()).includes('MOCK-日记-140') && JSON.stringify(h.pane()).includes('memoryForgetPreview'));
});

test('items and diaries page on their own cursors: loading older items leaves the diaries alone', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  const pages = {
    '/memory': { entityId: 'entity:test', memoryEpoch: 0, more: true, people: [], unowned: 0, items: [item('m3', 90), item('m2', 80)], diaries: [diary(95, '2026-11-20'), diary(85, '2026-11-19')] },
    '/memory?beforeRevision=80': { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, items: [item('m1', 70)], diaries: [diary(60, '2026-11-10')] },
  };
  const h = await harness(states, path => pages[path]);
  await h.press('memoryReadExplicitly');
  await h.press('memoryPanel.loadMore');
  assert.deepEqual(h.calls, ['GET /memory', 'GET /memory?beforeRevision=80']);
  assert.equal(JSON.stringify([states[10].items.map(entry => entry.id), states[10].diaries.map(entry => entry.id), states[10].more, states[10].diariesMore]), JSON.stringify([['m3', 'm2', 'm1'], ['dy-95', 'dy-85'], false, false]));
});

test('"how to read this page": one folded guide that names every mark once; the entries carry short marks only', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  const digest = item('d1', 3, { type: 'experiences', kind: 'digest', key: undefined, value: undefined, summary: 'MOCK-摘要', feeling: 'MOCK-感受', derivedFrom: ['o1'], fromAt: 1_800_000_000_000, toAt: 1_800_000_060_000, source: { channel: 'qq', role: null, proposal: null, machine: 'digest' } });
  const h = await harness(states, () => ({ entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, items: [digest, item('m1', 2, { status: 'superseded' })], diaries: [] }));
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  const en = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/en.json', import.meta.url), 'utf8')));
  const t = key => zh[key] || key;
  const guides = () => h.nodes(h.render(t)).filter(node => node.type === 'details' && node.props.className.includes('bff-guide'));
  // One guide at the top of every tab, folded until opened.
  for (const id of ['memory', 'diary', 'self']) { states[MEMORY_TAB] = id; assert.equal(guides().length, 1, id); assert.equal(guides()[0].props.open, undefined); }
  states[MEMORY_TAB] = 'memory';
  const terms = h.nodes(guides()[0]).filter(node => node.type === 'dt').map(node => node.children.join(''));
  const said = h.nodes(guides()[0]).filter(node => node.type === 'dd').map(node => node.children.join(''));
  // Each term once, each with its sentence in both locales.
  assert.equal(new Set(terms).size, terms.length);
  assert.ok(terms.length >= 40 && said.every(line => line && !line.startsWith('memoryGuide.')));
  for (const shown of ['事实', '经历摘要', '打算', '已被取代', '已归档', '已锚定', '主人', 'p-xxxxxx', '无主', '她自己', '群聊', '已公开', '机器整理', '后台抽取', '引文非逐字', '对方说的', '私密日记', '明面日记 / 写给', '旧版自动日记', '后台整合', '自省整理', 'self 文档', '只来自外部内容'])
    assert.ok(terms.includes(shown) || terms.some(term => term.split(' / ').includes(shown)), shown);
  const keys = Object.keys(zh).filter(key => key.startsWith('memoryGuide.'));
  for (const key of keys) assert.equal(typeof en[key], 'string', `en ${key}`);
  assert.equal(Object.keys(en).filter(key => key.startsWith('memoryGuide.')).length, keys.length);
  // The entries: short marks, no long explanations. The source line is a few words.
  await h.press('memoryReadExplicitly');
  const page = JSON.stringify(h.render(t));
  assert.ok(!page.includes('memoryPanel.hint') && zh['memoryPanel.hint'] === undefined && en['memoryPanel.hint'] === undefined);
  for (const key of ['memoryPanel.machine.digest', 'memoryPanel.machine.extracted', 'memoryPanel.machine.reflection', 'memoryPanel.role.user', 'memoryPanel.role.assistant', 'memoryPanel.proposal.fact', 'memoryPanel.proposal.experience', 'memoryPanel.proposal.intent', 'memoryPanel.feeling', 'memoryPanel.notedQuote', 'memoryPanel.sourceUnknown', 'memoryEventTime', 'diaryPanel.legacyPublic'])
    assert.ok(zh[key].length <= 8 && !/[（(]/.test(zh[key]), `${key}: ${zh[key]}`);
  const paneZh = () => JSON.stringify(h.nodes(h.render(t)).find(node => node.type === 'article'));
  assert.ok(paneZh().includes('来源: 机器整理 · qq') && paneZh().includes('她的感受: MOCK-感受'));
  // A state other than in force is a short badge.
  h.named('memoryItem')[1].props.onClick();
  assert.ok(paneZh().includes('"已被取代"'));
});

test('long lists stay in their boxes: her card\'s self document folds, her tables scroll, the reflection line is shown once; the wake card\'s lists scroll', async () => {
  const states = ['operator-test', '', world, {}, 'memory'];
  states[MEMORY_TAB] = 'self';
  states[SELF] = { entityId: 'entity:test', reflection: { lastDay: '2026-11-27', lastAt: 1, skipped: 0, last: null },
    cards: [{ cardId: 'card:default', title: 'MOCK 卡', current: true, locked: false, clearedAt: null, doc: { id: 'd1', text: 'MOCK 文档', at: 1, by: 'reflection' }, versions: [],
      items: [{ id: 'w1', kind: 'wonder', text: 'MOCK 好奇', sourceType: 'diary', taint: false, refreshCount: 0, at: 1, refreshedAt: 1, expiresAt: 2, state: 'active' }] }] };
  const consolidation = { entityId: 'entity:test', day: '2026-11-27', calls: 1, limits: { perDay: 24, perStreamPerDay: 2 }, lastCommittedAt: null, staleDigestIds: [], extracted: { accepted: 0, rejected: {} },
    streams: [{ stream: 's-1', person: 'p-aaaaaa', owner: false, behind: { observations: 1, chars: 1 }, waiting: 0, calls: 0, digests: 0, skipped: 0, lastAt: null }], reflection: { lastDay: '2026-11-27', skipped: 0, last: null } };
  const h = await harness(states, () => consolidation);
  await h.press('consolidation.read');
  const page = JSON.stringify(h.render());
  assert.equal(page.split('selfPanel.reflection: ').length - 1, 1, 'the reflection line once');
  const doc = h.nodes(h.render()).find(node => node.type === 'details' && node.props.className === 'bff-fold');
  assert.ok(doc && doc.props.open === undefined && JSON.stringify(doc).includes('MOCK 文档') && h.nodes(doc).some(node => node.props.className?.includes('bff-scroll')));
  const scrolling = h.nodes(h.render()).filter(node => node.type === 'div' && node.props.className === 'bff-table bff-scroll');
  assert.equal(scrolling.length, 2, 'the consolidation table and her items');
  // Her private time on the channels page: moods, notes and the wake log each scroll in their own box.
  states[4] = 'channels';
  states[48] = { wake: { enabled: true, times: ['10:00'], maxTimes: 2, jitterMinutes: 30 }, reach: { enabled: false, recentMinutes: 30, fuses: {}, people: [] }, fuse: null, nextAt: null, lastWakeAt: 1, out: null, wokeToday: 0,
    moods: [{ id: 'mood-1', text: 'MOCK 心情', at: 1 }], notes: [{ id: 'note-1', text: 'MOCK 随笔', at: 1 }],
    log: [{ id: 'w-1', type: 'wake', at: 1, endedAt: 2, reason: 'schedule', outcome: 'done', counts: { cards: 0, excluded: {} }, did: { rested: true }, reach: [], fuses: [] }] };
  const wake = h.nodes(h.render()).find(node => node.type === 'section' && JSON.stringify(node).includes('wake.title'));
  assert.equal(h.nodes(wake).filter(node => node.type === 'div' && node.props.className === 'bff-table bff-scroll').length, 3);
});
