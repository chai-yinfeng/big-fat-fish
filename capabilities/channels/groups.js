// Group chat, the part of the bridge (bridge.js, `bridge` here) that the QQ and WeChat bridges share. She listens only in
// the groups Authority says are enabled and answers when called; on WeChat she also looks in on the talk by herself now and
// then (a heartbeat). The numbers are group.js GROUP (or the bridge file's `group`). Whatever stops a group turn (a limit, the
// daily cap, a pause, the group switched off, a failure), she is silent: nothing is said about it in the group or to the
// owner.
//
// A group: `{ streamId, buffer, seen, pending, lastHeartbeatAt, ... }` (what `bridge.openGroup` adds is the channel's own). A
// line of it: `{ eventId, actorId, name, text, at, arrival, system?, observationId? }`; `system` (WeChat): said by nobody,
// shown and never recorded; `observationId`: recorded by an earlier turn that ended before she had it.
import { beijingDay } from '../../authority/src/wake.js';
import { executeConversation } from '../conversation/executor.js';
import { MEDIA_TIMEOUT_MS } from './completion.js';
import { GroupBuffer, flat, groupHead, groupLine } from './group.js';
import { DECLINED } from './markers.js';

const HOUR_MS = 3600000;
/** The head of a heartbeat's text (in place of group.js `groupHead`): nobody called her. */
export const HEARTBEAT_HEAD = '[群聊 · 下面是你上次说话之后群里的几句，没有人叫你]';

/** The enabled groups of this channel and the names she answers to, as Authority lists them. A group that is no longer listed
 * is dropped with the lines kept in memory for it; a new one starts empty. A timer calls this, and the control socket after
 * the operator enabled or disabled a group. */
export function refresh(bridge) {
  if (!bridge.canListGroups() || typeof bridge.authority?.groups !== 'function') return Promise.resolve();
  if (bridge.groupProbe) return bridge.groupProbe;
  const epoch = bridge.connectionEpoch, { groups } = bridge;
  const probe = Promise.resolve().then(async () => {
    try {
      const listed = await bridge.authority.groups();
      if (bridge.connectionEpoch !== epoch || !Array.isArray(listed?.groups)) return;
      const wanted = new Map(listed.groups.map(row => [row?.streamId, typeof row?.streamId === 'string' ? bridge.openGroup(row.streamId) : null]).filter(([, own]) => own));
      for (const streamId of [...groups.keys()]) if (!wanted.has(streamId)) groups.delete(streamId);
      const added = [...wanted.keys()].filter(streamId => !groups.has(streamId));
      for (const streamId of added) groups.set(streamId, { streamId, buffer: new GroupBuffer(bridge.groupSettings), seen: new Set(), pending: 0, lastHeartbeatAt: -Infinity, ...wanted.get(streamId) });
      bridge.callNames = Array.isArray(listed.callNames) ? listed.callNames.filter(name => typeof name === 'string' && name.length <= 64).slice(0, 16) : [];
      await bridge.groupsListed(added);
    } catch {}
  }).finally(() => { if (bridge.groupProbe === probe) bridge.groupProbe = null; });
  bridge.groupProbe = probe; return probe;
}
/** At most `groupConcurrency` group turns at once (one, where the channel has no such setting): a group turn waits here
 * before it takes one of the bridge's slots, so it never holds one while waiting and the other stays free for private chat. */
