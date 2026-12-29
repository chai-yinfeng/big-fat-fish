// Spend as the owner sees it. The model gateway counts each person's spend under an opaque tag Authority makes
// (engine.js `tagged`): it never knows who a tag is, and a tag only counts, it never stops anyone. Authority alone,
// holding the key, matches today's tags to the people it knows. The numbers come from the gateway only when the
// operator asks (the console's request and its token, forwarded as for `/spend`); Authority holds no credential of
// the gateway and keeps no amount.
// The only limit is the day's cap. When a bridge meets it it reports it (`POST /v1/limits/hit`, its own channel's
// conversation only): Authority queues one fixed notice to the owner a Beijing day (initiative-state.js queueOwnerNotice).
// Entries an older release kept under the metadata key 'ownerDecisions' are left as they are and not read.

/** What a bridge may report: the day's cap used up. */
export const LIMIT_KINDS = Object.freeze(['budget_exhausted']);
const TAG = /^[A-Za-z0-9_-]{22}$/;
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const round = (value, places) => Math.round(value * 10 ** places) / 10 ** places;

/** The gateway's `/spend/people` answer, checked; anything else is null (no numbers rather than wrong ones). */
export function spendView(value) {
  if (!value || typeof value !== 'object' || typeof value.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || !number(value.capYuan) || !(value.capYuan > 0)
    || !number(value.totalYuan) || !Array.isArray(value.tags) || value.tags.length > 1024) return null;
  if (value.tags.some(row => !row || typeof row !== 'object' || typeof row.tag !== 'string' || !TAG.test(row.tag) || !number(row.yuan))) return null;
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
    return { personId, label: label(personId), yuan, percentOfCap: round(yuan / view.capYuan * 100, 1) };
  }).sort((a, b) => b.yuan - a.yuan || (a.label < b.label ? -1 : 1));
  const tagged = view.tags.reduce((sum, row) => sum + row.yuan, 0), unmatched = view.tags.filter(row => !matched.has(row.tag)).reduce((sum, row) => sum + row.yuan, 0);
  return { day: view.day, capYuan: view.capYuan, totalYuan: view.totalYuan, people: rows, unmatchedYuan: round(unmatched, 6), rest: round(Math.max(0, view.totalYuan - tagged), 6) };
}
