import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole, fakeReact } from './test-harness.mjs';
import { operatorRequest, validWake } from './operator-client.js';
import DICTIONARIES from './dictionaries.js';

const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const world = { world: { paused: false, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 0, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: true, status: 'configured' }, spend: null };
const AT = 1794000000000;
const entry = (id, extra = {}) => ({ id, type: 'wake', at: AT, endedAt: AT + 4000, reason: 'schedule', outcome: 'done', counts: { cards: 2, excluded: { switch: 1, recent: 1 }, diary: true, mood: true }, did: { rested: true }, reach: [], fuses: [], ...extra });
// An entry as the release before this one logged it: a tier and a pick worked through, no `reach`.
const older = { id: 'w-old', type: 'wake', at: AT - 5, endedAt: AT, reason: 'intent_due', outcome: 'done', counts: { wokeToday: 1, sinceLastMs: null, reachedToday: 0, intentPeople: 1, chattedPeople: 2 }, did: { outreach: 'yes', rested: false }, tier: 'yes', selection: { tier: 'yes', dryRun: true, candidates: [], excluded: [], noneWeight: 1, total: 1, chance: null, random: 0.5, result: 'none' }, second: null, fuses: [] };
const people = [{ person: 'p-0a1b2c', owner: true, enabled: true, lastAt: AT - 3600000, reachedAt: AT - 7200000, unanswered: 0, reached7: 1, openIntents: 0 }, { person: 'p-3d4e5f', owner: false, enabled: false, lastAt: AT - 86400000, reachedAt: null, unanswered: 0, reached7: 0, openIntents: 2 }];
const view = (extra = {}) => ({ wake: { enabled: true, count: 6, from: '09:00', to: '23:00', maxCount: 12 }, reach: { enabled: true, recentMinutes: 30, fuses: { per_day: 20 }, people }, fuse: null,
  nextAt: AT + 10800000, lastWakeAt: AT, out: null, wokeToday: 2,
  moods: [{ text: 'MOCK 有点想出去走走', at: AT, wakeId: 'w-2', cardId: 'card:default' }], notes: [{ text: 'MOCK 随笔：窗外在下雨', at: AT, wakeId: 'w-2', cardId: 'card:default' }],
  log: [entry('w-3', { did: { mood: 'accepted', reach: 2, rested: false }, reach: [{ person: 'p-0a1b2c', owner: true, check: 'accepted', reason: 'MOCK 想问问近况', initiationId: 'i-1', outcome: 'sent' }, { person: 'p-3d4e5f', check: 'rejected:sensitive:health' }] }),
    entry('w-2', { reason: 'manual', did: { note: 'rejected:sensitive', reach: 2, rested: false }, reach: [{ person: 'p-3d4e5f', check: 'accepted', reason: 'MOCK 另一个人提到的事', initiationId: 'i-2', outcome: null }, { person: null, check: 'rejected:not_candidate' }], fuses: ['fuse:per_hour'] }),
    entry('w-1b', { did: { reach: 1, rested: false }, reach: [{ person: 'p-3d4e5f', check: 'accepted', reason: 'MOCK 想聊聊', initiationId: 'i-3', outcome: 'dropped:person_spoke' }] }),
    entry('w-1'), entry('w-0', { outcome: 'deferred:budget', did: { rested: false } }), older, { type: 'skip', day: '2026-11-07', at: AT - 10, counts: { quiet_hours: 2, 'fuse:per_hour': 1 } }], ...extra });

function harness(states, responses) {
  const calls = [];
  const { React, rendered } = fakeReact(states);
  const storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} };
  return loadConsole({ window: { location, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout,
    fetch: async (url, options) => { calls.push({ url: url.slice(url.indexOf('3082') + 4), method: options.method, payload: options.body && JSON.parse(options.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, value: responses(url, options) }) }; } })
    .then(loaded => {
      const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React);
      const render = (t = key => key) => rendered(() => component({ t }));
      const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
      const textOf = node => typeof node === 'boolean' || node == null ? '' : typeof node !== 'object' ? String(node) : node.children.map(textOf).join(' ');
      return { render, nodes, calls, textOf, flattenDictionary };
    });
}
const settled = () => new Promise(resolve => setTimeout(resolve, 5));
const card = (h, tree, title = 'wake.title') => h.nodes(tree).find(node => node.type === 'section' && node.props.className === 'bff-card' && h.nodes(node).some(part => part.type === 'h2' && h.textOf(part).includes(title)));
const squeezed = text => text.replace(/\s+/g, ' ').trim();

