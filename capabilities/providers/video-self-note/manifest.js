// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'video-self-note', title: '自己看的摘要',
  // The summary of a video she watches on her own: the call of `video-note`, marked by the content service
  // (`x-companion-run: own`) so that it is counted in this row. The money stays in the `activity` category.
  actions: [{ name: 'summarize', mode: 'background', model: false, content: null }],
  meter: { kind: 'paid', source: 'gateway', unit: 'requests', units: ['inputTokens', 'outputTokens'], spendCategory: 'activity', perPerson: false },
  credentials: [
    { name: 'provider API key', location: 'model-data/settings.json', holder: 'model-gateway' },
    { name: 'inference token', location: 'service-config/inference.token', holder: 'companion-content' },
  ],
  visibility: 'private',
  outputs: [{ type: 'note', derived: 'machine-summary' }],
  runtime: { process: 'companion-content', subprocess: false, network: 'model-gateway' },
  operatorConfig: null,
  config: null,
  forget: { owner: 'companion-content', what: 'the job records of her own conversation' },
};
