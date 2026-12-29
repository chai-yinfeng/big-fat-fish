// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'web-self', title: '自己联网',
  alone: [{ does: '好奇什么、想弄清一件事时，能上网搜，再打开搜到的一页来读', tool: 'companion_content', fields: ['search', 'read'] }],
  // A search or a page read she makes on her own, in her own conversation (person:self):
  // the calls of `web`, marked by the content service (`purpose: 'self'`) so that they are counted in this row. The
  // content service sets the mark from the scope Authority bound (its person), never from anything the model sends:
  // no model tool has a field that reaches `purpose`. Not something the model calls by this name.
  actions: [
    { name: 'search', mode: 'sync', model: false, content: null },
    { name: 'read', mode: 'sync', model: false, content: null },
  ],
  // Its own daily count (not web's legacy counter): a slot of this ledger row per call, counted and never refused.
  // The money stays in the spend meter's `web` category.
  meter: { kind: 'paid', source: 'gateway', unit: 'calls', units: [], spendCategory: 'web', perPerson: false, via: { capability: 'web', purpose: 'self' } },
  credentials: [
    { name: 'provider API key', location: 'model-data/settings.json', holder: 'model-gateway' },
    { name: 'inference token', location: 'service-config/inference.token', holder: 'companion-content' },
  ],
  visibility: 'private',
  outputs: [{ type: 'search-results', derived: 'external-content' }, { type: 'page', derived: 'external-content' }],
  runtime: { process: 'companion-content', subprocess: false, network: 'model-gateway' },
  operatorConfig: null,
  config: null,
  // What she reads on her own is of no person, and a page she reads there is filed under no message.
  forget: { owner: 'companion-content', what: 'nothing of a person: a page she reads in her own conversation is filed under no message' },
};
