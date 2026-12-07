import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole, fakeReact } from './test-harness.mjs';

const world = { world: { paused: true, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 2, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: false, status: 'unconfigured' } };
const LONG = 'MOCK-很长的一条记忆，'.repeat(8);
const item = (id, revision, extra = {}) => ({ id, revision, type: 'facts', status: 'active', visibility: 'private', key: `MOCK-键-${id}`, value: `MOCK-值-${id}`, personLabel: 'p-aaaaaa', personIsOwner: false, source: { channel: 'qq', role: 'user', proposal: 'fact.report' }, ...extra });
const diary = (n, day) => ({ id: `dy-${n}`, type: 'diary', kind: 'private', status: 'private', revision: n, v: 2, day, text: `MOCK-日记-${n}`, cardId: 'card:default', cardTitle: 'MOCK 卡', readDiaryIds: [] });
const dayOf = n => `2026-${String(1 + Math.floor(n / 28) % 12).padStart(2, '0')}-${String(1 + n % 28).padStart(2, '0')}`;

async function harness(states, respond) {
  const calls = [];
  const { React, rendered } = fakeReact(states);
  const storage = { getItem: key => key === 'companion-world:operator:v1' ? 'operator-test' : null, setItem() {}, removeItem() {} };
  const loaded = await loadConsole({ window: { location: { protocol: 'http:', hostname: '127.0.0.1', hash: '' }, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => { const path = url.slice(url.indexOf('3082') + 4); calls.push(`${options.method} ${path}`); return { ok: true, status: 200, json: async () => ({ ok: true, value: respond(path) }) }; } });
  const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React);
  const render = (t = key => key) => rendered(() => component({ t }));
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
  const named = name => nodes(render()).filter(node => node.type === 'button' && node.props.name === name);
  const tab = id => named('memoryTab').find(node => node.children.includes(`memoryPage.tab.${id}`)).props.onClick();
  const press = key => nodes(render()).find(node => node.type === 'button' && node.children.includes(key)).props.onClick();
  const pane = () => nodes(render()).find(node => node.type === 'article');
  return { render, nodes, named, tab, press, pane, calls, flattenDictionary };
}

test('six categories: facts and records, digests, essays, diary, self-knowledge, self-notes from conversation; each part only under its own', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  const digest = item('d1', 3, { type: 'experiences', kind: 'digest', key: undefined, value: undefined, summary: 'MOCK-摘要', source: { channel: 'qq', machine: 'digest' } });
  const selfNote = item('s1', 3, { type: 'notes', kind: 'wonder', key: undefined, value: undefined, text: 'MOCK-对话里的自省', personIsSelf: true, source: { channel: 'qq', role: 'assistant', proposal: 'self.note' } });
  const reflected = item('r1', 3, { type: 'notes', kind: 'view', key: undefined, value: undefined, text: 'MOCK-夜间自省', personIsSelf: true, source: { machine: 'reflection' } });
  const h = await harness(states, () => ({ entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, items: [item('m1', 2), digest, selfNote, reflected], diaries: [diary(1, '2026-11-20')] }));
  const pressed = () => h.named('memoryTab').filter(node => node.props['aria-pressed']).map(node => node.children.join(''));
  assert.deepEqual(h.named('memoryTab').map(node => node.children.join('')), ['facts', 'digests', 'essays', 'diary', 'selfDoc', 'selfNotes'].map(id => `memoryPage.tab.${id}`));
  assert.deepEqual(pressed(), ['memoryPage.tab.facts']);
  const page = () => JSON.stringify(h.render());
  // Facts and records: the read button and the cleanup status; not the diary list, the open diary card or her self-knowledge.
  const titles = () => h.nodes(h.render()).filter(node => node.type === 'h2').map(node => node.children.join(''));
  assert.ok(page().includes('memoryReadExplicitly') && page().includes('memoryCleanupRefresh'));
  assert.deepEqual(titles(), ['memoryPage.tab.facts']);
  await h.press('memoryReadExplicitly');
  assert.ok(page().includes('MOCK-值-m1') && !page().includes('MOCK-日记-1') && !page().includes('MOCK-摘要') && !page().includes('MOCK-对话里的自省') && page().includes('memoryPanel.kindFilter'));
  // Digests, and her notes on herself from conversation: the same list and pane, without the type filter.
  h.tab('digests');
  assert.deepEqual([pressed(), titles()], [['memoryPage.tab.digests'], ['memoryPage.tab.digests']]);
  assert.ok(page().includes('MOCK-摘要') && !page().includes('MOCK-值-m1') && !page().includes('memoryPanel.kindFilter'));
  h.tab('selfNotes');
  assert.ok(page().includes('MOCK-对话里的自省') && !page().includes('MOCK-摘要') && !page().includes('memoryPanel.kindFilter'));
  // What the nightly reflection kept is in her self-knowledge only, never in a memory list.
  for (const id of ['facts', 'digests', 'selfNotes']) { h.tab(id); assert.ok(!page().includes('MOCK-夜间自省'), id); }
  h.tab('diary');
  assert.deepEqual(pressed(), ['memoryPage.tab.diary']);
  assert.ok(page().includes('MOCK-日记-1') && page().includes('memoryReadExplicitly') && !page().includes('MOCK-值-m1') && !page().includes('memoryPanel.kindFilter'));
  assert.deepEqual(titles(), ['memoryPage.diaryTitle', 'openDiary.title']);
  h.tab('essays');
  assert.ok(!page().includes('MOCK-日记-1') && !page().includes('memoryReadExplicitly'));
  assert.deepEqual(titles(), ['memoryPage.tab.essays']);
  h.tab('selfDoc');
  assert.deepEqual(pressed(), ['memoryPage.tab.selfDoc']);
  assert.ok(!page().includes('MOCK-日记-1') && !page().includes('memoryReadExplicitly'));
  assert.deepEqual(titles(), ['selfPanel.title']);
  // Only the explicit read so far.
  assert.deepEqual(h.calls, ['GET /memory']);
  // Leaving the page drops the picks; the tab stays as it was.
  states.memoryPick = 'm1'; states.diaryPick = 'day:2026-11-20';
  h.press('page.overview');
  assert.deepEqual([states.memoryPick, states.diaryPick, states.memoryTab], [null, null, 'selfDoc']);
});

