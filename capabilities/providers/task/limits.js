// A task handed over in a chat: every bound of it in one place, plain data.

/** One task (what stops it, whichever comes first): `runMs` from its start; `calls` to a model, pictures looked at
 * included; tokens as the provider reported them: `inputUncached` (input that missed the cache), `inputTotal`, `output`. */
export const TASK = Object.freeze({
  runMs: 20 * 60000, calls: 120, inputUncached: 300000, inputTotal: 4000000, output: 60000,
  /** At this part of any of those five the agent is told, once, to write down what it has and finish (the result is then
   * marked `hurried`). */
  remindAt: 0.75,
  /** The five count over the whole task, however often it asks; but what goes on after an answer has at least this much. */
  resume: Object.freeze({ runMs: 8 * 60000, calls: 40, inputUncached: 100000, inputTotal: 1500000, output: 20000 }),
  /** A task that asked: how long its work directory and the agent's conversation are kept for the answer (never longer
   * than the files it was given), how many a person may have, and the length of a question and of an answer. */
  keepMs: 7 * 86400000, keptPerPerson: 1, askChars: 300, answerChars: 2000,
  /** Output of one call at most (the gateway holds it to its TASK_MAX_TOKENS as well). */
  callOutput: 8192,
  /** From being handed over to the end, the wait in the queue included. */
  deadlineMs: 3 * 3600000,
  /** What is handed in. */
  taskChars: 4000, refs: 8,
  /** The work directory, watched while the agent runs. */
  workBytes: 512 * 1024 ** 2, workEntries: 20000, watchMs: 2000,
  /** What a tool hands back to the agent (characters), one command's time, a picture's size and a question about it. */
  toolChars: 12000, commandMs: 120000, commandMaxMs: 5 * 60000, pictureBytes: 2 * 1024 ** 2, questionChars: 500,
  /** The full result that is kept, and the note for the person inside the job's short text. */
  resultChars: 100000, noteChars: 800, askedNoteChars: 450,
  /** Files for the person: how many, how large each (what is kept and what the channel sends), and how many of those not taken are named. */
  files: 3, fileBytes: 8 * 1024 ** 2, skippedNames: 3,
  /** Reading the result and ending what is left, after the agent stopped. */
  closeMs: 15000,
  /** How long an agent whose model call failed waits for the word that the world is paused. */
  pauseMs: 2500,
});
/** What she is told of files where they come up, by what the channel can do in this very turn (its bridge says so). */
export const filesHere = can => can
  ? '做好的文件这里现在能发：要发哪个，就用 companion_content 的 attach 带上它的 ref，它会跟在你这次说的话后面发出去；有平台回执才算送到。'
  : '这里现在发不了文件：活照做，结果用文字告诉对方；别答应发文件，也别说已经发了。';
/** The five for the next stretch of a task that has used `spent` (with its `ms`). */
export const remaining = (spent, limits = TASK) => ({ ...limits, ...Object.fromEntries(Object.entries(limits.resume).map(([key, least]) => [key, Math.max(least, limits[key] - spent[key === 'runMs' ? 'ms' : key])])) });
/** What stopped a task -> its name in the ceiling record (authority/src/ceilings.js) and the word she is told. */
export const STOPPED = Object.freeze({
  run_time: { ceiling: 'task.run_time', told: '用时到了上限' },
  model_calls: { ceiling: 'task.model_calls', told: '模型调用次数到了上限' },
  input_uncached: { ceiling: 'task.input_uncached', told: '读入的内容量到了上限' },
  input_total: { ceiling: 'task.input_total', told: '读入的内容总量到了上限' },
  output: { ceiling: 'task.output', told: '写出的内容量到了上限' },
  work_size: { ceiling: 'task.work_size', told: '临时文件占用到了上限' },
  spend_tier: { told: '今天的花费到了上限' },
  failed: { told: '中途出错停了' },
});
/** The first of the five token and call bounds that is used up, or null. */
export const usedUp = (spent, limits = TASK) => spent.calls >= limits.calls ? 'model_calls' : spent.inputUncached >= limits.inputUncached ? 'input_uncached' : spent.inputTotal >= limits.inputTotal ? 'input_total' : spent.output >= limits.output ? 'output' : null;
/** How much of the task's budget is gone: the largest part used of any of the five, the time (`ms` since the start) included. */
export const usedPart = (spent, ms, limits = TASK) => Math.max(ms / limits.runMs, ...['calls', 'inputUncached', 'inputTotal', 'output'].map(key => spent[key] / limits[key]));
