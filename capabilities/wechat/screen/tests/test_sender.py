import json
import os
import threading
import time
import unittest

import health
from health import WindowInfo
from sender import SendLedger, similarity
from tests.synth import FakeClock, Msg, left, make_driver, system, temp_dir

TEXT = 'T0001 收到，测试回复'


def do_send(driver, account, text, send_id, check_newer=False):
    """driver.send blocks until the loop thread runs the job: call it from a
    helper thread and run one tick here, as the real main loop would."""
    out = {}
    t = threading.Thread(target=lambda: out.update(r=driver.send(account, text, send_id, check_newer)))
    t.start()
    deadline = time.time() + 5
    while driver.queue.empty() and t.is_alive() and time.time() < deadline:
        time.sleep(0.001)
    if t.is_alive():
        driver.tick()
    t.join(5)
    return out['r']


class SenderTest(unittest.TestCase):
    def setUp(self):
        self.driver, self.s, self.clock, self.logs = make_driver(self)
        self.s.add_chat('Z01 妈妈', [left('在吗')])
        self.driver.tick()
        self.assertEqual(self.driver.tracker.snapshot()[0], health.LOGGED_IN)

    def sends_file(self):
        with open(os.path.join(self.driver.cfg['state_dir'], 'sends.json')) as f:
            return f.read()

    def test_sent(self):
        r = do_send(self.driver, 'Z01', TEXT, 's1')
        self.assertEqual(r, {'sendId': 's1', 'status': 'sent'})
        self.assertEqual(self.s.enter_count, 1)
        self.assertEqual(self.s.chats['Z01 妈妈'][-1].text, TEXT)
        self.assertEqual(self.s.current, self.driver.cal['park_title'])   # parked again
        self.assertNotIn('收到', self.sends_file())
        self.assertNotIn('收到', self.logs.stream.getvalue())
        rec = self.logs.evts('send')[0]
        self.assertEqual((rec['status'], rec['len']), ('sent', len(TEXT)))

    def known_tail(self):
        """Z01 read once (a sent message), so that what comes later is new."""
        self.assertEqual(do_send(self.driver, 'Z01', '先发一条', 's0')['status'], 'sent')
        return self.driver.events.since(0)[1]

    def test_check_newer_refuses_with_newer_messages_reported_first(self):
        seq = self.known_tail()
        self.s.incoming('Z01 妈妈', left('又来一条'), Msg('left', 'image'))   # not read yet
        r = do_send(self.driver, 'Z01', TEXT, 's1', check_newer=True)
        self.assertEqual(r, {'sendId': 's1', 'status': 'failed', 'reason': 'newer_messages'})
        self.assertEqual(self.s.enter_count, 1)                       # only 先发一条
        self.assertNotEqual(self.s.chats['Z01 妈妈'][-1].text, TEXT)
        evs, _ = self.driver.events.since(seq)
        self.assertEqual([(e['kind'], e.get('text')) for e in evs], [('text', '又来一条'), ('image', None)])
        self.assertEqual(self.s.current, self.driver.cal['park_title'])
        # a new sendId once they are read: nothing newer, it goes
        r = do_send(self.driver, 'Z01', TEXT, 's2', check_newer=True)
        self.assertEqual(r['status'], 'sent')

    def test_check_newer_counts_neither_a_gap_nor_a_recall(self):
        seq = self.known_tail()
        self.s.chats['Z01 妈妈'][-1] = system('你撤回了一条消息')        # our 先发一条 recalled
        r = do_send(self.driver, 'Z01', TEXT, 's1', check_newer=True)
        self.assertEqual(r['status'], 'sent')
        self.assertEqual([e['kind'] for e in self.driver.events.since(seq)[0]], ['recall'])
        seq = self.driver.events.since(0)[1]
        self.s.chats['Z01 妈妈'] = [left('完全不同的%02d' % i) for i in range(30)]   # cannot be aligned
        r = do_send(self.driver, 'Z01', TEXT + '2', 's2', check_newer=True)
        self.assertEqual(r['status'], 'sent')
        self.assertEqual([e['kind'] for e in self.driver.events.since(seq)[0]], ['gap'])
        # A low-confidence text is reported as a gap, never as their words: it does not hold the send either.
        seq = self.driver.events.since(0)[1]
        self.s.incoming('Z01 妈妈', Msg('left', 'text', '看不清的字', conf=0.68))
        r = do_send(self.driver, 'Z01', TEXT + '3', 's3', check_newer=True)
        self.assertEqual(r['status'], 'sent')
        self.assertEqual([e['kind'] for e in self.driver.events.since(seq)[0]], ['gap'])

    def test_without_check_newer_it_sends_and_reads_after(self):
        seq = self.known_tail()
        self.s.incoming('Z01 妈妈', left('又来一条'))
        r = do_send(self.driver, 'Z01', TEXT, 's1')
        self.assertEqual(r['status'], 'sent')
        self.assertEqual([e.get('text') for e in self.driver.events.since(seq)[0]], ['又来一条'])

    def test_unknown_is_persisted_before_enter(self):
        seen = {}
        self.s.on_enter = lambda s: seen.update(rec=json.loads(self.sends_file())['s1'])
        do_send(self.driver, 'Z01', TEXT, 's1')
        self.assertEqual(seen['rec']['status'], 'unknown')

    def test_red_exclamation_is_failed(self):
        self.s.send_outcome = 'error'
        r = do_send(self.driver, 'Z01', TEXT, 's1')
        self.assertEqual((r['status'], r['reason']), ('failed', 'exclamation'))

    def test_spinner_or_nothing_is_unknown(self):
        self.s.send_outcome = 'spinner'
        r = do_send(self.driver, 'Z01', TEXT, 's1')
        self.assertEqual((r['status'], r['reason']), ('unknown', 'timeout'))
        self.s.send_outcome = 'vanish'
        r = do_send(self.driver, 'Z01', TEXT + '2', 's2')
        self.assertEqual((r['status'], r['reason']), ('unknown', 'timeout'))
        self.assertEqual(self.s.enter_count, 2)

    def test_state_lost_after_enter_is_unknown(self):
        def crash(s):
            s.alive = False
        self.s.on_enter = crash
        r = do_send(self.driver, 'Z01', TEXT, 's1')
        self.assertEqual((r['status'], r['reason']), ('unknown', 'state_lost'))

    def test_same_send_id_is_never_retried(self):
        self.s.send_outcome = 'spinner'
        first = do_send(self.driver, 'Z01', TEXT, 's1')
        self.s.send_outcome = 'ok'
        again = self.driver.send('Z01', TEXT, 's1')     # answered without the loop
        self.assertEqual(again, first)
        self.assertEqual(self.s.enter_count, 1)
        # and across a restart with the same state directory
        d2, _, _, _ = make_driver(self, screen=self.s, state_dir=self.driver.cfg['state_dir'])
        self.assertEqual(d2.send('Z01', TEXT, 's1'), first)
        self.assertEqual(self.s.enter_count, 1)

    def test_readback_mismatch_clears_and_fails(self):
        self.s.garble_paste = True
        r = do_send(self.driver, 'Z01', TEXT, 's1')
        self.assertEqual((r['status'], r['reason']), ('failed', 'readback_mismatch'))
        self.assertEqual((self.s.enter_count, self.s.input), (0, ''))

    def test_text_with_small_emoji_is_sent_once(self):
        # The input box and our bubble show the emoji as pictures; no template
        # knows them, so they read back as [表情] and still count as a match.
        self.s.emoji_pictures = True
        text = '合成好的[微笑]明天见[OK]'
        r = do_send(self.driver, 'Z01', text, 's1')
        self.assertEqual(r, {'sendId': 's1', 'status': 'sent'})
        self.assertEqual(self.s.enter_count, 1)
        self.assertTrue(self.s.chats['Z01 妈妈'][-1].emoji)
        kinds = [e['kind'] for e in self.driver.events.since(0)[0]]
        self.assertNotIn('self_sent_elsewhere', kinds)     # our own bubble, read with [表情]

    def test_leftover_input_is_cleared_first(self):
        self.s.input = '上次没发完的字'
        r = do_send(self.driver, 'Z01', TEXT, 's1')
        self.assertEqual(r['status'], 'sent')
        self.assertEqual(self.s.chats['Z01 妈妈'][-1].text, TEXT)

    def test_wrong_or_missing_chat_fails_before_typing(self):
        r = do_send(self.driver, 'Z05', TEXT, 's1')
        self.assertEqual((r['status'], r['reason']), ('failed', 'attribution'))
        self.assertEqual((self.s.enter_count, self.s.input), (0, ''))

    def test_not_logged_in_refuses(self):
        self.s.wins, self.s.mode = [WindowInfo(500, 200, 280, 380)], 'qr'
        self.driver.tick()
        self.assertEqual(self.driver.tracker.snapshot()[0], health.QR_SHOWN)
        r = self.driver.send('Z01', TEXT, 's1')
        self.assertEqual(r, {'sendId': 's1', 'status': 'failed', 'reason': 'not_logged_in'})
        self.assertEqual(self.s.enter_count, 0)
        self.assertEqual(len(self.logs.evts('shot')), 1)     # one state-change shot

    def test_queued_send_refused_if_state_drops_before_loop_runs_it(self):
        out = {}
        t = threading.Thread(target=lambda: out.update(r=self.driver.send('Z01', TEXT, 's1')))
        t.start()
        while self.driver.queue.empty():
            time.sleep(0.001)
        self.s.alive = False
        self.driver.tick()
        t.join(5)
        self.assertEqual(out['r']['reason'], 'not_logged_in')
        self.assertEqual(self.s.enter_count, 0)


