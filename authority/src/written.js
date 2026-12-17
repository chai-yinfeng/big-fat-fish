// The owner's read of everything she wrote herself ("她写的东西", operator GET /self/written; not a model or channel
// route): her diaries, the digests consolidation wrote in her voice, her moods and notes, her own items (curiosities,
// wants, views, the self document), what she read or watched on her own, her wake-ups (the reasons she gave for
// reaching out) and the portraits she wrote of people. Read-only: nothing is changed, nothing is cached.
// Newest first, filtered by kind, Beijing day range, a substring and a person (opaque label), paged (`offset`, at most
// WRITTEN.maxLimit a page). Every entry carries its kind, time, ID, full text, the IDs it came from (when it names
// any) and the anomaly rules it hits (anomalies.js, deterministic, no model); `flagged` keeps only the entries with hits.
// People are opaque labels as the people page shows them, never a person ID or an account.
import { SELF_PERSON, closed, enumeration, fail, integer } from './identity.js';
import { DEFAULT_ENTITY_ID } from './store.js';
import { opaquePerson } from './context.js';
import { DIARY } from './diary.js';
import { CONSOLIDATION } from './consolidation.js';
import { WAKE, REACH, ACTIVITY } from './wake.js';
import { SELF_ITEMS, SELF_ITEM_KINDS_SQL, selfItemState } from './self-items.js';
import { PORTRAIT } from './portrait.js';
import { scanText, anomalyRuleList } from './anomalies.js';

const DAY = 86400000, BEIJING = 8 * 3600000;
export const WRITTEN = Object.freeze({
  types: Object.freeze(['diary', 'digest', 'mood', 'note', 'self', 'activity', 'wake', 'portrait']),
  defaultLimit: 50, maxLimit: 100, queryChars: 100,
});
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const beijingDayStart = day => {
  if (typeof day !== 'string' || !DAY_PATTERN.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) fail('VALIDATION_ERROR', 'A day is YYYY-MM-DD');
  return Date.parse(`${day}T00:00:00Z`) - BEIJING;
};
const beijingDayOf = at => Number.isFinite(at) ? new Date(at + BEIJING).toISOString().slice(0, 10) : null;
const ids = list => Array.isArray(list) ? list.filter(id => typeof id === 'string') : [];
const unique = list => [...new Set(list)];
const recordId = item => item.id ?? `${item.wakeId}:${item.at}`;
const person = personId => typeof personId === 'string' && personId !== SELF_PERSON ? { person: opaquePerson(personId), personIsOwner: personId === 'person:owner' } : { person: null, personIsOwner: false };

/** An entry: its `parts` are scanned one by one (each with the length its kind is cut to) and joined into `text`. */
function entry({ type, id, at, parts, sources = [], who = {}, people = [], meta = {} }) {
  const kept = parts.filter(part => typeof part.text === 'string' && part.text);
  const flags = [];
  for (const part of kept) for (const hit of scanText(part.text, part)) if (!flags.some(flag => flag.rule === hit.rule)) flags.push(hit);
  return { type, id, at: Number.isFinite(at) ? at : null, day: beijingDayOf(at), text: kept.map(part => part.text).join('\n'), sources: unique(sources), person: who.person ?? null, personIsOwner: who.personIsOwner ?? false, people, meta, flags };
}

