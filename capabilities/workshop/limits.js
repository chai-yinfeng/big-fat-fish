// The workshop's bounds and codes: plain data, read by the service, by the client in the conversation executor and by
// the tool of her work time.

/** Every fuse of the workshop in one place. One piece at a time, `runMs` each, `perDay` a Beijing day; what goes in
 * (`task*`, `input*`), what may lie in the work directory meanwhile (`work*`) and what is taken out of it (`product*`).
 * A finished piece nobody collected is dropped after `keepDays`. For the agent (./agent.js): at `remindAt` of the time it
 * is told to finish; what a tool hands back at most (characters), and one command's time, which only the piece's bounds. */
export const WORKSHOP = Object.freeze({
  runMs: 30 * 60000, perDay: 10,
  nameChars: 40, taskChars: 4000, inputFiles: 10, inputBytes: 2 * 1024 ** 2,
  workBytes: 1024 ** 3, workEntries: 50000, watchMs: 2000,
  productFiles: 100, productFileBytes: 1024 ** 2, productBytes: 8 * 1024 ** 2, noteChars: 2000, skippedNames: 30,
  keepDays: 14,
  remindAt: 0.75, toolChars: 50000, commandMs: 30 * 60000, commandMaxMs: 30 * 60000,
});
/** Why a piece was not taken in: another is being made, the day's number is used up, or what was handed in does not fit. */
export const REFUSALS = Object.freeze(['busy', 'daily_limit', 'task_too_long', 'too_many_files', 'files_too_big']);
/** Why a piece was not made. The first five are an executor's (README.md), the rest the service's:
 * the workshop stopped meanwhile, somebody cancelled it, or the work directory grew past its bounds. */
export const FAILURES = Object.freeze(['quota', 'login', 'timeout', 'unavailable', 'failed', 'interrupted', 'cancelled', 'too_big']);
/** The ceilings (authority/src/ceilings.js) a refusal or a failure stands for. */
export const CEILING_OF = Object.freeze({ daily_limit: 'workshop.per_day', task_too_long: 'workshop.input', too_many_files: 'workshop.input', files_too_big: 'workshop.input', timeout: 'workshop.run_time', too_big: 'workshop.work_size' });