test('wake paths: the page is a GET, the switches and "wake now" are POSTs; the listing is checked before it is shown', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => { seen.push(`${options.method} ${url.slice(url.indexOf('3082') + 4)} ${options.body ?? ''}`.trim()); return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }; };
  await operatorRequest({ location, token: 'operator-test', path: '/initiative', fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/initiative/wake', payload: {}, fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/initiative/settings', payload: { wake: { enabled: true } }, fetchImpl });
  assert.deepEqual(seen, ['GET /initiative', 'POST /initiative/wake {}', 'POST /initiative/settings {"wake":{"enabled":true}}']);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/initiative', payload: {}, fetchImpl }), /operator_get_required/);
  for (const path of ['/initiative/wake', '/initiative/settings']) await assert.rejects(operatorRequest({ location, token: 'operator-test', path, fetchImpl }), /operator_post_required/);
  assert.equal(validWake(view()), true);
  assert.equal(validWake(view({ fuse: { name: 'per_hour', at: AT } })), true);
  const bad = [null, {}, { ...view(), wake: { enabled: 'yes', count: 6, from: '09:00', to: '23:00' } }, { ...view(), wake: { enabled: true, perDay: 8 } }, { ...view(), wake: { enabled: true, times: ['10:00'] } }, { ...view(), wake: { enabled: true, count: 6, from: '9', to: '23:00' } }, { ...view(), reach: undefined }, { ...view(), reach: { enabled: true, people: [{ person: 'person:qq:1', enabled: true }] } },
    { ...view(), reach: { enabled: true, people: [{ person: 'p-0a1b2c' }] } }, { ...view(), fuse: {} }, { ...view(), moods: [{ text: 3, at: AT }] }, { ...view(), notes: null }, { ...view(), log: [{ type: 'other', at: AT }] }, { ...view(), log: [{ type: 'wake' }] }];
  for (const value of bad) assert.equal(validWake(value), false, JSON.stringify(value)?.slice(0, 120));
});

