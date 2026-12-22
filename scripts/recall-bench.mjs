#!/usr/bin/env node
// Development-only, deterministic measurement of what memory retrieval brings into a chat turn. No model call, no
// network, no spend. It writes the invented items of scripts/recall-bench-data.mjs into a real Authority (a throwaway
// database), walks the world day by day, and at every labelled case asks Authority's context() the way the
// conversation executor does (capabilities/conversation/agent.js runPrompt), then scores what came back.
//   node scripts/recall-bench.mjs [--json] [--config a,b] [--misses] [--noise N] [--unigrams] [--model FILE] [--llama-server FILE]
// `--noise N`: N invented everyday distractors per person besides the real items (recall-bench-data.mjs noiseItems),
// to see how ranking holds up in a longer history. `--unigrams`: what single-character tokens would do, simulated in
// the bench's throwaway database only (every CJK character of an item is added to its memory_tokens rows, and the
// query and earlier lines are sent with their characters spaced out, which the tokenizer reads as single characters);
// production tokenization and memory_tokens are untouched.
// Semantic configs (`s`, `se`, and `s2`, `se2`, `s2w`, `se2w` with the earlier lines in the query vector: Authority's semantic recall, authority/src/semantic.js) need an embedding model: from the
// command line the real local one (capabilities/media/embed.js EMBED_MODEL, a GGUF file on this machine, `--model`,
// default ~/.config/big-fat-fish-dev/models/<file>; `llama-server` from PATH or `--llama-server`), started as a child
// process on a Unix socket for the run, CPU only. Without the model the semantic configs are skipped with one line.
// The tests pass the deterministic fake (authority/test/fake-embedder.js). Every item's text and every query are
// embedded up front, one query at a time as context() would ask for it (its time is the `embed` latency); the vectors
// are then stored through Authority's own semanticPending/semanticStore and the query vector handed to context() as
// the server would. Latency (ms): `embed` per query, `context` per context() call (Authority alone); p50/p95.
//
// What is scored: the retrieved items (`memoryIds`, at most RETRIEVED_ITEMS) in their rank order (the injection
// trace's order), plus the continuation block (the person's newest digests, shown without a query). An expected item
// that sits in the continuation block is "standing": it is visible whatever the query, so it leaves the retrieval
// metrics and counts for `visible` only.
//   recall@6   per case: expected items found among the retrieved / expected items not standing
//   mrr        per case: 1 / rank of the first expected item among the retrieved (0 if none)
//   visible    per case: expected items retrieved or standing / expected items
// Each is a mean over the cases it applies to (overall and per tag). `leaks` counts every visible item, in any case,
// that belongs to anyone but the person of the case (another person, a group): it must be 0. Her own view in a private conversation is no leak; `hers` counts those.
//
// The executor's arguments are used as they are, except one: `profile` is off (a person with a portrait sees
// only pinned facts in the profile, so their other facts come by retrieval; none here is pinned). `windowFromAt` is when the first recent line was said.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Authority, DEFAULT_ENTITY_ID } from '../authority/src/engine.js';
import { SELF_PERSON, GROUP_PREFIX } from '../authority/src/identity.js';
import { RETRIEVED_ITEMS } from '../authority/src/context.js';
import { PEOPLE, ITEMS, DECOYS, CASES, TAGS, ALIASES, noiseItems } from './recall-bench-data.mjs';
import { tokenize } from '../authority/src/util.js';
import { memoryContent, RECENT_WEIGHTS } from '../authority/src/context.js';
import { SEMANTIC, embedText, dot } from '../authority/src/semantic.js';
import { EMBED_MODEL, createLocalEmbedder } from '../capabilities/media/embed.js';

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
  { id: 's', about: 'c + semantic recall (local embedding model, RRF with the token match)', query: item => item.say, recent: item => item.recent, semantic: true },
  { id: 'se', about: 'e + semantic recall', query: item => item.say, recent: item => item.recent, aliases: 'all', semantic: true },
  // How the query is embedded (semantic.js queryTexts): `s`/`se` the current message alone; `s2`/`se2` the earlier
  // lines and the message as one text; `s2w`/`se2w` each apart, the earlier lines' vectors added at RECENT_WEIGHTS.
  { id: 's2', about: 's, the query embedded as earlier lines + message in one text', query: item => item.say, recent: item => item.recent, semantic: 'concat' },
  { id: 'se2', about: 'se, the query embedded as earlier lines + message in one text', query: item => item.say, recent: item => item.recent, aliases: 'all', semantic: 'concat' },
  { id: 's2w', about: 's, the query vector = message + earlier lines at their recency weights', query: item => item.say, recent: item => item.recent, semantic: 'weighted' },
  { id: 'se2w', about: 'se, the query vector = message + earlier lines at their recency weights', query: item => item.say, recent: item => item.recent, aliases: 'all', semantic: 'weighted' },
]);
/** The configs that run without a model. */
export const LEXICAL_CONFIGS = Object.freeze(CONFIGS.filter(config => !config.semantic).map(config => config.id));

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
/** The text Authority embeds for a bench item (as semanticPending hands it out: memoryContent of what is stored). */
const itemText = item => embedText(memoryContent({ key: item.key, value: item.value, summary: item.summary, text: item.text }));
const caseQuery = (config, item) => config.query(item).trim().slice(-QUERY_CHARS);
/** How a query is embedded, by `mode`: 'current' the message alone; 'concat' the earlier lines (`recent`, oldest
 * first) and the message as one text, the newest SEMANTIC.textChars kept; 'weighted' the message and every earlier line
 * apart, their vectors added, an earlier line at RECENT_WEIGHTS of its age (newest first), then made unit length.
 * -> the texts to embed (the message's first); `combineQuery(mode, vectors)` makes the one query vector of them.
 * Bench only: production embeds the current message alone (authority/src/server.js), which measured as well as
 * 'concat' and better than 'weighted' once there is a history (noise 200 and 1000). */
