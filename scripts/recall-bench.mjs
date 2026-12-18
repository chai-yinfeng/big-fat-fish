#!/usr/bin/env node
// Development-only, deterministic measurement of what memory retrieval brings into a chat turn. No model call, no
// network, no spend. It writes the invented items of scripts/recall-bench-data.mjs into a real Authority (a throwaway
// database), walks the world day by day, and at every labelled case asks Authority's context() the way the
// conversation executor does (capabilities/conversation/agent.js runPrompt), then scores what came back.
//   node scripts/recall-bench.mjs [--json] [--config a,b] [--misses] [--noise N] [--unigrams]
// `--noise N`: N invented everyday distractors per person besides the real items (recall-bench-data.mjs noiseItems),
// to see how ranking holds up in a longer history. `--unigrams`: what single-character tokens would do, simulated in
// the bench's throwaway database only (every CJK character of an item is added to its memory_tokens rows, and the
// query and earlier lines are sent with their characters spaced out, which the tokenizer reads as single characters);
// production tokenization and memory_tokens are untouched.
//
// What is scored: the retrieved items (`memoryIds`, at most RETRIEVED_ITEMS) in their rank order (the injection
// trace's order), plus the continuation block (the person's newest digests, shown without a query). An expected item
// that sits in the continuation block is "standing": it is visible whatever the query, so it leaves the retrieval
// metrics and counts for `visible` only.
//   recall@6   per case: expected items found among the retrieved / expected items not standing
//   mrr        per case: 1 / rank of the first expected item among the retrieved (0 if none)
//   visible    per case: expected items retrieved or standing / expected items
// Each is a mean over the cases it applies to (overall and per tag). `leaks` counts every visible item, in any case,
// that belongs to anyone but the person of the case (another person, her own items, a group): it must be 0.
//
// The executor's arguments are used as they are, except two: `profile` is off (a person with a nightly portrait sees
// only pinned facts in the profile, so their other facts come by retrieval; none here is pinned), and `zest` is off
// (her own lively-chat material is not memory retrieval). `windowFromAt` is when the first recent line was said.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Authority, DEFAULT_ENTITY_ID } from '../authority/src/engine.js';
import { SELF_PERSON, GROUP_PREFIX } from '../authority/src/identity.js';
import { RETRIEVED_ITEMS } from '../authority/src/context.js';
import { PEOPLE, ITEMS, DECOYS, CASES, TAGS, ALIASES, noiseItems } from './recall-bench-data.mjs';
import { tokenize } from '../authority/src/util.js';

const SELF = '999900000001', DAY = 86400000, MINUTE = 60000;
/** World day 0: 2026-09-01 20:00 Beijing. A case is at 20:00 of its day; an item is written at 22:30 of its day. */
const DAY0 = Date.UTC(2026, 8, 1, 12, 0);
const caseAt = day => DAY0 + day * DAY, itemAt = day => DAY0 + day * DAY + 150 * MINUTE;
/** The executor sends at most this much of the message as the query (agent.js). */
const QUERY_CHARS = 512;
const GROUP_PERSON = `${GROUP_PREFIX}qq:999900000099`;

/** How the query of a case is made. To try something new, add a config here: `query` builds the text sent to
 * context(); `recent` (optional) the earlier lines sent beside it, oldest first (context() `recent`, as the executor
 * sends them); `aliases` (optional) which items are written with the alias or topic words of the dataset (`aliases` on
 * `ALIASES`), as consolidation would give them: 'consolidation' only the items it writes (digests and the facts it
 * extracted, `bg`), 'all' every item that has some. Another ranker (semantic search merged by RRF) would add a field
 * here and read it in runConfig(); none exists yet. */
export const CONFIGS = Object.freeze([
  { id: 'a', about: 'current message only (before step 2)', query: item => item.say },
  { id: 'b', about: 'last 3–4 lines + current message as one text', query: item => [...item.recent, item.say].join('\n') },
  { id: 'c', about: 'current message + earlier lines apart (weighted, as the executor sends them)', query: item => item.say, recent: item => item.recent },
  { id: 'd', about: 'c + alias words on what consolidation writes', query: item => item.say, recent: item => item.recent, aliases: 'consolidation' },
  { id: 'e', about: 'c + alias words on every item (if chat proposals had them too)', query: item => item.say, recent: item => item.recent, aliases: 'all' },
]);

const stream = person => `qq:${SELF}:private:${PEOPLE.find(p => p.key === person).uid}`;
const personId = person => `person:qq:${PEOPLE.find(p => p.key === person).uid}`;

/** Every item with its owner, the order it is written in and the store entry. */
function allItems(noise = 0) {
  const owned = Object.entries(ITEMS).flatMap(([person, items]) => [...items, ...noiseItems(person, noise)].map(item => ({ ...item, owner: personId(person), person })));
  const decoys = DECOYS.map(item => ({ ...item, owner: item.kind === 'view' ? SELF_PERSON : GROUP_PERSON }));
  return [...owned, ...decoys].sort((x, y) => x.day - y.day);
}