test('the initiative page: waking (switch, count and window), its log with whom she named and what became of it, reaching out (switch, fuses, each person\'s switch), then the try-once list; her moods and notes are essays on the memory page', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'initiative' };
  states.wake = view();
  const h = await harness(states, () => null);
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  const tree = h.render(), titles = h.nodes(tree).filter(node => node.type === 'h2').map(node => h.textOf(node));
  assert.deepEqual(titles, ['wake.title', 'wake.log', 'wake.inbox.title', 'wake.reachTitle', 'initiative.title']);
  const read = key => card(h, h.render(key => zh[key] || key), zh[key]);
  const section = read('wake.title'), shown = squeezed(h.textOf(section));
  for (const part of ['定时醒来：已开启', '今天已醒 2', '每天醒来次数 6', '醒来时间窗 09:00–23:00']) assert.ok(shown.includes(part), part);
  const reach = read('wake.reachTitle'), reachShown = squeezed(h.textOf(reach));
  for (const part of ['主动找人：已开启', '保险', '每天找人次数 20']) assert.ok(reachShown.includes(part), part);
  // One fuse only: none of the three an earlier release had.
  for (const part of ['每人每日保险', '每人每周保险', '每小时保险']) assert.ok(!reachShown.includes(part), part);
  const cells = table => table.children[1].children.map(row => row.children.map(cell => squeezed(h.textOf(cell))));
  const people = h.nodes(reach).find(node => node.type === 'table');
  // Each person: the label, the switch, counts.
  assert.deepEqual(cells(people).map(row => [row[0], ...row.slice(4)]), [['p-0a1b2c （主人）', '0', '1', '0'], ['p-3d4e5f', '0', '0', '2']]);
  assert.deepEqual(h.nodes(people).filter(node => node.type === 'input').map(node => node.props.checked), [true, false]);
  // The log: cards given, what she did, and for each person she named the check, her reason and the outcome.
  assert.deepEqual(cells(h.nodes(read('wake.log')).find(node => node.type === 'table')).map(row => row.slice(1)), [
    ['到点', '2（没出卡： 开关关着 ×1、刚聊过 ×1）', '写了心情、点名人数 2', 'p-0a1b2c （主人） ： 通过 → 已发出 · 理由“MOCK 想问问近况” p-3d4e5f ： 没通过（理由涉及健康）'],
    ['主人点了“现在醒一次”', '2（没出卡： 开关关着 ×1、刚聊过 ×1）', '写了随笔（被拒收）、点名人数 2', 'p-3d4e5f ： 通过 → 等待发出 · 理由“MOCK 另一个人提到的事” ? ： 没通过（不是这次小卡上的人）'],
    ['到点', '2（没出卡： 开关关着 ×1、刚聊过 ×1）', '点名人数 1', 'p-3d4e5f ： 通过 → 没有发出（作废（对方先说话了）） · 理由“MOCK 想聊聊”'],
    ['到点', '2（没出卡： 开关关着 ×1、刚聊过 ×1）', '休息', '没有点名任何人'],
    ['到点', '2（没出卡： 开关关着 ×1、刚聊过 ×1）', '推迟（花费到了每日花费上限（当天不再醒））', '没有点名任何人'],
    ['有打算到期（旧版本）', '—', '—', '旧版本记录（当时只演算、不发送）'],
    ['没醒成或保险命中: 安静时段 ×2、保险：全局每小时次数（旧版本） ×1'],
  ]);
  // Her own time is told apart: no cards to count, and why somebody she named all the same was refused.
  states.wake = view({ log: [entry('w-own', { ownTime: true, counts: { cards: 0, excluded: {}, diary: false, mood: true, reads: 1 }, did: { note: 'accepted', reach: 1, rested: false }, reach: [{ person: 'p-3d4e5f', check: 'rejected:own_time' }] })] });
  assert.equal(validWake(states.wake), true);
  assert.deepEqual(cells(h.nodes(read('wake.log')).find(node => node.type === 'table')).map(row => row.slice(1)), [['到点 · 自己的时间', '—', '写了随笔、点名人数 1', 'p-3d4e5f ： 没通过（这次是她自己的时间，不找人）']]);
  states.wake = view();
  // Each person's inbox: an Authority before it sends none (unavailable); empty; then what waits and the rule it waits on.
  assert.ok(squeezed(h.textOf(read('wake.inbox.title'))).includes(zh['wake.unavailable']));
  states.wake = view({ inbox: [] });
  assert.ok(squeezed(h.textOf(read('wake.inbox.title'))).includes('现在谁的收件箱都是空的。'));
  states.wake = view({ inbox: [
    { person: 'p-0a1b2c', owner: true, items: [{ id: 'i-9', kind: 'proactive', source: 'reach', status: 'issued', rule: 'out', createdAt: AT, expiresAt: AT + 900000 }, { id: 'i-10', kind: 'completion', source: 'job', status: 'issued', rule: 'out', createdAt: AT, expiresAt: AT + 300000, mergedInto: 'i-9' }] },
    { person: 'p-3d4e5f', owner: false, items: [{ id: 'job:x', kind: 'completion', source: 'job', status: 'ready', rule: 'carry_only', createdAt: AT, expiresAt: AT + 7200000 }, { id: 'i-11', kind: 'proactive', source: 'reach', status: 'waiting', rule: 'channel_busy', createdAt: AT, expiresAt: AT + 900000 }] },
  ] });
  assert.deepEqual(cells(h.nodes(read('wake.inbox.title')).find(node => node.type === 'table')).map(row => row.slice(0, 4)), [
    ['p-0a1b2c （主人）', '她醒来时点名想找', '正在进行', '已交给桥，等结果'],
    ['p-0a1b2c （主人）', '后台任务做完了 （并在同一回合里）', '正在进行', '已交给桥，等结果'],
    ['p-3d4e5f', '后台任务做完了', '做完了、还没告诉', '超过 2 小时，只随对方下一句话带上'],
    ['p-3d4e5f', '她醒来时点名想找', '等着交给桥', '这个渠道正在进行别的主动回合'],
  ]);
  assert.equal(validWake(states.wake), true);
  assert.equal(validWake(view({ inbox: [{ person: 'person:owner', items: [] }] })), false);
  // Nothing of a person beyond opaque labels: no account-like number, no conversation ID.
  assert.doesNotMatch(squeezed(h.textOf(h.render())), /\d{7,}|private:|person:/);
  // A fuse hit today is said at the top; one an earlier release hit earlier today keeps its name, marked as such.
  states.wake = view({ fuse: { name: 'per_day', at: AT } });
  assert.ok(squeezed(h.textOf(read('wake.reachTitle'))).includes('保险已触发，今天不再醒来、不再主动找人（明天自动恢复）：保险：每天找人次数'));
  states.wake = view({ fuse: { name: 'per_hour', at: AT } });
  assert.ok(squeezed(h.textOf(read('wake.reachTitle'))).includes('保险：全局每小时次数（旧版本）'));
  // Her moods and notes: one list on the memory page (essays), newest first, each with its persona card.
  states.tab = 'memory'; states.memoryTab = 'essays';
  states.wake = view({ moods: [{ text: 'MOCK 有点想出去走走', at: AT, wakeId: 'w-2', cardId: 'card:default' }], notes: [{ text: 'MOCK 随笔：窗外在下雨', at: AT + 1, wakeId: 'w-2', cardId: 'card:default' }] });
  const essays = h.nodes(h.render()).find(node => node.type === 'section' && h.nodes(node).some(part => part.type === 'h2' && h.textOf(part) === 'memoryPage.tab.essays'));
  assert.deepEqual(h.nodes(essays).filter(node => node.type === 'tr').map(row => row.children.slice(1, 3).map(cell => squeezed(h.textOf(cell)))),
    [['MOCK 随笔：窗外在下雨', 'diaryPanel.card: card:default'], ['MOCK 有点想出去走走', 'diaryPanel.card: card:default']]);
  // Off, unavailable and empty.
  states.tab = 'initiative';
  states.wake = view({ wake: { enabled: false, count: 6, from: '09:00', to: '23:00' }, reach: { enabled: false, people: [] }, nextAt: null, moods: [], notes: [], log: [] });
  const off = h.textOf(h.render());
  for (const key of ['wake.off', 'wake.noPeople', 'wake.noLog', 'wake.next —']) assert.ok(off.includes(key), key);
  states.tab = 'memory';
  assert.ok(h.textOf(h.render()).includes('memoryPage.noEssays'));
  states.tab = 'initiative'; states.wake = null;
  assert.ok(h.textOf(card(h, h.render())).includes('wake.unavailable'));
  assert.deepEqual(h.nodes(h.render()).filter(node => node.type === 'h2').map(node => h.textOf(node)), ['wake.title', 'initiative.title']);
  assert.equal(h.nodes(card(h, h.render())).find(node => node.type === 'input'), undefined);
});

