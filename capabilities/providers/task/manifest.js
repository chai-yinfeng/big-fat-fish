// Declaration only (see ../index.js): data, no behaviour. The implementation is ./provider.js, run by the content service.
export default {
  id: 'task', title: '交办的活',
  ability: { does: '对方有花时间的活（读扫描件、算表格、对照材料、整理长东西）时，能交到后台做，做完来说', where: { field: 'expression.files', yes: '，做好的文件可以发给对方', no: '，结果用文字说' } },
  // A piece of work that takes time, handed to an agent in a sandbox by the person's conversation (anyone Authority
  // admitted, each in their own private conversation). `model` as in ../video/manifest.js: changing a `description` or a
  // `schema` changes the tool definition (prompt cache).
  actions: [
    { name: 'start', mode: 'background', content: { action: 'activity', fields: ['capability', 'activity', 'input', 'sourceEventId', 'requestId'], source: 'required' }, model: { tool: 'companion_activity',
      description: 'hands a piece of work that takes time to a helper with a sandboxed computer and no internet (background work: say now that you will go and do it; you are told when it is done). Read files with readfile first; hand over only what that cannot do: a scan or a file without a text layer (no_text_layer), calculating or comparing in spreadsheets, checking several files against each other, a long tidy-up. It gives back text and, only when task asks for them, up to 3 files (txt, md, csv, xlsx; pdf, docx and pptx only in simple cases); the answer says whether files can be sent here',
      input: {
        task: { required: true, schema: { type: 'string', maxLength: 4000 }, description: 'what to do and what the result should look like. The helper sees only this and the files, nothing of the conversation, so say everything it needs, without names or private matters it does not.' },
        refs: { required: false, schema: { type: 'string', maxLength: 512 }, description: 'the refs of the files or pictures of this conversation it needs, copied exactly, separated by spaces (at most 8); leave out when it needs none.' },
      }, rules: ['scopeBound', 'worldGuard', 'notInitiatedUnlessTimed', 'sourceFromEvidence', 'requestBound', 'neutralizeExternalText', 'filesHereSaid', 'derivedNotEvidence'] } },
    { name: 'continue', mode: 'background', content: { action: 'activity', fields: ['capability', 'activity', 'input', 'sourceEventId', 'requestId'], source: 'required' }, model: { tool: 'companion_activity',
      description: 'goes on with the piece of work that stopped to ask something, once the person has answered or sent what was missing (kept for 7 days; if they say never mind, just leave it)',
      input: {
        answer: { required: true, schema: { type: 'string', maxLength: 2000 }, description: 'the person\'s answer, with everything the helper needs from it.' },
        refs: { required: false, schema: { type: 'string', maxLength: 512 }, description: 'the refs of files or pictures they sent for it.' },
      }, rules: ['scopeBound', 'worldGuard', 'notInitiatedUnlessTimed', 'sourceFromEvidence', 'requestBound', 'neutralizeExternalText', 'filesHereSaid', 'derivedNotEvidence'] } },
    { name: 'status', mode: 'sync', content: { action: 'activity', fields: ['capability', 'activity', 'input'], source: 'none' }, model: { tool: 'companion_activity',
      description: 'tells how the piece of work this conversation handed over last is going, and which files earlier ones made', input: {}, rules: ['scopeBound', 'worldGuard', 'notInitiatedUnlessForTimed', 'neutralizeExternalText', 'filesHereSaid', 'derivedNotEvidence'] } },
    { name: 'page', mode: 'sync', content: { action: 'activity', fields: ['capability', 'activity', 'input'], source: 'none' }, model: { tool: 'companion_activity',
      description: 'reads the full result of the newest finished piece of work of this conversation, a page at a time',
      input: { result_page: { required: false, schema: { type: 'integer', minimum: 1 }, description: 'which page, from 1.', max: 999 } }, rules: ['scopeBound', 'worldGuard', 'notInitiatedUnlessForTimed', 'neutralizeExternalText', 'filesHereSaid', 'derivedNotEvidence'] } },
  ],
  // Counted by the gateway: one request per completion of the agent (/v1/chat/completions marked `x-companion-run: task`),
  // under the person who asked. How many tasks there were is in the background jobs, not here.
  meter: { kind: 'paid', source: 'gateway', unit: 'requests', units: ['inputTokens', 'outputTokens'], spendCategory: 'task', perPerson: false },
  credentials: [
    { name: 'provider API key', location: 'model-data/settings.json', holder: 'model-gateway' },
    { name: 'inference token', location: 'service-config/inference.token', holder: 'companion-content' },
  ],
  visibility: 'private',
  outputs: [{ type: 'task-result', derived: 'machine-result' }, { type: 'task-file', derived: 'machine-result' }],
  // The agent loop is in the content service; every file and command of it is a child in bubblewrap without a network.
  // Without a usable bubblewrap the capability is off.
  runtime: { process: 'companion-content', subprocess: true, network: 'model-gateway', sandbox: 'bwrap' },
  operatorConfig: null,
  config: null,
  forget: { owner: 'companion-content', what: 'the job and the result registered under the forgotten message, a result made from a forgotten file, the files that work made, and what is kept of a task that waits for an answer when any message it rests on is forgotten' },
};
