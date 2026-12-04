// The host timezone must not matter: run everything from a non-Beijing zone.
process.env.TZ = 'America/Los_Angeles';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createModelGateway } from './server.mjs';
import { CN_HOLIDAYS, DEFAULT_PRICING, beijingDay, createSpendMeter, isPeak, parseUsage, usageCost, validSpendSettings, validPricing } from './spend.mjs';

const operator = 'operator-test-token-with-no-real-credential', infer = 'inference-test-token-with-no-real-credential';
const hash = value => createHash('sha256').update(value).digest('hex');
async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fish-spend-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
// Monday 2026-11-09 in Beijing.
const BJ = (hhmm, day = '2026-11-09') => Date.parse(`${day}T${hhmm}:00+08:00`);

test('peak/off-peak windows and the day boundary follow Beijing time, not the host zone', () => {
  assert.equal(new Date(0).getTimezoneOffset() !== -480, true, 'host zone is not Beijing');
  assert.equal(isPeak(DEFAULT_PRICING, BJ('09:00')), true);
  assert.equal(isPeak(DEFAULT_PRICING, BJ('11:59')), true);
  assert.equal(isPeak(DEFAULT_PRICING, BJ('12:00')), false);
  assert.equal(isPeak(DEFAULT_PRICING, BJ('14:30')), true);
  assert.equal(isPeak(DEFAULT_PRICING, BJ('18:00')), false);
  assert.equal(isPeak(DEFAULT_PRICING, BJ('08:59')), false);
  assert.equal(isPeak(DEFAULT_PRICING, BJ('10:00', '2026-11-08')), false, 'Sunday is off-peak');
  assert.equal(isPeak({ ...DEFAULT_PRICING, peak: { ...DEFAULT_PRICING.peak, offPeakDates: ['2026-11-09'] } }, BJ('10:00')), false, 'listed holiday');
  assert.equal(beijingDay(Date.parse('2026-11-08T15:59:59Z')), '2026-11-08');
  assert.equal(beijingDay(Date.parse('2026-11-08T16:00:00Z')), '2026-11-09');
});

test('usage parsing counts cache hits, misses and reasoning output at the window price', () => {
  const usage = parseUsage({ prompt_tokens: 3000, prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 2000, completion_tokens: 3000, completion_tokens_details: { reasoning_tokens: 2500 } });
  assert.deepEqual(usage, { cacheHit: 1000, cacheMiss: 2000, output: 3000, reasoning: 2500 });
  // flash peak: 1000×0.04 + 2000×2 + 3000×8 = 28040 micro-yuan; off-peak is half.
  assert.equal(usageCost(DEFAULT_PRICING, 'deepseek-flash', usage, BJ('10:00')), 28040);
  assert.equal(usageCost(DEFAULT_PRICING, 'deepseek-flash', usage, BJ('20:00')), 14020);
  assert.equal(usageCost(DEFAULT_PRICING, 'deepseek-v4-pro', usage, BJ('10:00')), 1000 * 0.3 + 2000 * 9 + 3000 * 27);
  assert.deepEqual(parseUsage({ prompt_tokens: 10, completion_tokens: 5 }), { cacheHit: 0, cacheMiss: 10, output: 5, reasoning: 0 });
  assert.equal(parseUsage({}), null);
  assert.equal(validPricing(DEFAULT_PRICING), true);
  assert.equal(validPricing({ ...DEFAULT_PRICING, peak: { ...DEFAULT_PRICING.peak, windows: [['12:00', '09:00']] } }), false);
});