test('her workspace: a read-only card of sizes, names and times (never a file\'s text); her work time in the log names nobody', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'initiative' };
  const workspace = { bytes: 3 * 1024 * 1024, files: 2, maxBytes: 1024 ** 3, at: AT, list: [{ path: '读书笔记/星空.md', bytes: 2048, at: AT }, { path: 'web.md', bytes: 512, at: AT - 1000, outside: true }] };
  const work = { id: 'k-1', type: 'work', at: AT + 1, endedAt: AT + 60000, reason: 'work', outcome: 'done', wakeId: 'w-3', counts: { items: 2, reads: 1 }, did: { search: 1, wrote: 3 } };
  states.wake = view({ workspace, workPending: true, log: [work, entry('w-3', { did: { work: 'accepted', rested: false } }), entry('w-2', { did: { work: 'rejected:daily_limit', rested: false } }), { type: 'skip', day: '2026-11-07', at: AT - 10, counts: { work_missed: 1 } }] });
  assert.equal(validWake(states.wake), true);
  for (const bad of [{ ...workspace, bytes: -1 }, { ...workspace, list: [{ path: 3, bytes: 1, at: AT }] }, { ...workspace, list: [{ path: 'a', bytes: 1, at: AT, outside: 'yes' }] }, { ...workspace, at: undefined }])
    assert.equal(validWake(view({ workspace: bad })), false);
  const h = await harness(states, () => null);
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  assert.deepEqual(h.nodes(h.render()).filter(node => node.type === 'h2').map(node => h.textOf(node)), ['wake.title', 'wake.log', 'wake.inbox.title', 'wake.workspace.title', 'wake.reachTitle', 'initiative.title']);
  const read = key => card(h, h.render(key => zh[key] || key), zh[key]);
  const shown = squeezed(h.textOf(read('wake.workspace.title')));
  for (const part of ['她要的工作区时间正在等着交出去', '已用 3.0 MB / 1.00 GB', '文件数 2', '读书笔记/星空.md', '2.0 KB', 'web.md 含网页内容', '512 B']) assert.ok(shown.includes(part), part);
  // Read-only: no field, no form, one button (refresh).
  assert.deepEqual(h.nodes(read('wake.workspace.title')).filter(node => ['input', 'button', 'form', 'textarea'].includes(node.type)).map(node => node.type), ['button']);
  const cells = table => table.children[1].children.map(row => row.children.map(cell => squeezed(h.textOf(cell))));
  assert.deepEqual(cells(h.nodes(read('wake.log')).find(node => node.type === 'table')).map(row => row.slice(1)), [
    ['她要的工作区时间', '—', '查了 1、写了文件 3', '—'],
    ['到点', '2（没出卡： 开关关着 ×1、刚聊过 ×1）', '要了工作区时间', '没有点名任何人'],
    ['到点', '2（没出卡： 开关关着 ×1、刚聊过 ×1）', '要了工作区时间（今天自己做的事到了故障保险）', '没有点名任何人'],
    ['没醒成或保险命中: 工作区时间没给：一小时内没能交出去（桥不在线或一直在忙） ×1'],
  ]);
  // Not reported yet: the card says so; an Authority before it (no key) shows no card.
  states.wake = view({ workspace: null, workPending: false });
  assert.ok(squeezed(h.textOf(read('wake.workspace.title'))).includes('还没有工作区的报告'));
  states.wake = view();
  assert.equal(h.nodes(h.render()).some(node => node.type === 'h2' && h.textOf(node) === 'wake.workspace.title'), false);
});

