import test from 'node:test';
import assert from 'node:assert/strict';
import { channel, channelPrompt, channelGroupPrompt, CHANNEL_PROMPT_CHARS } from '../index.js';

test('WeChat: text only, friends by remark code, receipts unreliable, no groups, and her input says the text is OCR', () => {
  const wechat = channel('wechat');
  assert.deepEqual(wechat.expression, { voice: false, images: false, faces: false, stickers: false, split: true });
  assert.deepEqual([wechat.friends, wechat.receipts, wechat.groups, wechat.groupPrompt, wechat.testOnly], [true, 'unreliable', false, '', false]);
  const account = new RegExp(wechat.account, 'u');
  assert.ok(['Z00', 'Z01', 'Z99'].every(code => account.test(code)));
  assert.ok(['Z1', 'Z001', 'z01', 'Y01', 'Z01 妈妈', '妈妈', ''].every(code => !account.test(code)));
  assert.ok(wechat.prompt.length <= CHANNEL_PROMPT_CHARS && wechat.prompt.startsWith('这段私聊在微信里'));
  assert.equal(channelPrompt('wechat'), wechat.prompt); assert.equal(channelGroupPrompt('wechat'), '');
  assert.deepEqual(wechat.turnPolicy, { ocr: '[渠道事实：微信消息由屏幕识别读出，个别字可能识别错。]' });
  // Until the release carries the bridge and the offline purge knows it, nobody is waited for on this channel's behalf.
  assert.equal(wechat.forget, null);
});
