// What a bridge runs because Authority handed it out (authority/src/initiations.js), not because the person wrote: a run
// she starts herself, a finished background job, a timed turn, her morning, her private wake-up, a notice to the owner.
// The part of the bridge (bridge.js, `bridge` here) that the QQ and WeChat bridges share.
//
// The target comes only from the conversation Authority named: neither the bridge nor the model picks or changes it. Each
// is recorded under `<channel>:init:<id>`, runs once, and its outcome is reported once; nothing is run or sent again, not
// after a restart either.
import { executeConversation } from '../conversation/executor.js';
import { JOB_REF, MAX_MEDIA_REFS, MAX_TURN_CHARS, MEDIA_TIMEOUT_MS, aboutOf, completionEvent } from './completion.js';
import { DECLINED } from './markers.js';
import { timedFallback, timedInput, timedTurn } from './timed.js';
import { morningInput } from './turns.js';

/** How often a bridge asks Authority for a run she starts herself, and for cleanup jobs. */
export const INITIATION_POLL_MS = 60000;
export const prefixOf = bridge => `${bridge.id}:init:`;
/** What she is told in place of a message, by kind of initiated run (the executor frames it as a background event). */
const EVENTS = { proactive: '现在没有人给你发消息。你可以主动找对方说一两句：想到什么、想问什么都行，照你平时的样子，简短一点。' };
/** Fixed notices to the owner, by the code Authority asks with (`kind: 'notice'`). No model writes or sees them, and none
 * has a slot to fill. */
const NOTICES = {
  fuse: '[系统提醒] 主动找人的保险触发了：今天已停止主动醒来和主动找人，明天自动恢复。详情见控制台“渠道”页的“她的私下时间”。',
  budget_exhausted: '今天的额度用完了，我先不回消息了，明天恢复。谁用了多少可以在控制台的“按人花费”里看。',
};
/** A notice's text, or null when the code is unknown or anything else comes with it (an older Authority's `fields`). */
export function noticeText(code, fields) {
  return typeof code === 'string' && Object.hasOwn(NOTICES, code) && fields === undefined ? NOTICES[code] : null;
}
/** Messages one turn she decided to start may send (authority/src/wake.js REACH.messagesPerTurn): more drops that one turn
 * (`dropped:fuse_messages`); it is not a fuse, nothing else stops. */
const MAX_INITIATED_MESSAGES = 4;
/** Finished jobs one merged turn may name (authority/src/initiative-state.js INITIATION.mergeJobs, and the request itself). */
const MAX_MERGED_JOBS = 4;

/** One round: report what earlier runs came to, ask Authority for the next, run it. A timer calls this; nothing happens
 * unless the channel is configured and the platform connected. */
export async function poll(bridge) {
  const cfg = bridge.settings;
  if (bridge.initiating || !bridge.online(cfg)) return;
  bridge.initiating = true;
  try {
    await bridge.reportInitiations();
    // `busy`: turns are queued or running here. Authority holds her private wake-up back meanwhile; nothing else changes.
    const { initiation } = await bridge.authority.initiationNext({ busy: bridge.turns.busy(), ...(bridge.rules.mergesJobs ? { merge: true } : {}) });
    if (initiation) { await initiate(bridge, cfg, initiation); await bridge.reportInitiations(); }
  } catch {} finally { bridge.initiating = false; }
}
/** Tells Authority how each run ended, once. A run a restart cut off before sending is `failed`, one cut off while sending
 * is `unknown`. */
export async function report(bridge) {
  const prefix = prefixOf(bridge);
  for (const [key, item] of Object.entries(bridge.state.records)) {
    if (!key.startsWith(prefix) || item.reported || ['queued', 'processing', 'sending'].includes(item.status)) continue;
    try { await bridge.authority.initiationAck({ id: key.slice(prefix.length), outcome: bridge.rules.settledAsFailed.includes(item.status) ? 'failed' : item.status }); }
    // Refused (already settled there): final. Anything else is tried again on the next round.
    catch (error) { if (error?.status !== 409 && error?.status !== 400) continue; }
    item.reported = true; bridge.save();
  }
}

