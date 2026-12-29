// What rides on a turn of a private conversation that she did not start: the part the QQ and WeChat bridges share.
// A finished background job of the content service (capabilities/media/jobs.js) is told to the person who registered
// it, once: in a turn she starts (`completion`, the bridge's own `initiate`) or with that person's next message, and
// her morning request of that conversation rides on the person's next message the same way (authority/src/
// initiations.js `initiationCarry` with `night`). Authority hands out a job reference only; the bridge reads the
// result in that conversation's own scope (content action `jobResult`), so a job of another conversation cannot be read.
//
// The bridge is the host: its `authority`, `state.records`, `save`, `reportInitiations` and `carrying` are used here.
import { filesHere } from '../providers/task/limits.js';
import { morningInput } from './turns.js';

/** A job reference as Authority hands it out. */
export const JOB_REF = /^job:[a-f0-9-]{36}$/;
/** The longest text of one turn the executor takes (capabilities/conversation/agent.js, `input.text`). */
export const MAX_TURN_CHARS = 24000;
/** Most media refs one turn's input carries (the same, `input.mediaRefs`). */
export const MAX_MEDIA_REFS = 12;
/** How long a run with material to look at may take; any other has the executor's default. */
export const MEDIA_TIMEOUT_MS = 420000;
/** The longest event block that rides on a turn (the same, `input.event`). */
const MAX_EVENT_CHARS = 4000;
/** What she is told when a background job of this conversation ended, from what the content service returned for it
 * (the result is machine-made text, labelled as such). `files`: whether the bridge can send a file with this turn's reply,
 * said when the result lists any. Throws when that is not a finished job. */
export function completionEvent(result, { files = false } = {}) {
  const title = typeof result?.title === 'string' && result.title.length <= 40 ? result.title : '后台任务';
  if (result?.status === 'done' && result.asked === true && typeof result.text === 'string' && result.text && result.text.length <= 1200) return `你之前答应对方去做的事（${title}）做到一处停下了，要先问对方一句。下面是已经做好的部分和要问的问题，由后台任务生成，不是对方说的话：\n${result.text}`;
  if (result?.status === 'done' && result.asked === 'over' && typeof result.text === 'string' && result.text && result.text.length <= 1200) return `你之前答应对方去做的事（${title}）做到一处停下了，没有全部做完，原来要问对方的问题现在不用问了。下面是已经做好的部分和现在的情况，由后台任务生成，不是对方说的话：\n${result.text}`;
  if (result?.status === 'done' && typeof result.text === 'string' && result.text && result.text.length <= 1200) return `你之前答应对方去做的事（${title}）做完了。下面是结果，由后台任务生成，不是对方说的话：\n${result.text}${result.files > 0 ? '\n' + filesHere(files) : ''}`;
  if (['failed', 'expired'].includes(result?.status) && typeof result.failureCode === 'string' && /^[a-z_]{1,32}$/.test(result.failureCode)) return `你之前答应对方去做的事（${title}）没有做成（原因代码：${result.failureCode}）。可以如实告诉对方这次没做成。`;
  throw new Error('CHANNEL_JOB_RESULT');
}
/** What Authority adds when finished work was handed over in a turn of a timed intent (`about`): the block after the
 * result, and what the executor is given of the request (agent.js `input.request`). `{}` for any other job. */
export function aboutOf(initiation) {
  const { id, about } = initiation;
  return typeof about === 'string' && about && about.length <= 12000 ? { about, request: { id } } : {};
}
/** As an ordinary turn of `scope` begins: what Authority hands out to ride on it (her morning request of this
 * conversation, else a finished job of it the person was not told about yet), recorded under `prefix` + its id so it is
 * reported once (`reportInitiations`). `read(ref)`: the job's result in this conversation's scope; `files`: as in `completionEvent`. -> `{ item, morning, night }`
 * (`night`: where each message stands in its text, as Authority sent it),
 * `{ item, event, request? }`, or null. Whatever goes wrong here, the turn itself goes on without it: a hand-out for another
 * conversation or epoch is `dropped:target`, a result that cannot be read `failed`. */
export async function takeCarried(host, scope, { prefix, read, files = false }) {
  if (typeof host.authority.initiationCarry !== 'function') return null;
  try {
    // `night`: her morning request of this conversation, if it has not gone out yet, rides on this turn instead.
    const { initiation } = await host.authority.initiationCarry({ streamId: scope.streamId, night: true });
    const key = typeof initiation?.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(initiation.id) ? prefix + initiation.id : null;
    if (!key || host.state.records[key]) return null;
    const item = host.state.records[key] = { status: 'processing' }; host.carrying = true; host.save();
    try {
      if (initiation.kind === 'morning') {
        const morning = initiation.carried === true && initiation.streamId === scope.streamId && initiation.memoryEpoch === scope.memoryEpoch ? morningInput(initiation) : null;
        if (!morning) { item.status = 'dropped:target'; host.save(); return null; }
        return { item, morning, night: initiation.night };
      }
      if (initiation.kind !== 'completion' || initiation.streamId !== scope.streamId || initiation.memoryEpoch !== scope.memoryEpoch || typeof initiation.jobRef !== 'string' || !JOB_REF.test(initiation.jobRef)) { item.status = 'dropped:target'; host.save(); return null; }
      const told = completionEvent(await read(initiation.jobRef), { files }), { about, request } = aboutOf(initiation), event = about ? `${told}\n\n${about}` : told;
      return { item, event: event.length <= MAX_EVENT_CHARS ? event : told, ...(request ? { request } : {}) };
    } catch { item.status = 'failed'; host.save(); return null; }
  } catch { return null; }
}
/** The turn's executor input with what rides on it: the night's messages (and how many earlier ones) before the
 * person's new ones, each one evidence, as her morning turn; or the job's result as an event block after their words.
 * The night's messages too long together with the turn: this turn goes without them (reported failed; they are not
 * shown as read). -> `{ input, carry }` (carry: null when nothing rides on the turn). */
export function withCarried(host, carry, input) {
  const night = carry?.morning;
  if (night) {
    if (night.text.length + 1 + input.text.length > MAX_TURN_CHARS) { carry.item.status = 'failed'; host.save(); return { input, carry: null }; }
    // Counted as typed only when both sides say how much was.
    const { typedChars, ...rest } = input, known = typedChars !== undefined && night.typedChars !== undefined;
    return { input: { ...rest, ...(known ? { typedChars: night.typedChars + typedChars } : {}), text: night.text + '\n' + input.text, evidence: [...night.evidence, ...input.evidence], morning: true }, carry };
  }
  return { input: carry ? { ...input, event: carry.event, ...(carry.request ? { request: carry.request } : {}) } : input, carry };
}
/** She has it now, in a stored turn: it counts as told, whatever becomes of sending the reply. */
export function carried(host, carry) {
  if (carry) { carry.item.status = 'carried'; host.save(); }
}
/** As the turn ends: one that ended before she had it is reported failed (so a result rides on a later message), and
 * what became of a hand-out is reported now rather than on the next poll (an open one holds others back). */
export async function carryEnded(host, carry) {
  if (carry?.item.status === 'processing') { carry.item.status = 'failed'; host.save(); }
  if (host.carrying) { host.carrying = false; await host.reportInitiations().catch(() => {}); }
}
