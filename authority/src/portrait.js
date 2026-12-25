// A person's portrait ("画像", step-5 plan 5): one short neutral text per person, plainly saying what kind of person
// they are and how they stand with her. It stands in that person's own private conversation where the line-by-line
// fact profile stood (context.js `renderPortrait`), with the owner's pinned facts after it, inside the same
// PROFILE_CHARS. Nobody else's conversation, no group, not her private time.
// When: consolidation revises it, a private batch at a time (consolidation.js): the batch carries the sentences shown
// now and this person's relations with others she talks with (relations.js, worded by Authority: "是主人的妈妈", no
// name) by short ref, and the answer may update, add or remove sentences. The portrait is the same for every persona
// card. No person, memory or conversation ID leaves Authority, no label and no account: short refs only.
// Every sentence cites what it rests on (`from`: IDs of this person's facts, digests and relations, checked when it
// is committed); a sentence without a valid citation is dropped whole. When it is read the citations are checked
// again: a sentence any of whose sources is gone, superseded or no longer this person's is not shown. A forget also
// rewrites every stored version (memory.js `forgetPreview`/`forgetApply`): a sentence citing a forgotten item is
// removed, so nothing forgotten stays in a portrait. Authority judges no wording beyond the retention floor
// (SENSITIVE): what it bounds is what goes in, the citations and the lengths.
// Storage (no schema change): a memory_items row, collection 'portrait', kind 'portrait', owned by the person, private:
// `{ id, kind, personId, portraitOf, sentences: [{ text, from: [memory IDs] }], day, at, taskId, previousId?, by,
// via }`. The current version is the newest active one (by `at`); replaced ones are 'superseded', PORTRAIT.versions
// kept. `portraitOf` is who it was written for: a merge moves the row (person_id, personId) but not that, which is
// how the undo knows whose it was. No retrieval, search, read, recall, listing or diary reads the collection. The
// owner's lock is under the metadata key 'portrait' `{[entity]:{people:{[person]:{locked}}}}`.
import { randomUUID } from 'node:crypto';
import { SELF_PERSON, closed, fail } from './identity.js';
import { RelationsDomain, relationMaterial } from './relations.js';
import { UNSAFE_DIGEST, beijingDay } from './consolidation.js';
import { SENSITIVE } from './policies.js';
import { beijingDated, heardNote, opaquePerson } from './context.js';
import { DEFAULT_ENTITY_ID } from './store.js';

const OWNER = 'person:owner';
export const PORTRAIT = Object.freeze({
  /** Relations with others she talks with offered as material (relations.js). */
  relations: 6,
  /** A portrait: at most this many sentences, each at most `sentenceChars`, all together at most `chars` (the
   * portrait's share of PROFILE_CHARS; the header and the pinned facts take the rest), each citing 1 to `refs` items. */
  sentences: 12, sentenceChars: 120, chars: 600, refs: 8,
  /** Replaced versions kept per person. */
  versions: 10,
});
export const PORTRAIT_KEY = 'portrait';
/** The text of a version: its sentences one after another. */
export const portraitText = sentences => sentences.map(sentence => sentence.text).join('');