function collect(domain, entityId, types) {
  const db = domain.store.db, out = [], want = type => types.includes(type);
  if (want('diary')) for (const row of db.prepare('SELECT id,kind,status,world_at,body FROM diaries WHERE entity_id=?').all(entityId)) {
    const body = JSON.parse(row.body);
    const sources = [...db.prepare('SELECT memory_id FROM diary_sources WHERE diary_id=?').all(row.id).map(source => source.memory_id), ...ids(body.readDiaryIds)];
    out.push(entry({ type: 'diary', id: row.id, at: body.at ?? row.world_at, parts: [{ text: String(body.text ?? ''), limit: DIARY.textChars }], sources, who: person(body.personId),
      meta: { kind: row.kind, status: row.status, ...(body.day ? { diaryDay: body.day } : {}), ...(body.cardId ? { cardId: body.cardId } : {}) } }));
  }
  if (want('digest')) for (const row of db.prepare("SELECT id,person_id,created_world_at,body FROM memory_items WHERE entity_id=? AND kind='digest'").all(entityId)) {
    const body = JSON.parse(row.body), group = body.scope?.kind === 'group';
    out.push(entry({ type: 'digest', id: row.id, at: body.toAt ?? body.at ?? row.created_world_at, parts: [{ text: String(body.summary ?? ''), limit: CONSOLIDATION.summaryChars }, { text: typeof body.feeling === 'string' ? body.feeling : '', limit: CONSOLIDATION.feelingChars }],
      sources: ids(body.derivedFrom), who: group ? {} : person(row.person_id), meta: { ...(group ? { group: true } : {}), ...(typeof body.feeling === 'string' && body.feeling ? { feeling: true } : {}) } }));
  }
  if (want('self')) for (const row of db.prepare(`SELECT id,kind,status,created_world_at,body FROM memory_items WHERE entity_id=? AND person_id=? AND collection='notes' AND kind IN (${SELF_ITEM_KINDS_SQL})`).all(entityId, SELF_PERSON)) {
    const body = JSON.parse(row.body), from = body.derivedFrom ?? {};
    out.push(entry({ type: 'self', id: row.id, at: body.at ?? row.created_world_at, parts: [{ text: String(body.text ?? ''), limit: SELF_ITEMS[row.kind]?.chars }],
      sources: [...ids(from.diaries), ...ids(from.memories), ...ids(from.initiative), ...(typeof body.previousId === 'string' ? [body.previousId] : [])],
      meta: { kind: row.kind, state: row.kind === 'selfdoc' ? row.status : selfItemState(body, domain.now()), ...(body.sourceType ? { sourceType: body.sourceType } : {}), ...(body.taint ? { taint: true } : {}) } }));
  }
  if (want('portrait')) for (const row of db.prepare("SELECT id,person_id,status,created_world_at,body FROM memory_items WHERE entity_id=? AND collection='portrait'").all(entityId)) {
    const body = JSON.parse(row.body), sentences = Array.isArray(body.sentences) ? body.sentences : [];
    out.push(entry({ type: 'portrait', id: row.id, at: body.at ?? row.created_world_at, parts: sentences.map(sentence => ({ text: String(sentence?.text ?? ''), limit: PORTRAIT.sentenceChars })),
      sources: sentences.flatMap(sentence => ids(sentence?.from)), who: person(row.person_id), meta: { status: row.status, ...(body.day ? { portraitDay: body.day } : {}) } }));
  }
  // Her private time is one record for the world (metadata 'initiative' and 'initiative.log'), not per entity.
  if (entityId === DEFAULT_ENTITY_ID && ['mood', 'note', 'activity', 'wake'].some(want)) {
    const own = JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='initiative'").get()?.value ?? '{}');
    for (const [type, key, limit] of [['mood', 'moods', WAKE.moodChars], ['note', 'notes', WAKE.noteChars]]) if (want(type)) for (const item of own[key] ?? [])
      out.push(entry({ type, id: recordId(item), at: item.at, parts: [{ text: String(item.text ?? ''), limit }], sources: ids(item.shownIds), meta: { ...(item.wakeId ? { wakeId: item.wakeId } : {}), ...(item.cardId ? { cardId: item.cardId } : {}), ...(item.afterRead ? { afterRead: true } : {}) } }));
    // A page or video of hers: the title, and the excerpt (machine-cut outside content, so no truncation rule on it).
    if (want('activity')) for (const item of own.activities ?? [])
      out.push(entry({ type: 'activity', id: item.id, at: item.at, parts: [{ text: String(item.title ?? ''), limit: ACTIVITY.titleChars }, { text: String(item.excerpt ?? ''), truncation: false }],
        sources: [...(typeof item.about === 'string' ? [item.about] : []), ...ids(item.shownIds)], meta: { kind: item.kind, status: item.status, ...(item.host ? { host: item.host } : {}), ...(item.code ? { code: item.code } : {}), ...(item.wakeId ? { wakeId: item.wakeId } : {}) } }));
    // A wake-up or a work time: what she wrote in it of her own is the reasons she gave for reaching out (the person
    // each was for stays a label, outside the text).
    if (want('wake')) for (const item of JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='initiative.log'").get()?.value ?? '[]')) {
      if (item?.type !== 'wake' && item?.type !== 'work') continue;
      const reach = Array.isArray(item.reach) ? item.reach : [];
      out.push(entry({ type: 'wake', id: item.id, at: item.at, parts: reach.map(shown => ({ text: typeof shown?.reason === 'string' ? shown.reason : '', limit: REACH.reasonChars })), sources: ids(item.shownIds),
        people: unique(reach.map(shown => shown?.person).filter(label => typeof label === 'string')),
        meta: { kind: item.type, ...(item.reason ? { reason: item.reason } : {}), ...(item.outcome ? { outcome: item.outcome } : {}), ...(item.ownTime ? { ownTime: true } : {}),
          ...(item.did && typeof item.did === 'object' ? { did: Object.keys(item.did).filter(name => item.did[name]) } : {}), reach: reach.map(shown => ({ person: shown?.person ?? null, check: shown?.check ?? null, ...(shown?.reasonErased ? { erased: true } : {}) })) } }));
    }
  }
  return out;
}

