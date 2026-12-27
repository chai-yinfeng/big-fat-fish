// The route of a task handed over in a chat to its model: this service's private gateway, paid by use, marked as a task
// and in the name of the person who asked. For ../workshop/agent.js, which has the loop. It is here because pi-agent-core
// is this package's dependency; a release has this file as one bundle under the same name (deploy/authority/
// build-release.mjs), so ../providers/task imports one path in both places.
import { Agent } from '@earendil-works/pi-agent-core';
import { createGatewayStream } from './model.js';

/** `refused()`: the gateway's last fixed refusal code, or null. A failed request is not sent again: it may be billed twice. */
export function gatewayRoute({ gateway, person, maxTokens }) {
  const { model, streamFn } = createGatewayStream(gateway);
  let refused = null;
  return {
    Agent, model: { ...model, contextWindow: 1000000, maxTokens }, thinkingLevel: 'high',
    options: { identity: { attribution: null, userAgent: { custom: 'big-fat-fish-task' } } },
    streamFn: (m, context, options) => streamFn(m, context, { ...options, task: true, person, gatewayFailure: code => { refused = code; } }),
    refused: () => refused,
  };
}
