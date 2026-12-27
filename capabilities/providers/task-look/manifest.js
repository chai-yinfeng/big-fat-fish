// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'task-look', title: '交办时看图',
  // A picture the agent of a task looks at (../task): a rendered page of a scan, a photo somebody sent. Same provider and
  // model as `vision`, through the same gateway route marked `purpose: 'task'` (the content service sets it; no tool of
  // the model has a field that reaches it), with a longer answer. Each counts as one of the task's model calls.
  actions: [{ name: 'describe', mode: 'background', model: false, content: null }],
  meter: { kind: 'paid', source: 'gateway', unit: 'calls', units: [], spendCategory: 'vision', perPerson: false, via: { capability: 'vision', purpose: 'task' } },
  credentials: [
    { name: 'provider API key', location: 'model-data/settings.json', holder: 'model-gateway' },
    { name: 'inference token', location: 'service-config/inference.token', holder: 'companion-content' },
  ],
  visibility: 'private',
  outputs: [{ type: 'description', derived: 'machine-description' }],
  runtime: { process: 'companion-content', subprocess: false, network: 'model-gateway' },
  operatorConfig: null,
  config: null,
  forget: { owner: 'companion-content', what: 'nothing of its own: what was seen is in the task\'s work directory and result' },
};
