// Spend limits as the owner sees them. The model gateway counts each person's spend under an opaque tag Authority
// makes (engine.js `tagged`): it never knows who a tag is. Authority alone, holding the key, matches today's tags to
// the people it knows. The numbers come from the gateway only when the operator asks (the console's request and its
// token, forwarded as for `/spend`); Authority holds no credential of the gateway and keeps no amount.
// When a bridge meets a limit it reports it (`POST /v1/limits/hit`, its own channel's conversation only): Authority
// keeps one entry for the owner to decide on ("待你决定") and queues one fixed notice to the owner (no amount in it; the
// person named by name and account, see noticeLabel).
// Storage (no schema change): the entries live under the metadata key 'ownerDecisions'.

/** Metadata key of the owner's decisions. */
export const OWNER_DECISIONS_KEY = 'ownerDecisions';
/** Entries kept: the newest, the open ones first. */
export const OWNER_DECISIONS_KEPT = 50;
/** What a bridge may report. `budget_restricted` (the 80% tier) is not reported: no bridge can tell it from the cap
 * itself (group turns and content calls are refused with the same code at either). */
export const LIMIT_KINDS = Object.freeze(['person_share', 'budget_exhausted']);
export const DECISION_STATUSES = Object.freeze(['open', 'granted', 'kept', 'expired']);
/** A person's name as a bridge reports it with `person_share` (QQ: the owner's remark for the friend, else the QQ
 * nickname): at most NAME_REPORTED_CHARS as sent, kept as at most NAME_CHARS once control and format characters are
 * out. It goes only into the owner's notice and the console, never into her context, a trace or an audit line. */
export const NAME_REPORTED_CHARS = 64, NAME_CHARS = 16;
/** Longest label of a notice (the bridges' noticeText takes no longer one). */
export const NOTICE_LABEL_CHARS = 48;
/** A reported name cleaned, or null when nothing is left. */
export function cleanName(value) {
  if (typeof value !== 'string') return null;
  const name = [...value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, NAME_CHARS).join('').trim();
  return name || null;
}
/** How the owner's notice names a person: on QQ the name (if any) and the QQ number, on WeChat the remark code the
 * owner gave the account. Null for an account of another channel (the caller keeps the opaque label). */
export function noticeLabel(capabilityId, account, name) {
  if (typeof account !== 'string' || !account) return null;
  if (capabilityId === 'qq') return name ? `${name}（QQ ${account}）` : `QQ ${account}`;
  if (capabilityId === 'wechat') return `${account}（微信）`;
  return null;
}
const TAG = /^[A-Za-z0-9_-]{22}$/;
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const round = (value, places) => Math.round(value * 10 ** places) / 10 ** places;

/** The gateway's `/spend/people` answer, checked; anything else is null (no numbers rather than wrong ones). */
export function spendView(value) {
  if (!value || typeof value !== 'object' || typeof value.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || !number(value.capYuan) || !(value.capYuan > 0)
    || !number(value.personPercent) || !number(value.totalYuan) || !Array.isArray(value.tags) || value.tags.length > 1024) return null;
  if (value.tags.some(row => !row || typeof row !== 'object' || typeof row.tag !== 'string' || !TAG.test(row.tag) || !number(row.yuan) || !Number.isSafeInteger(row.grants) || row.grants < 0 || typeof row.over !== 'boolean')) return null;
  return value;
}

/** Today's spend by person: `people` is every person known (other than the owner and her), each with their tag for
 * the view's day (`tagOf(personId, day)`, null when no tag was ever made). A person without a tag or without spend
 * shows 0. `rest` is what no tag carries: the owner's own chats, groups, her own runs, background work. `unmatched`
 * is spend under tags that match nobody known now (a person whose binding is gone). */
export function spendByPerson(view, people, tagOf, label) {
  const byTag = new Map(view.tags.map(row => [row.tag, row])), matched = new Set();
  const rows = people.map(personId => {
    const tag = tagOf(personId, view.day), row = tag ? byTag.get(tag) : undefined;
    if (row) matched.add(row.tag);
    const yuan = row?.yuan ?? 0;
    return { personId, label: label(personId), yuan, percentOfCap: round(yuan / view.capYuan * 100, 1), over: row?.over ?? false, grants: row?.grants ?? 0 };
  }).sort((a, b) => b.yuan - a.yuan || (a.label < b.label ? -1 : 1));
  const tagged = view.tags.reduce((sum, row) => sum + row.yuan, 0), unmatched = view.tags.filter(row => !matched.has(row.tag)).reduce((sum, row) => sum + row.yuan, 0);
  return { day: view.day, capYuan: view.capYuan, personPercent: view.personPercent, totalYuan: view.totalYuan, people: rows, unmatchedYuan: round(unmatched, 6), rest: round(Math.max(0, view.totalYuan - tagged), 6) };
}

/** Open entries of an earlier Beijing day expire. Returns whether anything changed. */
export function expireDecisions(list, today) {
  let changed = false;
  for (const entry of list) if (entry.status === 'open' && entry.day !== today) { entry.status = 'expired'; changed = true; }
  return changed;
}

/** The fixed chat notice of the entry `id` was handed to a bridge (initiations.js): it never goes again. */
export function markDecisionNoticed(db, id) {
  const row = db.prepare('SELECT value FROM metadata WHERE key=?').get(OWNER_DECISIONS_KEY);
  if (!row) return;
  const list = JSON.parse(row.value), entry = list.find(item => item.id === id);
  if (!entry || entry.noticed) return;
  entry.noticed = true;
  db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(list), OWNER_DECISIONS_KEY);
}

/** At most OWNER_DECISIONS_KEPT entries: the oldest settled ones go first. */
export function trimDecisions(list) {
  while (list.length > OWNER_DECISIONS_KEPT) {
    const index = list.findIndex(entry => entry.status !== 'open');
    list.splice(index < 0 ? 0 : index, 1);
  }
  return list;
}
