import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole, fakeReact } from './test-harness.mjs';
import { operatorRequest, validReflection, textChange } from './operator-client.js';

const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const persona = { name: 'MOCK', identity: 'MOCK 身份', traits: [], boundaries: [], principles: [], examples: [] };
const world = { world: { paused: true, revision: 1 }, persona: { revision: 1, value: persona }, counts: { facts: 0, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: true, status: 'configured' }, spend: null };
const AT = 1794000000000;
const item = (id, kind, text, extra = {}) => ({ id, kind, text, sourceType: 'diary', taint: false, refreshCount: 0, at: AT, refreshedAt: AT, state: kind === 'want' ? 'open' : 'active', ...extra });
const reflection = (extra = {}) => ({ entityId: 'entity:test', reflection: { lastDay: '2026-11-27', lastAt: AT, skipped: 1, last: { day: '2026-11-27', added: 2, refreshed: 1, dropped: 0, doc: 'doc_not_recurring', rejected: { unsafe_text: 1, source: 2 } } },
  cards: [{ cardId: 'card:default', title: 'MOCK 卡', current: true, locked: false, clearedAt: null,
    doc: { id: 'd2', text: 'MOCK 我好像更愿意等', at: AT, by: 'reflection', origin: 'mixed' }, versions: [{ id: 'd1', text: 'MOCK 我好像更有耐心', at: AT - 86400000, by: 'reflection' }],
    items: [item('w1', 'wonder', 'MOCK 想多了解耐心', { refreshCount: 2, sourceType: 'chat', origin: 'person', person: 'p-0a1b2c', personIsOwner: false, share: true }), item('n1', 'want', 'MOCK 想找一篇文章', { state: 'done', sourceType: 'chat', origin: 'person', person: 'p-0d0e0f', personIsOwner: true }), item('v1', 'view', 'MOCK 那篇说得有点满', { sourceType: 'web', taint: true, state: 'faded', origin: 'own' })] }], ...extra });

function harness(states, respond) {
  const calls = [];
  const { React, rendered } = fakeReact(states);
  const storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} };
  return loadConsole({ window: { location, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => { const path = url.slice(url.indexOf('3082') + 4), payload = options.body && JSON.parse(options.body); calls.push([options.method, path, payload]); return { ok: true, status: 200, json: async () => ({ ok: true, value: respond(path, payload) }) }; } })
    .then(loaded => {
      const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React);
      const render = (t = key => key) => rendered(() => component({ t }));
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
  for (const value of [null, {}, { ...reflection(), cards: null }, { ...reflection(), reflection: null }, reflection({ cards: [{ ...card, locked: 'no' }] }), reflection({ cards: [{ ...card, doc: { id: 'd' } }] }), reflection({ cards: [{ ...card, items: [item('x', 'selfdoc', 'MOCK')] }] }), reflection({ cards: [{ ...card, versions: [{ text: 'MOCK' }] }] }),
    ...[{ origin: 'x' }, { origin: 'person' }, { origin: 'person', person: 'person:qq:1' }, { origin: 'own', share: 'yes' }].map(bad => reflection({ cards: [{ ...card, items: [item('x', 'wonder', 'MOCK', bad)] }] }))])
    assert.equal(validReflection(value), false, JSON.stringify(value)?.slice(0, 100));
  assert.deepEqual([textChange('MOCK 我好像更有耐心', 'MOCK 我好像更愿意等'), textChange('甲乙', '甲乙丙'), textChange('甲乙', '甲乙'), textChange('', '甲')], [{ removed: '有耐心', added: '愿意等' }, { removed: '', added: '丙' }, { removed: '', added: '' }, { removed: '', added: '甲' }]);
});

