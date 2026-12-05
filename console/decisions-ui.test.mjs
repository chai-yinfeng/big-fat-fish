import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole } from './test-harness.mjs';
import { operatorRequest, validDecisions, validSpendPeople, decisionPayload } from './operator-client.js';

const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const world = { world: { paused: false, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 0, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: true, status: 'configured' }, spend: null };
// Hook positions in view.js: the people page's data, the quota page, the overview's decisions (appended last).
const NOTICE = 7, PEOPLE = 21, QUOTA = 26, DECISIONS = 62;
const AT = 1_800_000_000_000;
// Synthetic data; the person ID carries a visibly fake account number that is only ever shown masked.
const share = (id, extra = {}) => ({ id, kind: 'person_share', day: '2026-12-04', status: 'open', createdAt: AT, decidedAt: null, personId: 'person:qq:999900000011', label: 'p-aaaaaa', ...extra });
const budget = (id, extra = {}) => ({ id, kind: 'budget_exhausted', day: '2026-12-04', status: 'open', createdAt: AT, decidedAt: null, ...extra });
const open = (...decisions) => ({ day: '2026-12-04', decisions, spend: { day: '2026-12-04', capYuan: 5, personPercent: 20, totalYuan: 4.2, people: [], unmatchedYuan: 0, rest: 1 } });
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
      return { ok: status === 200, status, json: async () => status === 200 ? { ok: true, value } : { ok: false, error: { code: status === 409 ? 'CONFLICT' : status === 400 ? 'VALIDATION_ERROR' : 'OPERATION_FAILED', message: 'x' } } };
    } });
  const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React);
  const zh = flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  const render = (t = key => zh[key] || key) => { cursor = 0; refCursor = 0; return component({ t }); };
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
  const textOf = node => typeof node === 'boolean' || node == null ? '' : typeof node !== 'object' ? String(node) : node.children.map(textOf).join('');
  const card = () => nodes(render()).find(node => node.type === 'section' && node.props.className === 'bff-card' && nodes(node).some(part => part.type === 'h2' && textOf(part) === '待你决定'));
  const press = (tree, label) => nodes(tree).find(node => node.type === 'button' && textOf(node) === label).props.onClick();
  return { render, nodes, textOf, card, press, calls, zh };
}

test('operator paths: decisions and spend by person are GETs, a decision is a POST of an id and grant|keep; answers are checked', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => { seen.push(`${options.method} ${url.slice(url.indexOf('3082') + 4)} ${options.body ?? ''}`.trim()); return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }; };
  await operatorRequest({ location, token: 'operator-test', path: '/owner/decisions', fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/spend/people', fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/owner/decisions/decide', payload: decisionPayload('dec-1', 'grant'), fetchImpl });
  assert.deepEqual(seen, ['GET /owner/decisions', 'GET /spend/people', 'POST /owner/decisions/decide {"id":"dec-1","decision":"grant"}']);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/owner/decisions/decide', fetchImpl }), /operator_post_required/);
  for (const path of ['/owner/decisions', '/spend/people']) await assert.rejects(operatorRequest({ location, token: 'operator-test', path, payload: {}, fetchImpl }), /operator_get_required/);
  for (const [id, decision] of [['dec-1', 'maybe'], ['', 'keep'], ['a b', 'keep'], [1, 'keep']]) assert.throws(() => decisionPayload(id, decision), /invalid_decision/);
  assert.equal(validDecisions(open(share('a', { usage: { yuan: 1, percentOfCap: 20, over: true, grants: 0 }, noticed: false }), budget('b', { usage: { totalYuan: 5, capYuan: 5 } }), share('c', { status: 'kept', decidedAt: AT }))), true);
  for (const bad of [null, { day: 'x' }, open(share('a', { kind: 'other' })), open(share('a', { status: 'done' })), open(share('a', { label: '999900000011' })), open(share('a', { usage: { yuan: 'x' } })), open(budget('b', { usage: { totalYuan: 1 } })), open(share('a', { noticed: 'no' }))])
    assert.equal(validDecisions(bad), false, JSON.stringify(bad)?.slice(0, 120));
  const view = { day: '2026-12-04', capYuan: 5, personPercent: 20, totalYuan: 3, people: [{ personId: 'person:qq:1', label: 'p-aaaaaa', yuan: 1, percentOfCap: 20, over: true, grants: 1 }], unmatchedYuan: 0.5, rest: 1.5 };
  assert.equal(validSpendPeople(view), true);
  for (const bad of [{ ...view, rest: undefined }, { ...view, people: [{ ...view.people[0], label: 'person:qq:1' }] }, { ...view, people: [{ ...view.people[0], over: 1 }] }]) assert.equal(validSpendPeople(bad), false);
});