test('each category is refused from the same tier as before the stop table was derived from the declarations', async t => {
  // The table spend.mjs had written by hand; every category is tried at every tier against it.
  const before = { proactive: 'reduced', group: 'restricted', maintenance: 'restricted', vision: 'restricted', web: 'restricted', generation: 'restricted', activity: 'restricted', conversation: 'exhausted' };
  const ORDER = ['normal', 'reduced', 'restricted', 'exhausted'], held = { normal: 0, reduced: 600000, restricted: 800000, exhausted: 1000000 };
  for (const tier of ORDER) {
    const dir = await directory(t);
    const files = { stateFile: path.join(dir, 'spend.json'), settingsFile: path.join(dir, 'spend-settings.json'), pricingFile: path.join(dir, 'model-pricing.json') };
    await fs.writeFile(files.settingsFile, JSON.stringify({ dailyCapYuan: 1, reducedPercent: 60, restrictedPercent: 80 }), { mode: 0o600 });
    const meter = createSpendMeter({ ...files, clock: () => BJ('20:00') });
    await meter.start();
    await meter.reserve('conversation', () => held[tier]);
    assert.equal(meter.status().tier, tier);
    for (const category of Object.keys(before)) {
      const refused = await meter.reserve(category, () => 0).then(handle => meter.settle(handle, 0, { charge: false }).then(() => false), error => { assert.equal(error.code, 'BUDGET_EXHAUSTED'); return true; });
      assert.equal(refused, ORDER.indexOf(tier) >= ORDER.indexOf(before[category]), `${category} at ${tier}`);
    }
    assert.deepEqual(Object.keys(meter.status().byTier).sort(), Object.keys(before).sort());
  }
});

test('meter rolls over at Beijing midnight and charges reservations that never report usage', async t => {
  const dir = await directory(t);
  let now = Date.parse('2026-11-08T15:50:00Z'); // 23:50 Sunday in Beijing (off-peak)
  const files = { stateFile: path.join(dir, 'spend.json'), settingsFile: path.join(dir, 'spend-settings.json'), pricingFile: path.join(dir, 'model-pricing.json') };
  const meter = createSpendMeter({ ...files, clock: () => now });
  await meter.start();
  assert.deepEqual(JSON.parse(await fs.readFile(files.pricingFile, 'utf8')), DEFAULT_PRICING, 'missing price table is written with verified defaults');
  assert.equal((await fs.stat(files.pricingFile)).mode & 0o777, 0o600);
  const usage = { cacheHit: 0, cacheMiss: 100000, output: 0 };
  let handle = await meter.reserve('conversation', () => 50000);
  assert.equal(meter.status().reservedYuan, 0.05);
  await meter.settle(handle, usageCost(handle.pricing, 'deepseek-flash', usage, handle.at));
  assert.deepEqual([meter.status().day, meter.status().spentYuan, meter.status().reservedYuan, meter.status().window], ['2026-11-08', 0.1, 0, 'offPeak']);
  handle = await meter.reserve('maintenance', () => 30000);
  await meter.settle(handle, null); // no usage reported: the reservation is charged
  assert.equal(meter.status().spentYuan, 0.13); assert.equal(meter.status().unreportedUsage, 1);
  assert.deepEqual(meter.status().byTier, { conversation: 0.1, maintenance: 0.03, vision: 0, web: 0, generation: 0, proactive: 0, group: 0, activity: 0 });
  // A reservation still in flight at midnight is carried into the new day.
  handle = await meter.reserve('conversation', () => 20000);
  now = Date.parse('2026-11-09T02:00:00Z'); // Monday 10:00 in Beijing: new day, peak
  assert.deepEqual([meter.status().day, meter.status().spentYuan, meter.status().reservedYuan, meter.status().window], ['2026-11-09', 0, 0.02, 'peak']);
  await meter.settle(handle, 10000);
  assert.deepEqual([meter.status().spentYuan, meter.status().reservedYuan], [0.01, 0]);
  // A provider error releases the reservation without charge.
  handle = await meter.reserve('web', () => 5000); await meter.settle(handle, 5000, { charge: false });
  assert.equal(meter.status().spentYuan, 0.01);
  // A reservation held across a restart is charged on the next start.
  await meter.reserve('conversation', () => 40000);
  const restarted = createSpendMeter({ ...files, clock: () => now });
  await restarted.start();
  assert.deepEqual([restarted.status().spentYuan, restarted.status().reservedYuan], [0.05, 0]);
});

