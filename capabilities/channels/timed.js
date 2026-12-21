// A timed turn (Authority's `kind: 'timed'`, authority/src/intents.js TIMED): what she promised a person to do at a
// time. Shared by the bridges. On time (`mustSpeak`) she cannot let it pass: when she declines, the model fails, the
// spend cap stops her or nothing is left to send, the bridge sends this fixed line instead (outcome `reminded`). The
// line is the bridge's, not her speech: no model writes or sees it, it is not observed and no conversation replays it.
// Sent once: without a platform receipt it is `unknown` and never sent again.

/** The fixed line, holding the task's text as it was set. */
export const timedFallback = text => `到点了，你之前让我提醒：${text}`;

/** Authority's timed request as a bridge takes it: `{ event, remind, mustSpeak }`, or null when it is malformed. */
export function timedInput(initiation) {
  const { event, remind } = initiation ?? {};
  if (typeof event !== 'string' || !event || event.length > 4000) return null;
  if (typeof remind !== 'string' || !remind.trim() || remind.length > 500) return null;
  if (initiation.mustSpeak !== undefined && initiation.mustSpeak !== true) return null;
  return { event, remind, mustSpeak: initiation.mustSpeak === true };
}
