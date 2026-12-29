import { forgetFiles } from '../channels/forget.js';
import { wechatRequestId } from './source.js';

/** Offline forgetting of WeChat's dispatch records, the events of messages not answered yet and what is kept of the
 * night's messages until her morning turn (night.js); the declared owner in capabilities/channels/wechat/manifest.js
 * `forget` (capabilities/channels/forget.js `forgetFiles`). -> { dispatchForgotten } */
export const forget = (plan, options) => forgetFiles(plan, options, { dir: 'wechat-data', kept: ['dispatch.pending.json', 'dispatch.night.json'], requestIdOf: wechatRequestId });
