// The named rules of the model tool layer (tools.js): evidence, source and scope rules that stay hand-written. A
// capability declaration (capabilities/providers/<id>/manifest.js, an action's `model.rules`) may only pick names from
// this table, never define a rule. Name -> function: tools.js runs the rules an action declares, stage by stage
// (`turn` before the input is looked at, `request` while the content request is built, `call` right before the
// content service is called, `result` on what it returned) and, within a stage, in the order they are declared.
import { filesHere } from '../providers/task/limits.js';

const refuse = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** The message what follows is filed under: this turn's own, or in a timed turn the one the task was set by, as Authority
 * gave it with the request. Never the model's to name. */
const sourceEvent = ({ evidence, turn }) => evidence.find(item => item.role === 'user')?.eventId ?? (turn.timed ? turn.request?.sourceEventId : undefined);
const rule = (stage, text, run) => Object.assign(run, { stage, text });
export const TOOL_RULES = Object.freeze({
  scopeBound: rule('request', 'streamId and memoryEpoch come from the trusted execution request; no field of the model selects them.',
    ({ request, scope }) => { request.streamId = scope.streamId; request.memoryEpoch = scope.memoryEpoch; }),
  worldGuard: rule('call', 'Pause, entity and memory epoch are re-checked with Authority before the content service is called.',
    ({ guard }) => guard()),
  // A turn she starts herself (a finished job, a poke) is for telling, not for starting something new: nothing
  // more than before can be done in it.
  notInitiated: rule('turn', 'Refused in a turn she started herself (ACTIVITY_UNAVAILABLE).',
    ({ turn }) => { if (turn.initiated) throw refuse('ACTIVITY_UNAVAILABLE', '这一条是你自己开口的回合，不能在这里开始或查看活动。'); }),
  // A timed turn does what the person asked for (the channel says so, as Authority handed it out): work may be handed over in it.
  notInitiatedUnlessTimed: rule('turn', 'Refused in a turn she started herself (ACTIVITY_UNAVAILABLE), except a timed one.',
    context => { if (!context.turn.timed) TOOL_RULES.notInitiated(context); }),
  // Looking only: also in the turn that tells work done for a timed intent still open. Authority gives that turn its request
  // (agent.js `input.request`), and no other turn she starts has one.
  notInitiatedUnlessForTimed: rule('turn', 'Refused in a turn she started herself (ACTIVITY_UNAVAILABLE), except a timed one and the one that tells work handed over for a timed intent.',
    context => { if (!context.turn.request) TOOL_RULES.notInitiatedUnlessTimed(context); }),
  // Only a link the person sent in this very message: it is not the model's to choose.
  linkFromThisMessage: rule('request', 'input.url must appear, exactly as given, in what the person wrote in this turn, and not start with "-".',
    ({ declared, input, turn }) => {
      const url = input.url;
      if (typeof url !== 'string' || !url.length || url.length > declared.input.url.schema.maxLength || url.startsWith('-') || !turn.text.includes(url)) throw refuse('INVALID_REQUEST', 'input.url 必须是对方这条消息里出现的视频链接，原样复制，不能改写或自己找链接');
    }),
  // The message itself is the source of what follows (the note is filed under it, and forgetting it removes the note).
  sourceFromEvidence: rule('request', 'The source message is the user observation of this turn, taken from the evidence (in a timed turn: the message the task was set by, from Authority); the model cannot name it.',
    context => {
      const eventId = sourceEvent(context);
      if (!eventId) throw refuse('ACTIVITY_UNAVAILABLE', '这一回合没有对方发来的消息可以作为来源。');
      context.request.sourceEventId = eventId;
    }),
  // The same, where a turn may have no such message (she started it herself, or it is not the bound person's own): the
  // source is then left out, and so is whatever would have been kept under it.
  sourceFromEvidenceIfAny: rule('request', 'The source message, when this turn has a user observation, is taken from the evidence (in a timed turn as above); the model cannot name it.',
    context => {
      const eventId = sourceEvent(context);
      if (eventId) context.request.sourceEventId = eventId;
    }),
  requestBound: rule('request', 'requestId is the execution request\'s own.',
    ({ request, requestId }) => { request.requestId = requestId; }),
  // Whether the channel can send a file in this turn is the bridge's word (agent.js `input.files`), never the model's.
  filesHereBound: rule('request', 'files is set only when the channel says it can send a file in this turn; the model cannot name it.',
    ({ request, turn }) => { if (turn.files === true) request.files = true; }),
  filesHereSaid: rule('result', 'What tells of work under way or of files made says whether a file can be sent in this turn.',
    ({ value, turn }) => isObject(value) && (value.status === 'processing' || value.files || value.made) ? { ...value, files_here: filesHere(turn.files === true) } : value),
  neutralizeExternalText: rule('result', 'Memory-hub note delimiters in returned external text (note, text) are neutralized.',
    ({ value, neutralize }) => isObject(value) ? { ...value, ...Object.fromEntries(['note', 'text'].filter(key => typeof value[key] === 'string').map(key => [key, neutralize(value[key])])) } : value),
  derivedNotEvidence: rule('result', 'The result is marked isNewEvidence:false, isVerbatimUserText:false and kept within the tool output limit.',
    ({ value, boundedContent }) => boundedContent(value)),
  // In words and after the text, where it is read last: the numbers `page` and `pages` alone were passed over. What was read
  // before this run is not known here, so a run that begins at a later page counts from there.
  pagesLeftSaid: rule('result', 'A page of a longer text says which page it is, how many are not read yet (counted over this run) and how to read on.',
    ({ value, declared, input, pagesRead }) => {
      if (!isObject(value) || !Number.isSafeInteger(value.page) || !(value.pages > 1 || value.page > value.pages)) return value;
      const field = input.url === undefined ? 'ref' : 'url', key = field + ' ' + input[field], read = pagesRead.get(key) ?? new Set();
      if (value.page <= value.pages) read.add(value.page);
      pagesRead.set(key, read);
      const from = read.size ? Math.min(...read) : 1, left = Array.from({ length: value.pages }, (_, index) => index + 1).filter(page => !read.has(page) && !(page < from));
      if (!left.length) return value;
      const next = left.find(page => page > value.page) ?? left[0];
      return { ...value, unread: `${value.page > value.pages ? `没有第 ${value.page} 页，一共 ${value.pages} 页` : `这是第 ${value.page}/${value.pages} 页`}，还没读完：还有 ${left.length} 页没读。接着读用 ${declared.action}，同一个 ${field}，page=${next}。没读完就不要说读完了。` };
    }),
  queuedNotDelivered: rule('result', 'The result is marked delivered:false: queued for this reply, not sent.',
    ({ value }) => isObject(value) ? { ...value, delivered: false } : value),
});
