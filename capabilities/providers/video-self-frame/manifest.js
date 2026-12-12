// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'video-self-frame', title: '自己看的静帧',
  // A still of a video she watches on her own that has no usable voice: the call of `video-frame` with a mark of its own
  // (`purpose: 'self-frame'`), so that it is counted in this row. The money stays in the `vision` category.
  actions: [{ name: 'describe', mode: 'background', model: false, content: null }],
  meter: { kind: 'paid', source: 'gateway', unit: 'calls', units: [], spendCategory: 'vision', perPerson: false, via: { capability: 'vision', purpose: 'self-frame' } },
  credentials: [
    { name: 'provider API key', location: 'model-data/settings.json', holder: 'model-gateway' },
    { name: 'inference token', location: 'service-config/inference.token', holder: 'companion-content' },
  ],
  visibility: 'private',
  outputs: [{ type: 'description', derived: 'machine-description' }],
  runtime: { process: 'companion-content', subprocess: false, network: 'model-gateway' },
  operatorConfig: null,
  config: null,
  forget: { owner: 'companion-content', what: 'the job records of her own conversation' },
};