test('the overview card is there only with an open entry: a person\'s share (who, amount, share, two buttons), the day\'s budget (one button), the not-yet-told mark', async () => {
  const states = ['operator-test', '', world, {}, 'overview'];
  const h = await harness(states, () => [200, null]);
  assert.equal(h.card(), undefined, 'nothing read yet: no card');
  states[DECISIONS] = open(share('x', { status: 'kept', decidedAt: AT }), budget('y', { status: 'expired', day: '2026-12-03' }));
  assert.equal(h.card(), undefined, 'only settled entries: no card');
  states[DECISIONS] = open(share('a', { usage: { yuan: 1.234, percentOfCap: 24.7, over: true, grants: 0 }, noticed: false }), budget('b', { usage: { totalYuan: 5.01, capYuan: 5 }, noticed: true }), share('c', { status: 'granted', decidedAt: AT }));
  const rows = h.nodes(h.card()).filter(node => node.props.className === 'bff-list-row bff-decision');
  assert.equal(rows.length, 2);
  const [first, second] = rows.map(row => h.textOf(row));
  assert.ok(first.includes('p-aaaaaa 今天用了 ¥1.23，到了每人份额（上限的 20%），已暂停回复 TA。') && first.includes('聊天里还没提醒到你') && first.includes('今天再给一份') && first.includes('保持暂停'));
  assert.ok(second.includes('今天的额度用完了（¥5.01 / ¥5）。明天恢复；要调整上限在下面的“今日模型开销”。') && second.includes('知道了') && !second.includes('今天再给一份') && !second.includes('聊天里还没提醒到你'));
  // The card comes first on the overview.
  assert.equal(h.textOf(h.nodes(h.render()).filter(node => node.type === 'section' && node.props.className?.startsWith('bff-card'))[0]), h.textOf(h.card()));
  // With the People page's data loaded, the person is shown with the channel and the masked account; never the person ID.
  states[PEOPLE] = people;
  assert.ok(h.textOf(h.card()).includes('p-aaaaaa（QQ 99********11）'));
  assert.ok(!JSON.stringify(h.render()).includes('999900000011') && !JSON.stringify(h.render()).includes('person:'));
  // Without the gateway's numbers the lines say what happened, without an amount.
  states[DECISIONS] = { ...open(share('a'), budget('b')), spend: null };
  assert.ok(h.textOf(h.card()).includes('p-aaaaaa（QQ 99********11） 今天到了每人份额，已暂停回复 TA。') && h.textOf(h.card()).includes('今天的额度用完了。明天恢复'));
});

test('grant and keep post the decision and read the list again; 503, 409 and 400 are one plain sentence and change nothing', async () => {
  const states = ['operator-test', '', world, {}, 'overview'];
  let list = open(share('a', { usage: { yuan: 1, percentOfCap: 20, over: true, grants: 0 } }), budget('b')), answer = 200;
  const h = await harness(states, (path, payload) => {
    if (path === '/owner/decisions/decide') {
      if (answer !== 200) return [answer, null];
      list = { ...list, decisions: list.decisions.map(entry => entry.id === payload.id ? { ...entry, status: payload.decision === 'grant' ? 'granted' : 'kept', decidedAt: AT } : entry) };
      return [200, { id: payload.id, status: list.decisions.find(entry => entry.id === payload.id).status }];
    }
    return [200, path === '/owner/decisions' ? list : path === '/world' ? world : null];
  });
  states[DECISIONS] = list;
  // The gateway down: said plainly, the entry stays.
  answer = 503;
  await h.press(h.card(), '今天再给一份');
  assert.deepEqual(h.calls.map(([method, path, payload]) => [method, path, payload]), [['POST', '/owner/decisions/decide', { id: 'a', decision: 'grant' }], ['GET', '/owner/decisions', undefined]]);
  assert.equal(states[NOTICE], '网关暂时连不上，没有改动。');
  assert.equal(h.nodes(h.card()).filter(node => node.props.className === 'bff-list-row bff-decision').length, 2);
  answer = 409;
  await h.press(h.card(), '保持暂停');
  assert.equal(states[NOTICE], '这条已经过期或处理过了。');
  answer = 400;
  await h.press(h.card(), '知道了');
  assert.equal(states[NOTICE], '这一条不能这样处理，没有改动。');
  // Accepted: grant the person, acknowledge the budget; the list is read again each time and the card goes.
  answer = 200; h.calls.length = 0;
  await h.press(h.card(), '今天再给一份');
  assert.deepEqual(h.calls.map(([method, path, payload]) => [method, path, payload]), [['POST', '/owner/decisions/decide', { id: 'a', decision: 'grant' }], ['GET', '/owner/decisions', undefined]]);
  await h.press(h.card(), '知道了');
  assert.deepEqual(h.calls.slice(2).map(([method, path, payload]) => [method, path, payload]), [['POST', '/owner/decisions/decide', { id: 'b', decision: 'keep' }], ['GET', '/owner/decisions', undefined]]);
  assert.equal(h.card(), undefined);
  assert.equal(states[NOTICE], h.zh.saved);
  // The top bar's refresh reads the decisions again on the overview.
  h.calls.length = 0;
  await h.press(h.render(), h.zh.refresh);
  assert.ok(h.calls.some(([method, path]) => method === 'GET' && path === '/owner/decisions'));
});