export class PortraitDomain extends RelationsDomain {
  /** The owner's settings of the portraits (metadata key 'portrait'): per entity and person, whether it is locked. */
  portraitSettings() {
    const row = this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(PORTRAIT_KEY);
    return row ? JSON.parse(row.value) : {};
  }
  portraitLocked(entityId, personId) { return this.portraitSettings()[entityId]?.people?.[personId]?.locked === true; }
  /** The people a portrait is written for: everyone with a private conversation on a conversation channel (not her
   * own reserved person, not a group), the owner first. */
  portraitPeople(entityId) {
    return this.store.db.prepare("SELECT DISTINCT s.person_id AS personId FROM streams s JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1' WHERE s.entity_id=? AND s.audience='private' AND s.person_id<>?").all(entityId, SELF_PERSON)
      .map(row => row.personId).sort((a, b) => (b === OWNER) - (a === OWNER) || (a < b ? -1 : a > b ? 1 : 0));
  }
  /** Every version held for a person, oldest first (as memory entries with their row status). */
  portraitVersions(entityId, personId) {
    return this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id=? AND collection='portrait' ORDER BY json_extract(body,'$.at'),rowid").all(entityId, personId).map(row => this.store.memory(row));
  }
  /** The current version (the newest active one), or null. */
  currentPortrait(entityId, personId) {
    return this.portraitVersions(entityId, personId).findLast(item => item.status === 'active') ?? null;
  }
  /** Whether a memory ID may still be cited for a person: one of their active facts or of their active digests of a
   * private conversation, or one of their relations that may be shown (relations.js). */
  #citable(entityId, personId) {
    const query = this.store.db.prepare("SELECT 1 FROM memory_items WHERE id=? AND entity_id=? AND person_id=? AND status='active' AND (collection='facts' OR (collection='experiences' AND kind='digest' AND COALESCE(json_extract(body,'$.scope.kind'),'person')='person'))");
    let relations = null;
    return id => Boolean(query.get(id, entityId, personId)) || (relations ??= new Set(this.relationRows(entityId, personId).map(item => item.id))).has(id);
  }
  /** The current portrait as it may be shown now: `{ id, sentences }` with only the sentences every source of which
   * is still citable, or null when there is none or nothing of it is left. Read for the person's own private
   * conversation (engine.js `context()`) and nowhere else. */
  portraitShown(entityId, personId) {
    const current = this.currentPortrait(entityId, personId);
    if (!current) return null;
    const citable = this.#citable(entityId, personId), sentences = (current.sentences ?? []).filter(sentence => Array.isArray(sentence.from) && sentence.from.length && sentence.from.every(citable));
    return sentences.length ? { id: current.id, sentences: sentences.map(sentence => ({ text: sentence.text + heardNote({ heard: this.store.heardAny(sentence.from) }) })) } : null;
  }
  /** What a private consolidation batch offers of this person's portrait (consolidation.js), or null while the owner
   * has it locked (then it carries none and no portrait operation is taken). `rows`: the sentences shown now,
   * each with a short ref (p…); `refs` maps a ref to its index in the current version (`currentId`, null when there
   * is none yet). */
  portraitForConsolidation(entityId, personId) {
    if (this.portraitLocked(entityId, personId)) return null;
    const current = this.currentPortrait(entityId, personId), citable = this.#citable(entityId, personId), refs = {}, rows = [];
    (current?.sentences ?? []).forEach((sentence, index) => {
      if (!(Array.isArray(sentence.from) && sentence.from.length && sentence.from.every(citable))) return;
      const ref = 'p' + (rows.length + 1); refs[ref] = index; rows.push({ id: ref, text: sentence.text, ...(this.store.heardAny(sentence.from) ? { heard: true } : {}) });
    });
    // This person's relations (relations.js) as material a sentence may cite (r…), worded by Authority: no name.
    const relationRefs = {}, relations = this.relationRows(entityId, personId).slice(0, PORTRAIT.relations).map((item, index) => { const ref = 'r' + (index + 1); relationRefs[ref] = item.id; return { id: ref, text: relationMaterial(item, '对方') + heardNote(item) }; });
    return { currentId: current?.id ?? null, refs, rows, relations, relationRefs };
  }
  /** Inside the consolidation commit: the batch's portrait operations (update{id,text,from},
   * add{text,from}, remove{id}) applied to the version it was offered. Each is checked
   * on its own (a refused one is dropped, its reason counted): `from` 1 to PORTRAIT.refs refs, each a fact the
   * batch offered (`refs`, short ref -> memory ID, a fact this commit replaced already mapped to its new row), one of
   * the person's relations it offered (`r…`, `offered.relations`) or `d`,
   * the digest this commit wrote, still citable; a text of 1 to PORTRAIT.sentenceChars characters with nothing
   * SENSITIVE; at most PORTRAIT.sentences sentences and PORTRAIT.chars characters (what goes past is refused as
   * over_budget). The owner's lock as it stands now: locked, nothing is written. A version is written when the text
   * changed and something is left; it replaces every version current until now (after a merge there may be two). */
  portraitFromConsolidation({ entityId, personId, offered, ops, refs, digestId, taskId, worldAt, now }) {
    const rejected = {}, refuse = code => { rejected[code] = (rejected[code] ?? 0) + 1; }, citable = this.#citable(entityId, personId);
    const current = this.currentPortrait(entityId, personId);
    // Locked now or when handed out; or another version was written since (the refs no longer point where they did).
    if (!offered || this.portraitLocked(entityId, personId) || (current?.id ?? null) !== offered.currentId) {
      const written = !offered || this.portraitLocked(entityId, personId) ? 'locked' : 'stale';
      for (let index = 0; index < ops.length; index++) refuse(written);
      return { written, sentences: 0, rejected };
    }
    const sentences = (current?.sentences ?? []).map(sentence => ({ ...sentence })), added = [], removed = new Set();
    const shaped = op => {
      const text = op.text.trim(), from = [...new Set(op.from)].map(ref => ref === 'd' ? digestId : /^f\d{1,3}$/.test(ref) ? refs[ref] : /^r\d{1,2}$/.test(ref) ? offered.relations?.[ref] : undefined);
      if (!from.length || from.length > PORTRAIT.refs || from.some(id => !id)) return refuse('uncited');
      if (!text || [...text].length > PORTRAIT.sentenceChars) return refuse('length');
      if (SENSITIVE.test(text) || UNSAFE_DIGEST.test(text)) return refuse('sensitive');
      if (!from.every(citable)) return refuse('source_gone');
      return { text, from };
    };
    for (const op of ops) {
      const index = op.op === 'add' ? undefined : offered.refs[op.id];
      if (op.op !== 'add' && (index === undefined || removed.has(index))) { refuse('unknown_id'); continue; }
      if (op.op === 'remove') { removed.add(index); continue; }
      const sentence = shaped(op);
      if (!sentence) continue;
      if (op.op === 'update') sentences[index] = sentence; else added.push(sentence);
    }
    const kept = []; let used = 0;
    for (const sentence of [...sentences.filter((_, index) => !removed.has(index)), ...added]) {
      const size = [...sentence.text].length;
      if (kept.length >= PORTRAIT.sentences || used + size > PORTRAIT.chars) { refuse('over_budget'); continue; }
      used += size; kept.push({ text: sentence.text, from: sentence.from });
    }
    const written = !kept.length ? 'empty' : current && portraitText(current.sentences ?? []) === portraitText(kept) && JSON.stringify(current.sentences.map(sentence => sentence.from)) === JSON.stringify(kept.map(sentence => sentence.from)) ? 'same' : 'written';
    let portraitId = null;
    if (written === 'written') {
      portraitId = randomUUID();
      for (const old of this.portraitVersions(entityId, personId).filter(item => item.status === 'active')) this.store.db.prepare("UPDATE memory_items SET status='superseded',superseded_by=? WHERE id=?").run(portraitId, old.id);
      this.store.insertMemory(entityId, 'portrait', {
        id: portraitId, kind: 'portrait', personId, portraitOf: personId, visibility: 'private', sentences: kept,
        ...(current ? { previousId: current.id } : {}), day: beijingDay(now), at: now, taskId, by: 'consolidation', via: 'consolidation', revision: this.store.nextRevision(),
      }, worldAt, { importance: 0.5 });
      const old = this.portraitVersions(entityId, personId).filter(item => item.status !== 'active' && item.portraitOf === personId);
      for (const item of old.slice(0, Math.max(0, old.length - PORTRAIT.versions))) this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(item.id);
    }
    return { written, sentences: kept.length, rejected, ...(portraitId ? { portraitId } : {}) };
  }
  /** The person behind an opaque label among the people a portrait is written for. */
  #person(e, label) {
    if (typeof label !== 'string' || !/^p-[0-9a-f]{6}$/.test(label)) fail('VALIDATION_ERROR', 'person must be an opaque person label');
    const personId = this.portraitPeople(e.id).find(id => opaquePerson(id) === label);
    if (!personId) fail('CONFLICT', 'Person not found', 409);
    return personId;
  }
  /** Operator only, read-only: one person's portrait (by opaque label). The current version sentence by sentence,
   * each with whether it is shown now and what it rests on (each source as it is now: a fact's key and value, a
   * digest's summary and day, or gone), the versions it replaced (newest first) and the owner's lock. */
  portraitView(input) {
    closed(input, ['entityId', 'person'], ['person']);
    const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), personId = this.#person(e, input.person), citable = this.#citable(e.id, personId);
    const versions = this.portraitVersions(e.id, personId), current = versions.findLast(item => item.status === 'active') ?? null;
    const source = id => {
      const row = this.store.db.prepare('SELECT * FROM memory_items WHERE id=? AND entity_id=?').get(id, e.id), item = row && this.store.memory(row);
      if (!item || !citable(id)) return { id, kind: 'gone' };
      if (item.kind === 'relation') return { id, kind: 'relation', text: relationMaterial(item, '这个人') };
      return item.kind === 'digest' ? { id, kind: 'digest', summary: String(item.summary ?? ''), ...beijingDated(item.toAt) } : { id, kind: 'fact', key: String(item.key ?? ''), value: String(item.value ?? '') };
    };
    const version = item => ({ id: item.id, at: item.at ?? null, day: item.day ?? null, text: portraitText(item.sentences ?? []) });
    return {
      entityId: e.id, person: input.person, owner: personId === OWNER, locked: this.portraitLocked(e.id, personId),
      current: current && { ...version(current), sentences: (current.sentences ?? []).map(sentence => { const sources = (sentence.from ?? []).map(source); return { text: sentence.text, shown: sources.length > 0 && sources.every(item => item.kind !== 'gone'), sources }; }) },
      versions: versions.filter(item => item !== current).reverse().slice(0, PORTRAIT.versions).map(version),
    };
  }
  /** Operator only: `{entityId?,person,locked}`. While a person's portrait is locked consolidation is not offered it and
   * writes none (the lock is read again when an answer is committed). A forget still removes the
   * sentences that cite what it forgets. No pause needed. The lock stays with that person: a merge does not carry it
   * to the one kept, and an undo finds it where it was. */
  setPortraitLock(input) {
    closed(input, ['entityId', 'person', 'locked'], ['person', 'locked']);
    if (typeof input.locked !== 'boolean') fail('VALIDATION_ERROR', 'locked must be boolean');
    return this.store.transaction(() => {
      const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), personId = this.#person(e, input.person), all = this.portraitSettings();
      ((all[e.id] ||= {}).people ||= {})[personId] = { locked: input.locked };
      this.store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(PORTRAIT_KEY, JSON.stringify(all));
      const revision = this.store.nextRevision();
      this.store.audit({ type: 'portrait.locked', entityId: e.id, person: input.person, locked: input.locked, revision, at: this.now() });
      return { person: input.person, locked: input.locked, revision };
    });
  }
}
