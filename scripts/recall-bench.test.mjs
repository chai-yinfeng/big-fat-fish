import test from 'node:test';
import assert from 'node:assert/strict';
import { runBench, formatResult, embedFor, CONFIGS, LEXICAL_CONFIGS } from './recall-bench.mjs';
import { fakeEmbed } from '../authority/test/fake-embedder.js';
import { PEOPLE, ITEMS, DECOYS, CASES, TAGS, ALIASES, noiseItems } from './recall-bench-data.mjs';
import { ALIASES as BOUNDS } from '../authority/src/consolidation.js';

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
  // Alias words as consolidation may give them: items that exist, within Authority's floor.
  for (const [id, words] of Object.entries(ALIASES)) assert.ok(byId.has(id) && words.length <= BOUNDS.words && words.every(word => word.length <= BOUNDS.chars), id);
  for (const item of CASES) {
    assert.ok(item.tags.length && item.tags.every(tag => TAGS.includes(tag)), item.id);
    assert.ok(item.recent.length >= 3 && item.recent.length <= 4 && item.say, item.id);
    for (const id of item.expect) {
      assert.ok(id.startsWith(item.person + '-') && byId.get(id).day < item.day, `${item.id} expects ${id}`);
      assert.ok(!items.some(other => other.replaces === id && other.day < item.day), `${item.id} expects the replaced ${id}`);
    }
  }
});

test('the bench runs every configuration over the real Authority: no leak, metrics in [0, 1]', async () => {
  // Semantic configs with the deterministic fake model (the real one is for runs from the command line).
  const embedded = await embedFor(async texts => fakeEmbed(texts));
  assert.ok(embedded.embedMs.length > 0 && embedded.vectors.size > embedded.embedMs.length);
  const result = runBench({ configs: CONFIGS.map(config => config.id), embedded });
  assert.deepEqual(result.configs.map(config => config.id), CONFIGS.map(config => config.id));
  assert.deepEqual(result.skipped, []);
  for (const config of result.configs) assert.equal(config.vectors.n > 0, ['s', 'se', 's2', 'se2', 's2w', 'se2w'].includes(config.id), config.id);
  for (const config of result.configs) {
    assert.equal(config.leaks, 0, config.id);
    assert.equal(config.results.length, CASES.length);
    for (const block of [config.overall, ...Object.values(config.byTag)]) for (const field of ['recall6', 'mrr', 'visible']) {
      assert.ok(block[field] === null || (typeof block[field] === 'number' && block[field] >= 0 && block[field] <= 1), `${config.id} ${field}`);
    }
    assert.equal(typeof config.overall.recall6, 'number');
    for (const row of config.results) assert.ok(row.retrieved.length <= result.retrievedItems, row.id);
  }
  // The earlier lines asked by apart (c) never rank what the message names lower than the message alone (a).
  const [a, c] = ['a', 'c'].map(id => result.configs.find(config => config.id === id));
  for (const tag of ['literal', 'temporal']) assert.ok(c.byTag[tag].mrr >= a.byTag[tag].mrr && c.byTag[tag].recall6 >= a.byTag[tag].recall6, tag);
  assert.ok(c.overall.recall6 >= a.overall.recall6);
  assert.match(formatResult(result, { misses: true }), /^recall bench: \d+ cases/);
  assert.throws(() => runBench({ configs: ['nope'] }), /Invalid bench options/);
  // Without a model the semantic configs are skipped by name, and the default is the lexical ones.
  const plain = runBench({ configs: ['a', 's'] });
  assert.deepEqual([plain.configs.map(config => config.id), plain.skipped], [['a'], ['s']]);
  assert.match(formatResult(plain), /skipped s: no embedding model/);
  assert.deepEqual(LEXICAL_CONFIGS, ['a', 'b', 'c', 'd', 'e']);
});

test('noise and simulated single-character tokens: the same distractors every run, of no real key or name, expected by no case; still no leak', () => {
  assert.deepEqual(noiseItems('xm', 30), noiseItems('xm', 30));
  const keys = new Set(Object.values(ITEMS).flat().map(item => item.key).filter(Boolean));
  for (const item of PEOPLE.flatMap(person => noiseItems(person.key, 30))) {
    assert.ok(!keys.has(item.key) && !CASES.some(entry => entry.expect.includes(item.id)), item.id);
    assert.doesNotMatch([item.value, item.summary].join(' '), /团子|老周|韩老板|May姐|豆包|年年|阿紫|阿杏/);
  }
  const result = runBench({ configs: ['a', 'c'], noise: 5, unigrams: true });
  assert.deepEqual([result.items, result.noise, result.unigrams], [77 + 4 * 5, 5, true]);
  for (const config of result.configs) assert.equal(config.leaks, 0, config.id);
  for (const bad of [{ noise: -1 }, { noise: 1.5 }, { noise: 6000 }, { unigrams: 'yes' }]) assert.throws(() => runBench({ configs: ['a'], ...bad }), /Invalid bench options/);
});
