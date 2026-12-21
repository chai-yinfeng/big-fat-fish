// A person's portrait ("画像", step-5 plan 5): one short neutral text per person, plainly saying what kind of person
// they are and how they stand with her, written at night from that person's facts and digest summaries. It stands in
// that person's own private conversation where the line-by-line fact profile stood (context.js `renderPortrait`),
// with the owner's pinned facts after it, inside the same PROFILE_CHARS. Nobody else's conversation, no group, not her
// private time.
// The worker only carries text (capabilities/memory/portrait.js): Authority decides when and for whom, builds the
// input, checks the answer and writes. The input is the person's facts (key and value), the summaries of their
// digests and their relations with others she talks with (relations.js, worded by Authority: "是主人的妈妈", no name),
// never her feeling in a digest, her notes or anything of a persona card: the portrait is the same for every card. No person, memory or conversation ID leaves Authority, no label and no account: short refs only.
// Every sentence cites what it rests on (`from`: IDs of this person's facts and digests, checked when it is
// committed); a sentence without a valid citation is dropped whole. When it is read the citations are checked again:
// a sentence any of whose sources is gone, superseded or no longer this person's is not shown. A forget also rewrites
// every stored version (memory.js `forgetPreview`/`forgetApply`): a sentence citing a forgotten item is removed, so
// nothing forgotten stays in a portrait. Authority judges no wording: what the portrait says is the model's to write
// from the material; what Authority bounds is what goes in, the citations and the lengths.
// When: in the nightly phase with the diaries and her reflection (from DIARY.fromHour, before DIARY.regardlessHour only
// once consolidation, the private diary and the reflection of that day are done), one person per call, only for a
// person with new material since their last portrait (or two current versions, after a merge). The call is one of the
// entity's daily batches (CONSOLIDATION.perDay, a fault guard) and goes through the gateway's daily spend cap.
// Storage (no schema change): a memory_items row, collection 'portrait', kind 'portrait', owned by the person, private:
// `{ id, kind, personId, portraitOf, sentences: [{ text, from: [memory IDs] }], day, at, taskId, previousId?, by,
// via }`. The current version is the newest active one (by `at`); replaced ones are 'superseded', PORTRAIT.versions
// kept. `portraitOf` is who it was written for: a merge moves the row (person_id, personId) but not that, which is
// how the undo knows whose it was. No retrieval, search, read, recall, listing or diary reads the collection. The
// marker `consolidation.<entity>.portrait` `{people:{[person]:{lastDay,lastAt,revision,invalid,last}},issued,liveDay,
// skipped,last}`; an admitted request is a maintenance_tasks row (mode 'portrait'); a commit leaves a diary_receipts
// row (kind 'portrait') holding a hash only; the owner's lock is under the metadata key 'portrait'
// `{[entity]:{people:{[person]:{locked}}}}`.
import { createHash, randomUUID } from 'node:crypto';
import { SELF_PERSON, canonical, closed, enumeration, fail, identifier } from './identity.js';
import { RelationsDomain, relationMaterial } from './relations.js';
import { CONSOLIDATION, UNSAFE_DIGEST, beijingDay, beijingHour } from './consolidation.js';
import { SENSITIVE } from './policies.js';
import { DIARY } from './diary.js';
import { beijingDated, opaquePerson } from './context.js';
import { DEFAULT_ENTITY_ID } from './store.js';

