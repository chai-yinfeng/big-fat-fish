// Per-person consolidation: dialogue that left a conversation's replay window is read once, one
// conversation at a time, and written back as a machine digest plus quoted fact proposals.
// The worker only carries text between Authority and the model: Authority picks the conversation,
// builds the input, validates the output and writes. One batch holds one conversation of one
// person, and everything it produces belongs to that person.
// An enabled group conversation is consolidated the same way, after the private ones, into a group digest only:
// bound to the group's scope key, its people written as `card〔m-label〕`, with no feeling, no fact and no intent of
// anybody (whatever the model answers).
// Storage (no schema change): digests are memory_items (collection 'experiences', kind 'digest'),
// the cursor and the daily counters live under the metadata key 'consolidation', an admitted batch
// is a maintenance_tasks row (mode 'consolidation') and a commit leaves a diary_receipts row
// (kind 'consolidation') holding a hash only.
// Maintenance by id: a private batch also carries this person's current facts and open intents by short ref, and their
// portrait's sentences. The model may answer operations on them (`ops`: confirm, update, merge, fade, settle) and on
// the portrait (`portrait`: update, add, remove); Authority checks only that each names an item it offered that is
// still this person's and active, that a `ref` is this person's own words in this batch (the same review() a fact
// goes through) and the floors (no note delimiter, lengths, counts). A refused operation is dropped alone with its reason code;
// an answer out of shape is unusable as a whole.
import { createHash, randomUUID } from 'node:crypto';
import { SELF_PERSON, canonical, closed, contextScope, enumeration, fail, groupKey, groupScope, identifier, resolveIdentity } from './identity.js';
import { MemoryDomain } from './memory.js';
import { valueFrom } from './util.js';
import { NOTE_DELIMITER, SECRET, idOrCardNumber, review, withoutContacts } from './policies.js';
import { opaquePerson, opaqueStream, opaqueMember } from './context.js';
import { renderPersona } from './persona.js';
import { INTENT, OPEN_INTENT_SQL, TIMED, atDay, atText, intentExpiresAt, intentState, parseAt, validDueDate } from './intents.js';

const HOUR = 3600000, DAY = 24 * HOUR, BEIJING = 8 * HOUR;
export const CONSOLIDATION = Object.freeze({
  /** Batches handed out per conversation and for the whole entity, per Beijing day. `perDay` is a fault guard (the
   * per-conversation count and the daily spend cap bound the work first); the nightly diary and reflection share it.
   * A batch of lines that have left the replay window (`rollout`) is not held back by `perStreamPerDay`: until it is
   * consolidated those lines are neither replayed nor in a digest. */
  perStreamPerDay: 2, perDay: 200,
  /** One batch: serialized size of its observations, the share of one observation, and their number. */
  batchChars: 4600, observationChars: 1500, batchObservations: 100,
  /** Unusable model answers for the same batch before it is skipped. */
  maxInvalid: 3,
  /** Dialogue older than this when consolidation first runs is never consolidated. */
  backfillDays: 14,
  /** Nightly routine (Beijing hours): dialogue from before today, when there are a few lines or an old one. */
  nightlyFromHour: 3, nightlyToHour: 6, nightlyObservations: 4, nightlyStaleDays: 7,
  summaryChars: 300, feelingChars: 120, facts: 4,
  /** The persona in a request of the memory worker (consolidation, the diaries, the reflection): the whole card, for any
   * card of ordinary size (a few thousand characters rendered). A fault guard: a persona document may hold 24000
   * characters. The worker's and the gateway's bound of a request leave room for it (capabilities/memory/request.js). */
  personaChars: 8000,
});
/** Alias or topic words the model may give the digest and each fact (nicknames said in the chat, category words,
 * synonyms): at most `words`, each at most `chars` characters. They are only retrieval tokens of that item
 * (store.insertMemory `aliases`): never shown, gone with the item. Out of these bounds the answer is unusable; a word
 * that holds a note delimiter is left out alone. */
export const ALIASES = Object.freeze({ words: 6, chars: 12 });
export const validAliases = value => value === undefined || Array.isArray(value) && value.length <= ALIASES.words && value.every(word => bounded(word, ALIASES.chars));
export const keptAliases = (value = []) => value.map(word => word.trim()).filter(word => !NOTE_DELIMITER.test(word));
/** Maintenance by id: what a batch carries of this person's items (serialized characters of the fact rows and of the
 * intent rows; what does not fit is left out, its keys or texts go in `knownKeys`/`knownIntents`), and how
 * many operations an answer may hold (more is an unusable answer). */
export const ITEMS = Object.freeze({ facts: 64, factChars: 2000, intentChars: 1200, ops: 16, mergeIds: 6, portraitOps: 12 });
export const OPS = Object.freeze(['confirm', 'update', 'merge', 'fade', 'settle']);
const ITEM_REF = /^[fi]\d{1,3}$/, FACT_REF = /^f\d{1,3}$/, INTENT_REF = /^i\d{1,3}$/, OBS_REF = /^o\d{1,3}$/;
/** Proposal IDs of facts extracted by consolidation. Capabilities cannot submit under this prefix. */
export const BACKGROUND_PROPOSAL = 'cons:';
const CUT = '…[截断]';

export const beijingDay = at => new Date(at + BEIJING).toISOString().slice(0, 10);
const beijingMidnight = at => Math.floor((at + BEIJING) / DAY) * DAY - BEIJING;
export const beijingHour = at => new Date(at + BEIJING).getUTCHours();
const beijingMinute = at => new Date(at + BEIJING).toISOString().slice(0, 16).replace('T', ' ');
const streamKey = (capabilityId, streamId) => `${capabilityId}\u0000${streamId}`;
const sha256 = value => createHash('sha256').update(value).digest('hex');
/** Characters one observation takes in the worker's request (a JSON row of ref, speaker, time and text). */
const rowChars = text => JSON.stringify(text).length + 34;
/** What a group row takes more than a private one: its speaker is a card and a member label, not one word. */
const GROUP_SPEAKER_CHARS = 26;
/** A member label wherever a group digest names somebody. */
const MEMBER_LABEL = /m-[0-9a-f]{6}/g;
const bounded = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0');

