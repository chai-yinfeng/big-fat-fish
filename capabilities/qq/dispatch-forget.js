import { forgetFiles } from '../channels/forget.js';
import { qqRequestId } from './worker-route.js';

/** Offline forgetting of QQ's dispatch records and the events of messages not answered yet (capabilities/channels/forget.js
 * `forgetFiles`). -> { dispatchForgotten } */
export const forget = (plan, options) => forgetFiles(plan, options, { dir: 'qq-data', kept: ['dispatch.pending.json'], requestIdOf: qqRequestId });
