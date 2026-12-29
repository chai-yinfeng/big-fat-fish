// Declaration only (see ../index.js): data, no behaviour. The service is capabilities/workshop.
export default {
  id: 'workshop', title: '工坊（走订阅额度）',
  alone: [{ does: '想要一件自己写着费劲的东西（小程序、网页）时，能交给工坊去做，下次来时成品在 projects/ 里', tool: 'companion_workspace', fields: ['make'], time: 'own', needs: 'workshop' }],
  // One thing she hands over in her own time and collects in a later one: a tool of that time only
  // (companion_workspace `make`, capabilities/conversation/tools.js) reaches it, no tool of a conversation with anybody.
  actions: [{ name: 'make', mode: 'background', model: false, content: null }],
  // Counted by the conversation executor when it takes a finished piece in (so under the day it was taken in). No money: the
  // work is paid by a subscription of its own, so the tokens are only shown.
  meter: { kind: 'local', source: 'reported', unit: 'calls', units: ['inputTokens', 'outputTokens'], spendCategory: null, perPerson: false },
  // Its login is the workshop's alone, outside the data root and the sandbox; nothing of it is in the companion's hands.
  credentials: [],
  visibility: 'private',
  outputs: [{ type: 'files', derived: 'external-content' }],
  runtime: { process: 'companion-workshop', subprocess: true, network: 'public hosts over 80 and 443 through its egress proxy', sandbox: 'bwrap' },
  // Where the workshop is; absent: there is none, and she is not offered it.
  operatorConfig: 'operator/workshop.json',
  config: { file: 'operator/workshop.json', module: 'capabilities/workshop/config.js', load: 'loadClientConfig' },
  forget: { owner: 'authority', what: 'the record that she had something made (its files are in her workspace, which is not part of any conversation)' },
};
