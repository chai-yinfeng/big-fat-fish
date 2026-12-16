import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole, fakeReact } from './test-harness.mjs';
import { operatorRequest, validUsage, validUsageHistory, validCeilings } from './operator-client.js';

const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const spend = { day: '2026-11-12', timezone: 'Asia/Shanghai', spentYuan: 1.2345, reservedYuan: 0, capYuan: 5, percent: 24.7, tier: 'normal', byTier: { conversation: 1.2, maintenance: 0.0195, vision: 0.01, web: 0.005 }, calls: 3, unreportedUsage: 0, window: 'peak', pricing: 'file', tokens: { requests: 12, cacheHit: 30000, cacheMiss: 10000, output: 4321, reasoning: 3000 } };
const world = { world: { paused: false, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 0, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: false, status: 'unconfigured' }, spend };
const row = (id, title, kind, extra = {}) => ({ id, title, kind, unit: kind === 'paid' && !['vision', 'web'].includes(id) ? 'requests' : 'calls', used: 0, calls: 0, ok: 0, failed: 0, denied: {}, units: {}, busyMs: 0, costYuan: 0, spendCategory: null, ...extra });
const usage = { day: '2026-11-12', timezone: 'Asia/Shanghai', rows: [
  row('chat', '聊天', 'paid', { used: 14, calls: 14, ok: 13, failed: 1, units: { inputTokens: 40000, outputTokens: 4321 }, busyMs: 42000, costYuan: 1.2, denied: { spend_tier: 2 }, spendCategory: 'conversation' }),
  row('consolidation', '后台整合', 'paid', { used: 3, calls: 3, ok: 3, busyMs: 9000, costYuan: 0.0195, spendCategory: 'maintenance' }),
  // Vision past its old daily count (30): counted, never refused for it. A refusal of an older release still reads by its reason.
  row('vision', '看图', 'paid', { used: 42, calls: 42, ok: 42, busyMs: 63000, costYuan: 0.42, denied: { daily_limit: 3, spend_tier: 1 }, spendCategory: 'vision' }),
  row('web', '联网', 'paid', { used: 1, calls: 1, ok: 1, busyMs: 800, costYuan: 0.005, spendCategory: 'web' }),
  row('speech-tts', '语音合成', 'local', { used: 2, calls: 2, ok: 2, units: { chars: 25, audioSeconds: 4.7 }, busyMs: 9400 }),
  row('speech-asr', '语音识别', 'local', { used: 3, calls: 3, ok: 2, failed: 1, units: { audioSeconds: 20 }, busyMs: 3000 }),
] };
const history = { timezone: 'Asia/Shanghai', days: [
  { day: '2026-11-11', rows: { vision: { used: 5, calls: 5, ok: 4, failed: 1, denied: { paused: 1 }, units: {}, busyMs: 5000, costYuan: 0.05 }, chat: { used: 30, calls: 30, ok: 30, failed: 0, denied: {}, units: { inputTokens: 90000, outputTokens: 9000 }, busyMs: 60000, costYuan: 2.5 } } },
  { day: '2026-11-10', rows: { chat: { used: 2, calls: 2, ok: 2, failed: 0, denied: {}, units: {}, busyMs: 3000, costYuan: 0.1 } } },
] };
const consolidation = { day: '2026-11-12', calls: 3, limits: { perDay: 24, perStreamPerDay: 2 }, paused: null, streams: [], staleDigestIds: [] };

function harness(states, responses) {
  const calls = [];
  const { React, rendered } = fakeReact(states);
  const storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} };
  return loadConsole({ window: { location, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout,
    fetch: async (url, options) => { calls.push({ url: url.slice(url.indexOf('3082') + 4), method: options.method, payload: options.body && JSON.parse(options.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, value: responses(url, options) }) }; } })
    .then(loaded => {
      const component = loaded.factory(() => React).WorldConsole;
      const render = () => rendered(() => component({ t: key => key }));
      const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
      const textOf = node => typeof node === 'boolean' || node == null ? '' : typeof node !== 'object' ? String(node) : node.children.map(textOf).join(' ');
      return { render, nodes, calls, textOf };
    });
}
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

