import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fixture } from './fixture.mjs';
import { TASK, filesHere } from '../../providers/task/limits.js';
import { TYPES } from '../../providers/task/deliver.js';
import { SEND_FILE } from '../driver-client.js';
import { TURN_LEASE_TTL_MS } from '../../../authority/src/turns.js';

// Files a finished task made, attached by her to a reply (capabilities/media/service.js `attach`), as this bridge sends
// them: after the words, each once, delivered only by the driver's own word. Visibly fake accounts, names and bytes.
const stream = account => 'wechat:private:' + account, JOB = 'job:00000000-0000-4000-8000-000000000001';
const REPORT = { ref: 'media:MOCK-1', name: 'MOCK 对账.xlsx', data: Buffer.from('PK\u0003\u0004MOCK') }, NOTE = { ref: 'media:MOCK-2', name: 'MOCK 说明.txt', data: Buffer.from('MOCK 说明') };
/** `attach`: request id -> the files queued for its reply, as the content service has them (handed out once). */
async function setup(t, { files = true, ...options } = {}) {
  const calls = [], attached = new Map(), kept = new Map([REPORT, NOTE].map(file => [file.ref, file])), state = {};
  const content = { call: async input => {
    calls.push(input);
    if (state.broken?.(input)) throw Object.assign(new Error('CONTENT_OPERATION_UNAVAILABLE'), { code: 'CONTENT_OPERATION_UNAVAILABLE' });
    if (input.action === 'pending') { const list = attached.get(input.requestId) ?? []; attached.delete(input.requestId); return { parts: list.map(({ ref, name }) => ({ type: 'task-file', ref, name })) }; }
    if (input.action === 'asset') { const file = kept.get(input.ref); if (!file) throw new Error('gone'); return { id: file.ref, kind: 'task-file', name: file.name, data: file.data.toString('base64') }; }
    return state.result;
  } };
  const f = await fixture(t, { content, ...options });
  f.driver.files = files; f.driver.restarting = true; await f.bridge.refreshState(); await f.bridge.refreshState();
  /** Her reply `text` with these files attached to it. */
  const replies = (text, ...list) => { f.executor.reply = request => { attached.set(request.requestId, list); return text; }; };
  return Object.assign(f, { calls, kept, state, replies, asked: action => calls.filter(call => call.action === action), record: () => f.records().at(-1),
    out: () => f.driver.sent.map(sent => sent.text ?? [sent.name, sent.bytes, sent.sha256]), said: () => f.observations.filter(row => row.role === 'assistant').map(row => row.text) });
}
const sent = file => [file.name, file.data.length, createHash('sha256').update(file.data).digest('hex')];

test('the words first, then each file she attached, with a receipt of its own; delivered ones are observed and reported by name, and the references are read in this conversation', async t => {
  const f = await setup(t);
  f.replies('MOCK 弄好了', REPORT, NOTE);
  f.say('Z05', '表好了吗'); await f.exchange();
  assert.equal(f.requests[0].input.files, true);
  assert.deepEqual([f.out(), f.record().status, f.record().receipts.length], [['MOCK 弄好了', sent(REPORT), sent(NOTE)], 'sent', 3]);
  assert.deepEqual(f.delivered[0].delivery.parts, [{ kind: 'text', status: 'sent', chars: 8 }, { kind: 'attachment', status: 'sent', description: REPORT.name }, { kind: 'attachment', status: 'sent', description: NOTE.name }]);
  assert.deepEqual(f.said(), ['MOCK 弄好了', `[送达情况：附件：${REPORT.name}]`, `[送达情况：附件：${NOTE.name}]`]);
  assert.deepEqual(f.asked('asset').map(({ streamId, ref }) => [streamId, ref]), [[stream('Z05'), REPORT.ref], [stream('Z05'), NOTE.ref]]);
  // On disk: references and counts, no name and no text.
  const kept = fs.readFileSync(path.join(f.dir, 'dispatch.json'), 'utf8'); assert.doesNotMatch(kept, /MOCK 对账|MOCK 说明|弄好了/); assert.equal(f.record().parts, undefined);
  // Files without a word go as well.
  f.replies('[表情:开心]', NOTE); f.say('Z05', '再发一次'); await f.exchange();
  assert.deepEqual(f.out().at(-1), sent(NOTE));
});