function queryTexts(mode, query, recent = []) {
  const lines = recent.filter(line => typeof line === 'string' && line.trim());
  if (mode === 'concat') return [String([...lines, query].join('\n')).replace(/\s+/g, ' ').trim().slice(-SEMANTIC.textChars)];
  if (mode === 'weighted') return [embedText(query), ...lines.map(embedText)];
  return [embedText(query)];
}
function combineQuery(mode, vectors) {
  if (mode !== 'weighted' || vectors.length === 1) return Float32Array.from(vectors[0]);
  const out = Float32Array.from(vectors[0]), earlier = vectors.slice(1).reverse();
  earlier.forEach((vector, age) => { const weight = RECENT_WEIGHTS[age] ?? 0; for (let i = 0; i < out.length; i++) out[i] += weight * vector[i]; });
  const norm = Math.sqrt(dot(out, out)) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}
/** A semantic config's way of embedding the query: `true` is the current message alone. */
const queryMode = config => config.semantic === true ? 'current' : config.semantic;
const semanticTexts = (config, item) => queryTexts(queryMode(config), caseQuery(config, item), config.recent ? config.recent(item) : []);
const percentile = (values, p) => { if (!values.length) return null; const sorted = [...values].sort((x, y) => x - y); return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] * 10) / 10; };
/** Every vector a semantic run needs, made up front: items in batches, queries one at a time (timed). `embed(texts)` ->
 * `{ model, vectors }`. -> `{ model, vectors: Map(text -> number[]), embedMs: [ms a query] }`. */