test('token totals: per Beijing day, only charged calls with reported usage, kept across a restart', async t => {
  const dir = await directory(t);
  let now = Date.parse('2026-11-08T15:50:00Z'); // 23:50 Sunday in Beijing
  const files = { stateFile: path.join(dir, 'spend.json'), settingsFile: path.join(dir, 'spend-settings.json'), pricingFile: path.join(dir, 'model-pricing.json') };
  const meter = createSpendMeter({ ...files, clock: () => now });
  await meter.start();
  const zero = { requests: 0, cacheHit: 0, cacheMiss: 0, output: 0, reasoning: 0 };
  assert.deepEqual(meter.status().tokens, zero);
  const usage = parseUsage({ prompt_tokens: 3000, prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 2000, completion_tokens: 600, completion_tokens_details: { reasoning_tokens: 450 } });
  const call = async (options, cost = 100) => meter.settle(await meter.reserve('conversation', () => 1000), cost, options);
  await call({ usage }); await call({ usage });
  await call({}, null);                      // usage never reported: charged, no tokens
  await call({ charge: false, usage });      // provider error: released, no tokens
  assert.deepEqual(meter.status().tokens, { requests: 2, cacheHit: 2000, cacheMiss: 4000, output: 1200, reasoning: 900 });
  assert.equal(meter.status().spentYuan, 0.0012, 'the totals do not change what is charged');
  const restarted = createSpendMeter({ ...files, clock: () => now });
  await restarted.start();
  assert.deepEqual(restarted.status().tokens, { requests: 2, cacheHit: 2000, cacheMiss: 4000, output: 1200, reasoning: 900 });
  now = Date.parse('2026-11-08T16:00:00Z'); // Beijing midnight
  assert.deepEqual([restarted.status().day, restarted.status().tokens], ['2026-11-09', zero]);
  // A state file written by a release without token totals (or with a damaged field) still loads.
  await fs.writeFile(files.stateFile, JSON.stringify({ schema: 1, day: '2026-11-09', spentMicros: 5, reservedMicros: 0, byTier: {}, calls: 1, unreported: 0, tokens: { requests: -1 } }), { mode: 0o600 });
  const older = createSpendMeter({ ...files, clock: () => now });
  await older.start();
  assert.deepEqual([older.status().calls, older.status().tokens], [1, zero]);
});

test('tiers: reduced stops proactive, restricted stops maintenance/vision/web/activity, exhausted stops everything', async t => {
  const dir = await directory(t);
  const meter = createSpendMeter({ stateFile: path.join(dir, 's.json'), settingsFile: path.join(dir, 'ss.json'), pricingFile: path.join(dir, 'p.json'), clock: () => BJ('20:00') });
  await meter.start();
  await meter.updateSettings({ dailyCapYuan: 1 });
  const spendTo = async yuan => { const h = await meter.reserve('conversation', () => 0); await meter.settle(h, yuan * 1e6 - meter.status().spentYuan * 1e6); };
  const allowed = async category => { try { await meter.settle(await meter.reserve(category, () => 0), 0, { charge: false }); return true; } catch (error) { assert.equal(error.code, 'BUDGET_EXHAUSTED'); return false; } };
  const matrix = async () => Object.fromEntries(await Promise.all(['proactive', 'maintenance', 'vision', 'web', 'activity', 'conversation'].map(async c => [c, await allowed(c)])));
  assert.deepEqual(await matrix(), { proactive: true, maintenance: true, vision: true, web: true, activity: true, conversation: true });
  await spendTo(0.6); assert.equal(meter.status().tier, 'reduced');
  assert.deepEqual(await matrix(), { proactive: false, maintenance: true, vision: true, web: true, activity: true, conversation: true });
  await spendTo(0.8); assert.equal(meter.status().tier, 'restricted');
  assert.deepEqual(await matrix(), { proactive: false, maintenance: false, vision: false, web: false, activity: false, conversation: true });
  await spendTo(1); assert.equal(meter.status().tier, 'exhausted');
  assert.deepEqual(await matrix(), { proactive: false, maintenance: false, vision: false, web: false, activity: false, conversation: false });
  // Raising the cap takes effect immediately.
  await meter.updateSettings({ dailyCapYuan: 10 });
  assert.equal(meter.status().tier, 'normal'); assert.equal(await allowed('maintenance'), true);
});