for (const [status, noun] of [['failed', '没发出'], ['unknown', '发送状态未知，不确定对方有没有收到']]) test(`the words went out and the file did not (${status}): the rest stays, nothing is sent again, and both she and her memory are told which`, async t => {
  const f = await setup(t);
  f.driver.sendResult(request => request.name ? status : 'sent');
  f.replies('MOCK 弄好了', REPORT, NOTE);
  f.say('Z05', '表好了吗'); await f.exchange();
  assert.deepEqual([f.record().status, f.driver.calls.filter(call => call.name).length, f.record().receipts.length], [status === 'failed' ? 'partial' : 'partial_unknown', 1, 1]);
  assert.deepEqual(f.delivered[0].delivery.parts.map(part => [part.status, part.description]), [['sent', undefined], [status === 'failed' ? 'unsent' : 'unknown', REPORT.name], ['unsent', NOTE.name]]);
  assert.deepEqual(f.said(), ['MOCK 弄好了', `[送达情况：附件 ${REPORT.name}：${noun}]\n[送达情况：附件 ${NOTE.name}：没发出]`]);
  // Neither the next turn nor a restart sends it again.
  f.driver.sendResult('sent'); f.executor.reply = () => 'MOCK 好的'; f.say('Z05', '嗯'); await f.exchange();
  const again = f.make(); await again.refreshState(); await f.poll(again);
  assert.equal(f.driver.calls.filter(call => call.name).length, 1);
});

test('a send still under way is asked after by the same id; words that did not go out keep the file back; the person saying more first holds it for the next turn', async t => {
  const f = await setup(t); let asked = 0;
  f.driver.sendResult(request => request.name && !asked++ ? { status: 'unknown', reason: 'in_progress' } : 'sent');
  f.replies('MOCK 一', REPORT); f.say('Z05', '发我'); await f.exchange();
  assert.deepEqual([f.record().status, new Set(f.driver.calls.filter(call => call.name).map(call => call.sendId)).size, f.driver.sent.filter(row => row.name).length], ['sent', 1, 1]);
  f.driver.sendResult('failed'); f.replies('MOCK 二', REPORT); f.say('Z06', '发我'); await f.exchange();
  assert.deepEqual([f.record().status, f.delivered.at(-1).delivery.parts.map(part => part.status), f.driver.calls.filter(call => call.account === 'Z06').length], ['failed', ['unsent', 'unsent'], 1]);
  f.driver.sendResult('sent'); f.replies('MOCK 三', REPORT);
  f.driver.sendResult(request => { if (request.text === 'MOCK 三') f.driver.newerOnce({ account: 'Z07', kind: 'text', text: '等等', ocrConfidence: 0.95 }); return 'sent'; });
  f.say('Z07', '发我'); await f.exchange();
  assert.deepEqual([f.records().find(row => row.status === 'partial:newer')?.receipts.length, f.driver.sent.filter(row => row.account === 'Z07' && row.name).length, f.delivered.find(row => row.scope.streamId === stream('Z07')).delivery.parts.map(part => [part.status, part.reason])], [1, 0, [['sent', undefined], ['unsent', 'newer']]]);
});

test('where no file can be sent she is told so in the turn, nothing is asked for and nothing promised: an older driver (its health does not say so)', async t => {
  {
    const f = await setup(t, { files: false });
    f.state.result = { title: 'MOCK 任务', status: 'done', text: 'MOCK-RESULT', files: 1 };
    f.replies('MOCK 好', REPORT);
    f.say('Z05', '发我'); await f.exchange();
    f.authority.initiations.push({ id: 'done-1', kind: 'completion', streamId: stream('Z05'), memoryEpoch: 0, expiresAt: f.now + 300000, jobRef: JOB }); await f.bridge.pollInitiations(); await f.settle();
    assert.deepEqual([f.requests.map(request => request.input.files), f.asked('pending'), f.out()], [[undefined, undefined], [], ['MOCK 好', 'MOCK 好']]);
    assert.ok(f.requests[1].input.text.endsWith('MOCK-RESULT\n' + filesHere(false)));
  }
  // It could when the turn began and cannot any more: refused by the driver, so not sent, and said so.
  const f = await setup(t); f.replies('MOCK 弄好了', REPORT);
  const { reply } = f.executor; f.executor.reply = request => { f.driver.files = false; return reply(request); };
  f.say('Z05', '发我'); await f.exchange();
  assert.deepEqual([f.record().status, f.delivered[0].delivery.parts.map(part => part.status)], ['partial', ['sent', 'unsent']]);
});