export async function embedFor(embed, { configs = CONFIGS, noise = 0 } = {}) {
  const vectors = new Map(), embedMs = [];
  let model;
  const items = [...new Set(allItems(noise).map(itemText))];
  for (let i = 0; i < items.length; i += SEMANTIC.batch) {
    const batch = items.slice(i, i + SEMANTIC.batch), value = await embed(batch);
    model = value.model; batch.forEach((text, index) => vectors.set(text, value.vectors[index]));
  }
  // One call a query, with every text it needs (the message, and for 'weighted' each earlier line), as the server asks.
  const queries = new Map(configs.filter(config => config.semantic).flatMap(config => CASES.map(item => { const texts = semanticTexts(config, item); return [texts.join('\u0000'), texts]; })));
  for (const texts of queries.values()) {
    const started = performance.now(), value = await embed(texts);
    embedMs.push(performance.now() - started); texts.forEach((text, index) => vectors.set(text, value.vectors[index]));
  }
  return { model, vectors, embedMs };
}
export function runConfig(config, { cases = CASES, noise = 0, unigrams = false, embedded } = {}) {
  if (config.semantic && (!embedded || unigrams)) throw new Error('A semantic config needs vectors and no simulated unigrams');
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
    if (config.semantic) authority.setMemorySettings({ semanticRecall: true });
    // Semantic configs: what has no vector yet is stored as the server's background pass would.
    const embedPending = () => {
      for (let pending; (pending = authority.semanticPending(embedded.model, SEMANTIC.batch)).length;) {
        authority.semanticStore({ model: embedded.model, items: pending.map(row => { const vector = embedded.vectors.get(row.text); if (!vector) throw new Error('No vector for an item'); return { id: row.id, revision: row.revision, vector }; }) });
      }
    };
    const contextMs = [];
    const ordered = [...cases].sort((x, y) => x.day - y.day || CASES.indexOf(x) - CASES.indexOf(y));
    let written = 0;
    const results = [];
    for (const item of ordered) {
      for (; written < items.length && items[written].day < item.day; written++) { now = itemAt(items[written].day); write(authority, items[written], config.aliases, unigrams); }
      now = caseAt(item.day);
      let query = caseQuery(config, item), recent = config.recent ? config.recent(item) : undefined;
      if (unigrams) { query = withChars(query); recent = recent?.map(withChars); }
      if (config.semantic) embedPending();
      const semantic = config.semantic ? { model: embedded.model, vector: combineQuery(queryMode(config), semanticTexts(config, item).map(text => embedded.vectors.get(text))), state: 'ok' } : undefined;
      const started = performance.now();
      const context = authority.context('qq', { streamId: stream(item.person), query, ...(recent ? { recent } : {}), budgetChars: 4000, profile: false, selfDoc: true, windowFromAt: now - (item.recent.length + 1) * MINUTE }, semantic ? { semantic } : {});
      contextMs.push(performance.now() - started);
      // The injection trace keeps the rank order of what was injected (its `hits` follow the ranked list).
      const trace = authority.contextTrace({ limit: 1 }).traces[0];
      const retrieved = Object.keys(trace?.hits ?? {});
      if (retrieved.length !== context.memoryIds.length || retrieved.some(id => !context.memoryIds.includes(id)) || retrieved.length > RETRIEVED_ITEMS) throw new Error('Trace and memoryIds disagree in case ' + item.id);
      const standing = context.continuationIds, visible = [...retrieved, ...standing];
      const leaks = visible.filter(id => ![personId(item.person), SELF_PERSON].includes(owners.get(id)));
      const pending = item.expect.filter(id => !standing.includes(id));
      const first = retrieved.findIndex(id => pending.includes(id));
      results.push({
        id: item.id, person: item.person, day: item.day, tags: item.tags, expect: item.expect, queryChars: query.length,
        retrieved, standing, leaks, hers: visible.filter(id => owners.get(id) === SELF_PERSON).length,
        recall: pending.length ? pending.filter(id => retrieved.includes(id)).length / pending.length : null,
        rr: pending.length ? (first < 0 ? 0 : 1 / (first + 1)) : null,
        visible: item.expect.length ? item.expect.filter(id => visible.includes(id)).length / item.expect.length : null,
      });
    }
    results.contextMs = contextMs;
    results.vectors = authority.store.vectors ? authority.store.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(length(vector)),0) AS bytes FROM memory_vectors').get() : { n: 0, bytes: 0 };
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
    leaks: results.reduce((sum, row) => sum + row.leaks.length, 0), hers: results.reduce((sum, row) => sum + row.hers, 0),
  };
}

/** Every chosen configuration. `--json` prints this. Without `embedded` (embedFor) the semantic configs are left out
 * and named in `skipped`. */
export function runBench({ configs = LEXICAL_CONFIGS, noise = 0, unigrams = false, embedded } = {}) {
  const chosen = configs.map(id => CONFIGS.find(config => config.id === id));
  if (!chosen.length || chosen.some(config => !config) || !Number.isSafeInteger(noise) || noise < 0 || noise > 5000 || typeof unigrams !== 'boolean' || unigrams && embedded) throw new Error('Invalid bench options');
  const run = chosen.filter(config => !config.semantic || embedded);
  return {
    cases: CASES.length, people: PEOPLE.length, items: allItems(noise).length, noise, unigrams, retrievedItems: RETRIEVED_ITEMS,
    skipped: chosen.filter(config => !run.includes(config)).map(config => config.id),
    ...(embedded ? { model: embedded.model, embedMs: { p50: percentile(embedded.embedMs, 0.5), p95: percentile(embedded.embedMs, 0.95), queries: embedded.embedMs.length } } : {}),
    configs: run.map(config => {
      const results = runConfig(config, { noise, unigrams, embedded });
      return { id: config.id, about: config.about, ...summarize(results), contextMs: { p50: percentile(results.contextMs, 0.5), p95: percentile(results.contextMs, 0.95) }, vectors: results.vectors, results: [...results] };
    }),
  };
}