test('spend settings are validated and persisted', async t => {
  const dir = await directory(t);
  const files = { stateFile: path.join(dir, 's.json'), settingsFile: path.join(dir, 'ss.json'), pricingFile: path.join(dir, 'p.json') };
  const meter = createSpendMeter(files); await meter.start();
  assert.deepEqual(meter.settings(), { dailyCapYuan: 5, reducedPercent: 60, restrictedPercent: 80, personPercent: 40 });
  for (const bad of [{ dailyCapYuan: 0 }, { dailyCapYuan: -1 }, { dailyCapYuan: '5' }, { reducedPercent: 0 }, { reducedPercent: 80 }, { restrictedPercent: 100 }, { reducedPercent: 90, restrictedPercent: 85 }, { other: 1 }])
    await assert.rejects(meter.updateSettings(bad), { code: 'INVALID_REQUEST' }, JSON.stringify(bad));
  assert.equal(validSpendSettings({ dailyCapYuan: 0.01, reducedPercent: 1, restrictedPercent: 99 }), true);
  await meter.updateSettings({ dailyCapYuan: 2.5, reducedPercent: 50, restrictedPercent: 70 });
  const again = createSpendMeter(files); await again.start();
  assert.deepEqual(again.settings(), { dailyCapYuan: 2.5, reducedPercent: 50, restrictedPercent: 70, personPercent: 40 });
  assert.equal((await fs.stat(files.settingsFile)).mode & 0o777, 0o600);
  // An unreadable price table falls back to peak prices at every hour.
  await fs.writeFile(files.pricingFile, '{"schema":1}', { mode: 0o600 });
  await again.settle(await again.reserve('conversation', () => 0), 0, { charge: false });
  assert.equal(again.status().pricing, 'fallback');
});

function request(socketPath, route, body, token, method = 'POST') {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method, agent: false, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('error', reject);
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }); });
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
test('gateway forces include_usage, meters chat by reported usage, exposes /spend and honors a new cap at once', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fish-spend-')), calls = [];
  const usage = { prompt_tokens: 1200, prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 200, completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 400 } };
  const sse = `data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":${JSON.stringify(usage)}}\n\ndata: [DONE]\n\n`;
  let mode = 'ok';
  const gateway = createModelGateway({ settingsFile: path.join(dir, 'settings.json'), inferenceSocket: path.join(dir, 'infer.sock'), controlSocket: path.join(dir, 'control.sock'),
    inferenceTokenHash: hash(infer), operatorTokenHash: hash(operator), worldStatus: async () => ({ paused: false }), clock: () => BJ('10:00'),
    fetchImpl: async (url, options) => { calls.push(JSON.parse(options.body)); return mode === 'error' ? new Response('no', { status: 500 }) : new Response(mode === 'nousage' ? 'data: [DONE]\n\n' : sse); } });
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'synthetic-key-not-a-real-secret' }), { mode: 0o600 });
  // The directory goes only after the gateway has closed: a call is written down after its response.
  await gateway.start(); t.after(async () => { await gateway.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const control = (route, body, method) => request(path.join(dir, 'control.sock'), route, body, operator, method);
  const chat = body => request(path.join(dir, 'infer.sock'), '/v1/chat/completions', body, infer);
  const settled = async expected => { for (let i = 0; i < 50 && (await control('/spend', undefined, 'GET')).json().value.calls !== expected; i++) await new Promise(r => setTimeout(r, 10)); return (await control('/spend', undefined, 'GET')).json().value; };
  const prompt = { model: 'deepseek', messages: [{ role: 'user', content: 'synthetic' }], stream: true };
  const result = await chat(prompt);
  assert.equal(result.status, 200); assert.equal(result.text, sse, 'bytes pass through unchanged');
  assert.deepEqual(calls[0].stream_options, { include_usage: true });
  let spend = await settled(1);
  // Peak flash: 1000×0.04 + 200×2 + 500×8 = 4440 micro-yuan.
  assert.deepEqual([spend.spentYuan, spend.reservedYuan, spend.byTier.conversation, spend.window, spend.tier, spend.capYuan, spend.day, spend.pricing], [0.00444, 0, 0.00444, 'peak', 'normal', 5, '2026-11-09', 'file']);
  assert.deepEqual(spend.tokens, { requests: 1, cacheHit: 1000, cacheMiss: 200, output: 500, reasoning: 400 }, 'the day totals the reported usage');
  mode = 'nousage';
  await chat(prompt);
  spend = await settled(2);
  assert.ok(spend.spentYuan > 0.00444 && spend.unreportedUsage === 1, 'unreported usage charges the reservation');
  mode = 'error';
  assert.equal((await chat(prompt)).status, 502);
  assert.equal((await settled(2)).calls, 2, 'provider errors are released');
  assert.deepEqual((await settled(2)).tokens, { requests: 1, cacheHit: 1000, cacheMiss: 200, output: 500, reasoning: 400 }, 'unreported usage and provider errors add no tokens');
  // Settings: validated, then applied to the next call without a restart.
  assert.equal((await control('/spend/settings', { dailyCapYuan: 0 })).status, 400);
  assert.equal((await control('/spend/settings', { reducedPercent: 90, restrictedPercent: 80 })).status, 400);
  assert.equal((await control('/spend/settings', { dailyCapYuan: 0.01 })).json().value.tier, 'exhausted');
  mode = 'ok';
  const before = calls.length, refused = await chat(prompt);
  assert.equal(refused.status, 429); assert.equal(refused.json().error.code, 'BUDGET_EXHAUSTED');
  assert.equal((await request(path.join(dir, 'infer.sock'), '/v1/memory/completions', { model: 'deepseek', messages: [{ role: 'user', content: 'x' }], stream: false }, infer)).status, 429);
  assert.equal((await request(path.join(dir, 'infer.sock'), '/v1/web/search', { query: 'x' }, infer)).status, 429);
  assert.equal(calls.length, before, 'no provider call once the cap is reached');
  assert.equal((await control('/spend/settings', { dailyCapYuan: 5, reducedPercent: 60, restrictedPercent: 80 })).json().value.tier, 'normal');
  assert.equal((await chat(prompt)).status, 200);
});