class LedgerTest(unittest.TestCase):
    def test_attempting_becomes_failed_on_restart_but_unknown_stays(self):
        path = os.path.join(temp_dir(self), 'sends.json')
        led = SendLedger(path, FakeClock())
        led.claim('a', 3, 'ab' * 8)
        led.claim('b', 3, 'cd' * 8)
        led.set('b', 'unknown', 'pending')
        led2 = SendLedger(path, FakeClock())
        self.assertEqual(led2.get('a')['status'], 'failed')
        self.assertEqual(led2.get('a')['reason'], 'interrupted_before_enter')
        self.assertEqual(led2.get('b')['status'], 'unknown')
        self.assertFalse(led2.claim('a', 3, 'x'))

    def test_similarity(self):
        self.assertEqual(similarity('你 好', '你好'), 1.0)
        self.assertLess(similarity('你好呀今天', '乱乱'), 0.9)

    def test_similarity_takes_emoji_as_wildcards(self):
        self.assertEqual(similarity('好的[微笑]明天', '好的[表情]明天'), 1.0)
        self.assertEqual(similarity('好的［微笑］', '好的[表情]'), 1.0)      # full-width brackets (NFKC)
        self.assertLess(similarity('[微笑]', ''), 0.9)                      # an emoji still has to be there
        self.assertLess(similarity('好[微笑]', '好'), 0.9)
        self.assertLess(similarity('今天[微笑]下雨', '明天[表情]下雨'), 0.9)  # the rest must match


if __name__ == '__main__':
    unittest.main()
