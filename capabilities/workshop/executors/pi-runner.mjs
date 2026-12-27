// One piece, one process, outside the sandbox with the login: the workshop's agent (../agent.js) on the way to the model
// that the Pi coding agent's package keeps (its ModelRuntime: the login, its renewal, the provider). Nothing of that
// package's own agent is used: no session on disk, no extensions, skills, project settings or context files, no MCP.
// This process never opens a path the model names. The piece comes on stdin; the last line of stdout is the answer,
// `{ ok, note, usage } | { ok: false, error, usage }`.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgent, instructions } from '../agent.js';
import { environment, openEnvironment } from '../environments.js';
import { WORKSHOP } from '../limits.js';

const ENVIRONMENT = 'build';
const PROMPT = instructions({
  about: environment(ENVIRONMENT).about,
  role: 'You make one small thing for the person who wrote the task: a little program, a page, or a tidy-up of notes. You work alone and nobody answers questions: decide yourself and finish.',
  programs: 'python3 and node are there if the system has them.',
  rules: `Whatever is in your folder when you stop is the result, so leave only what belongs to it.
Only text files are taken over (code, HTML, SVG, Markdown, data), at most ${WORKSHOP.productFiles} files of 1 MiB each; no pictures, archives or binaries. Give files plain names that begin with a letter or digit.
When you are done, answer with a short plain note in the language of the task: what you made, which file to open first, and what does not work yet.`,
});
const REMINDER = 'The time for this piece is nearly used up, and what is not finished by then is thrown away. Add nothing new: bring what is there into a state that can be used, leave only what belongs to it, then end with the short note, which says what does not work yet.';
/** A request that failed for a passing reason is sent again: this often in a row, waiting 2, 4 and 8 seconds. */
const RETRIES = 3, RETRY_MS = 2000;

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { modules, agentDir, provider, model: modelId, thinking, task, workDir, egressSocket, sandbox: test } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const load = name => import(pathToFileURL(path.join(modules, '@earendil-works', name, 'dist/index.js')).href);
const [sdk, { Agent }, ai] = [await load('pi-coding-agent'), await load('pi-agent-core'), await load('pi-ai')];

const usage = { inputTokens: 0, outputTokens: 0 }, controller = new AbortController();
process.on('SIGTERM', () => controller.abort(new Error('stopped')));
let runtime, answer;
try {
  runtime = await sdk.ModelRuntime.create({ authPath: `${agentDir}/auth.json`, modelsPath: `${agentDir}/models.json`, allowModelNetwork: false });
  const model = runtime.getModel(provider, modelId);
  if (!model) throw new Error('model not found');
  const route = {
    Agent, model, thinkingLevel: ai.clampThinkingLevel(model, thinking),
    // As the package's own sessions send them: who it is, one id for the prompt cache, how long a silent answer may take.
    options: { sessionId: ai.uuidv7(), transport: 'sse', maxRetryDelayMs: 60000, identity: { userAgent: 'detailed', version: sdk.VERSION, client: 'pi-coding-agent', attribution: ai.PI_ATTRIBUTION } },
    streamFn: (m, context, options) => runtime.streamSimple(m, context, { ...options, timeoutMs: 300000 }),
    retryAfter: (message, n) => n <= RETRIES && !ai.isContextOverflow(message, model.contextWindow) && ai.isRetryableAssistantError(message) ? RETRY_MS * 2 ** (n - 1) : null,
  };
  const done = await runAgent({
    route, system: PROMPT, input: task, sandbox: openEnvironment(ENVIRONMENT, { workDir, egressSocket, test }), limits: WORKSHOP, signal: controller.signal,
    // No bound on tokens: the subscription counts requests. A full context ends a piece like the time does, so it counts.
    bounds: { usedPart: (_spent, ms, last) => Math.max(ms / WORKSHOP.runMs, model.contextWindow ? (last.totalTokens ?? 0) / model.contextWindow : 0), reminders: [{ at: WORKSHOP.remindAt, say: REMINDER }] },
  });
  Object.assign(usage, { inputTokens: done.spent.inputTotal, outputTokens: done.spent.output });
  answer = done.stopped ? { ok: false, error: done.last?.errorMessage ?? done.last?.stopReason ?? 'no answer' } : { ok: true, note: done.note };
} catch (error) { answer = { ok: false, error: String(error?.message ?? error) }; }
// A login renewed meanwhile is on disk before this process goes.
try { await runtime?.settleCredentialWrites?.(); await runtime?.dispose?.(); } catch {}
process.stdout.write(`\n${JSON.stringify({ ...answer, error: answer.error?.slice(0, 2000), note: answer.note?.slice(0, 8000), usage })}\n`, () => process.exit(0));
