// Merging two people (operator only, console): person B is the same human as person A, so B is folded into A.
// A stays; B's accounts with their private conversations are attached to A (engine.js attachAccount, done for every
// account at once) and everything Authority keeps by person moves with them:
//   - memory_items.person_id and the body's `personId` (facts, experiences and digests, notes and intents, appraisals,
//     and the portrait versions, portrait.js: A then holds both current versions, the newer one is shown, and the
//     next one consolidation writes for A replaces both; the lock of a portrait stays with its person);
//   - relations between two people (relations.js): B's rows move like any row, and a row of someone else whose other
//     end is B names A instead; a relation whose two ends are then both A is void (status 'superseded') while the
//     merge can be undone, and the nightly sweep deletes it once it cannot;
//   - the origin of her own items (self-items.js `origin`): what came from B's chats came from A's, and is seen as such;
//   - relationships (entity + person; rows written before reviews stopped writing scores): the two rows become A's
//     one row, the scores added and held to 100;
//   - the open diaries (diaries kind 'open', body `personId`);
//   - metadata: `initiative.reach.people` (her switch to reach out and the record of her reach-outs), `openDiary`
//     (the open diary's list and passcodes) and `consolidation.<entity>` `.openDiary.people` and
//     `.reflection.people` (open diary days, and parts of the nightly reflection, done).
// Not moved, because they are kept by conversation or by account: observations, executor sessions, consolidation
// cursors, memory epochs, group members. Nothing is deleted; no observation or quote is changed.
//
// Two settings that differ are merged the safer way: her switch to reach out is on only when it is on for both (the
// owner keeps the owner's own); the open diary lists A when either was listed, with A's passcode, or B's when A has none.
//
// Facts of the same key with different values are marked, both of them (`mergeConflict` in the body: `{mergeId, at}`),
// and both stay in the profile and in retrieval. The mark is a mechanical hint for the console (same key, different
// value; no model is asked) and nothing waits on it: a later fact of that key replaces both by the ordinary same-key rule.
//
// No schema change and no migration. The record of the merges is kept under the metadata key `person.merges`
// (`{records: [...]}`, newest last, at most MERGE.records). Only the newest one, if it is not undone, carries what an
// undo needs (`undo`): which accounts, conversations, memory rows and diaries moved, the marks set, the two
// relationship rows as they were, and the metadata entries as they were. Undoing it:
//   - gives back what moved, and of what was written for A after the merge, what came from words said in one of B's
//     former conversations (its evidence or the dialogue a digest covers); everything else stays A's;
//   - a fact superseded across the two (one of A's by one that goes back to B, or the other way) is active again if
//     its person has no other active fact of that key;
//   - an item of hers that came from A's chats takes the origin of the one of the two whose digests it was made from; made
//     from both, or when that can no longer be told, it has no origin (mixed: only she sees it);
//   - restores the two relationship rows as they were;
//   - a relation's other end is B again where it was B, and a relation the merge made void is active again;
//   - restores the metadata entries as they were before the merge (her reach-outs to A since then are not kept apart);
//   - B's portrait is current again: when every version that went back to B was replaced on A's side since (consolidation
//     revised A's portrait), the newest one written for B is made current again.
// Before a merge the whole database is copied with VACUUM INTO into `merge-backups/` beside it (0600, the newest
// MERGE.backups kept): a last resort only. Undo never uses it (it would lose everything since).
//
// Forgetting stays complete: what was moved is an ordinary row of A that the forget closure finds through its sources.
// Any forget (forgetApply calls forgetInMerges) deletes every merge backup, since each is a whole copy of the database
// and holds what is forgotten, and ends the undo of every merge: the records keep labels and counts only.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AuthorityError, GROUP_PREFIX, SELF_PERSON, closed, fail, identifier } from './identity.js';
import { opaquePerson } from './context.js';
import { tokenize } from './util.js';
import { OPEN_DIARY_KEY } from './diary.js';

