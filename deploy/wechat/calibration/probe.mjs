#!/usr/bin/env node
// Calibration only (go-live plan step 2), on home-agent-dev as the agent account, against the PoC container's
// wxscreen socket. Prints numbers and codes only: never a message text, a nickname or a group title.
//   node probe.mjs state  --socket <path>
//   node probe.mjs events --socket <path> --after <seq> [--wait <s>]   one JSON line per event; acknowledges up to
//                         the last seq it prints, so never run it while a bridge reads the same driver
//   node probe.mjs send   --socket <path> --account Z01 --number <n> [--smile]
//                         sends the fixed text "校准 <n>" (with " [微笑]" when --smile) to the owner's account;
//                         needs the owner's approval for this session (AGENTS.md test messages)
//   node probe.mjs log    <wxscreen log file>                           summary of the driver's own log
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const PREFIX = '校准';
const NUMBER = new RegExp(`^${PREFIX}\\s*(\\d{1,4})(?:\\s|$)`);

/** One driver event reduced to what calibration may record: no text, only the test number it starts with. */
export function redactEvent(event) {
  const account = typeof event?.account === 'string' && /^Z\d{2}$/.test(event.account) ? event.account
    : event?.account === '*' ? '*' : typeof event?.account === 'string' && event.account.startsWith('group:') ? 'group' : 'other';
  const text = typeof event?.text === 'string' ? event.text : null;
  const match = text === null ? null : NUMBER.exec(text.trim());
  return {
    seq: Number.isSafeInteger(event?.seq) ? event.seq : null,
    account,
    kind: typeof event?.kind === 'string' && /^[a-z_]{1,32}$/.test(event.kind) ? event.kind : 'other',
    len: text === null ? null : text.length,
    ocrConfidence: typeof event?.ocrConfidence === 'number' ? Math.round(event.ocrConfidence * 1000) / 1000 : null,
    number: match ? Number(match[1]) : null,
  };
}

export function sendText(number, smile = false) {
  if (!Number.isInteger(number) || number < 0 || number > 9999) throw Error('NUMBER_INVALID');
  return `${PREFIX} ${String(number).padStart(2, '0')}${smile ? ' [微笑]' : ''}`;
}

const quantile = (sorted, q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] : null;

/** Summary of wxscreen's log lines (log.py: metadata only). Lines that are not JSON objects are counted, not shown. */
export function summarizeLog(text) {
  const out = { lines: 0, unreadable: 0, states: {}, transitions: 0, events: {}, confidence: {}, sends: {}, gaps: 0, unattributed: {}, errors: {} };
  const conf = {};
  const bump = (table, key) => { table[key] = (table[key] || 0) + 1; };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    out.lines++;
    let row;
    try { row = JSON.parse(line); } catch { out.unreadable++; continue; }
    if (!row || typeof row !== 'object' || typeof row.evt !== 'string') { out.unreadable++; continue; }
    const code = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/.test(value) ? value : 'other';
    if (row.evt === 'state') { bump(out.states, code(row.state)); out.transitions++; }
    else if (row.evt === 'event') {
      bump(out.events, code(row.kind));
      if (typeof row.conf === 'number') (conf[code(row.kind)] ||= []).push(row.conf);
    } else if (row.evt === 'ocr') {
      // Title, input readback and badge reads (nav.py, sender.py, badges.py): the confidence only.
      if (typeof row.conf === 'number') (conf['ocr.' + code(row.kind)] ||= []).push(row.conf);
    } else if (row.evt === 'send') bump(out.sends, code(row.status) + (row.reason ? '/' + code(row.reason) : ''));
    else if (row.evt === 'gap') out.gaps++;
    else if (row.evt === 'unattributed') bump(out.unattributed, code(row.reason));
    else if (row.evt === 'tick_error') bump(out.errors, code(row.reason));
  }
  for (const [kind, values] of Object.entries(conf)) {
    const sorted = values.sort((a, b) => a - b);
    out.confidence[kind] = { n: sorted.length, min: sorted[0], p10: quantile(sorted, 0.1), p50: quantile(sorted, 0.5), max: sorted.at(-1), below090: sorted.filter(v => v < 0.9).length, below080: sorted.filter(v => v < 0.8).length };
  }
  return out;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const option = name => { const index = rest.indexOf('--' + name); return index >= 0 ? rest[index + 1] : undefined; };
  if (command === 'log') {
    if (rest.length !== 1) throw Error('USAGE');
    process.stdout.write(JSON.stringify(summarizeLog(fs.readFileSync(rest[0], 'utf8')), null, 2) + '\n');
    return;
  }
  const socket = option('socket');
  if (!socket) throw Error('USAGE');
  const { DriverClient } = await import(new URL('../../../capabilities/wechat/driver-client.js', import.meta.url).href);
  const driver = new DriverClient({ socketPath: socket });
  if (command === 'state') {
    const state = await driver.state();
    process.stdout.write(JSON.stringify({ state: state.state, since: state.since, lastEventSeq: state.lastEventSeq, groups: state.groups.length }) + '\n');
  } else if (command === 'events') {
    const after = Number(option('after')), wait = Number(option('wait') ?? 0);
    const { events, lastEventSeq } = await driver.events({ after, wait });
    for (const event of events) process.stdout.write(JSON.stringify(redactEvent(event)) + '\n');
    process.stdout.write(JSON.stringify({ lastEventSeq }) + '\n');
  } else if (command === 'send') {
    const account = option('account');
    if (!/^Z\d{2}$/.test(account || '')) throw Error('ACCOUNT_INVALID');
    const number = Number(option('number'));
    const sendId = `calib-${number}-${randomBytes(8).toString('hex')}`;
    const result = await driver.send({ account, text: sendText(number, rest.includes('--smile')), sendId });
    process.stdout.write(JSON.stringify({ sendId: result.sendId, status: result.status, reason: result.reason ?? null }) + '\n');
  } else throw Error('USAGE');
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`probe failed: ${/^[A-Z][A-Z0-9_]+$/.test(error?.message || '') ? error.message : error?.code || 'UNEXPECTED_ERROR'}\n`);
    process.exitCode = 1;
  }
}