test('usage operator paths: reads stay GET; there is no daily limit to change', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => { seen.push(`${options.method} ${url.slice(url.indexOf('3082') + 4)}`); return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }; };
  for (const path of ['/usage', '/usage/history']) await operatorRequest({ location, token: 'operator-test', path, fetchImpl });
  assert.deepEqual(seen, ['GET /usage', 'GET /usage/history']);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/usage/limits', payload: { limits: { vision: 8 } }, fetchImpl }), /unsupported_operator_path/);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/usage', payload: {}, fetchImpl }), /operator_get_required/);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/usage/history', query: { days: 7 }, fetchImpl }), /operator_query_unsupported/);
  assert.equal(validUsage(usage), true); assert.equal(validUsage({ ...usage, rows: [{ ...usage.rows[0], kind: 'x' }] }), false); assert.equal(validUsage({ ...usage, rows: [{ ...usage.rows[0], used: 'x' }] }), false);
  assert.equal(validUsageHistory(history), true); assert.equal(validUsageHistory({ days: [{ day: 1, rows: {} }] }), false);
});

test('quota page: the day’s spend on top, then one row per capability with usage, cost, time, refusals and status', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'quota' };
  states.quota = { usage, spend, consolidation };
  const { render, nodes, textOf } = await harness(states, () => null);
  // `t` returns the key here; a unit or reason without a string of its own is shown by its code.
  const tree = render(), text = JSON.stringify(tree);
  // Spend bar: amount, percent, price window, cache hit rate; no tier marks, the cap is the only line.
  assert.ok(text.includes('¥1.23 / ¥5 (24.7%)') && text.includes('spend.window.peak') && text.includes('spend.tokens.hitRate 75%') && text.includes('spend.tier.normal'));
  assert.deepEqual(nodes(tree).filter(n => n.type === 'b'), []);
  assert.ok(!text.includes('spend.tier.reduced') && !text.includes('spend.tier.restricted'));
  const table = nodes(tree).find(n => n.type === 'table');
  const cells = Object.fromEntries(nodes(table).filter(n => n.type === 'tr' && n.children[0]?.type === 'td').map(n => { const values = n.children.map(textOf).map(value => value.replace(/\s+/g, ' ').trim()); return [values[0], values.slice(1, 7)]; }));
  assert.deepEqual(Object.keys(cells), ['聊天', '后台整合', '看图', '联网', '语音合成', '语音识别'], 'one row per capability, in the ledger’s order, and no row for anything else');
  assert.deepEqual(cells['聊天'], ['quotaPanel.kind.paid', '14 inputTokens 40,000 · outputTokens 4,321', '¥1.20', 'quotaPanel.average 3 s', 'quotaPanel.denied 2 · quotaPanel.failed 1', 'quotaPanel.status.normal quotaPanel.failedToday 1']);
  assert.deepEqual(cells['后台整合'], ['quotaPanel.kind.paid', '3 quotaPanel.batches 3 / 24', '¥0.0195', 'quotaPanel.average 3 s', '—', 'quotaPanel.status.normal']);
  assert.deepEqual(cells['看图'], ['quotaPanel.kind.paid', '42', '¥0.4200', 'quotaPanel.average 1.5 s', 'quotaPanel.denied 4', 'quotaPanel.status.normal']);
  assert.deepEqual(cells['联网'], ['quotaPanel.kind.paid', '1', '¥0.0050', 'quotaPanel.average 800 ms', '—', 'quotaPanel.status.normal']);
  assert.deepEqual(cells['语音合成'], ['quotaPanel.kind.local', '2 chars 25 · audioSeconds 4.7', '—', 'quotaPanel.average 4.7 s · quotaPanel.total 9.4 s · quotaPanel.realtime 2×', '—', 'quotaPanel.status.local']);
  assert.deepEqual(cells['语音识别'], ['quotaPanel.kind.local', '3 audioSeconds 20', '—', 'quotaPanel.average 1 s · quotaPanel.total 3 s · quotaPanel.realtime 0.15×', 'quotaPanel.failed 1', 'quotaPanel.status.local quotaPanel.failedToday 1']);
  for (const absent of ['video', '视频', '主动', '生图', '唱歌']) assert.ok(!text.includes(absent), `no placeholder row for ${absent}`);
  // The status column is the quota's; a row that failed today carries its own mark beside it, in the danger tone.
  const failedMarks = nodes(table).filter(n => n.type === 'span' && textOf(n).includes('quotaPanel.failedToday'));
  assert.deepEqual(failedMarks.map(n => [textOf(n).trim(), n.props.className]), [['quotaPanel.failedToday 1', 'bff-badge danger'], ['quotaPanel.failedToday 1', 'bff-badge danger']]);
  // Below the cap (at 90% too) every row runs; at the cap every paid row is stopped, local ones are not; consolidation's
  // own batches a day (Authority's) still say so.
  states.quota = { usage, spend: { ...spend, percent: 90 }, consolidation };
  const status = () => Object.fromEntries(nodes(nodes(render()).find(n => n.type === 'table')).filter(n => n.type === 'tr' && n.children[0]?.type === 'td').map(n => [textOf(n.children[0]).trim(), textOf(n.children[6]).replace(/\s+/g, ' ').trim()]));
  assert.deepEqual(status(), { '聊天': 'quotaPanel.status.normal quotaPanel.failedToday 1', '后台整合': 'quotaPanel.status.normal', '看图': 'quotaPanel.status.normal', '联网': 'quotaPanel.status.normal', '语音合成': 'quotaPanel.status.local', '语音识别': 'quotaPanel.status.local quotaPanel.failedToday 1' });
  states.quota = { usage, spend: { ...spend, percent: 100, tier: 'exhausted' }, consolidation };
  assert.deepEqual(status(), { '聊天': 'quotaPanel.status.stopped quotaPanel.failedToday 1', '后台整合': 'quotaPanel.status.stopped', '看图': 'quotaPanel.status.stopped', '联网': 'quotaPanel.status.stopped', '语音合成': 'quotaPanel.status.local', '语音识别': 'quotaPanel.status.local quotaPanel.failedToday 1' });
  states.quota = { usage, spend, consolidation: { ...consolidation, paused: 'daily' } };
  assert.equal(status()['后台整合'], 'quotaPanel.status.limitReached');
  // Without spend or consolidation the table still shows.
  states.quota = { usage, spend: null, consolidation: null };
  const bare = JSON.stringify(render());
  assert.ok(bare.includes('spend.unavailable') && bare.includes('语音识别') && !bare.includes('quotaPanel.batches'));
  states.quota = null;
  assert.ok(JSON.stringify(render()).includes('quotaPanel.pending'));
});

