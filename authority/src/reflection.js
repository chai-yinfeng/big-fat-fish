// Her nightly reflection ("自省整理", dreaming plan B): once a Beijing day she goes over what there is and keeps a few items
// for herself (self-items.js), in parts, each a model call of its own given material of one origin only:
//   - her own part (origin 'own'): learning notes, machine notes of what she read or watched herself, her items and her
//     self document of that origin. It may keep a `wonder`, a `want`, a `view` and, rarely, a new self document;
//   - then one part for each person whose private chats have a new digest (origin: that person), the owner first: that
//     person's own private digests of the last days and the items that came from them. It may keep a `wonder` or a
//     `want`. Nothing in the request says whose chats they are.
// People are kept apart by this alone: a part holds one origin, Authority writes that origin on what comes of it
// (never what an answer says), and memory.js `visibility()` reads it. No text is compared with names, words or topics;
// what is written passes `refusedText` (wake.js: length, a note delimiter). Only `share` asks more: a wonder that would
// come up with somebody related to that person is kept without it when its words are private ones (wake.js `unfitToShare`).
// Her moods, essays and diaries are of mixed origin and are in no part; nor is anything of a group.
// A new self document rests on thoughts of her own that came back (each refreshed at least once): what keeps returning to
// her mind is part of her, what crossed it once is not. While she has none, it is not asked for.
// The worker only carries text (capabilities/memory/reflection.js): Authority decides when, builds the input, checks
// every entry of the answer and writes. An item records what it was made from as internal IDs (`derivedFrom`), which is
// what a forget follows (memory.js). No memory, person or conversation ID leaves Authority, only short refs.
// Storage (no schema change): `consolidation.<entity>.reflection` `{lastDay,lastAt,issued,skipped,liveDay,last,own,
// people:{[person]}}` (the diary's state key, the same daily batches), where `own` and each person hold their part's
// `{day,at,invalid?}`: the last night it was done for and when its material was read. `lastDay` moves once every part
// of the night is done (relations.js waits for it). An admitted request is a maintenance_tasks row (mode 'reflection',
// with its origin); a commit leaves a diary_receipts row (kind 'reflection') holding a hash only; the owner's lock of a
// card's self document is under the metadata key 'reflection' `{[entity]:{cards:{[card]:{locked}}}}`.
import { createHash, randomUUID } from 'node:crypto';
import { SELF_PERSON, canonical, closed, enumeration, fail, identifier } from './identity.js';
import { InitiationDomain } from './initiations.js';
import { CONSOLIDATION, beijingDay, beijingHour } from './consolidation.js';
import { DIARY } from './diary.js';
import { NOTE_DELIMITER } from './policies.js';
import { renderPersona } from './persona.js';
import { DEFAULT_CARD_ID } from './cards.js';
import { opaquePerson, originView } from './context.js';
import { refusedText, unfitToShare } from './wake.js';
import { OWN_ORIGIN, REFLECTION, SELF_ITEMS, THOUGHT_KINDS, THOUGHT_KINDS_SQL, freshAt, selfItemState } from './self-items.js';
import { DEFAULT_ENTITY_ID } from './store.js';

