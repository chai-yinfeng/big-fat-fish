import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mountConsole } from './test-harness.mjs';

// The three areas (system status; the core Authority owns; capabilities and channels), the overview's connectivity
// card and the folded parameter panel. Synthetic data only.
const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const spend = { day: '2026-12-06', timezone: 'Asia/Shanghai', spentYuan: 1.2, reservedYuan: 0, capYuan: 5, percent: 24, tier: 'normal', byTier: { conversation: 1.2 }, calls: 3, unreportedUsage: 0, window: 'peak', pricing: 'file' };
const world = { world: { paused: false, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 3, notes: 1, experiences: 2, pending: 4, memory: { facts: 7, digests: 5, essays: 4, diary: 3, selfDoc: 1, selfNotes: 2 } },
  channels: [{ id: 'qq', name: 'QQ', enabled: true, boundStreams: 2, status: 'ready' }, { id: 'wechat', name: '微信', enabled: true, boundStreams: 0, status: 'waiting_login' }], bindings: [],
  model: { provider: 'deepseek', model: 'deepseek-flash', configured: true, status: 'verified' }, spend, conversation: { chatThinking: false, zestMessages: 10 } };
const wake = { wake: { enabled: true, count: 6, ownCount: 4, from: '09:00', to: '23:00', maxCount: 12, activityPerDay: 50, videosPerDay: 12 }, sleep: { sleepAt: '01:00', wakeAt: '07:00', asleep: false, night: null }, reach: { enabled: true, recentMinutes: 30, fuses: { per_day: 20 }, perWake: 1, people: [] }, followup: { enabled: false, today: 0 },
  fuse: null, nextAt: null, lastWakeAt: null, out: null, wokeToday: 0, moods: [], notes: [], log: [] };
const consolidation = { entityId: 'entity:test', day: '2026-12-06', calls: 3, limits: { perDay: 200, perStreamPerDay: 2 }, paused: null, streams: [], staleDigestIds: [] };
const settled = () => new Promise(resolve => setTimeout(resolve, 5));
async function harness(preset, respond = () => null) {
  const calls = [];
  const storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} };
  const h = await mountConsole({ window: { location, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => { const path = url.slice(url.indexOf('3082') + 4), payload = options.body && JSON.parse(options.body); calls.push([options.method, path, payload]); return { ok: true, status: 200, json: async () => ({ ok: true, value: respond(path, payload) }) }; } },
  { state: { token: 'operator-test', input: '', data: world, draft: {}, ...preset } });
  return { ...h, calls };
}

test('navigation: three labelled groups of pages in order, every page reachable by button and shortcut; the crumb names area and page', async () => {
  const h = await harness({ tab: 'overview', draft: { name: 'MOCK', examples: [] } });
  const nav = h.nodes(h.render()).find(node => node.type === 'nav');
  const groups = h.nodes(nav).filter(node => node.props.role === 'group');
  assert.deepEqual(groups.map(group => group.props['aria-labelledby']), ['bff-area-status', 'bff-area-core', 'bff-area-abilities']);
  const pages = groups.map(group => {
    const heading = h.nodes(group).find(node => node.props.id === group.props['aria-labelledby']);
    return [h.textOf(heading), h.nodes(group).filter(node => node.type === 'button').map(node => node.children.find(child => typeof child === 'string'))];
  });
  assert.deepEqual(pages, [
    ['areas.status', ['page.overview', 'page.quota', 'page.background']],
    ['areas.core', ['page.persona', 'page.people', 'page.memory', 'page.written', 'page.initiative']],
    ['areas.abilities', ['page.runtime', 'page.channels']]]);
  // Real buttons (Tab reaches each), the current one marked; the open proposals counted on the memory page.
  assert.ok(h.nodes(nav).filter(node => node.type === 'button').every(node => node.props.type === 'button'));
  assert.deepEqual(h.nodes(nav).filter(node => node.props['aria-current'] === 'page').map(node => node.children.find(child => typeof child === 'string')), ['page.overview']);
  const counted = h.nodes(nav).find(node => node.props.className === 'bff-nav-count');
  assert.equal(h.textOf(counted), '4');
  assert.ok(h.nodes(nav).find(node => node.type === 'button' && node.children.includes('page.memory')).children.includes(counted));
  // Each page renders under its own heading, with the area in the crumb.
  for (const [area, ids] of pages) for (const label of ids) {
    h.press(label);
    const tree = h.render();
    assert.equal(h.textOf(h.nodes(tree).find(node => node.props.id === 'bff-page-title')), label);
    assert.equal(h.textOf(h.nodes(tree).find(node => node.props.className === 'bff-crumb')).replace(/\s+/g, ''), `${area}${label}`);
  }
  // G + letter: one letter a page.
  const keys = (await readFile(new URL('./view.js', import.meta.url), 'utf8')).match(/key: '([A-Z])' \}/g);
  assert.equal(new Set(keys).size, 10);
});

