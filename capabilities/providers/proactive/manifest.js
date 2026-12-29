// Declaration only (see ../index.js): data, no behaviour.
export default {
  id: 'proactive', title: '主动开口',
  ability: { does: '对方要你到时候提醒、盯着什么，或你说了晚点再来时，能定一个时间，到点自己来说或接着做', tools: ['remember'] },
  alone: [
    { does: '有件事想换个时候做时，能给自己定个时间，到点为它醒来', tool: 'companion_self', fields: ['timer'] },
    { does: '想找小卡上的谁聊聊，或想拿做好的东西给对方看时，能要一次去那段聊天里开口的机会', tool: 'companion_self', fields: ['reach'], time: 'people' },
  ],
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