/** One run, as Authority handed it out. The same request a second time does nothing. Whom it may go to: `notice`, and
 * `proactive` without an event block (the operator's "try it on me"): the owner only. `proactive` with Authority's event block
 * (she named this person in her wake-up and Authority accepted it), `completion` (a background job ended), `timed` (what she
 * promised for this time) and `morning`: that person, who must be the owner or somebody the bridge `reaches`. Never a group.
 * `jobRefs` (only for a bridge that asks to merge): the finished jobs of that conversation told in the same turn, after her
 * reach-out's event block or as one completion turn. */
async function initiate(bridge, cfg, initiation) {
  const { id, kind, streamId, memoryEpoch, expiresAt, jobRef, jobRefs } = initiation ?? {};
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
  const requestId = prefixOf(bridge) + id;
  if (bridge.state.records[requestId]) return;
  const item = bridge.state.records[requestId] = { status: 'queued' }; bridge.save();
  const end = status => { item.status = status; bridge.save(); };
  /** What the run's turn must find unchanged (bridge.js `current`), or null once the run has ended here: it is too late for
   * it, the world is paused or the memory has moved on. */
  const begin = async () => {
    if (!(bridge.clock() < expiresAt)) return end('dropped:expired'), null;
    const world = (await bridge.authority.health()).world, scope = await bridge.authority.context({ streamId, query: '', budgetChars: 1 });
    if (world.paused) return end('dropped:paused'), null;
    if (scope.memoryEpoch !== memoryEpoch || kind !== 'wake' && typeof scope.entityId !== 'string') return end('dropped:epoch'), null;
    return { memoryEpoch, entityId: scope.entityId, worldRevision: world.revision };
  };
  const aimed = Number.isSafeInteger(memoryEpoch) && memoryEpoch >= 0;
  try {
    if (kind === 'wake') return await wake(bridge, initiation, { requestId, item, end, aimed, begin });
    const address = typeof streamId === 'string' ? bridge.addressOf(streamId, cfg) : null, run = { cfg, kind, requestId, item, streamId, address };
    if (kind === 'morning') return await morningTurn(bridge, initiation, { run, end, aimed, begin });
    const completion = kind === 'completion', notice = kind === 'notice', reach = kind === 'proactive' && initiation.event !== undefined, timed = kind === 'timed' ? timedInput(initiation) : null;
    const text = notice ? noticeText(initiation.notice, initiation.fields) : null;
    if (kind === 'timed' && !timed) return end('dropped:target');
    if (notice ? text === null : !completion && !timed && !Object.hasOwn(EVENTS, kind)) return end('dropped:unsupported');
    // Merged jobs are only handed to a bridge that asks to merge; not settled here, so they still ride on a message.
    if (jobRefs !== undefined && !bridge.rules.mergesJobs) return end('dropped:unsupported');
    if (reach && (typeof initiation.event !== 'string' || !initiation.event || initiation.event.length > 4000)) return end('dropped:target');
    if (address === null || !aimed) return end('dropped:target');
    if (completion && (typeof jobRef !== 'string' || !JOB_REF.test(jobRef) || !bridge.hasContent)) return end('dropped:target');
    if (jobRefs !== undefined && (!(completion || reach) || !Array.isArray(jobRefs) || !jobRefs.length || jobRefs.length > MAX_MERGED_JOBS || jobRefs.some(ref => typeof ref !== 'string' || !JOB_REF.test(ref)) || new Set(jobRefs).size !== jobRefs.length || completion && jobRefs[0] !== jobRef || !bridge.hasContent)) return end('dropped:target');
    if (address !== bridge.ownerOf(cfg) && !((completion || reach || timed) && await bridge.reaches(address))) return end('dropped:target');
    const scope = await begin();
    if (!scope) return;
    // The person spoke first: their message is ahead in this conversation's queue and gets an ordinary reply. Checked right
    // before queueing, so a message that arrives later waits behind this run instead.
    // Not a notice (a fixed text Authority has already counted as told) and not a timed turn (what the person asked for):
    // they are never dropped for a turn of the person. They go behind them (a burst still gathering is answered first) and
    // wait for the person's turn lease like any turn (waiting holds no slot).
    if (!notice && !timed && (bridge.streams.get(streamId)?.queued || bridge.bursts.has(streamId))) return end('dropped:person_spoke');
    Object.assign(item, scope); bridge.save();
    if (notice || timed) {
      await bridge.bursts.get(streamId)?.done.catch(() => {});
      return await bridge.turns.enqueue(streamId, () => timed ? initiated(bridge, { ...run, event: timed.event, timed }) : notify(bridge, { ...run, end, text }), undefined, { requestId });
    }
    // The same with a turn of this person on another channel: the person's turn lease (one ask, no wait).
    const lease = await bridge.turns.tryLease(streamId, requestId);
    if (!lease) return end('dropped:person_spoke');
    await bridge.turns.enqueue(streamId, () => initiated(bridge, { ...run, ...(completion ? { jobRef } : {}), ...(jobRefs ? { jobRefs } : {}), ...(completion || jobRefs ? aboutOf(initiation) : {}), ...(reach ? { event: initiation.event, light: initiation.light === true } : {}) }), undefined, lease);
  } catch { if (['queued', 'processing'].includes(item.status)) end('failed'); }
}
/** Her morning turn in one private conversation: the person's messages of her night (kept by Authority as they came,
 * already observed: nothing is observed again) as the turn's text, each one evidence. She may answer them or say nothing. A
 * turn of the person already queued here, or on another channel, goes first: this one waits for the person's turn lease and is
 * never dropped for it. */