const DAY = 86400000, OWNER = 'person:owner';
export const PORTRAIT = Object.freeze({
  /** The input: this person's active facts (pinned first, then by importance, newest first) and newest digest
   * summaries, as serialized rows within these characters. With the worker's instruction and the current portrait
   * the request stays under the gateway's 16000 characters for a memory completion (capabilities/memory/portrait.test.js). */
  facts: 40, factChars: 2600, digests: 8, digestChars: 2600,
  /** And the relations kept between this person and another she talks with (relations.js), as Authority words them. */
  relations: 6, relationChars: 400,
  /** The answer: at most this many sentences, each at most `sentenceChars`, all together at most `chars` (the
   * portrait's share of PROFILE_CHARS; the header and the pinned facts take the rest), each citing 1 to `refs` items. */
  sentences: 12, sentenceChars: 120, chars: 600, refs: 8,
  /** Replaced versions kept per person. */
  versions: 10,
  /** Unusable model answers for one person's night before that night is given up for them. */
  maxInvalid: 3,
});
export const PORTRAIT_KEY = 'portrait';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const rowChars = row => JSON.stringify(row).length + 1;
/** The rows that fit a serialized budget, in the order given (a row that does not fit is left out). */
function within(rows, budget, shape) {
  const kept = []; let used = 0;
  for (const row of rows) { const size = rowChars({ ref: 'x00', ...shape(row) }); if (used + size > budget) continue; used += size; kept.push(row); }
  return kept;
}
/** The text of a version: its sentences one after another. */
export const portraitText = sentences => sentences.map(sentence => sentence.text).join('');

