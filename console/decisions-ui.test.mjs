import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole } from './test-harness.mjs';
import * as client from './operator-client.js';

// The owner's decisions ("待你决定") are gone with the per-person share: only the day's cap stops anything, and it
// needs no decision. What stays is spend by person on the quota page, counted only.
const { operatorRequest, validSpendPeople } = client;
const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const world = { world: { paused: false, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 0, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: true, status: 'configured' }, spend: null };
// Hook positions in view.js: the people page's data, the quota page.
const PEOPLE = 21, QUOTA = 26;
// Synthetic data; the person ID carries a visibly fake account number that is only ever shown masked.
const people = { people: [{ personId: 'person:owner', label: 'p-0f0f0f', owner: true, actors: [{ capabilityId: 'qq', externalActorId: 'qq:100:user:123456789' }], conversations: 1 },
  { personId: 'person:qq:999900000011', label: 'p-aaaaaa', owner: false, actors: [{ capabilityId: 'qq', externalActorId: 'qq:100:user:999900000011' }], conversations: 1 }], limit: 40, admitted: 1 };

async function harness(states, respond) {
  const refs = [], calls = [];
  let cursor = 0, refCursor = 0;
  const React = { Fragment: 'fragment', useState: initial => { const i = cursor++; if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial; return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }]; },
    useRef: initial => refs[refCursor++] ||= { current: initial }, useEffect() {}, createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }) };
  const storage = { getItem: key => key === 'companion-world:operator:v1' ? 'operator-test' : null, setItem() {}, removeItem() {} };
  const loaded = await loadConsole({ window: { location, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => {
      const path = url.slice(url.indexOf('3082') + 4), payload = options.body && JSON.parse(options.body);
      calls.push([options.method, path, payload]);
      const [status, value] = respond(path, payload);
      return { ok: status === 200, status, json: async () => status === 200 ? { ok: true, value } : { ok: false, error: { code: 'OPERATION_FAILED', message: 'x' } } };
    } });
  const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React);
  const zh = flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  const render = (t = key => zh[key] || key) => { cursor = 0; refCursor = 0; return component({ t }); };
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
  const textOf = node => typeof node === 'boolean' || node == null ? '' : typeof node !== 'object' ? String(node) : node.children.map(textOf).join('');
  const press = (tree, label) => nodes(tree).find(node => node.type === 'button' && textOf(node) === label).props.onClick();
  return { render, nodes, textOf, press, calls, zh };
}

test('no decisions: the routes are not the console\'s any more, the overview has no such card and never asks for one', async () => {
  const fetchImpl = async () => { throw new Error('not reached'); };
  for (const [path, payload] of [['/owner/decisions'], ['/owner/decisions/decide', { id: 'dec-1', decision: 'grant' }], ['/usage/limits', { limits: { web: 1 } }]])
    await assert.rejects(operatorRequest({ location, token: 'operator-test', path, payload, fetchImpl }), /unsupported_operator_path/, path);
  for (const name of ['validDecisions', 'decisionPayload', 'limitsPayload']) assert.equal(client[name], undefined, name);
  const states = ['operator-test', '', world, {}, 'overview'];
  const h = await harness(states, path => [200, path === '/world' ? world : null]);
  assert.ok(!h.textOf(h.render()).includes('待你决定'));
  await h.press(h.render(), h.zh.refresh);
  assert.ok(!h.calls.some(([, path]) => path.startsWith('/owner/')));
});