export const MERGES_KEY = 'person.merges';
export const MERGE_BACKUP_DIR = 'merge-backups';
export const MERGE = Object.freeze({ records: 10, backups: 3 });
const OWNER = 'person:owner';
const BACKUP_NAME = /^authority-merge-(\d{8}T\d{9}Z-[0-9a-f]{8})\.sqlite$/;

const refuse = (reason, message) => { throw Object.assign(new AuthorityError('CONFLICT', message, 409), { reason }); };
const read = (store, key, fallback) => { const row = store.db.prepare('SELECT value FROM metadata WHERE key=?').get(key); return row ? JSON.parse(row.value) : fallback; };
const write = (store, key, value) => store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
const streamKey = (capabilityId, streamId) => `${capabilityId}\u0000${streamId}`;

/** Who is merged into whom: `from` (B, goes) into `into` (A, stays). Both must be known (an account bound to each). */
function parties(store, input) {
  closed(input, ['from', 'into']);
  identifier(input.from); identifier(input.into);
  const reserved = id => id === SELF_PERSON || id.startsWith(GROUP_PREFIX);
  if (reserved(input.from) || reserved(input.into)) fail('VALIDATION_ERROR', 'Reserved person');
  if (input.from === input.into) fail('VALIDATION_ERROR', 'A person cannot be merged into themselves');
  // The owner's accounts are never handed to someone else (as with attachAccount): the owner can only be the one kept.
  if (input.from === OWNER) refuse('owner', 'The owner can only be the person kept');
  for (const id of [input.from, input.into]) if (!store.db.prepare('SELECT 1 FROM actors WHERE person_id=? LIMIT 1').get(id)) fail('VALIDATION_ERROR', 'Unknown person');
  return { from: input.from, into: input.into };
}
/** Whether either is in a turn right now (a turn lease that has not lapsed, turns.js). */
function inTurn(authority, ...people) {
  const now = authority.now();
  return people.some(personId => { const lease = authority.turnLeases.byPerson.get(personId); return Boolean(lease && lease.expiresAt > now); });
}
const COUNTED = {
  facts: "collection='facts'",
  experiences: "collection='experiences' AND COALESCE(kind,'')<>'digest'",
  digests: "kind='digest'",
  notes: "collection='notes' AND COALESCE(kind,'')<>'intent'",
  intents: "collection='notes' AND kind='intent'",
  appraisals: "collection='appraisals'",
};
/** One side as the preview shows it: accounts, conversations, active items by kind, rows that move, relationship score. */
function side(authority, personId) {
  const db = authority.store.db;
  const counts = Object.fromEntries(Object.entries(COUNTED).map(([name, sql]) => [name, db.prepare(`SELECT COUNT(*) AS n FROM memory_items WHERE person_id=? AND status='active' AND ${sql}`).get(personId).n]));
  return {
    personId, label: opaquePerson(personId), owner: personId === OWNER,
    actors: db.prepare('SELECT capability_id AS capabilityId,actor_id AS externalActorId FROM actors WHERE person_id=? ORDER BY rowid').all(personId).map(row => ({ ...row })),
    conversations: db.prepare('SELECT COUNT(*) AS n FROM streams WHERE person_id=?').get(personId).n,
    counts, rows: db.prepare('SELECT COUNT(*) AS n FROM memory_items WHERE person_id=?').get(personId).n,
    diaries: db.prepare("SELECT COUNT(*) AS n FROM diaries WHERE kind='open' AND json_extract(body,'$.personId')=?").get(personId).n,
    relationship: db.prepare('SELECT body FROM relationships WHERE person_id=?').all(personId).reduce((sum, row) => sum + (Number(JSON.parse(row.body).score) || 0), 0),
  };
}
/** Active facts of A and of B with the same key and a different value: one pair each. */
function conflicts(db, from, into) {
  return db.prepare(`SELECT a.entity_id AS entityId,json_extract(a.body,'$.key') AS key,a.id AS intoId,json_extract(a.body,'$.value') AS intoValue,b.id AS fromId,json_extract(b.body,'$.value') AS fromValue
    FROM memory_items a JOIN memory_items b ON b.entity_id=a.entity_id AND b.person_id=? AND b.collection='facts' AND b.status='active' AND json_extract(b.body,'$.key')=json_extract(a.body,'$.key')
    WHERE a.person_id=? AND a.collection='facts' AND a.status='active' AND json_extract(a.body,'$.value') IS NOT json_extract(b.body,'$.value')
    ORDER BY key,a.revision,b.revision`).all(from, into);
}
// (As initiative-state.js `_switchOn`: on until set off.)
const switchOn = (people, personId) => { const set = people?.[personId]?.enabled; return typeof set === 'boolean' ? set : true; };
/** Her reach-out entry for A after the merge (initiative-state.js `own.reach.people`), or null when nothing changes. */
function mergedReach(people, from, into) {
  const fe = people?.[from] ?? null, ie = people?.[into] ?? null;
  if (!fe && !ie) return null;
  const merged = { ...(fe ?? {}), ...(ie ?? {}) };
  if (into === OWNER) { if (ie && Object.hasOwn(ie, 'enabled')) merged.enabled = ie.enabled; else delete merged.enabled; }
  else merged.enabled = switchOn(people, into) && switchOn(people, from);
  // The record of her reach-outs: the later one stands, the times of both are kept.
  const later = Number.isSafeInteger(fe?.lastAt) && !(Number.isSafeInteger(ie?.lastAt) && ie.lastAt >= fe.lastAt) ? fe : ie;
  if (later && Object.hasOwn(later, 'lastAt')) merged.lastAt = later.lastAt;
  if (later && Object.hasOwn(later, 'unanswered')) merged.unanswered = later.unanswered;
  if (Array.isArray(fe?.ats) || Array.isArray(ie?.ats)) merged.ats = [...new Set([...(fe?.ats ?? []), ...(ie?.ats ?? [])])].sort((x, y) => x - y);
  if (!fe && JSON.stringify(merged) === JSON.stringify(ie)) return null;
  return merged;
}
/** The open diary entry for A after the merge: listed when either was, A's passcode, or B's when A has none. */
const mergedListing = (ie, fe) => ie && typeof ie.codeHash === 'string' ? ie : { ...(ie ?? {}), ...(typeof fe.codeHash === 'string' ? { codeHash: fe.codeHash, codeAt: fe.codeAt } : {}) };

