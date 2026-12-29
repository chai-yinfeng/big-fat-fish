// Relations between two people she talks with ("关系", the owner's decision of 2026-12-21): A said "my son is called
// Zhou Yu", Zhou Yu said "my mum uses this too". When the two people's own words match, the memory worker writes one
// relation between them at night. Nobody writes one by hand and no label like "elder" exists: who is who is what she
// knows from the chats (their facts and portraits); this adds only the link between two people who both talk with her.
// The worker only carries text (capabilities/memory/relations.js): Authority decides when, builds the input, checks the
// answer and writes. The input is, for each person who has a private conversation and an active fact, a short ref
// (r1, r2, …) and that person's own facts (key and value, refs r1.f1, …), plus the relations already kept (x1, …) so
// that one may be kept or removed. No person, memory or conversation ID, no label, no account, no digest, no chat.
// The model judges which two people are related and how; Authority keeps the floors (no keyword rule):
//   - a relation cites at least one active fact of each of the two people (`from`), and names, by ref, the fact of
//     each that is their name (`aName`, `bName`): the name shown is that fact's value, never a name the model wrote;
//     either missing or not that person's own active fact, the relation is dropped whole, its reason counted;
//   - the relation and both names are short phrases (RELATIONS.phraseChars) with no line break, bracket, quote, digit,
//     or anything of SENSITIVE or a note delimiter;
//   - nothing else crosses between the two people: each side shows only the other's name and the relation.
// Storage (no schema change): two memory_items rows per relation, collection 'relations', kind 'relation', each owned
// by one of the two people, private: `{ id, kind, personId, otherId, pairId, side: 'a'|'b', call (the other's name),
// is (what the other is to this person), as (what this person is to the other), sources: [fact IDs: from and both
// names], day, at, taskId, by, revision }`. A relation is shown only while every source is an active fact of one of the
// two people (each at least once, the other's name fact theirs); otherwise both rows are hidden, and the next nightly
// run deletes them. A forget of any source, or of either row, removes both rows (memory.js `forgetPreview`). A person
// merge moves the rows and the other end with the person (person-merge.js); a relation whose two ends become the same
// person is void (status 'superseded') until the merge is undone. No retrieval, search, read, recall, listing or diary
// reads the collection: the rows are shown only in the two people's own private conversations (context.js
// `renderRelations`, after the portrait) and given to each one's portrait as material (portrait.js).
// When: in the nightly phase (from DIARY.fromHour, before DIARY.regardlessHour only once
// consolidation, the private diary and the reflection of that day are done), one call a night at most, and only when
// somebody has a new fact since the last run. The call is one of the entity's daily batches (CONSOLIDATION.perDay)
// and goes through the gateway's daily spend cap. The marker `consolidation.<entity>.relations` `{lastDay,lastAt,
// revision,invalid,issued,liveDay,last,skipped,auditDay}`; an admitted request is a maintenance_tasks row (mode 'relations'); a
// commit leaves a diary_receipts row (kind 'relations') holding a hash only. The same nightly poll deletes audit rows
// older than a year (store.js `pruneAudit`; `auditDay`: the night it was last done).
import { createHash, randomUUID } from 'node:crypto';
import { SELF_PERSON, canonical, closed, enumeration, fail, identifier } from './identity.js';
import { ReflectionDomain } from './reflection.js';
import { CONSOLIDATION, beijingDay, beijingHour } from './consolidation.js';
import { NOTE_DELIMITER, SENSITIVE } from './policies.js';
import { DIARY } from './diary.js';
import { heardNote, opaquePerson } from './context.js';
import { DEFAULT_ENTITY_ID } from './store.js';
import { MERGES_KEY } from './person-merge.js';