async function morningTurn(bridge, initiation, { run, end, aimed, begin }) {
  const { cfg, address, streamId, requestId, item } = run, morning = morningInput(initiation);
  if (!morning || address === null || !aimed) return end('dropped:target');
  const night = bridge.nightOf(morning, initiation.night);
  try {
    if (address !== bridge.ownerOf(cfg) && !await bridge.reaches(address)) return end('dropped:target');
    const scope = await begin();
    if (!scope) return;
    Object.assign(item, scope); bridge.save();
    await bridge.turns.enqueue(streamId, () => initiated(bridge, { ...run, morning, night }), undefined, { requestId });
  } finally { bridge.nightOver(streamId, night); }
}
/** A fixed notice to the owner (NOTICES): no model is asked. It is not her speech, so it is not observed and no conversation
 * replays it. Sent once. */
async function notify(bridge, { requestId, item, end, streamId, address, text }) {
  try { end(await bridge.fixedLine({ item, streamId, address, requestId, key: 0, text })); }
  finally { bridge.turnEnded(item); }
}
/** Her private wake-up: one run in her own conversation on this channel (authority/src/wake.js `selfStream`; it is nobody's)
 * with Authority's briefing as its text. It is only run: whatever she replies, nothing is sent, nothing is observed and no
 * delivery is reported. What she writes down goes from the executor straight to Authority. Reported once as `done`, or why
 * it did not run. */
async function wake(bridge, { streamId, memoryEpoch, briefing, timeoutMs, workspaceClear }, { requestId, item, end, aimed, begin }) {
  // Authority may give a longer run (her own time, at most ten minutes); anything else keeps the default.
  const long = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 600_000 ? { timeoutMs } : {};
  if (streamId !== `${bridge.id}:self` || !aimed || typeof briefing !== 'string' || !briefing || briefing.length > 20000) return end('dropped:target');
  if (!await begin()) return;
  await bridge.turns.enqueue(streamId, async () => {
    item.status = 'processing'; bridge.save();
    try { await executeConversation(bridge.executor, { scope: { streamId, memoryEpoch }, requestId, input: { text: briefing, wake: true, ...(workspaceClear === true ? { workspaceClear: true } : {}) }, ...long }); end('done'); }
    catch (error) { end(notRun(error)); }
  });
}
/** The outcome of a run that ended in an error before anything went out. */
const notRun = error => error?.code === 'BUDGET_EXHAUSTED' ? 'deferred:budget' : error?.code === 'WORLD_PAUSED' ? 'dropped:paused' : 'failed';

