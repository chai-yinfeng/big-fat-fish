// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'vision', title: '看图',
  ability: { does: '对方发来图时，能看，问到细节能再细看一遍', needs: 'receives.images' },
  // `model`: the model tool this action is offered through, the fields the model may give and the named rules of the
  // tool layer that apply (capabilities/conversation/tool-rules.js). `content`: the /v1/content action behind it.
  actions: [{ name: 'describe', mode: 'sync', model: { tool: 'companion_content', input: { ref: { required: true }, question: { required: false } }, rules: ['scopeBound', 'worldGuard', 'derivedNotEvidence'] }, content: { action: 'describe', fields: ['ref', 'question'], source: 'none' } }],
  // The daily count is still kept in the gateway's capability-usage.json (`legacyCounter`), which the
  // previous release also reads; the ledger shows that number and adds outcome, cost and time.
  meter: { kind: 'paid', source: 'gateway', unit: 'calls', units: [], legacyCounter: 'visionCalls', spendCategory: 'vision', perPerson: false },
  credentials: [
    { name: 'provider API key', location: 'model-data/settings.json', holder: 'model-gateway' },
    { name: 'inference token', location: 'service-config/inference.token', holder: 'companion-content' },
  ],
  visibility: 'private',
  outputs: [{ type: 'description', derived: 'machine-description' }],
  runtime: { process: 'companion-content', subprocess: false, network: 'model-gateway' },
  operatorConfig: null,
  config: null,
  forget: { owner: 'companion-content', what: 'descriptions derived from the forgotten picture' },
};