export class ConsolidationDomain extends MemoryDomain {
  consolidationState() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='consolidation'").get();
    return row ? JSON.parse(row.value) : {};
  }
  #save(all) {
    this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('consolidation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(all));
  }
  /** This entity's state for today (Beijing): the daily counters start again on a new day. */
  #today(all, entityId, now) {
    const own = all[entityId] ||= { since: now - CONSOLIDATION.backfillDays * DAY, day: '', calls: 0, streams: {} }, day = beijingDay(now);
    if (own.day !== day) { own.day = day; own.calls = 0; for (const stream of Object.values(own.streams)) stream.calls = 0; }
    return own;
  }
  // Her own conversation (the reserved `person:self`, wake.js) is never consolidated: its briefing carries other
  // people's cards, intents and digests, which must not become anything under `person:self`.
  #privateStreams(entityId) {
    return this.store.db.prepare("SELECT capability_id AS capabilityId,stream_id AS streamId,person_id AS personId FROM streams WHERE entity_id=? AND audience='private' AND person_id<>? ORDER BY capability_id,stream_id").all(entityId, SELF_PERSON);
  }
  /** The conversations consolidation reads: the private ones, then the enabled groups (`group: true`, bound to their
   * own scope key). A group that is switched off is not read. */
  #streams(entityId) {
    const groups = !this.store.groups ? [] : this.store.db.prepare("SELECT s.capability_id AS capabilityId,s.stream_id AS streamId,s.person_id AS personId FROM streams s JOIN conversation_flags f ON f.capability_id=s.capability_id AND f.stream_id=s.stream_id AND f.enabled=1 WHERE s.entity_id=? AND s.audience='shared' ORDER BY s.capability_id,s.stream_id").all(entityId)
      .filter(row => row.personId === groupKey(row.streamId)).map(row => ({ ...row, group: true }));
    return [...this.#privateStreams(entityId), ...groups];
  }
  #cursorRow(state) {
    return state?.lastObservationId ? this.store.db.prepare('SELECT rowid FROM observations WHERE id=?').get(state.lastObservationId)?.rowid ?? 0 : 0;
  }
  /** The observations after a conversation's cursor (at most 400): `leading(before)` are the first ones older
   * than a time, `rolledOut` the completed runs the executor no longer replays, `silent(row)` tells a row with
   * nothing to read. */
  #after(stream, state, since, rollout = this.windows.get(streamKey(stream.capabilityId, stream.streamId))) {
    const rows = this.store.db.prepare('SELECT id,body,forgotten FROM observations WHERE capability_id=? AND stream_id=? AND rowid>? ORDER BY rowid LIMIT 400')
      .all(stream.capabilityId, stream.streamId, this.#cursorRow(state)).map(row => ({ id: row.id, ...JSON.parse(row.body), forgotten: Boolean(row.forgotten) }));
    // Nothing to read: forgotten, older than the backfill bound, or not a line of this dialogue.
    const silent = row => row.forgotten || row.at < since || !['user', 'assistant'].includes(row.role) || !row.text;
    const leading = before => { const end = rows.findIndex(row => !(row.at < before)); return rows.slice(0, end < 0 ? rows.length : end); };
    // The window starts at a run's stored timestamp, taken after that run's own message was observed
    // and before its reply was: the lines before it end with the previous run's reply. A trailing line
    // of the person is the first replayed run's (or one never answered) and stays for a later batch.
    const rolledOut = rollout === undefined ? [] : leading(rollout);
    while (rolledOut.length && rolledOut.at(-1).role === 'user') rolledOut.pop();
    return { silent, leading, rolledOut };
  }
  /** The next batch of one conversation, or null: the leading observations after the cursor that are
   * out of the replay window (`rollout`) or, in the nightly hours, from before today. */
  #batch(stream, state, since, now) {
    const { silent, leading, rolledOut } = this.#after(stream, state, since);
    let trigger = 'rollout', taken = rolledOut;
    if (!taken.some(row => !silent(row))) {
      const hour = beijingHour(now), old = hour >= CONSOLIDATION.nightlyFromHour && hour < CONSOLIDATION.nightlyToHour ? leading(beijingMidnight(now)) : [], spoken = old.filter(row => !silent(row));
      if (spoken.length >= CONSOLIDATION.nightlyObservations || spoken.some(row => row.at < now - CONSOLIDATION.nightlyStaleDays * DAY)) { trigger = 'nightly'; taken = old; }
    }
    if (!taken.length) return null;
    const batch = []; let chars = 0, shown = 0;
    for (const row of taken) {
      if (silent(row)) { batch.push({ id: row.id }); continue; }
      const cut = row.text.length > CONSOLIDATION.observationChars, text = cut ? row.text.slice(0, CONSOLIDATION.observationChars - CUT.length) + CUT : row.text;
      const size = rowChars(text) + (stream.group ? GROUP_SPEAKER_CHARS : 0);
      if (shown && (chars + size > CONSOLIDATION.batchChars || shown >= CONSOLIDATION.batchObservations)) break;
      chars += size; shown++;
      batch.push({ id: row.id, ref: 'o' + shown, role: row.role, at: row.at, text, actorId: row.actorId, ...(cut ? { cut } : {}) });
    }
    return { trigger, batch };
  }
  /** The conversation the next batch comes from, with that batch (`found`), or only the `reason` there is none.
   * A batch nobody spoke in (forgotten, too old, only her side) moves the cursor in `own` without a model call. */
  #pick(e, own, now) {
    let reason = 'idle';
    // In the night hours one of the day's batches is kept for the diary of the day that just ended (diary.js), and
    // one for her reflection on it (reflection.js), each until it is done.
    const perDay = CONSOLIDATION.perDay - (beijingHour(now) < CONSOLIDATION.nightlyToHour ? [own.diary, own.reflection].filter(done => !((done?.lastDay ?? '') >= beijingDay(now - DAY))).length : 0);
    // Private conversations first, whatever they have used today: a tight day's batches go to them before any group.
    const streams = this.#streams(e.id).map(stream => ({ stream, key: streamKey(stream.capabilityId, stream.streamId) }))
      .sort((a, b) => Boolean(a.stream.group) - Boolean(b.stream.group) || (own.streams[a.key]?.calls ?? 0) - (own.streams[b.key]?.calls ?? 0));
    for (const { stream, key } of streams) {
      const state = own.streams[key] ||= { calls: 0 };
      let found = this.#batch(stream, state, own.since, now);
      for (let guard = 0; found && !found.batch.some(row => row.role === 'user') && guard < 8; guard++) {
        state.lastObservationId = found.batch.at(-1).id;
        found = this.#batch(stream, state, own.since, now);
      }
      if (!found || !found.batch.some(row => row.role === 'user')) continue;
      if (own.calls >= perDay || state.calls >= CONSOLIDATION.perStreamPerDay && found.trigger !== 'rollout') { reason = 'budget'; continue; }
      return { stream, key, state, found };
    }
    return { reason };
  }
  /** What a batch offers of this person's items for maintenance by id: their active facts (pinned first, newest
   * first, at most ITEMS.facts, within ITEMS.factChars as serialized rows; one that does not fit is left out and the
   * rest still tried) and their open intents (newest first, within ITEMS.intentChars), each with a short ref (f…, i…).
   * `refs` maps the refs back (kept in the task row); `left` counts what was left out (null when nothing was). */
  #offeredItems(e, personId, now) {
    const refs = {}, factIds = new Set(), intentIds = new Set(), fit = (rows, budget, shape) => { const kept = []; let used = 0; for (const row of rows) { const size = JSON.stringify(shape(row, 'x00')).length + 1; if (used + size > budget) continue; used += size; kept.push(row); } return kept; };
    const factRows = this.store.db.prepare("SELECT id,body FROM memory_items WHERE entity_id=? AND collection='facts' AND person_id=? AND status='active' ORDER BY pinned DESC,revision DESC,id LIMIT ?").all(e.id, personId, ITEMS.facts).map(row => ({ id: row.id, body: JSON.parse(row.body) }));
    const factShape = (row, ref) => ({ id: ref, key: String(row.body.key ?? ''), value: String(row.body.value ?? ''), ...(row.body.faded ? { faded: true } : {}), ...(this.store.heard(row.body) ? { heard: true } : {}) });
    const facts = fit(factRows, ITEMS.factChars, factShape).map((row, index) => { const ref = 'f' + (index + 1); refs[ref] = row.id; factIds.add(row.id); return factShape(row, ref); });
    // (One set for a card or a file of theirs is not offered: nothing in it came from their words, policies.js review.)
    const intentRows = this.store.db.prepare(`SELECT m.id,m.body FROM memory_items m WHERE m.entity_id=? AND m.person_id=? AND m.collection='notes' AND m.kind='intent' AND m.status='active' AND ${OPEN_INTENT_SQL} ORDER BY m.revision DESC,m.id`).all(e.id, personId, now).map(row => ({ id: row.id, body: JSON.parse(row.body) })).filter(row => row.body.evidence?.attachment !== true);
    const intentShape = (row, ref) => ({ id: ref, text: String(row.body.text ?? ''), ...(row.body.dueDate ? { due: row.body.dueDate } : {}), ...(this.store.heard(row.body) ? { heard: true } : {}) });
    const intents = fit(intentRows, ITEMS.intentChars, intentShape).map((row, index) => { const ref = 'i' + (index + 1); refs[ref] = row.id; intentIds.add(row.id); return intentShape(row, ref); });
    const total = this.store.db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE entity_id=? AND collection='facts' AND person_id=? AND status='active'").get(e.id, personId).n;
    const left = { facts: total - facts.length, intents: intentRows.length - intents.length };
    return { facts, intents, refs, factIds, intentIds, left: left.facts || left.intents ? left : null };
  }
  /** context(): how many lines of a conversation have left its replay window (before `windowFromAt`) and are not
   * consolidated yet (at most the 400 rows read after its cursor). Read-only. */
  windowGap(entityId, capabilityId, streamId, windowFromAt) {
    const own = this.consolidationState()[entityId], since = own?.since ?? this.now() - CONSOLIDATION.backfillDays * DAY;
    const { silent, rolledOut } = this.#after({ capabilityId, streamId }, own?.streams?.[streamKey(capabilityId, streamId)], since, windowFromAt);
    return rolledOut.filter(row => !silent(row)).length;
  }
  /** The persona in force as a request of the memory worker carries it (no per-person call name or stage). */
  nightPersona(e) {
    const text = renderPersona({ ...JSON.parse(e.persona), userCallName: '你', relationshipStage: 'new' }), kept = text.slice(0, CONSOLIDATION.personaChars);
    if (kept.length < text.length) this.ceilingHit('consolidation.persona', { chars: text.length, kept: kept.length });
    return kept;
  }
  // For the diary (diary.js): it keeps its marker in this same state and spends the same daily batches.
  /** This entity's part of `all` (a `consolidationState()`), with the daily counters of today. */
  consolidationOwn(all, entityId, now) { return this.#today(all, entityId, now); }
  saveConsolidationState(all) { this.#save(all); }
  /** Would `consolidationNext` hand out a batch now? Read-only. */
  consolidationWaiting(entityId, now = this.now()) {
    const e = this.entity(entityId);
    return Boolean(this.#pick(e, structuredClone(this.#today(this.consolidationState(), e.id, now)), now).found);
  }
  /** Maintenance credential only. Picks the conversation itself; the caller cannot name one. */
  consolidationNext(entityId, input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const e = this.entity(entityId), world = this.worldStatus(), now = this.now();
      if (world.paused) return { entityId: e.id, task: null, reason: 'paused' };
      const all = this.consolidationState(), stored = JSON.stringify(all), own = this.#today(all, e.id, now);
      let task = null;
      const { stream, key, state, found, reason } = this.#pick(e, own, now);
      if (found) {
        const shown = found.batch.filter(row => row.ref), epoch = this.streamEpoch(e, stream.capabilityId, stream.streamId), base = state.lastObservationId ?? null, ids = found.batch.map(row => row.id);
        // Maintenance by id: a private batch carries this person's items by short ref (`items`,
        // mapped back in the task row, never handed out) and their portrait. A group's scope key owns no fact, no
        // intent and no portrait, so a group batch carries none of it and both lists below are empty.
        const byId = !stream.group;
        const offered = byId ? this.#offeredItems(e, stream.personId, now) : { facts: [], intents: [], refs: {}, factIds: new Set(), intentIds: new Set(), left: null };
        const portrait = byId ? this.portraitForConsolidation?.(e.id, stream.personId) ?? null : null;
        const maintained = byId ? { items: offered.refs, portrait: portrait && { currentId: portrait.currentId, refs: portrait.refs, ...(portrait.relations?.length ? { relations: portrait.relationRefs } : {}) } } : {};
        // (What it offers is part of the batch: the same lines with other items are another batch.)
        const taskId = sha256(canonical({ entityId: e.id, capabilityId: stream.capabilityId, streamId: stream.streamId, base, ids, epoch, worldRevision: world.revision, ...maintained }));
        // A group batch: who said each line, as the member's kept card and its label in this group. No account, no person.
        const speaker = row => {
          const label = opaqueMember(stream.capabilityId, stream.streamId, row.actorId);
          const name = this.store.db.prepare('SELECT name FROM group_members WHERE capability_id=? AND stream_id=? AND actor_id=?').get(stream.capabilityId, stream.streamId, row.actorId)?.name;
          return { label, text: `${name || '群友'}〔${label}〕` };
        };
        const speakers = stream.group ? new Map(shown.filter(row => row.role === 'user').map(row => [row.id, speaker(row)])) : null;
        this.store.db.prepare('INSERT OR IGNORE INTO maintenance_tasks(id,entity_id,epoch,cursor,world_revision,mode,source_ids) VALUES(?,?,?,?,?,?,?)').run(taskId, e.id, epoch, 0, world.revision, 'consolidation', JSON.stringify({
          capabilityId: stream.capabilityId, streamId: stream.streamId, base, ids, refs: Object.fromEntries(shown.filter(row => !row.omitted).map(row => [row.ref, row.id])),
          // The persona card this batch is written under (its persona sets the tone of `feeling`).
          cardId: this.currentCardId(e.id),
          // A group batch says so, with the member labels its digest may name.
          // (A label written in a line itself, where the bridge named a mentioned member, is one of them too.)
          ...(stream.group ? { group: true, speakers: [...new Set([...[...speakers.values()].map(item => item.label), ...shown.filter(row => !row.omitted).flatMap(row => row.text.match(MEMBER_LABEL) ?? [])])] } : {}),
          ...maintained,
        }));
        // Counted when handed out: a worker that dies after the model call has still spent it.
        own.calls++; state.calls++; state.issued = taskId; own.lastIssuedAt = now;
        // The names of this person's facts (not offered by id), so the same one is written under the same key.
        const facts = this.store.db.prepare("SELECT id,json_extract(body,'$.key') AS key FROM memory_items WHERE entity_id=? AND collection='facts' AND person_id=? AND status='active' ORDER BY revision DESC").all(e.id, stream.personId)
          .filter(row => !offered.factIds.has(row.id)).filter((row, index, rows) => rows.findIndex(other => other.key === row.key) === index).slice(0, 64);
        const knownKeys = []; let keyChars = 0;
        for (const { key: name } of facts) if (typeof name === 'string' && keyChars + name.length + 1 <= 400) { knownKeys.push(name); keyChars += name.length + 1; }
        // Her intents for this person still open, so the same one is not proposed twice (text only, newest first).
        const intents = this.store.db.prepare(`SELECT m.id,json_extract(m.body,'$.text') AS text FROM memory_items m WHERE m.entity_id=? AND m.person_id=? AND m.collection='notes' AND m.kind='intent' AND m.status='active' AND json_extract(m.body,'$.evidence.attachment') IS NULL AND ${OPEN_INTENT_SQL} ORDER BY m.revision DESC`).all(e.id, stream.personId, now)
          .filter(row => !offered.intentIds.has(row.id));
        const knownIntents = []; let intentChars = 0;
        for (const { text: written } of intents) if (typeof written === 'string' && intentChars + written.length + 1 <= 300) { knownIntents.push(written); intentChars += written.length + 1; }
        const last = this.store.db.prepare("SELECT body FROM memory_items WHERE entity_id=? AND person_id=? AND kind='digest' AND status='active' AND json_extract(body,'$.streamId')=? ORDER BY revision DESC LIMIT 1").get(e.id, stream.personId, stream.streamId);
        // What the ceilings cut or left out of this batch (ceilings.js): counts only.
        const cutLines = shown.filter(row => row.cut).length, keysLeft = facts.filter(row => typeof row.key === 'string').length - knownKeys.length, intentsLeft = intents.filter(row => typeof row.text === 'string').length - knownIntents.length;
        if (cutLines) this.ceilingHit('consolidation.input_line', { lines: cutLines, max: CONSOLIDATION.observationChars });
        if (keysLeft) this.ceilingHit('consolidation.known_keys', { left: keysLeft, kept: knownKeys.length });
        if (intentsLeft) this.ceilingHit('consolidation.known_intents', { left: intentsLeft, kept: knownIntents.length });
        if (offered.left) this.ceilingHit('consolidation.items', offered.left);
        task = {
          taskId, trigger: found.trigger,
          // A group digest has no feeling of hers, so its batch carries no persona.
          ...(stream.group ? { scope: { kind: 'group' }, personaText: '' } : { personaText: this.nightPersona(e) }),
          knownKeys, knownIntents, lastDigest: last ? String(JSON.parse(last.body).summary ?? '').slice(0, CONSOLIDATION.summaryChars) : '',
          // Short refs only: f… facts, i… intents, p… portrait sentences, r… this person's relations (relations.js, as
          // portrait material only). No portrait and no relation while the owner has the portrait locked.
          ...(byId ? { items: { facts: offered.facts, intents: offered.intents }, ...(portrait ? { portrait: portrait.rows, ...(portrait.relations?.length ? { relations: portrait.relations } : {}) } : {}) } : {}),
          // Short refs and Beijing minutes only: no observation, stream or person ID leaves Authority here.
          observations: shown.map(row => ({ ref: row.ref, role: row.role, time: beijingMinute(row.at), text: row.text, ...(speakers?.has(row.id) ? { speaker: speakers.get(row.id).text } : {}) })),
        };
      }
      // An idle tick writes nothing.
      if (JSON.stringify(all) !== stored) this.#save(all);
      return task ? { entityId: e.id, task } : { entityId: e.id, task: null, reason };
    });
  }
  /** Maintenance credential only. `outcome`: 'ok' with the model's answer, 'invalid' (unusable answer)
   * or 'deferred' (the gateway's daily spend cap refused the call: the reservation is returned). */
  consolidationCommit(entityId, input) {
    closed(input, ['taskId', 'outcome', 'digest', 'facts', 'intents', 'ops', 'portrait'], ['taskId', 'outcome']);
    identifier(input.taskId);
    enumeration(input.outcome, ['ok', 'invalid', 'deferred']);
    const encoding = sha256(canonical(input));
    return this.store.transaction(() => {
      const e = this.entity(entityId), world = this.worldStatus(), now = this.now();
      const done = this.store.db.prepare("SELECT diary_id,canonical FROM diary_receipts WHERE task_id=? AND kind='consolidation'").get(input.taskId);
      if (done) {
        if (done.canonical !== encoding) fail('CONFLICT', 'Consolidation retry changed content', 409);
        return { status: 'committed', digestId: done.diary_id || null, replayed: true };
      }
      const row = this.store.db.prepare("SELECT * FROM maintenance_tasks WHERE id=? AND entity_id=? AND mode='consolidation'").get(input.taskId, e.id);
      if (!row || world.paused || row.world_revision !== world.revision) fail('CONFLICT', 'Consolidation batch is no longer current', 409);
      const task = JSON.parse(row.source_ids), key = streamKey(task.capabilityId, task.streamId);
      // The conversation must still be what the batch was cut from: a person's private one, or a group that is still enabled.
      const stream = task.group ? (groupScope(this.store, task.capabilityId, task.streamId) && this.store.db.prepare("SELECT person_id AS personId FROM streams WHERE capability_id=? AND stream_id=? AND entity_id=? AND audience='shared'").get(task.capabilityId, task.streamId, e.id)) || undefined
        : this.store.db.prepare("SELECT person_id AS personId FROM streams WHERE capability_id=? AND stream_id=? AND entity_id=? AND audience='private' AND person_id<>?").get(task.capabilityId, task.streamId, e.id, SELF_PERSON);
      const all = this.consolidationState(), own = this.#today(all, e.id, now), state = own.streams[key];
      if (!stream || !state || (state.lastObservationId ?? null) !== task.base || row.epoch !== this.streamEpoch(e, task.capabilityId, task.streamId)) fail('CONFLICT', 'Consolidation batch is no longer current', 409);
      const label = { stream: opaqueStream(task.capabilityId, task.streamId), person: opaquePerson(stream.personId) };
      const advance = () => {
        state.lastObservationId = task.ids.at(-1); state.invalid = 0; delete state.issued;
        this.store.db.prepare("DELETE FROM maintenance_tasks WHERE entity_id=? AND mode='consolidation' AND json_extract(source_ids,'$.capabilityId')=? AND json_extract(source_ids,'$.streamId')=?").run(e.id, task.capabilityId, task.streamId);
      };
      // A group batch yields a digest and nothing else: whatever facts or intents the answer carries are dropped
      // (counted in the audit), her feeling is not kept, and a digest that names a member label the batch did not
      // contain is an unusable answer.
      const groupDropped = task.group ? { facts: Array.isArray(input.facts) ? input.facts.length : 0, intents: Array.isArray(input.intents) ? input.intents.length : 0 } : null;
      let answer = input.outcome === 'ok' ? validAnswer(task.group ? { digest: input.digest, facts: [], intents: [] } : input) : null;
      // A group batch offers no items: operations in its answer are dropped.
      const opsDropped = answer && task.group && (input.ops?.length || input.portrait?.length) ? { ops: input.ops?.length ?? 0, portrait: input.portrait?.length ?? 0 } : null;
      if (answer && task.group) answer = (answer.summary.match(MEMBER_LABEL) ?? []).every(label => task.speakers.includes(label)) ? { ...answer, feeling: '' } : null;
      if (input.outcome === 'deferred') {
        // Only the batch that is out: a repeated report returns nothing twice.
        if (state.issued === input.taskId) { own.calls = Math.max(0, own.calls - 1); state.calls = Math.max(0, state.calls - 1); delete state.issued; }
        own.deferredAt = now;
        this.#save(all);
        return { status: 'deferred' };
      }
      if (!answer) {
        if (state.issued === input.taskId) { state.invalid = (state.invalid ?? 0) + 1; delete state.issued; }
        const skipped = state.invalid >= CONSOLIDATION.maxInvalid;
        if (skipped) {
          advance(); state.skipped = (state.skipped ?? 0) + 1;
          this.store.audit({ type: 'consolidation.skipped', entityId: e.id, ...label, observations: task.ids.length, reason: 'invalid_output', revision: this.store.nextRevision(), at: now });
        }
        this.#save(all);
        return { status: skipped ? 'skipped' : 'invalid' };
      }
      const shown = Object.values(task.refs).map(id => this.store.db.prepare('SELECT id,body,forgotten FROM observations WHERE id=?').get(id)).filter(source => source && !source.forgotten).map(source => ({ id: source.id, at: JSON.parse(source.body).at }));
      // What people told a group about reaching them is not kept: the numbers go, the rest of the digest stays.
      const contacts = task.group ? withoutContacts(answer.summary) : null;
      if (contacts?.count) answer = { ...answer, summary: contacts.text };
      const written = `${answer.summary}\n${answer.feeling}`;
      // A group's digest is read by its other members: an ID or card number or a secret refuses it whole.
      const digestRejected = NOTE_DELIMITER.test(written) || task.group && idOrCardNumber(written) ? 'unsafe_text' : task.group && SECRET.test(written) ? 'sensitive' : !shown.length ? 'sources_forgotten' : null;
      const revision = this.store.nextRevision();
      let digestId = null;
      if (!digestRejected) {
        digestId = randomUUID();
        const toAt = Math.max(...shown.map(source => source.at));
        // No `evidence`: a digest is a paraphrase. Its sources are `derivedFrom` (forgetting one of them removes
        // the digest, see forgetPreview); it never joins the evidence closure and is never evidence itself.
        const aliases = task.group ? [] : keptAliases(answer.aliases);
        this.store.insertMemory(e.id, 'experiences', {
          id: digestId, personId: stream.personId, visibility: 'private', kind: 'digest', via: 'consolidation',
          // Her feeling is subjective: it carries the card it was written under and is read back to that card only.
          summary: answer.summary, ...(answer.feeling ? { feeling: answer.feeling, cardId: task.cardId ?? this.currentCardId(e.id) } : {}),
          derivedFrom: shown.map(source => source.id), fromAt: Math.min(...shown.map(source => source.at)), toAt, eventAt: toAt,
          capabilityId: task.capabilityId, streamId: task.streamId, taskId: input.taskId, ...(task.group ? { scope: { kind: 'group' }, speakers: task.speakers } : { scope: { kind: 'person' } }), revision, at: now,
        }, world.worldNow, aliases.length ? { aliases } : {});
        state.digests = (state.digests ?? 0) + 1;
      }
      // Facts go through the ordinary inbox and review(): the cited observation must be this person's own words;
      // a quote that is not word for word is stored marked (evidence.quoteVerbatim false).
      const policy = this.store.db.prepare('SELECT policy FROM capabilities WHERE id=?').get(task.capabilityId).policy, proposals = [], dropped = [];
      if (groupDropped && (groupDropped.facts || groupDropped.intents)) dropped.push({ reason: 'group_scope', ...groupDropped });
      if (opsDropped) dropped.push({ reason: 'not_by_id', ...opsDropped });
      // Maintenance by id: the operations on the items this batch offered, one by one, then the portrait's.
      const maintained = !task.group ? this.#applyOps(e, task, stream, input.taskId, answer.ops, policy, world, now) : null;
      if (maintained) dropped.push(...maintained.dropped);
      const portrait = !task.group && answer.portrait.length ? this.portraitFromConsolidation?.({ entityId: e.id, personId: stream.personId, offered: task.portrait ?? null, ops: answer.portrait, refs: { ...task.items, ...maintained.replaced }, digestId, taskId: input.taskId, worldAt: world.worldNow, now }) ?? null : null;
      answer.facts.forEach((fact, index) => {
        const observationId = task.refs[fact.ref];
        if (!observationId) { dropped.push({ index, reason: 'ref_unavailable' }); return; }
        // Its alias words ride in the proposal (only consolidation's: a channel's proposal cannot carry them) and become
        // tokens of the fact if review() accepts it.
        const aliases = keptAliases(fact.aliases);
        const proposal = { proposalId: `${BACKGROUND_PROPOSAL}${input.taskId.slice(0, 24)}:${index}`, observationId, type: 'fact.report', payload: { key: fact.key, value: fact.value, quote: fact.quote, ...(aliases.length ? { aliases } : {}) } };
        this.store.db.prepare('INSERT INTO inbox(capability_id,proposal_id,observation_id,canonical,body,policy,status,receipt,entity_id) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(task.capabilityId, proposal.proposalId, observationId, canonical(proposal), JSON.stringify(proposal), policy, 'pending', JSON.stringify({ proposalId: proposal.proposalId, status: 'pending', policy }), e.id);
        proposals.push(proposal.proposalId);
      });
      // Intents she wants to remember for this person: the same inbox and review() as one proposed in the chat
      // (this person's own words as the source, at most 5 unsettled for them).
      answer.intents.forEach((intent, index) => {
        const observationId = task.refs[intent.ref];
        if (!observationId) { dropped.push({ intent: index, reason: 'ref_unavailable' }); return; }
        const proposal = { proposalId: `${BACKGROUND_PROPOSAL}${input.taskId.slice(0, 24)}:i${index}`, observationId, type: 'intent.note', payload: { text: intent.text, quote: intent.quote, ...(intent.due ? { due: intent.due } : {}) } };
        this.store.db.prepare('INSERT INTO inbox(capability_id,proposal_id,observation_id,canonical,body,policy,status,receipt,entity_id) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(task.capabilityId, proposal.proposalId, observationId, canonical(proposal), JSON.stringify(proposal), policy, 'pending', JSON.stringify({ proposalId: proposal.proposalId, status: 'pending', policy }), e.id);
        proposals.push(proposal.proposalId);
      });
      advance(); state.lastAt = now; own.lastCommittedAt = now; delete own.deferredAt;
      this.store.db.prepare('INSERT INTO diary_receipts(task_id,kind,diary_id,canonical) VALUES(?,?,?,?)').run(input.taskId, 'consolidation', digestId ?? '', encoding);
      // IDs, labels and counts only: no dialogue, digest or fact text.
      const upkeep = { ...(maintained ? { ops: maintained.counts } : {}), ...(portrait ? { portrait } : {}) };
      this.store.audit({ type: 'consolidation.committed', entityId: e.id, ...label, observations: task.ids.length, digestId, ...(digestRejected ? { digestRejected } : {}), ...(contacts?.count ? { contactsLeftOut: contacts.count } : {}), proposals, dropped, ...upkeep, revision, at: now });
      this.#save(all);
      return { status: 'committed', digestId, ...(digestRejected ? { digestRejected } : {}), proposals, dropped, ...upkeep };
    });
  }
  /** The source an operation cites: the observation `ref` names in this batch, held to the same review() as a fact a
   * batch proposes (this person's own words in their private conversation from a confirmed account, not an attachment other than a voice's transcript except for a timed intent,
   * or a screen line read below the confidence floor, no note delimiter in `payload`). `{evidence}` (without
   * a quote when none was given), or `{reason}`. `timed`: about a timed intent. */
  #ownWords(task, ref, personId, policy, payload, timed = false) {
    const observationId = task.refs[ref];
    if (!observationId) return { reason: 'ref_unavailable' };
    const row = this.store.db.prepare('SELECT id,body,forgotten FROM observations WHERE id=?').get(observationId);
    if (!row || row.forgotten) return { reason: 'source_forgotten' };
    const observation = { ...JSON.parse(row.body), id: row.id }, identity = resolveIdentity(this.store, task.capabilityId, observation);
    if (identity.stream?.personId !== personId) return { reason: 'source_person_mismatch' };
    const decision = review({ policy, proposal: { type: 'fact.report', payload: { ...payload, quote: payload.quote ?? '' } }, observation, identity, state: timed ? { timed } : {} });
    if (decision.status !== 'accepted') return { reason: decision.reason };
    const { quote: _quote, quoteVerbatim: _verbatim, ...unquoted } = decision.effects[0].evidence;
    return { evidence: payload.quote === undefined ? unquoted : decision.effects[0].evidence };
  }
  /** Maintenance by id: applies a batch's operations in order. Each names items the batch offered (by short ref) that
   * must still be this person's, private and active (an intent: still open); a refused one is dropped alone with its
   * reason code. `confirm` adds a source (memory_sources) and writes no row; `update` and `merge` write one new row,
   * supersede the old ones and carry all their sources over; `fade` marks a fact faded (still recalled and searched,
   * ranked lower by association); `settle` closes an intent. A pinned fact is never updated, merged or faded.
   * Returns the counts, the refused ones, and `replaced` (the short ref of a superseded fact -> the row that replaced
   * it, for the portrait's citations). `origin`: who wrote a new row (`via`, and its proposal ID by the op's index);
   * `cite`: a fade and a merge too must name this person's words (`ref`), held to the same review (the conversation's
   * `remember`, memoryMaintain). */
  #applyOps(e, task, stream, taskId, ops, policy, world, now, { origin = { via: 'consolidation', proposalId: index => `${BACKGROUND_PROPOSAL}${taskId.slice(0, 24)}:u${index}` }, cite = false } = {}) {
    const db = this.store.db, counts = Object.fromEntries(OPS.map(name => [name, 0])), dropped = [], replaced = {};
    const item = (ref, collection) => {
      const id = task.items?.[ref];
      if (!id) return { reason: 'unknown_id' };
      const row = db.prepare('SELECT * FROM memory_items WHERE id=? AND entity_id=?').get(id, e.id);
      if (!row || row.person_id !== stream.personId || row.visibility !== 'private' || (collection === 'facts' ? row.collection !== 'facts' : row.collection !== 'notes' || row.kind !== 'intent')) return { reason: 'not_visible' };
      if (row.status !== 'active') return { reason: 'not_active' };
      const body = JSON.parse(row.body);
      if (collection === 'intents' && intentState(body, now) !== 'open') return { reason: 'not_open' };
      return { row, body };
    };
    // Said again: one more source, no new row; a faded item is no longer faded.
    const confirm = (found, observationId) => {
      if (db.prepare('SELECT 1 FROM memory_sources WHERE memory_id=? AND observation_id=?').get(found.row.id, observationId)) return 'already_source';
      db.prepare('INSERT INTO memory_sources(memory_id,observation_id) VALUES(?,?)').run(found.row.id, observationId);
      // Its text now also rests on this message: every part of it is said here too (memory.js valueFrom).
      const { faded: _faded, fadedAt: _at, ...body } = found.body;
      db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify({ ...body, valueFrom: valueFrom(found.body).map(part => [...new Set([...part, observationId])]) }), this.store.nextRevision(), found.row.id);
      counts.confirm++;
      return null;
    };
    const write = (index, fields, olds, importance, aliases) => {
      const id = randomUUID();
      for (const old of olds) {
        db.prepare("UPDATE memory_items SET status='superseded',superseded_by=? WHERE id=?").run(id, old.row.id);
        db.prepare('DELETE FROM memory_tokens WHERE memory_id=?').run(old.row.id);
      }
      this.store.insertMemory(e.id, 'facts', {
        personId: stream.personId, visibility: 'private', policy, attribution: 'reported', ...fields, id, capabilityId: task.capabilityId,
        proposalId: origin.proposalId(index), via: origin.via, previousIds: olds.map(old => old.row.id), revision: this.store.nextRevision(), at: now,
      }, world.worldNow, { importance, ...(aliases.length ? { aliases } : {}) });
      for (const old of olds) db.prepare('INSERT OR IGNORE INTO memory_sources(memory_id,observation_id) SELECT ?,observation_id FROM memory_sources WHERE memory_id=?').run(id, old.row.id);
      for (const [ref, mapped] of Object.entries(task.items)) if (olds.some(old => old.row.id === mapped)) replaced[ref] = id;
    };
    ops.forEach((op, index) => {
      const refuse = reason => { dropped.push({ op: index, kind: op.op, reason }); };
      if (op.op === 'merge') {
        const found = op.ids.map(ref => item(ref, 'facts')), bad = found.find(entry => entry.reason);
        if (bad) return refuse(bad.reason);
        if (found.some(entry => entry.row.pinned)) return refuse('pinned');
        const newest = found.reduce((a, b) => b.row.revision > a.row.revision ? b : a), key = (op.key ?? String(newest.body.key ?? '')).trim(), value = op.value.trim();
        let evidence = newest.body.evidence, cited = [];
        if (cite && op.ref === undefined) return refuse('ref_unavailable');
        if (op.ref !== undefined) {
          const words = this.#ownWords(task, op.ref, stream.personId, policy, { key, value, ...(op.quote !== undefined ? { quote: op.quote } : {}) });
          if (words.reason) return refuse(words.reason);
          evidence = words.evidence; cited = [words.evidence.observationId];
        } else if (NOTE_DELIMITER.test(`${key}\n${value}`)) return refuse('unsafe_text');
        // Its text rests on everything the merged ones rested on (a forget of any of it takes the text, memory.js).
        const parts = [...found.flatMap(entry => valueFrom(entry.body)), ...(cited.length ? [cited] : [])];
        write(index, { key, value, ...(evidence ? { evidence } : {}), valueFrom: parts.filter((part, at) => parts.findIndex(other => JSON.stringify(other) === JSON.stringify(part)) === at) }, found, Math.max(...found.map(entry => entry.row.importance)), keptAliases(op.aliases));
        counts.merge++;
        return;
      }
      const found = item(op.id, op.op === 'settle' || INTENT_REF.test(op.id) ? 'intents' : 'facts');
      if (found.reason) return refuse(found.reason);
      if (op.op === 'confirm' || op.op === 'update') {
        const value = op.op === 'update' ? op.value.trim() : String(found.body.value ?? found.body.text ?? '');
        const words = this.#ownWords(task, op.ref, stream.personId, policy, { key: String(found.body.key ?? ''), value, ...(op.op === 'update' && op.quote !== undefined ? { quote: op.quote } : {}) });
        if (words.reason) return refuse(words.reason);
        // The same value said again is a confirmation, not a new version.
        if (op.op === 'confirm' || value === found.body.value) { const reason = confirm(found, words.evidence.observationId); return reason ? refuse(reason) : undefined; }
        if (found.row.pinned) return refuse('pinned');
        // Its text rests on this newer message alone.
        write(index, { key: found.body.key, value, evidence: words.evidence, valueFrom: [[words.evidence.observationId]] }, [found], found.row.importance, keptAliases(op.aliases));
        counts.update++;
        return;
      }
      if (op.op === 'fade') {
        if (found.row.pinned) return refuse('pinned');
        if (found.body.faded) return refuse('already_faded');
        if (cite) { const words = this.#ownWords(task, op.ref, stream.personId, policy, { key: String(found.body.key ?? ''), value: String(found.body.value ?? '') }); if (words.reason) return refuse(words.reason); }
        db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify({ ...found.body, faded: true, fadedAt: now }), this.store.nextRevision(), found.row.id);
        counts.fade++;
        return;
      }
      // A new time for an intent (the conversation's `remember` update with `at`; intents.js TIMED): on the person's own
      // words (`ref`), to come, with her choice of `night` when it falls in her night. Its time rests on that newer
      // message and its text on what it rested on: a forget of either takes it (memory.js valueFrom).
      if (op.op === 'retime') {
        const words = this.#ownWords(task, op.ref, stream.personId, policy, { key: '', value: '' }, found.body.timedAt !== undefined);
        if (words.reason) return refuse(words.reason);
        const at = parseAt(op.at), repeat = op.repeat ?? found.body.repeat ?? 'once', night = op.night ?? (op.at === found.body.timedAt ? found.body.night : undefined);
        if (!(at > now)) return refuse('timed_at_passed');
        if (night === undefined && this.timedInNight(at, repeat)) return refuse('timed_at_night');
        if (found.body.timedAt === undefined && this.openTimedCount(e.id, stream.personId) >= TIMED.perPerson) return refuse('timed_limit_reached');
        // The person spoke of it just now: what was counted of a `quiet` one starts over.
        const observationId = words.evidence.observationId, { night: _night, quiet: was, toldAt: _toldAt, failures: _failures, last: _last, ...rest } = found.body, dueDate = atDay(at), quiet = op.quiet ?? was === true;
        db.prepare('INSERT OR IGNORE INTO memory_sources(memory_id,observation_id) VALUES(?,?)').run(found.row.id, observationId);
        const body = { ...rest, timedAt: atText(at), repeat, ...(night ? { night } : {}), ...(quiet ? { quiet: true, toldAt: now } : {}), nextAt: at, dueDate, expiresAt: repeat === 'once' ? intentExpiresAt(dueDate, now) : TIMED.foreverAt, valueFrom: [...valueFrom(found.body), [observationId]] };
        db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify(body), this.store.nextRevision(), found.row.id);
        counts.retime = (counts.retime ?? 0) + 1;
        return;
      }
      // settle. Consolidation never settles a timed one: it goes out at its time and ends there, or the person has her
      // settle it in their chat (`cite`, on their own words).
      if (!cite && found.body.timedAt !== undefined) return refuse('not_maintainable');
      if (cite) { const words = this.#ownWords(task, op.ref, stream.personId, policy, { key: '', value: '' }, found.body.timedAt !== undefined); if (words.reason) return refuse(words.reason); }
      if (!this.settleIntentNow(e.id, found.row.id).settled) return refuse('not_open');
      counts.settle++;
    });
    return { counts, dropped, replaced };
  }
  /** The conversation's `remember` with a target (capabilities/conversation/tools.js): one maintenance operation by id
   * on this person's own items, from inside their private conversation, under the same rules as consolidation's
   * (#applyOps): `confirm` a fact or an open intent, `update` or `fade` a fact, `merge` 2 to ITEMS.mergeIds facts. Each
   * named item must be this person's, private and active (anything else, whoever's it is or whether it exists, is
   * `not_visible`); `observationId` must be a message of this very conversation, and the person's own words there
   * (the same review() as a proposal, for every operation, a fade and a merge included). `{op, target|targets,
   * observationId, value?, key?, quote?, aliases?}` -> `{status:'accepted', id}` (the item that now holds it) or
   * `{status:'rejected', reason}`. The new row of an update or a merge is the conversation's, ranked as one it proposed. */
  memoryMaintain(capabilityId, input) {
    // In a turn of a timed intent there is no message of the person to go by: the request itself is (initiations.js).
    if (input?.requestId !== undefined) return this.timedMaintain(capabilityId, input);
    closed(input, ['streamId', 'op', 'target', 'targets', 'observationId', 'value', 'key', 'quote', 'aliases', 'at', 'repeat', 'night', 'quiet'], ['streamId', 'op', 'observationId']);
    identifier(input.observationId);
    enumeration(input.op, ['confirm', 'update', 'merge', 'fade', 'settle']);
    // `update` with `at` (and optionally `repeat`, `night`, `quiet`): a new time for an intent (intents.js TIMED).
    if (input.at !== undefined && !Number.isFinite(parseAt(input.at))) fail('VALIDATION_ERROR', 'at must be a Beijing time YYYY-MM-DDTHH:MM+08:00');
    if (input.repeat !== undefined) enumeration(input.repeat, TIMED.repeats);
    if (input.night !== undefined) enumeration(input.night, TIMED.nights);
    if (input.quiet !== undefined && typeof input.quiet !== 'boolean') fail('VALIDATION_ERROR', 'quiet must be boolean');
    const policy = this.store.db.prepare('SELECT policy FROM capabilities WHERE id=?').get(capabilityId)?.policy;
    const scope = contextScope(this.store, capabilityId, input.streamId);
    const targets = input.op === 'merge' ? input.targets : [input.target];
    if (input.op === 'merge' ? input.target !== undefined || !Array.isArray(targets) : input.targets !== undefined) fail('VALIDATION_ERROR', 'merge names targets, any other op one target');
    if (!targets.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256)) fail('VALIDATION_ERROR', 'Invalid target');
    return this.store.transaction(() => {
      const e = this.entity(scope.entityId), world = this.worldStatus(), now = this.now();
      const rejected = reason => ({ status: 'rejected', reason });
      if (world.paused) return rejected('world_paused');
      const stream = policy === 'conversation.v1' && scope.audience === 'private' && scope.personId !== SELF_PERSON ? this.store.db.prepare("SELECT person_id AS personId FROM streams WHERE capability_id=? AND stream_id=? AND entity_id=? AND audience='private' AND person_id<>?").get(capabilityId, input.streamId, e.id, SELF_PERSON) : undefined;
      if (!stream) return rejected('private_binding_required');
      const observation = this.store.db.prepare('SELECT capability_id,stream_id,forgotten FROM observations WHERE id=?').get(input.observationId);
      if (!observation || observation.capability_id !== capabilityId || observation.stream_id !== input.streamId || observation.forgotten) return rejected('ref_unavailable');
      // The same short refs consolidation's operations use: f… a fact, i… an intent (by what each row is now), o1 the message.
      const items = {}, refs = targets.map((id, index) => { const row = this.store.db.prepare("SELECT collection,kind FROM memory_items WHERE id=? AND entity_id=?").get(id, e.id), ref = (row?.collection === 'notes' && row.kind === 'intent' ? 'i' : 'f') + (index + 1); items[ref] = id; return ref; });
      const { target: _t, targets: _ts, streamId: _s, observationId: _o, ...fields } = input;
      const retime = input.op === 'update' && input.at !== undefined;
      // What is wrong with the shape is said only of an item she may name; any other id is not one (a message's ref, say).
      const misshapen = reason => rejected(targets.every(id => this.store.db.prepare("SELECT 1 FROM memory_items WHERE id=? AND entity_id=? AND person_id=? AND visibility='private'").get(id, e.id, stream.personId)) ? reason : 'not_visible');
      // A time is only ever given with `update`, and then of an intent and without a value.
      if (retime ? input.value !== undefined || input.key !== undefined || input.quote !== undefined || input.aliases !== undefined || !refs[0].startsWith('i') : ['at', 'repeat', 'night', 'quiet'].some(key => input[key] !== undefined)) return misshapen(refs.some(ref => ref.startsWith('i')) && !retime ? 'not_maintainable' : 'invalid_op');
      const op = retime ? { op: 'retime', id: refs[0], ref: 'o1', at: input.at, ...(input.repeat ? { repeat: input.repeat } : {}), ...(input.night ? { night: input.night } : {}), ...(input.quiet === undefined ? {} : { quiet: input.quiet }) } : { ...fields, ...(input.op === 'merge' ? { ids: refs } : { id: refs[0] }), ref: 'o1' };
      const { ref: _ref, ...shape } = op;
      if (!retime && !validOp(input.op === 'fade' || input.op === 'settle' ? shape : op)) return misshapen(refs.some(ref => ref.startsWith('i')) ? 'not_maintainable' : 'invalid_op');
      const task = { capabilityId, items, refs: { o1: input.observationId } }, taskId = createHash('sha256').update(canonical({ capabilityId, ...input })).digest('hex');
      const { counts, dropped, replaced } = this.#applyOps(e, task, stream, taskId, [op], policy, world, now, { origin: { via: 'conversation', proposalId: () => `conv-op:${taskId.slice(0, 32)}` }, cite: true });
      if (dropped.length) return rejected(dropped[0].reason);
      const id = replaced[refs[0]] ?? items[refs[0]];
      // IDs, labels and the operation only: no text.
      this.store.audit({ type: 'memory.maintained', entityId: e.id, capabilityId, stream: opaqueStream(capabilityId, input.streamId), person: opaquePerson(stream.personId), op: retime ? 'retime' : input.op, targets, id, counts, revision: this.store.get('revision'), at: now });
      // A new time: when it next goes out (ms).
      return { status: 'accepted', id, ...(retime ? { nextAt: JSON.parse(this.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(id).body).nextAt } : {}) };
    });
  }
  /** Operator-only, read-only: counters, per-conversation backlog (opaque labels) and leftovers. No text. */
  consolidationStatus(input = {}) {
    closed(input, ['entityId'], []);
    const e = this.entity(input.entityId), now = this.now(), day = beijingDay(now), own = this.consolidationState()[e.id];
    const today = own?.day === day, since = own?.since ?? now - CONSOLIDATION.backfillDays * DAY;
    const streams = this.#streams(e.id).map(stream => {
      const state = own?.streams[streamKey(stream.capabilityId, stream.streamId)];
      const behind = this.store.db.prepare("SELECT COUNT(*) AS observations,COALESCE(SUM(LENGTH(json_extract(body,'$.text'))),0) AS chars FROM observations WHERE capability_id=? AND stream_id=? AND rowid>? AND forgotten=0 AND json_extract(body,'$.at')>=?")
        .get(stream.capabilityId, stream.streamId, this.#cursorRow(state), since);
      const { silent, rolledOut } = this.#after(stream, state, since);
      // `behind`: everything not consolidated yet, the live window included; `waiting`: what has already left the window.
      return { stream: opaqueStream(stream.capabilityId, stream.streamId), person: opaquePerson(stream.personId), owner: stream.personId === 'person:owner', ...(stream.group ? { group: true } : {}), behind, waiting: rolledOut.filter(row => !silent(row)).length, calls: today ? state?.calls ?? 0 : 0, digests: state?.digests ?? 0, skipped: state?.skipped ?? 0, lastAt: state?.lastAt ?? null };
    });
    const deferredAt = own?.deferredAt ?? null, calls = today ? own.calls : 0;
    const reviewed = type => this.store.db.prepare("SELECT status,json_extract(receipt,'$.reason') AS reason,COUNT(*) AS n FROM inbox WHERE entity_id=? AND proposal_id LIKE 'cons:%' AND json_extract(body,'$.type')=? GROUP BY status,reason").all(e.id, type)
      .reduce((counts, row) => { if (row.status === 'rejected') counts.rejected[row.reason ?? 'unknown'] = row.n; else counts[row.status] = row.n; return counts; }, { accepted: 0, pending: 0, rejected: {} });
    return {
      entityId: e.id, day, timezone: 'Asia/Shanghai', calls, limits: { perDay: CONSOLIDATION.perDay, perStreamPerDay: CONSOLIDATION.perStreamPerDay },
      since, lastIssuedAt: own?.lastIssuedAt ?? null, lastCommittedAt: own?.lastCommittedAt ?? null, deferredAt,
      // Why nothing is being handed out now, if so: the daily spend cap refused a call today and none has gone through since
      // (`deferredAt`), or today's batches are used up.
      paused: deferredAt !== null && beijingDay(deferredAt) === day ? 'spend' : calls >= CONSOLIDATION.perDay ? 'daily' : null,
      streams,
      // Her diary (diary.js): the last Beijing day that is done, when, and how many days were given up. `liveDay`
      // (staging and tests only): today while a `diaryTrigger` of the running day is not used up yet.
      diary: { lastDay: own?.diary?.lastDay ?? null, lastAt: own?.diary?.lastAt ?? null, skipped: own?.diary?.skipped ?? 0, liveDay: own?.diary?.liveDay === day ? day : null },
      // Her nightly reflection (reflection.js): the same four fields.
      // `last`: how the last one that was committed went (counts and reason codes).
      reflection: { lastDay: own?.reflection?.lastDay ?? null, lastAt: own?.reflection?.lastAt ?? null, skipped: own?.reflection?.skipped ?? 0, liveDay: own?.reflection?.liveDay === day ? day : null, last: own?.reflection?.last ?? null },
      // What review() made of the facts and of the intents consolidation extracted, each by its own reason codes.
      extracted: reviewed('fact.report'), extractedIntents: reviewed('intent.note'),
      // Digests that still cover a forgotten observation (an older release forgot it without the cascade).
      staleDigestIds: this.store.db.prepare("SELECT DISTINCT m.id FROM memory_items m,json_each(m.body,'$.derivedFrom') j JOIN observations o ON o.id=j.value WHERE m.entity_id=? AND m.kind='digest' AND o.forgotten=1").all(e.id).map(row => row.id),
    };
  }
  /** Operator-only, read on request: the observations one item was made from (a digest's `derivedFrom`,
   * otherwise its evidence). Private evidence: never part of a listing. */
  memorySources(input) {
    closed(input, ['entityId', 'id'], ['id']);
    identifier(input.id);
    const e = this.entity(input.entityId), row = this.store.db.prepare('SELECT * FROM memory_items WHERE entity_id=? AND id=?').get(e.id, input.id);
    if (!row) fail('NOT_FOUND', 'Memory not found', 404);
    const body = JSON.parse(row.body);
    const ids = Array.isArray(body.derivedFrom) ? body.derivedFrom : this.store.db.prepare('SELECT observation_id FROM memory_sources WHERE memory_id=?').all(row.id).map(source => source.observation_id);
    return {
      entityId: e.id, id: row.id, machine: row.kind === 'digest',
      sources: ids.slice(0, 200).map(id => this.store.db.prepare('SELECT id,body,forgotten FROM observations WHERE id=? AND entity_id=?').get(id, e.id)).filter(Boolean).map(source => {
        const observation = JSON.parse(source.body);
        return { id: source.id, role: observation.role, at: observation.at, text: source.forgotten ? '' : observation.text, forgotten: Boolean(source.forgotten) };
      }),
    };
  }
}