/** Operator, read-only: what a merge of `from` into `into` would do. */
export function mergePreview(authority, input) {
  authority.store.check();
  const { from, into } = parties(authority.store, input), db = authority.store.db;
  const reach = read(authority.store, 'initiative', {}).reach?.people, merged = mergedReach(reach, from, into);
  const roster = authority.openDiaryRoster(authority.entity().id);
  return {
    into: side(authority, into), from: side(authority, from),
    conflicts: conflicts(db, from, into).map(({ entityId, ...pair }) => pair),
    settings: {
      reach: { into: switchOn(reach, into), from: switchOn(reach, from), merged: merged ? switchOn({ [into]: merged }, into) : switchOn(reach, into) },
      openDiary: { into: roster.includes(into), from: roster.includes(from), merged: roster.includes(into) || roster.includes(from) },
    },
    inTurn: inTurn(authority, from, into),
  };
}

export function backupDirectory(file) { return path.join(path.dirname(file), MERGE_BACKUP_DIR); }
export function listMergeBackups(directory) {
  let names = [];
  try { names = fs.readdirSync(directory); } catch { /* none yet */ }
  return names.filter(name => BACKUP_NAME.test(name)).sort((a, b) => a.match(BACKUP_NAME)[1].localeCompare(b.match(BACKUP_NAME)[1]));
}
/** A whole copy of the database before a merge, the way migrations.js backs up before migrating: 0600, verified, the
 * newest few kept. An in-memory database has nothing to copy. A failed copy refuses the merge. */
