import fs from 'node:fs';
import path from 'node:path';
import { wechatRequestId } from './source.js';

const fail = code => Object.assign(new Error(code), { code });

/** The bridge's records keep only opaque request hashes; the record of a forgotten message becomes a tombstone, in
 * `records` itself (a new object). The same messages again find only tombstones. -> how many records were set.
 * (The same as capabilities/qq/dispatch-forget.js, with WeChat's request ids.) */
export function forgetRecords(records, sourceEvents) {
  let changed = 0;
  for (const source of sourceEvents) {
    if (typeof source?.streamId !== 'string' || typeof source.eventId !== 'string') throw fail('EXECUTION_PLAN_INVALID');
    const id = wechatRequestId(source);
    if (Object.hasOwn(records, id)) { records[id] = { status: 'forgotten' }; changed++; }
  }
  return changed;
}

/** The kept event of each forgotten message that has not been answered yet (capabilities/channels/turns.js `pending`:
 * by request id; its text is the message itself) goes; the same for what is kept of the night (night.js `entries`).
 * -> how many went. */
export function forgetPending(pending, sourceEvents) {
  let changed = 0;
  for (const source of sourceEvents) {
    if (typeof source?.streamId !== 'string' || typeof source.eventId !== 'string') throw fail('EXECUTION_PLAN_INVALID');
    const id = wechatRequestId(source);
    if (Object.hasOwn(pending, id)) { delete pending[id]; changed++; }
  }
  return changed;
}

/** Offline forgetting (deploy/authority/purge-execution.mjs, with companion-wechat.service stopped; the declared
 * owner in capabilities/channels/wechat/manifest.js `forget`). Same contract as the QQ one: `inside(root, file)` is
 * the caller's guard, `dryRun` only validates and counts. -> { dispatchForgotten } */
export function forget(plan, { base, inside, dryRun = false }) {
  const file = inside(base, path.join(base, 'wechat-data/dispatch.json'));
  if (!fs.existsSync(file) || !Array.isArray(plan.sourceEvents) || !plan.sourceEvents.length) return { dispatchForgotten: 0 };
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw fail('EXECUTION_LOCAL_FORMAT_INVALID'); }
  if (!state.records || typeof state.records !== 'object') throw fail('EXECUTION_UNKNOWN_DISPATCH_FORMAT');
  const changed = forgetRecords(state.records, plan.sourceEvents);
  if (!dryRun && changed) {
    inside(base, file);
    fs.writeFileSync(file + '.purge-tmp', JSON.stringify(state) + '\n', { mode: 0o600 });
    fs.renameSync(file + '.purge-tmp', file);
  }
  // The kept events of messages not answered yet (dispatch.pending.json) lose the forgotten ones too, and so does what
  // is kept of the night's messages until her morning turn (dispatch.night.json).
  for (const name of ['dispatch.pending.json', 'dispatch.night.json']) {
    const kept = inside(base, path.join(base, 'wechat-data', name));
    if (!fs.existsSync(kept)) continue;
    let pending;
    try { pending = JSON.parse(fs.readFileSync(kept, 'utf8')); } catch { throw fail('EXECUTION_LOCAL_FORMAT_INVALID'); }
    if (!pending || typeof pending !== 'object' || Array.isArray(pending)) throw fail('EXECUTION_LOCAL_FORMAT_INVALID');
    if (forgetPending(pending, plan.sourceEvents) && !dryRun) {
      inside(base, kept);
      fs.writeFileSync(kept + '.purge-tmp', JSON.stringify(pending) + '\n', { mode: 0o600 });
      fs.renameSync(kept + '.purge-tmp', kept);
    }
  }
  return { dispatchForgotten: changed };
}