test('her self-knowledge on the memory page is read on request: the last reflection, each card\'s document with its items as one text, versions; the lock is a POST; a delete and a clear ask first and are not a forget', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  let view = reflection();
  const h = await harness(states, (path, payload) => {
    if (path === '/self/doc/lock') { view = reflection({ cards: [{ ...view.cards[0], locked: payload.locked }] }); return { cardId: payload.cardId, locked: payload.locked }; }
    if (path === '/self/item/delete') { view = reflection({ cards: [{ ...view.cards[0], items: view.cards[0].items.filter(entry => entry.id !== payload.id) }] }); return { id: payload.id, deleted: true }; }
    if (path === '/self/doc/clear') { view = reflection({ cards: [{ ...view.cards[0], doc: null, clearedAt: AT, versions: [view.cards[0].doc, ...view.cards[0].versions] }] }); return { cleared: true }; }
    return view;
  });
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8'))), t = key => zh[key] || key;
  // Her self-knowledge is a category of the memory page of its own.
  assert.equal(h.section(h.render(), 'selfPanel.title'), undefined);
  h.nodes(h.render()).find(node => node.type === 'button' && node.props.name === 'memoryTab' && node.children.includes('memoryPage.tab.selfDoc')).props.onClick();
  const titles = h.nodes(h.render()).filter(node => node.type === 'h2').map(node => h.textOf(node));
  assert.deepEqual(titles, ['selfPanel.title']);
  assert.equal(h.calls.length, 0, 'nothing is read before the click');
  assert.ok(!JSON.stringify(h.render()).includes('MOCK 想多了解耐心'));
  await h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.read');
  assert.deepEqual(h.calls, [['GET', '/self/reflection', undefined]]);
  const shown = squeezed(h.textOf(h.section(h.render(t), zh['selfPanel.title'])));
  for (const part of ['夜间自省: 上次整理的一天 2026-11-27 · 放弃的次数 1 · 上次结果 2026-11-27: 新增 2 · 刷新 1 · 淡化 0 · self 文档: 引用的条目没有反复出现', '有长数字或中枢标记 ×1、来源对不上 ×2', '人格卡: MOCK 卡', '当前人格卡', 'MOCK 我好像更愿意等', '之前的版本 (1)', 'MOCK 我好像更有耐心', '下一版改了: − 有耐心 · + 愿意等'])
    assert.ok(shown.includes(part), part);
  // One document: the self document first, then each item in the order Authority lists them, each with what it is.
  const doc = h.nodes(h.section(h.render(t), zh['selfPanel.title'])).find(node => node.type === 'article');
  assert.ok(squeezed(h.textOf(doc)).indexOf('MOCK 我好像更愿意等') < squeezed(h.textOf(doc)).indexOf('MOCK 想多了解耐心'));
  const lines = h.nodes(doc).filter(node => node.props.className === 'bff-list-row').map(row => squeezed(h.textOf(row)));
  assert.deepEqual(lines.map(line => line.split(' · 最近一次 ')[0]), ['MOCK 想多了解耐心 好奇 · 有效 · 来源 聊天 · 刷新次数 2', 'MOCK 想找一篇文章 想做的事 · 已做 · 来源 聊天 · 刷新次数 0', 'MOCK 那篇说得有点满 看法 · 已淡化 · 来源 读过的网页 · 刷新次数 0']);
  assert.ok(lines[2].includes('只来自外部内容') && !lines[0].includes('只来自外部内容'));
  // Whose it is: a person by the opaque label, the owner by name, her own; and what may come up among acquaintances.
  assert.deepEqual(lines.map(line => [line.split(' · 归属 ')[1].split(/ (?:熟人|只来自|selfPanel|删除)/)[0], line.includes('熟人面前也可')]), [['和某人的聊天 p-0a1b2c', true], [`和某人的聊天 ${zh['peoplePanel.owner']}`, false], ['她自己', false]]);
  assert.ok(squeezed(h.textOf(doc)).includes('self 文档 · 归属 混合'));
  // Nothing of what an item was made from, no person ID, no account.
  assert.doesNotMatch(JSON.stringify(h.render()), /derivedFrom|person:|9999/);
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
  assert.deepEqual([h.dialog(), states.selfView.cards[0].items.length, states.notice], [undefined, 2, 'saved']);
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
  h.press(h.render(), 'page.overview');
  assert.deepEqual([states.selfView, states.selfConfirm], [null, null]);
});

test('"take into the persona editor" only fills a draft: the document is added to the identity field of that card\'s editor and nothing is sent', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  states.selfView = reflection(); states.memoryTab = 'selfDoc';
  const h = await harness(states, () => null);
  await h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.raise');
  assert.deepEqual([states.tab, states.cardEdit, states.draft.identity, states.notice, h.calls.length], ['persona', 'card:default', 'MOCK 身份\nMOCK 我好像更愿意等', 'selfPanel.raised', 0]);
});

