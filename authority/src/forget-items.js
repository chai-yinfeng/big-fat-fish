// The forget preview, item by item (operator POST /memory/forget-preview): memory.js `forgetPreview` worked out what a
// forget removes or changes and gives IDs and counts; this lists each of those for the owner, by category: its date,
// its first FORGET_ITEMS.headChars characters, and why it is caught (selected directly, or through which other item).
// Read-only. The sets listed are exactly the preview's sets (and so exactly what `forgetApply`, which works from the
// same preview, removes); only the "why" is worked out here, by a breadth-first walk from the selection over the same
// links the preview follows, kept inside those sets (the first item a thing is reached from is named). Nothing here
// changes what a forget does.
import { SELF_PERSON } from './identity.js';
import { memoryContent } from './context.js';
import { SELF_ITEM_KINDS, SELF_RECORD_KINDS } from './self-items.js';
import { recordOf } from './self-records.js';
import { relationLine } from './relations.js';

export const FORGET_ITEMS = Object.freeze({
  /** Items listed a category (the total is always given); the console shows them a page at a time. */
  perCategory: 200,
  headChars: 40,
  /** Categories in the order the preview shows them. */
  order: Object.freeze(['facts', 'experiences', 'notes', 'appraisals', 'digest', 'self', 'portrait', 'relations', 'diary', 'message', 'mood', 'note', 'activity', 'wake', 'request', 'portraitEdit', 'fewerSources', 'restored']),
});
const head = value => { const chars = [...String(value ?? '').replace(/\s+/g, ' ').trim()]; return chars.length > FORGET_ITEMS.headChars ? chars.slice(0, FORGET_ITEMS.headChars).join('') + '…' : chars.join(''); };
const recordId = item => item.id ?? `${item.wakeId}:${item.at}`;
/** The set of a record of hers (self-records.js) by the kind of its row. */
const RECORD_SET = Object.freeze({ mood: 'mood', essay: 'note', activity: 'act' });
const list = value => Array.isArray(value) ? value : [];

/** `forgetPreview(input)` as it is, plus `groups`: `[{category, total, items: [{id, at, head, why, ...}]}]`, where
 * `why` is `{direct: true}` or `{via: {category, id, head}}` (`via: null` if no link was found, which should not happen). */
export function forgetPreviewItems(domain, input) {
  const preview = domain.forgetPreview(input);
  return { ...preview, groups: forgetGroups(domain, preview) };
}