test('clearing her workspace: a button with a confirmation posts an empty body and reads the page again; asked, failed and done are said; off while nothing was reported', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'initiative' };
  const workspace = { bytes: 10, files: 1, maxBytes: 1024 ** 3, at: AT, list: [{ path: 'a.md', bytes: 10, at: AT }] };
  states.wake = view({ workspace, workPending: false, workspaceClear: null, workspaceCleared: null });
  assert.equal(validWake(states.wake), true);
  for (const bad of [{ workspaceClear: { requestedAt: 'x' } }, { workspaceClear: { requestedAt: AT, failed: { code: 3, at: AT } } }, { workspaceCleared: { files: -1, dirs: 0, at: AT } }, { workspaceCleared: { files: 1, dirs: 0 } }])
    assert.equal(validWake(view({ workspace, ...bad })), false, JSON.stringify(bad));
  const h = await harness(states, (url, options) => options.method === 'POST' ? { requestedAt: AT } : null);
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  const read = () => card(h, h.render(key => zh[key] || key), zh['wake.workspace.title']);
  const clearButton = () => h.nodes(read()).find(node => node.type === 'button' && h.textOf(node).includes('清空工作区'));
  assert.equal(clearButton().props.disabled, false);
  // Pressed: only a confirmation, nothing sent yet; cancelled, nothing sent.
  clearButton().props.onClick();
  assert.equal(states.workspaceConfirm, true);
  const dialogButtons = () => h.nodes(h.render(key => zh[key] || key)).filter(node => node.type === 'button' && ['取消', '清空'].includes(squeezed(h.textOf(node))));
  assert.ok(squeezed(h.textOf(h.render(key => zh[key] || key))).includes('她工作区里的全部文件和文件夹都会被删除，不能恢复'));
  dialogButtons().find(node => squeezed(h.textOf(node)) === '取消').props.onClick();
  assert.equal(states.workspaceConfirm, false);
  assert.deepEqual(h.calls.splice(0), []);
  // Confirmed: POST /workspace/clear {} and the page again.
  clearButton().props.onClick();
  dialogButtons().find(node => squeezed(h.textOf(node)) === '清空').props.onClick(); await settled();
  assert.deepEqual(h.calls.splice(0), [{ url: '/workspace/clear', method: 'POST', payload: {} }, { url: '/initiative', method: 'GET', payload: undefined }]);
  assert.equal(states.workspaceConfirm, false);
  // Asked: said, and the button is off; a failed try is said with its code; done: the counts and the time.
  states.wake = view({ workspace, workspaceClear: { requestedAt: AT }, workspaceCleared: null });
  assert.ok(squeezed(h.textOf(read())).includes('已请求清空，她下次醒来时执行。'));
  assert.equal(clearButton().props.disabled, true);
  states.wake = view({ workspace, workspaceClear: { requestedAt: AT, failed: { code: 'WORKSPACE_UNAVAILABLE', files: 0, dirs: 0, at: AT } }, workspaceCleared: null });
  assert.ok(squeezed(h.textOf(read())).includes('上次清空没成功，下次醒来时再试：WORKSPACE_UNAVAILABLE'));
  states.wake = view({ workspace: { ...workspace, files: 0, bytes: 0, list: [] }, workspaceClear: null, workspaceCleared: { files: 3, dirs: 2, at: AT } });
  assert.match(squeezed(h.textOf(read())), /已清空（3 个文件、2 个文件夹，.+）。/);
  assert.equal(clearButton().props.disabled, false);
  // Nothing reported yet: the button is off (Authority would refuse).
  states.wake = view({ workspace: null, workspaceClear: null, workspaceCleared: null });
  assert.equal(clearButton().props.disabled, true);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/workspace/clear', fetchImpl: async () => ({}) }), /operator_post_required/);
});

test('the switches, a person\'s switch, the count, the window and "wake now" send what they say and read the page again; a blocked wake-up says why', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'initiative' };
  states.wake = view({ wake: { enabled: false, count: 6, from: '09:00', to: '23:00', maxCount: 12 }, reach: { enabled: false, people } });
  let answer = { scheduledAt: AT, blocked: null };
  const h = await harness(states, (url, options) => options.method === 'POST' ? answer : view());
  const section = () => card(h, h.render());
  // The page's switches in order: waking (its card), reaching out and each person's (the reaching-out card).
  const boxes = () => h.nodes(h.render()).filter(node => node.type === 'input' && node.props.type === 'checkbox');
  const reread = { url: '/initiative', method: 'GET', payload: undefined };
  boxes()[0].props.onChange({ target: { checked: true } }); await settled();
  assert.deepEqual(h.calls.splice(0), [{ url: '/initiative/settings', method: 'POST', payload: { wake: { enabled: true } } }, reread]);
  boxes()[1].props.onChange({ target: { checked: true } }); await settled();
  assert.deepEqual(h.calls.splice(0), [{ url: '/initiative/settings', method: 'POST', payload: { reach: { enabled: true } } }, reread]);
  // One person's switch names that person by the opaque label and nothing else.
  boxes()[3].props.onChange({ target: { checked: true } }); await settled();
  assert.deepEqual(h.calls.splice(0), [{ url: '/initiative/settings', method: 'POST', payload: { reach: { people: { 'p-3d4e5f': true } } } }, reread]);
  // The count and the window (two HH:MM, the earlier first), sent as given; either may be left empty.
  const submit = async (draft, count = '') => { states.wakeDraft = draft; states.wakeCountDraft = count; h.nodes(section()).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} }); await settled(); };
  await submit('09:30～20:15', '4');
  assert.deepEqual(h.calls.splice(0), [{ url: '/initiative/settings', method: 'POST', payload: { wake: { count: 4, from: '09:30', to: '20:15' } } }, reread]);
  assert.deepEqual([states.wakeDraft, states.wakeCountDraft], ['', '']);
  await submit('', '3');
  assert.deepEqual(h.calls.splice(0), [{ url: '/initiative/settings', method: 'POST', payload: { wake: { count: 3 } } }, reread]);
  for (const bad of ['9:30-20:00', '25:00-26:00', '10:00-10:00', '20:00-08:00', '08:00 12:00 19:00', 'x', ' ']) await submit(bad);
  for (const count of ['0', '13', '1.5']) await submit('', count);
  assert.deepEqual(h.calls.splice(0), []);
  // "Wake now": an empty body, then the page again.
  const press = async () => { h.nodes(section()).find(node => node.type === 'button' && h.textOf(node).includes('wake.now')).props.onClick(); await settled(); };
  await press();
  assert.deepEqual(h.calls.splice(0), [{ url: '/initiative/wake', method: 'POST', payload: {} }, reread]);
  assert.ok(Object.values(states).includes('wake.asked'));
  answer = { scheduledAt: AT, blocked: 'quiet_hours' }; await press();
  // (This harness has no dictionary: a reason without words shows as its code.)
  assert.ok(Object.values(states).includes('wake.blockedquiet_hours'));
});