test('her own notes from conversation are a category of their own: they say whose they are and where they came from, and cannot be made public; what the nightly reflection kept is not listed', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  const memory = { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, diaries: [], items: [
    { id: 'w1', revision: 3, type: 'notes', status: 'active', visibility: 'private', kind: 'wonder', text: 'MOCK 想多了解耐心', personId: 'person:self', personLabel: 'p-5e1f00', personIsOwner: false, personIsSelf: true, state: 'active', source: { channel: null, role: null, proposal: null, machine: 'reflection' } },
    { id: 's1', revision: 3, type: 'notes', status: 'active', visibility: 'private', kind: 'wonder', text: 'MOCK 对话里想到的', personId: 'person:self', personLabel: 'p-5e1f00', personIsOwner: false, personIsSelf: true, state: 'active', source: { channel: 'qq', role: 'assistant', proposal: 'self.note' } },
    { id: 'n1', revision: 2, type: 'notes', status: 'active', visibility: 'private', kind: 'outer', text: 'MOCK-自述', personLabel: 'p-aaaaaa', personIsOwner: false, source: { channel: 'qq', role: 'assistant', proposal: 'self.note' } }] };
  const h = await harness(states, () => memory);
  await h.press(h.render(), 'memoryReadExplicitly');
  const rows = () => h.nodes(h.render()).filter(node => node.type === 'button' && node.props.name === 'memoryItem');
  const pane = index => { rows()[index].props.onClick(); return h.nodes(h.render()).find(node => node.type === 'article'); };
  const tab = id => h.nodes(h.render()).find(node => node.type === 'button' && node.props.name === 'memoryTab' && node.children.includes(`memoryPage.tab.${id}`)).props.onClick();
  const buttons = card => h.nodes(card).filter(node => node.type === 'button').map(node => node.children.filter(child => typeof child === 'string').join(''));
  const other = pane(0);
  assert.equal(rows().length, 1, 'facts and records: the other person\'s note only');
  assert.ok(buttons(other).includes('memoryPublicAuthorize'));
  tab('selfNotes');
  assert.equal(rows().length, 1, 'self-notes: hers from conversation only');
  assert.ok(JSON.stringify(rows()[0]).includes('selfPanel.hers') && !JSON.stringify(rows()[0]).includes('p-5e1f00'), 'her own in the list too');
  const own = pane(0);
  assert.ok(JSON.stringify(own).includes('selfPanel.hers') && JSON.stringify(own).includes('MOCK 对话里想到的') && !JSON.stringify(own).includes('p-5e1f00'), 'shown as her own, not under a label');
  assert.ok(h.textOf(own).includes('memoryPanel.source: memoryPanel.role.assistant · memoryPanel.proposal.self · qq'));
  assert.ok(!buttons(own).includes('memoryPublicAuthorize'));
  for (const id of ['facts', 'digests', 'selfNotes']) { tab(id); assert.ok(!JSON.stringify(h.render()).includes('MOCK 想多了解耐心'), id); }
});