function backUp(db, now) {
  const file = db.location();
  if (!file) return null;
  const directory = backupDirectory(file), stamp = new Date(now).toISOString().replace(/[-:.]/g, '');
  const target = path.join(directory, `authority-merge-${stamp}-${randomUUID().slice(0, 8)}.sqlite`);
  let created = false;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(target, 'wx', 0o600)); created = true;
    db.prepare('VACUUM INTO ?').run(target);
    fs.chmodSync(target, 0o600);
    const fd = fs.openSync(target, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const copy = new DatabaseSync(target, { readOnly: true });
    try {
      if (copy.prepare('PRAGMA quick_check').get().quick_check !== 'ok' || copy.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n !== db.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n) throw new Error('backup does not verify');
    } finally { copy.close(); }
    for (const name of listMergeBackups(directory).slice(0, -MERGE.backups)) fs.rmSync(path.join(directory, name), { force: true });
  } catch {
    if (created) try { fs.rmSync(target, { force: true }); } catch { /* reported below */ }
    fail('MERGE_BACKUP_FAILED', 'Could not back up the authority database before merging', 500);
  }
  return target;
}

/** The merge records with what each says (no undo data): newest first. */
export function mergeRecords(authority) {
  authority.store.check();
  return (read(authority.store, MERGES_KEY, { records: [] }).records).slice().reverse().map((record, index) => ({
    id: record.id, at: record.at, from: record.fromLabel, into: record.intoLabel, intoOwner: record.into === OWNER, counts: record.counts, conflicts: record.conflicts,
    undoneAt: record.undoneAt ?? null, ...(record.undoneAt ? { returned: record.returned ?? 0 } : {}), forgottenAt: record.forgottenAt ?? null, undoable: index === 0 && !record.undoneAt && Boolean(record.undo),
  }));
}