test('quota page: a row opens to its refusals by reason and the last 7 days; no row has a limit to change', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'quota' };
  states.quota = { usage, spend, consolidation };
  const { render, nodes, calls, textOf } = await harness(states, url => url.endsWith('/usage/history') ? history : null);
  const openButton = name => nodes(nodes(render()).find(n => n.type === 'table')).filter(n => n.type === 'tr' && n.children[0]?.type === 'td').find(n => textOf(n.children[0]).trim() === name).children[7].children[0];
  openButton('看图').props.onClick();
  await settled();
  assert.deepEqual(calls, [{ url: '/usage/history', method: 'GET', payload: undefined }]);
  assert.equal(states.quotaOpen, 'vision'); assert.deepEqual(states.quotaHistory, history);
  let tree = render(), detail = nodes(tree).find(n => n.props.className === 'bff-quota-detail'), text = textOf(detail).replace(/\s+/g, ' ');
  assert.ok(text.includes('quotaPanel.deniedToday: daily_limit 3 · spend_tier 1'), text);
  // History: only the days this capability was used.
  const days = nodes(detail).filter(n => n.type === 'tr' && n.children[0]?.type === 'td').map(n => n.children.map(textOf).map(value => value.trim()));
  assert.deepEqual(days, [['2026-11-11', '5', '4 / 1', '¥0.0500', 'quotaPanel.average 1 s', 'paused 1']]);
  // No limit form, and nothing is ever posted from here.
  assert.ok(!nodes(detail).some(n => n.type === 'input' || n.type === 'form'));
  // Another row: its history; the history is not read twice.
  openButton('聊天').props.onClick();
  await settled();
  detail = nodes(render()).find(n => n.props.className === 'bff-quota-detail');
  assert.ok(!nodes(detail).some(n => n.type === 'input'));
  assert.deepEqual(nodes(detail).filter(n => n.type === 'tr' && n.children[0]?.type === 'td').map(n => textOf(n.children[0]).trim()), ['2026-11-11', '2026-11-10']);
  assert.equal(calls.filter(call => call.url === '/usage/history').length, 1);
  // A capability never used before: an empty history says so.
  openButton('语音合成').props.onClick();
  assert.ok(textOf(nodes(render()).find(n => n.props.className === 'bff-quota-detail')).includes('quotaPanel.historyEmpty'));
  // Closing the open row.
  openButton('语音合成').props.onClick();
  assert.equal(states.quotaOpen, null);
});

