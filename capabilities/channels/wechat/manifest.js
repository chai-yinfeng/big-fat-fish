// Declaration only (see ../index.js): data, no behaviour.
// WeChat, as read from the screen of the official Linux client (capabilities/wechat: the screen driver reads, OCRs and
// types; the bridge speaks to Authority and the executor). She sends text, and files a task made while the driver
// says it can send them (`/health` `files`, driver 0.5.0 on: the bridge says so in each turn); of the person's messages she reads the
// text, the machine description of a sticker's chat thumbnail and of a picture (as the driver opened it, else its thumbnail),
// a voice's transcript, what a card or file
// shows of itself, the text of a file WeChat has saved, and a quote. An account is the remark code the owner
// gave the friend on the phone (Z01, Z02, ...): a conversation without one is never read. A send has no platform
// receipt, only what the driver saw on the screen: never sent again.
export default {
  id: 'wechat', title: '微信',
  expression: { voice: false, images: false, faces: false, stickers: false, split: true, files: true },
  receives: { images: true, voice: false, files: true },
  friends: true, account: '^Z\\d{2}$',
  receipts: 'unreliable',
  // The bridge keeps only opaque hashes of message ids (and its send records) and forgets its own (capabilities/wechat/
  // bridge.js `forgetDispatch` while it runs, dispatch-forget.js `forget` in the offline purge, which stops it).
  forget: { owner: 'companion-wechat', what: 'the dedupe record of the forgotten message (an opaque hash), left as a tombstone; what is kept of it until her morning turn goes' },
  faceNames: [],
  prompt: '这段私聊在微信里。这里能发文字和文件，没有语音、图片、表情包和小表情；文件当时发不发得了，以工具结果或后台事件里写的为准，没写能发就别答应。对方的消息是从屏幕上识别出来的，个别字可能认错；意思读不通时可以自然地问一句，不要装作看懂了。对方发来的图片和表情，你看到的都是机器描述，是缩略图还是点开后的图，以那条消息上写的为准；对方引用了哪句话，那条消息前会有一行引用，名字和内容也是屏幕识别的。对方的语音你听不到，有时会附上微信自动转出的文字，可能听错，不是对方的逐字原话；没附上就只知道对方发了一条语音。对方发来的文件，有时会附上机器取出的文字，没附上就只知道文件名和大小；链接卡片附了网址就可以打开来读，没附可以搜一下；小程序点不开。对方单独发来链接、表情、图片这类没配字的消息，也是在跟你说话，照你看到的自然地回一句，链接要不要打开由你定。没看过的内容不要装作看过，只看了标题简介就照标题简介说。',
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