test('statutory holidays are off-peak all day; make-up weekends and years without data follow the weekday rule', async t => {
  const peak = (day, hhmm = '10:00') => isPeak(DEFAULT_PRICING, BJ(hhmm, day));
  assert.deepEqual([CN_HOLIDAYS[2026].length, CN_HOLIDAYS[2027].length, new Set(DEFAULT_PRICING.peak.offPeakDates).size], [33, 29, 62]);
  assert.equal(validPricing(DEFAULT_PRICING), true);
  // 2026 (国办发明电〔2025〕7号): first and last day of each holiday, on weekdays.
  for (const day of ['2026-01-01', '2026-01-02', '2026-02-16', '2026-02-23', '2026-04-06', '2026-05-01', '2026-05-05', '2026-06-19', '2026-09-25', '2026-10-01', '2026-10-07']) assert.equal(peak(day), false, day);
  // 2027 (国办发明电〔2026〕10号).
  for (const day of ['2027-01-01', '2027-02-05', '2027-02-12', '2027-04-05', '2027-05-03', '2027-05-05', '2027-06-09', '2027-09-15', '2027-10-01', '2027-10-07']) assert.equal(peak(day), false, day);
  // The working days around them are peak; make-up Saturdays/Sundays stay off-peak (weekend rule).
  for (const day of ['2026-01-05', '2026-02-13', '2026-02-24', '2026-04-07', '2026-05-06', '2026-06-22', '2026-09-28', '2026-10-08', '2027-01-04', '2027-02-04', '2027-02-15', '2027-06-08', '2027-06-10', '2027-09-14', '2027-10-08']) assert.equal(peak(day), true, day);
  for (const day of ['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10', '2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09']) assert.equal(peak(day), false, day);
  // No data for 2028: National Day on a weekday is charged at peak price (never undercounted).
  assert.equal(peak('2028-10-02'), true);
  assert.equal(usageCost(DEFAULT_PRICING, 'deepseek-flash', { cacheHit: 0, cacheMiss: 1000, output: 1000 }, BJ('10:00', '2026-10-01')), 5000);
  assert.equal(usageCost(DEFAULT_PRICING, 'deepseek-flash', { cacheHit: 0, cacheMiss: 1000, output: 1000 }, BJ('10:00', '2026-10-08')), 10000);

  // An existing price file from before the holiday data (offPeakDates: []) keeps its prices and gains the holidays.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fish-spend-'));
  t.after(async () => { assert.equal(path.dirname(dir), os.tmpdir()); await fs.rm(dir, { recursive: true }); });
  const old = { ...DEFAULT_PRICING, verifiedAt: '2026-11-08', peak: { ...DEFAULT_PRICING.peak, offPeakDates: ['2026-11-12'] } };
  await fs.writeFile(path.join(dir, 'model-pricing.json'), JSON.stringify(old), { mode: 0o600 });
  let now = BJ('10:00', '2026-10-01');
  const meter = createSpendMeter({ stateFile: path.join(dir, 'spend.json'), settingsFile: path.join(dir, 'spend-settings.json'), pricingFile: path.join(dir, 'model-pricing.json'), clock: () => now });
  await meter.start(); t.after(() => meter.close());
  assert.deepEqual([meter.status().pricing, meter.status().window], ['file', 'offPeak']);
  now = BJ('10:00', '2026-11-12'); assert.equal(meter.status().window, 'offPeak', 'a date listed in the file still counts');
  now = BJ('10:00', '2026-11-13'); assert.equal(meter.status().window, 'peak');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'model-pricing.json'), 'utf8')), old, 'the operator file is not rewritten');
});