test('the memory list is one compact row an item; picking a row puts the whole item and its actions in the detail pane', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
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
  assert.equal(states.memoryPick, 'm1');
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
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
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
  assert.equal(JSON.stringify(states.memory.items.map(entry => entry.id)), '["m1"]');
  // An older diary opens in the pane like any other.
  rows()[60].props.onClick();
  assert.ok(JSON.stringify(h.pane()).includes('MOCK-日记-140') && JSON.stringify(h.pane()).includes('memoryForgetPreview'));
});

test('items and diaries page on their own cursors: loading older items leaves the diaries alone', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  const pages = {
    '/memory': { entityId: 'entity:test', memoryEpoch: 0, more: true, people: [], unowned: 0, items: [item('m3', 90), item('m2', 80)], diaries: [diary(95, '2026-11-20'), diary(85, '2026-11-19')] },
    '/memory?beforeRevision=80': { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, items: [item('m1', 70)], diaries: [diary(60, '2026-11-10')] },
  };
  const h = await harness(states, path => pages[path]);
  await h.press('memoryReadExplicitly');
  await h.press('memoryPanel.loadMore');
  assert.deepEqual(h.calls, ['GET /memory', 'GET /memory?beforeRevision=80']);
  assert.equal(JSON.stringify([states.memory.items.map(entry => entry.id), states.memory.diaries.map(entry => entry.id), states.memory.more, states.memory.diariesMore]), JSON.stringify([['m3', 'm2', 'm1'], ['dy-95', 'dy-85'], false, false]));
});

test('"how to read this page": one folded guide that names every mark once; the entries carry short marks only', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  const digest = item('d1', 3, { type: 'experiences', kind: 'digest', key: undefined, value: undefined, summary: 'MOCK-摘要', feeling: 'MOCK-感受', derivedFrom: ['o1'], fromAt: 1_800_000_000_000, toAt: 1_800_000_060_000, source: { channel: 'qq', role: null, proposal: null, machine: 'digest' } });
  const h = await harness(states, () => ({ entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, items: [digest, item('m1', 2, { status: 'superseded' })], diaries: [] }));
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  const en = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/en.json', import.meta.url), 'utf8')));
  const t = key => zh[key] || key;
  const guides = () => h.nodes(h.render(t)).filter(node => node.type === 'details' && node.props.className.includes('bff-guide'));
  // One guide at the top of every tab, folded until opened.
  for (const id of ['facts', 'digests', 'essays', 'diary', 'selfDoc', 'selfNotes']) { states.memoryTab = id; assert.equal(guides().length, 1, id); assert.equal(guides()[0].props.open, undefined); }
  states.memoryTab = 'facts';
  const terms = h.nodes(guides()[0]).filter(node => node.type === 'dt').map(node => node.children.join(''));
  const said = h.nodes(guides()[0]).filter(node => node.type === 'dd').map(node => node.children.join(''));
  // Each term once, each with its sentence in both locales.
  assert.equal(new Set(terms).size, terms.length);
  assert.ok(terms.length >= 40 && said.every(line => line && !line.startsWith('memoryGuide.')));
  for (const shown of ['事实与档案', '摘要', '随笔', '日记', '自我认识', '对话里的自省', '事实', '打算', '已被取代', '已归档', '已锚定', '主人', 'p-xxxxxx', '无主', '她自己', '群聊', '已公开', '机器整理', '后台抽取', '引文非逐字', '她的感受', '对方说的', '私密日记', '明面日记 / 写给', '旧版自动日记', '夜间自省', 'self 文档', '只来自外部内容'])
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
  // A digest (its own category): the source, and her feeling marked with the persona card it belongs to.
  states.memoryTab = 'digests';
  assert.ok(paneZh().includes('来源: 机器整理 · qq') && paneZh().includes('"她的感受"') && paneZh().includes('"MOCK-感受"') && paneZh().includes('属于人格卡: card:default'));
  // A state other than in force is a short badge.
  states.memoryTab = 'facts';
  assert.ok(paneZh().includes('"已被取代"'));
});

