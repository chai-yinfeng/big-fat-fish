import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { SELF_PERSON } from '../src/identity.js';
import { DEFAULT_CARD_ID } from '../src/cards.js';
import { opaquePerson } from '../src/context.js';

// What of a wake-up may reach the person she wants to go to: never what she wrote, only what `about` points to, and only
// when that person's own conversation may read it (memory.js `readableBy`). Both channels.
// Visibly fake accounts: 12 digits starting with 9999, and a WeChat remark code. 甲-乙 are related; 丙 is related to nobody.
const SELF = '999900000001', MINUTE = 60_000, GENERIC = '你想找他说说话：想到什么、想问什么都行。', PICK = '你想找他，接着聊这件事：\n';
const CHANNELS = {
  qq: { owner: '999900000002', uid: { 甲: '999900000011', 乙: '999900000012', 丙: '999900000013' }, stream: uid => `qq:${SELF}:private:${uid}`, actor: uid => `qq:${SELF}:user:${uid}` },
  wechat: { owner: 'Z10', uid: { 甲: 'Z11', 乙: 'Z12', 丙: 'Z13' }, stream: uid => `wechat:private:${uid}`, actor: uid => `wechat:user:${uid}` },
};

function fixture(t, cap) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-reach-origin-')), channel = CHANNELS[cap], names = Object.keys(channel.uid);
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: cap, policy: 'conversation.v1' });
  const stream = name => channel.stream(channel.uid[name]), actor = name => channel.actor(channel.uid[name]), person = name => `person:${cap}:${channel.uid[name]}`, label = name => opaquePerson(person(name));
  a.bindActor({ capabilityId: cap, externalActorId: channel.actor(channel.owner), personId: 'person:owner' });
  a.bindStream({ capabilityId: cap, streamId: channel.stream(channel.owner), personId: 'person:owner', audience: 'private' });
  for (const name of names) { a.bindActor({ capabilityId: cap, externalActorId: actor(name), personId: person(name) }); a.bindStream({ capabilityId: cap, streamId: stream(name), personId: person(name), audience: 'private' }); }
  let seq = 0;
  const say = (name, text) => a.observe(cap, { eventId: `e-${++seq}`, streamId: stream(name), actorId: actor(name), role: 'user', text, at: clock.now }).observationId;
  /** An intent about this person, from a line of theirs; its ID. */
  const intent = (name, text) => {
    const observationId = say(name, `MOCK ${text}原话`), proposalId = `p-${++seq}`;
    a.submit(cap, { proposalId, observationId, type: 'intent.note', payload: { text, quote: `${text}原话` } }); a.processPending();
    assert.equal(a.getReceipt(cap, proposalId).status, 'accepted');
    return { observationId, id: a.listMemory({ limit: 100 }).items.find(item => item.kind === 'intent' && item.text === text).id };
  };
  const insert = (collection, row, extra) => { a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, collection, { visibility: 'private', at: clock.now, revision: a.store.nextRevision(), ...row }, a.worldStatus().worldNow, { importance: 0.5, ...extra })); return row.id; };
  const relate = (one, two) => {
    const pairId = randomUUID(), fact = name => insert('facts', { id: `fact-${name}`, kind: 'fact', personId: person(name), key: '称呼', value: `MOCK-${name}` }), of = { [one]: fact(one), [two]: fact(two) };
    for (const [self, other, side] of [[one, two, 'a'], [two, one, 'b']]) insert('relations', { id: randomUUID(), kind: 'relation', personId: person(self), otherId: person(other), pairId, side, call: `MOCK-${other}`, nameId: of[other], is: '朋友', as: '朋友', sources: Object.values(of), by: 'relations' });
  };
  /** One of her thoughts. `origin`: a name, 'own', or undefined (more than one person's: none is recorded). */
  const thought = (text, origin, { kind = 'wonder', ...extra } = {}) => insert('notes', { id: `t-${++seq}`, kind, text, personId: SELF_PERSON, cardId: DEFAULT_CARD_ID, ...(origin ? { origin: origin === 'own' ? origin : person(origin) } : {}), sourceType: 'chat', taint: false, derivedFrom: { diaries: [], memories: [], initiative: [] }, refreshedAt: clock.now, refreshCount: 0, state: kind === 'want' ? 'open' : 'active', via: 'reflection', ...extra });
  const next = () => a.initiationNext(cap, {}).initiation, ack = (id, outcome) => a.initiationAck(cap, { id, outcome });
  a.initiationSettings({ wake: { enabled: true }, reach: { enabled: true, recentMinutes: 0 } });
  const wake = () => { a.initiativeWake(); const found = next(); assert.equal(found?.kind, 'wake'); return found; };
  /** The short number a line of the briefing stands under. */
  const ref = (briefing, words) => /\[([ci]\d+)\]/.exec(briefing.split('\n').find(line => /- \[[ci]\d+\] /.test(line) && line.includes(words)) ?? '')?.[1];
  const reach = (name, reason, about) => a.selfRecord(cap, { streamId: `${cap}:self`, reach: [{ label: label(name), reason, ...(about === undefined ? {} : { about }) }] });
  /** One whole reach-out: what the check said, and the turn that person gets. `meanwhile` runs before it is fetched. */
  const turn = (name, pick, { reason = 'MOCK 想聊聊', meanwhile = () => {} } = {}) => {
    const { id, briefing } = wake(), answer = reach(name, reason, pick(briefing)); ack(id, 'done'); meanwhile();
    const found = next(); if (found) { assert.equal(found.streamId, stream(name)); ack(found.id, 'declined'); }
    clock.now += MINUTE;
    return { answer, briefing, event: found?.event };
  };
  const metadata = key => JSON.parse(a.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(key).value);
  return { a, clock, stream, person, label, say, intent, relate, thought, next, ack, wake, ref, reach, turn, metadata };
}

