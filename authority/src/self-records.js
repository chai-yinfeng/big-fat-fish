// Her own records (方案 B): the moods and essays she writes when she wakes, and what she read or watched on her own
// (an activity record), are memory_items rows, collection 'notes', owned by the reserved person `person:self` (who is
// nobody), private, kind 'mood', 'essay' or 'activity'. All are kept; what limits them is what is read back (initiations.js:
// her briefing, her work time and her nightly reflection read the newest by time; the rest is found by her memory
// tools in her own conversation only, memory.js `visibility()`).
// The body is the record as the metadata key 'initiative' kept it (`moods`, `notes`, `activities`), every field kept,
// plus `kind`, `personId` and `visibility`; an activity's own kind ('web' or 'video') is `activity`. A record written by
// a release before records had IDs is named `<wakeId>:<at>`, as it always was (`legacyId`, which her own items made from
// it name); a note of such a release written in the same call as a mood has the same name, so its row is
// `<wakeId>:<at>:note`. Each row is in the token index
// (`memory_tokens`): the text of a mood or an essay, the title and excerpt of an activity.
// The metadata lists are gone from 'initiative': a copy there would outlive a forget of its row (`dropListCopies`).
// Her private diaries' token index (`diary_tokens`, migration 3): only the tokens of a private diary's text, no text.
// This file imports nothing that imports the store, so migrations.js may use it.
import { tokenize } from './util.js';
import { SELF_PERSON, fail } from './identity.js';

const DEFAULT_ENTITY = 'entity:big-fat-fish';
export const SELF_RECORDS = Object.freeze({
  /** The metadata list of 'initiative' -> the kind of the row. */
  lists: Object.freeze({ moods: 'mood', notes: 'essay', activities: 'activity' }),
  /** Stored importance (they are not ranked by the retention half-life: nothing removes them by age). */
  importance: 0.5,
});
/** The ID of a record. One written by a release before they had IDs is named by its wake-up and its time. */
export const recordId = item => item.id ?? `${item.wakeId}:${item.at}`;
/** What a record says, for the token index and a search: a mood's or an essay's text, an activity's title and excerpt. */
export const recordContent = body => body?.kind === 'activity' ? [body.title, body.excerpt].filter(value => typeof value === 'string' && value).join(' ') : String(body?.text ?? '');

/** A record of a metadata list as a row body. */
export function recordBody(list, item) {
  const kind = SELF_RECORDS.lists[list], legacy = item.id === undefined ? recordId(item) : null;
  const id = legacy && kind === 'essay' ? `${legacy}:note` : recordId(item), named = { id, ...(legacy ? { legacyId: legacy } : {}) };
  return kind === 'activity'
    ? { ...item, ...named, kind, activity: item.kind, personId: SELF_PERSON, visibility: 'private' }
    : { ...item, ...named, kind, personId: SELF_PERSON, visibility: 'private' };
}
/** A row body as the record its metadata list held (for what is read). */
export function recordOf(body) {
  const { kind, activity, personId: _person, visibility: _visibility, ...rest } = body;
  return kind === 'activity' ? { ...rest, kind: activity } : rest;
}

function nextRevision(db) {
  const revision = JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='revision'").get().value) + 1;
  db.prepare("UPDATE metadata SET value=? WHERE key='revision'").run(JSON.stringify(revision));
  return revision;
}
/** Writes one record (a new row, or the body of the row with its ID) and its tokens. Inside the caller's transaction. */
export function writeRecord(db, entityId, body, worldAt) {
  const revision = nextRevision(db);
  db.prepare(`INSERT INTO memory_items(id,entity_id,collection,person_id,visibility,kind,status,importance,pinned,created_world_at,revision,superseded_by,body)
    VALUES(?,?,'notes',?,'private',?,'active',?,0,?,?,NULL,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,revision=excluded.revision`)
    .run(body.id, entityId, SELF_PERSON, body.kind, SELF_RECORDS.importance, worldAt, revision, JSON.stringify(body));
  const entity = db.prepare('SELECT entity_id FROM memory_items WHERE id=?').get(body.id).entity_id;
  db.prepare('DELETE FROM memory_tokens WHERE memory_id=?').run(body.id);
  const insert = db.prepare('INSERT OR IGNORE INTO memory_tokens(entity_id,token,memory_id) VALUES(?,?,?)');
  for (const token of new Set(tokenize(recordContent(body)))) insert.run(entity, token, body.id);
  return revision;
}
/** The entity her records belong to when the record does not say: the one her own conversation is bound to, else the
 * default entity, else the first there is. */
