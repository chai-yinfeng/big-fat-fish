import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WeChatBridge } from '../bridge.js';
import { DriverClient } from './driver-client-files.mjs';
import { PACING } from '../../qq/pacing.js';
import { startFakeDriver } from './fake-driver.mjs';
import { opaqueMember } from '../../../authority/src/context.js';
import { renderMorning } from '../../../authority/src/wake.js';

export const OWNER = 'Z00';
/** What a test undoes at its end, last thing first (`t.after` runs them first to last): what uses a directory is stopped
 * before the directory goes. A step that fails does not keep the others from running. -> after(step) */
export function teardown(t) {
  const steps = [];
  t.after(async () => {
    const failed = [];
    for (const step of steps.reverse()) { try { await step(); } catch (error) { failed.push(error); } }
    if (failed.length) throw failed[0];
  });
  return step => { steps.push(step); };
}
/** A bridge on a fake driver (the real socket client against fake-driver.mjs), with a fake Authority, executor and
 * port, a fake clock and burst timer (nothing waits for real time); `content`: a fake content client (ContentClient's
 * `call`), none by default. `say(account, text, extra)` injects a driver event,
 * `poll()` takes the driver's events, `advance(ms)` moves the clock and fires due burst timers. */
export async function fixture(t, { configure = true, holdMs, dir: given, pacing = PACING, startSeq = 0, group, content } = {}) {
  const after = teardown(t), dir = given ?? fs.mkdtempSync(path.join(os.tmpdir(), 'wx-'));
  if (!given) after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'driver.sock');
  let now = Date.parse('2026-12-02T08:00:00Z');
  const driver = await startFakeDriver({ socketPath, seq: startSeq, clock: () => now });
  after(() => driver.close());
  const world = { paused: true, revision: 1 }, observations = [], requests = [], delivered = [], admitted = [], acks = [], logs = [], timers = new Map(), sleeps = [];
  let timerId = 0, epoch = 0;
  const members = [];
  const disabled = streamId => streamId?.startsWith('wechat:group:') && !authority.groupStreams.includes(streamId);
  const forbidden = () => Object.assign(new Error('FORBIDDEN'), { status: 403 });
  const authority = {
    health: async () => ({ world }),
    // A group conversation that is not enabled answers 403, as Authority does.
    context: async ({ streamId } = {}) => { if (disabled(streamId)) throw forbidden(); return { entityId: 'entity:big-fat-fish', memoryEpoch: epoch, world }; },
    // Groups: the enabled ones (stream ids), the names she answers to, and who was reported speaking in one.
    groupStreams: [], callNames: ['大肥鱼', '肥鱼'],
    groups: async () => ({ groups: authority.groupStreams.map(streamId => ({ streamId })), callNames: authority.callNames }),
    syncGroupMembers: async value => { if (disabled(value.streamId)) throw forbidden(); members.push(value); return { labels: Object.fromEntries(value.members.map(member => [member.actorId, opaqueMember('wechat', value.streamId, member.actorId)])), changed: 0 }; },
    admitPerson: async value => { admitted.push(value); return { personId: 'person:wechat:' + value.uid, streamId: value.streamId, admitted: true }; },
    initiations: [],
    initiationNext: async () => ({ initiation: authority.initiations.shift() ?? null }),
    initiationAck: async value => { acks.push(value); return { status: 'recorded' }; },
    cleanupNext: async () => { throw new Error('not a party'); },
    // Spend limits the bridge reported (POST /v1/limits/hit).
    limits: [],
    limitsHit: async value => { authority.limits.push(value); return { recorded: true }; },
    // Her night: while `asleep`, a private message is kept here (`kept`) for her morning turn.
    asleep: false, kept: [],
    sleepState: async () => ({ asleep: authority.asleep }),
    asleepObserve: async value => { if (!authority.asleep) return { asleep: false }; authority.kept.push(value); return { asleep: true, observationId: 'night-' + authority.kept.length, duplicate: false }; },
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
    settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'dispatch.json'), ...(holdMs === undefined ? {} : { holdMs }), ...(group === undefined ? {} : { group }), ...(content === undefined ? {} : { content }) });
  const bridge = make();
  if (configure) await bridge.configure({ ownerAccount: OWNER });
  world.paused = false; world.revision++;
  await bridge.refreshState();
  // The first round sets the cursor at the driver's newest event: what the tests inject after it is read.
  if (configure) await bridge.pollEvents(0);
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };
  const say = (account, text, extra = {}) => driver.inject({ account, kind: 'text', text, ocrConfidence: 0.95, ...extra });
  /** A member's text in a group, as the driver reports it (DRIVER-API.md group events). */
  const groupSay = (title, speaker, text, extra = {}) => { const { mentionsSelf = false, memberCount, ...rest } = extra; return driver.inject({ account: 'group:' + title, kind: 'text', text, ocrConfidence: 0.95, group: { title, speaker, mentionsSelf, ...(memberCount === undefined ? {} : { memberCount }) }, ...rest }); };
  /** One round of heartbeats, run to its end. */
  const beat = async () => { const started = await bridge.heartbeatTick(); await Promise.all(started); await settle(); return started.length; };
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
  return { dir, after, bridge, make, driver, authority, executor, world, observations, requests, delivered, admitted, acks, logs, timers, sleeps, hooks, say, send, poll, advance, exchange, settle, records, members, groupSay, beat,
    setEpoch: value => { epoch = value; }, tick: ms => { now += ms; }, get now() { return now; } };
}
/** The morning request Authority makes of the messages it kept (`f.authority.kept`; authority/src/initiations.js):
 * `shown` the newest ones, the others only counted. */
export function morningHandOut(f, streamId, id, { shown = f.authority.kept.length, carried = false, ...extra } = {}) {
  const { kept } = f.authority, newest = kept.slice(-shown), before = { earlier: kept.length - newest.length }, lines = newest.map(row => row.text);
  let at = renderMorning({ lines: [], ...before }).length + 1;
  const places = newest.map(row => { const place = { at, length: row.text.length, typed: row.origin !== 'attachment' }; at += row.text.length + 1; return place; });
  return { id, kind: 'morning', streamId, memoryEpoch: 0, expiresAt: f.now + 600000, ...(carried ? { carried: true } : {}), text: renderMorning({ lines, ...before, carried }), queryText: newest.filter(row => !(row.transcript && newest.some(other => other.origin !== 'attachment'))).map(row => row.text).join('\n').slice(-512),
    evidence: newest.map((row, index) => ({ ref: 'obs-' + index, eventId: row.eventId, role: 'user' })), night: { shown: places, earlier: kept.slice(0, -shown).map(row => row.eventId) }, ...extra };
}