test('overview: the world, connectivity (the model and each channel as their bridge reports it), spend, the folded parameters; the counts are on the memory page', async () => {
  const h = await harness({ tab: 'overview' });
  const titles = h.nodes(h.render()).filter(node => node.type === 'h2').map(node => h.textOf(node));
  assert.deepEqual(titles.slice(0, 3), ['title', 'connectivity.title', 'spend.title']);
  const card = h.nodes(h.render()).find(node => node.type === 'section' && h.textOf(node).startsWith('connectivity.title'));
  const rows = h.nodes(card).filter(node => node.props.className === 'bff-list-row').map(row => h.textOf(row));
  assert.deepEqual(rows.map(row => row.replace(/\s+/g, '')), ['modelmodelStatus.verified', 'QQqqChannelStatus.readyenabled·boundStreams:2', '微信qqChannelStatus.waiting_loginenabled·boundStreams:0']);
  // "Manage" goes to the channels page.
  h.buttons('shell.manage', card)[0].props.onClick();
  assert.equal(h.state.tab, 'channels');
  h.state.tab = 'overview';
  assert.ok(!h.nodes(h.render()).some(node => node.props.className === 'bff-card bff-stat'));
  h.state.tab = 'memory';
  // One count per category of the page, named like its tab.
  const stats = () => h.nodes(h.render()).filter(node => node.props.className === 'bff-card bff-stat').map(node => h.textOf(node).replace(/\s+/g, ''));
  assert.deepEqual(stats(), ['facts7', 'digests5', 'essays4', 'diary3', 'selfDoc1', 'selfNotes2'].map(item => `memoryPage.tab.${item}`));
  // An older Authority sends no such counts: a dash, not the old names.
  h.state.data = { ...world, counts: { facts: 3, notes: 1, experiences: 2, pending: 4 } };
  assert.deepEqual(stats(), ['facts', 'digests', 'essays', 'diary', 'selfDoc', 'selfNotes'].map(item => `memoryPage.tab.${item}—`));
});