test('a finished job told in a turn of hers and one riding on a message: the event says files can be sent, and they go out after what she says', async t => {
  const f = await setup(t);
  f.state.result = { title: 'MOCK 任务', status: 'done', text: 'MOCK-RESULT', files: 1 };
  f.replies('MOCK 做完了', REPORT);
  f.authority.initiations.push({ id: 'done-1', kind: 'completion', streamId: stream('Z05'), memoryEpoch: 0, expiresAt: f.now + 300000, jobRef: JOB }); await f.bridge.pollInitiations(); await f.settle();
  assert.ok(f.requests[0].input.text.endsWith('MOCK-RESULT\n' + filesHere(true)));
  assert.deepEqual([f.out(), f.acks], [['MOCK 做完了', sent(REPORT)], [{ id: 'done-1', outcome: 'sent' }]]);
  f.authority.initiationCarry = async ({ streamId }) => ({ initiation: { id: 'done-2', kind: 'completion', streamId, memoryEpoch: 0, jobRef: JOB, carried: true } });
  f.replies('MOCK 顺便', NOTE); f.say('Z05', '在吗'); await f.exchange();
  assert.ok(f.requests[1].input.event.endsWith(filesHere(true))); assert.deepEqual(f.out().slice(2), ['MOCK 顺便', sent(NOTE)]);
  // A timed turn: the same.
  f.replies('MOCK 到点了', REPORT);
  f.authority.initiations.push({ id: 'timed-1', kind: 'timed', streamId: stream('Z05'), memoryEpoch: 0, expiresAt: f.now + 300000, event: 'MOCK 到点', sourceEventId: 'MOCK-e' }); await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual([f.requests[2].input.files, f.out().slice(4)], [true, ['MOCK 到点了', sent(REPORT)]]);
});

test('a restart before anything was sent sends the reply with its file; one in the middle of the file or before it never sends it, and says how it stands', async t => {
  // Stopped after the reply was stored and its files were handed out: the same turn is made again, the files from the record.
  const f = await setup(t);
  f.replies('MOCK 弄好了', REPORT);
  f.hooks.sleep = () => new Promise(() => {});
  f.say('Z05', '发我'); void f.exchange(); await f.advance(1); await f.advance(60000);
  assert.deepEqual([f.record().status, f.record().files, f.driver.calls.length], ['processing', [REPORT.ref], 0]);
  f.hooks.sleep = null; const second = f.make(); await second.refreshState(); await f.poll(second); await f.advance(60000); await f.settle(); await f.settle();
  assert.deepEqual([f.asked('pending').length, f.out(), f.requests.length], [1, ['MOCK 弄好了', sent(REPORT)], 2]);
  for (const [where, told] of [['before', 'unsent'], ['during', 'unknown']]) {
    const g = await setup(t); g.replies('MOCK 弄好了', REPORT);
    if (where === 'before') { let sleeps = 0; g.hooks.sleep = () => g.driver.sent.length && !sleeps++ ? new Promise(() => {}) : undefined; } else g.driver.sendResult(request => request.name ? 'hang' : 'sent');
    g.say('Z05', '发我'); void g.exchange(); for (let i = 0; i < 20 && !(where === 'before' ? g.record()?.receipts?.length : g.driver.sent.some(row => row.name)); i++) { await g.advance(5000); await new Promise(resolve => setTimeout(resolve, 10)); }
    assert.equal(g.delivered.length, 0);
    const next = g.make(); await next.refreshState();
    const { delivered } = g.executor; g.executor.delivered = async () => { throw Object.assign(new Error('x'), { code: 'CONVERSATION_UNAVAILABLE' }); };
    await g.poll(next); g.executor.delivered = delivered; await g.poll(next); await g.poll(next);
    assert.deepEqual(g.delivered.map(row => [row.requestId.startsWith('wechat-message-'), row.scope, row.delivery.parts]), [[true, { streamId: stream('Z05'), memoryEpoch: 0 }, [{ kind: 'text', status: 'sent', chars: 8 }, { kind: 'attachment', status: told }]]], where);
    assert.match(g.said().at(-1), told === 'unsent' ? /附件：没发出/ : /附件：发送状态未知/);
    assert.equal(g.driver.calls.filter(call => call.name).length, where === 'before' ? 0 : 1);
  }
});