for (const cap of Object.keys(CHANNELS)) {
  test(`${cap}: nothing she writes about 甲 while reaching out to 乙 is in 乙's turn, however she puts it; a pointer to 甲's card is left out and counted`, t => {
    const { a, stream, label, intent, say, ref, turn } = fixture(t, cap);
    intent('甲', 'MOCK-甲的面试'); say('乙', 'MOCK 在');
    for (const reason of ['MOCK 甲要面试了，问问乙', 'MOCK “MOCK-甲的面试原话”', `MOCK ${label('甲')} 住院了`, 'MOCK 面 试 的 事']) {
      const { answer, briefing, event } = turn('乙', text => ref(text, 'MOCK-甲的面试'), { reason });
      assert.match(briefing, /- \[c1\] （没定日子）"MOCK-甲的面试"/);
      assert.deepEqual(answer, { reach: ['accepted'], reachAboutIgnored: 1 }, reason);
      assert.ok(event.startsWith(GENERIC));
      assert.doesNotMatch(event + JSON.stringify(a.context(cap, { streamId: stream('乙'), query: reason })), /甲|面试|面 试|住院|p-[0-9a-f]{6}/);
      const [entry] = a.initiativeView().log;
      assert.deepEqual([entry.reach[0].reason, entry.did.aboutIgnored, 'about' in entry.reach[0]], [reason, 1, false]);
    }
  });

  test(`${cap}: what she may pick up with 乙: a line on 乙's own card, or a thought 乙's conversation may read; no want, none of mixed origin, none of somebody's that is not shared with 乙`, t => {
    const { a, intent, say, relate, thought, ref, turn } = fixture(t, cap);
    relate('甲', '乙'); intent('乙', 'MOCK-乙的搬家'); say('甲', 'MOCK 在'); say('丙', 'MOCK 在');
    const cases = [
      ['MOCK-乙的搬家', 'card', null],
      ['MOCK-想法自己', 'own', {}], ['MOCK-想法乙', '乙', {}], ['MOCK-想法甲共享', '甲', { share: true }],
      ['MOCK-想法甲没共享', '甲', {}], ['MOCK-想法丙共享', '丙', { share: true }], ['MOCK-想法混合', undefined, { share: true }], ['MOCK-想做', 'own', { kind: 'want' }],
    ];
    for (const [text, origin, extra] of cases) if (extra) thought(text, origin, extra);
    const carried = cases.filter(([text]) => {
      const { answer, event } = turn('乙', briefing => { const found = ref(briefing, text); assert.ok(found, text); return found; });
      const there = event.includes(text), picked = event.startsWith(PICK);
      if (text !== 'MOCK-乙的搬家') assert.equal(there, picked, text);
      assert.deepEqual(answer, { reach: ['accepted'], ...(picked ? {} : { reachAboutIgnored: 1 }) }, text);
      assert.doesNotMatch(event, /MOCK 想聊聊/);
      return picked;
    }).map(([text]) => text);
    assert.deepEqual(carried, ['MOCK-乙的搬家', 'MOCK-想法自己', 'MOCK-想法乙', 'MOCK-想法甲共享']);
    // A number of nothing, one that is no number, and none at all.
    for (const [about, ignored] of [['c99', true], ['__proto__', true], ['MOCK-乙的搬家', true], [undefined, false]]) {
      const { answer, event } = turn('乙', () => about);
      assert.deepEqual([answer, event.startsWith(GENERIC)], [{ reach: ['accepted'], ...(ignored ? { reachAboutIgnored: 1 } : {}) }, true]);
    }
  });

  test(`${cap}: what it points to is read again when the turn is handed out: gone, no longer shared, settled or forgotten, it is not written`, t => {
    const { a, intent, say, relate, thought, ref, turn, wake, reach, ack, next } = fixture(t, cap);
    relate('甲', '乙'); say('甲', 'MOCK 在'); say('乙', 'MOCK 在');
    const one = thought('MOCK-想法一', '甲', { share: true }), pick = words => briefing => ref(briefing, words);
    assert.ok(turn('乙', pick('MOCK-想法一')).event.includes('MOCK-想法一'));
    // The words as they stand now, not as the briefing had them.
    const set = body => () => a.store.db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(a.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(one).body), ...body }), one);
    assert.ok(turn('乙', pick('MOCK-想法一'), { meanwhile: set({ text: 'MOCK-想法改过' }) }).event.includes('MOCK-想法改过'));
    const relationGone = turn('乙', pick('MOCK-想法改过'), { meanwhile: () => { for (const relation of a.relationsView().relations) a.deleteRelation({ id: relation.id }); } });
    assert.deepEqual([relationGone.answer, relationGone.event.startsWith(GENERIC), relationGone.event.includes('MOCK-想法')], [{ reach: ['accepted'] }, true, false]);
    thought('MOCK-想法二', 'own');
    const gone = turn('乙', pick('MOCK-想法二'), { meanwhile: () => a.store.db.prepare("DELETE FROM memory_items WHERE json_extract(body,'$.text')='MOCK-想法二'").run() });
    assert.ok(gone.event.startsWith(GENERIC) && !gone.event.includes('MOCK-想法'));
    const settled = intent('乙', 'MOCK-乙的搬家');
    const done = turn('乙', pick('MOCK-乙的搬家'), { meanwhile: () => a.store.db.prepare("UPDATE memory_items SET body=json_set(body,'$.state','done') WHERE id=?").run(settled.id) });
    assert.ok(done.event.startsWith(GENERIC) && !done.event.includes('MOCK-乙的搬家'));
    // Forgotten: the waiting request is closed, her reason is blanked, and nobody is reached out to.
    const kept = intent('乙', 'MOCK-乙的演出'), { id, briefing } = wake();
    assert.deepEqual(reach('乙', 'MOCK-理由', ref(briefing, 'MOCK-乙的演出')), { reach: ['accepted'] }); ack(id, 'done');
    const input = { entityId: DEFAULT_ENTITY_ID, ids: [kept.observationId] }, { memoryEpoch } = a.forgetPreview(input);
    a.setWorldPaused({ paused: true });
    a.forgetApply({ ...input, expectedMemoryEpoch: memoryEpoch });
    a.cleanupPending().forEach(job => a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } }));
    a.setWorldPaused({ paused: false });
    assert.equal(next(), null);
    assert.doesNotMatch(JSON.stringify([a.initiativeView(), a.initiationLog()]), /MOCK-理由|演出/);
  });

  test(`${cap}: a request of the release before that still waits with her reason in it gives the general turn, and a wake-up out without card numbers still ends`, t => {
    const { a, say, intent, wake, reach, ack, next, metadata } = fixture(t, cap);
    say('甲', 'MOCK 在'); intent('乙', 'MOCK-乙的搬家');
    const { id } = wake(), put = (key, value) => a.store.db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify(value), key);
    const own = metadata('initiative'); delete own.out.cardRefs; put('initiative', own);
    assert.deepEqual(reach('乙', 'MOCK 想聊聊', 'c1'), { reach: ['accepted'], reachAboutIgnored: 1 }); ack(id, 'done');
    const stored = metadata('initiations'), waiting = stored.items.find(item => item.source === 'reach' && item.status === 'waiting');
    waiting.reason = 'MOCK 旧理由 甲的事'; put('initiations', stored);
    const { event } = next();
    assert.ok(event.startsWith(`${GENERIC}\n你留给对方的打算：\n- （没定日子）"MOCK-乙的搬家"\n`));
    assert.doesNotMatch(event, /旧理由|甲/);
  });
}