test('the parameter panel: folded, one row a parameter with its noun, value and one sentence; each saves through the route its card uses and reads again', async () => {
  let current = structuredClone(wake);
  const h = await harness({ tab: 'overview' }, (path, payload) => {
    if (path === '/initiative/settings') { if (payload.reach?.recentMinutes !== undefined) current.reach.recentMinutes = payload.reach.recentMinutes; if (payload.reach?.fuses) Object.assign(current.reach.fuses, payload.reach.fuses); return {}; }
    return path === '/initiative' ? current : path === '/world' ? world : path === '/memory/consolidation' ? consolidation : {};
  });
  const panel = () => h.nodes(h.render()).find(node => node.type === 'details' && node.props.className === 'bff-card bff-fold');
  assert.equal(panel().props.open, undefined, 'folded by default');
  const fixed = ['reachPerWake', 'activityPerDay', 'videosPerDay', 'consolidationPerDay', 'consolidationPerStream'];
  const ids = ['dailyCap', 'chatThinking', 'wake', 'wakeCount', 'wakeOwnCount', 'wakeWindow', 'reach', 'recentMinutes', 'fuse_per_day', 'zestMessages', 'followup', 'sleepWindow', ...fixed];
  const rows = () => h.nodes(panel()).filter(node => node.props.className === 'bff-param');
  assert.deepEqual(rows().map(row => h.textOf(h.nodes(row).find(node => node.type === 'strong'))), ids.map(id => `params.${id}.label`));
  assert.ok(rows().every((row, index) => h.textOf(row).includes(`params.${ids[index]}.hint`)));
  // Every label and sentence in both locales.
  for (const locale of ['zh', 'en']) {
    const { params } = JSON.parse(await readFile(new URL(`./locale/${locale}.json`, import.meta.url), 'utf8'));
    for (const id of ids) assert.ok(params[id].label && params[id].hint, `${locale} ${id}`);
  }
  // Before her wake-up settings are read, their rows show no value and cannot be changed; opening the panel reads them once.
  const field = name => h.nodes(panel()).find(node => node.type === 'input' && node.props.name === `param-${name}`);
  assert.equal(field('recentMinutes').props.disabled, true);
  assert.ok(h.textOf(rows()[0]).includes('¥5') && field('chatThinking').props.checked === false);
  // The lively-chat threshold comes with the world read: shown and changeable before the panel reads anything.
  assert.ok(h.textOf(rows()[9]).includes('10') && field('zestMessages').props.disabled === false);
  panel().props.onToggle({ currentTarget: { open: true } }); await settled();
  assert.deepEqual(h.calls.splice(0), [['GET', '/initiative', undefined], ['GET', '/memory/consolidation', undefined]]);
  assert.ok(h.textOf(rows()[3]).includes('6') && h.textOf(rows()[4]).includes('4') && h.textOf(rows()[5]).includes('09:00–23:00') && h.textOf(rows()[7]).includes('30 wake.minutes') && h.textOf(rows()[8]).includes('20'));
  // The fixed ones: their value, marked read-only, nothing to type into or save.
  const shown = rows().slice(-fixed.length);
  assert.deepEqual(shown.map(row => h.textOf(h.nodes(row).find(node => node.props.className === 'bff-mono'))), ['1', '50', '12', '200', '2']);
  assert.ok(shown.every(row => h.textOf(row).includes('params.readonly') && !h.nodes(row).some(node => ['input', 'button', 'form'].includes(node.type))));
  // Opened again: nothing is read twice.
  panel().props.onToggle({ currentTarget: { open: true } }); await settled();
  assert.deepEqual(h.calls, []);
  // Change one value and change it back: each a POST of that field alone, then the page read again.
  const save = async (name, value) => { field(name).props.onChange({ target: { value } }); h.nodes(rows().find(row => h.nodes(row).some(node => node.props.name === `param-${name}`))).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} }); await settled(); };
  await save('recentMinutes', '45');
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { reach: { recentMinutes: 45 } }], ['GET', '/initiative', undefined]]);
  assert.ok(h.textOf(rows()[7]).includes('45 wake.minutes') && h.state.notice === 'saved' && field('recentMinutes').props.value === '');
  await save('recentMinutes', '30');
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { reach: { recentMinutes: 30 } }], ['GET', '/initiative', undefined]]);
  await save('fuse_per_day', '5');
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { reach: { fuses: { per_day: 5 } } }], ['GET', '/initiative', undefined]]);
  assert.ok(h.textOf(rows()[8]).includes('5'));
  // Out of range or not a time: refused before anything is sent.
  for (const [name, value, code] of [['recentMinutes', '2000', 'errors.invalid_param'], ['fuse_per_day', '0', 'errors.invalid_param'], ['fuse_per_day', '1.5', 'errors.invalid_param'], ['wakeWindow', '25:00-26:00', 'errors.invalid_wake'], ['wakeWindow', '22:00-21:00', 'errors.invalid_wake'], ['wakeCount', '13', 'errors.invalid_param'], ['wakeOwnCount', '7', 'errors.invalid_param'], ['wakeOwnCount', '-1', 'errors.invalid_param'], ['dailyCap', '0', 'errors.invalid_spend_settings']]) {
    await save(name, value);
    assert.deepEqual([h.calls.length, h.state.error], [0, code], `${name} ${value}`);
  }
  await save('wakeCount', '4');
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { wake: { count: 4 } }], ['GET', '/initiative', undefined]]);
  await save('wakeOwnCount', '0');
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { wake: { ownCount: 0 } }], ['GET', '/initiative', undefined]]);
  await save('wakeWindow', '10:00 - 22:30');
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { wake: { from: '10:00', to: '22:30' } }], ['GET', '/initiative', undefined]]);
  // Her night: bed time first; it may run past midnight (Authority checks the hours between).
  assert.ok(h.textOf(rows()[11]).includes('01:00–07:00'));
  await save('sleepWindow', '23:30-07:30');
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { wake: { sleepAt: '23:30', wakeAt: '07:30' } }], ['GET', '/initiative', undefined]]);
  for (const value of ['1:00-7:00', '07:00-07:00', '01:00']) { await save('sleepWindow', value); assert.deepEqual([h.calls.length, h.state.error], [0, 'errors.invalid_wake'], value); }
  await save('zestMessages', '4');
  assert.deepEqual(h.calls.splice(0), [['POST', '/conversation/settings', { zestMessages: 4 }], ['GET', '/world', undefined]]);
  for (const value of ['0', '201', '2.5']) { await save('zestMessages', value); assert.deepEqual([h.calls.length, h.state.error], [0, 'errors.invalid_param'], value); }
  await save('dailyCap', '2.5');
  assert.deepEqual(h.calls.splice(0), [['POST', '/spend/settings', { dailyCapYuan: 2.5 }], ['GET', '/world', undefined]]);
  // The switches.
  field('chatThinking').props.onChange({ target: { checked: true } }); await settled();
  assert.deepEqual(h.calls.splice(0), [['POST', '/conversation/settings', { chatThinking: true }], ['GET', '/world', undefined]]);
  field('reach').props.onChange({ target: { checked: false } }); await settled();
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { reach: { enabled: false } }], ['GET', '/initiative', undefined]]);
  field('wake').props.onChange({ target: { checked: false } }); await settled();
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { wake: { enabled: false } }], ['GET', '/initiative', undefined]]);
  // Keeping a lively chat going: off by default, its own switch.
  assert.equal(field('followup').props.checked, false);
  field('followup').props.onChange({ target: { checked: true } }); await settled();
  assert.deepEqual(h.calls.splice(0), [['POST', '/initiative/settings', { followup: { enabled: true } }], ['GET', '/initiative', undefined]]);
});