test('a person\'s share: their tag is stopped at personPercent of the cap while others and untagged calls go on; it survives a restart and an older settings file', async t => {
  const dir = await directory(t);
  const files = { stateFile: path.join(dir, 's.json'), settingsFile: path.join(dir, 'ss.json'), pricingFile: path.join(dir, 'p.json') };
  await fs.writeFile(files.settingsFile, JSON.stringify({ dailyCapYuan: 1, reducedPercent: 60, restrictedPercent: 80 }), { mode: 0o600 });
  let now = BJ('10:00');
  const meter = createSpendMeter({ ...files, clock: () => now }); await meter.start();
  const ann = 'A'.repeat(22), bob = 'B'.repeat(22), spend = async (tag, micros, of = meter) => of.settle(await of.reserve('conversation', () => micros, tag), micros);
  assert.equal(meter.settings().personPercent, 40);
  await spend(ann, 390000);
  // Held for a call in flight counts as well; once settled, only what was charged stays.
  const held = await meter.reserve('conversation', () => 50000, ann);
  await assert.rejects(meter.reserve('conversation', () => 1, ann), { code: 'PERSON_SPEND_LIMIT' });
  await meter.settle(held, 0, { charge: false });
  await spend(ann, 10000);
  await assert.rejects(meter.reserve('vision', () => 1, ann), { code: 'PERSON_SPEND_LIMIT' });
  await spend(bob, 1000); await spend(undefined, 1000); await spend('not a tag', 1000);
  assert.deepEqual(meter.status().person, { percent: 40, over: 1 });
  assert.deepEqual(JSON.parse(await fs.readFile(files.stateFile, 'utf8')).byPerson, { [ann]: 400000, [bob]: 1000 });
  assert.doesNotMatch(JSON.stringify(meter.status()), new RegExp(ann));
  const again = createSpendMeter({ ...files, clock: () => now }); await again.start();
  await assert.rejects(again.reserve('conversation', () => 1, ann), { code: 'PERSON_SPEND_LIMIT' });
  for (const bad of [0, 101, '40', null]) await assert.rejects(again.updateSettings({ personPercent: bad }), { code: 'INVALID_REQUEST' }, String(bad));
  await again.updateSettings({ personPercent: 50 });
  await spend(ann, 1000, again);
  // The tiers come first: an exhausted cap is said as such to everybody.
  await again.updateSettings({ dailyCapYuan: 0.01 });
  await assert.rejects(again.reserve('conversation', () => 1, ann), { code: 'BUDGET_EXHAUSTED' });
  await again.updateSettings({ dailyCapYuan: 1 });
  // The next Beijing day starts every tag empty.
  now += 86400000;
  assert.deepEqual(again.status().person, { percent: 50, over: 0 });
});

