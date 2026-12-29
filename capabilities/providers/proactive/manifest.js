// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'proactive', title: '主动开口',
  ability: { does: '定一个时间，到时候自己来说，或接着做一步', tools: ['remember'] },
  // A turn she starts herself (an initiated run): driven by Authority and the channel, not called by the model.
  actions: [{ name: 'turn', mode: 'sync', model: false, content: null }],
  // Counted by the model gateway, one per chat-completion request of an initiated run (the executor marks them),
  // with the tokens the provider reported. Its own spend category; refused only once the daily cap is used up. How
  // often she may start is Authority's to decide.
  meter: { kind: 'paid', source: 'gateway', unit: 'requests', units: ['inputTokens', 'outputTokens'], spendCategory: 'proactive', perPerson: false },
  credentials: [
    { name: 'provider API key', location: 'model-data/settings.json', holder: 'model-gateway' },
    { name: 'inference token', location: 'service-config/inference.token', holder: 'companion-conversation' },
  ],
  visibility: 'private',
  outputs: [{ type: 'reply', derived: null }],
  runtime: { process: 'companion-conversation', subprocess: false, network: 'model-gateway' },
  operatorConfig: null,
  config: null,
  forget: { owner: 'companion-conversation', what: 'session files of the conversations the forgotten message was in' },
};