test('wake strings exist in both locales for every reason, outcome, check and refusal Authority can produce', () => {
  const keys = value => typeof value === 'string' ? [] : Object.entries(value).flatMap(([key, inner]) => [key, ...keys(inner).map(sub => `${key}.${sub}`)]);
  assert.deepEqual(keys(DICTIONARIES.en.wake).sort(), keys(DICTIONARIES.zh.wake).sort());
  for (const locale of ['zh', 'en']) {
    const { wake } = DICTIONARIES[locale];
    for (const [group, names] of Object.entries({ reason: ['schedule', 'manual', 'work'], outcome: ['failed', 'unknown', 'deferred', 'dropped'], check: ['accepted', 'rejected'], sent: ['waiting', 'sent', 'partial', 'declined', 'none'],
      excluded: ['reach_off', 'switch', 'boundary', 'recent', 'budget', 'fuse', 'target'],
      rejected: ['not_candidate', 'duplicate', 'after_read', 'empty', 'too_long', 'sensitive', 'unsafe_text', 'sensitive:health', 'sensitive:finance', 'sensitive:romance', 'sensitive:account', 'sensitive:quote', 'wake_not_done', 'reach_off', 'switch', 'boundary', 'budget', 'fuse', 'target', 'fuse:per_day', 'fuse:per_person_day', 'fuse:per_person_week', 'fuse:per_hour'],
      skip: ['off', 'paused', 'quiet_hours', 'budget', 'busy', 'missed', 'fuse', 'fuse:wakes_per_day', 'fuse:per_day', 'fuse:per_person_day', 'fuse:per_person_week', 'fuse:per_hour', 'fuse:messages_per_turn', 'target', 'expired', 'epoch', 'unsupported', 'person_spoke', 'reach_off', 'switch', 'boundary', 'fuse_messages', 'asleep', 'work_paused', 'work_budget', 'work_fuse', 'work_missed', 'work_target', 'work_asleep'],
      workRefused: ['budget', 'fuse', 'daily_limit'], did: ['wrote', 'work'],
      person: ['person', 'allowed', 'lastAt', 'reachedAt', 'unanswered', 'reached7', 'openIntents'] }))
      for (const key of names) assert.equal(typeof wake[group][key], 'string', `${locale} ${group}.${key}`);
    // Every rule of the scheduler (authority/src/initiations.js INBOX_RULES), kind and status the inbox can show.
    for (const [group, names] of Object.entries({ rule: ['paused', 'expired', 'target', 'epoch', 'forgotten', 'reach_off', 'switch', 'fuse', 'budget', 'boundary', 'person_spoke', 'channel_busy', 'queued', 'next_poll', 'carry_only', 'out', 'asleep', 'summary', 'held_paused'],
      kind: ['reach', 'poke', 'notice', 'job', 'night'], status: ['waiting', 'issued', 'ready'], columns: ['person', 'kind', 'status', 'rule', 'since'] }))
      for (const key of names) assert.equal(typeof wake.inbox[group][key], 'string', `${locale} inbox.${group}.${key}`);
    // Her night: how a night ended (authority/src/initiations.js `#nightEnd`).
    for (const key of ['schedule', 'chatting', 'manual']) assert.equal(typeof wake.sleep.ended[key], 'string', `${locale} sleep.ended.${key}`);
    assert.equal(typeof DICTIONARIES[locale].params.sleepWindow.label, 'string');
  }
  assert.match(DICTIONARIES.zh.wake.hint, /看不到任何人的小卡，也不会给任何人发消息/);
});