async function gate(bridge, job) {
  if (bridge.groupActive >= (bridge.groupSettings.groupConcurrency ?? 1)) await new Promise(resolve => bridge.groupWaiting.push(resolve)); else bridge.groupActive++;
  try { return await job(); } finally { const next = bridge.groupWaiting.shift(); if (next) next(); else bridge.groupActive--; }
}
/** Whether a line of the group is heard for the first time. */
export function firstHeard(group, eventId) {
  if (group.seen.has(eventId)) return false;
  group.seen.add(eventId); while (group.seen.size > 500) group.seen.delete(group.seen.values().next().value);
  return true;
}
/** What a member typed, as it is kept in a line: on one line, cut (a call: 2000 characters). */
export function lineWords(bridge, typed, by) {
  const chars = [...flat(typed)], max = by ? 2000 : bridge.groupSettings.contextLineChars;
  if (chars.length > max) bridge.ceiling('group_line', { chars: chars.length, max });
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
}
/** Turns ('groupTurns') or heartbeats ('heartbeats') of one group counted for today (Beijing day), kept in the state file: a
 * restart does not reset them. */
function countToday(bridge, key, streamId) {
  const day = beijingDay(bridge.clock());
  if (bridge.state[key]?.day !== day) bridge.state[key] = { day, counts: {} };
  return bridge.state[key].counts[streamId] ?? 0;
}
/** A message in an enabled group, read by the channel as `line`; `by`: how it calls her (group.js `addressed`) or null. It is a
 * line of that group, kept in memory only, unless it calls her: then, within the limits, it joins the group's burst and is
 * answered by one group turn (processGroup). Over a limit she is silent and the message is just a line. `event`,
 * `recovered`: as in bridge.js `take`. -> { done } (that turn) or null. */
export async function takeLine(bridge, group, { cfg, message, event, line, by, arrival, recovered }) {
  const { streamId } = group, { groupSettings: settings, groupLimits: limits, state, turns } = bridge, requestId = bridge.requestIdOf(message.observation);
  const hear = () => { group.buffer.push(line, bridge.clock()); group.pending++; return null; };
  if (!by) return hear();
  const silent = name => { bridge.log(`${bridge.id} group limited: ${name}`); return hear(); };
  // Asleep: silent, before any limit counts the call.
  if (await bridge.asleep()) return silent('asleep');
  if (!limits.allow(`sender\0${streamId}\0${line.actorId}`, settings.perSenderTurns, settings.perSenderWindowMs, bridge.clock())) return silent('perSenderTurns');
  if (countToday(bridge, 'groupTurns', streamId) >= settings.perGroupTurnsPerDay) return silent('perGroupTurnsPerDay');
  // The group's burst not yet taken by a turn takes this call too; otherwise it would be one more turn in the queue.
  if (!turns.bursts.has(streamId) && turns.queued(streamId) >= settings.queuedTurns) { state.records[requestId] = { status: 'dropped:busy' }; bridge.save(); return silent('queuedTurns'); }
  const { item } = bridge.accept(requestId, event, recovered);
  let done = null;
  try {
    const world = (await bridge.authority.health()).world; item.worldRevision = world.revision;
    if (world.paused) { item.status = 'paused'; bridge.save(); return null; }
    const scope = await bridge.authority.context({ streamId, query: '', budgetChars: 1 });
    if (!bridge.usable(scope)) throw bridge.fail('GROUP_SCOPE');
    item.memoryEpoch = scope.memoryEpoch; item.entityId = scope.entityId;
    // A group is nobody's: its turn takes no person's lease.
    done = turns.gather(streamId, { cfg, message, requestId, item, arrival, receivedAt: bridge.clock(), by, line }, { max: settings.burstMaxMessages, run: entries => processGroup(bridge, group, entries), gate: job => gate(bridge, job), lease: false }).finally(() => turns.forget(requestId));
    return { done };
  } catch (error) {
    // Authority no longer has this group enabled (403): she is silent, and the list is read again.
    item.status = error?.status === 403 ? 'dropped:disabled' : 'failed'; bridge.save();
    if (error?.status === 403) void bridge.refreshGroups();
    return null;
  } finally { if (!done) turns.forget(requestId); }
}
/** The turn answering the messages that called her in one group. */
async function processGroup(bridge, group, entries) {
  const turn = await bridge.stillCurrent(entries, () => ({ streamId: group.streamId, text: '' }), () => bridge.groups.get(group.streamId) === group);
  if (!turn.length) return;
  const { cfg, item, requestId } = turn.at(-1);
  return groupTurn(bridge, group, { cfg, item, requestId, turn });
}
/** One round of heartbeats (a timer of the WeChat bridge, every HEARTBEAT_CHECK_MS): each enabled group where enough new
 * lines nobody called her with have come (heartbeatMinNew), whose last heartbeat is long enough ago and whose hourly and
 * daily heartbeats are not used up, and where no call of hers is waiting or running, gets one. Nothing while the bridge is not
 * configured, the platform is not logged in, the world is paused, or the daily cap stopped one lately. -> the heartbeats
 * started (promises; tests wait on them). */