/** The run itself, in its conversation's queue: a turn with no message of the person, its reply sent like any reply.
 * event: what she is told in place of a message; jobRef, jobRefs: finished jobs told in this turn (each result is read here,
 * in this conversation's scope; one that cannot be read runs nothing: `failed`). poke, light: a poke on QQ (its bridge.js
 * `poked`). A sticker marker is taken out and dropped: a run she starts herself sends no sticker. */
export async function initiated(bridge, { cfg, kind, requestId, item, streamId, address, jobRef, jobRefs, event: given, light = false, poke = false, morning = null, night = null, timed = null, about = '', request = null }) {
  const scope = { streamId, memoryEpoch: item.memoryEpoch }, observation = { streamId, text: '' }, report = bridge.newReport();
  const end = status => { item.status = status; bridge.save(); };
  // A timed turn she may not let pass ends with the fixed line instead (`reminded`; timed.js), sent once: once it was tried,
  // an error does not try it again (`sending`).
  const remind = async () => {
    report.sending = true;
    const status = await bridge.fixedLine({ item, streamId, address, requestId, key: 'remind', text: timedFallback(timed) });
    end(status === 'sent' ? 'reminded' : status);
  };
  try {
    if (!await bridge.current(cfg, observation, item)) return end('dropped:stale');
    item.status = 'processing'; bridge.save();
    const may = bridge.mayAttach(item), told = async ref => completionEvent(await bridge.jobResult(scope, ref), may);
    // Merged: her reach-out's event block (when there is one), then each job's, one after the other.
    const event = morning ? null : jobRefs ? [...(given ? [given] : []), ...await Promise.all(jobRefs.map(told))].join('\n\n') : given ?? (jobRef ? await told(jobRef) : EVENTS[kind]);
    await bridge.turns.renew(streamId);
    const kept = morning ? await bridge.nightContent(streamId, morning, night, MAX_TURN_CHARS - morning.text.length) : null, refs = kept?.refs.slice(-MAX_MEDIA_REFS) ?? [];
    const input = kept ? { ...kept.morning, ...may, ...(refs.length ? { mediaRefs: refs } : {}), morning: true }
      : { text: about ? `${event}\n\n${about}` : event, initiated: true, ...may, ...(light ? { light: true } : {}), ...(poke ? { poke: true } : {}), ...(timed ? timedTurn(timed) : {}), ...(request ? { request } : {}) };
    const reply = await executeConversation(bridge.executor, { scope, requestId, input, ...(refs.length ? { timeoutMs: MEDIA_TIMEOUT_MS } : {}) }), text = bridge.sayable(reply);
    if (DECLINED.test(text)) return timed?.mustSpeak ? await remind() : end('declined');
    const messages = bridge.textMessages(text), outgoing = [...messages, ...await bridge.attached(scope, requestId, item)];
    if (timed?.remind && !outgoing.length && !bridge.rules.reportsEmptyTimed) return await remind();
    report.requestId = requestId; bridge.planned(report, { outgoing, marks: bridge.markerParts(reply) });
    // More messages than such a turn may send: none of them goes out and Authority is told (it keeps the outcome; nothing
    // else stops and the owner is not told).
    if ((kind === 'proactive' || timed) && messages.length > MAX_INITIATED_MESSAGES) return timed?.mustSpeak ? await remind() : end('dropped:fuse_messages');
    if (!outgoing.length) return timed?.remind ? await remind() : end('failed');
    const status = await bridge.sendReply({ cfg, observation, item, scope, requestId, report, outgoing, address, mark: end });
    // In the outcomes Authority knows (sendReply only says paused or held before anything went out).
    end({ sent_unobserved: 'sent', partial_unknown: 'partial', paused: 'dropped:stale', held: 'dropped:offline' }[status] ?? status);
  } catch (error) {
    // A timed turn whose run failed before anything went out (the cap included): the fixed line, when it has one.
    if (timed?.remind && !report.sending && !item.receipts?.length && error?.code !== 'WORLD_PAUSED') { await remind(); return; }
    end(report.sending ? 'unknown' : item.receipts?.length ? 'partial' : notRun(error));
  } finally {
    await bridge.settle({ cfg, observation, item, scope, report });
    bridge.replyOver(item); bridge.turnEnded(item);
  }
}
