// The one agent of everything that is made or worked out here: a chat's task (../providers/task) and a piece of the
// workshop (./executors/pi-runner.mjs) run this same loop with the same tools. What differs is given: the route (whose
// model, over what, in which process), the sandbox of an environment (./environments.js), the bounds, and the part of
// the instructions about that kind of work.
//
// The loop is pi-agent-core's. It is not imported here: the two processes have versions of their own, and the route
// brings the class. This process opens no path the model names: every file and command is a child in the sandbox, and no
// credential is in there.
import path from 'node:path';

export const WORK = '/work';
const CUT_OFF = 'Your last answer was cut off at the length limit. Put long text into files in several steps, then end with the short note.';
/** The instructions: `role` and `rules` are the kind of work's own; `about` the environment's word on its network;
 * `programs`: what there is to run. */
export const instructions = ({ role, about, programs, rules }) => `${role}
Your folder is ${WORK}. The files the task mentions are already there.
Commands run in a sandbox ${about}. /tmp is emptied after every command and nothing keeps running once a command returns. ${programs}
${rules}`;

const said = text => ({ content: [{ type: 'text', text }] });
/** A path the model names, as the sandbox sees it. What it may reach is the sandbox's business. */
const inWork = value => path.posix.resolve(WORK, String(value));
const textOf = message => (message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('').trim();
/** The end of what a command printed, at most `chars`. */
const tail = (text, chars) => text.length > chars ? `[… ${text.length - chars} characters left out]\n${text.slice(-chars)}` : text;

function createTools({ sandbox, look, ask, limits }) {
  const string = (description, extra = {}) => ({ type: 'string', description, ...extra });
  const tool = (name, description, properties, required, execute) => ({ name, label: name, description, parameters: { type: 'object', additionalProperties: false, properties, required }, executionMode: 'sequential', execute: async (_id, params, signal) => said(await execute(params, signal)) });
  const file = string('path, relative to your folder');
  const whole = async (name, signal) => { try { return await sandbox.read(inWork(name), { signal }); } catch (error) { if (signal?.aborted) throw error; throw new Error(error?.code === 'too_much_output' ? 'The file is too large to read whole; use a command on it.' : `Cannot read it: ${error.message}`); } };
  return [
    tool('read', `Reads a text file, at most ${limits.toolChars} characters at a time.`, { path: file, offset: { type: 'integer', minimum: 1, description: 'first line, from 1' }, limit: { type: 'integer', minimum: 1, description: 'how many lines' } }, ['path'], async (params, signal) => {
      const lines = (await whole(params.path, signal)).split('\n'), from = (params.offset ?? 1) - 1, part = lines.slice(from, params.limit ? from + params.limit : undefined).join('\n');
      if (part.length <= limits.toolChars) return part || '(empty)';
      const shown = part.slice(0, limits.toolChars);
      return `${shown}\n[cut here, in line ${from + shown.split('\n').length} of ${lines.length}; go on with offset]`;
    }),
    tool('write', 'Writes a text file, replacing what was there; directories are made.', { path: file, content: string('the whole text') }, ['path', 'content'], async (params, signal) => {
      const target = inWork(params.path);
      await sandbox.mkdir(path.posix.dirname(target)); await sandbox.write(target, params.content, { signal });
      return `Written: ${params.content.length} characters.`;
    }),
    tool('edit', 'Replaces one passage of a text file. The old text must be in it exactly once.', { path: file, old: string('the passage as it is now', { minLength: 1 }), new: string('what takes its place') }, ['path', 'old', 'new'], async (params, signal) => {
      const parts = (await whole(params.path, signal)).split(params.old);
      if (parts.length !== 2) throw new Error(parts.length === 1 ? 'The old text is not in the file.' : `The old text is in the file ${parts.length - 1} times; give more of it.`);
      await sandbox.write(inWork(params.path), parts.join(params.new), { signal });
      return 'Replaced.';
    }),
    tool('bash', `Runs a line of bash in your folder; you get the end of what it prints (${limits.toolChars} characters).`, { command: string('the command', { minLength: 1 }), timeout: { type: 'integer', minimum: 1, maximum: limits.commandMaxMs / 1000, description: `seconds, ${limits.commandMs / 1000} when not given` } }, ['command'], async (params, signal) => {
      const late = AbortSignal.timeout((params.timeout ? params.timeout * 1000 : limits.commandMs)), keep = limits.toolChars * 4;
      let printed = Buffer.alloc(0), dropped = false, code;
      const onData = chunk => { printed = Buffer.concat([printed, chunk]); if (printed.length > keep) { printed = printed.subarray(-keep); dropped = true; } };
      const output = () => tail(printed.toString('utf8'), limits.toolChars) + (dropped ? '\n[only the end is shown]' : '');
      try { code = await sandbox.shell(params.command, { onData, signal: signal ? AbortSignal.any([signal, late]) : late }); }
      catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(late.aborted ? `Stopped: it took too long.\n${output()}` : error?.code === 'too_much_output' ? 'Stopped: it printed too much. Write to a file instead.' : 'The command could not be run.');
      }
      return `${output() || '(no output)'}${code === 0 ? '' : `\n[exit code ${code}]`}`;
    }),
    ...(look ? [tool('look', 'Asks a vision model about a picture in your folder.', { path: file, question: string('what you want to know, e.g. "write out all text on this page, tables as Markdown"', { minLength: 1, maxLength: limits.questionChars }) }, ['path', 'question'], async (params, signal) => look(inWork(params.path), params.question, signal))] : []),
    ...(ask ? [tool('ask', 'Asks the person one question and ends your work here; it goes on when they answer.', { question: string('the one question, in the language of the task', { minLength: 1, maxLength: limits.askChars }) }, ['question'], async params => { await ask(params.question); return 'Asked.'; })] : []),
  ];
}