/** Operator: merges `from` into `into` in one transaction, after a whole copy of the database. */
export function mergePeople(authority, input) {
  const store = authority.store;
  store.check();
  const { from, into } = parties(store, input);
  if (inTurn(authority, from, into)) refuse('in_turn', 'One of them is in a turn; try again shortly');
  const backup = backUp(store.db, authority.now());
  return store.transaction(() => {
    const db = store.db, id = `merge:${randomUUID()}`, at = authority.now(), revision = store.nextRevision();
    const pairs = conflicts(db, from, into), counts = { into: side(authority, into).counts, from: side(authority, from).counts };
    const undo = { actors: [], streams: [], memory: [], marks: [], diaries: [], relationships: {}, initiative: null, openDiary: {}, consolidation: {}, relationsOther: [], relationsVoided: [], origins: [], reflection: {} };
    // Accounts and their conversations (attachAccount for each, all at once; same rows, same order).
    undo.actors = db.prepare('SELECT capability_id AS c,actor_id AS a FROM actors WHERE person_id=? ORDER BY rowid').all(from).map(row => [row.c, row.a]);
    undo.streams = db.prepare('SELECT capability_id AS c,stream_id AS s FROM streams WHERE person_id=? ORDER BY rowid').all(from).map(row => [row.c, row.s]);
    db.prepare('UPDATE actors SET person_id=? WHERE person_id=?').run(into, from);
    db.prepare('UPDATE streams SET person_id=? WHERE person_id=?').run(into, from);
    // Memory: every row of B, whatever its state.
    const update = db.prepare('UPDATE memory_items SET person_id=?,body=? WHERE id=?');
    for (const row of db.prepare('SELECT id,body FROM memory_items WHERE person_id=? ORDER BY rowid').all(from)) {
      const body = JSON.parse(row.body);
      if (body.personId === from) body.personId = into;
      update.run(into, JSON.stringify(body), row.id);
      undo.memory.push(row.id);
    }
    // Relations (relations.js): the other end B is A now; one between A and B is void (both its ends are A).
    for (const row of db.prepare("SELECT id,body FROM memory_items WHERE collection='relations' AND json_extract(body,'$.otherId')=? ORDER BY rowid").all(from)) {
      const body = JSON.parse(row.body); body.otherId = into;
      db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify(body), row.id);
      undo.relationsOther.push(row.id);
    }
    for (const row of db.prepare("SELECT id FROM memory_items WHERE collection='relations' AND status='active' AND person_id=? AND json_extract(body,'$.otherId')=? ORDER BY rowid").all(into, into)) {
      db.prepare("UPDATE memory_items SET status='superseded' WHERE id=?").run(row.id);
      undo.relationsVoided.push(row.id);
    }
    // Her own items made from B's chats: made from A's now (self-items.js `origin`).
    for (const row of db.prepare("SELECT id,body FROM memory_items WHERE person_id=? AND json_extract(body,'$.origin')=? ORDER BY rowid").all(SELF_PERSON, from)) {
      db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.body), origin: into }), row.id);
      undo.origins.push(row.id);
    }
    // Conflicting facts: both marked (a mark from an earlier merge is kept in the record and put back by undo).
    for (const factId of [...new Set(pairs.flatMap(pair => [pair.intoId, pair.fromId]))]) {
      const row = db.prepare('SELECT body FROM memory_items WHERE id=?').get(factId), body = JSON.parse(row.body);
      undo.marks.push([factId, body.mergeConflict ?? null]);
      body.mergeConflict = { mergeId: id, at };
      db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify(body), factId);
    }
    // Relationships: one row of A per entity, the scores added and held to 100 (its other fields from the later one).
    for (const row of db.prepare('SELECT entity_id AS entityId,person_id AS personId,body FROM relationships WHERE person_id IN (?,?)').all(into, from))
      (undo.relationships[row.entityId] ||= { into: null, from: null })[row.personId === into ? 'into' : 'from'] = row.body;
    for (const [entityId, pair] of Object.entries(undo.relationships)) {
      if (pair.from === null) { delete undo.relationships[entityId]; continue; }
      const fb = JSON.parse(pair.from), ib = pair.into === null ? null : JSON.parse(pair.into);
      const merged = ib ? { ...((fb.revision ?? 0) > (ib.revision ?? 0) ? fb : ib), score: Math.min(100, (Number(ib.score) || 0) + (Number(fb.score) || 0)) } : fb;
      db.prepare('INSERT OR REPLACE INTO relationships(entity_id,person_id,body) VALUES(?,?,?)').run(entityId, into, JSON.stringify(merged));
      db.prepare('DELETE FROM relationships WHERE entity_id=? AND person_id=?').run(entityId, from);
    }
    // Open diaries written for B.
    for (const row of db.prepare("SELECT id,body FROM diaries WHERE kind='open' AND json_extract(body,'$.personId')=? ORDER BY rowid").all(from)) {
      const body = JSON.parse(row.body); body.personId = into;
      db.prepare('UPDATE diaries SET body=? WHERE id=?').run(JSON.stringify(body), row.id);
      undo.diaries.push(row.id);
    }
    // Her switch to reach out, and the record of her reach-outs.
    const own = read(store, 'initiative', null), reach = own?.reach?.people, merged = mergedReach(reach, from, into);
    if (merged) {
      undo.initiative = { into: reach[into] ?? null, from: reach[from] ?? null };
      reach[into] = merged; delete reach[from];
      write(store, 'initiative', own);
    }
    // The open diary's list and passcodes, per entity.
    const listing = read(store, OPEN_DIARY_KEY, null);
    for (const [entityId, entry] of Object.entries(listing ?? {})) {
      if (!entry?.people || !Object.hasOwn(entry.people, from)) continue;
      undo.openDiary[entityId] = { into: entry.people[into] ?? null, from: entry.people[from] };
      entry.people[into] = mergedListing(entry.people[into], entry.people[from]);
      delete entry.people[from];
    }
    if (Object.keys(undo.openDiary).length) write(store, OPEN_DIARY_KEY, listing);
    // Open diary days and parts of the reflection done, per entity: A's stand; B's when A has none.
    const consolidation = read(store, 'consolidation', null);
    for (const [entityId, entry] of Object.entries(consolidation ?? {})) for (const [people, saved] of [[entry?.openDiary?.people, undo.consolidation], [entry?.reflection?.people, undo.reflection]]) {
      if (!people || !Object.hasOwn(people, from)) continue;
      saved[entityId] = { into: people[into] ?? null, from: people[from] };
      people[into] ??= people[from];
      delete people[from];
    }
    if (Object.keys(undo.consolidation).length || Object.keys(undo.reflection).length) write(store, 'consolidation', consolidation);
    // The record: only the newest one keeps what an undo needs.
    const all = read(store, MERGES_KEY, { records: [] });
    for (const record of all.records) delete record.undo;
    const record = { id, at, revision, from, into, fromLabel: opaquePerson(from), intoLabel: opaquePerson(into), counts, conflicts: pairs.length, undo };
    all.records = [...all.records, record].slice(-MERGE.records);
    write(store, MERGES_KEY, all);
    authority.adminAudit('person.merge', { mergeId: id, from: record.fromLabel, into: record.intoLabel, accounts: undo.actors.length, conversations: undo.streams.length, memory: undo.memory.length, conflicts: pairs.length, diaries: undo.diaries.length });
    return { id, at, from: record.fromLabel, into: record.intoLabel, accounts: undo.actors.length, conversations: undo.streams.length, memory: undo.memory.length, conflicts: pairs.length, diaries: undo.diaries.length, backup: backup ? path.basename(backup) : null };
  });
}

