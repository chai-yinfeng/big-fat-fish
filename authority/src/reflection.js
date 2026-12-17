// Her nightly reflection ("自省整理", dreaming plan B): once a Beijing day, after the private diary of the day that
// just ended, one model call in which she goes over what is hers alone and keeps a few items for herself
// (self-items.js): what she is curious about (`wonder`), what she wants to do on her own (`want`), what she thinks
// of something she read or watched (`view`), and, rarely, how she sees herself (`selfdoc`).
// The worker only carries text (capabilities/memory/reflection.js): Authority decides when, builds the input,
// checks every item of the answer and writes. What she is given, of the persona card now current only: her newest
// private diaries (every person or member label in them replaced by "某个人"), the topics of chats those diaries of the
// last week named (diary.js, each through the filter again; nobody's, so whatever comes of one is from `chat` and
// derived from every diary that named it), her moods and notes, machine notes of
// what she read or watched herself, her live items and her self document. Never a note bound to a person, a digest,
// a card, anybody's words or anything of a group; no memory, person or conversation ID, only short refs.
// What she may keep is about topics and her own thoughts, never about a person: every text passes
// `refusedSelfText` (wake.js) or is dropped whole, and an item records where it came from as internal IDs
// (`derivedFrom`), which is what a forget follows (memory.js). Lexicons and patterns do not catch every wording:
// the forget cascade, the short texts and the owner's delete are what bounds a miss.
// Storage (no schema change): the marker `consolidation.<entity>.reflection` `{lastDay,lastAt,issued,invalid,
// skipped,liveDay}` (the diary's state key, the same daily batches); an admitted request is a maintenance_tasks row
// (mode 'reflection'); a commit leaves a diary_receipts row (kind 'reflection') holding a hash only; the owner's
// lock of a card's self document is under the metadata key 'reflection' `{[entity]:{cards:{[card]:{locked}}}}`.
import { createHash, randomUUID } from 'node:crypto';
import { SELF_PERSON, canonical, closed, enumeration, fail, identifier } from './identity.js';
import { InitiationDomain } from './initiations.js';
import { CONSOLIDATION, beijingDay, beijingHour } from './consolidation.js';
import { DIARY } from './diary.js';
import { SENSITIVE } from './policies.js';
import { renderPersona } from './persona.js';
import { DEFAULT_CARD_ID } from './cards.js';
import { refusedSelfText } from './wake.js';
import { REFLECTION, SELF_ITEMS, SELF_SOURCE_TYPES, selfItemState } from './self-items.js';
import { DEFAULT_ENTITY_ID } from './store.js';

const DAY = 86400000;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const stamp = at => new Date(at + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
const chars = value => [...String(value)].length;
/** Nobody is named in what she is given: a person label or a group-member label becomes "某个人". */
const anonymous = value => String(value).replace(/[pm]-[0-9a-f]{6}/g, '某个人');
const fold = value => String(value).normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '').toLowerCase();
const ITEM_KINDS = ['wonder', 'want', 'view'];
/** The newest rows that fit a count and a total of characters, oldest first. */
function newest(rows, count, budget) {
  const kept = []; let used = 0;
  for (const row of [...rows].sort((a, b) => b.at - a.at)) {
    if (kept.length >= count) break;
    const size = chars(row.text) + chars(row.title ?? '');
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
    if (!plain(item) || !ITEM_KINDS.includes(item.kind) || typeof item.text !== 'string' || item.text.includes('\0') || !refList(item.from, refs, 16)) return null;
    if (item.source !== undefined && typeof item.source !== 'string' || item.activity !== undefined && typeof item.activity !== 'string') return null;
  }
  if (ITEM_KINDS.some(kind => add.filter(item => item.kind === kind).length > REFLECTION.addPerKind)) return null;
  if (refresh.some(item => !plain(item) || typeof item.ref !== 'string' || !Object.hasOwn(items, item.ref) || !refList(item.from, refs, 16))) return null;
  if (drop.some(ref => typeof ref !== 'string' || !Object.hasOwn(items, ref))) return null;
  if (doc !== null && (!plain(doc) || typeof doc.text !== 'string' || doc.text.includes('\0') || !refList(input.docFrom, refs, 16))) return null;
  return { add, refresh, drop: [...new Set(drop)], doc: doc && { text: doc.text.trim(), from: [...new Set(input.docFrom)] } };
}

