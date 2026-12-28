// What a task that asked the person something leaves until the answer comes. A task has one directory of its own under
// the work root, `task-<random>/`: `work/` is what the agent sees; beside it, out of the agent's reach, `kept.json` says
// whose it is and `talk.json` is what the agent had said and seen. A directory without a readable `kept.json` belongs to
// a task that is running, or is what a killed service left.
import fs from 'node:fs';
import path from 'node:path';
import { discard } from '../../workshop/harvest.js';

export const WORK_PREFIX = 'task-';
const NAME = /^task-[A-Za-z0-9]{6}$/, KEPT = 'kept.json', TALK = 'talk.json';
const text = value => typeof value === 'string' && value.length > 0;
const write = (file, value) => { fs.writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 }); fs.renameSync(file + '.tmp', file); };

/** -> `{ scope, sources, result, question, jobId, intentId?, spent, expiresAt, added? }` or null. `sources`: every message of the
 * conversation something in it came from (the one that asked, those with the files, the answers so far); `result`: the
 * stored result so far; `jobId`: the job that asked; `intentId`: the timed intent it is for (Authority's); `added`: `{ jobId, names }`, the files a job that goes on with it put in. */
export function readKept(root, name) {
  if (!NAME.test(name)) return null;
  try {
    const kept = JSON.parse(fs.readFileSync(path.join(root, name, KEPT), 'utf8'));
    return kept?.schema === 1 && ['entityId', 'streamId', 'personId'].every(key => text(kept.scope?.[key])) && Number.isSafeInteger(kept.scope.memoryEpoch) && Array.isArray(kept.sources) && kept.sources.every(text) && text(kept.jobId) && Number.isFinite(kept.expiresAt) ? kept : null;
  } catch { return null; }
}
/** `messages`: the agent's conversation, when it is another than before. */
export function writeKept(root, name, kept, messages) {
  if (messages) write(path.join(root, name, TALK), messages);
  write(path.join(root, name, KEPT), { ...kept, schema: 1 });
}
export const readTalk = (root, name) => JSON.parse(fs.readFileSync(path.join(root, name, TALK), 'utf8'));
const names = root => fs.existsSync(root) ? fs.readdirSync(root).filter(name => name.startsWith(WORK_PREFIX)) : [];
/** Every kept task that is not past its time, `{ name, ...readKept }`. */
export const listKept = (root, now) => names(root).flatMap(name => { const kept = readKept(root, name); return kept && kept.expiresAt > now ? [{ ...kept, name }] : []; });
/** Removes leftovers, kept tasks past their time and those whose job is no longer on record (`known(jobId)`: forgotten
 * under a release that does not know this directory). `busy(name)`: one that a job works on or is about to. */
export function sweepKept(root, now, { busy, known }) {
  for (const name of names(root)) if (!busy(name)) { const kept = readKept(root, name); if (!kept || kept.expiresAt <= now || !known(kept.jobId)) discard(path.join(root, name)); }
}
/** Forgetting (../../media/forget.js; no task is running then): the kept tasks something forgotten went into, those of a
 * retired epoch of an affected conversation, and every leftover, which may hold anything. */
export function forgetKept({ root, entityId, affectedStreams, sourceEvents, dryRun }) {
  const gone = names(root).filter(name => {
    const kept = readKept(root, name);
    return !kept || kept.scope.entityId === entityId && (affectedStreams.some(stream => stream.streamId === kept.scope.streamId && Number.isSafeInteger(stream.memoryEpoch) && kept.scope.memoryEpoch < stream.memoryEpoch)
      || sourceEvents.some(event => event.streamId === kept.scope.streamId && kept.sources.includes(event.eventId)));
  });
  if (!dryRun) for (const name of gone) discard(path.join(root, name));
}
