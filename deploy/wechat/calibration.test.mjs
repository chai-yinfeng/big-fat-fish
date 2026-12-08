import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactEvent, sendText, summarizeLog } from './calibration/probe.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const screen = path.join(here, '../../capabilities/wechat/screen');
const read = relative => fs.readFileSync(path.join(here, relative), 'utf8');

test('a calibration event line keeps only seq, account code, kind, length, confidence and the test number', () => {
  const secret = '今天去医院复查';
  const row = redactEvent({ seq: 12, eventId: 'wechat:Z01:12', account: 'Z01', kind: 'text', text: `校准 07 ${secret}`, ocrConfidence: 0.91234, at: '2026-12-08T00:00:00Z' });
  assert.deepEqual(row, { seq: 12, account: 'Z01', kind: 'text', len: 6 + secret.length, ocrConfidence: 0.912, number: 7 });
  assert.ok(!JSON.stringify(row).includes(secret));
  // Group titles, nicknames and untagged text never reach the output.
  const group = redactEvent({ seq: 13, account: 'group:家人群', kind: 'text', text: '晚饭吃什么', group: { title: '家人群', speaker: '妈妈' } });
  assert.deepEqual(group, { seq: 13, account: 'group', kind: 'text', len: 5, ocrConfidence: null, number: null });
  assert.ok(!/家人群|妈妈|晚饭/.test(JSON.stringify(group)));
  assert.equal(redactEvent({ seq: 14, account: '*', kind: 'gap' }).account, '*');
  assert.equal(redactEvent({ seq: 15, account: 'Z01 张三', kind: 'text', text: 'x' }).account, 'other');
});

test('calibration sends only the fixed numbered text', () => {
  assert.equal(sendText(7), '校准 07');
  assert.equal(sendText(12, true), '校准 12 [微笑]');
  assert.throws(() => sendText(-1), /NUMBER_INVALID/);
  assert.throws(() => sendText(1.5), /NUMBER_INVALID/);
});

test('the driver log summary is counts and confidence numbers only', () => {
  const lines = [
    { evt: 'state', state: 'LOGGED_IN', prev: 'QR_SHOWN' },
    { evt: 'event', kind: 'text', seq: 1, len: 5, conf: 0.95 },
    { evt: 'event', kind: 'text', seq: 2, len: 5, conf: 0.85 },
    { evt: 'event', kind: 'text', seq: 3, len: 5, conf: 0.75 },
    { evt: 'event', kind: 'image', seq: 4 },
    { evt: 'send', status: 'sent', len: 5, ms: 3000 },
    { evt: 'send', status: 'failed', reason: 'readback_mismatch', len: 5, ms: 2000 },
    { evt: 'gap', count: 2 },
    { evt: 'unattributed', reason: 'title' },
    { evt: 'ocr', kind: 'title', conf: 0.97 },
    { evt: 'ocr', kind: 'input', conf: 0.88 },
    { evt: 'ocr', kind: 'badge', conf: 0.99 },
  ].map(row => JSON.stringify({ ts: '2026-12-08T00:00:00Z', ...row }));
  const summary = summarizeLog(lines.join('\n') + '\nnot json\n');
  assert.equal(summary.lines, 13); assert.equal(summary.unreadable, 1);
  assert.deepEqual(summary.states, { LOGGED_IN: 1 });
  assert.deepEqual(summary.events, { text: 3, image: 1 });
  assert.deepEqual(summary.confidence.text, { n: 3, min: 0.75, p10: 0.75, p50: 0.85, max: 0.95, below090: 2, below080: 1 });
  assert.deepEqual(summary.sends, { sent: 1, 'failed/readback_mismatch': 1 });
  assert.deepEqual(summary.confidence['ocr.input'], { n: 1, min: 0.88, p10: 0.88, p50: 0.88, max: 0.88, below090: 1, below080: 0 });
  assert.deepEqual(Object.keys(summary.confidence).sort(), ['ocr.badge', 'ocr.input', 'ocr.title', 'text']);
  assert.equal(summary.gaps, 1); assert.deepEqual(summary.unattributed, { title: 1 });
});

test('requirements.lock pins every top-level wxscreen requirement, each with one sha256', () => {
  const lock = read('requirements.lock');
  const pins = new Map([...lock.matchAll(/^([a-z0-9._-]+)==(\S+) \\\n {4}--hash=sha256:([a-f0-9]{64})$/gm)].map(([, name, version]) => [name, version]));
  const entries = lock.split('\n').filter(line => /^[a-z0-9]/i.test(line));
  assert.equal(pins.size, entries.length, 'every entry is name==version with a hash');
  for (const file of ['requirements.txt', 'requirements-ocr.txt']) {
    for (const line of fs.readFileSync(path.join(screen, file), 'utf8').split('\n')) {
      const match = /^([A-Za-z0-9._-]+)==(\S+)$/.exec(line.trim());
      if (match) assert.equal(pins.get(match[1].toLowerCase()), match[2], `${file} ${match[1]}`);
    }
  }
});

test('the calibration overlay only adds the socket directory, the HMAC key and the driver config; no port is published', () => {
  const compose = read('calibration/compose.override.yaml');
  assert.ok(!/^\s*ports:/m.test(compose));
  assert.match(compose, /wechat-poc\/secrets\/wxscreen\.hmac:\/run\/secrets\/wxscreen\.hmac:ro/);
  assert.match(compose, /wechat-poc\/calib\/wxscreen\.json:\/etc\/wxscreen\.json:ro/);
  assert.match(compose, /wechat-poc\/wxscreen-sock:\/run\/wxscreen-sock\n/);
  const dockerfile = read('calibration/Dockerfile');
  assert.match(dockerfile, /--require-hashes/);
  assert.ok(!/(HTTP|HTTPS)_PROXY|7890/.test(dockerfile.replace(/^#.*$/gm, '')), 'no proxy in the image');
});

test('the calibration driver config is accepted by wxscreen config.load', t => {
  const python = spawnSync('python3', ['-I', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import config; c = config.load(sys.argv[2]); print(c["socket_path"], oct(c["socket_mode"]), c["ocr_engine"])', screen, path.join(here, 'calibration/wxscreen.json')], { encoding: 'utf8' });
  if (python.error) { t.skip('no python3'); return; }
  assert.equal(python.status, 0, python.stderr);
  assert.equal(python.stdout.trim(), '/run/wxscreen-sock/driver.sock 0o600 rapidocr');
});