/** The model's answer in bounded form, or null when it is out of shape (the whole answer is then unusable). */
function validAnswer(input, refs) {
  const sentences = input.sentences;
  if (!Array.isArray(sentences) || sentences.length > PORTRAIT.sentences) return null;
  for (const sentence of sentences) {
    if (sentence === null || typeof sentence !== 'object' || Array.isArray(sentence) || Object.keys(sentence).some(key => !['text', 'from'].includes(key))) return null;
    if (typeof sentence.text !== 'string' || sentence.text.includes('\0')) return null;
    if (!Array.isArray(sentence.from) || sentence.from.length > PORTRAIT.refs || sentence.from.some(ref => typeof ref !== 'string')) return null;
  }
  return sentences.map(sentence => ({ text: sentence.text.trim(), from: [...new Set(sentence.from)], cited: sentence.from.length > 0 && sentence.from.every(ref => Object.hasOwn(refs, ref)) }));
}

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
    return sentences.length ? { id: current.id, sentences: sentences.map(sentence => ({ text: sentence.text })) } : null;
  }
  /** What a person's portrait is written from: `refs` (short ref -> memory ID, kept in the task row, never handed
   * out), the fact and digest rows, the newest revision among them, and the current version with its citations as
   * refs (a citation that is not in this input is left out of the ref list). */
  #material(e, personId, now) {
    const refs = {}, cutoff = this.worldStatus().worldNow - e.retention_days * DAY * 4;
    const facts = this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id=? AND collection='facts' AND status='active' AND (pinned=1 OR created_world_at>=?) ORDER BY pinned DESC,importance DESC,revision DESC,id LIMIT ?").all(e.id, personId, cutoff, PORTRAIT.facts + 1).map(row => this.store.memory(row));
    // One row past each LIMIT is read only to know whether the LIMIT left anything out (the ceiling record).
    const moreFacts = facts.length > PORTRAIT.facts; facts.length = Math.min(facts.length, PORTRAIT.facts);
    const factRow = item => ({ key: String(item.key ?? ''), value: String(item.value ?? '') });
    const factRows = within(facts, PORTRAIT.factChars, factRow).map((item, index) => { const ref = 'f' + (index + 1); refs[ref] = item.id; return { ref, ...factRow(item) }; });
    const digests = this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id=? AND collection='experiences' AND kind='digest' AND status='active' AND visibility='private' AND COALESCE(json_extract(body,'$.scope.kind'),'person')='person' AND (pinned=1 OR created_world_at>=?) ORDER BY json_extract(body,'$.toAt') DESC,revision DESC LIMIT ?").all(e.id, personId, cutoff, PORTRAIT.digests + 1).map(row => this.store.memory(row));
    const moreDigests = digests.length > PORTRAIT.digests; digests.length = Math.min(digests.length, PORTRAIT.digests);
    // Her feeling in a digest is hers (bound to a persona card): only the neutral summary is material.
    const digestRow = item => ({ ...beijingDated(item.toAt), summary: String(item.summary ?? '') });
    const digestRows = within(digests, PORTRAIT.digestChars, digestRow).reverse().map((item, index) => { const ref = 'd' + (index + 1); refs[ref] = item.id; return { ref, ...digestRow(item) }; });
    // The relations kept between this person and another (relations.js), worded by Authority: no name, no other label.
    const relations = this.relationRows(e.id, personId), moreRelations = relations.length > PORTRAIT.relations; relations.length = Math.min(relations.length, PORTRAIT.relations);
    const relationRow = item => ({ text: relationMaterial(item, '这个人') });
    const relationRows = within(relations, PORTRAIT.relationChars, relationRow).map((item, index) => { const ref = 'r' + (index + 1); refs[ref] = item.id; return { ref, ...relationRow(item) }; });
    const revision = Math.max(this.store.db.prepare("SELECT MAX(revision) AS revision FROM memory_items WHERE entity_id=? AND person_id=? AND status='active' AND (collection='facts' OR (collection='experiences' AND kind='digest'))").get(e.id, personId).revision ?? 0, ...relations.map(item => item.revision ?? 0));
    const shown = this.portraitShown(e.id, personId), current = shown && this.currentPortrait(e.id, personId), byId = Object.fromEntries(Object.entries(refs).map(([ref, id]) => [id, ref]));
    const currentRows = !current ? [] : current.sentences.filter(sentence => shown.sentences.some(kept => kept.text === sentence.text)).map(sentence => ({ text: sentence.text, from: sentence.from.map(id => byId[id]).filter(Boolean) }));
    const actives = this.store.db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE entity_id=? AND person_id=? AND collection='portrait' AND status='active'").get(e.id, personId).n;
    // What the LIMITs and the budgets left out, for the ceiling record only.
    const left = { facts: facts.length - factRows.length, digests: digests.length - digestRows.length, moreFacts: moreFacts ? 1 : 0, moreDigests: moreDigests ? 1 : 0, relations: relations.length - relationRows.length + (moreRelations ? 1 : 0) };
    return { refs, facts: factRows, digests: digestRows, relations: relationRows, revision, current: currentRows, currentId: current?.id ?? null, actives, left };
  }
  /** Maintenance credential only. The portrait to write next (one person), or `task: null` with a reason. Only the
   * night that just ended counts: a person is done for it once their portrait is written, found to have nothing new
   * (no model call) or given up. A locked portrait is never handed out. */
  portraitNext(entityId, input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const e = this.entity(entityId), world = this.worldStatus(), now = this.now();
      if (world.paused) return { entityId: e.id, task: null, reason: 'paused' };
      // With maintenance by id the portrait is revised during consolidation (portraitFromConsolidation): the nightly
      // task hands nothing out.
      if (this.memorySettings().maintainById) return { entityId: e.id, task: null, reason: 'idle' };
      const all = this.consolidationState(), stored = JSON.stringify(all), own = this.consolidationOwn(all, e.id, now), portrait = own.portrait ||= {}, people = portrait.people ||= {};
      const done = value => { if (JSON.stringify(all) !== stored) this.saveConsolidationState(all); return value; };
      const idle = reason => done({ entityId: e.id, task: null, reason });
      const today = beijingDay(now), yesterday = beijingDay(now - DAY), hour = beijingHour(now);
      // Staging and tests only (portraitTrigger): the running day, as if it had ended.
      if (portrait.liveDay !== today) delete portrait.liveDay;
      const live = portrait.liveDay === today, day = live ? today : yesterday;
      if (!live && hour < DIARY.fromHour) return idle('idle');
      // After the diaries and her reflection of that night (before DIARY.regardlessHour; from then on regardless).
      if (live ? this.consolidationWaiting(e.id, now) || own.diary?.liveDay === today || own.reflection?.liveDay === today
        : hour < DIARY.regardlessHour && (this.consolidationWaiting(e.id, now) || !((own.diary?.lastDay ?? '') >= day) || !((own.reflection?.lastDay ?? '') >= day))) return idle('waiting');
      for (const personId of this.portraitPeople(e.id)) {
        const mine = people[personId] ||= {};
        if ((mine.lastDay ?? '') >= day || this.portraitLocked(e.id, personId)) continue;
        const material = this.#material(e, personId, now);
        // Nothing to write from, or nothing new since the last portrait (and not two current versions after a merge).
        if (!material.facts.length && !material.digests.length && !material.relations.length || material.revision <= (mine.revision ?? 0) && material.actives <= 1) { mine.lastDay = day; continue; }
        if (own.calls >= CONSOLIDATION.perDay) return idle('budget');
        const taskId = sha256(canonical({ kind: 'portrait', entityId: e.id, personId, day, after: mine.lastAt ?? 0, refs: material.refs, currentId: material.currentId, epoch: e.memory_epoch, worldRevision: world.revision }));
        this.store.db.prepare('INSERT OR IGNORE INTO maintenance_tasks(id,entity_id,epoch,cursor,world_revision,mode,source_ids) VALUES(?,?,?,?,?,?,?)')
          .run(taskId, e.id, e.memory_epoch, 0, world.revision, 'portrait', JSON.stringify({ day, personId, refs: material.refs, currentId: material.currentId, revision: material.revision }));
        // Counted when handed out, like a diary.
        own.calls++; portrait.issued = taskId;
        if (Object.values(material.left).some(Boolean)) this.ceilingHit('portrait.input', material.left);
        // Short refs and Beijing days only: no memory, person or conversation ID, no label, no account.
        return done({ entityId: e.id, task: { taskId, day, facts: material.facts, digests: material.digests, relations: material.relations, current: material.current } });
      }
      // The triggered running day has nothing left: the trigger is used up.
      if (live) delete portrait.liveDay;
      return idle('idle');
    });
  }
  /** Maintenance credential only. `outcome`: 'ok' with the model's answer `{sentences}`, 'invalid' (unusable answer)
   * or 'deferred' (the gateway's daily spend cap refused the call: the batch is returned). An answer out of shape is
   * unusable as a whole; inside a well-shaped one each sentence is checked on its own and a refused one is dropped
   * whole, its reason code counted (`rejected`), its text kept nowhere. */
  portraitCommit(entityId, input) {
    closed(input, ['taskId', 'outcome', 'sentences'], ['taskId', 'outcome']);
    identifier(input.taskId);
    enumeration(input.outcome, ['ok', 'invalid', 'deferred']);
    const encoding = sha256(canonical(input));
    return this.store.transaction(() => {
      const e = this.entity(entityId), world = this.worldStatus(), now = this.now();
      const receipt = this.store.db.prepare("SELECT canonical FROM diary_receipts WHERE task_id=? AND kind='portrait'").get(input.taskId);
      if (receipt) {
        if (receipt.canonical !== encoding) fail('CONFLICT', 'Portrait retry changed content', 409);
        return { status: 'committed', replayed: true };
      }
      const row = this.store.db.prepare("SELECT * FROM maintenance_tasks WHERE id=? AND entity_id=? AND mode='portrait'").get(input.taskId, e.id);
      if (!row || world.paused || row.world_revision !== world.revision || row.epoch !== e.memory_epoch) fail('CONFLICT', 'Portrait request is no longer current', 409);
      const task = JSON.parse(row.source_ids), all = this.consolidationState(), own = this.consolidationOwn(all, e.id, now), portrait = own.portrait ||= {}, mine = (portrait.people ||= {})[task.personId] ||= {};
      // Still somebody she talks with (a merge may have folded them into another person since), and not done yet.
      if (!this.portraitPeople(e.id).includes(task.personId) || task.day <= (mine.lastDay ?? '')) fail('CONFLICT', 'Portrait request is no longer current', 409);
      const person = opaquePerson(task.personId);
      const close = () => {
        mine.lastDay = task.day; mine.lastAt = now; mine.revision = task.revision; delete mine.invalid; delete portrait.issued;
        this.store.db.prepare("DELETE FROM maintenance_tasks WHERE entity_id=? AND mode='portrait'").run(e.id);
      };
      if (input.outcome === 'deferred') {
        if (portrait.issued === input.taskId) { own.calls = Math.max(0, own.calls - 1); delete portrait.issued; }
        own.deferredAt = now;
        this.saveConsolidationState(all);
        return { status: 'deferred' };
      }
      const answer = input.outcome === 'ok' ? validAnswer(input, task.refs) : null;
      if (!answer) {
        if (portrait.issued === input.taskId) { mine.invalid = mine.invalid?.day === task.day ? { day: task.day, count: mine.invalid.count + 1 } : { day: task.day, count: 1 }; delete portrait.issued; }
        const skipped = mine.invalid?.day === task.day && mine.invalid.count >= PORTRAIT.maxInvalid;
        if (skipped) {
          close(); portrait.skipped = (portrait.skipped ?? 0) + 1;
          this.store.audit({ type: 'portrait.skipped', entityId: e.id, person, day: task.day, reason: 'invalid_output', revision: this.store.nextRevision(), at: now });
        }
        this.saveConsolidationState(all);
        return { status: skipped ? 'skipped' : 'invalid' };
      }
      const rejected = {}, refuse = code => { rejected[code] = (rejected[code] ?? 0) + 1; }, citable = this.#citable(e.id, task.personId), kept = []; let used = 0;
      for (const sentence of answer) {
        if (!sentence.cited) { refuse('uncited'); continue; }
        if (!sentence.text || [...sentence.text].length > PORTRAIT.sentenceChars) { refuse('length'); continue; }
        const from = sentence.from.map(ref => task.refs[ref]);
        // Its sources as they are now: one forgotten or superseded since the request was handed out drops the sentence.
        if (!from.every(citable)) { refuse('source_gone'); continue; }
        if (used + [...sentence.text].length > PORTRAIT.chars) { refuse('over_budget'); continue; }
        used += [...sentence.text].length; kept.push({ text: sentence.text, from });
      }
      const current = this.currentPortrait(e.id, task.personId);
      // The owner's lock as it stands now, not as it stood when the request was handed out.
      const written = this.portraitLocked(e.id, task.personId) ? 'locked' : !kept.length ? 'empty' : current && portraitText(current.sentences ?? []) === portraitText(kept) ? 'same' : 'written';
      let portraitId = null;
      if (written === 'written') {
        portraitId = randomUUID();
        // Every version current until now is replaced (after a merge there may be two).
        for (const old of this.portraitVersions(e.id, task.personId).filter(item => item.status === 'active')) this.store.db.prepare("UPDATE memory_items SET status='superseded',superseded_by=? WHERE id=?").run(portraitId, old.id);
        this.store.insertMemory(e.id, 'portrait', {
          id: portraitId, kind: 'portrait', personId: task.personId, portraitOf: task.personId, visibility: 'private', sentences: kept,
          ...(current ? { previousId: current.id } : {}), day: task.day, at: now, taskId: input.taskId, by: 'portrait', via: 'portrait', revision: this.store.nextRevision(),
        }, world.worldNow, { importance: 0.5 });
        // The oldest replaced versions written for this person beyond what is kept go (one moved here by a merge is
        // not this person's to drop: an undo gives it back).
        const old = this.portraitVersions(e.id, task.personId).filter(item => item.status !== 'active' && item.portraitOf === task.personId);
        for (const item of old.slice(0, Math.max(0, old.length - PORTRAIT.versions))) this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(item.id);
      }
      close(); delete own.deferredAt;
      this.store.db.prepare('INSERT INTO diary_receipts(task_id,kind,diary_id,canonical) VALUES(?,?,?,?)').run(input.taskId, 'portrait', '', encoding);
      const result = { day: task.day, person, written, sentences: kept.length, rejected };
      // How the last one went, for the operator: counts and reason codes, no text.
      mine.last = { day: task.day, written, sentences: kept.length, rejected }; portrait.last = result;
      this.store.audit({ type: 'portrait.committed', entityId: e.id, ...result, portraitId, revision: this.store.nextRevision(), at: now });
      this.saveConsolidationState(all);
      return { status: 'committed', ...result, portraitId };
    });
  }
  /** Maintenance by id (consolidation.js): what a private batch offers of this person's portrait, or null while the
   * owner has it locked (then it carries none and no portrait operation is taken). `rows`: the sentences shown now,
   * each with a short ref (p…); `refs` maps a ref to its index in the current version (`currentId`, null when there
   * is none yet). */
  portraitForConsolidation(entityId, personId) {
    if (this.portraitLocked(entityId, personId)) return null;
    const current = this.currentPortrait(entityId, personId), citable = this.#citable(entityId, personId), refs = {}, rows = [];
    (current?.sentences ?? []).forEach((sentence, index) => {
      if (!(Array.isArray(sentence.from) && sentence.from.length && sentence.from.every(citable))) return;
      const ref = 'p' + (rows.length + 1); refs[ref] = index; rows.push({ id: ref, text: sentence.text });
    });
    // This person's relations (relations.js) as material a sentence may cite (r…), worded by Authority: no name.
    const relationRefs = {}, relations = this.relationRows(entityId, personId).slice(0, PORTRAIT.relations).map((item, index) => { const ref = 'r' + (index + 1); relationRefs[ref] = item.id; return { id: ref, text: relationMaterial(item, '对方') }; });
    return { currentId: current?.id ?? null, refs, rows, relations, relationRefs };
  }
  /** Maintenance by id, inside the consolidation commit: the batch's portrait operations (update{id,text,from},
   * add{text,from}, remove{id}) applied to the version it was offered. Checked as a nightly portrait's sentences are,
   * each on its own (a refused one is dropped, its reason counted): `from` 1 to PORTRAIT.refs refs, each a fact the
   * batch offered (`refs`, short ref -> memory ID, a fact this commit replaced already mapped to its new row), one of
   * the person's relations it offered (`r…`, `offered.relations`) or `d`,
   * the digest this commit wrote, still citable; a text of 1 to PORTRAIT.sentenceChars characters with nothing
   * SENSITIVE; at most PORTRAIT.sentences sentences and PORTRAIT.chars characters (what goes past is refused as
   * over_budget). The owner's lock as it stands now: locked, nothing is written. A version is written when the text
   * changed and something is left, like the nightly one (`by: 'consolidation'`). */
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
  /** Staging and tests only (the operator route exists only with `allowDiaryTrigger`): the running Beijing day is
   * handed out by portraitNext as if it had ended, once for each person with something new. */
  portraitTrigger(input = {}) {
    closed(input, ['entityId'], []);
    return this.store.transaction(() => {
      const e = this.entity(input.entityId), now = this.now(), all = this.consolidationState(), own = this.consolidationOwn(all, e.id, now), portrait = own.portrait ||= {};
      portrait.liveDay = beijingDay(now);
      // The running day may be gone over again (a second replay of a scenario the same day).
      for (const mine of Object.values(portrait.people ?? {})) if (mine.lastDay === portrait.liveDay) delete mine.lastDay;
      this.saveConsolidationState(all);
      return { entityId: e.id, day: portrait.liveDay };
    });
  }
  /** Read-only: consolidation's status with how the portraits went (when the last one was written, how many people
   * were given up, the running day while a trigger is not used up; counts and reason codes, no text). */
  consolidationStatus(input = {}) {
    const status = super.consolidationStatus(input), own = this.consolidationState()[status.entityId]?.portrait;
    return { ...status, portrait: { liveDay: own?.liveDay === status.day ? status.day : null, skipped: own?.skipped ?? 0, last: own?.last ?? null } };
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
   * digest's summary and day, or gone), the versions it replaced (newest first), the owner's lock and how the last
   * nightly run for this person went. */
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
    const mine = this.consolidationState()[e.id]?.portrait?.people?.[personId] ?? {};
    return {
      entityId: e.id, person: input.person, owner: personId === OWNER, locked: this.portraitLocked(e.id, personId),
      current: current && { ...version(current), sentences: (current.sentences ?? []).map(sentence => { const sources = (sentence.from ?? []).map(source); return { text: sentence.text, shown: sources.length > 0 && sources.every(item => item.kind !== 'gone'), sources }; }) },
      versions: versions.filter(item => item !== current).reverse().slice(0, PORTRAIT.versions).map(version),
      state: { lastDay: mine.lastDay ?? null, lastAt: mine.lastAt ?? null, last: mine.last ?? null },
    };
  }
  /** Operator only: `{entityId?,person,locked}`. While a person's portrait is locked the nightly run neither writes
   * nor asks the model for it (the lock is read again when an answer is committed). A forget still removes the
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