test('a digest\'s feeling names the persona card it belongs to: by its name when the card library was read, else by its ID', async () => {
  const digest = { id: 'd1', revision: 3, type: 'experiences', kind: 'digest', status: 'active', visibility: 'private', summary: 'MOCK-摘要', feeling: 'MOCK-感受', cardId: 'card:mock-2', personLabel: 'p-aaaaaa', source: { channel: 'qq', machine: 'digest' } };
  const memory = { entityId: 'entity:test', memoryEpoch: 0, more: false, people: [], unowned: 0, diaries: [], items: [digest, { ...digest, id: 'd0', revision: 2, cardId: undefined, feeling: 'MOCK-旧感受' }] };
  const h = await harness({ tab: 'memory', memoryTab: 'digests', memory });
  const pane = () => JSON.stringify(h.nodes(h.render()).find(node => node.type === 'article'));
  assert.ok(pane().includes('memoryPanel.feelingCard: card:mock-2') && pane().includes('memoryPanel.feelingNote'));
  h.state.cards = { cards: [{ id: 'card:mock-2', title: 'MOCK 第二张卡' }] };
  assert.ok(pane().includes('memoryPanel.feelingCard: MOCK 第二张卡'));
  // One written before feelings carried a card is the default card's.
  h.state.memoryPick = 'd0';
  assert.ok(pane().includes('memoryPanel.feelingCard: card:default') && pane().includes('MOCK-旧感受'));
  assert.deepEqual(h.calls, [], 'the names come from what was already read');
});
