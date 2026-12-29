import test from 'node:test';
import assert from 'node:assert/strict';
import { channel, channelPrompt, channelGroupPrompt, CHANNEL_PROMPT_CHARS } from '../index.js';

test('WeChat: text and files, friends by remark code, receipts unreliable, groups with their own short text-only part, and her input says the text is OCR', () => {
  const wechat = channel('wechat');
  assert.deepEqual(wechat.expression, { voice: false, images: false, faces: false, stickers: false, split: true, files: true });
  assert.deepEqual(wechat.receives, { images: true, voice: false, files: true });
  assert.deepEqual([wechat.friends, wechat.receipts, wechat.groups, wechat.testOnly], [true, 'unreliable', true, false]);
  assert.ok(wechat.groupPrompt.startsWith('这是微信里的一个群') && wechat.groupPrompt.includes('只能发文字') && wechat.groupPrompt.includes('要短') && wechat.groupPrompt.length <= CHANNEL_PROMPT_CHARS && !/\n|<<<|>>>|记忆中枢/.test(wechat.groupPrompt));
  const account = new RegExp(wechat.account, 'u');
  assert.ok(['Z00', 'Z01', 'Z99'].every(code => account.test(code)));
  assert.ok(['Z1', 'Z001', 'z01', 'Y01', 'Z01 妈妈', '妈妈', ''].every(code => !account.test(code)));
  assert.ok(wechat.prompt.length <= CHANNEL_PROMPT_CHARS && wechat.prompt.startsWith('这段私聊在微信里'));
  assert.equal(channelPrompt('wechat'), wechat.prompt); assert.equal(channelGroupPrompt('wechat'), wechat.groupPrompt);
  assert.deepEqual(wechat.turnPolicy, { ocr: '[渠道事实：微信消息由屏幕识别读出，个别字可能识别错。]' });
  // The bridge is a party of every cleanup of this channel (with its executor), and the offline purge stops and calls it.
  assert.equal(wechat.forget.owner, 'companion-wechat');
});

test('WeChat\'s private part says what she reads of the person\'s pictures, stickers and quotes, and what she can send: text and files', () => {
  const { prompt, expression } = channel('wechat');
  assert.ok(prompt.includes('是缩略图还是点开后的图，以那条消息上写的为准') && prompt.includes('一行引用') && prompt.includes('能发文字和文件，没有语音、图片、表情包和小表情') && prompt.includes('没写能发就别答应'));
  assert.ok([prompt, channel('qq').prompt].every(text => text.includes('没配字的消息，也是在跟你说话，照你看到的自然地回一句，链接要不要打开由你定') && text.includes('没看过的内容不要装作看过')));
  assert.equal(expression.images, false, 'what she sends: unchanged');
});