function forgetGroups(domain, preview) {
  const db = domain.store.db, initiative = preview.initiative ?? {};
  const own = JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='initiative'").get()?.value ?? '{}');
  // Her records are rows (self-records.js): each with its set (`mood`, `note`, `act`).
  const records = db.prepare(`SELECT kind,body FROM memory_items WHERE person_id=? AND collection='notes' AND kind IN (${SELF_RECORD_KINDS.map(() => '?').join(',')})`).all(SELF_PERSON, ...SELF_RECORD_KINDS)
    .map(row => ({ set: RECORD_SET[row.kind], item: recordOf(JSON.parse(row.body)) }));
  const recordSet = new Map(records.map(({ set, item }) => [recordId(item), set]));
  // A record of a release before records had IDs: its old name, which her own items made from it name.
  const legacyOf = new Map(records.filter(({ item }) => typeof item.legacyId === 'string').map(({ item }) => [recordId(item), item.legacyId]));
  const log = JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='initiative.log'").get()?.value ?? '[]');
  const requests = list(JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='initiations'").get()?.value ?? '{}').items);
  const sets = {
    m: new Set(preview.memoryIds), d: new Set(preview.diaryIds), o: new Set(preview.sourceObservationIds),
    mood: new Set(list(initiative.moodIds)), note: new Set(list(initiative.noteIds)), act: new Set(list(initiative.activityIds)),
    w: new Set(list(initiative.wakeIds)), req: new Set(list(initiative.requestIds)), pe: new Set(list(preview.portraits).map(row => row.id)),
    // What stays, changed: memories that keep their other sources (one that also comes back is listed as that), and
    // earlier versions that are current again.
    rs: new Set(list(preview.restored).map(row => row.id)),
  };
  sets.fs = new Set(list(preview.fewerSources).map(row => row.id).filter(id => !sets.rs.has(id)));
  // Everything shown, by node key (`<set>:<id>`): its category, time and text.
  const info = new Map();
  for (const id of sets.m) {
    const row = db.prepare('SELECT collection,kind,person_id,created_world_at,body FROM memory_items WHERE id=?').get(id);
    // A record of hers is listed with her private time, below.
    if (!row || recordSet.has(id)) continue;
    const body = JSON.parse(row.body);
    const category = row.kind === 'digest' ? 'digest' : row.collection === 'portrait' ? 'portrait' : row.person_id === SELF_PERSON && SELF_ITEM_KINDS.includes(row.kind) ? 'self' : row.collection;
    const text = row.collection === 'portrait' ? list(body.sentences).map(sentence => sentence?.text ?? '').join(' ') : row.collection === 'relations' ? relationLine(body) : memoryContent(body);
    info.set(`m:${id}`, { category, id, at: body.toAt ?? body.at ?? body.evidence?.at ?? row.created_world_at, text, ...(row.kind && !['digest', 'portrait', 'relation'].includes(row.kind) ? { kind: row.kind } : {}) });
  }
  for (const id of sets.d) {
    const row = db.prepare('SELECT kind,world_at,body FROM diaries WHERE id=?').get(id);
    if (row) { const body = JSON.parse(row.body); info.set(`d:${id}`, { category: 'diary', id, at: body.at ?? row.world_at, text: body.text ?? '', kind: row.kind }); }
  }
  for (const id of sets.o) {
    const row = db.prepare('SELECT body FROM observations WHERE id=?').get(id);
    if (row) { const body = JSON.parse(row.body); info.set(`o:${id}`, { category: 'message', id, at: body.at ?? null, text: body.text ?? '', ...(body.role ? { role: body.role } : {}) }); }
  }
  const CATEGORY = { mood: 'mood', note: 'note', act: 'activity' };
  for (const { set, item } of records) if (sets[set].has(recordId(item))) info.set(`${set}:${recordId(item)}`, { category: CATEGORY[set], id: recordId(item), at: item.at ?? null, text: set === 'act' ? item.title || item.excerpt || '' : item.text ?? '' });
  const wakes = [...log.filter(entry => entry.type === 'wake' || entry.type === 'work'), ...(own.out ? [own.out] : [])];
  for (const entry of wakes) if (sets.w.has(entry.id) && !info.has(`w:${entry.id}`)) {
    const reasons = list(entry.reach).map(item => item?.reason).filter(reason => typeof reason === 'string');
    info.set(`w:${entry.id}`, { category: 'wake', id: entry.id, at: entry.at ?? entry.issuedAt ?? null, text: reasons.join(' / '), reasons: reasons.length });
  }
  for (const item of requests) if (sets.req.has(item.id)) info.set(`req:${item.id}`, { category: 'request', id: item.id, at: item.createdAt ?? null, text: '' });
  const stays = (set, category, extra) => { for (const row of list(set === 'fs' ? preview.fewerSources : preview.restored)) if (sets[set].has(row.id)) {
    const item = db.prepare('SELECT created_world_at,body FROM memory_items WHERE id=?').get(row.id);
    if (item) { const body = JSON.parse(item.body); info.set(`${set}:${row.id}`, { category, id: row.id, at: body.at ?? body.evidence?.at ?? item.created_world_at, text: memoryContent(body), ...extra(row) }); }
  } };
  // `dropped`: its sources forgotten; `left`: those that stay. A version that comes back: the source counts as well.
  const counts = id => { const row = list(preview.fewerSources).find(entry => entry.id === id); return row ? { dropped: row.dropped, left: row.left } : {}; };
  stays('fs', 'fewerSources', row => ({ dropped: row.dropped, left: row.left }));
  stays('rs', 'restored', row => counts(row.id));
  for (const portrait of list(preview.portraits)) {
    const row = db.prepare('SELECT body FROM memory_items WHERE id=?').get(portrait.id);
    const gone = list(row ? JSON.parse(row.body).sentences : []).filter(sentence => list(sentence?.from).some(id => sets.m.has(id)));
    info.set(`pe:${portrait.id}`, { category: 'portraitEdit', id: portrait.id, at: row ? JSON.parse(row.body).at ?? null : null, text: gone.map(sentence => sentence.text ?? '').join(' '), removed: portrait.removed, left: portrait.left });
  }

  // The links, as memory.js `forgetPreview` and initiations.js `forgetInitiative` follow them, kept inside the sets.
  const selfRows = db.prepare(`SELECT id,body FROM memory_items WHERE person_id=? AND collection='notes' AND kind IN (${SELF_ITEM_KINDS.map(() => '?').join(',')})`).all(SELF_PERSON, ...SELF_ITEM_KINDS).map(row => ({ id: row.id, body: JSON.parse(row.body) }));
  const madeFrom = (field, id) => selfRows.filter(row => list(row.body.derivedFrom?.[field]).includes(id)).map(row => `m:${row.id}`);
  const readers = db.prepare("SELECT d.id AS id,j.value AS readId FROM diaries d,json_each(d.body,'$.readDiaryIds') j").all();
  const shownBy = id => [
    ...wakes.filter(entry => list(entry.shownIds).includes(id)).map(entry => `w:${entry.id}`),
    ...records.filter(({ set, item }) => list(item.shownIds).includes(id) || set === 'act' && item.about === id).map(({ set, item }) => `${set}:${recordId(item)}`),
  ];
  const portraitsCiting = id => list(preview.portraits).filter(portrait => { const row = db.prepare('SELECT body FROM memory_items WHERE id=?').get(portrait.id); return row && list(JSON.parse(row.body).sentences).some(sentence => list(sentence?.from).includes(id)); }).map(portrait => `pe:${portrait.id}`);
  const next = key => {
    const [set, ...rest] = key.split(':'), id = rest.join(':');
    if (set === 'm') return [
      ...db.prepare('SELECT observation_id AS id FROM memory_sources WHERE memory_id=?').all(id).map(row => `o:${row.id}`),
      ...db.prepare('SELECT diary_id AS id FROM diary_sources WHERE memory_id=?').all(id).map(row => `d:${row.id}`),
      ...madeFrom('memories', id), ...selfRows.filter(row => row.body.kind === 'selfdoc' && row.body.previousId === id).map(row => `m:${row.id}`),
      ...shownBy(id), ...portraitsCiting(id),
      // A relation (relations.js) citing it, and the other row of a relation.
      ...db.prepare("SELECT p.id FROM memory_items m JOIN memory_items p ON p.collection='relations' AND json_extract(p.body,'$.pairId')=json_extract(m.body,'$.pairId') WHERE m.collection='relations' AND (m.id=? OR EXISTS (SELECT 1 FROM json_each(m.body,'$.sources') j WHERE j.value=?))").all(id, id).filter(row => row.id !== id).map(row => `m:${row.id}`),
      // The versions a memory that goes had replaced (one of them may go too, and lead on to the ones it replaced).
      ...db.prepare('SELECT id FROM memory_items WHERE superseded_by=?').all(id).flatMap(row => [`m:${row.id}`, `rs:${row.id}`])];
    if (set === 'o') return [
      ...db.prepare('SELECT memory_id AS id FROM memory_sources WHERE observation_id=?').all(id).flatMap(row => [`m:${row.id}`, `fs:${row.id}`]),
      ...db.prepare("SELECT m.id AS id FROM memory_items m,json_each(m.body,'$.derivedFrom') j WHERE m.kind='digest' AND j.value=?").all(id).map(row => `m:${row.id}`)];
    if (set === 'd') return [...madeFrom('diaries', id), ...readers.filter(row => row.readId === id).map(row => `d:${row.id}`), ...shownBy(id)];
    if (set === 'w') return [...records.filter(({ item }) => item.wakeId === id).map(({ set: kind, item }) => `${kind}:${recordId(item)}`), ...requests.filter(item => item.wakeId === id).map(item => `req:${item.id}`)];
    // A record: her own items made from it, and a diary written from it (diary_sources).
    if (set === 'mood' || set === 'note' || set === 'act') return [...madeFrom('initiative', id), ...(legacyOf.has(id) ? madeFrom('initiative', legacyOf.get(id)) : []), ...db.prepare('SELECT diary_id AS id FROM diary_sources WHERE memory_id=?').all(id).map(row => `d:${row.id}`)];
    return [];
  };
  const inSets = key => { const [set, ...rest] = key.split(':'); return sets[set]?.has(rest.join(':')) ?? false; };

  // Breadth first from the selection: each item is named after the first item it is reached from.
  const why = new Map(), depth = new Map(), queue = [];
  for (const id of preview.ids) {
    const key = recordSet.has(id) ? `${recordSet.get(id)}:${id}` : sets.m.has(id) ? `m:${id}` : sets.d.has(id) ? `d:${id}` : `o:${id}`;
    if (!why.has(key)) { why.set(key, { direct: true }); depth.set(key, 0); queue.push(key); }
  }
  for (let index = 0; index < queue.length; index++) {
    const key = queue[index];
    for (const other of next(key)) if (inSets(other) && !why.has(other)) {
      const from = info.get(key);
      why.set(other, { via: from ? { category: from.category, id: from.id, head: head(from.text) } : null }); depth.set(other, depth.get(key) + 1); queue.push(other);
    }
  }
  const groups = new Map(FORGET_ITEMS.order.map(category => [category, []]));
  for (const [key, item] of info) {
    const { text, ...rest } = item;
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push({ ...rest, head: head(text), why: why.get(key) ?? { via: null }, depth: depth.get(key) ?? Infinity });
  }
  return [...groups].filter(([, items]) => items.length).map(([category, items]) => ({
    category, total: items.length,
    items: items.sort((a, b) => a.depth - b.depth || (b.at ?? 0) - (a.at ?? 0)).slice(0, FORGET_ITEMS.perCategory).map(({ depth: _, ...item }) => item),
  }));
}