test('gateway: the person header limits ordinary chat, vision, web and activity work only; it never goes to the provider', async t => {
  const dir = await directory(t), infer = 'inference-token-for-test-000000000000', operator = 'operator-token-for-test-0000000000000', hash = value => createHash('sha256').update(value).digest('hex'), sent = [];
  const gateway = createModelGateway({ settingsFile: path.join(dir, 'settings.json'), inferenceSocket: path.join(dir, 'infer.sock'), controlSocket: path.join(dir, 'control.sock'),
    inferenceTokenHash: hash(infer), operatorTokenHash: hash(operator), worldStatus: async () => ({ paused: false }), clock: () => BJ('10:00'),
    fetchImpl: async (url, options) => { sent.push(options.headers); return new Response(JSON.stringify(String(url).includes('tools') ? { results: [] } : { choices: [{ message: { content: 'MOCK' } }], usage: { prompt_tokens: 1000, completion_tokens: 1000 } })); } });
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'synthetic-key-not-a-real-secret' }), { mode: 0o600 });
  await gateway.start(); t.after(async () => { await gateway.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const call = (route, body, headers = {}, token = infer, socket = 'infer.sock') => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, socket), path: route, method: body === undefined ? 'GET' : 'POST', agent: false, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers } }, res => {
      let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw) }));
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const tag = 'T'.repeat(22), person = { 'x-companion-person': tag }, chat = { model: 'deepseek', messages: [{ role: 'user', content: 'synthetic' }], stream: false };
  // A share of the cap so small that one call uses it up.
  assert.equal((await call('/spend/settings', { dailyCapYuan: 100, personPercent: 1 }, {}, operator, 'control.sock')).status, 200);
  await call('/spend/settings', { dailyCapYuan: 0.5 }, {}, operator, 'control.sock');
  assert.equal((await call('/v1/chat/completions', chat, person)).status, 200);
  for (const [route, body] of [['/v1/chat/completions', chat], ['/v1/activity/completions', chat], ['/v1/web/search', { query: 'x' }]]) {
    const refused = await call(route, body, person);
    assert.deepEqual([route, refused.status, refused.json.error.code], [route, 429, 'PERSON_SPEND_LIMIT']);
  }
  assert.equal(sent.length, 1);
  // Nobody else is: another tag, no tag, maintenance, a run she starts herself, a group turn.
  assert.equal((await call('/v1/chat/completions', chat, { 'x-companion-person': 'U'.repeat(22) })).status, 200);
  assert.equal((await call('/v1/chat/completions', chat)).status, 200);
  assert.equal((await call('/v1/memory/completions', chat, person)).status, 200);
  for (const run of ['initiated', 'group']) assert.equal((await call('/v1/chat/completions', chat, { ...person, 'x-companion-run': run })).status, 200, run);
  for (const headers of sent) assert.deepEqual(Object.keys(headers).sort(), ['authorization', 'content-type']);
  const status = (await call('/spend', undefined, {}, operator, 'control.sock')).json.value;
  assert.deepEqual([status.person.percent, status.person.over >= 1], [1, true]);
});

test('an extra share: the operator lets one tag go on to another personPercent of the cap for the rest of its day; the cap itself still stops it', async t => {
  const dir = await directory(t);
  const files = { stateFile: path.join(dir, 's.json'), settingsFile: path.join(dir, 'ss.json'), pricingFile: path.join(dir, 'p.json') };
  let now = BJ('10:00');
  const meter = createSpendMeter({ ...files, clock: () => now }); await meter.start();
  await meter.updateSettings({ dailyCapYuan: 1 });
  const ann = 'A'.repeat(22), bob = 'B'.repeat(22), spend = async (tag, micros, of = meter) => of.settle(await of.reserve('conversation', () => micros, tag), micros);
  await spend(ann, 400000); await spend(bob, 400000);
  await assert.rejects(meter.reserve('conversation', () => 1, ann), { code: 'PERSON_SPEND_LIMIT' });
  assert.deepEqual(meter.people(), { day: '2026-11-09', capYuan: 1, personPercent: 40, totalYuan: 0.8,
    tags: [{ tag: ann, yuan: 0.4, grants: 0, over: true }, { tag: bob, yuan: 0.4, grants: 0, over: true }] });
  await meter.grant(ann);
  // Ann goes on; Bob, who was given nothing, does not.
  await spend(ann, 100000);
  await assert.rejects(meter.reserve('conversation', () => 1, bob), { code: 'PERSON_SPEND_LIMIT' });
  assert.deepEqual(meter.people().tags[0], { tag: ann, yuan: 0.5, grants: 1, over: false });
  assert.deepEqual(meter.status().person, { percent: 40, over: 1 });
  // The day's cap stops everybody, an extra share or not.
  await spend(undefined, 100000);
  await assert.rejects(meter.reserve('conversation', () => 1, ann), { code: 'BUDGET_EXHAUSTED' });
  for (const bad of ['short', 1, null, undefined]) await assert.rejects(meter.grant(bad), { code: 'INVALID_REQUEST' });
  // Kept across a restart; at most MAX_GRANTS a tag a day.
  const again = createSpendMeter({ ...files, clock: () => now }); await again.start();
  assert.equal(again.people().tags[0].grants, 1);
  for (let i = 1; i < 10; i++) await again.grant(ann);
  await assert.rejects(again.grant(ann), { code: 'INVALID_REQUEST' });
  // The next Beijing day forgets every share given.
  now += 86400000;
  assert.deepEqual(again.people(), { day: '2026-11-10', capYuan: 1, personPercent: 40, totalYuan: 0, tags: [] });
  assert.deepEqual(JSON.parse(await fs.readFile(files.stateFile, 'utf8')).grants, { [ann]: 10 });
  await again.grant(bob);
  assert.deepEqual(JSON.parse(await fs.readFile(files.stateFile, 'utf8')).grants, { [bob]: 1 });
});