/** Waits, or rejects with the signal's reason. */
const pause = (ms, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const stop = () => { clearTimeout(timer); reject(signal.reason); }, timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});

/**
 * Runs one piece of work to its end.
 * - `route`: `{ Agent, model, streamFn, thinkingLevel, retryAfter?, options? }`: pi-agent-core's class, the model, the way to it;
 *   `retryAfter(message, n)` -> how long to wait before a request that failed `n` times in a row is sent again, or null;
 *   `options`: more for the class.
 * - `system`: ./instructions; `input`: the task. `sandbox`: createSandbox's.
 * - `look`: absent, or `{ ask({ imageBase64, mime, question, signal }) -> { description, truncated, usage }, imageMime }`:
 *   a vision model, and what tells a picture's type (throws for anything else).
 * - `ask`: absent, or `async question => ...`: the agent may end with a question to the person; throws when it may not yet.
 *   `messages`: what an agent that asked had said and seen; `input` is then what goes on from there.
 * - `limits`: `toolChars`, `commandMs`, `commandMaxMs` and, with `look`, `pictureBytes`, `questionChars`, with `ask`, `askChars`.
 * - `bounds`: `usedUp(spent)` -> which bound is used up, or null; `usedPart(spent, ms, usage)` -> how much of the budget
 *   is gone, 0 to 1 (`usage`: the last turn's); `callOutput(spent)` -> output one call may have, or undefined;
 *   `reminders`: `[{ at, say }]`, each said once when that part is gone (of several passed in one turn only the last);
 *   the last one tells it to finish.
 * - `halt`: a signal that ends the work where it stands; its reason is the word `stopped` gets. `signal`: gives it up.
 * -> `{ stopped, asked, hurried, last, note, spent, messages }`: `asked`: its question, or null; `stopped` null when the agent finished or asked by itself, else 'failed' or the
 * word of a bound; `hurried`: it was told to finish, so parts may be missing; `last`: its last message; `note`: its
 * closing words, '' when it did not finish; `spent`: by this run alone. Rejects only with `signal`'s reason. When it settles, nothing of it runs.
 */