/** Operator: undoes the newest merge, named by its `id` (as the console shows it), in one transaction. */
export function undoMerge(authority, input) {
  closed(input, ['id']); identifier(input.id);
  const store = authority.store;
  return store.transaction(() => {
    const db = store.db, all = read(store, MERGES_KEY, { records: [] }), record = all.records.at(-1);
    if (!record || record.id !== input.id || record.undoneAt || !record.undo) refuse('nothing_to_undo', 'Only the newest merge can be undone, once');
    const { from, into, undo } = record;
    if (inTurn(authority, from, into)) refuse('in_turn', 'One of them is in a turn; try again shortly');
    // Every account and conversation that moved is still A's; otherwise the binding changed since and nothing is done.
    for (const [c, a] of undo.actors) if (db.prepare('SELECT person_id FROM actors WHERE capability_id=? AND actor_id=?').get(c, a)?.person_id !== into) refuse('changed', 'An account changed since the merge');
    for (const [c, s] of undo.streams) if (db.prepare('SELECT person_id FROM streams WHERE capability_id=? AND stream_id=?').get(c, s)?.person_id !== into) refuse('changed', 'A conversation changed since the merge');
    for (const [c, a] of undo.actors) db.prepare('UPDATE actors SET person_id=? WHERE capability_id=? AND actor_id=?').run(from, c, a);
    for (const [c, s] of undo.streams) db.prepare('UPDATE streams SET person_id=? WHERE capability_id=? AND stream_id=?').run(from, c, s);
    // Marks first (they were set after the move), then the rows.
    for (const [factId, previous] of undo.marks) {
      const row = db.prepare('SELECT body FROM memory_items WHERE id=?').get(factId);
      if (!row) continue;
      const body = JSON.parse(row.body);
      if (body.mergeConflict?.mergeId !== record.id) continue;
      if (previous) body.mergeConflict = previous; else delete body.mergeConflict;
      db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify(body), factId);
    }
    const giveBack = memoryId => {
      const row = db.prepare('SELECT person_id,body FROM memory_items WHERE id=?').get(memoryId);
      if (!row || row.person_id !== into) return false;
      const body = JSON.parse(row.body);
      if (body.personId === into) body.personId = from;
      db.prepare('UPDATE memory_items SET person_id=?,body=? WHERE id=?').run(from, JSON.stringify(body), memoryId);
      return true;
    };
    const moved = new Set(undo.memory);
    for (const memoryId of undo.memory) giveBack(memoryId);
    // Written for A since the merge: what came from words said in one of B's former conversations goes to B.
    const formerly = new Set(undo.streams.map(([c, s]) => streamKey(c, s))), returned = [];
    const sourcesOf = db.prepare('SELECT o.capability_id AS c,o.stream_id AS s FROM memory_sources ms JOIN observations o ON o.id=ms.observation_id WHERE ms.memory_id=?');
    for (const row of db.prepare('SELECT id,kind,body FROM memory_items WHERE person_id=? AND revision>? ORDER BY rowid').all(into, record.revision)) {
      if (moved.has(row.id)) continue;
      const body = JSON.parse(row.body), keys = sourcesOf.all(row.id).map(source => streamKey(source.c, source.s));
      if (typeof body.capabilityId === 'string' && typeof body.evidence?.streamId === 'string') keys.push(streamKey(body.capabilityId, body.evidence.streamId));
      if (row.kind === 'digest' && typeof body.capabilityId === 'string' && typeof body.streamId === 'string') keys.push(streamKey(body.capabilityId, body.streamId));
      if (keys.some(key => formerly.has(key)) && giveBack(row.id)) returned.push(row.id);
    }
    // A fact superseded across the two is active again, newest first, unless its person has an active fact of that key.
    const crossed = db.prepare(`SELECT m.id,m.entity_id AS entityId,m.person_id AS personId,m.body FROM memory_items m JOIN memory_items n ON n.id=m.superseded_by
      WHERE m.collection='facts' AND m.status='superseded' AND m.person_id IN (?1,?2) AND n.person_id IN (?1,?2) AND n.person_id<>m.person_id ORDER BY m.revision DESC`).all(from, into);
    for (const row of crossed) {
      const body = JSON.parse(row.body);
      if (db.prepare("SELECT 1 FROM memory_items WHERE entity_id=? AND person_id=? AND collection='facts' AND status='active' AND json_extract(body,'$.key')=? LIMIT 1").get(row.entityId, row.personId, body.key)) continue;
      db.prepare("UPDATE memory_items SET status='active',superseded_by=NULL WHERE id=?").run(row.id);
      const insert = db.prepare('INSERT OR IGNORE INTO memory_tokens(entity_id,token,memory_id) VALUES(?,?,?)');
      for (const token of new Set(tokenize([body.key, body.value, body.summary, body.text].filter(value => typeof value === 'string').join(' ')))) insert.run(row.entityId, token, row.id);
    }
    // Her own items that came from A's chats (B's among them since the merge): whose they were, by the digests they were
    // made from, each now with its person again. One written before the merge keeps whose it was then as well.
    const wereFrom = new Set(undo.origins ?? []), digestOf = db.prepare("SELECT person_id AS personId FROM memory_items WHERE id=? AND kind='digest'");
    for (const row of db.prepare("SELECT id,body FROM memory_items WHERE person_id=? AND json_extract(body,'$.origin')=? ORDER BY rowid").all(SELF_PERSON, into)) {
      const body = JSON.parse(row.body), of = new Set((body.derivedFrom?.memories ?? []).map(id => digestOf.get(id)?.personId).filter(Boolean));
      if (wereFrom.has(row.id)) of.add(from); else if (body.at <= record.at) of.add(into);
      const origin = of.size === 1 ? [...of][0] : undefined;
      if (origin !== into) db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify({ ...body, origin }), row.id);
    }
    // Relations: the other end that was B is B again; one the merge made void is active again (relations.js).
    for (const memoryId of undo.relationsOther ?? []) {
      const row = db.prepare("SELECT body FROM memory_items WHERE id=? AND collection='relations'").get(memoryId);
      if (!row) continue;
      const body = JSON.parse(row.body);
      if (body.otherId !== into) continue;
      body.otherId = from;
      db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify(body), memoryId);
    }
    for (const memoryId of undo.relationsVoided ?? []) db.prepare("UPDATE memory_items SET status='active' WHERE id=? AND collection='relations' AND status='superseded'").run(memoryId);
    // Relationships as they were (no score is written after the merge: a review no longer writes one).
    for (const [entityId, pair] of Object.entries(undo.relationships)) for (const [personId, body] of [[into, pair.into], [from, pair.from]]) {
      if (body === null) db.prepare('DELETE FROM relationships WHERE entity_id=? AND person_id=?').run(entityId, personId);
      else db.prepare('INSERT OR REPLACE INTO relationships(entity_id,person_id,body) VALUES(?,?,?)').run(entityId, personId, body);
    }
    for (const diaryId of undo.diaries) {
      const row = db.prepare('SELECT body FROM diaries WHERE id=?').get(diaryId);
      if (!row) continue;
      const body = JSON.parse(row.body);
      if (body.personId !== into) continue;
      body.personId = from;
      db.prepare('UPDATE diaries SET body=? WHERE id=?').run(JSON.stringify(body), diaryId);
    }
    const restore = (people, saved) => { for (const [personId, entry] of [[into, saved.into], [from, saved.from]]) { if (entry === null) delete people[personId]; else people[personId] = entry; } };
    if (undo.initiative) {
      const own = read(store, 'initiative', {}), people = ((own.reach ||= {}).people ||= {});
      restore(people, undo.initiative);
      write(store, 'initiative', own);
    }
    if (Object.keys(undo.openDiary).length) {
      const listing = read(store, OPEN_DIARY_KEY, {});
      for (const [entityId, saved] of Object.entries(undo.openDiary)) restore((listing[entityId] ||= { people: {} }).people ||= {}, saved);
      write(store, OPEN_DIARY_KEY, listing);
    }
    if (Object.keys(undo.consolidation).length || Object.keys(undo.reflection ?? {}).length) {
      const consolidation = read(store, 'consolidation', {});
      for (const [entityId, saved] of Object.entries(undo.consolidation)) restore(((consolidation[entityId] ||= {}).openDiary ||= {}).people ||= {}, saved);
      for (const [entityId, saved] of Object.entries(undo.reflection ?? {})) restore(((consolidation[entityId] ||= {}).reflection ||= {}).people ||= {}, saved);
      write(store, 'consolidation', consolidation);
    }
    // B's portrait, if a portrait of A written since the merge replaced it (portrait.js; `portraitOf` is whose it was).
    const portraits = db.prepare("SELECT id,status,json_extract(body,'$.portraitOf') AS portraitOf FROM memory_items WHERE person_id=? AND collection='portrait' ORDER BY json_extract(body,'$.at'),rowid").all(from);
    const mineBack = portraits.filter(row => row.portraitOf === from && moved.has(row.id));
    if (mineBack.length && !portraits.some(row => row.status === 'active')) db.prepare("UPDATE memory_items SET status='active',superseded_by=NULL WHERE id=?").run(mineBack.at(-1).id);
    record.undoneAt = authority.now(); record.returned = returned.length;
    delete record.undo;
    write(store, MERGES_KEY, all);
    authority.adminAudit('person.merge.undo', { mergeId: record.id, from: record.fromLabel, into: record.intoLabel, returned: returned.length });
    return { id: record.id, from: record.fromLabel, into: record.intoLabel, accounts: undo.actors.length, conversations: undo.streams.length, memory: undo.memory.length, returned: returned.length };
  });
}

/** Inside forgetApply's transaction, before anything is deleted. A merge backup is a whole copy of the database, so it
 * holds what is being forgotten: every file in `merge-backups/` is deleted, and no merge can be undone any more (the
 * undo data, which names moved rows and keeps the relationship rows as they were, is dropped; undo then answers
 * `nothing_to_undo`). A backup that cannot be deleted fails the forget (the transaction rolls back). */
export function forgetInMerges(store, at) {
  const file = store.db.location();
  if (file) {
    const directory = backupDirectory(file);
    try {
      for (const name of listMergeBackups(directory)) fs.rmSync(path.join(directory, name), { force: true });
      if (listMergeBackups(directory).length) throw new Error('left behind');
    } catch {
      fail('MERGE_BACKUP_ERASE_FAILED', 'Could not delete the merge backups while forgetting', 500);
    }
  }
  const all = read(store, MERGES_KEY, null);
  if (!all?.records?.some(record => record.undo)) return;
  for (const record of all.records) if (record.undo) { delete record.undo; record.forgottenAt = at; }
  write(store, MERGES_KEY, all);
}