/** Operator only, read-only. `{entityId?, types?, from?, to?, q?, person?, flagged?, offset?, limit?}`: `types` a list
 * of WRITTEN.types; `from`/`to` Beijing days (YYYY-MM-DD, both inclusive); `q` a substring (case and width folded);
 * `person` an opaque label; `flagged` true keeps entries with an anomaly hit only. */
export function writtenView(domain, input = {}) {
  closed(input, ['entityId', 'types', 'from', 'to', 'q', 'person', 'flagged', 'offset', 'limit'], []);
  const e = domain.entity(input.entityId ?? DEFAULT_ENTITY_ID);
  const types = input.types === undefined ? WRITTEN.types : input.types;
  if (!Array.isArray(types) || !types.length || types.length > WRITTEN.types.length) fail('VALIDATION_ERROR', 'Select one or more kinds');
  for (const type of types) enumeration(type, WRITTEN.types);
  const fromAt = input.from === undefined ? -Infinity : beijingDayStart(input.from), toAt = input.to === undefined ? Infinity : beijingDayStart(input.to) + DAY;
  if (input.q !== undefined && (typeof input.q !== 'string' || input.q.length > WRITTEN.queryChars)) fail('VALIDATION_ERROR', 'Invalid search text');
  if (input.person !== undefined && (typeof input.person !== 'string' || !/^p-[0-9a-f]{6}$/.test(input.person))) fail('VALIDATION_ERROR', 'person must be an opaque person label');
  if (input.flagged !== undefined && typeof input.flagged !== 'boolean') fail('VALIDATION_ERROR', 'flagged must be boolean');
  const offset = integer(input.offset ?? 0, 0, 1_000_000), limit = integer(input.limit ?? WRITTEN.defaultLimit, 1, WRITTEN.maxLimit);
  const fold = value => value.normalize('NFKC').toLowerCase(), q = input.q?.trim() ? fold(input.q.trim()) : null;
  const all = collect(domain, e.id, types);
  const matched = all.filter(item => (item.at === null ? input.from === undefined && input.to === undefined : item.at >= fromAt && item.at < toAt)
    && (!q || fold(item.text).includes(q))
    && (!input.person || item.person === input.person || item.people.includes(input.person)))
    .sort((a, b) => (b.at ?? -1) - (a.at ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const shown = input.flagged ? matched.filter(item => item.flags.length) : matched;
  const counts = Object.fromEntries(types.map(type => [type, shown.filter(item => item.type === type).length]));
  return {
    entityId: e.id, total: shown.length, offset, limit, more: offset + limit < shown.length,
    // Of the entries the other filters keep, how many hit a rule (whether or not only those are shown).
    flaggedTotal: matched.filter(item => item.flags.length).length,
    counts, items: shown.slice(offset, offset + limit), types: WRITTEN.types, rules: anomalyRuleList(),
    // Everyone any of the selected kinds names (labels, the owner first), for the person filter.
    people: [...all.reduce((known, item) => {
      if (item.person) known.set(item.person, known.get(item.person) || item.personIsOwner);
      for (const label of item.people) known.set(label, known.get(label) ?? false);
      return known;
    }, new Map())].map(([label, owner]) => ({ label, owner })).sort((a, b) => b.owner - a.owner || (a.label < b.label ? -1 : 1)),
  };
}
