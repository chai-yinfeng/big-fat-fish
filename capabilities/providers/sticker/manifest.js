// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'sticker', title: '表情识别',
  // The first look at a sticker nobody has sent before (the content service caches what a picture is by its hash,
  // so the same sticker is looked at once). Same provider, model and price as `vision`, through the same gateway
  // route marked `purpose: 'sticker'`; that mark comes only from the content service, never from the model.
  // `content`: the action of Authority's /v1/content this is reached by, the fields it takes besides the scope, and
  // whether a source message comes with it. `sticker` and `name` are the channel's own reading of its platform fields.
  // `collect: false` (only that value): recognise the sticker without collecting it into her library (WeChat: its
  // thumbnail is a screenshot crop whose bytes, and so its hash, differ each time; collecting would fill the owner's
  // review list). A channel field only (`model: false`; the model's describe takes `ref` and `question` alone), and it
  // can only take a side effect away, never add one.
  actions: [{ name: 'describe', mode: 'sync', model: false, content: { action: 'describe', fields: ['ref', 'sticker', 'name', 'collect'], source: 'none' } }],
  // Its own daily count (not vision's): a slot of this ledger row, counted and never refused. The money stays in
  // the spend meter's `vision` category.
  // `via`: counted on another capability's gateway route, told apart there by the `purpose` mark.
  meter: { kind: 'paid', source: 'gateway', unit: 'calls', units: [], spendCategory: 'vision', perPerson: false, via: { capability: 'vision', purpose: 'sticker' } },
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
