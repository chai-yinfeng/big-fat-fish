// One bench for both bridges (bridges.test.js): the same fake Authority, content service, executor and clock behind the
// QQ bridge (a fake OneBot) and the WeChat bridge (a fake screen driver, in memory). Every call a bridge makes is kept in
// `calls`, in order, as [who, action, arguments]. Visibly fake accounts and texts.
import fs from 'node:fs';
import path from 'node:path';
import { QQBridge } from '../qq/bridge.js';
import { QQMedia } from '../qq/media.js';
import { WeChatBridge } from '../wechat/bridge.js';
import { groupStream, groupCode } from '../wechat/group.js';

const SELF = '100', GROUP_ID = '999900009001', TITLE = 'MOCK-家人群', PNG = Buffer.from('89504e470d0a1a0a00', 'hex');
/** Who is who on each channel: the owner, a friend, another friend; in the group, their accounts or nicknames. */
export const PEOPLE = { qq: { owner: '200', friend: '301', other: '302' }, wechat: { owner: 'Z00', friend: 'Z05', other: 'Z07' } };
export const privateStream = (kind, account) => kind === 'qq' ? `qq:${SELF}:private:${account}` : `wechat:private:${account}`;
export const groupOf = kind => kind === 'qq' ? `qq:${SELF}:group:${GROUP_ID}` : groupStream(groupCode(TITLE));
const coded = (code, fields = {}) => Object.assign(new Error(code), { code, ...fields });