test('the forget preview counts what goes of her own and lists the moods and notes that stay, with their words; one of those is added to the forget and the preview is read again', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  const memory = { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, diaries: [], items: [{ id: 'm1', revision: 2, type: 'facts', status: 'active', key: 'MOCK', value: 'MOCK 喜欢海' }] };
  const wake = { wake: { enabled: true, count: 1, from: '09:00', to: '23:00' }, reach: { enabled: false, people: [] }, fuse: null, log: [], moods: [], notes: [] };
  const mentions = [{ kind: 'mood', id: 'mood-1', text: 'MOCK 心情 想起海' }, { kind: 'note', id: 'note-1', text: 'MOCK 随笔 海边' }];
  const previewOf = ids => ({ entityId: 'entity:test', memoryEpoch: 0, revision: 4, ids, expandedIds: ['m1', 's1', 's2', 'doc1'], sourceObservationIds: ['o1'], selfItemIds: ['s1', 's2'], selfDocIds: ['doc1'], selfDocCleared: true,
    initiative: { wakeIds: ['w-1'], moodIds: ['mood-0', ...ids.filter(id => id === 'mood-1')], noteIds: [], reasons: 2, requestIds: ['r-1'] }, mentionInitiative: mentions.filter(record => !ids.includes(record.id)) });
  const h = await harness(states, (path, payload) => path === '/memory/forget-preview' ? previewOf(payload.ids) : path === '/initiative' ? wake : memory);
  await h.press(h.render(), 'memoryReadExplicitly');
  await h.press(h.render(), 'memoryForgetPreview');
  const shown = squeezed(h.textOf(h.dialog()));
  for (const part of ['selfPanel.forgetItems: 2 · selfPanel.forgetDocs: 1', 'selfPanel.forgetDocCleared', 'selfPanel.forgetWakes: 1 · selfPanel.forgetMoods: 1 · selfPanel.forgetNotes: 0 · selfPanel.forgetReasons: 2 · selfPanel.forgetRequests: 1', 'selfPanel.forgetMentions', 'selfPanel.mood: MOCK 心情 想起海', 'selfPanel.note: MOCK 随笔 海边'])
    assert.ok(shown.includes(part), part);
  // A listed mood is not deleted on its own: it is added to this forget (it may be what a diary was written from).
  h.calls.length = 0;
  await h.press(h.dialog(), 'diaryPanel.forgetToo');
  assert.deepEqual(h.calls.map(([method, path, payload]) => [method, path, payload]), [['POST', '/memory/forget-preview', { entityId: 'entity:test', ids: ['m1', 'mood-1'] }]]);
  const after = squeezed(h.textOf(h.dialog()));
  assert.ok(after.includes('memoryForgetConfirm') && after.includes('MOCK 随笔 海边') && !after.includes('MOCK 心情 想起海') && after.includes('selfPanel.forgetMoods: 2'));
  assert.deepEqual(states.forgetPreview.mentionInitiative, [{ kind: 'note', id: 'note-1', text: 'MOCK 随笔 海边' }]);
  // A preview of an Authority before these fields shows none of the lines.
  states.forgetPreview = { entityId: 'entity:test', memoryEpoch: 0, revision: 4, ids: ['m1'], expandedIds: ['m1'], sourceObservationIds: [] };
  assert.ok(!squeezed(h.textOf(h.dialog())).includes('selfPanel.'));
});

test('her moods and notes (essays on the memory page) are removed by a forget, one at a time through its preview; one without an ID (an older Authority) has none; older ones come a page at a time', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory', memoryTab: 'essays', memory: { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, diaries: [], items: [] } };
  const wake = { wake: { enabled: true, count: 6, from: '09:00', to: '23:00', maxCount: 12 }, reach: { enabled: false, recentMinutes: 30, fuses: {}, people: [] }, fuse: null, nextAt: null, lastWakeAt: AT, out: null, wokeToday: 0, log: [],
    moods: [{ id: 'mood-1', text: 'MOCK 心情 安静', at: AT, wakeId: 'w-1', cardId: 'card:default' }, { text: 'MOCK 心情 旧的', at: AT - 5, wakeId: 'w-0', cardId: 'card:default' }], notes: [{ id: 'note-1', text: 'MOCK 随笔 窗外', at: AT, wakeId: 'w-1', cardId: 'card:default' }],
    more: { moods: true, notes: false, log: false } };
  const older = { ...wake, moods: [{ id: 'mood-0', text: 'MOCK 心情 更早的', at: AT - 60000, wakeId: 'w-00', cardId: 'card:default' }], notes: [], more: { moods: false, notes: false, log: false } };
  states.wake = wake;
  const h = await harness(states, (path, payload) => path === '/memory/forget-preview' ? { entityId: 'entity:test', memoryEpoch: 0, revision: 4, ids: payload.ids, expandedIds: payload.ids, sourceObservationIds: [], initiative: { wakeIds: [], moodIds: [], noteIds: payload.ids, reasons: 0, requestIds: [] }, mentionInitiative: [] }
    : path.startsWith('/initiative?') ? older : wake);
  const card = () => h.section(h.render(), 'memoryPage.tab.essays');
  assert.equal(h.nodes(card()).filter(node => node.type === 'button' && node.children.includes('memoryForgetPreview')).length, 2);
  assert.ok(!h.nodes(card()).some(node => node.type === 'button' && node.children.includes('selfPanel.delete')));
  await h.press(card(), 'memoryForgetPreview', 1);
  assert.deepEqual(h.calls, [['POST', '/memory/forget-preview', { entityId: 'entity:test', ids: ['note-1'] }]]);
  assert.ok(squeezed(h.textOf(h.dialog())).includes('memoryForgetConfirm'));
  states.forgetPreview = null;
  // The older page: asked for before the oldest mood shown (only moods go on), and added below.
  h.calls.length = 0;
  await h.press(card(), 'memoryPage.olderEssays');
  assert.deepEqual(h.calls, [['GET', `/initiative?before=${AT - 5}`, undefined]]);
  assert.ok(squeezed(h.textOf(card())).includes('MOCK 心情 更早的'));
  assert.ok(!h.nodes(card()).some(node => node.type === 'button' && node.children.includes('memoryPage.olderEssays')));
});

