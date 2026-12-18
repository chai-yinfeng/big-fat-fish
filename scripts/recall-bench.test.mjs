import test from 'node:test';
import assert from 'node:assert/strict';
import { runBench, formatResult, CONFIGS } from './recall-bench.mjs';
import { PEOPLE, ITEMS, DECOYS, CASES, TAGS } from './recall-bench-data.mjs';

test('the invented data is consistent: fake accounts, unique IDs, labels that exist, belong to the person and are older than the case', () => {
  assert.ok(PEOPLE.length >= 3 && CASES.length >= 60 && CASES.length <= 100);
  for (const person of PEOPLE) assert.match(person.uid, /^9999\d{8}$/);
  const items = [...Object.values(ITEMS).flat(), ...DECOYS], byId = new Map(items.map(item => [item.id, item]));
  assert.equal(byId.size, items.length);
  assert.equal(new Set(CASES.map(item => item.id)).size, CASES.length);
  for (const [person, list] of Object.entries(ITEMS)) for (const item of list) {
    assert.ok(item.id.startsWith(person + '-'), item.id);
    if (item.replaces) assert.equal(byId.get(item.replaces).key, item.key, item.id);
  }
  for (const item of CASES) {
    assert.ok(item.tags.length && item.tags.every(tag => TAGS.includes(tag)), item.id);
    assert.ok(item.recent.length >= 3 && item.recent.length <= 4 && item.say, item.id);
    for (const id of item.expect) {
      assert.ok(id.startsWith(item.person + '-') && byId.get(id).day < item.day, `${item.id} expects ${id}`);
      assert.ok(!items.some(other => other.replaces === id && other.day < item.day), `${item.id} expects the replaced ${id}`);
    }
  }
});

test('the bench runs every configuration over the real Authority: no leak, metrics in [0, 1]', () => {
  const result = runBench();
  assert.deepEqual(result.configs.map(config => config.id), CONFIGS.map(config => config.id));
  for (const config of result.configs) {
    assert.equal(config.leaks, 0, config.id);
    assert.equal(config.results.length, CASES.length);
    for (const block of [config.overall, ...Object.values(config.byTag)]) for (const field of ['recall6', 'mrr', 'visible']) {
      assert.ok(block[field] === null || (typeof block[field] === 'number' && block[field] >= 0 && block[field] <= 1), `${config.id} ${field}`);
    }
    assert.equal(typeof config.overall.recall6, 'number');
    for (const row of config.results) assert.ok(row.retrieved.length <= result.retrievedItems, row.id);
  }
  assert.match(formatResult(result, { misses: true }), /^recall bench: \d+ cases/);
  assert.throws(() => runBench({ configs: ['nope'] }), /Invalid bench options/);
});