/** Writes one item as the store holds it (store.insertMemory), superseding the fact it replaces as the reviewer does. */
function write(authority, item, aliasesOf = 'none', unigrams = false) {
  const store = authority.store, at = itemAt(item.day), revision = store.nextRevision();
  const evidence = { quote: item.value ?? item.summary, role: 'user', at: at - 30 * MINUTE };
  const written = aliasesOf === 'all' || aliasesOf === 'consolidation' && (item.bg || item.kind === 'digest');
  const aliases = written && ALIASES[item.id] ? { aliases: ALIASES[item.id] } : {};
  store.transaction(() => {
    if (item.kind === 'fact') {
      if (item.replaces) {
        store.db.prepare("UPDATE memory_items SET status='superseded',superseded_by=? WHERE id=?").run(item.id, item.replaces);
        store.db.prepare('DELETE FROM memory_tokens WHERE memory_id=?').run(item.replaces);
      }
      store.insertMemory(DEFAULT_ENTITY_ID, 'facts', { id: item.id, personId: item.owner, visibility: 'private', policy: 'conversation.v1', evidence, key: item.key, value: item.value, attribution: 'reported', capabilityId: 'qq', proposalId: (item.bg ? 'cons:bench:' : 'bench:') + item.id, revision, at }, at, { ...(item.bg ? { importance: 0.7 } : {}), ...aliases });
    } else if (item.kind === 'experience') {
      store.insertMemory(DEFAULT_ENTITY_ID, 'experiences', { id: item.id, personId: item.owner, visibility: 'private', policy: 'conversation.v1', evidence, summary: item.summary, capabilityId: 'qq', proposalId: 'bench:' + item.id, revision, at }, at, aliases);
    } else if (item.kind === 'digest' || item.kind === 'group-digest') {
      const group = item.kind === 'group-digest';
      store.insertMemory(DEFAULT_ENTITY_ID, 'experiences', { id: item.id, personId: item.owner, visibility: 'private', kind: 'digest', via: 'consolidation', summary: item.summary, ...(item.feeling ? { feeling: item.feeling, cardId: 'card:default' } : {}),
        derivedFrom: [], fromAt: at - 120 * MINUTE, toAt: at - 30 * MINUTE, eventAt: at - 30 * MINUTE, capabilityId: 'qq', streamId: group ? 'qq:999900000001:group:999900000099' : stream(item.person), taskId: 'bench-' + item.id, scope: { kind: group ? 'group' : 'person' }, revision, at }, at, aliases);
    } else if (item.kind === 'view') {
      store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id: item.id, kind: 'view', text: item.text, personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', sourceType: 'self', taint: false, expiresAt: caseAt(1000), revision }, at, { importance: 0.5 });
    } else throw new Error('Unknown bench item kind ' + item.kind);
    if (unigrams) {
      const insert = store.db.prepare('INSERT OR IGNORE INTO memory_tokens(entity_id,token,memory_id) VALUES(?,?,?)');
      for (const token of tokenize(spaced([item.key, item.value, item.summary, item.text, ...(aliases.aliases ?? [])].filter(Boolean).join(' ')))) insert.run(DEFAULT_ENTITY_ID, token, item.id);
    }
  });
}

const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const round = value => value === null ? null : Math.round(value * 1000) / 1000;

