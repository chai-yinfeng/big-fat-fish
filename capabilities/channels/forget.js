// Forgetting in a bridge's own files, the part the QQ and WeChat bridges share. They keep only opaque request ids, so each
// function takes the channel's `requestIdOf({ streamId, eventId })`.
import fs from 'node:fs';
import path from 'node:path';

const fail = code => Object.assign(new Error(code), { code });
function idsOf(sourceEvents, requestIdOf) {
  return sourceEvents.map(source => {
    if (typeof source?.streamId !== 'string' || typeof source.eventId !== 'string') throw fail('EXECUTION_PLAN_INVALID');
    return requestIdOf(source);
  });
}
/** The dispatch record of each forgotten message becomes a tombstone, in `records` itself (a new object: whoever still
 * holds the old one can no longer change what is stored). The same messages again find only tombstones. -> how many
 * records were set. */
export function forgetRecords(records, sourceEvents, requestIdOf) {
  let changed = 0;
  for (const id of idsOf(sourceEvents, requestIdOf)) if (Object.hasOwn(records, id)) { records[id] = { status: 'forgotten' }; changed++; }
  return changed;
}
/** What is kept by request id of each forgotten message (the event of one not answered yet, turns.js `pending`: its text
 * is the message itself; WeChat's night content, night.js) goes. -> how many went. */
export function forgetKept(kept, sourceEvents, requestIdOf) {
  let changed = 0;
  for (const id of idsOf(sourceEvents, requestIdOf)) if (Object.hasOwn(kept, id)) { delete kept[id]; changed++; }
  return changed;
}
/** Offline forgetting (deploy/authority/purge-execution.mjs, with the bridge stopped and the world paused; the running
 * bridge forgets in its own records, bridge.js `forgetDispatch`): `dispatch.json` in the bridge's directory `dir`, and
 * the `kept` files beside it. `inside(root, file)` is the caller's guard (absolute, under root, no symlink). `dryRun` only
 * validates and counts; without dispatch.json there is nothing to do. -> { dispatchForgotten } */
export function forgetFiles(plan, { base, inside, dryRun = false }, { dir, kept, requestIdOf }) {
  const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw fail('EXECUTION_LOCAL_FORMAT_INVALID'); } };
  const write = (file, value) => {
    inside(base, file);
    fs.writeFileSync(file + '.purge-tmp', JSON.stringify(value) + '\n', { mode: 0o600 });
    fs.renameSync(file + '.purge-tmp', file);
  };
  const file = inside(base, path.join(base, dir, 'dispatch.json'));
  if (!fs.existsSync(file) || !Array.isArray(plan.sourceEvents) || !plan.sourceEvents.length) return { dispatchForgotten: 0 };
  const state = read(file);
  if (!state.records || typeof state.records !== 'object') throw fail('EXECUTION_UNKNOWN_DISPATCH_FORMAT');
  const dispatchForgotten = forgetRecords(state.records, plan.sourceEvents, requestIdOf);
  if (!dryRun && dispatchForgotten) write(file, state);
  for (const name of kept) {
    const other = inside(base, path.join(base, dir, name));
    if (!fs.existsSync(other)) continue;
    const value = read(other);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('EXECUTION_LOCAL_FORMAT_INVALID');
    if (forgetKept(value, plan.sourceEvents, requestIdOf) && !dryRun) write(other, value);
  }
  return { dispatchForgotten };
}