export async function runAgent({ route, system, input, sandbox, look = null, ask = null, messages = [], limits, bounds = {}, halt = null, signal }) {
  const { usedUp = () => null, usedPart = () => 0, callOutput = () => undefined, reminders = [] } = bounds;
  const spent = { calls: 0, inputUncached: 0, inputTotal: 0, output: 0, looks: 0 }, from = Date.now(), over = new AbortController();
  let stopped = null, asked = null, told = 0, failures = 0;
  const count = (uncached, total, output) => { spent.inputUncached += uncached; spent.inputTotal += total; spent.output += output; };
  const stop = why => { stopped ??= why; over.abort(new Error(why)); agent.abort(); };
  const seen = async (file, question, inner) => {
    // The model calls its loop still has are not taken by pictures asked for in one turn.
    if (usedUp(spent)) throw new Error('The budget of this task is used up.');
    let image;
    try { image = await sandbox.bytes(file, { signal: inner, maxBytes: limits.pictureBytes }); }
    catch (error) { if (inner?.aborted) throw error; throw new Error(error?.code === 'too_much_output' ? 'The picture is larger than 2 MiB; scale it down first.' : 'Cannot read that file.'); }
    if (!image.length || image.length > limits.pictureBytes) throw new Error(image.length ? 'The picture is larger than 2 MiB; scale it down first.' : 'The file is empty.');
    let mime; try { mime = look.imageMime(image); } catch { throw new Error('Not a picture this can look at (JPEG, PNG, GIF or WebP).'); }
    spent.calls++; spent.looks++;
    let answer;
    try { answer = await look.ask({ imageBase64: image.toString('base64'), mime, question, signal: inner }); }
    catch (error) {
      if (inner?.aborted) throw error;
      if (error?.code === 'CONTENT_SPEND_RESTRICTED') { stop('spend_tier'); throw new Error('The budget is used up.'); }
      throw new Error('The picture could not be looked at this time.');
    }
    const number = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
    count(number(answer.usage?.prompt_tokens), number(answer.usage?.prompt_tokens), number(answer.usage?.completion_tokens));
    return `${answer.description}${answer.truncated ? '\n[cut off here: ask about a smaller part of the picture]' : ''}`;
  };
  const { Agent, model, thinkingLevel, retryAfter = () => null, options = {} } = route;
  const agent = new Agent({
    ...options, toolExecution: 'sequential',
    initialState: { systemPrompt: system, model, thinkingLevel, messages, tools: createTools({ sandbox, look: look && seen, ask: ask && (async question => { await ask(question); asked = question; }), limits }) },
    streamFn: (m, context, given) => { spent.calls++; const maxTokens = callOutput(spent); return route.streamFn(m, context, maxTokens === undefined ? given : { ...given, maxTokens }); },
    finishTurn: ({ message, toolResults }) => {
      const usage = message.usage ?? {}, uncached = (usage.input ?? 0) + (usage.cacheWrite ?? 0);
      count(uncached, uncached + (usage.cacheRead ?? 0), usage.output ?? 0);
      if (message.stopReason === 'error' || message.stopReason === 'aborted') return;
      // An answer without a tool call that was not cut off is the end of the work, whatever it used.
      if (message.stopReason !== 'length' && !toolResults.length) return;
      if (asked !== null) return { action: 'end' };
      const bound = usedUp(spent);
      if (bound) { stopped ??= bound; return { action: 'end' }; }
      const words = message.stopReason === 'length' && !toolResults.length ? [CUT_OFF] : [];
      const part = usedPart(spent, Date.now() - from, usage), passed = reminders.filter(({ at }) => part >= at).length;
      if (passed > told) { told = passed; words.push(reminders[told - 1].say); }
      if (words.length) agent.steer({ role: 'user', content: [{ type: 'text', text: words.join('\n') }], timestamp: Date.now() });
    },
  });
  // Failed requests in a row.
  agent.subscribe(({ type, message }) => { if (type === 'message_end' && message.role === 'assistant') failures = message.stopReason === 'error' ? failures + 1 : 0; });
  const last = () => agent.state.messages.findLast(message => message.role === 'assistant');
  const onAbort = () => { over.abort(signal.reason); agent.abort(); }, onHalt = () => stop(halt.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', onAbort, { once: true }); halt?.addEventListener('abort', onHalt, { once: true });
  try {
    if (halt?.aborted) onHalt();
    else await agent.prompt(input);
    // A request that failed for a passing reason is sent again: its empty answer goes, and the loop takes up from there.
    while (!over.signal.aborted) {
      const message = last(), wait = message?.stopReason === 'error' ? retryAfter(message, failures) : null;
      if (wait === null) break;
      await pause(wait, over.signal).catch(() => {});
      if (over.signal.aborted) break;
      agent.state.messages = agent.state.messages.slice(0, agent.state.messages.lastIndexOf(message));
      await agent.continue();
    }
  } finally { signal.removeEventListener('abort', onAbort); halt?.removeEventListener('abort', onHalt); }
  signal.throwIfAborted();
  const message = last();
  if (!stopped && asked === null && message?.stopReason !== 'stop') stopped = 'failed';
  // The instructions are not among the messages: who goes on with them says them anew.
  return { stopped, asked: stopped ? null : asked, messages: agent.state.messages.filter(({ role }) => role !== 'system'), hurried: reminders.length > 0 && told === reminders.length, last: message, note: stopped ? '' : textOf(message), spent };
}
