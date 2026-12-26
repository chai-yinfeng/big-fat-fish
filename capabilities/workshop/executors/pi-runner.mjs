// One piece, one process: the Pi agent through its SDK (docs/sdk.md of the package), outside the sandbox with the login.
// Its session is in memory, nothing is discovered (extensions, skills, prompts, project settings, context files), and
// it has four tools, whose every access to files and commands is the sandbox's (../sandbox.js): this process never
// opens a path the model names. The piece comes on stdin; the last line of stdout is the answer,
// `{ ok, note, usage } | { ok: false, error, usage }`.
import { pathToFileURL } from 'node:url';
import { createSandbox } from '../sandbox.js';

const WORK = '/work';
const PROMPT = `You make one small thing for the person who wrote the task: a little program, a page, or a tidy-up of notes. You work alone and nobody answers questions: decide yourself and finish.
Your folder is ${WORK}. Whatever is in it when you stop is the result, so leave only what belongs to it. Files the task mentions are already there.
Only text files are taken over (code, HTML, SVG, Markdown, data), at most 100 files of 1 MiB each; no pictures, archives or binaries. Give files plain names that begin with a letter or digit.
Commands run in a sandbox: /tmp is emptied after every command, nothing keeps running once a command returns, and the internet is reachable over HTTP and HTTPS through the proxy already set in the environment. python3 and node are there if the system has them.
When you are done, answer with a short plain note in the language of the task: what you made, which file to open first, and what does not work yet.`;

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { entry, agentDir, provider, model: modelId, thinking, task, workDir, egressSocket, sandbox: given } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const sdk = await import(pathToFileURL(entry).href);
const sandbox = createSandbox({ workDir, egressSocket, ...given });

const usage = { inputTokens: 0, outputTokens: 0 };
let session, runtime, stopped = false;
process.on('SIGTERM', () => { stopped = true; if (session) void session.abort(); });

const files = { readFile: async file => Buffer.from(await sandbox.read(file)), writeFile: (file, text) => sandbox.write(file, text), mkdir: dir => sandbox.mkdir(dir) };
const tools = [
  sdk.createReadToolDefinition(WORK, { operations: { readFile: files.readFile, access: file => sandbox.access(file), detectImageMimeType: async () => null } }),
  sdk.createWriteToolDefinition(WORK, { operations: { writeFile: files.writeFile, mkdir: files.mkdir } }),
  sdk.createEditToolDefinition(WORK, { operations: { readFile: files.readFile, writeFile: files.writeFile, access: file => sandbox.access(file, { write: true }) } }),
  sdk.createBashToolDefinition(WORK, { exposeSessionEnvironment: false, operations: {
    // The environment the agent offers is this process's own and is left where it is.
    async exec(command, _cwd, { onData, signal, timeout }) {
      const late = timeout ? AbortSignal.timeout(timeout * 1000) : null, signals = [signal, late].filter(Boolean);
      try { return { exitCode: await sandbox.shell(command, { onData, signal: signals.length ? AbortSignal.any(signals) : undefined }) }; }
      catch (error) { throw signal?.aborted ? new Error('aborted') : late?.aborted ? new Error(`timeout:${timeout}`) : error?.code === 'too_much_output' ? new Error('The command printed too much and was stopped.') : error; }
    },
  } }),
];
const nothing = {
  getExtensions: () => ({ extensions: [], errors: [], runtime: sdk.createExtensionRuntime() }),
  getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
  getSystemPrompt: () => PROMPT, getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
};
let answer;
try {
  runtime = await sdk.ModelRuntime.create({ authPath: `${agentDir}/auth.json`, modelsPath: `${agentDir}/models.json`, allowModelNetwork: false });
  const model = runtime.getModel(provider, modelId);
  if (!model) throw new Error('model not found');
  ({ session } = await sdk.createAgentSession({
    cwd: WORK, agentDir, model, thinkingLevel: thinking, modelRuntime: runtime, resourceLoader: nothing, tools: ['read', 'write', 'edit', 'bash'], customTools: tools, sessionManager: sdk.SessionManager.inMemory(WORK),
    settingsManager: sdk.SettingsManager.inMemory({ transport: 'sse', cacheWarming: 'off', enableAnalytics: false, images: { blockImages: true }, retry: { enabled: true, maxRetries: 3 } }),
  }));
  let last = null;
  session.subscribe(event => {
    if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
    last = event.message;
    const spent = last.usage ?? {};
    usage.inputTokens += (spent.input ?? 0) + (spent.cacheRead ?? 0) + (spent.cacheWrite ?? 0); usage.outputTokens += spent.output ?? 0;
  });
  if (stopped) throw new Error('stopped');
  await session.prompt(task, { expandPromptTemplates: false });
  const text = (last?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('').trim();
  answer = last?.stopReason === 'stop' ? { ok: true, note: text } : { ok: false, error: last?.errorMessage ?? last?.stopReason ?? 'no answer' };
} catch (error) { answer = { ok: false, error: String(error?.message ?? error) }; }
// A login renewed meanwhile is on disk before this process goes.
try { await runtime?.settleCredentialWrites?.(); session?.dispose(); await runtime?.dispose?.(); } catch {}
process.stdout.write(`\n${JSON.stringify({ ...answer, error: answer.error?.slice(0, 2000), note: answer.note?.slice(0, 8000), usage })}\n`, () => process.exit(0));