test('strings of her page exist in both locales, for every kind, source, state and reason code Authority can produce', async () => {
  const view = await readFile(new URL('./view.js', import.meta.url), 'utf8');
  const keys = [...new Set([...view.matchAll(/'(selfPanel\.[A-Za-z.]+)'/g)].map(match => match[1]).filter(key => !key.endsWith('.')))];
  const codes = ['written', 'empty', 'too_long', 'sensitive', 'unsafe_text', 'source', 'no_new_material', 'not_live', 'doc_not_own', 'doc_locked', 'doc_not_recurring', 'doc_same', 'doc_too_much'];
  const wanted = [...keys, 'memoryPanel.machine.reflection', ...['wonder', 'want', 'view'].map(kind => `selfPanel.kind.${kind}`), ...['chat', 'diary', 'video', 'web', 'workshop', 'self'].map(source => `selfPanel.source.${source}`), ...['active', 'open', 'done', 'faded'].map(state => `selfPanel.state.${state}`),
    ...['record', 'item', 'doc'].flatMap(type => [`selfPanel.confirm.${type}`, `selfPanel.confirmWarning.${type}`]), ...['own', 'person', 'mixed'].map(origin => `selfPanel.origin.${origin}`), ...['source', 'origin', 'refreshed', 'freshened'].map(key => `selfPanel.columns.${key}`), ...codes.map(code => `selfPanel.rejected.${code}`)];
  assert.ok(keys.length > 20);
  for (const locale of ['zh', 'en']) {
    const dictionary = JSON.parse(await readFile(new URL(`./locale/${locale}.json`, import.meta.url), 'utf8')), flat = {};
    const walk = (value, prefix) => { for (const [key, entry] of Object.entries(value)) { const path = prefix ? `${prefix}.${key}` : key; if (typeof entry === 'string') flat[path] = entry; else walk(entry, path); } };
    walk(dictionary, '');
    for (const key of wanted) assert.equal(typeof flat[key], 'string', `${locale} ${key}`);
  }
});

test('what she read on her own: listed on her card with the host and what was kept, never a link; the wake log counts her searches and reads', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  states.memoryTab = 'selfDoc';
  states.selfView = reflection({ activities: [{ id: 'a2', at: AT, kind: 'web', host: 'example.com', title: 'MOCK 海的颜色', excerpt: 'MOCK 海为什么是蓝的', status: 'done', cardId: 'card:default' }, { id: 'a1', at: AT - 3600000, kind: 'web', host: 'example.org', title: '', excerpt: '', status: 'started', cardId: 'card:default' }] });
  const h = await harness(states, () => null);
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8'))), t = key => zh[key] || key;
  const tables = h.nodes(h.section(h.render(t), zh['selfPanel.title'])).filter(node => node.type === 'table'), rows = tables.at(-1).children[1].children.map(row => row.children.slice(1).map(cell => squeezed(h.textOf(cell))));
  assert.deepEqual(rows, [['example.com', 'MOCK 海的颜色 MOCK 海为什么是蓝的', '读完', '删除'], ['example.org', '没有留下内容', '没有回报读完', '删除']]);
  // A video she chose herself: named as one, with how it ended.
  const seen = states.selfView;
  states.selfView = reflection({ activities: [['done'], ['started'], ['failed', 'unavailable']].map(([status, code], n) => ({ id: 'v' + n, at: AT, kind: 'video', host: null, title: 'MOCK 视频', excerpt: '', status, ...(code ? { code } : {}), cardId: 'card:default' })) });
  assert.deepEqual(h.nodes(h.section(h.render(t), zh['selfPanel.title'])).filter(node => node.type === 'table').at(-1).children[1].children.map(row => [row.children[1], row.children[3]].map(cell => squeezed(h.textOf(cell)))), [['视频', '看完'], ['视频', '正在看'], ['视频', '没看成 视频打不开（可能已删除）']]);
  states.selfView = seen;
  assert.doesNotMatch(JSON.stringify(h.render()), /https?:/);
  assert.equal(validReflection(reflection({ activities: [{ id: 'a1', at: 'x', status: 'done' }] })), false);
  // An Authority before this sends no list: no heading at all; an empty list says so.
  states.selfView = reflection();
  assert.ok(!squeezed(h.textOf(h.section(h.render(), 'selfPanel.title'))).includes('selfPanel.activities'));
  states.selfView = reflection({ activities: [] });
  assert.ok(squeezed(h.textOf(h.section(h.render(), 'selfPanel.title'))).includes('selfPanel.activities selfPanel.noActivities'));
  // The wake log (on the initiative page).
  states.tab = 'initiative';
  states.wake = { wake: { enabled: true, count: 6, from: '09:00', to: '23:00', maxCount: 12 }, reach: { enabled: false, recentMinutes: 30, fuses: {}, people: [] }, fuse: null, nextAt: null, lastWakeAt: AT, out: null, wokeToday: 1, moods: [], notes: [],
    log: [{ id: 'w-1', type: 'wake', at: AT, endedAt: AT + 4000, reason: 'schedule', outcome: 'done', counts: { cards: 0, excluded: {} }, did: { search: 2, read: 1, activityRefused: 1, mood: 'accepted', rested: false }, reach: [], fuses: [] }] };
  assert.ok(squeezed(h.textOf(h.section(h.render(t), zh['wake.log']))).includes('写了心情、查了 2、读了 1、查、读或看被拒 1'));
  for (const locale of ['zh', 'en']) {
    const flat = h.flattenDictionary(JSON.parse(await readFile(new URL(`./locale/${locale}.json`, import.meta.url), 'utf8')));
    for (const key of ['wake.did.search', 'wake.did.read', 'wake.did.activityRefused', 'selfPanel.activities', 'selfPanel.noActivities', 'selfPanel.nothingKept', 'selfPanel.activityStatus.started', 'selfPanel.activityStatus.done', ...['time', 'host', 'kept', 'status'].map(key => `selfPanel.activityColumns.${key}`)]) assert.equal(typeof flat[key], 'string', `${locale} ${key}`);
  }
});