const DAY = 86400000, OWNER = 'person:owner';
export const RELATIONS = Object.freeze({
  /** The input: at most this many people, each with at most `facts` active facts (pinned first, then by importance,
   * newest first), all facts together within `factChars` serialized characters (an equal share each); the relations
   * kept, at most `known`, within `knownChars`. With the worker's instruction the request stays under the gateway's
   * 16000 characters for a memory completion (capabilities/memory/relations.test.js). */
  people: 20, facts: 15, factChars: 10000, known: 30, knownChars: 1500,
  /** The answer: at most this many relations and removals; a relation cites 2 to `refs` facts in `from`. */
  answer: 10, remove: 30, refs: 8,
  /** A relation and a name: at most this many characters. */
  phraseChars: 12,
  /** Shown in one person's standing profile: at most this many. */
  shown: 6,
  /** Unusable model answers in one night before that night is given up. */
  maxInvalid: 3,
});
const sha256 = value => createHash('sha256').update(value).digest('hex');
const ANSWER_KEYS = ['a', 'b', 'relation', 'inverse', 'aName', 'bName', 'from'];
const UNFIT = /[^\S ]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Nd}\[\]［］【】〔〕〖〗「」『』《》〈〉<>＜＞(){}（）｛｝"'“”‘’`]/u;
/** A short phrase as it may be kept and shown (a relation or a name), or null. */
export function relationPhrase(value) {
  if (typeof value !== 'string') return null;
  const normal = value.normalize('NFKC'), phrase = normal.replace(/ +/g, ' ').trim();
  if (!phrase || [...phrase].length > RELATIONS.phraseChars || UNFIT.test(normal) || SENSITIVE.test(phrase) || NOTE_DELIMITER.test(phrase)) return null;
  return phrase;
}
/** The line a relation row is shown as in its person's own private conversation. */
export const relationLine = row => `${row.call}（也在和你聊天）是对方的${row.is}`;
/** What a relation row says of its person, as portrait material: "<subject>是主人的妈妈". */
export const relationMaterial = (row, subject) => `${subject}是${row.otherId === OWNER ? '主人' : '另一个也在和你聊天的人'}的${row.as}`;