test('the strings of runs, waits and the sticker library name no channel where any channel is meant; the one that only QQ does says QQ', () => {
  for (const locale of ['zh', 'en']) {
    const { wake, jobs, stickers } = DICTIONARIES[locale];
    for (const [key, value] of Object.entries({ 'wake.asked': wake.asked, 'wake.skip.busy': wake.skip.busy, 'jobs.reason.unsupported': jobs.reason.unsupported })) assert.doesNotMatch(value, /QQ/, `${locale} ${key}`);
    // Only the QQ bridge adds to the library when the owner says 收下这个; WeChat's stickers are never collected.
    assert.match(stickers.libraryEmpty, /QQ/); assert.match(stickers.libraryEmpty, locale === 'zh' ? /微信不收/ : /WeChat does not/);
  }
  assert.deepEqual([DICTIONARIES.zh.wake.asked, DICTIONARIES.zh.wake.skip.busy, DICTIONARIES.zh.jobs.reason.unsupported], ['已登记，渠道的桥大约一分钟内来取。', '渠道的桥上有回合在排队', '渠道的桥不认识这种回合']);
});

test('her night: the waking card shows its two centres, tonight\'s times and whether she is asleep; "wake her now" posts an empty body and reads the page again; a night is a line of the log', async () => {
  const sleep = { sleepAt: '01:00', wakeAt: '07:00', asleep: true, night: { day: '2027-01-15', sleepAt: AT - 3600000, wakeAt: AT + 18000000, fellAt: AT - 1800000, postponed: true, endedAt: null, ended: null } };
  const night = { id: 's-1', type: 'sleep', day: '2027-01-14', at: AT - 86400000, sleepAt: AT - 86400000, wakeAt: AT - 64800000, fellAt: AT - 86000000, postponed: false, endedAt: AT - 64800000, ended: 'schedule', streams: 2 };
  const sleepless = { ...night, id: 's-0', fellAt: null, ended: 'chatting', streams: 0 };
  const page = view({ sleep, log: [night, sleepless, ...view().log], inbox: [{ person: 'p-3d4e5f', owner: false, items: [{ id: 'm-1', kind: 'morning', source: 'night', status: 'waiting', rule: 'summary', createdAt: AT }] }] });
  assert.equal(validWake(page), true);
  for (const bad of [{ ...sleep, sleepAt: '1:00' }, { ...sleep, asleep: 'yes' }, { ...sleep, night: { sleepAt: 'x' } }]) assert.equal(validWake({ ...page, sleep: bad }), false, JSON.stringify(bad));
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) });
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/initiative/sleep/wake', fetchImpl }), /operator_post_required/);
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'initiative', wake: page };
  let answer = { ended: true, woke: true, morning: 1 };
  const h = await harness(states, (url, options) => options.method === 'POST' ? answer : page);
  const text = squeezed(h.textOf(card(h, h.render())));
  assert.ok(text.includes('wake.sleep.centres 01:00–07:00'), text);
  assert.ok(text.includes('wake.sleep.asleep（wake.sleep.since'), text);
  const log = squeezed(h.textOf(card(h, h.render(), 'wake.log')));
  // (This harness has no dictionary: a name without words shows as its code.)
  assert.ok(log.includes('wake.sleep.logged：') && log.includes('（schedule）') && log.includes('wake.sleep.streams 2'), log);
  assert.ok(log.includes('wake.sleep.noSleep（chatting）'), log);
  const inbox = squeezed(h.textOf(card(h, h.render(), 'wake.inbox.title')));
  assert.ok(inbox.includes('morning') && inbox.includes('summary'), inbox);
  const press = async () => { h.nodes(card(h, h.render())).find(node => node.type === 'button' && h.textOf(node).includes('wake.sleep.wakeHer')).props.onClick(); await settled(); };
  await press();
  assert.deepEqual(h.calls.splice(0), [{ url: '/initiative/sleep/wake', method: 'POST', payload: {} }, { url: '/initiative', method: 'GET', payload: undefined }]);
  assert.ok(Object.values(states).includes('wake.sleep.woken'));
  answer = { ended: false, woke: false, morning: 0 }; await press();
  assert.ok(Object.values(states).includes('wake.sleep.notAsleep'));
  // An Authority before her night sends none: no line and no button.
  states.wake = view();
  assert.ok(!h.nodes(card(h, h.render())).some(node => node.type === 'button' && h.textOf(node).includes('wake.sleep.wakeHer')));
});