test('quota page: who used how much today (counted, never stopped), then the rest and what matches nobody; no gateway is one sentence', async () => {
  const states = ['operator-test', '', world, {}, 'quota'];
  const usage = { day: '2026-12-04', rows: [] };
  const view = { day: '2026-12-04', capYuan: 5, totalYuan: 3.5, unmatchedYuan: 0.25, rest: 1.5,
    people: [{ personId: 'person:qq:999900000011', label: 'p-aaaaaa', yuan: 1.25, percentOfCap: 25 }, { personId: 'person:qq:2', label: 'p-bbbbbb', yuan: 0.5, percentOfCap: 10 }] };
  assert.equal(validSpendPeople(view), true);
  for (const bad of [{ ...view, rest: undefined }, { ...view, people: [{ ...view.people[0], label: 'person:qq:1' }] }, { ...view, people: [{ ...view.people[0], yuan: 'x' }] }]) assert.equal(validSpendPeople(bad), false);
  states[QUOTA] = { usage, spend: null, consolidation: null, people: view };
  states[PEOPLE] = people;
  const h = await harness(states, () => [200, null]);
  const section = () => h.nodes(h.render()).find(node => node.type === 'section' && node.props.className === 'bff-card' && h.nodes(node).some(part => part.type === 'h2' && h.textOf(part) === '今天谁用了多少'));
  const table = h.nodes(section()).find(node => node.type === 'table');
  assert.deepEqual(h.nodes(table.children[0]).filter(node => node.type === 'th').map(node => h.textOf(node)), ['谁', '金额', '占上限']);
  const rows = h.nodes(table.children[1]).filter(node => node.type === 'tr').map(row => row.children.map(cell => h.textOf(cell)));
  // With the People page's data loaded, the person is shown with the channel and the masked account; never the person ID.
  assert.deepEqual(rows, [['p-aaaaaa（QQ 99********11）', '¥1.25', '25%'], ['p-bbbbbb', '¥0.5000', '10%'], ['对不上人的', '¥0.2500', ''], ['其余（你自己的聊天、群聊、后台整理等）', '¥1.50', '']]);
  assert.ok(h.textOf(section()).includes('今天合计 ¥3.50 / ¥5') && !h.textOf(section()).includes('每人份额'));
  assert.equal(h.nodes(section()).find(node => node.type === 'details'), undefined);
  // Nothing matches nobody: no such row.
  states[QUOTA] = { ...states[QUOTA], people: { ...view, unmatchedYuan: 0 } };
  assert.ok(!h.textOf(section()).includes('对不上人的'));
  // Without the People page's data: the label alone.
  states[PEOPLE] = null;
  assert.equal(h.textOf(h.nodes(section()).find(node => node.type === 'table').children[1].children[0].children[0]), 'p-aaaaaa');
  // The small guide: one word.
  const guide = h.nodes(h.render()).filter(node => node.type === 'details' && node.props.className === 'bff-card bff-guide');
  assert.deepEqual(h.nodes(guide[0]).filter(node => node.type === 'dt').map(node => h.textOf(node)), ['其余']);
  // The gateway cannot answer: one sentence, the rest of the page as it was.
  states[QUOTA] = { usage, spend: null, consolidation: null, people: null };
  assert.ok(h.textOf(section()).includes('暂时拿不到每个人的用量') && !h.nodes(section()).some(node => node.type === 'table'));
  assert.ok(!JSON.stringify(h.render()).includes('person:'));
  // Loading the page reads spend by person; its failing is not an error.
  states[QUOTA] = null;
  const failing = await harness(['operator-test', '', world, {}, 'quota'], path => path === '/world' ? [200, world] : path === '/usage' ? [200, usage] : path === '/spend/people' ? [503, null] : [200, null]);
  await failing.press(failing.render(), failing.zh.refresh);
  assert.ok(failing.calls.some(([, path]) => path === '/spend/people') && !failing.calls.some(([, path]) => path.startsWith('/owner/')));
});

test('the strings exist in both locales, and the removed ones are gone', async () => {
  for (const name of ['zh', 'en']) {
    const flat = {}, walk = (value, prefix) => { for (const [key, entry] of Object.entries(value)) { const path = prefix ? `${prefix}.${key}` : key; if (typeof entry === 'string') flat[path] = entry; else walk(entry, path); } };
    walk(JSON.parse(await readFile(new URL(`./locale/${name}.json`, import.meta.url), 'utf8')), '');
    for (const key of ['title', 'unavailable', 'total', 'unmatched', 'rest', 'restShort', ...['who', 'yuan', 'percent'].map(column => `columns.${column}`)]) assert.equal(typeof flat[`spendPeople.${key}`], 'string', `${name} spendPeople.${key}`);
    for (const key of ['title', 'intro', 'entry.rest']) assert.equal(typeof flat[`quotaGuide.${key}`], 'string', `${name} quotaGuide.${key}`);
    for (const key of ['spend.tier.normal', 'spend.tier.exhausted', 'spend.dailyCapYuan', 'quotaPanel.status.stopped']) assert.equal(typeof flat[key], 'string', `${name} ${key}`);
    const gone = Object.keys(flat).filter(key => key.startsWith('decisions.') || /^spend\.(reducedPercent|restrictedPercent|personPercent|personOver|personHint|tier\.reduced|tier\.restricted)$/.test(key) || /^spendPeople\.(share|over|columns\.share|columns\.grants)$/.test(key) || /^quotaPanel\.limit/.test(key));
    assert.deepEqual(gone, [], name);
  }
});
