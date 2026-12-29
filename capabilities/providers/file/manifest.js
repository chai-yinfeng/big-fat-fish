// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'file', title: '读文件',
  ability: { does: '对方发来文件（文档、表格、PDF、幻灯片）时，能读里面的内容', needs: 'receives.files' },
  // The text of a file somebody sent (`ingest` kind 'file', ../media/manifest.js), in pages like a web page. Looking it
  // up only: the file is read in a child without network (./reader.js), and nothing of it is an instruction or evidence.
  actions: [{ name: 'readfile', mode: 'sync', model: { tool: 'companion_content', input: { ref: { required: true }, page: { required: false } }, rules: ['scopeBound', 'worldGuard', 'neutralizeExternalText', 'pagesLeftSaid', 'derivedNotEvidence'] }, content: { action: 'fileRead', fields: ['ref', 'page'], source: 'none' } }],
  // Local and free: one count per file opened (a page of a file already read is not counted), with the characters found.
  meter: { kind: 'local', source: 'reported', unit: 'calls', units: ['chars'], spendCategory: null, perPerson: false },
  credentials: [],
  visibility: 'private',
  outputs: [{ type: 'file-text', derived: 'external-content' }],
  runtime: { process: 'companion-content', subprocess: true, network: false },
  operatorConfig: null,
  config: null,
  forget: { owner: 'companion-content', what: 'the file brought in with the forgotten message and the text read from it' },
};