test('quota page: who used how much today, then the rest and what matches nobody; the day\'s handled entries folded; no gateway is one sentence', async () => {
  const states = ['operator-test', '', world, {}, 'quota'];
  const usage = { day: '2026-12-04', rows: [] };
  const view = { day: '2026-12-04', capYuan: 5, personPercent: 20, totalYuan: 3.5, unmatchedYuan: 0.25, rest: 1.5,
    people: [{ personId: 'person:qq:999900000011', label: 'p-aaaaaa', yuan: 1.25, percentOfCap: 25, over: true, grants: 1 }, { personId: 'person:qq:2', label: 'p-bbbbbb', yuan: 0.5, percentOfCap: 10, over: false, grants: 0 }] };
  const decided = open(share('a', { status: 'granted', decidedAt: AT }), budget('b', { status: 'kept', decidedAt: AT }), share('c'), share('d', { status: 'expired', day: '2026-12-03' }));
  states[QUOTA] = { usage, spend: null, consolidation: null, people: view, decisions: decided };
  states[PEOPLE] = people;
  const h = await harness(states, () => [200, null]);
  const section = () => h.nodes(h.render()).find(node => node.type === 'section' && node.props.className === 'bff-card' && h.nodes(node).some(part => part.type === 'h2' && h.textOf(part) === '今天谁用了多少'));
  const table = h.nodes(section()).find(node => node.type === 'table');
  const rows = h.nodes(table.children[1]).filter(node => node.type === 'tr').map(row => row.children.map(cell => h.textOf(cell)));
  assert.deepEqual(rows, [['p-aaaaaa（QQ 99********11）', '¥1.25', '25%', '到了', '1'], ['p-bbbbbb', '¥0.5000', '10%', '—', '—'], ['对不上人的', '¥0.2500', '', '', ''], ['其余（你自己的聊天、群聊、后台整理等）', '¥1.50', '', '', '']]);
  assert.equal(h.nodes(section()).find(node => node.type === 'div' && node.props.className?.startsWith('bff-table')).props.className, 'bff-table bff-scroll');
  assert.ok(h.textOf(section()).includes('每人份额: 20% · ¥1.00'));
  // Nothing matches nobody: no such row.
  states[QUOTA] = { ...states[QUOTA], people: { ...view, unmatchedYuan: 0 } };
  assert.ok(!h.textOf(section()).includes('对不上人的'));
  // Handled entries (not the open one), folded.
  const folded = h.nodes(section()).find(node => node.type === 'details');
  assert.equal(folded.props.open, undefined);
  const handled = h.nodes(folded).filter(node => node.type === 'tr' && node.children[0]?.type === 'td').map(row => row.children.slice(1).map(cell => h.textOf(cell)));
  assert.deepEqual(handled, [['p-aaaaaa（QQ 99********11）', '再给了一份'], ['当天额度', '知道了'], ['p-aaaaaa（QQ 99********11）', '过期没处理']]);
  // The small guide: the three words, once each.
  const guide = h.nodes(h.render()).filter(node => node.type === 'details' && node.props.className === 'bff-card bff-guide');
  assert.equal(guide.length, 1);
  assert.deepEqual(h.nodes(guide[0]).filter(node => node.type === 'dt').map(node => h.textOf(node)), ['每人份额', '今天再给一份', '其余']);
  // The gateway cannot answer: one sentence, the rest of the page as it was.
  states[QUOTA] = { usage, spend: null, consolidation: null, people: null, decisions: null };
  assert.ok(h.textOf(section()).includes('暂时拿不到每个人的用量') && !h.nodes(section()).some(node => node.type === 'table' || node.type === 'details'));
  assert.ok(!JSON.stringify(h.render()).includes('person:'));
  // Loading the page reads both routes; either failing is not an error.
  states[QUOTA] = null;
  const failing = await harness(['operator-test', '', world, {}, 'quota'], path => path === '/world' ? [200, world] : path === '/usage' ? [200, usage] : path === '/spend/people' ? [503, null] : [200, null]);
  await failing.press(failing.render(), failing.zh.refresh);
  assert.ok(failing.calls.some(([, path]) => path === '/spend/people') && failing.calls.some(([, path]) => path === '/owner/decisions'));
});