test('gateway control: the day by tag and an extra share, on the operator socket only', async t => {
  const dir = await directory(t), infer = 'inference-token-for-test-000000000000', operator = 'operator-token-for-test-0000000000000', hash = value => createHash('sha256').update(value).digest('hex');
  const gateway = createModelGateway({ settingsFile: path.join(dir, 'settings.json'), inferenceSocket: path.join(dir, 'infer.sock'), controlSocket: path.join(dir, 'control.sock'),
    inferenceTokenHash: hash(infer), operatorTokenHash: hash(operator), worldStatus: async () => ({ paused: false }), clock: () => BJ('10:00'),
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'MOCK' } }], usage: { prompt_tokens: 1000, completion_tokens: 1000 } })) });
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'synthetic-key-not-a-real-secret' }), { mode: 0o600 });
  await gateway.start(); t.after(async () => { await gateway.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const call = (route, body, headers = {}, token = infer, socket = 'infer.sock') => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, socket), path: route, method: body === undefined ? 'GET' : 'POST', agent: false, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers } }, res => {
      let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw) }));
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const tag = 'T'.repeat(22), person = { 'x-companion-person': tag }, chat = { model: 'deepseek', messages: [{ role: 'user', content: 'synthetic' }], stream: false };
  await call('/spend/settings', { dailyCapYuan: 100, personPercent: 1 }, {}, operator, 'control.sock');
  // A share of ¥0.0075: one call (¥0.01) is over it, one extra share (¥0.015 in all) is not.
  await call('/spend/settings', { dailyCapYuan: 0.75 }, {}, operator, 'control.sock');
  assert.equal((await call('/v1/chat/completions', chat, person)).status, 200);
  assert.equal((await call('/v1/chat/completions', chat, person)).json.error.code, 'PERSON_SPEND_LIMIT');
  const people = (await call('/spend/people', undefined, {}, operator, 'control.sock')).json.value;
  assert.deepEqual([people.tags.length, people.tags[0].tag, people.tags[0].over, people.tags[0].grants], [1, tag, true, 0]);
  // Not on the inference socket, not with the inference token; the plain status never carries a tag.
  assert.equal((await call('/spend/people', undefined, {}, infer, 'infer.sock')).status, 404);
  assert.equal((await call('/spend/grant', { tag }, {}, infer, 'infer.sock')).status, 404);
  assert.equal((await call('/spend/people', undefined, {}, infer, 'control.sock')).status, 401);
  assert.doesNotMatch(JSON.stringify((await call('/spend', undefined, {}, operator, 'control.sock')).json), new RegExp(tag));
  assert.equal((await call('/spend/grant', { tag, more: 1 }, {}, operator, 'control.sock')).status, 400);
  assert.equal((await call('/spend/grant', { tag: 'x' }, {}, operator, 'control.sock')).status, 400);
  const granted = await call('/spend/grant', { tag }, {}, operator, 'control.sock');
  assert.deepEqual([granted.status, granted.json.value.tags[0].grants], [200, 1]);
  assert.equal((await call('/v1/chat/completions', chat, person)).status, 200);
});
