// A timed turn (Authority's `kind: 'timed'`, authority/src/intents.js TIMED): what she promised a person to do at a
// time. Shared by the bridges. On time (`mustSpeak`) she cannot let it pass: when she declines, the model fails, the
// spend cap stops her or nothing is left to send, the bridge sends this fixed line instead (outcome `reminded`). The
// line is the bridge's, not her speech: no model writes or sees it, it is not observed and no conversation replays it.
// Sent once: without a platform receipt it is `unknown` and never sent again.
// One that is to be done rather than said (intents.js `quiet`) comes without `mustSpeak` and without `remind`: there is no
// line to send, and a turn that came to nothing is reported `failed` (Authority asks again later). Once it failed too often,
// or in its last turn, Authority gives `remind` with `stuck`: the line then says that it could not be done.

/** The fixed line, holding the task's text as it was set. */
export const timedFallback = ({ remind, stuck }) => stuck ? `你之前交代我的这件事，我这边没能做下去：${remind}` : `到点了，你之前让我提醒：${remind}`;

/** Authority's timed request as a bridge takes it: `{ event, remind, mustSpeak, stuck, request }`, or null when it is malformed.
 * `remind` null: no fixed line. `request`: what the executor is given of it (agent.js `input.request`). */
export function timedInput(initiation) {
  const { id, event, remind = null, sourceEventId } = initiation ?? {};
  if (typeof event !== 'string' || !event || event.length > 4000) return null;
  if (remind !== null && (typeof remind !== 'string' || !remind.trim() || remind.length > 500)) return null;
  if (['mustSpeak', 'stuck'].some(key => initiation[key] !== undefined && (initiation[key] !== true || remind === null))) return null;
  if (sourceEventId !== undefined && (typeof sourceEventId !== 'string' || !sourceEventId || sourceEventId.length > 256)) return null;
  return { event, remind, mustSpeak: initiation.mustSpeak === true, stuck: initiation.stuck === true, request: { id, ...(sourceEventId === undefined ? {} : { sourceEventId }) } };
}
/** The executor's input of a timed turn. */
export const timedTurn = ({ mustSpeak, request }) => ({ timed: true, ...(mustSpeak ? { mustSpeak: true } : {}), request });
