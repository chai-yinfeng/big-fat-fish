// Declaration only (see ../index.js): data, no behaviour.
// WeChat, as read from the screen of the official Linux client (capabilities/wechat: the screen driver reads, OCRs and
// types; the bridge speaks to Authority and the executor). Text only for now. An account is the remark code the owner
// gave the friend on the phone (Z01, Z02, ...): a conversation without one is never read. A send has no platform
// receipt, only what the driver saw on the screen: never sent again.
export default {
  id: 'wechat', title: '微信',
  expression: { voice: false, images: false, faces: false, stickers: false, split: true },
  friends: true, account: '^Z\\d{2}$',
  receipts: 'unreliable',
  // Not yet: null until the bridge ships. The bridge keeps only opaque hashes of message ids (and its send records),
  // and can forget them (capabilities/wechat/bridge.js `forgetDispatch`, dispatch-forget.js `forget`), but a declared
  // owner must also be a unit the offline purge stops and calls (deploy/authority/purge-execution.mjs), and the release
  // does not carry capabilities/wechat yet. When it does, this becomes:
  //   { owner: 'companion-wechat', what: 'the dedupe record of the forgotten message (an opaque hash), left as a tombstone' }
  forget: null,
  faceNames: [],
  prompt: '这段私聊在微信里。这里只能发文字：没有语音、图片、表情包和小表情。对方的消息是从屏幕上识别出来的，个别字可能认错；意思读不通时可以自然地问一句，不要装作看懂了。对方发来的图片、语音、卡片和表情你看不到也听不到，只会知道对方发了这样一条。',
  // Group conversations: she listens only in the groups the operator enabled (Authority's `enableGroup`); the bridge
  // also lets her look in on their talk now and then (a heartbeat) and say something only if she wants to.
  groups: true,
  // The channel's part of the system message of a group run (in place of `prompt`, which speaks of a private chat).
  groupPrompt: '这是微信里的一个群。这里只能发文字：没有语音、图片、表情包和小表情。群里的话是从屏幕上识别出来的，个别字可能认错。群里的回复要短：一次尽量不超过 60 个字。',
  turnPolicy: {
    // Added to every turn's input by the bridge: what she reads is OCR, not the platform's own text.
    ocr: '[渠道事实：微信消息由屏幕识别读出，个别字可能识别错。]',
  },
  testOnly: false,
};