test('quota page strings exist in both locales, for every row, unit, reason and status the ledger can send', async () => {
  for (const locale of ['zh', 'en']) {
    const panel = JSON.parse(await readFile(new URL(`./locale/${locale}.json`, import.meta.url), 'utf8'));
    assert.equal(typeof panel.page.quota, 'string');
    assert.deepEqual(Object.keys(panel.quotaPanel.rows), ['chat', 'consolidation', 'vision', 'web', 'speech-tts', 'speech-asr', 'proactive'], locale);
    assert.deepEqual(Object.keys(panel.quotaPanel.reason), ['daily_limit', 'spend_tier', 'paused', 'quiet_hours', 'cooldown', 'not_configured', 'busy', 'blocked'], locale);
    assert.deepEqual(Object.keys(panel.quotaPanel.units), ['inputTokens', 'outputTokens', 'chars', 'audioSeconds'], locale);
    assert.equal(typeof panel.quotaPanel.status.stopped, 'string', locale);
    for (const key of ['limit', 'limitDefault', 'limitSave', 'limitReset', 'limitHint']) assert.equal(panel.quotaPanel[key], undefined, `${locale} ${key}`);
  }
});

test('ceiling record card: read-only GET, names with their code, today and the kept days; nothing else is sent', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => { seen.push(`${options.method} ${url.slice(url.indexOf('3082') + 4)}`); return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }; };
  await operatorRequest({ location, token: 'operator-test', path: '/ceilings', fetchImpl });
  assert.deepEqual(seen, ['GET /ceilings']);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/ceilings', payload: {}, fetchImpl }), /operator_get_required/);
  const ceilings = { day: '2026-11-12', keptDays: 7, rows: [{ name: 'qq.inbound_text', today: 2, days: 5, lastAt: '2026-11-12T03:00:00.000Z' }] };
  assert.equal(validCeilings(ceilings), true);
  assert.equal(validCeilings({ ...ceilings, rows: [{ ...ceilings.rows[0], name: 'Some Text' }] }), false);
  assert.equal(validCeilings({ ...ceilings, rows: [{ ...ceilings.rows[0], today: -1 }] }), false);
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'quota' };
  states.quota = { usage, spend, consolidation, ceilings };
  const { render, nodes, textOf } = await harness(states, () => null);
  const tree = render(), card = nodes(tree).find(node => node.type === 'section' && textOf(node).includes('ceilings.title'));
  assert.ok(card);
  // (Here `t` returns the key: a name without words of its own shows its code.)
  assert.match(textOf(card), /qq\.inbound_text/); assert.match(textOf(card), / 2 /);
  assert.match(textOf(card), /ceilings\.columns\.today/);
  // Nothing recorded, or not readable: one sentence.
  states.quota = { usage, spend, consolidation, ceilings: { ...ceilings, rows: [] } };
  assert.match(JSON.stringify(render()), /ceilings\.empty/);
  states.quota = { usage, spend, consolidation, ceilings: null };
  assert.match(JSON.stringify(render()), /ceilings\.unavailable/);
  // Every name has its own words in both languages.
  const { CEILING_NAMES } = await import('../authority/src/ceilings.js');
  for (const file of ['zh', 'en']) {
    const names = JSON.parse(await readFile(new URL(`./locale/${file}.json`, import.meta.url), 'utf8')).ceilings.names;
    assert.deepEqual(Object.keys(names).sort(), CEILING_NAMES.map(name => name.replace('.', '_')).sort(), file);
  }
});