test('forgotten or gone meanwhile: the words went out, the file is not sent and not said to be; a content service that cannot say what was attached sends the words', async t => {
  const f = await setup(t); f.replies('MOCK 弄好了', REPORT); f.kept.delete(REPORT.ref);
  f.say('Z05', '发我'); await f.exchange();
  assert.deepEqual([f.record().status, f.out(), f.delivered[0].delivery.parts[1]], ['partial', ['MOCK 弄好了'], { kind: 'attachment', status: 'unsent', description: REPORT.name }]);
  f.state.broken = input => input.action === 'pending'; f.say('Z05', '发我'); await f.exchange();
  assert.deepEqual([f.record().status, f.out().length], ['sent', 2]);
});

test('what is taken from a task is what the driver takes', () => { assert.deepEqual([Object.keys(TYPES).toSorted(), TASK.fileBytes], [SEND_FILE.extensions.toSorted(), SEND_FILE.maxBytes]); });

test('a file the driver watches for minutes: the same send is asked after up to three times; the person\'s lease is renewed before it, what they say meanwhile is answered afterwards, the words are said once', async t => {
  const f = await setup(t), leases = []; let asked = 0;
  f.authority.turnBegin = async ({ requestId }) => { leases.push(['begin', requestId.slice(0, 7), f.now]); return { granted: true, leaseId: 'MOCK-lease' }; };
  f.authority.turnRenew = async () => { leases.push(['renew', f.now]); return { renewed: true }; };
  f.authority.turnEnd = async () => { leases.push(['end', f.now]); };
  // Each answer after 90 s, as the driver gives it; the third one says it went out.
  const sendFile = f.bridge.driver.sendFile.bind(f.bridge.driver); let from;
  f.bridge.driver.sendFile = async request => { from ??= f.now; const answer = await sendFile(request); f.tick(90000); if (++asked === 2) f.driver.inject({ account: 'Z05', kind: 'text', text: 'MOCK 到了吗', ocrConfidence: 0.95 }); return answer; };
  f.driver.sendResult(request => request.name && asked < 2 ? { status: 'unknown', reason: 'in_progress' } : 'sent');
  f.replies('MOCK 弄好了', REPORT); const first = f.executor.reply; f.executor.reply = request => request.input.text.includes('到了吗') ? 'MOCK 发过去了' : first(request);
  f.say('Z05', '发我'); await f.exchange(); await f.exchange();
  assert.deepEqual([asked, f.out(), f.records().filter(row => row.status === 'sent').length], [3, ['MOCK 弄好了', sent(REPORT), 'MOCK 发过去了'], 2]);
  // From the renewal before the file to the end of the longest watch (four answers), well within the lease.
  assert.ok(leases.some(([what, at]) => what === 'renew' && at === from)); assert.ok(4 * 120000 < TURN_LEASE_TTL_MS);
  // Still not known after the fourth: unknown, and nothing of the reply is said or sent again.
  asked = -100; f.driver.sendResult(request => request.name ? { status: 'unknown', reason: 'in_progress' } : 'sent');
  f.replies('MOCK 再来', NOTE); const before = f.driver.calls.length; f.say('Z05', '另一个呢'); await f.exchange(); await f.exchange();
  assert.deepEqual([f.driver.calls.slice(before).map(call => call.text ?? call.name), new Set(f.driver.calls.slice(before + 1).map(call => call.sendId)).size, f.records().at(-1).status], [['MOCK 再来', ...Array(4).fill(NOTE.name)], 1, 'partial_unknown']);
});

test('a turn she started (a finished job, a timed one with a line behind it): the words went out and the file did not or may not have: reported as partly out, and neither the words nor the fixed line follow', async t => {
  for (const status of ['failed', 'unknown']) for (const extra of [{ kind: 'completion', jobRef: JOB }, { kind: 'timed', event: 'MOCK 到点', remind: 'MOCK 提醒', mustSpeak: true }]) {
    const f = await setup(t); f.state.result = { title: 'MOCK 任务', status: 'done', text: 'MOCK-RESULT', files: 1 };
    f.driver.sendResult(request => request.name ? status : 'sent'); f.replies('MOCK 做完了', REPORT);
    f.authority.initiations.push({ id: 'MOCK-1', streamId: stream('Z05'), memoryEpoch: 0, expiresAt: f.now + 300000, ...extra });
    for (let i = 0; i < 3; i++) { await f.bridge.pollInitiations(); await f.settle(); }
    assert.deepEqual([f.driver.calls.map(call => call.text ?? call.name), f.acks], [['MOCK 做完了', REPORT.name], [{ id: 'MOCK-1', outcome: 'partial' }]], status + extra.kind);
  }
});
