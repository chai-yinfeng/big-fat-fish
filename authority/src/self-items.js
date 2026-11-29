// Her own items ("自有条目", dreaming plan B): what she keeps for herself, about herself and about nobody. A curiosity
// (`wonder`), something she wants to do on her own (`want`), her view of something she read or watched (`view`), and
// the long-lived document of how she sees herself (`selfdoc`, one current version a persona card).
// Stored like any memory (no schema change): a memory_items row, collection 'notes', owned by the reserved person
// `person:self` (who is nobody) and private. The body: `{ id, kind, text, cardId, sourceType, taint, derivedFrom:
// { diaries: [], memories: [], initiative: [] }, at, refreshedAt, refreshCount, lastUsedAt?, expiresAt, state, taskId,
// via: 'reflection' }`; a `selfdoc` also carries `previousId` (the version it replaced) and has no `expiresAt`.
// `derivedFrom` holds internal IDs only (diaries, memory items, her moods and notes): it is what a forget follows
// (memory.js `forgetPreview`) and is never given to a model. Nothing in a body says who said what.
// Who reads them (memory.js `visibility()`): no person's private conversation, no group, no recall. In her own
// conversation a `view` that has not lapsed is retrieved like her other notes; `wonder`, `want` and `selfdoc` are
// in no retrieval at all (they are meant for her briefing only). None can be made public.
// This file is constants and plain functions; it imports nothing, so memory.js may read it.

const DAY = 86400000;
export const SELF_ITEM_KINDS = Object.freeze(['wonder', 'want', 'view', 'selfdoc']);
/** The same list for an SQL `IN (...)`. */
export const SELF_ITEM_KINDS_SQL = SELF_ITEM_KINDS.map(kind => `'${kind}'`).join(',');
/** Where an item's material came from; `video` and `web` are machine notes of outside content. */
export const SELF_SOURCE_TYPES = Object.freeze(['chat', 'diary', 'video', 'web', 'self']);
export const SELF_ITEMS = Object.freeze({
  /** Per kind: the length of its text (characters, `[...text].length`), how long it lives after it was written or
   * last refreshed, and how many a persona card may hold at a time (live ones; for a `want`, unsettled ones). */
  wonder: Object.freeze({ chars: 60, ttlMs: 10 * DAY, max: 8 }),
  want: Object.freeze({ chars: 60, ttlMs: 7 * DAY, max: 5 }),
  view: Object.freeze({ chars: 120, ttlMs: 14 * DAY, max: 12 }),
  /** The self document does not lapse; replaced versions are kept (status 'superseded'), this many a card. */
  selfdoc: Object.freeze({ chars: 400, versions: 20 }),
  /** A lapsed item stays listed for the owner this long, then it is removed. */
  keptMs: 30 * DAY,
  /** Stored importance; they lapse by `expiresAt`, not by the retention half-life. */
  importance: 0.5,
});
/** What an item is at `now`: a `want` is 'open', 'done' or 'expired'; a `wonder` or a `view` 'active' or 'expired'
 * (past its `expiresAt`); a `selfdoc` is always 'active' here (a replaced version is told by the row's status). */
export function selfItemState(entry, now) {
  if (entry?.kind === 'want' && entry.state === 'done') return 'done';
  if (entry?.kind !== 'selfdoc' && Number.isFinite(entry?.expiresAt) && now >= entry.expiresAt) return 'expired';
  return entry?.kind === 'want' ? 'open' : 'active';
}
/** SQL over memory_items `m`: the row is not a `view`, or is one that has not lapsed at the bound time (one `?`: now). */
export const LIVE_VIEW_SQL = "(COALESCE(m.kind,'')<>'view' OR json_extract(m.body,'$.expiresAt')>?)";