export async function heartbeatTick(bridge) {
  const cfg = bridge.settings, started = [], { groupLimits, groupSettings: settings, turns, state } = bridge;
  if (bridge.beating || !cfg?.ownerAccount || !bridge.loggedIn || !bridge.groups.size || bridge.clock() < bridge.heartbeatsRestUntil) return started;
  bridge.beating = true;
  try {
    const world = (await bridge.authority.health()).world;
    if (world.paused || await bridge.asleep()) return started;
    const now = bridge.clock();
    for (const group of bridge.groups.values()) {
      const { streamId } = group, key = `heartbeat\0${streamId}`, day = countToday(bridge, 'heartbeats', streamId);
      if (heartbeatHeld({ pending: group.pending, lastHeartbeatAt: group.lastHeartbeatAt, busy: !bridge.groupAddress(group) || turns.bursts.has(streamId) || turns.streams.has(streamId) }, { hour: groupLimits.count(key, HOUR_MS, now), day }, settings, now)) continue;
      // Counted as it starts: one she lets pass counts as much as one she speaks in.
      group.pending = 0; group.lastHeartbeatAt = now; groupLimits.add(key, now); state.heartbeats.counts[streamId] = day + 1; bridge.save();
      const done = turns.enqueue(streamId, () => heartbeat(bridge, cfg, group, world), job => gate(bridge, job));
      done.catch(() => {}); started.push(done);
    }
  } catch {} finally { bridge.beating = false; }
  return started;
}
/** Whether a heartbeat of one group is due now: null when it is, otherwise the first condition that holds it back.
 * `group`: { pending (new uncalled lines since her last turn or the last heartbeat), lastHeartbeatAt, busy (a call is
 * queued or running) }; `hour` / `day`: heartbeats of this group in the last hour / this Beijing day. */
export function heartbeatHeld({ pending, lastHeartbeatAt, busy }, { hour, day }, settings, now) {
  if (busy) return 'busy';
  if (pending < settings.heartbeatMinNew) return 'quiet';
  if (now - lastHeartbeatAt < settings.heartbeatIntervalMs) return 'interval';
  if (hour >= settings.heartbeatPerHour) return 'perHour';
  if (day >= settings.heartbeatPerDay) return 'perDay';
  return null;
}
/** One heartbeat: a group turn nobody called her to. A call that came meanwhile goes first and this one is dropped. */
async function heartbeat(bridge, cfg, group, world) {
  const { streamId } = group;
  if (bridge.groups.get(streamId) !== group || bridge.bursts.has(streamId)) return;
  let scope;
  try { scope = await bridge.authority.context({ streamId, query: '', budgetChars: 1 }); }
  catch (error) { if (error?.status === 403) void bridge.refreshGroups(); return; }
  if (!bridge.usable(scope)) return;
  const requestId = `${bridge.id}:heartbeat:${group.code}:${bridge.clock()}`;
  if (bridge.state.records[requestId]) return;
  const item = { status: 'queued', memoryEpoch: scope.memoryEpoch, entityId: scope.entityId, worldRevision: world.revision };
  return groupTurn(bridge, group, { cfg, item, requestId, turn: [], heartbeat: true });
}
/** Records the lines of a turn: Authority is told who speaks in it and answers with their member labels; only then is each
 * line observed under its own account. A forgotten one is as if it had not been there: it leaves the lines and the turn. */