test('timed things: one to be done says so and when the person last heard of it; hers, and one that is only said, have neither; no progress is taken in', async () => {
  const item = { id: 'i-1', entityId: 'entity:big-fat-fish', at: '2026-11-13T20:00+08:00', repeat: 'daily', night: null, nextAt: AT + 3600000, state: 'open' }, own = { id: 't-1', at: '2026-11-14T03:00+08:00', repeat: 'once', night: null, nextAt: AT + 7200000, state: 'open' };
  const timed = { people: [{ person: 'p-3d4e5f', owner: false, items: [{ ...item, quiet: true, toldAt: null }, { ...item, id: 'i-2', quiet: true, toldAt: AT - 3 * 86400000 }, { ...item, id: 'i-3' }] }], self: [own] };
  assert.equal(validWake(view({ timed })), true);
  for (const extra of [{ quiet: 'yes', toldAt: null }, { quiet: true, toldAt: 'MOCK' }, { quiet: true, toldAt: null, progress: 'MOCK' }]) assert.equal(validWake(view({ timed: { people: [{ ...timed.people[0], items: [{ ...item, ...extra }] }], self: [] } })), false, JSON.stringify(extra));
  const h = await harness({ token: 'operator-test', input: '', data: world, draft: {}, tab: 'initiative', wake: view({ timed }) }, () => view({ timed }));
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8'))), section = card(h, h.render(key => zh[key] || key), zh['wake.timed.title']);
  const rows = h.nodes(section).find(node => node.type === 'table').children[1].children.map(row => squeezed(h.textOf(row)));
  const { quiet, told, untold } = { quiet: zh['wake.timed.quiet'], told: zh['wake.timed.told'], untold: zh['wake.timed.untold'] };
  assert.deepEqual(rows.map(row => [row.includes(quiet), row.includes(told), row.includes(untold)]), [[true, false, true], [true, true, false], [false, false, false], [false, false, false]], rows.join('\n'));
});

test('timed things: one table of each person\'s and hers, times and states only; deleting one asks first, then removes it by its own route', async () => {
  const timed = { people: [{ person: 'p-3d4e5f', owner: false, items: [{ id: 'i-1', entityId: 'entity:big-fat-fish', at: '2026-11-13T20:00+08:00', repeat: 'daily', night: null, nextAt: AT + 3600000, state: 'open' }] }],
    self: [{ id: 't-1', at: '2026-11-14T03:00+08:00', repeat: 'once', night: 'rise', nextAt: AT + 7200000, state: 'open' }] };
  assert.equal(validWake(view({ timed })), true);
  for (const bad of [{ people: [], self: null }, { people: [{ person: 'person:qq:1', items: [] }], self: [] }, { people: [], self: [{ ...timed.self[0], text: 'MOCK' }] }, { people: [{ ...timed.people[0], items: [{ ...timed.people[0].items[0], repeat: 'hourly' }] }], self: [] }])
    assert.equal(validWake(view({ timed: bad })), false, JSON.stringify(bad));
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'initiative', wake: view({ timed }) };
  const h = await harness(states, (url, options) => options.method === 'POST' ? { deleted: true } : view({ timed }));
  const zh = h.flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  const section = card(h, h.render(key => zh[key] || key), zh['wake.timed.title']);
  const rows = h.nodes(section).find(node => node.type === 'table').children[1].children.map(row => row.children.slice(0, 5).map(cell => squeezed(h.textOf(cell))));
  assert.deepEqual(rows.map(row => [row[0], row[1], row[2], row[4]]), [['p-3d4e5f', '2026-11-13T20:00+08:00', '每天', '等着'], ['她自己', '2026-11-14T03:00+08:00', '一次 · 到点起来一趟', '等着']]);
  assert.doesNotMatch(h.textOf(section), /MOCK/);
  const press = async (tree, label, index = 0) => { h.nodes(tree).filter(node => node.type === 'button' && squeezed(h.textOf(node)) === label).at(index).props.onClick(); await settled(); };
  // Pressed: a confirmation first (nothing sent); confirmed (the dialog's button, after the table's): removed.
  await press(section, zh['wake.timed.delete'], 1);
  assert.deepEqual([JSON.stringify(states.timedConfirm), h.calls.filter(call => call.method === 'POST').length], ['{"kind":"self","id":"t-1"}', 0]);
  assert.ok(squeezed(h.textOf(h.render(key => zh[key] || key))).includes(zh['wake.timed.deleteSelfWarning']));
  await press(h.render(key => zh[key] || key), zh['wake.timed.deleteConfirm'], -1);
  await press(card(h, h.render(key => zh[key] || key), zh['wake.timed.title']), zh['wake.timed.delete'], 0);
  await press(h.render(key => zh[key] || key), zh['wake.timed.deleteConfirm'], -1);
  assert.deepEqual(h.calls.filter(call => call.method === 'POST').map(call => [call.url, call.payload]), [['/initiative/timer/delete', { id: 't-1' }], ['/memory/intent/delete', { entityId: 'entity:big-fat-fish', id: 'i-1' }]]);
});