/** One configuration over every case, in a fresh Authority. Returns per-case results. */
/** A text's CJK characters one by one, spaced (each a run of one, which the tokenizer keeps as a single character). */
const spaced = text => [...String(text).normalize('NFKC')].filter(char => /[\u3400-\u9fff]/u.test(char)).join(' ');
const withChars = text => `${text} ${spaced(text)}`.slice(0, QUERY_CHARS);
export function runConfig(config, { cases = CASES, noise = 0, unigrams = false } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-recall-')));
  let now = DAY0 - DAY, authority;
  try {
    authority = new Authority({ file: path.join(temp, 'authority.sqlite'), clock: () => now, log: () => {} });
    authority.registerCapability({ id: 'qq', policy: 'conversation.v1' });
    for (const person of PEOPLE) {
      authority.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${person.uid}`, personId: personId(person.key) });
      authority.bindStream({ capabilityId: 'qq', streamId: stream(person.key), personId: personId(person.key), audience: 'private' });
    }
    const items = allItems(noise), owners = new Map(items.map(item => [item.id, item.owner]));
    const ordered = [...cases].sort((x, y) => x.day - y.day || CASES.indexOf(x) - CASES.indexOf(y));
    let written = 0;
    const results = [];
    for (const item of ordered) {
      for (; written < items.length && items[written].day < item.day; written++) { now = itemAt(items[written].day); write(authority, items[written], config.aliases, unigrams); }
      now = caseAt(item.day);
      let query = config.query(item).trim().slice(-QUERY_CHARS), recent = config.recent ? config.recent(item) : undefined;
      if (unigrams) { query = withChars(query); recent = recent?.map(withChars); }
      const context = authority.context('qq', { streamId: stream(item.person), query, ...(recent ? { recent } : {}), budgetChars: 4000, profile: false, selfDoc: true, zest: false, windowFromAt: now - (item.recent.length + 1) * MINUTE });
      // The injection trace keeps the rank order of what was injected (its `hits` follow the ranked list).
      const trace = authority.contextTrace({ limit: 1 }).traces[0];
      const retrieved = Object.keys(trace?.hits ?? {});
      if (retrieved.length !== context.memoryIds.length || retrieved.some(id => !context.memoryIds.includes(id)) || retrieved.length > RETRIEVED_ITEMS) throw new Error('Trace and memoryIds disagree in case ' + item.id);
      const standing = context.continuationIds, visible = [...retrieved, ...standing];
      const leaks = visible.filter(id => owners.get(id) !== personId(item.person));
      const pending = item.expect.filter(id => !standing.includes(id));
      const first = retrieved.findIndex(id => pending.includes(id));
      results.push({
        id: item.id, person: item.person, day: item.day, tags: item.tags, expect: item.expect, queryChars: query.length,
        retrieved, standing, leaks,
        recall: pending.length ? pending.filter(id => retrieved.includes(id)).length / pending.length : null,
        rr: pending.length ? (first < 0 ? 0 : 1 / (first + 1)) : null,
        visible: item.expect.length ? item.expect.filter(id => visible.includes(id)).length / item.expect.length : null,
      });
    }
    return results;
  } finally {
    authority?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function summarize(results) {
  const pick = (rows, field) => round(mean(rows.map(row => row[field]).filter(value => value !== null)));
  const block = rows => ({ cases: rows.length, scored: rows.filter(row => row.recall !== null).length, recall6: pick(rows, 'recall'), mrr: pick(rows, 'rr'), visible: pick(rows, 'visible') });
  return {
    overall: block(results),
    byTag: Object.fromEntries(TAGS.map(tag => [tag, block(results.filter(row => row.tags.includes(tag)))])),
    leaks: results.reduce((sum, row) => sum + row.leaks.length, 0),
  };
}

/** Every chosen configuration. `--json` prints this. */
export function runBench({ configs = CONFIGS.map(config => config.id), noise = 0, unigrams = false } = {}) {
  const chosen = configs.map(id => CONFIGS.find(config => config.id === id));
  if (!chosen.length || chosen.some(config => !config) || !Number.isSafeInteger(noise) || noise < 0 || noise > 5000 || typeof unigrams !== 'boolean') throw new Error('Invalid bench options');
  return {
    cases: CASES.length, people: PEOPLE.length, items: allItems(noise).length, noise, unigrams, retrievedItems: RETRIEVED_ITEMS,
    configs: chosen.map(config => { const results = runConfig(config, { noise, unigrams }); return { id: config.id, about: config.about, ...summarize(results), results }; }),
  };
}

const cell = value => value === null ? '   -' : value.toFixed(2);
export function formatResult(result, { misses = false } = {}) {
  const lines = [`recall bench: ${result.cases} cases, ${result.people} people, ${result.items} items (noise ${result.noise} a person${result.unigrams ? ', single-character tokens simulated' : ''}), top ${result.retrievedItems}`, ''];
  lines.push('config  scope        cases scored  R@6   MRR   visible');
  for (const config of result.configs) {
    const row = (name, block) => `${config.id.padEnd(7)} ${name.padEnd(12)} ${String(block.cases).padStart(5)} ${String(block.scored).padStart(6)}  ${cell(block.recall6)}  ${cell(block.mrr)}  ${cell(block.visible)}`;
    lines.push(row('overall', config.overall));
    for (const tag of TAGS) lines.push(row(tag, config.byTag[tag]));
    lines.push(`${config.id.padEnd(7)} leaks ${config.leaks}   (${config.about})`, '');
  }
  if (misses) for (const config of result.configs) {
    lines.push(`misses of ${config.id}:`);
    for (const row of config.results.filter(row => row.recall !== null && row.recall < 1 || row.leaks.length)) {
      const item = CASES.find(entry => entry.id === row.id);
      lines.push(`  ${row.id} [${row.tags.join(',')}] "${item.say}" want ${row.expect.filter(id => !row.standing.includes(id)).join(',')} got ${row.retrieved.join(',') || '-'}${row.leaks.length ? ' LEAK ' + row.leaks.join(',') : ''}`);
    }
  }
  return lines.join('\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), json = args.includes('--json'), misses = args.includes('--misses');
  const at = args.indexOf('--config'), configs = at >= 0 ? String(args[at + 1] ?? '').split(',') : undefined;
  const noiseAt = args.indexOf('--noise'), noise = noiseAt >= 0 ? Number(args[noiseAt + 1]) : 0;
  const result = runBench({ ...(configs ? { configs } : {}), noise, unigrams: args.includes('--unigrams') });
  process.stdout.write((json ? JSON.stringify(result, null, 2) : formatResult(result, { misses })) + '\n');
  if (result.configs.some(config => config.leaks)) process.exitCode = 1;
}