async function record(bridge, group, rows, turn) {
  const { streamId } = group, names = new Map(rows.filter(({ line }) => !line.system).map(({ line }) => [line.actorId, bridge.groupLineName(group, line)]));
  const labels = names.size ? (await bridge.authority.syncGroupMembers({ streamId, complete: false, members: [...names].map(([actorId, name]) => ({ actorId, ...(name ? { name } : {}) })) }))?.labels : {};
  for (const actorId of names.keys()) if (typeof labels?.[actorId] !== 'string') throw bridge.fail('GROUP_MEMBERS');
  bridge.membersKnown(group, names, labels);
  for (const row of rows) {
    row.text = bridge.groupLineText(group, row.line);
    // Recorded by an earlier turn that ended before she had it: shown again, not observed again.
    if (row.line.system || row.line.observationId) continue;
    const observed = await bridge.port.observe(bridge.groupObservation(row, group));
    if (observed?.forgotten) {
      row.forgotten = true;
      group.buffer.drop([row.line]);
      if (row.entry) { row.entry.item.status = 'forgotten'; bridge.save(); turn.splice(turn.indexOf(row.entry), 1); }
      continue;
    }
    row.line.observationId = bridge.filed(observed);
  }
}
/** One turn in a group: the lines kept since her last turn there, then (when she was called) the messages that called her,
 * marked so. A call: every line is recorded first, then she is asked. A heartbeat: she is asked first, with nothing
 * recorded; when she lets it pass (DECLINE_MARK) nothing at all is recorded or sent and the lines stay here for a later turn;
 * when she speaks, the lines are recorded the same way, then her reply is sent. Her reply goes to the group as at most
 * `replyMaxMessages` messages, within `perGroupMessagesPerHour`, sent like any reply. */