test('quota page: each row names the provider that serves it now, and today’s money is added up by provider', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'quota' };
  const served = { ...usage, rows: [...usage.rows.map(item => ({ ...item, provider: item.kind === 'local' ? 'local' : 'deepseek' })),
    row('web-self', '自己联网', 'paid', { used: 2, calls: 2, ok: 2, busyMs: 1600, costYuan: 0.01, spendCategory: 'web', provider: 'deepseek' })] };
  assert.equal(validUsage(served), true);
  assert.equal(validUsage({ ...served, rows: [{ ...served.rows[0], provider: 1 }] }), false);
  states.quota = { usage: served, spend, consolidation, providers: [{ id: 'deepseek', title: 'DeepSeek', configured: true, operations: [], managed: 'model' }] };
  const { render, nodes, textOf } = await harness(states, () => null);
  const tree = render(), table = nodes(tree).find(n => n.type === 'table');
  const kinds = Object.fromEntries(nodes(table).filter(n => n.type === 'tr' && n.children[0]?.type === 'td').map(n => [textOf(n.children[0]).trim(), textOf(n.children[1]).replace(/\s+/g, ' ').trim()]));
  // Paid rows say who serves them; a local row says nothing more than local. Her own web reads are a row of their own.
  assert.deepEqual(kinds, { 聊天: 'quotaPanel.kind.paid DeepSeek', 后台整合: 'quotaPanel.kind.paid DeepSeek', 看图: 'quotaPanel.kind.paid DeepSeek', 联网: 'quotaPanel.kind.paid DeepSeek', 语音合成: 'quotaPanel.kind.local', 语音识别: 'quotaPanel.kind.local', 自己联网: 'quotaPanel.kind.paid DeepSeek' });
  // By provider: the rows each one serves, added up (1.2 + 0.0195 + 0.42 + 0.005 + 0.01); local work costs nothing.
  const card = nodes(tree).find(n => n.type === 'section' && textOf(n).includes('quotaPanel.byProvider'));
  const totals = nodes(card).find(n => n.type === 'dl');
  assert.deepEqual(totals.children.map(n => textOf(n).replace(/\s+/g, ' ').trim()), ['DeepSeek ¥1.65', 'providerKeys.local —']);
  // Without the provider list a row shows the provider's id; a gateway that names no provider shows neither.
  states.quota = { usage: served, spend, consolidation, providers: null };
  assert.ok(JSON.stringify(render()).includes('"deepseek"'));
  states.quota = { usage, spend, consolidation };
  assert.ok(!JSON.stringify(render()).includes('quotaPanel.byProvider'));
});