const DAY = 86400000;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const stamp = at => new Date(at + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
const chars = value => [...String(value)].length;
const fold = value => String(value).normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '').toLowerCase();
/** The newest rows that fit a count (none: any number) and a total of characters (`size`, else of the text and the title), oldest first. */
function newest(rows, count, budget) {
  const kept = []; let used = 0;
  for (const row of [...rows].sort((a, b) => b.at - a.at)) {
    if (kept.length >= (count ?? Infinity)) break;
    const size = row.size ?? chars(row.text) + chars(row.title ?? '');
    if (used + size > budget) continue;
    used += size; kept.push(row);
  }
  return kept.reverse();
}
/** Edit distance between two texts, by character. */
export function editDistance(a, b) {
  const s = [...a], t = [...b]; let row = Array.from({ length: t.length + 1 }, (_, index) => index);
  for (let i = 1; i <= s.length; i++) {
    const next = [i];
    for (let j = 1; j <= t.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    row = next;
  }
  return row[t.length];
}
const refList = (value, refs, max) => Array.isArray(value) && value.length >= 1 && value.length <= max && value.every(ref => typeof ref === 'string' && Object.hasOwn(refs, ref));
/** The model's answer in bounded form, or null when it is out of shape (the whole answer is then unusable). */
function validAnswer(input, refs) {
  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const add = input.add ?? [], refresh = input.refresh ?? [], drop = input.drop ?? [], doc = input.doc ?? null, items = Object.fromEntries(Object.entries(refs).filter(([, ref]) => ref.t === 'item'));
  if (!Array.isArray(add) || add.length > REFLECTION.add || !Array.isArray(refresh) || refresh.length > REFLECTION.refresh || !Array.isArray(drop) || drop.length > REFLECTION.drop) return null;
  for (const item of add) {
    if (!plain(item) || !THOUGHT_KINDS.includes(item.kind) || typeof item.text !== 'string' || item.text.includes('\0') || !refList(item.from, refs, 16)) return null;
    if (item.activity !== undefined && typeof item.activity !== 'string') return null;
  }
  if (THOUGHT_KINDS.some(kind => add.filter(item => item.kind === kind).length > REFLECTION.addPerKind)) return null;
  if (refresh.some(item => !plain(item) || typeof item.ref !== 'string' || !Object.hasOwn(items, item.ref) || !refList(item.from, refs, 16))) return null;
  if (drop.some(ref => typeof ref !== 'string' || !Object.hasOwn(items, ref))) return null;
  if (doc !== null && (!plain(doc) || typeof doc.text !== 'string' || doc.text.includes('\0') || !refList(input.docFrom, refs, 16))) return null;
  return { add, refresh, drop: [...new Set(drop)], doc: doc && { text: doc.text.trim(), from: [...new Set(input.docFrom)] } };
}

/** Whether an item (a memory entry) is on her mind: neither faded nor done, and still there. */
const onHerMind = item => Boolean(item) && item.status === 'active' && item.kind !== 'selfdoc' && ['active', 'open'].includes(selfItemState(item));

export class ReflectionDomain extends InitiationDomain {
  /** The owner's settings of the reflection (metadata key 'reflection'): per entity and persona card, whether the
   * self document is locked. */
  reflectionSettings() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='reflection'").get();
    return row ? JSON.parse(row.value) : {};
  }
  /** Operator only, read-only: what she keeps for herself (self-items.js), persona card by persona card (the current
   * one first; a card is listed when it is current or holds anything). Per card: her items (faded and done ones too:
   * kind, text, where the material came from (`originView`: never a person ID), whether it is outside content alone, how often it came back and when it
   * last did, its state), the current version of her self document and the versions it replaced (newest first), and the
   * owner's lock. `reflection`: when the nightly reflection last ran and how it went (counts and reason codes).
   * Never what an item was made from (`derivedFrom`). */
  reflectionView(input = {}) {
    closed(input, ['entityId', 'activitiesBefore'], []);
    const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), current = this.currentCardId(e.id), settings = this.reflectionSettings()[e.id]?.cards ?? {};
    const rows = this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id=? AND collection='notes' AND kind IN ('wonder','want','view','selfdoc') ORDER BY revision").all(e.id, SELF_PERSON).map(row => this.store.memory(row));
    const titles = Object.fromEntries(this.listPersonaCards({ entityId: e.id }).cards.map(card => [card.id, card.title])), cardOf = item => item.cardId ?? DEFAULT_CARD_ID;
    const version = item => ({ id: item.id, text: item.text, at: item.at ?? null, by: item.by ?? 'reflection', ...originView(item) });
    const cards = [current, ...new Set([...rows.map(cardOf), ...Object.keys(settings)])].filter((id, index, all) => all.indexOf(id) === index).map(cardId => {
      const mine = rows.filter(item => cardOf(item) === cardId), docs = mine.filter(item => item.kind === 'selfdoc'), doc = docs.findLast(item => item.status === 'active') ?? null;
      return {
        cardId, title: titles[cardId] ?? null, current: cardId === current, locked: settings[cardId]?.locked === true, clearedAt: settings[cardId]?.clearedAt ?? null,
        doc: doc && version(doc), versions: docs.filter(item => item !== doc).reverse().slice(0, SELF_ITEMS.selfdoc.versions).map(version),
        items: mine.filter(item => item.kind !== 'selfdoc').reverse().map(item => ({
          id: item.id, kind: item.kind, text: item.text, sourceType: item.sourceType ?? null, taint: item.taint === true, refreshCount: item.refreshCount ?? 0,
          at: item.at ?? null, refreshedAt: item.refreshedAt ?? null, state: selfItemState(item), ...(item.activity ? { activity: item.activity } : {}), ...originView(item),
        })),
      };
    });
    const own = this.consolidationState()[e.id]?.reflection ?? {};
    return { entityId: e.id, cards, reflection: { lastDay: own.lastDay ?? null, lastAt: own.lastAt ?? null, skipped: own.skipped ?? 0, last: own.last ?? null },
      // What she did on her own in her wake-ups (the web, videos): host, kept title and excerpt, state, a page at a
      // time (`activitiesBefore`: older than that time). Outside content.
      ...(page => ({ activities: page.items, activitiesMore: page.more }))(this.selfActivities(input.activitiesBefore === undefined ? {} : { before: input.activitiesBefore })) };
  }
  /** One persona card's entry of the owner's settings is changed and saved; returns the entry. */
  #setCard(entityId, cardId, change) {
    const all = this.reflectionSettings(), card = ((all[entityId] ||= {}).cards ||= {})[cardId] ||= {};
    change(card);
    this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('reflection',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(all));
    return card;
  }
  /** A persona card the owner names must exist. */
  #card(e, cardId) {
    identifier(cardId);
    if (!this.listPersonaCards({ entityId: e.id }).cards.some(card => card.id === cardId)) fail('CONFLICT', 'Persona card not found', 409);
    return cardId;
  }
  /** Operator only: `{entityId?,cardId,locked}`. While a persona card's self document is locked the nightly
   * reflection may not change it (`doc_locked`; the lock is read as it stands when an answer is committed). Her
   * items are not affected. No pause needed. */
  setSelfDocLock(input) {
    closed(input, ['entityId', 'cardId', 'locked'], ['cardId', 'locked']);
    if (typeof input.locked !== 'boolean') fail('VALIDATION_ERROR', 'locked must be boolean');
    return this.store.transaction(() => {
      const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), cardId = this.#card(e, input.cardId);
      this.#setCard(e.id, cardId, card => { card.locked = input.locked; });
      const revision = this.store.nextRevision();
      this.store.audit({ type: 'reflection.doc-locked', entityId: e.id, cardId, locked: input.locked, revision, at: this.now() });
      return { cardId, locked: input.locked, revision };
    });
  }
  /** Operator only: `{entityId?,cardId}`. The self document of one persona card is emptied: its current version is
   * kept as a replaced one (like every earlier version) and no version is current, so her briefing shows none and the
   * next reflection starts from nothing. Not a forget: no pause, no conversation is retired, and what the document was
   * made from stays. 409 when the card has no current version (the page is out of date). */
  clearSelfDoc(input) {
    closed(input, ['entityId', 'cardId'], ['cardId']);
    return this.store.transaction(() => {
      const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), cardId = this.#card(e, input.cardId), doc = this.currentSelfDoc(e.id, cardId), now = this.now();
      if (!doc) fail('CONFLICT', 'Self document is already empty', 409);
      const revision = this.store.nextRevision();
      this.store.db.prepare("UPDATE memory_items SET status='superseded',revision=? WHERE id=?").run(revision, doc.id);
      this.#setCard(e.id, cardId, card => { card.clearedAt = now; });
      this.store.audit({ type: 'reflection.doc-cleared', entityId: e.id, cardId, id: doc.id, revision, at: now });
      return { cardId, id: doc.id, cleared: true, revision };
    });
  }
  /** Operator only: `{entityId?,id}` removes one of her items (a `wonder`, a `want` or a `view`; the self document
   * has its own clear). Like the owner's delete of an intent it is not a forget: nothing else is removed, no pause,
   * no conversation is retired. 409 when it is gone. */
  deleteSelfItem(input) {
    closed(input, ['entityId', 'id'], ['id']);
    identifier(input.id);
    return this.store.transaction(() => {
      const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), row = this.store.db.prepare("SELECT id FROM memory_items WHERE entity_id=? AND id=? AND person_id=? AND collection='notes' AND kind IN (" + THOUGHT_KINDS_SQL + ')').get(e.id, input.id, SELF_PERSON);
      if (!row) fail('CONFLICT', 'Item not found', 409);
      this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(row.id);
      const revision = this.store.nextRevision();
      this.store.audit({ type: 'reflection.item-deleted', entityId: e.id, id: row.id, revision, at: this.now() });
      return { id: row.id, deleted: true, revision };
    });
  }
  /** Her own items of one persona card, as memory entries with their row status, oldest first. */
  selfItems(entityId, cardId) {
    return this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id=? AND collection='notes' AND kind IN ('wonder','want','view','selfdoc') ORDER BY revision").all(entityId, SELF_PERSON)
      .map(row => this.store.memory(row)).filter(item => (item.cardId ?? DEFAULT_CARD_ID) === cardId);
  }
  /** Those of them she has on her mind, freshest first: every `wonder` and `view` she did not drop, every open `want`. */
  liveSelfItems(entityId, cardId) {
    return this.selfItems(entityId, cardId).filter(onHerMind).sort((a, b) => freshAt(b) - freshAt(a));
  }
  /** The current version of a persona card's self document, or null. */
  currentSelfDoc(entityId, cardId) {
    return this.selfItems(entityId, cardId).findLast(item => item.kind === 'selfdoc' && item.status === 'active') ?? null;
  }
  /** The same when it came from nobody's material (origin 'own'), or null: the only one a person's private conversation
   * is given and the only one her own part of the reflection builds on. */
  ownSelfDoc(entityId, cardId) {
    const doc = this.currentSelfDoc(entityId, cardId);
    return doc?.origin === OWN_ORIGIN ? doc : null;
  }
  /** The material of one part of the night (`origin`), under one persona card. `refs`: short ref -> what it stands for
   * (internal IDs, kept in the task row, never handed out); `rows`: what is handed out; `fresh`: whether any of it is
   * newer than `since`, when this part last read its material; `left`: what the budgets left out. */
  #material(e, cardId, now, origin, since) {
    const refs = {}, { left, ...rows } = origin === OWN_ORIGIN ? this.#ownRows(e, cardId, now, refs) : this.#personRows(e, origin, now, refs);
    const fresh = Object.values(refs).some(ref => ref.at > since);
    const items = newest(this.liveSelfItems(e.id, cardId).filter(item => item.origin === origin).map(item => ({ ...item, at: freshAt(item) })), null, REFLECTION.itemChars).map((item, index) => {
      const ref = 'i' + (index + 1); refs[ref] = { t: 'item', id: item.id, ...(item.taint === true ? { taint: true } : {}) };
      return { ref, kind: item.kind, text: item.text, ageDays: Math.max(0, Math.floor((now - item.at) / DAY)), refreshed: item.refreshCount ?? 0 };
    });
    return { refs, rows: { ...rows, items }, fresh, left };
  }
  /** Her own part: machine notes of outside content (learning notes, and the kept title and excerpt of what she read or
   * watched on her own); what comes of them alone is marked so when it is shown (`taint`). */
  #ownRows(e, cardId, now, refs) {
    const safe = row => !NOTE_DELIMITER.test(row.text);
    const learned = this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id IS NULL AND collection='notes' AND kind='learning' AND status='active' ORDER BY revision DESC LIMIT ?").all(e.id, REFLECTION.learning)
      .map(row => this.store.memory(row)).map(item => ({ t: 'learning', id: item.id, at: item.recordedAt ?? 0, kind: 'learning', title: '', text: String(item.text ?? '') })).filter(safe);
    const activities = this.selfRecordList('activity', { cardId, since: now - REFLECTION.seenDays * DAY, done: true })
      .map(item => ({ t: 'activity', id: item.id, at: item.at, kind: item.kind, title: String(item.title ?? ''), text: String(item.excerpt ?? '') })).filter(safe);
    const seen = newest([...activities, ...learned], REFLECTION.seen, REFLECTION.seenChars).map((row, index) => {
      const ref = 's' + (index + 1); refs[ref] = { t: row.t, id: row.id, at: row.at, kind: row.kind, taint: true };
      return { ref, kind: row.kind, time: stamp(row.at), title: row.title, note: row.text };
    });
    return { seen, left: { seen: activities.length + learned.length - seen.length } };
  }
  /** One person's part: their own private digests of the last days (every conversation of theirs; no group digest). */
  #personRows(e, personId, now, refs) {
    const found = this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id=? AND kind='digest' AND COALESCE(json_extract(body,'$.scope.kind'),'person')='person' AND status='active' AND visibility='private' AND json_extract(body,'$.toAt')>=?").all(e.id, personId, now - REFLECTION.recentDays * DAY)
      .map(row => this.store.memory(row)).map(item => { const row = { time: stamp(item.toAt), text: String(item.summary ?? '') }; return { id: item.id, at: item.toAt, writtenAt: item.at ?? item.toAt, row, size: JSON.stringify({ ref: 'd00', ...row }).length + 1 }; });
    const digests = newest(found, null, REFLECTION.digestChars).map((item, index) => {
      const ref = 'd' + (index + 1); refs[ref] = { t: 'digest', id: item.id, at: item.writtenAt };
      return { ref, ...item.row };
    });
    return { digests, left: { digests: found.length - digests.length } };
  }
  /** The marker of one part in the reflection's state (`own`, or `people.<person>`). */
  #part(reflection, origin) {
    return origin === OWN_ORIGIN ? reflection.own ||= {} : (reflection.people ||= {})[origin] ||= {};
  }
  /** Maintenance credential only. The part of the reflection to make next, or `task: null` with a reason. Only the
   * night that just ended is reflected on: an earlier one that was missed is not made up for. Before
   * `DIARY.regardlessHour` it waits for nightly consolidation, whose digests it reads; from then on it does not. A part
   * with nothing new is done without a model call; the night is done once every part is. */
  reflectionNext(entityId, input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const e = this.entity(entityId), world = this.worldStatus(), now = this.now();
      if (world.paused) return { entityId: e.id, task: null, reason: 'paused' };
      const all = this.consolidationState(), stored = JSON.stringify(all), own = this.consolidationOwn(all, e.id, now), reflection = own.reflection ||= {};
      const done = value => { if (JSON.stringify(all) !== stored) this.saveConsolidationState(all); return value; };
      const idle = reason => done({ entityId: e.id, task: null, reason });
      const today = beijingDay(now), yesterday = beijingDay(now - DAY), hour = beijingHour(now);
      // Staging and tests only (reflectionTrigger): the running day, reflected on as if it had ended.
      if (reflection.liveDay !== today) delete reflection.liveDay;
      const live = reflection.liveDay === today, day = live ? today : yesterday;
      if (!(day > (reflection.lastDay ?? ''))) { delete reflection.liveDay; return idle('idle'); }
      if (!live && hour < DIARY.fromHour) return idle('idle');
      if ((live || hour < DIARY.regardlessHour) && this.consolidationWaiting(e.id, now)) return idle('waiting');
      const cardId = this.currentCardId(e.id);
      for (const origin of [OWN_ORIGIN, ...this.relationPeople(e.id)]) {
        const part = this.#part(reflection, origin);
        if ((part.day ?? '') >= day) continue;
        const since = part.at ?? reflection.lastAt ?? 0, material = this.#material(e, cardId, now, origin, since);
        if (!material.fresh) { Object.assign(part, { day, at: now }); delete part.invalid; continue; }
        if (own.calls >= CONSOLIDATION.perDay) return idle('budget');
        const mine = origin === OWN_ORIGIN, doc = mine ? this.ownSelfDoc(e.id, cardId) : null;
        const locked = this.reflectionSettings()[e.id]?.cards?.[cardId]?.locked === true;
        // (`since`: a day reflected on a second time, which only the staging trigger does, is a request of its own.)
        const taskId = sha256(canonical({ kind: 'reflection', entityId: e.id, day, origin, since, cardId, refs: material.refs, docId: doc?.id ?? null, locked, epoch: e.memory_epoch, worldRevision: world.revision }));
        this.store.db.prepare('INSERT OR IGNORE INTO maintenance_tasks(id,entity_id,epoch,cursor,world_revision,mode,source_ids) VALUES(?,?,?,?,?,?,?)')
          .run(taskId, e.id, e.memory_epoch, 0, world.revision, 'reflection', JSON.stringify({ day, cardId, origin, at: now, refs: material.refs }));
        // Counted when handed out, like a diary.
        own.calls++; reflection.issued = taskId;
        if (Object.values(material.left).some(Boolean)) this.ceilingHit('reflection.input', material.left);
        return done({ entityId: e.id, task: {
          taskId, day, kind: mine ? 'own' : 'chat', persona: renderPersona({ ...JSON.parse(e.persona), userCallName: '你', relationshipStage: 'new' }).slice(0, REFLECTION.personaChars),
          // Short refs and Beijing times only: no memory, person or conversation ID, no label, no account.
          ...material.rows,
          // Her document only when there is a thought that came back to raise it from.
          ...(mine && material.rows.items.some(item => item.refreshed >= 1) ? { doc: { text: doc?.text ?? '', locked } } : {}),
        } });
      }
      reflection.lastDay = day; reflection.lastAt = now; delete reflection.issued; delete reflection.invalid; delete reflection.liveDay;
      return idle(reflection.last?.day === day ? 'idle' : 'nothing_new');
    });
  }
  /** Maintenance credential only. `outcome`: 'ok' with the model's answer `{add?,refresh?,drop?,doc?,docFrom?}`,
   * 'invalid' (unusable answer) or 'deferred' (the gateway's daily spend cap refused the call: the batch is returned).
   * What it writes carries the origin of the task, whatever the answer says. An answer out of shape is unusable as a
   * whole; inside a well-shaped one each entry is checked on its own and a refused entry is dropped whole, its reason
   * code counted (`rejected`), its text kept nowhere. */
  reflectionCommit(entityId, input) {
    closed(input, ['taskId', 'outcome', 'add', 'refresh', 'drop', 'doc', 'docFrom'], ['taskId', 'outcome']);
    identifier(input.taskId);
    enumeration(input.outcome, ['ok', 'invalid', 'deferred']);
    const encoding = sha256(canonical(input));
    return this.store.transaction(() => {
      const e = this.entity(entityId), world = this.worldStatus(), now = this.now();
      const receipt = this.store.db.prepare("SELECT canonical FROM diary_receipts WHERE task_id=? AND kind='reflection'").get(input.taskId);
      if (receipt) {
        if (receipt.canonical !== encoding) fail('CONFLICT', 'Reflection retry changed content', 409);
        return { status: 'committed', replayed: true };
      }
      const row = this.store.db.prepare("SELECT * FROM maintenance_tasks WHERE id=? AND entity_id=? AND mode='reflection'").get(input.taskId, e.id);
      if (!row || world.paused || row.world_revision !== world.revision || row.epoch !== e.memory_epoch) fail('CONFLICT', 'Reflection request is no longer current', 409);
      const task = JSON.parse(row.source_ids), all = this.consolidationState(), own = this.consolidationOwn(all, e.id, now), reflection = own.reflection ||= {}, mine = task.origin === OWN_ORIGIN;
      // Written under the card it was handed out under, or not at all; and while the person it is about is still one of
      // hers and every digest in it still theirs (two people may have been merged, or a merge undone, since).
      const theirs = this.store.db.prepare("SELECT 1 FROM memory_items WHERE id=? AND person_id=? AND status='active'");
      if (task.cardId !== this.currentCardId(e.id) || !mine && !(this.relationPeople(e.id).includes(task.origin) && Object.values(task.refs).every(ref => ref.t !== 'digest' || theirs.get(ref.id, task.origin)))) fail('CONFLICT', 'Reflection request is no longer current', 409);
      const part = this.#part(reflection, task.origin);
      if (task.day <= (reflection.lastDay ?? '') || task.day <= (part.day ?? '')) fail('CONFLICT', 'Reflection request is no longer current', 409);
      // This part is done for the night; `reflectionNext` closes the night once every part is.
      const close = () => {
        Object.assign(part, { day: task.day, at: task.at }); delete part.invalid; delete reflection.issued;
        this.store.db.prepare("DELETE FROM maintenance_tasks WHERE entity_id=? AND mode='reflection'").run(e.id);
      };
      if (input.outcome === 'deferred') {
        if (reflection.issued === input.taskId) { own.calls = Math.max(0, own.calls - 1); delete reflection.issued; }
        own.deferredAt = now;
        this.saveConsolidationState(all);
        return { status: 'deferred' };
      }
      const answer = input.outcome === 'ok' ? validAnswer(input, task.refs) : null;
      if (!answer) {
        if (reflection.issued === input.taskId) { part.invalid = part.invalid?.day === task.day ? { day: task.day, count: part.invalid.count + 1 } : { day: task.day, count: 1 }; delete reflection.issued; }
        const skipped = part.invalid?.day === task.day && part.invalid.count >= REFLECTION.maxInvalid;
        if (skipped) {
          close(); reflection.skipped = (reflection.skipped ?? 0) + 1;
          this.store.audit({ type: 'reflection.skipped', entityId: e.id, day: task.day, part: mine ? 'own' : opaquePerson(task.origin), reason: 'invalid_output', revision: this.store.nextRevision(), at: now });
        }
        this.saveConsolidationState(all);
        return { status: skipped ? 'skipped' : 'invalid' };
      }
      const counts = { added: 0, refreshed: 0, dropped: 0 }, rejected = {}, refuse = code => { rejected[code] = (rejected[code] ?? 0) + 1; };
      let unshared = 0;
      const stored = id => {
        const found = this.store.db.prepare('SELECT * FROM memory_items WHERE id=? AND entity_id=? AND person_id=?').get(id, e.id, SELF_PERSON), item = found ? this.store.memory(found) : null;
        return item?.origin === task.origin ? item : null;
      };
      const update = (id, patch) => this.store.db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(this.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(id).body), ...patch }), this.store.nextRevision(), id);
      // The items of this task as they are now (one may have been deleted, forgotten or given another origin since it was handed out).
      const held = Object.fromEntries(Object.entries(task.refs).filter(([, ref]) => ref.t === 'item').map(([name, ref]) => [name, stored(ref.id)]));
      const recurring = Object.fromEntries(Object.entries(held).map(([name, item]) => [name, (item?.refreshCount ?? 0) >= 1]));
      /** What a list of refs rests on: the internal IDs a forget follows (an item passes on what it was made from, so
       * they still hold once the item itself is gone), whether all of it is outside content, and which kinds of what she
       * read or watched are among it. */
      const basis = from => {
        const derived = { diaries: new Set(), memories: new Set(), initiative: new Set() }, seen = new Set(), names = [...new Set(from)]; let newestAt = 0;
        for (const name of names) {
          const ref = task.refs[name];
          derived[ref.t === 'activity' ? 'initiative' : 'memories'].add(ref.id);
          if (ref.t === 'item') for (const key of Object.keys(derived)) for (const id of held[name]?.derivedFrom?.[key] ?? []) derived[key].add(id);
          else newestAt = Math.max(newestAt, ref.at ?? 0);
          if (ref.t === 'activity' || ref.t === 'learning') seen.add(['video', 'workshop'].includes(ref.kind) ? ref.kind : 'web');
        }
        return { derivedFrom: Object.fromEntries(Object.entries(derived).map(([key, ids]) => [key, [...ids]])), taint: names.every(name => task.refs[name].taint === true), seen: [...seen], newestAt };
      };
      const merged = (a, b) => Object.fromEntries(['diaries', 'memories', 'initiative'].map(key => [key, [...new Set([...(a?.[key] ?? []), ...(b?.[key] ?? [])])]]));
      /** Refreshes an item from material newer than its last refresh (a faded one is on her mind again); false when
       * there is none. */
      const refresh = (item, from) => {
        const source = basis(from);
        if (!(source.newestAt > (item.refreshedAt ?? item.at ?? 0))) return false;
        update(item.id, { refreshCount: (item.refreshCount ?? 0) + 1, refreshedAt: now, faded: undefined, derivedFrom: merged(item.derivedFrom, source.derivedFrom) });
        return true;
      };
      for (const name of answer.drop) {
        const item = held[name];
        if (!onHerMind(item)) continue;
        update(item.id, { faded: true }); held[name] = null; counts.dropped++;
      }
      for (const entry of answer.refresh) {
        const item = held[entry.ref];
        if (!onHerMind(item)) { refuse('not_live'); continue; }
        if (!refresh(item, entry.from)) { refuse('no_new_material'); continue; }
        held[entry.ref] = stored(item.id); counts.refreshed++;
      }
      for (const entry of answer.add) {
        const text = entry.text.trim(), source = basis(entry.from);
        // A view is of something she read or watched herself, so it comes of her own part alone.
        const refused = refusedText(text, SELF_ITEMS[entry.kind].chars) ?? (entry.kind === 'view' && !source.seen.length ? 'source' : null);
        if (refused) { refuse(refused); continue; }
        // The same words as an item of this origin she has, or had and let fade: that item is refreshed instead.
        const same = this.selfItems(e.id, task.cardId).find(item => item.origin === task.origin && THOUGHT_KINDS.includes(item.kind) && item.status === 'active' && selfItemState(item) !== 'done' && fold(item.text) === fold(text));
        if (same) { if (refresh(same, entry.from)) counts.refreshed++; else refuse('no_new_material'); continue; }
        const id = randomUUID(), asked = !mine && entry.kind === 'wonder' && entry.share === true, share = asked && !unfitToShare(text);
        if (asked && !share) unshared++;
        this.store.insertMemory(e.id, 'notes', {
          id, kind: entry.kind, text, personId: SELF_PERSON, visibility: 'private', cardId: task.cardId, origin: task.origin, sourceType: mine ? source.seen[0] ?? 'self' : 'chat', taint: source.taint, derivedFrom: source.derivedFrom,
          ...(share ? { share: true } : {}),
          ...(entry.kind === 'want' && ['web', 'video'].includes(entry.activity) ? { activity: entry.activity } : {}),
          at: now, refreshedAt: now, refreshCount: 0, state: entry.kind === 'want' ? 'open' : 'active', taskId: input.taskId, via: 'reflection', revision: this.store.nextRevision(),
        }, world.worldNow, { importance: SELF_ITEMS.importance });
        counts.added++;
      }
      let doc = null;
      if (answer.doc) {
        // `current` is what the new version replaces, `base` what it builds on: a current version of another origin
        // gives way, and nothing of it (its text, its version link, what it was made from) is carried on.
        const current = this.currentSelfDoc(e.id, task.cardId), base = this.ownSelfDoc(e.id, task.cardId), source = basis(answer.doc.from), text = answer.doc.text;
        const cited = answer.doc.from.filter(name => task.refs[name].t === 'item');
        // The owner's lock as it stands now, not as it stood when the request was handed out.
        doc = !mine ? 'doc_not_own' : this.reflectionSettings()[e.id]?.cards?.[task.cardId]?.locked === true ? 'doc_locked'
          : refusedText(text, SELF_ITEMS.selfdoc.chars)
          // Only what keeps coming back is a part of her: at least one thought, and each one cited, was refreshed before.
          ?? (!cited.length || cited.some(name => !recurring[name] || !held[name]) ? 'doc_not_recurring'
            : text === (base?.text ?? '') ? 'doc_same' : editDistance(base?.text ?? '', text) > REFLECTION.docDelta ? 'doc_too_much' : null);
        if (doc) refuse(doc);
        else {
          const id = randomUUID();
          if (current) this.store.db.prepare("UPDATE memory_items SET status='superseded',superseded_by=?,revision=? WHERE id=?").run(id, this.store.nextRevision(), current.id);
          this.store.insertMemory(e.id, 'notes', {
            id, kind: 'selfdoc', text, personId: SELF_PERSON, visibility: 'private', cardId: task.cardId, origin: task.origin, sourceType: 'self',
            derivedFrom: merged(source.derivedFrom, base ? { ...base.derivedFrom, memories: [...(base.derivedFrom?.memories ?? []), base.id] } : {}),
            ...(base ? { previousId: base.id } : {}), by: 'reflection', at: now, refreshedAt: now, refreshCount: 0, state: 'active', taskId: input.taskId, via: 'reflection', revision: this.store.nextRevision(),
          }, world.worldNow, { importance: SELF_ITEMS.importance });
          // The oldest replaced versions beyond what is kept go.
          const old = this.selfItems(e.id, task.cardId).filter(item => item.kind === 'selfdoc' && item.status !== 'active');
          for (const item of old.slice(0, Math.max(0, old.length - SELF_ITEMS.selfdoc.versions))) this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(item.id);
          doc = 'written';
        }
      }
      close(); delete own.deferredAt;
      this.store.db.prepare('INSERT INTO diary_receipts(task_id,kind,diary_id,canonical) VALUES(?,?,?,?)').run(input.taskId, 'reflection', '', encoding);
      // `unshared`: wonders kept without the `share` they were given (a count only).
      const result = { day: task.day, ...counts, doc, rejected, ...(unshared ? { unshared } : {}) }, last = reflection.last?.day === task.day ? reflection.last : null;
      // How the last night went, for the operator: counts and reason codes of its parts together, no text.
      reflection.last = !last ? result : { day: task.day, ...Object.fromEntries(Object.keys(counts).map(key => [key, last[key] + counts[key]])), doc: doc ?? last.doc,
        rejected: Object.entries(rejected).reduce((sum, [code, n]) => ({ ...sum, [code]: (sum[code] ?? 0) + n }), last.rejected), ...(unshared || last.unshared ? { unshared: unshared + (last.unshared ?? 0) } : {}) };
      // The day, the part, the card, counts and reason codes only: no text, no person ID.
      this.store.audit({ type: 'reflection.committed', entityId: e.id, ...result, part: mine ? 'own' : opaquePerson(task.origin), cardId: task.cardId, revision: this.store.nextRevision(), at: now });
      this.saveConsolidationState(all);
      return { status: 'committed', ...result };
    });
  }
  /** Staging and tests only (the operator route exists only with `allowDiaryTrigger`): the running Beijing day is
   * handed out by reflectionNext as if it had ended, once. Production reflects on finished days only. */
  reflectionTrigger(input = {}) {
    closed(input, ['entityId'], []);
    return this.store.transaction(() => {
      const e = this.entity(input.entityId), now = this.now(), all = this.consolidationState(), own = this.consolidationOwn(all, e.id, now), reflection = own.reflection ||= {};
      reflection.liveDay = beijingDay(now);
      // The running day may be reflected on again (a second replay of a scenario the same day).
      if (reflection.lastDay === reflection.liveDay) delete reflection.lastDay;
      for (const part of [reflection.own, ...Object.values(reflection.people ?? {})]) if (part?.day === reflection.liveDay) delete part.day;
      if (reflection.last?.day === reflection.liveDay) delete reflection.last;
      this.saveConsolidationState(all);
      return { entityId: e.id, day: reflection.liveDay, lastDay: reflection.lastDay ?? null };
    });
  }
}