test('a page she read can be deleted from her card after a confirmation, with what was made from it; cancel sends nothing, and it is not a forget', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory' };
  const activities = [{ id: 'act-1', at: AT, kind: 'web', host: 'example.com', title: 'MOCK 海的颜色', excerpt: 'MOCK 摘录', status: 'done', cardId: 'card:default' }, { id: 'act-2', at: AT - 5, kind: 'web', host: 'example.org', title: '', excerpt: '', status: 'started', cardId: 'card:default' }];
  let view = reflection({ activities });
  states.memoryTab = 'selfDoc';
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
  assert.deepEqual([h.dialog(), states.selfView.activities.map(row => row.id), states.selfView.cards[0].items.length, states.notice], [undefined, ['act-2'], 2, 'saved']);
  assert.ok(!h.calls.some(([, path]) => path.startsWith('/memory/forget') || path === '/world/pause'), 'not a forget');
  // A page whose read was never reported done is named by its host alone.
  h.press(card(), 'selfPanel.delete', 2);
  assert.ok(JSON.stringify(h.dialog()).includes('"example.org"'));
  h.press(h.dialog(), 'cardsPanel.cancel');
});

test('what she read on her own comes a page at a time: "older" asks for the page before the oldest shown and adds it below', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'memory', memoryTab: 'selfDoc' };
  const row = (id, at, title) => ({ id, at, kind: 'web', host: 'example.com', title, excerpt: '', status: 'done', cardId: 'card:default' });
  const h = await harness(states, path => path === '/self/reflection' ? reflection({ activities: [row('act-2', AT, 'MOCK 新的一页')], activitiesMore: true }) : reflection({ activities: [row('act-1', AT - 5, 'MOCK 旧的一页')], activitiesMore: false }));
  await h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.read');
  h.calls.length = 0;
  await h.press(h.section(h.render(), 'selfPanel.title'), 'selfPanel.olderActivities');
  assert.deepEqual(h.calls, [['GET', `/self/reflection?before=${AT}`, undefined]]);
  const shown = squeezed(h.textOf(h.section(h.render(), 'selfPanel.title')));
  assert.ok(shown.includes('MOCK 新的一页') && shown.includes('MOCK 旧的一页'));
  assert.ok(!h.nodes(h.section(h.render(), 'selfPanel.title')).some(node => node.type === 'button' && node.children.includes('selfPanel.olderActivities')));
  assert.equal(validReflection(reflection({ activities: [], activitiesMore: 'yes' })), false);
});