export class RelationsDomain extends ReflectionDomain {
  /** The people a relation may be between: everyone with a private conversation on a conversation channel (not her
   * own reserved person, not a group), the owner first. */
  relationPeople(entityId) {
    return this.store.db.prepare("SELECT DISTINCT s.person_id AS personId FROM streams s JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1' WHERE s.entity_id=? AND s.audience='private' AND s.person_id<>?").all(entityId, SELF_PERSON)
      .map(row => row.personId).sort((a, b) => (b === OWNER) - (a === OWNER) || (a < b ? -1 : a > b ? 1 : 0));
  }
  /** Whether a relation row may be shown: active, its two ends two people, every source an active fact of one of them
   * (each at least once), the other's name fact the other's. */
  #valid(item) {
    if (item.status !== 'active' || typeof item.personId !== 'string' || typeof item.otherId !== 'string' || item.personId === item.otherId || !Array.isArray(item.sources) || !item.sources.length) return false;
    const owner = this.store.db.prepare("SELECT person_id AS personId FROM memory_items WHERE id=? AND entity_id=? AND collection='facts' AND status='active'");
    const owners = item.sources.map(id => typeof id === 'string' ? owner.get(id, item.entityId)?.personId : undefined);
    if (!owners.every(personId => personId === item.personId || personId === item.otherId) || !owners.includes(item.personId) || !owners.includes(item.otherId)) return false;
    return item.sources.includes(item.nameId) && owner.get(item.nameId, item.entityId)?.personId === item.otherId;
  }
  /** Every relation row of the entity (any status), as memory entries. */
  #rows(entityId, where = '', ...args) {
    return this.store.db.prepare(`SELECT * FROM memory_items WHERE entity_id=? AND collection='relations'${where} ORDER BY json_extract(body,'$.at'),rowid`).all(entityId, ...args).map(row => this.store.memory(row));
  }
  /** A person's relations that may be shown now, oldest first. */
  relationRows(entityId, personId) {
    return this.#rows(entityId, " AND person_id=? AND status='active'", personId).filter(item => this.#valid(item));
  }
  /** The people someone has a relation with now, each directly (never someone those people know). For whom a thought
   * that came from another's chats may come up (memory.js visibility()). */
  relatedPeople(entityId, personId) {
    return [...new Set(this.relationRows(entityId, personId).map(item => item.otherId))];
  }
  /** What a person's own private conversation shows (engine.js `context()`), and nothing else: `[{id, text}]`. */
  relationsShown(entityId, personId) {
    return this.relationRows(entityId, personId).slice(0, RELATIONS.shown).map(item => ({ id: item.id, text: relationLine(item) + heardNote(item) }));
  }
  /** Deletes both rows of each pair named; returns how many rows went. */
  #drop(entityId, pairIds) {
    let rows = 0;
    for (const pairId of new Set(pairIds)) rows += Number(this.store.db.prepare("DELETE FROM memory_items WHERE entity_id=? AND collection='relations' AND json_extract(body,'$.pairId')=?").run(entityId, pairId).changes);
    return rows;
  }
  /** The nightly sweep: a pair either row of which is active but no longer valid goes whole; so does a void pair
   * (a merge made both ends one person) once that merge can no longer be undone. */
  #sweep(e, now) {
    const undo = JSON.parse(this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(MERGES_KEY)?.value ?? '{"records":[]}').records?.at(-1)?.undo;
    const held = new Set(undo?.relationsVoided ?? []);
    const gone = this.#rows(e.id).filter(item => item.status === 'active' ? !this.#valid(item) : !held.has(item.id)).map(item => item.pairId);
    const rows = this.#drop(e.id, gone);
    if (rows) this.store.audit({ type: 'relations.retired', entityId: e.id, rows, revision: this.store.nextRevision(), at: now });
  }
  /** What the request is made from: the people (short refs), their facts, the relations kept between them, and the
   * newest fact revision among them. `people`/`refs`/`known` map short refs to IDs (kept in the task row, never
   * handed out). */
  #material(e) {
    const people = {}, refs = {}, known = {}, rows = [];
    const everyone = this.relationPeople(e.id).filter(personId => this.store.db.prepare("SELECT 1 FROM memory_items WHERE entity_id=? AND person_id=? AND collection='facts' AND status='active' LIMIT 1").get(e.id, personId));
    const chosen = everyone.slice(0, RELATIONS.people), share = Math.floor(RELATIONS.factChars / Math.max(1, chosen.length));
    let left = everyone.length - chosen.length;
    chosen.forEach((personId, index) => {
      const ref = 'r' + (index + 1); people[ref] = personId;
      const facts = this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id=? AND collection='facts' AND status='active' ORDER BY pinned DESC,importance DESC,revision DESC,id LIMIT ?").all(e.id, personId, RELATIONS.facts + 1).map(row => this.store.memory(row));
      if (facts.length > RELATIONS.facts) { left++; facts.length = RELATIONS.facts; }
      const kept = []; let used = 0;
      for (const item of facts) {
        const row = { ref: `${ref}.f${kept.length + 1}`, key: String(item.key ?? ''), value: String(item.value ?? '') + heardNote(item) }, size = JSON.stringify(row).length + 1;
        if (used + size > share) { left++; continue; }
        used += size; refs[row.ref] = item.id; kept.push(row);
      }
      rows.push({ ref, facts: kept });
    });
    const refOf = Object.fromEntries(Object.entries(people).map(([ref, personId]) => [personId, ref]));
    const relations = []; let used = 0;
    for (const item of this.#rows(e.id, " AND status='active' AND json_extract(body,'$.side')='a'").filter(row => this.#valid(row))) {
      if (!refOf[item.personId] || !refOf[item.otherId] || relations.length >= RELATIONS.known) continue;
      const row = { ref: 'x' + (relations.length + 1), a: refOf[item.personId], b: refOf[item.otherId], relation: item.as, inverse: item.is }, size = JSON.stringify(row).length + 1;
      if (used + size > RELATIONS.knownChars) continue;
      used += size; known[row.ref] = item.pairId; relations.push(row);
    }
    const revision = chosen.length ? this.store.db.prepare(`SELECT MAX(json_extract(body,'$.revision')) AS revision FROM memory_items WHERE entity_id=? AND collection='facts' AND status='active' AND person_id IN (${chosen.map(() => '?').join(',')})`).get(e.id, ...chosen).revision ?? 0 : 0;
    return { people, refs, known, rows, relations, revision, left };
  }
  /** Maintenance credential only. The relations request of the night that just ended, or `task: null` with a reason.
   * Done for that night once it is answered, found to have nothing new (no model call) or given up. */
  relationsNext(entityId, input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const e = this.entity(entityId), world = this.worldStatus(), now = this.now();
      if (world.paused) return { entityId: e.id, task: null, reason: 'paused' };
      const all = this.consolidationState(), stored = JSON.stringify(all), own = this.consolidationOwn(all, e.id, now), mine = own.relations ||= {};
      const done = value => { if (JSON.stringify(all) !== stored) this.saveConsolidationState(all); return value; };
      const idle = reason => done({ entityId: e.id, task: null, reason });
      const today = beijingDay(now), yesterday = beijingDay(now - DAY), hour = beijingHour(now);
      // Staging and tests only (relationsTrigger): the running day, as if it had ended.
      if (mine.liveDay !== today) delete mine.liveDay;
      const live = mine.liveDay === today, day = live ? today : yesterday;
      if (!live && hour < DIARY.fromHour) return idle('idle');
      if (live ? this.consolidationWaiting(e.id, now) || own.diary?.liveDay === today || own.reflection?.liveDay === today
        : hour < DIARY.regardlessHour && (this.consolidationWaiting(e.id, now) || !((own.diary?.lastDay ?? '') >= day) || !((own.reflection?.lastDay ?? '') >= day))) return idle('waiting');
      // The night's housekeeping, whether or not relations are due: audit rows older than a year, one batch a poll until none
      // is left, once a night (`auditDay`).
      if ((mine.auditDay ?? '') < day && this.store.pruneAudit(now)) mine.auditDay = day;
      if ((mine.lastDay ?? '') >= day) return idle('idle');
      this.#sweep(e, now);
      const material = this.#material(e);
      // Nobody to relate, or no new fact since the last run: done for the night without a call.
      if (material.rows.length < 2 || material.revision <= (mine.revision ?? 0)) { mine.lastDay = day; if (live) delete mine.liveDay; return idle('idle'); }
      if (own.calls >= CONSOLIDATION.perDay) return idle('budget');
      const taskId = sha256(canonical({ kind: 'relations', entityId: e.id, day, after: mine.lastAt ?? 0, people: material.people, refs: material.refs, known: material.known, epoch: e.memory_epoch, worldRevision: world.revision }));
      this.store.db.prepare('INSERT OR IGNORE INTO maintenance_tasks(id,entity_id,epoch,cursor,world_revision,mode,source_ids) VALUES(?,?,?,?,?,?,?)')
        .run(taskId, e.id, e.memory_epoch, 0, world.revision, 'relations', JSON.stringify({ day, people: material.people, refs: material.refs, known: material.known, revision: material.revision }));
      // Counted when handed out, like a diary.
      own.calls++; mine.issued = taskId;
      if (material.left) this.ceilingHit('relations.input', { left: material.left });
      // Short refs only: no memory, person or conversation ID, no label, no account.
      return done({ entityId: e.id, task: { taskId, day, people: material.rows, relations: material.relations } });
    });
  }
  /** Maintenance credential only. `outcome`: 'ok' with the model's answer `{relations, remove}`, 'invalid' (unusable)
   * or 'deferred' (the gateway's spend cap refused the call: the batch is returned). An answer out of shape is
   * unusable as a whole; inside a well-shaped one each relation is checked on its own and a refused one is dropped
   * whole, its reason code counted (`rejected`), its text kept nowhere. */
  relationsCommit(entityId, input) {
    closed(input, ['taskId', 'outcome', 'relations', 'remove'], ['taskId', 'outcome']);
    identifier(input.taskId);
    enumeration(input.outcome, ['ok', 'invalid', 'deferred']);
    const encoding = sha256(canonical(input));
    return this.store.transaction(() => {
      const e = this.entity(entityId), world = this.worldStatus(), now = this.now();
      const receipt = this.store.db.prepare("SELECT canonical FROM diary_receipts WHERE task_id=? AND kind='relations'").get(input.taskId);
      if (receipt) {
        if (receipt.canonical !== encoding) fail('CONFLICT', 'Relations retry changed content', 409);
        return { status: 'committed', replayed: true };
      }
      const row = this.store.db.prepare("SELECT * FROM maintenance_tasks WHERE id=? AND entity_id=? AND mode='relations'").get(input.taskId, e.id);
      if (!row || world.paused || row.world_revision !== world.revision || row.epoch !== e.memory_epoch) fail('CONFLICT', 'Relations request is no longer current', 409);
      const task = JSON.parse(row.source_ids), all = this.consolidationState(), own = this.consolidationOwn(all, e.id, now), mine = own.relations ||= {};
      if (task.day <= (mine.lastDay ?? '')) fail('CONFLICT', 'Relations request is no longer current', 409);
      const close = () => {
        mine.lastDay = task.day; mine.lastAt = now; mine.revision = task.revision; delete mine.invalid; delete mine.issued;
        if (mine.liveDay === task.day) delete mine.liveDay;
        this.store.db.prepare("DELETE FROM maintenance_tasks WHERE entity_id=? AND mode='relations'").run(e.id);
      };
      if (input.outcome === 'deferred') {
        if (mine.issued === input.taskId) { own.calls = Math.max(0, own.calls - 1); delete mine.issued; }
        own.deferredAt = now;
        this.saveConsolidationState(all);
        return { status: 'deferred' };
      }
      const answer = input.outcome === 'ok' ? shaped(input) : null;
      if (!answer) {
        if (mine.issued === input.taskId) { mine.invalid = mine.invalid?.day === task.day ? { day: task.day, count: mine.invalid.count + 1 } : { day: task.day, count: 1 }; delete mine.issued; }
        const skipped = mine.invalid?.day === task.day && mine.invalid.count >= RELATIONS.maxInvalid;
        if (skipped) {
          close(); mine.skipped = (mine.skipped ?? 0) + 1;
          this.store.audit({ type: 'relations.skipped', entityId: e.id, day: task.day, reason: 'invalid_output', revision: this.store.nextRevision(), at: now });
        }
        this.saveConsolidationState(all);
        return { status: skipped ? 'skipped' : 'invalid' };
      }
      const rejected = {}, refuse = code => { rejected[code] = (rejected[code] ?? 0) + 1; };
      // Removals first: a relation the model no longer finds in the material.
      const removedPairs = [];
      for (const ref of answer.remove) {
        const pairId = task.known[ref];
        if (!pairId) { refuse('unknown_id'); continue; }
        if (!removedPairs.includes(pairId)) removedPairs.push(pairId);
      }
      let removed = this.#drop(e.id, removedPairs) / 2;
      const owner = this.store.db.prepare("SELECT person_id AS personId,body FROM memory_items WHERE id=? AND entity_id=? AND collection='facts' AND status='active'");
      const kept = [], seen = new Set();
      for (const item of answer.relations) {
        const personA = task.people[item.a], personB = task.people[item.b];
        if (!personA || !personB || personA === personB) { refuse('unknown_person'); continue; }
        const from = [...new Set(item.from)], mineOf = (ref, side) => typeof ref === 'string' && ref.startsWith(side + '.') && Object.hasOwn(task.refs, ref);
        if (from.length < 2 || !from.every(ref => mineOf(ref, item.a) || mineOf(ref, item.b)) || !from.some(ref => mineOf(ref, item.a)) || !from.some(ref => mineOf(ref, item.b))) { refuse('uncited'); continue; }
        if (!mineOf(item.aName, item.a) || !mineOf(item.bName, item.b)) { refuse('no_name'); continue; }
        const relation = relationPhrase(item.relation), inverse = relationPhrase(item.inverse);
        if (!relation || !inverse) { refuse('relation'); continue; }
        // The sources as they are now: one forgotten, replaced or no longer theirs since the request drops it.
        const ids = [...new Set([...from, item.aName, item.bName].map(ref => task.refs[ref]))], sideOf = ref => ref.startsWith(item.a + '.') ? personA : personB;
        if (![...from, item.aName, item.bName].every(ref => owner.get(task.refs[ref], e.id)?.personId === sideOf(ref))) { refuse('source_gone'); continue; }
        const nameA = relationPhrase(String(JSON.parse(owner.get(task.refs[item.aName], e.id).body).value ?? '')), nameB = relationPhrase(String(JSON.parse(owner.get(task.refs[item.bName], e.id).body).value ?? ''));
        if (!nameA || !nameB) { refuse('name'); continue; }
        const pair = [personA, personB].sort().join('\u0000');
        if (seen.has(pair)) { refuse('duplicate'); continue; }
        seen.add(pair);
        kept.push({ personA, personB, relation, inverse, nameA, nameB, nameIdA: task.refs[item.aName], nameIdB: task.refs[item.bName], ids });
      }
      let written = 0, same = 0;
      for (const item of kept) {
        // One relation between two people: a new one takes the place of what was kept between them.
        const old = this.#rows(e.id, " AND status='active' AND person_id=? AND json_extract(body,'$.otherId')=?", item.personA, item.personB)[0];
        if (old && old.is === item.inverse && old.as === item.relation && old.call === item.nameB && this.#rows(e.id, " AND status='active' AND person_id=? AND json_extract(body,'$.pairId')=?", item.personB, old.pairId)[0]?.call === item.nameA) { same++; continue; }
        const replaced = this.#rows(e.id, " AND status='active' AND ((person_id=? AND json_extract(body,'$.otherId')=?) OR (person_id=? AND json_extract(body,'$.otherId')=?))", item.personA, item.personB, item.personB, item.personA).map(row => row.pairId);
        this.#drop(e.id, replaced);
        const pairId = randomUUID(), revision = this.store.nextRevision();
        const insert = (personId, otherId, side, call, nameId, is, as) => this.store.insertMemory(e.id, 'relations', {
          id: randomUUID(), kind: 'relation', personId, visibility: 'private', otherId, pairId, side, call, nameId, is, as, sources: item.ids, day: task.day, at: now, taskId: input.taskId, by: 'relations', revision,
        }, world.worldNow, { importance: 0.5 });
        // "a is b's relation", so for a the other (b) is a's inverse, and for b the other (a) is b's relation.
        insert(item.personA, item.personB, 'a', item.nameB, item.nameIdB, item.inverse, item.relation);
        insert(item.personB, item.personA, 'b', item.nameA, item.nameIdA, item.relation, item.inverse);
        written++;
      }
      close(); delete own.deferredAt;
      this.store.db.prepare('INSERT INTO diary_receipts(task_id,kind,diary_id,canonical) VALUES(?,?,?,?)').run(input.taskId, 'relations', '', encoding);
      const result = { day: task.day, written, same, removed, rejected };
      // How the last one went, for the operator: counts and reason codes, no text.
      mine.last = result;
      this.store.audit({ type: 'relations.committed', entityId: e.id, ...result, revision: this.store.nextRevision(), at: now });
      this.saveConsolidationState(all);
      return { status: 'committed', ...result };
    });
  }
  /** Staging and tests only (the operator route exists only with `allowDiaryTrigger`): the running Beijing day is
   * handed out by relationsNext as if it had ended. */
  relationsTrigger(input = {}) {
    closed(input, ['entityId'], []);
    return this.store.transaction(() => {
      const e = this.entity(input.entityId), now = this.now(), all = this.consolidationState(), own = this.consolidationOwn(all, e.id, now), mine = own.relations ||= {};
      mine.liveDay = beijingDay(now);
      if (mine.lastDay === mine.liveDay) delete mine.lastDay;
      this.saveConsolidationState(all);
      return { entityId: e.id, day: mine.liveDay };
    });
  }
  /** Operator only, read-only: every relation kept, one per pair: the two people's opaque labels, what a is to b and
   * b to a, when it was written, whether it is shown now; and how the last nightly run went. No name. */
  relationsView(input = {}) {
    closed(input, ['entityId'], []);
    const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), rows = this.#rows(e.id, " AND status='active'");
    const relations = rows.filter(item => item.side === 'a').map(item => {
      const other = rows.find(row => row.pairId === item.pairId && row.side === 'b');
      return { id: item.pairId, a: opaquePerson(item.personId), aOwner: item.personId === OWNER, b: opaquePerson(item.otherId), bOwner: item.otherId === OWNER, relation: item.as, inverse: item.is, day: item.day ?? null, at: item.at ?? null, shown: this.#valid(item) && Boolean(other && this.#valid(other)) };
    });
    const mine = this.consolidationState()[e.id]?.relations ?? {};
    return { entityId: e.id, relations, state: { lastDay: mine.lastDay ?? null, lastAt: mine.lastAt ?? null, last: mine.last ?? null, skipped: mine.skipped ?? 0 } };
  }
  /** Operator only: `{entityId?, id}` (a relation as relationsView lists it). Both rows go. Not a forget; no pause
   * needed (the rows hold a name and a relation, both from what the two people said, and nothing else). */
  deleteRelation(input) {
    closed(input, ['entityId', 'id'], ['id']);
    identifier(input.id);
    return this.store.transaction(() => {
      const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), rows = this.#drop(e.id, [input.id]);
      // Already gone: the page is out of date.
      if (!rows) fail('CONFLICT', 'Relation not found', 409);
      const revision = this.store.nextRevision();
      this.store.audit({ type: 'relation.deleted', entityId: e.id, rows, revision, at: this.now() });
      return { id: input.id, rows, revision };
    });
  }
}

/** The answer in bounded form, or null when it is out of shape (the whole answer is then unusable). */
function shaped(input) {
  const relations = input.relations ?? [], remove = input.remove ?? [];
  if (!Array.isArray(relations) || relations.length > RELATIONS.answer || !Array.isArray(remove) || remove.length > RELATIONS.remove || remove.some(ref => typeof ref !== 'string')) return null;
  for (const item of relations) {
    if (item === null || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !ANSWER_KEYS.includes(key))) return null;
    if (!['a', 'b', 'relation', 'inverse', 'aName', 'bName'].every(key => item[key] === undefined || typeof item[key] === 'string')) return null;
    if (!Array.isArray(item.from) || item.from.length > RELATIONS.refs || item.from.some(ref => typeof ref !== 'string')) return null;
  }
  return { relations, remove };
}
