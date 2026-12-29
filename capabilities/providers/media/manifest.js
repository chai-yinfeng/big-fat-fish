// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'media', title: '素材',
  ability: { does: '对方问起你在写什么、想看你做的东西时，能把工作区里的翻出来', where: { field: 'expression.files', yes: '念一段、讲讲，或者发文件', no: '念一段或讲讲，这里发不了文件' } },
  alone: [{ does: '想写点什么、接着上次的做，或把读到的整理下来时，能在工作区里新建、读、改、删文件；那是只属于你的文件夹，下次来还在', tool: 'companion_workspace', time: 'own' }],
  // The files of a conversation as the channel and the model handle them (capabilities/media/service.js): the channel
  // brings one in (`ingest`), reads one back to send it (`asset`) and collects what the reply queued (`pending`); the
  // model queues a picture, a sticker or a file a task made for this reply (`attach`; a file only where the channel can send one,
  // which `files` says), which is never a delivery.
  // Something she made herself in her workspace is not in this store: `mine` lists and reads it on the executor's own disk
  // (`content: null`; capabilities/conversation/tools.js), and `attach` of one first puts its bytes here (`ownFile`, by the
  // executor, never the model) as a file like a task's.
  actions: [
    { name: 'ingest', mode: 'sync', model: false, content: { action: 'ingest', fields: ['kind', 'data', 'name', 'sourceEventId'], source: 'required' } },
    { name: 'asset', mode: 'sync', model: false, content: { action: 'asset', fields: ['ref'], source: 'none' } },
    { name: 'attach', mode: 'sync', model: { tool: 'companion_content', input: { ref: { required: true } }, rules: ['scopeBound', 'worldGuard', 'requestBound', 'filesHereBound', 'queuedNotDelivered', 'derivedNotEvidence'] }, content: { action: 'attach', fields: ['ref', 'requestId', 'files'], source: 'none' } },
    { name: 'mine', mode: 'sync', model: { tool: 'companion_content', input: { ref: { required: false }, page: { required: false } }, rules: ['scopeBound', 'worldGuard', 'pagesLeftSaid', 'neutralizeExternalText', 'derivedNotEvidence'] }, content: null },
    { name: 'own', mode: 'sync', model: false, content: { action: 'ownFile', fields: ['name', 'data', 'sourceEventId', 'requestId'], source: 'optional' } },
    { name: 'pending', mode: 'sync', model: false, content: { action: 'pending', fields: ['requestId'], source: 'none' } },
  ],
  // Not metered: no ledger row.
  meter: null,
  credentials: [],
  visibility: 'private',
  outputs: [{ type: 'artifact', derived: null }],
  runtime: { process: 'companion-content', subprocess: false, network: false },
  operatorConfig: null,
  config: null,
  forget: { owner: 'companion-content', what: 'the files brought in with the forgotten message and everything derived from them' },
};