/** kind: 'qq' or 'wechat'. dir: where the bridge keeps its files. classes: the bridges to run (these by default). */
export async function bench(kind, { dir, group, media = false, now: start = Date.now(), classes = { QQBridge, QQMedia, WeChatBridge } }) {
  const qq = kind === 'qq', calls = [], logs = [], timers = new Map(), world = { paused: false, revision: 1 };
  let now = start, timerId = 0, receipt = 900, seq = 0, observed = 0;
  // What a test sets: reply(request) (a string, or an Error to throw), send() ('sent' | 'failed' | 'unknown' | 'newer'; the
  // last one WeChat only), observe(value), result (a finished job), and Authority's answers.
  const on = { reply: () => '好', send: () => 'sent', observe: () => ({}), context: () => ({}), fail: {}, epoch: 0, asleep: false, initiations: [], carry: [], files: false, driverState: 'LOGGED_IN',
    result: { title: 'MOCK 任务', status: 'done', failureCode: null, text: 'MOCK-RESULT 固定文本' }, attached: [], sticker: null, enabled: true };
  const say = (who, action, args) => { calls.push([who, action, structuredClone(args)]); if (on.fail[action]) { const error = on.fail[action](args); if (error) throw error; } };
  const authority = {
    health: async () => { say('authority', 'health', {}); return { world: { ...world } }; },
    context: async input => {
      say('authority', 'context', input);
      if (/:group:/.test(input.streamId) && !on.enabled) throw coded('FORBIDDEN', { status: 403 });
      return { entityId: 'entity:big-fat-fish', memoryEpoch: on.epoch, world: { ...world }, ...on.context(input) };
    },
    groups: async () => { say('authority', 'groups', {}); return { groups: on.enabled ? [{ streamId: groupOf(kind) }] : [], callNames: ['大肥鱼', '肥鱼'] }; },
    syncGroupMembers: async input => { say('authority', 'syncGroupMembers', input); return on.labels ? on.labels(input) : { labels: Object.fromEntries(input.members.map(member => [member.actorId, 'm-' + member.actorId.slice(-6).padStart(6, '0')])), changed: 0 }; },
    admitPerson: async input => { say('authority', 'admitPerson', input); return { admitted: true }; },
    sleepState: async () => { say('authority', 'sleepState', {}); return { asleep: on.asleep }; },
    asleepObserve: async input => { say('authority', 'asleepObserve', input); return on.asleep ? { asleep: true } : { asleep: false }; },
    initiationNext: async input => { say('authority', 'initiationNext', input); return { initiation: on.initiations.shift() ?? null }; },
    initiationAck: async input => { say('authority', 'initiationAck', input); return { status: 'recorded' }; },
    initiationCarry: async input => { say('authority', 'initiationCarry', input); const index = on.carry.findIndex(row => row.streamId === input.streamId); return { initiation: index < 0 ? null : on.carry.splice(index, 1)[0] }; },
    limitsHit: async input => { say('authority', 'limitsHit', input); return { recorded: true }; },
    ceilingHit: async input => { say('authority', 'ceilingHit', input); return { recorded: true }; },
    diaryCode: async input => { say('authority', 'diaryCode', input); return { listed: false }; },
    turnBegin: async input => { say('authority', 'turnBegin', input); return { granted: true, leaseId: 'lease' }; },
    turnRenew: async input => { say('authority', 'turnRenew', input); return { renewed: true }; },
    turnEnd: async input => { say('authority', 'turnEnd', input); return { ended: true }; },
  };
  const port = { observe: async value => { say('authority', 'observe', value); return { observationId: 'observation-' + ++observed, ...on.observe(value) }; } };
  const executor = {
    execute: async request => { say('executor', 'execute', request); const reply = await on.reply(request); if (reply instanceof Error) throw reply; return reply; },
    delivered: async request => { say('executor', 'delivered', request); return true; },
  };
  const content = { call: async input => {
    say('content', input.action, input);
    if (input.action === 'jobResult') return on.result;
    if (input.action === 'ingest') return { id: 'artifact:' + input.kind };
    if (input.action === 'describe') return { ref: 'artifact:description', description: 'MOCK 一只猫' };
    if (input.action === 'pending') return { parts: on.attached };
    if (input.action === 'asset') return { kind: 'image', name: 'MOCK.txt', data: 'AAAA' };
    if (input.action === 'stickerPick') return on.sticker ? { found: true, ref: 'artifact:sticker', name: on.sticker } : { found: false };
    if (input.action === 'stickerKeep') return { name: 'MOCK 图' };
    throw coded('CONTENT_OPERATION_UNAVAILABLE');
  } };
  const onebot = { call: async (action, args) => {
    say('platform', action, args ?? {});
    if (action === 'get_login_info') return { user_id: Number(SELF) };
    if (action === 'get_friend_list') return [PEOPLE.qq.friend, PEOPLE.qq.other].map(id => ({ user_id: Number(id) }));
    if (action === 'get_group_member_list') return Object.entries(PEOPLE.qq).map(([name, uid]) => ({ user_id: Number(uid), card: 'MOCK-' + name }));
    if (action === 'get_image') return { base64: PNG.toString('base64') };
    if (action === 'get_msg') throw new Error('ONEBOT_REJECTED');
    const status = on.send(args);
    if (status === 'failed') throw new Error('ONEBOT_REJECTED');
    return { message_id: status === 'sent' ? ++receipt : null };
  } };
  // The driver's events are kept until the bridge asks for them; a send is answered with what `on.send` says.
  const events = [], since = after => ({ events: events.filter(event => event.seq > after), lastEventSeq: seq });
  const sent = (action, args) => { say('platform', action, args); const status = on.send(args); return status === 'newer' ? { sendId: args.sendId, status: 'failed', reason: 'newer_messages' } : { sendId: args.sendId, status }; };
  const driver = {
    state: async () => ({ state: on.driverState, since: null, lastEventSeq: seq, groups: [] }),
    health: async () => ({ ok: true, version: 'MOCK', files: on.files }),
    events: async ({ after }) => since(after),
    send: async args => sent('send', args), sendFile: async args => sent('sendFile', args),
    media: async mediaId => { say('platform', 'media', { mediaId }); return PNG; }, picture: async () => null, file: async () => null,
  };
  const files = { settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'dispatch.json') };
  const common = { authority, port, executor, ...files, clock: () => now, random: () => 0.5, log: line => logs.push(line), sleep: async ms => { say('clock', 'sleep', { ms }); }, ...(group ? { group } : {}),
    setTimer: (fn, ms) => { timers.set(++timerId, { fn, due: now + ms }); return timerId; }, clearTimer: id => { timers.delete(id); } };
  fs.writeFileSync(files.settingsFile, JSON.stringify(qq ? { expectedSelfId: SELF, allowedCallerUID: PEOPLE.qq.owner } : { ownerAccount: PEOPLE.wechat.owner }));
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(setImmediate); };
  const bench = {
    kind, calls, logs, on, world, authority, executor, files, settle, bridge: null,
    get now() { return now; },
    /** A bridge on the files as they are: the first one, or the one after a restart. */
    async start() {
      timers.clear();
      bench.bridge = qq ? new classes.QQBridge({ ...common, onebot, ...(media ? { media: new classes.QQMedia({ content, onebot }) } : {}) }) : new classes.WeChatBridge({ ...common, driver, ...(media ? { content } : {}) });
      if (qq) await bench.bridge.connection(true); else { await bench.bridge.refreshState(); await bench.bridge.pollEvents(0); }
      await bench.bridge.refreshGroups(); await settle();
      return bench.bridge;
    },
    /** Moves the clock and fires the burst timers that are due. */
    async advance(ms) {
      now += ms;
      for (const [key, timer] of [...timers].sort((a, b) => a[1].due - b[1].due)) if (timer.due <= now) { timers.delete(key); timer.fn(); }
      await settle();
    },
    /** A message arrives and is taken by the bridge; its turn begins once the burst wait has passed (advance). */
    async inject(event) {
      if (qq) void bench.bridge.receive(event).catch(() => {}); else { events.push(event); await bench.bridge.pollEvents(0); }
      await settle();
    },
    say: (account, text, { picture = false } = {}) => bench.inject(bench.message(account, text, { picture })),
    groupSay: (account, text) => bench.inject(bench.message(account, text, { inGroup: true })),
    message(account, text, { inGroup = false, picture = false } = {}) {
      const id = ++seq;
      if (qq) return { post_type: 'message', message_type: inGroup ? 'group' : 'private', self_id: Number(SELF), user_id: Number(account), message_id: id, time: Math.floor(now / 1000), ...(inGroup ? { group_id: Number(GROUP_ID), sender: { user_id: Number(account), card: 'MOCK-' + account } } : { sub_type: 'friend' }),
        message: [...(picture ? [{ type: 'image', data: { file: 'mock.png' } }] : []), ...(text ? [{ type: 'text', data: { text } }] : [])] };
      const from = inGroup ? 'group:' + TITLE : account;
      return { seq: id, account: from, eventId: `wechat:${from}:${id}`, at: new Date(now).toISOString(), ...(picture ? { kind: 'image', mediaId: 'mock-media-' + id } : { kind: 'text', text, ocrConfidence: 0.95 }), ...(inGroup ? { group: { title: TITLE, speaker: 'MOCK-' + account, mentionsSelf: false } } : {}) };
    },
    /** A run Authority hands out: offered, polled and run to its end. -> its record. */
    async initiate(value) {
      on.initiations.push({ memoryEpoch: on.epoch, expiresAt: now + 300000, ...value });
      await bench.bridge.pollInitiations(); await settle();
      return bench.bridge.state.records[`${kind}:init:${value.id}`];
    },
    /** The calls of one kind, as their arguments. */
    of: (who, ...actions) => calls.filter(([to, action]) => to === who && (!actions.length || actions.includes(action))).map(([, , args]) => args),
    /** What went to the platform as messages of hers, as text. */
    sends: () => calls.filter(([to, action]) => to === 'platform' && ['send_private_msg', 'send_group_msg', 'send', 'sendFile'].includes(action)).map(([, , args]) => args.text ?? args.name ?? args.message.map(part => part.data.text ?? `<${part.type}>`).join('')),
    statuses: () => Object.values(bench.bridge.state.records).map(item => item.status),
    stored: () => JSON.parse(fs.readFileSync(files.stateFile, 'utf8')),
  };
  await bench.start();
  return bench;
}
