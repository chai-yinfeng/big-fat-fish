#!/usr/bin/env node
// Read-only tone metrics: how long her turns are and how they end, from the Authority database's observations.
// Output is numbers only: never a message text, an account, a stream id or a name. Each conversation is a short
// label from a salted hash of its stream id (a fresh random salt each run unless --salt is given, so a label cannot
// be traced back to a conversation; the same --salt gives the same labels across runs).
//   node ops/tone-metrics.mjs <authority database> [--days <n>] [--salt <text>]
// Her turn: the messages she sent (`qq:sent:*` / `wechat:sent:*`, role assistant) between two messages of the other
// side; the other side's turn: their messages (role user) between two of hers, a burst taken together.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const SENT = /^(?:qq|wechat):sent:/;
/** What counts as a catchphrase, each counted as the share of her turns that contain it. */
export const CATCHPHRASES = Object.freeze(['不过', '说实话', '说真的', '其实', '……']);
// A bracketed aside as the output guard takes it out (capabilities/conversation/output-guard.js ASIDE).
const ASIDE = /[（(]([^（）()\n]{1,12})[）)]/gu;
const hasAside = text => [...text.matchAll(ASIDE)].some(match => !/[0-9０-９A-Za-z]/u.test(match[1]) && !/https?:/i.test(match[1]));
const chars = text => [...text.replace(/\s/gu, '')].length;
/** Nearest-rank percentile of sorted numbers (null when there are none). */
const rank = (sorted, p) => sorted.length ? sorted[Math.max(0, Math.ceil(p / 100 * sorted.length) - 1)] : null;
const share = (part, whole) => whole ? Math.round(part / whole * 1000) / 1000 : null;

/** Her turns and the other side's turns of one conversation, from its rows in time order. */
function turnsOf(rows) {
  const hers = [], theirs = [];
  let side = null;
  for (const row of rows) {
    const mine = row.role === 'assistant' && SENT.test(row.eventId);
    const next = mine ? 'hers' : row.role === 'user' ? 'theirs' : null;
    if (!next) continue;  // undelivered records, anonymous or other lines
    const list = next === 'hers' ? hers : theirs;
    if (side !== next) list.push([]);
    side = next;
    // An attachment-only message of theirs has nothing they typed.
    list.at(-1).push(next === 'theirs' && row.origin === 'attachment' ? '' : row.text);
  }
  return { hers, theirs };
}

function summary(hers, theirs) {
  const totals = hers.map(turn => turn.reduce((sum, text) => sum + chars(text), 0)).sort((a, b) => a - b);
  const pieces = hers.flat(), their = theirs.map(turn => turn.reduce((sum, text) => sum + chars(text), 0)).sort((a, b) => a - b);
  const turns = hers.length;
  return {
    herTurns: turns,
    herCharsMedian: rank(totals, 50), herCharsP90: rank(totals, 90),
    messagesPerTurn: { one: hers.filter(turn => turn.length === 1).length, two: hers.filter(turn => turn.length === 2).length, threeOrMore: hers.filter(turn => turn.length >= 3).length },
    shortTurnShare: share(totals.filter(total => total <= 10).length, turns),
    questionEndShare: share(hers.filter(turn => /[？?]\s*$/u.test(turn.at(-1))).length, turns),
    periodEndMessageShare: share(pieces.filter(text => /。\s*$/u.test(text)).length, pieces.length),
    asideTurnShare: share(hers.filter(turn => turn.some(hasAside)).length, turns),
    catchphraseTurnShare: Object.fromEntries(CATCHPHRASES.map(word => [word, share(hers.filter(turn => turn.some(text => text.includes(word))).length, turns)])),
    theirTurns: theirs.length, theirCharsMedian: rank(their, 50),
  };
}

/** The metrics of a database opened by the caller. `since`: only rows at or after this time (ms). */
export function toneMetrics(db, { since = 0, salt = randomBytes(16).toString('hex') } = {}) {
  const columns = new Set(db.prepare('PRAGMA table_info(observations)').all().map(column => column.name));
  const rows = db.prepare(`SELECT rowid, stream_id, body FROM observations${columns.has('forgotten') ? ' WHERE forgotten=0' : ''} ORDER BY rowid`).all();
  const streams = new Map();
  for (const row of rows) {
    let body;
    try { body = JSON.parse(row.body); } catch { continue; }
    if (!body || typeof body.text !== 'string' || !Number.isFinite(body.at) || body.at < since) continue;
    if (!streams.has(row.stream_id)) streams.set(row.stream_id, []);
    streams.get(row.stream_id).push({ rowid: row.rowid, at: body.at, role: body.role, eventId: String(body.eventId ?? ''), origin: body.origin, text: body.text });
  }
  const all = { hers: [], theirs: [] }, conversations = [];
  for (const [streamId, list] of streams) {
    list.sort((a, b) => a.at - b.at || a.rowid - b.rowid);
    const { hers, theirs } = turnsOf(list);
    if (!hers.length) continue;
    all.hers.push(...hers); all.theirs.push(...theirs);
    const channel = streamId.startsWith('wechat:') ? 'wechat' : streamId.startsWith('qq:') ? 'qq' : 'other';
    const kind = /:group:/.test(streamId) ? 'group' : 'private';
    conversations.push({ label: createHash('sha256').update(salt + '\0' + streamId).digest('hex').slice(0, 6), channel, kind, ...summary(hers, theirs) });
  }
  conversations.sort((a, b) => b.herTurns - a.herTurns || a.label.localeCompare(b.label));
  return { conversations, total: summary(all.hers, all.theirs) };
}

function main(argv) {
  const args = [...argv], file = args.shift();
  let days = null, salt;
  while (args.length) {
    const flag = args.shift(), value = args.shift();
    if (flag === '--days' && /^\d{1,4}$/.test(value ?? '') && Number(value) > 0) days = Number(value);
    else if (flag === '--salt' && value) salt = value;
    else { process.stderr.write('usage: tone-metrics.mjs <authority database> [--days <n>] [--salt <text>]\n'); return 2; }
  }
  if (!file) { process.stderr.write('usage: tone-metrics.mjs <authority database> [--days <n>] [--salt <text>]\n'); return 2; }
  // The running Authority keeps the writer lock; immutable=1 reads without a lock and cannot write (as preflight.mjs).
  const url = pathToFileURL(file); url.searchParams.set('immutable', '1');
  let db;
  try { db = new DatabaseSync(url, { readOnly: true }); }
  catch { process.stderr.write('DATABASE_UNREADABLE\n'); return 1; }
  try {
    const result = toneMetrics(db, { since: days ? Date.now() - days * 86400000 : 0, ...(salt ? { salt } : {}) });
    process.stdout.write(JSON.stringify({ days, ...result }, null, 2) + '\n');
    return 0;
  } catch { process.stderr.write('DATABASE_UNREADABLE\n'); return 1; }
  finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