const cell = value => value === null ? '   -' : value.toFixed(2);
export function formatResult(result, { misses = false } = {}) {
  const lines = [`recall bench: ${result.cases} cases, ${result.people} people, ${result.items} items (noise ${result.noise} a person${result.unigrams ? ', single-character tokens simulated' : ''}), top ${result.retrievedItems}`, ''];
  if (result.skipped.length) lines.push(`skipped ${result.skipped.join(',')}: no embedding model (see --model)`, '');
  if (result.model) lines.push(`model ${result.model}: query embed p50 ${result.embedMs.p50} ms, p95 ${result.embedMs.p95} ms (${result.embedMs.queries} queries)`, '');
  lines.push('config  scope        cases scored  R@6   MRR   visible');
  for (const config of result.configs) {
    const row = (name, block) => `${config.id.padEnd(7)} ${name.padEnd(12)} ${String(block.cases).padStart(5)} ${String(block.scored).padStart(6)}  ${cell(block.recall6)}  ${cell(block.mrr)}  ${cell(block.visible)}`;
    lines.push(row('overall', config.overall));
    for (const tag of TAGS) lines.push(row(tag, config.byTag[tag]));
    lines.push(`${config.id.padEnd(7)} leaks ${config.leaks}   hers ${config.hers}   context() p50 ${config.contextMs.p50} ms, p95 ${config.contextMs.p95} ms${config.vectors.n ? `, ${config.vectors.n} vectors ${Math.round(config.vectors.bytes / 1024)} KiB` : ''}   (${config.about})`, '');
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

/** The real local model for a run from the command line: a llama-server child on a socket of its own, or null (one
 * line on stderr) when the model file or the executable is not there. -> `{ embed, rssKiB(), close() }`. */
export async function localModel({ model = path.join(os.homedir(), '.config/big-fat-fish-dev/models', EMBED_MODEL.file), executable } = {}) {
  executable ??= process.env.PATH?.split(':').map(dir => path.join(dir, 'llama-server')).find(file => fs.existsSync(file));
  if (!executable || !fs.existsSync(model)) { process.stderr.write('No local embedding model (llama-server and ' + model + '); semantic configs skipped.\n'); return null; }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.platform() === 'darwin' ? '/tmp' : os.tmpdir(), 'fish-embed-'))), socketPath = path.join(root, 'e.sock');
  const embedder = createLocalEmbedder({ executable, model, modelId: EMBED_MODEL.id, socketPath, threads: 2 }, { log: () => {} });
  const close = () => { embedder.close(); fs.rmSync(root, { recursive: true, force: true }); };
  for (let i = 0; i < 300 && !embedder.ready; i++) await new Promise(resolve => setTimeout(resolve, 100));
  if (!embedder.ready) { close(); process.stderr.write('The local embedding model did not start; semantic configs skipped.\n'); return null; }
  const rssKiB = () => { try { return Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(embedder.pid)], { encoding: 'utf8' }).trim()); } catch { return null; } };
  return { embed: (texts, { timeoutMs = 60000 } = {}) => embedder.embed(texts, { timeoutMs }), rssKiB, close };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), json = args.includes('--json'), misses = args.includes('--misses');
  const value = flag => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] : undefined; };
  const configs = value('--config') !== undefined ? String(value('--config')).split(',') : CONFIGS.map(config => config.id);
  const noise = value('--noise') !== undefined ? Number(value('--noise')) : 0, unigrams = args.includes('--unigrams');
  const semantic = !unigrams && configs.some(id => CONFIGS.find(config => config.id === id)?.semantic);
  const local = semantic ? await localModel({ ...(value('--model') ? { model: path.resolve(value('--model')) } : {}), ...(value('--llama-server') ? { executable: path.resolve(value('--llama-server')) } : {}) }) : null;
  try {
    const embedded = local ? await embedFor(local.embed, { configs: CONFIGS.filter(config => configs.includes(config.id)), noise }) : undefined;
    const result = runBench({ configs: unigrams ? configs.filter(id => LEXICAL_CONFIGS.includes(id)) : configs, noise, unigrams, embedded });
    if (local) result.modelRssKiB = local.rssKiB();
    process.stdout.write((json ? JSON.stringify(result, null, 2) : formatResult(result, { misses }) + (local ? `\nembedding model resident set: ${result.modelRssKiB} KiB\n` : '')) + '\n');
    if (result.configs.some(config => config.leaks)) process.exitCode = 1;
  } finally { local?.close(); }
}