async function groupTurn(bridge, group, { cfg, item, requestId, turn, heartbeat = false }) {
  const { streamId } = group, { groupSettings: settings, state } = bridge, observation = { streamId, text: '' }, scope = { streamId, memoryEpoch: item.memoryEpoch };
  const end = status => { if (heartbeat) item.status = status; for (const entry of turn) entry.item.status = status; bridge.save(); };
  const report = bridge.newReport(), lastArrival = turn.at(-1)?.arrival ?? Infinity;
  // Lines go back to where they were taken from: a forget meanwhile put a new, empty buffer there (bridge.js `forgetDispatch`).
  const { buffer } = group;
  let last, rows = [], recorded = !heartbeat;
  try {
    if (!heartbeat) {
      const today = countToday(bridge, 'groupTurns', streamId);
      if (today >= settings.perGroupTurnsPerDay) { bridge.log(`${bridge.id} group limited: perGroupTurnsPerDay`); return end('limited'); }
      state.groupTurns.counts[streamId] = today + 1;
      end('processing');
    }
    // The lines before the last call that are still kept, then the calls themselves, in the order they arrived.
    rows = [...buffer.take(bridge.clock()).filter(line => line.arrival < lastArrival).map(line => ({ line, text: line.text })), ...turn.map(entry => ({ line: entry.line, text: entry.line.text, entry }))].sort((a, b) => a.line.arrival - b.line.arrival);
    if (!rows.length) return heartbeat ? undefined : end('failed');
    if (!heartbeat) await record(bridge, group, rows, turn);
    const shown = rows.filter(row => !row.forgotten), called = shown.filter(row => row.entry), spoken = shown.filter(row => !row.entry && !row.line.system);
    if (!heartbeat) {
      if (!called.length) return;
      // As in a private turn: the reply belongs to the last call that is left.
      last = turn.at(-1); ({ item, requestId } = last);
    }
    const { lines: extras = [], mediaRefs = [], voice = null } = await bridge.groupExtras(called, { group, scope });
    const text = [heartbeat ? HEARTBEAT_HEAD : groupHead(shown.some(row => !row.entry)), ...shown.map(row => row.line.system ? row.text : groupLine({ ...bridge.speakerOf(group, row.line), text: row.text, called: Boolean(row.entry) })), ...extras].join('\n');
    bridge.fits(text);
    if (!await bridge.current(cfg, observation, item)) return heartbeat ? undefined : end('paused');
    // Retrieval goes by the calls alone, not by the chatter before them (a heartbeat: by the newest lines). The executor takes
    // 16 evidence refs: every call, then the newest other lines. A heartbeat has none: nothing of it is recorded before she
    // speaks.
    const queryText = (heartbeat ? spoken.slice(-3) : called).map(row => row.text).join('\n').slice(-512);
    const cited = [...called, ...spoken.reverse()].slice(0, 16).sort((a, b) => a.line.arrival - b.line.arrival);
    const input = { text, ...(queryText.trim() ? { queryText } : {}), ...(mediaRefs.length ? { mediaRefs } : {}), ...(heartbeat ? { heartbeat: true } : { evidence: cited.map(({ line }) => ({ ref: line.observationId, eventId: line.eventId, role: 'user' })) }), group: true };
    const reply = await executeConversation(bridge.executor, { scope, requestId, input, ...(mediaRefs.length ? { timeoutMs: MEDIA_TIMEOUT_MS } : {}) }), said = bridge.sayable(reply);
    // She let a heartbeat pass: nothing is recorded anywhere, and the lines stay for a later turn.
    if (heartbeat && DECLINED.test(said)) return;
    // Her run is stored with these lines in it: they are not shown again, and the count for heartbeats starts over.
    buffer.drop(rows.map(row => row.line)); group.pending = 0;
    if (DECLINED.test(said)) return end('declined');
    bridge.replied(report, requestId, reply, said);
    const plan = await bridge.planReply({ cfg, observation, item, scope, requestId, reply, text: said, source: last?.message.observation.eventId, voice, group });
    if (!plan) return end('paused');
    bridge.planned(report, plan);
    if (heartbeat) { state.records[requestId] = item; end('processing'); await record(bridge, group, rows, turn); recorded = true; }
    const address = bridge.groupAddress(group);
    if (!plan.outgoing.length || !address) return end('failed');
    const outgoing = bridge.groupRoom(streamId, plan.outgoing);
    if (!outgoing.length) { bridge.log(`${bridge.id} group limited: perGroupMessagesPerHour`); return end('limited'); }
    end(await bridge.sendReply({ cfg, observation, item, scope, requestId, report, outgoing, address, mark: end, first: voice ? null : bridge.typing(turn), group, quote: last?.message.messageId }));
  } catch (error) {
    bridge.groupTurnFailed(error);
    // A heartbeat she spoke in whose lines could not all be recorded: nothing of her reply was handed to the platform yet
    // (recording comes before any send), so nothing is sent now; the lines go back for a later turn, which records only
    // those without an observation yet.
    if (heartbeat && !recorded) for (const row of rows.filter(row => !row.forgotten)) buffer.push(row.line, bridge.clock());
    // A heartbeat that recorded nothing leaves nothing behind.
    if (heartbeat && !Object.hasOwn(state.records, requestId)) return;
    end(bridge.rules.groupSpendCodes.includes(error?.code) && !report.sending && !item.receipts?.length ? 'budget_restricted' : bridge.brokenOff(report, item));
    bridge.failedBecause(heartbeat ? [item] : turn.map(entry => entry.item), error, 'group turn');
    // She never had these calls: they stay as lines of the group for a later turn (already recorded, not recorded again).
    if (!report.parts && !heartbeat) for (const row of rows.filter(row => row.entry && !row.forgotten)) buffer.push(row.line, bridge.clock());
  } finally {
    await bridge.settle({ cfg, observation, item, scope, report });
    bridge.turnEnded(item);
  }
}