function recordEntity(db) {
  return db.prepare("SELECT entity_id AS id FROM streams WHERE person_id=? ORDER BY rowid LIMIT 1").get(SELF_PERSON)?.id
    ?? db.prepare('SELECT id FROM entities WHERE id=?').get(DEFAULT_ENTITY)?.id ?? db.prepare('SELECT id FROM entities ORDER BY id LIMIT 1').get()?.id ?? null;
}
const initiative = db => { const row = db.prepare("SELECT value FROM metadata WHERE key='initiative'").get(); return row ? JSON.parse(row.value) : {}; };
const has = db => db.prepare('SELECT 1 FROM memory_items WHERE id=?');

/** Migration 2: every mood, note and activity record of 'initiative' becomes a row, with its ID and time. The metadata
 * lists go after it, at the same start (`dropListCopies`). Returns the counts; an audit entry records them (counts only). */
export function migrateSelfRecords(db, now = Date.now()) {
  const own = initiative(db), counts = { moods: 0, notes: 0, activities: 0 }, entityId = recordEntity(db), exists = has(db);
  // A database without her private time (a new one included) has nothing to move and records nothing.
  if (!entityId || !db.prepare("SELECT 1 FROM metadata WHERE key='initiative'").get()) return counts;
  for (const list of Object.keys(SELF_RECORDS.lists)) for (const item of Array.isArray(own[list]) ? own[list] : []) {
    if (!item || typeof item !== 'object') continue;
    const body = recordBody(list, item);
    if (exists.get(body.id)) continue;
    writeRecord(db, entityId, body, Number.isSafeInteger(item.at) ? item.at : 0);
    counts[list]++;
  }
  db.prepare('INSERT INTO audit(body) VALUES(?)').run(JSON.stringify({ type: 'migration.self-records', ...counts, at: now }));
  return counts;
}
/** At each start after migration 2 (store.js): the lists `moods`, `notes` and `activities` leave the metadata key
 * 'initiative' (releases up to 95891b2 kept copies of the rows there). Every record in them must have its row: with one
 * that has none nothing is removed and the start is refused. Inside the caller's transaction. */
export function dropListCopies(db) {
  const own = initiative(db), lists = Object.keys(SELF_RECORDS.lists).filter(list => Object.hasOwn(own, list));
  if (!lists.length) return;
  const row = db.prepare("SELECT 1 FROM memory_items WHERE id=? AND person_id=? AND collection='notes' AND kind=?");
  for (const list of lists) for (const item of Array.isArray(own[list]) ? own[list] : []) {
    if (!item || typeof item !== 'object') continue;
    if (!row.get(recordBody(list, item).id, SELF_PERSON, SELF_RECORDS.lists[list])) fail('SELF_RECORD_WITHOUT_ROW', `A record of metadata initiative.${list} has no row; nothing was removed`, 500);
  }
  for (const list of lists) delete own[list];
  db.prepare("UPDATE metadata SET value=? WHERE key='initiative'").run(JSON.stringify(own));
}

/** Whether the diary token index (migration 3) is there: a migration list of a test or a drill may not have it. */
export const hasDiaryTokens = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='diary_tokens'").get() !== undefined;
/** Puts one private diary's text into the diary token index. */
export function indexDiary(db, entityId, diaryId, text) {
  const insert = db.prepare('INSERT OR IGNORE INTO diary_tokens(entity_id,token,diary_id) VALUES(?,?,?)');
  for (const token of new Set(tokenize(text))) insert.run(entityId, token, diaryId);
}
/** Migration 3: the table, and every private diary there is put in it. */
export function migrateDiaryTokens(db) {
  db.exec(`CREATE TABLE diary_tokens(entity_id TEXT NOT NULL,token TEXT NOT NULL,diary_id TEXT NOT NULL REFERENCES diaries(id) ON DELETE CASCADE,PRIMARY KEY(entity_id,token,diary_id));
    CREATE INDEX diary_tokens_diary ON diary_tokens(diary_id);`);
  let count = 0;
  for (const row of db.prepare("SELECT id,entity_id,body FROM diaries WHERE kind='private'").all()) { indexDiary(db, row.entity_id, row.id, String(JSON.parse(row.body).text ?? '')); count++; }
  return count;
}