test('a name the limit report gave stands in for the opaque label on both cards; without one the label stays', async () => {
  // The overview card: one entry with a name, one without; the masked account as before.
  const states = ['operator-test', '', world, {}, 'overview'];
  const h = await harness(states, () => [200, null]);
  states[PEOPLE] = people;
  states[DECISIONS] = { ...open(share('a', { name: '小明' }), share('b', { personId: 'person:qq:2', label: 'p-bbbbbb' })), spend: null };
  const lines = h.nodes(h.card()).filter(node => node.props.className === 'bff-list-row bff-decision').map(row => h.textOf(row));
  assert.ok(lines[0].startsWith('小明（QQ 99********11） 今天到了每人份额') && !lines[0].includes('p-aaaaaa'), lines[0]);
  assert.ok(lines[1].startsWith('p-bbbbbb 今天到了每人份额'), lines[1]);
  // Without the People page's data: the name alone.
  states[PEOPLE] = null;
  assert.ok(h.textOf(h.card()).includes('小明 今天到了每人份额'));
  // The quota page: the row of a person named in any of the day's entries (the newest that has a name), and the folded list.
  const quota = ['operator-test', '', world, {}, 'quota'];
  const view = { day: '2026-12-04', capYuan: 5, personPercent: 20, totalYuan: 2, unmatchedYuan: 0, rest: 0.25,
    people: [{ personId: 'person:qq:999900000011', label: 'p-aaaaaa', yuan: 1.25, percentOfCap: 25, over: true, grants: 0 }, { personId: 'person:qq:2', label: 'p-bbbbbb', yuan: 0.5, percentOfCap: 10, over: false, grants: 0 }] };
  quota[QUOTA] = { usage: { day: '2026-12-04', rows: [] }, spend: null, consolidation: null, people: view, decisions: open(share('n', { status: 'kept', decidedAt: AT, name: '小明' }), share('o', { status: 'expired', day: '2026-12-03', name: '旧名' })) };
  quota[PEOPLE] = people;
  const q = await harness(quota, () => [200, null]);
  const section = h.nodes(q.render()).find(node => node.type === 'section' && node.props.className === 'bff-card' && h.nodes(node).some(part => part.type === 'h2' && h.textOf(part) === '今天谁用了多少'));
  const rows = h.nodes(h.nodes(section).find(node => node.type === 'table').children[1]).filter(node => node.type === 'tr').map(row => h.textOf(row.children[0]));
  assert.deepEqual(rows.slice(0, 2), ['小明（QQ 99********11）', 'p-bbbbbb']);
  const handled = h.nodes(h.nodes(section).find(node => node.type === 'details')).filter(node => node.type === 'tr' && node.children[0]?.type === 'td').map(row => h.textOf(row.children[1]));
  assert.deepEqual(handled, ['小明（QQ 99********11）', '旧名（QQ 99********11）']);
  assert.ok(!h.textOf(q.render()).includes('999900000011') && !h.textOf(q.render()).includes('person:'));
  // The answer's check: a name is a short string.
  assert.equal(validDecisions(open(share('a', { name: '小明' }))), true);
  for (const name of ['', 3, 'x'.repeat(65)]) assert.equal(validDecisions(open(share('a', { name }))), false, String(name).slice(0, 10));
});

test('the new strings exist in both locales', async () => {
  for (const name of ['zh', 'en']) {
    const flat = {}, walk = (value, prefix) => { for (const [key, entry] of Object.entries(value)) { const path = prefix ? `${prefix}.${key}` : key; if (typeof entry === 'string') flat[path] = entry; else walk(entry, path); } };
    walk(JSON.parse(await readFile(new URL(`./locale/${name}.json`, import.meta.url), 'utf8')), '');
    for (const key of ['title', 'personShare', 'personShareNoUsage', 'budget', 'budgetNoUsage', 'grant', 'keep', 'ack', 'notNoticed', 'unavailable', 'stale', 'refused', 'settled', 'granted', 'kept', 'acknowledged', 'expired', 'wholeDay', 'columns.time', 'columns.who', 'columns.result'])
      assert.equal(typeof flat[`decisions.${key}`], 'string', `${name} decisions.${key}`);
    for (const key of ['title', 'unavailable', 'share', 'total', 'over', 'unmatched', 'rest', 'restShort', ...['who', 'yuan', 'percent', 'share', 'grants'].map(column => `columns.${column}`)]) assert.equal(typeof flat[`spendPeople.${key}`], 'string', `${name} spendPeople.${key}`);
    for (const key of ['title', 'intro', 'entry.share', 'entry.grant', 'entry.rest']) assert.equal(typeof flat[`quotaGuide.${key}`], 'string', `${name} quotaGuide.${key}`);
  }
});
