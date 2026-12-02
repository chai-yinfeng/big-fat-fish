import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WeChatBridge } from '../bridge.js';
import { DriverClient } from '../driver-client.js';
import { PACING } from '../../qq/pacing.js';
import { startFakeDriver } from './fake-driver.mjs';

export const OWNER = 'Z00';
/** A bridge on a fake driver (the real socket client against fake-driver.mjs), with a fake Authority, executor and
 * port, a fake clock and burst timer (nothing waits for real time). `say(account, text, extra)` injects a driver event,
 * `poll()` takes the driver's events, `advance(ms)` moves the clock and fires due burst timers. */
export async function fixture(t, { configure = true, holdMs, dir: given, pacing = PACING, startSeq = 0 } = {}) {
  const dir = given ?? fs.mkdtempSync(path.join(os.tmpdir(), 'wx-'));
  if (!given) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'driver.sock');
  let now = Date.parse('2026-12-02T08:00:00Z');
  const driver = await startFakeDriver({ socketPath, seq: startSeq, clock: () => now });
  t.after(() => driver.close());
  const world = { paused: true, revision: 1 }, observations = [], requests = [], delivered = [], admitted = [], acks = [], logs = [], timers = new Map(), sleeps = [];
  let timerId = 0, epoch = 0;
  const authority = {
    health: async () => ({ world }),
    context: async () => ({ entityId: 'entity:big-fat-fish', memoryEpoch: epoch, world }),
    admitPerson: async value => { admitted.push(value); return { personId: 'person:wechat:' + value.uid, streamId: value.streamId, admitted: true }; },
    initiations: [],
    initiationNext: async () => ({ initiation: authority.initiations.shift() ?? null }),
    initiationAck: async value => { acks.push(value); return { status: 'recorded' }; },
    cleanupNext: async () => { throw new Error('not a party'); },
  };
  const executor = {
    execute: async request => { requests.push(request); return executor.reply ? executor.reply(request) : '好'; },
    delivered: async request => { delivered.push(request); return true; },
  };
  const port = { observe: async value => { observations.push(value); return { observationId: 'observation-' + observations.length }; } };
  const hooks = { sleep: null };
  const make = () => new WeChatBridge({ authority, port, driver: new DriverClient({ socketPath }), executor, pacing, random: () => 0.5, clock: () => now, log: line => logs.push(line),
    sleep: async ms => { sleeps.push(ms); if (hooks.sleep) await hooks.sleep(ms); },
    setTimer: (fn, ms) => { timers.set(++timerId, { fn, due: now + ms, ms }); return timerId; }, clearTimer: id => { timers.delete(id); },
    settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'dispatch.json'), ...(holdMs === undefined ? {} : { holdMs }) });
  const bridge = make();
  if (configure) await bridge.configure({ ownerAccount: OWNER });
  world.paused = false; world.revision++;
  await bridge.refreshState();
  // The first round sets the cursor at the driver's newest event: what the tests inject after it is read.
  if (configure) await bridge.pollEvents(0);
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };
  const say = (account, text, extra = {}) => driver.inject({ account, kind: 'text', text, ocrConfidence: 0.95, ...extra });
  const send = (account, kind, extra = {}) => driver.inject({ account, kind, ...extra });
  const poll = async (on = bridge) => { const turns = await on.pollEvents(0); await settle(); return turns; };
  const advance = async ms => {
    now += ms;
    for (const [key, timer] of [...timers].sort((a, b) => a[1].due - b[1].due)) if (timer.due <= now) { timers.delete(key); timer.fn(); }
    await settle();
  };
  /** Takes the driver's events and lets every burst they started run to its end. */
  const exchange = async () => { const turns = await poll(); await advance(PACING.burstMaxWaitMs); await Promise.all(turns); await settle(); return turns; };
  const records = (on = bridge) => Object.values(on.state.records);
  return { dir, bridge, make, driver, authority, executor, world, observations, requests, delivered, admitted, acks, logs, timers, sleeps, hooks, say, send, poll, advance, exchange, settle, records,
    setEpoch: value => { epoch = value; }, tick: ms => { now += ms; }, get now() { return now; } };
}