test('long lists stay in their boxes: her self-knowledge reads as one document with its versions folded, the reflection line is shown once; the background and wake log tables scroll', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  states.memoryTab = 'selfDoc';
  states.selfView = { entityId: 'entity:test', reflection: { lastDay: '2026-11-27', lastAt: 1, skipped: 0, last: null },
    cards: [{ cardId: 'card:default', title: 'MOCK 卡', current: true, locked: false, clearedAt: null, doc: { id: 'd1', text: 'MOCK 文档', at: 1, by: 'reflection' }, versions: [{ id: 'd0', text: 'MOCK 旧文档', at: 0 }],
      items: [{ id: 'w1', kind: 'wonder', text: 'MOCK 好奇', sourceType: 'diary', taint: false, refreshCount: 0, at: 1, refreshedAt: 1, expiresAt: 2, state: 'active' }, { id: 'w2', kind: 'view', text: 'MOCK 看法', sourceType: 'diary', taint: false, refreshCount: 0, at: 1, refreshedAt: 1, expiresAt: 2, state: 'active' }] }] };
  const consolidation = { entityId: 'entity:test', day: '2026-11-27', calls: 1, limits: { perDay: 24, perStreamPerDay: 2 }, lastCommittedAt: null, staleDigestIds: [], extracted: { accepted: 0, rejected: {} },
    streams: [{ stream: 's-1', person: 'p-aaaaaa', owner: false, behind: { observations: 1, chars: 1 }, waiting: 0, calls: 0, digests: 0, skipped: 0, lastAt: null }], reflection: { lastDay: '2026-11-27', skipped: 0, last: null } };
  const h = await harness(states, () => consolidation);
  const page = JSON.stringify(h.render());
  assert.equal(page.split('selfPanel.reflection: ').length - 1, 1, 'the reflection line once');
  // One document a card: the self document, then her items in their order, each with its delete; the versions folded.
  const doc = h.nodes(h.render()).find(node => node.type === 'article' && node.props.className.includes('bff-selfdoc'));
  const words = JSON.stringify(doc);
  assert.ok(words.indexOf('MOCK 文档') < words.indexOf('MOCK 好奇') && words.indexOf('MOCK 好奇') < words.indexOf('MOCK 看法'));
  assert.equal(h.nodes(doc).filter(node => node.type === 'button' && node.children.includes('selfPanel.delete')).length, 2);
  const versions = h.nodes(doc).find(node => node.type === 'details' && node.props.className === 'bff-fold');
  assert.ok(versions && versions.props.open === undefined && JSON.stringify(versions).includes('MOCK 旧文档'));
  // Background digests on the background page: its table scrolls.
  states.tab = 'background';
  await h.press('consolidation.read');
  assert.equal(h.nodes(h.render()).filter(node => node.type === 'div' && node.props.className === 'bff-table bff-scroll').length, 1, 'the consolidation table');
  // The initiative page: the wake log scrolls in its own box; her moods and notes (essays, on the memory page) too.
  states.tab = 'initiative';
  states.wake = { wake: { enabled: true, count: 6, from: '09:00', to: '23:00', maxCount: 12 }, reach: { enabled: false, recentMinutes: 30, fuses: {}, people: [] }, fuse: null, nextAt: null, lastWakeAt: 1, out: null, wokeToday: 0,
    moods: [{ id: 'mood-1', text: 'MOCK 心情', at: 1 }], notes: [{ id: 'note-1', text: 'MOCK 随笔', at: 1 }],
    log: [{ id: 'w-1', type: 'wake', at: 1, endedAt: 2, reason: 'schedule', outcome: 'done', counts: { cards: 0, excluded: {} }, did: { rested: true }, reach: [], fuses: [] }] };
  const log = h.nodes(h.render()).find(node => node.type === 'section' && JSON.stringify(node).includes('wake.log'));
  assert.equal(h.nodes(log).filter(node => node.type === 'div' && node.props.className === 'bff-table bff-scroll').length, 1);
  states.tab = 'memory'; states.memoryTab = 'essays';
  assert.equal(h.nodes(h.render()).filter(node => node.type === 'div' && node.props.className === 'bff-table bff-scroll').length, 1);
});