export class ReflectionDomain extends InitiationDomain {
  /** The owner's settings of the reflection (metadata key 'reflection'): per entity and persona card, whether the
   * self document is locked. */
  reflectionSettings() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='reflection'").get();
    return row ? JSON.parse(row.value) : {};
  }
  /** Operator only, read-only: what she keeps for herself (self-items.js), persona card by persona card (the current
   * one first; a card is listed when it is current or holds anything). Per card: her items (live and lapsed: kind,
   * text, where the material came from, whether it is outside content alone, how often it came back, when it lapses,
   * its state now), the current version of her self document and the versions it replaced (newest first), and the
   * owner's lock. `reflection`: when the nightly reflection last ran and how it went (counts and reason codes).
   * Never what an item was made from (`derivedFrom`), and nobody's label: nothing here is about a person. */
  reflectionView(input = {}) {
    closed(input, ['entityId', 'activitiesBefore'], []);
    const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), now = this.now(), current = this.currentCardId(e.id), settings = this.reflectionSettings()[e.id]?.cards ?? {};
    const rows = this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id=? AND collection='notes' AND kind IN ('wonder','want','view','selfdoc') ORDER BY revision").all(e.id, SELF_PERSON).map(row => this.store.memory(row));
    const titles = Object.fromEntries(this.listPersonaCards({ entityId: e.id }).cards.map(card => [card.id, card.title])), cardOf = item => item.cardId ?? DEFAULT_CARD_ID;
    const version = item => ({ id: item.id, text: item.text, at: item.at ?? null, by: item.by ?? 'reflection' });
    const cards = [current, ...new Set([...rows.map(cardOf), ...Object.keys(settings)])].filter((id, index, all) => all.indexOf(id) === index).map(cardId => {
      const mine = rows.filter(item => cardOf(item) === cardId), docs = mine.filter(item => item.kind === 'selfdoc'), doc = docs.findLast(item => item.status === 'active') ?? null;
      return {
        cardId, title: titles[cardId] ?? null, current: cardId === current, locked: settings[cardId]?.locked === true, clearedAt: settings[cardId]?.clearedAt ?? null,
        doc: doc && version(doc), versions: docs.filter(item => item !== doc).reverse().slice(0, SELF_ITEMS.selfdoc.versions).map(version),
        items: mine.filter(item => item.kind !== 'selfdoc').reverse().map(item => ({
          id: item.id, kind: item.kind, text: item.text, sourceType: item.sourceType ?? null, taint: item.taint === true, refreshCount: item.refreshCount ?? 0,
          at: item.at ?? null, refreshedAt: item.refreshedAt ?? null, expiresAt: item.expiresAt ?? null, state: selfItemState(item, now), ...(item.activity ? { activity: item.activity } : {}),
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
      const e = this.entity(input.entityId ?? DEFAULT_ENTITY_ID), row = this.store.db.prepare("SELECT id FROM memory_items WHERE entity_id=? AND id=? AND person_id=? AND collection='notes' AND kind IN ('wonder','want','view')").get(e.id, input.id, SELF_PERSON);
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
  /** Those of them that are live now: a `wonder` or `view` that has not lapsed, a `want` still open. */
  liveSelfItems(entityId, cardId, now = this.now()) {
    return this.selfItems(entityId, cardId).filter(item => item.kind !== 'selfdoc' && item.status === 'active' && ['active', 'open'].includes(selfItemState(item, now)));
  }
  /** The current version of a persona card's self document, or null. */
  currentSelfDoc(entityId, cardId) {
    return this.selfItems(entityId, cardId).findLast(item => item.kind === 'selfdoc' && item.status === 'active') ?? null;
  }
  /** What she has to reflect on, under one persona card. `refs`: short ref -> what it stands for (internal IDs,
   * kept in the task row, never handed out); `fresh`: whether any of it is newer than the last reflection. */
  #material(e, cardId, now, since) {
    // Read by time from her records (self-records.js): the moods and essays of the last `recentDays`, what she read or watched in the last `seenDays`.
    const refs = {}, own = this.selfMaterial(cardId, { since: now - REFLECTION.recentDays * DAY, seenSince: now - REFLECTION.seenDays * DAY });
    const number = (prefix, rows, t, shape) => rows.map((row, index) => { const ref = prefix + (index + 1); refs[ref] = { t, id: row.id, at: row.at, ...(row.extra ?? {}) }; return { ref, ...shape(row) }; });
    const safe = row => !SENSITIVE.test(row.text);
    const written = this.store.db.prepare("SELECT id,body FROM diaries WHERE entity_id=? AND kind='private' AND json_extract(body,'$.v')=2 AND COALESCE(json_extract(body,'$.cardId'),?)=? ORDER BY json_extract(body,'$.day') DESC,revision DESC LIMIT ?")
      .all(e.id, DEFAULT_CARD_ID, cardId, REFLECTION.diaries).map(row => { const body = JSON.parse(row.body); return { id: row.id, at: body.at ?? 0, day: body.day, text: anonymous(body.text ?? '') }; });
    const diaries = number('r', newest(written, REFLECTION.diaries, REFLECTION.diaryChars), 'diary', row => ({ day: row.day, text: row.text }));
    // The topics of chats her private diaries of the last `topicDays` named, newest first, each once (folded): passed
    // through the filter of her own items again (a name may have become known since). A topic stands for every diary
    // that named it, so a forget of any of them takes along what was made of it.
    const guard = this.selfTextGuard(e.id, now), byTopic = new Map();
    const named = this.store.db.prepare("SELECT id,body FROM diaries WHERE entity_id=? AND kind='private' AND json_extract(body,'$.v')=2 AND COALESCE(json_extract(body,'$.cardId'),?)=? AND json_type(body,'$.topics')='array' AND json_extract(body,'$.at')>=? ORDER BY json_extract(body,'$.at') DESC,revision DESC")
      .all(e.id, DEFAULT_CARD_ID, cardId, now - REFLECTION.topicDays * DAY).map(row => ({ id: row.id, ...JSON.parse(row.body) }));
    // A topic all of whose material was her own moods and essays (diary.js `topicMeta`) is hers (`self`), tainted when
    // all of that was written after reading; one any diary had from a chat (or that carries no mark) is a chat's.
    for (const diary of named) diary.topics.forEach((text, index) => {
      if (typeof text !== 'string' || refusedSelfText(text, DIARY.topicChars, guard)) return;
      const meta = Array.isArray(diary.topicMeta) ? diary.topicMeta[index] : null, self = meta?.from === 'self', taint = self && meta.taint === true;
      const key = fold(text), seen = byTopic.get(key);
      if (seen) { if (!seen.ids.includes(diary.id)) seen.ids.push(diary.id); seen.self &&= self; seen.taint &&= taint; } else byTopic.set(key, { id: diary.id, ids: [diary.id], at: diary.at ?? 0, text, self, taint });
    });
    const topicRows = [...byTopic.values()].map(row => ({ ...row, extra: { ids: row.ids, ...(row.self ? { self: true } : {}), ...(row.taint ? { taint: true } : {}) } }));
    const topics = number('t', newest(topicRows, REFLECTION.topics, REFLECTION.topicChars), 'topic', row => ({ text: row.text, from: row.self ? 'self' : 'chat' }));
    const recent = (rows, days) => rows.filter(row => row.at >= now - days * DAY && safe(row)).map(row => ({ ...row, text: anonymous(row.text) }));
    // A mood or an essay she wrote after reading a page in that wake-up may carry outside content: tainted like it.
    const marked = rows => rows.map(row => row.taint === true ? { ...row, extra: { taint: true } } : row);
    const moodRows = marked(recent(own.moods, REFLECTION.recentDays)), essayRows = marked(recent(own.notes, REFLECTION.recentDays));
    const moods = number('m', newest(moodRows, REFLECTION.moods, REFLECTION.moodChars), 'mood', row => ({ time: stamp(row.at), text: row.text }));
    const essays = number('e', newest(essayRows, REFLECTION.essays, REFLECTION.essayChars), 'essay', row => ({ time: stamp(row.at), text: row.text }));
    // What she read or watched herself: machine notes of outside content, so whatever comes of them alone is tainted.
    const learned = this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND person_id IS NULL AND collection='notes' AND kind='learning' AND status='active' ORDER BY revision DESC LIMIT ?").all(e.id, REFLECTION.learning)
      .map(row => this.store.memory(row)).map(item => ({ id: item.id, at: item.recordedAt ?? 0, text: String(item.text ?? ''), extra: { kind: 'learning', taint: true }, kind: 'learning', title: '' })).filter(safe);
    const activities = recent(own.activities, REFLECTION.seenDays).map(row => ({ ...row, extra: { kind: row.kind, taint: true } }));
    const seenRows = newest([...activities, ...learned], REFLECTION.seen, REFLECTION.seenChars);
    const seen = seenRows.map((row, index) => { const ref = 's' + (index + 1); refs[ref] = { t: row.kind === 'learning' ? 'learning' : 'activity', id: row.id, at: row.at, ...row.extra }; return { ref, kind: row.kind, time: stamp(row.at), title: row.title, note: row.text }; });
    const live = this.liveSelfItems(e.id, cardId, now).map(item => ({ ...item, at: item.refreshedAt ?? item.at ?? 0 }));
    const items = newest(live, REFLECTION.items, REFLECTION.itemChars).map((item, index) => {
      const ref = 'i' + (index + 1); refs[ref] = { t: 'item', id: item.id, kind: item.kind };
      return { ref, kind: item.kind, text: item.text, source: item.sourceType, ageDays: Math.max(0, Math.floor((now - (item.at ?? now)) / DAY)), refreshed: item.refreshCount ?? 0 };
    });
    const doc = this.currentSelfDoc(e.id, cardId);
    const fresh = Object.values(refs).some(ref => ref.t !== 'item' && ref.at > since);
    // What the counts and budgets left out, for the ceiling record only (ceilings.js).
    const left = { diaries: written.length - diaries.length, topics: topicRows.length - topics.length, moods: moodRows.length - moods.length, essays: essayRows.length - essays.length, seen: activities.length + learned.length - seen.length, items: live.length - items.length };
    return { refs, diaries, topics, moods, essays, seen, items, doc, fresh, left };
  }
  /** Maintenance credential only. The reflection to make next, or `task: null` with a reason. Only the night that
   * just ended is reflected on: an earlier one that was missed is not made up for. Before `DIARY.regardlessHour` it
   * waits for nightly consolidation and for that day's private diary; from then on it does not. A night with
   * nothing new and no live item is marked done without a model call. */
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
      if (live ? this.consolidationWaiting(e.id, now) || own.diary?.liveDay === today : hour < DIARY.regardlessHour && (this.consolidationWaiting(e.id, now) || !((own.diary?.lastDay ?? '') >= day))) return idle('waiting');
      // Housekeeping that asks no model: an item that lapsed long enough ago is removed (IDs in the audit only).
      const lapsed = this.store.db.prepare("SELECT id FROM memory_items WHERE entity_id=? AND person_id=? AND collection='notes' AND kind IN ('wonder','want','view') AND json_extract(body,'$.expiresAt')<=?").all(e.id, SELF_PERSON, now - SELF_ITEMS.keptMs).map(row => row.id);
      for (const id of lapsed) this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(id);
      if (lapsed.length) this.store.audit({ type: 'reflection.lapsed', entityId: e.id, ids: lapsed, revision: this.store.nextRevision(), at: now });
      const cardId = this.currentCardId(e.id), material = this.#material(e, cardId, now, reflection.lastAt ?? 0);
      if (!material.fresh && !material.items.length) {
        reflection.lastDay = day; reflection.lastAt = now; delete reflection.issued; delete reflection.invalid; delete reflection.liveDay;
        return idle('nothing_new');
      }
      if (own.calls >= CONSOLIDATION.perDay) return idle('budget');
      const locked = this.reflectionSettings()[e.id]?.cards?.[cardId]?.locked === true, docId = material.doc?.id ?? null;
      // (`after`: a day reflected on a second time, which only the staging trigger does, is a request of its own.)
      const taskId = sha256(canonical({ kind: 'reflection', entityId: e.id, day, after: reflection.lastAt ?? 0, cardId, refs: material.refs, docId, locked, epoch: e.memory_epoch, worldRevision: world.revision }));
      this.store.db.prepare('INSERT OR IGNORE INTO maintenance_tasks(id,entity_id,epoch,cursor,world_revision,mode,source_ids) VALUES(?,?,?,?,?,?,?)')
        .run(taskId, e.id, e.memory_epoch, 0, world.revision, 'reflection', JSON.stringify({ day, cardId, refs: material.refs, docId, locked }));
      // Counted when handed out, like a diary.
      own.calls++; reflection.issued = taskId;
      if (Object.values(material.left).some(Boolean)) this.ceilingHit('reflection.input', material.left);
      return done({ entityId: e.id, task: {
        taskId, day, persona: renderPersona({ ...JSON.parse(e.persona), userCallName: '你', relationshipStage: 'new' }).slice(0, REFLECTION.personaChars),
        // Short refs and Beijing times only: no memory, person or conversation ID, no label, no account.
        diaries: material.diaries, topics: material.topics, moods: material.moods, essays: material.essays, seen: material.seen, items: material.items,
        doc: { text: material.doc?.text ?? '', locked },
      } });
    });
  }
  /** Maintenance credential only. `outcome`: 'ok' with the model's answer `{add?,refresh?,drop?,doc?,docFrom?}`,
   * 'invalid' (unusable answer) or 'deferred' (the gateway's daily spend cap refused the call: the batch is returned).
   * An answer out of shape is unusable as a whole; inside a well-shaped one each entry is checked on its own and a
   * refused entry is dropped whole, its reason code counted (`rejected`), its text kept nowhere. */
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
      const task = JSON.parse(row.source_ids), all = this.consolidationState(), own = this.consolidationOwn(all, e.id, now), reflection = own.reflection ||= {};
      // Written under the card it was handed out under, or not at all.
      if (task.cardId !== this.currentCardId(e.id) || task.day <= (reflection.lastDay ?? '')) fail('CONFLICT', 'Reflection request is no longer current', 409);
      const close = () => {
        reflection.lastDay = task.day; reflection.lastAt = now; delete reflection.issued; delete reflection.invalid; delete reflection.liveDay;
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
        if (reflection.issued === input.taskId) { reflection.invalid = reflection.invalid?.day === task.day ? { day: task.day, count: reflection.invalid.count + 1 } : { day: task.day, count: 1 }; delete reflection.issued; }
        const skipped = reflection.invalid?.day === task.day && reflection.invalid.count >= REFLECTION.maxInvalid;
        if (skipped) {
          close(); reflection.skipped = (reflection.skipped ?? 0) + 1;
          this.store.audit({ type: 'reflection.skipped', entityId: e.id, day: task.day, reason: 'invalid_output', revision: this.store.nextRevision(), at: now });
        }
        this.saveConsolidationState(all);
        return { status: skipped ? 'skipped' : 'invalid' };
      }
      const counts = { added: 0, refreshed: 0, dropped: 0 }, rejected = {}, refuse = code => { rejected[code] = (rejected[code] ?? 0) + 1; };
      const guard = this.selfTextGuard(e.id, now), stored = id => { const found = this.store.db.prepare('SELECT * FROM memory_items WHERE id=? AND entity_id=? AND person_id=?').get(id, e.id, SELF_PERSON); return found ? this.store.memory(found) : null; };
      const update = (id, patch) => this.store.db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(this.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(id).body), ...patch }), this.store.nextRevision(), id);
      // The items of this task as they are now (one may have been deleted or forgotten since it was handed out).
      const held = Object.fromEntries(Object.entries(task.refs).filter(([, ref]) => ref.t === 'item').map(([name, ref]) => [name, stored(ref.id)]));
      const recurring = Object.fromEntries(Object.entries(held).map(([name, item]) => [name, (item?.refreshCount ?? 0) >= 1]));
      /** Where a list of refs comes from: the internal IDs a forget follows (an item passes on what it was made
       * from, so its origin still holds once the item itself is gone), whether all of it is outside content, and
       * which kinds of material are among it. */
      const origin = from => {
        const derived = { diaries: new Set(), memories: new Set(), initiative: new Set() }, kinds = new Set(); let taint = true, newestAt = 0;
        for (const name of new Set(from)) {
          const ref = task.refs[name];
          // A topic of her own material (a diary's topic from her moods and essays) is `selftopic`: it is not a chat.
          kinds.add(ref.t === 'activity' || ref.t === 'learning' ? `seen:${ref.kind === 'video' ? 'video' : 'web'}` : ref.t === 'topic' && ref.self === true ? 'selftopic' : ref.t);
          if (ref.t === 'diary') derived.diaries.add(ref.id);
          // A topic of a chat: every diary that named it.
          else if (ref.t === 'topic') for (const id of ref.ids) derived.diaries.add(id);
          else if (ref.t === 'mood' || ref.t === 'essay' || ref.t === 'activity') derived.initiative.add(ref.id);
          else derived.memories.add(ref.id);
          if (ref.t === 'item') { const item = held[name]; for (const key of Object.keys(derived)) for (const id of item?.derivedFrom?.[key] ?? []) derived[key].add(id); if (item && item.taint !== true) taint = false; }
          else { if (ref.taint !== true) taint = false; newestAt = Math.max(newestAt, ref.at ?? 0); }
        }
        return { derivedFrom: Object.fromEntries(Object.entries(derived).map(([key, ids]) => [key, [...ids]])), taint, kinds, newestAt };
      };
      const merged = (a, b) => Object.fromEntries(['diaries', 'memories', 'initiative'].map(key => [key, [...new Set([...(a?.[key] ?? []), ...(b?.[key] ?? [])])]]));
      /** Refreshes a live item from material newer than its last refresh; false when there is none. */
      const refresh = (item, from) => {
        const source = origin(from);
        if (!(source.newestAt > (item.refreshedAt ?? item.at ?? 0))) return false;
        update(item.id, { refreshCount: (item.refreshCount ?? 0) + 1, refreshedAt: now, expiresAt: now + SELF_ITEMS[item.kind].ttlMs, derivedFrom: merged(item.derivedFrom, source.derivedFrom) });
        return true;
      };
      const liveNow = item => item && item.status === 'active' && item.kind !== 'selfdoc' && ['active', 'open'].includes(selfItemState(item, now));
      for (const name of answer.drop) {
        const item = held[name];
        if (!item) continue;
        this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(item.id); held[name] = null; counts.dropped++;
      }
      for (const entry of answer.refresh) {
        const item = held[entry.ref];
        if (!liveNow(item)) { refuse('not_live'); continue; }
        if (!refresh(item, entry.from)) { refuse('no_new_material'); continue; }
        held[entry.ref] = stored(item.id); counts.refreshed++;
      }
      for (const entry of answer.add) {
        const text = entry.text.trim(), source = origin(entry.from), seen = [...source.kinds].filter(kind => kind.startsWith('seen:')).map(kind => kind.slice(5));
        const sourceType = entry.source ?? (entry.kind === 'view' && seen.length ? seen[0] : source.kinds.has('topic') ? 'chat' : source.kinds.has('diary') ? 'diary' : seen.length && source.kinds.size === seen.length ? seen[0] : 'self');
        // Where she says it came from must be among what she cites: a chat topic reaches her through a diary only
        // (one of its topics, or its text).
        const consistent = SELF_SOURCE_TYPES.includes(sourceType) && (entry.kind !== 'view' || seen.length > 0)
          && (sourceType === 'chat' ? source.kinds.has('topic') || source.kinds.has('diary') : sourceType === 'diary' ? source.kinds.has('diary') : sourceType === 'self' ? ['mood', 'essay', 'item', 'selftopic'].some(kind => source.kinds.has(kind)) : seen.includes(sourceType));
        const refused = refusedSelfText(text, SELF_ITEMS[entry.kind].chars, guard) ?? (consistent ? null : 'source');
        if (refused) { refuse(refused); continue; }
        const live = this.liveSelfItems(e.id, task.cardId, now), same = live.find(item => fold(item.text) === fold(text));
        // The same words as a live item: that item is refreshed instead.
        if (same) { if (refresh(same, entry.from)) counts.refreshed++; else refuse('no_new_material'); continue; }
        if (live.filter(item => item.kind === entry.kind).length >= SELF_ITEMS[entry.kind].max) { refuse('limit'); continue; }
        const id = randomUUID();
        this.store.insertMemory(e.id, 'notes', {
          id, kind: entry.kind, text, personId: SELF_PERSON, visibility: 'private', cardId: task.cardId, sourceType, taint: source.taint, derivedFrom: source.derivedFrom,
          ...(entry.kind === 'want' && ['web', 'video'].includes(entry.activity) ? { activity: entry.activity } : {}),
          at: now, refreshedAt: now, refreshCount: 0, expiresAt: now + SELF_ITEMS[entry.kind].ttlMs, state: entry.kind === 'want' ? 'open' : 'active', taskId: input.taskId, via: 'reflection', revision: this.store.nextRevision(),
        }, world.worldNow, { importance: SELF_ITEMS.importance });
        counts.added++;
      }
      let doc = null;
      if (answer.doc) {
        const current = this.currentSelfDoc(e.id, task.cardId), source = origin(answer.doc.from), text = answer.doc.text;
        const cited = answer.doc.from.filter(name => task.refs[name].t === 'item');
        // The owner's lock as it stands now, not as it stood when the request was handed out.
        doc = this.reflectionSettings()[e.id]?.cards?.[task.cardId]?.locked === true ? 'doc_locked'
          : refusedSelfText(text, SELF_ITEMS.selfdoc.chars, guard)
          // Only what keeps coming back is raised into the document, and never outside content alone.
          ?? (cited.some(name => !recurring[name] || !held[name]) ? 'doc_not_recurring' : source.taint ? 'doc_taint'
            : text === (current?.text ?? '') ? 'doc_same' : editDistance(current?.text ?? '', text) > REFLECTION.docDelta ? 'doc_too_much' : null);
        if (doc) refuse(doc);
        else {
          const id = randomUUID();
          if (current) this.store.db.prepare("UPDATE memory_items SET status='superseded',superseded_by=?,revision=? WHERE id=?").run(id, this.store.nextRevision(), current.id);
          this.store.insertMemory(e.id, 'notes', {
            id, kind: 'selfdoc', text, personId: SELF_PERSON, visibility: 'private', cardId: task.cardId, sourceType: 'self', taint: false,
            derivedFrom: merged(source.derivedFrom, current ? { ...current.derivedFrom, memories: [...(current.derivedFrom?.memories ?? []), current.id] } : {}),
            ...(current ? { previousId: current.id } : {}), by: 'reflection', at: now, refreshedAt: now, refreshCount: 0, state: 'active', taskId: input.taskId, via: 'reflection', revision: this.store.nextRevision(),
          }, world.worldNow, { importance: SELF_ITEMS.importance });
          // The oldest replaced versions beyond what is kept go.
          const old = this.selfItems(e.id, task.cardId).filter(item => item.kind === 'selfdoc' && item.status !== 'active');
          for (const item of old.slice(0, Math.max(0, old.length - SELF_ITEMS.selfdoc.versions))) this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(item.id);
          doc = 'written';
        }
      }
      close(); delete own.deferredAt;
      this.store.db.prepare('INSERT INTO diary_receipts(task_id,kind,diary_id,canonical) VALUES(?,?,?,?)').run(input.taskId, 'reflection', '', encoding);
      const result = { day: task.day, ...counts, doc, rejected };
      // How the last reflection went, for the operator: counts and reason codes, no text.
      reflection.last = result;
      // The day, the card, counts and reason codes only: no text.
      this.store.audit({ type: 'reflection.committed', entityId: e.id, ...result, cardId: task.cardId, revision: this.store.nextRevision(), at: now });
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
      this.saveConsolidationState(all);
      return { entityId: e.id, day: reflection.liveDay, lastDay: reflection.lastDay ?? null };
    });
  }
}