/** The model's answer in bounded form, or null: an answer out of shape is an unusable one, not a protocol error. */
function validAnswer(input) {
  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const { digest, facts = [], intents = [] } = input;
  if (!plain(digest) || Object.keys(digest).some(name => !['summary', 'feeling', 'aliases'].includes(name)) || !bounded(digest.summary, CONSOLIDATION.summaryChars) || !validAliases(digest.aliases)) return null;
  if (digest.feeling !== undefined && (typeof digest.feeling !== 'string' || digest.feeling.length > CONSOLIDATION.feelingChars || digest.feeling.includes('\0'))) return null;
  if (!Array.isArray(facts) || facts.length > CONSOLIDATION.facts) return null;
  for (const fact of facts) {
    if (!plain(fact) || Object.keys(fact).some(name => !['key', 'value', 'quote', 'ref', 'aliases'].includes(name)) || !validAliases(fact.aliases) || !bounded(fact.key, 128) || !bounded(fact.value, 1000) || !bounded(fact.quote, 2000) || typeof fact.ref !== 'string' || !/^o\d{1,3}$/.test(fact.ref)) return null;
  }
  if (!Array.isArray(intents) || intents.length > INTENT.perBatch) return null;
  for (const intent of intents) {
    if (!plain(intent) || Object.keys(intent).some(name => !['text', 'quote', 'ref', 'due'].includes(name)) || !bounded(intent.text, INTENT.chars) || !bounded(intent.quote, 2000) || typeof intent.ref !== 'string' || !/^o\d{1,3}$/.test(intent.ref) || intent.due !== undefined && !validDueDate(intent.due)) return null;
  }
  const { ops = [], portrait = [] } = input;
  if (!Array.isArray(ops) || ops.length > ITEMS.ops || !ops.every(validOp)) return null;
  if (!Array.isArray(portrait) || portrait.length > ITEMS.portraitOps || !portrait.every(validPortraitOp)) return null;
  return { summary: digest.summary.trim(), feeling: (digest.feeling ?? '').trim(), aliases: digest.aliases ?? [], facts, intents, ops, portrait };
}
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const OP_FIELDS = Object.freeze({ confirm: ['op', 'id', 'ref'], update: ['op', 'id', 'value', 'quote', 'ref', 'aliases'], merge: ['op', 'ids', 'key', 'value', 'quote', 'ref', 'aliases'], fade: ['op', 'id'], settle: ['op', 'id'] });
/** One operation in shape (what it names is checked when it is applied): confirm{id,ref} of a fact or an intent,
 * update{id,value,ref,quote?,aliases?} and fade{id} of a fact, merge{ids,value,key?,ref?,quote?,aliases?} of 2 to
 * ITEMS.mergeIds facts, settle{id} of an intent. */
function validOp(op) {
  if (!plainObject(op) || !OPS.includes(op.op) || Object.keys(op).some(name => !OP_FIELDS[op.op].includes(name))) return false;
  const obs = value => typeof value === 'string' && OBS_REF.test(value);
  if (op.op === 'merge') {
    if (!Array.isArray(op.ids) || op.ids.length < 2 || op.ids.length > ITEMS.mergeIds || !op.ids.every(id => typeof id === 'string' && FACT_REF.test(id)) || new Set(op.ids).size !== op.ids.length) return false;
    if (op.key !== undefined && !bounded(op.key, 128) || op.ref !== undefined && !obs(op.ref)) return false;
  } else if (typeof op.id !== 'string' || !(op.op === 'confirm' ? ITEM_REF : op.op === 'settle' ? INTENT_REF : FACT_REF).test(op.id)) return false;
  if (['confirm', 'update'].includes(op.op) && !obs(op.ref)) return false;
  if (['update', 'merge'].includes(op.op) && (!bounded(op.value, 1000) || op.quote !== undefined && !bounded(op.quote, 2000) || !validAliases(op.aliases))) return false;
  return true;
}
/** One portrait operation in shape: update{id,text,from}, add{text,from}, remove{id}; `from` 0 to 8 refs (a sentence
 * without one is refused alone when it is applied, as is one too long). */
function validPortraitOp(op) {
  const fields = { update: ['op', 'id', 'text', 'from'], add: ['op', 'text', 'from'], remove: ['op', 'id'] }[op?.op];
  if (!plainObject(op) || !fields || Object.keys(op).some(name => !fields.includes(name))) return false;
  if (op.op !== 'add' && (typeof op.id !== 'string' || !/^p\d{1,2}$/.test(op.id))) return false;
  return op.op === 'remove' || typeof op.text === 'string' && !op.text.includes('\0') && Array.isArray(op.from) && op.from.length <= 8 && op.from.every(ref => typeof ref === 'string');
}
