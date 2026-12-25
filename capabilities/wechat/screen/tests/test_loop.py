import unittest

from health import WindowInfo
from tests.synth import Msg, left, make_driver, right, system
from tests.test_sender import do_send

MOM = 'Z01 妈妈'


class LoopTest(unittest.TestCase):
    def setUp(self):
        self.driver, self.s, self.clock, self.logs = make_driver(self)
        self.s.add_chat(MOM, [left('很早以前的消息')])
        self.seen = 0

    def new_events(self):
        evs, _ = self.driver.events.since(self.seen)
        if evs:
            self.seen = evs[-1]['seq']
        return [(e['account'], e['kind'], e.get('text')) for e in evs]

    def tick(self, n=1):
        for _ in range(n):
            self.driver.tick()

    def test_receive_append_and_repeats(self):
        self.s.incoming(MOM, left('T0001 今天吃了啥'))
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'text', 'T0001 今天吃了啥')])
        self.assertEqual(self.s.current, self.driver.cal['park_title'])
        self.assertEqual(self.s.unread[MOM], 0)
        self.s.incoming(MOM, left('好'), left('好'))
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'text', '好'), ('Z01', 'text', '好')])
        self.s.incoming(MOM, left('好'))
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'text', '好')])
        self.tick(3)                                      # nothing new: nothing emitted
        self.assertEqual(self.new_events(), [])
        ev = self.driver.events.since(0)[0][0]
        self.assertEqual(ev['eventId'], 'wechat:Z01:1')
        self.assertEqual(ev['ocrConfidence'], 0.97)

    def test_non_text_kinds(self):
        self.s.incoming(MOM, left('先垫一条'))
        self.tick()
        self.new_events()
        self.s.incoming(MOM, Msg('left', 'image'), Msg('left', 'sticker'),
                        Msg('left', 'card', 'c'), Msg('left', 'voice', seconds=12),
                        system('12:01'), system('"妈妈" 撤回了一条消息'))
        self.tick()
        got = self.new_events()
        self.assertEqual([k for _, k, _ in got], ['image', 'sticker', 'card'])
        self.clock.sleep(self.driver.cal['timing']['transcript_wait'])   # no transcript came (test_waiting.py)
        self.tick()
        got += self.new_events()
        self.assertEqual([k for _, k, _ in got], ['image', 'sticker', 'card', 'voice', 'recall'])
        self.assertTrue(all(t is None for _, _, t in got))
        voice = [e for e in self.driver.events.since(0)[0] if e['kind'] == 'voice'][0]
        self.assertEqual(voice['voiceSeconds'], 12)

    def test_voice_41_is_voice_never_text(self):
        # the misread of 2026-12-11: a 4.1 voice read as 7 characters of text
        self.s.incoming(MOM, left('先垫一条'))
        self.tick()
        self.new_events()
        self.s.incoming(MOM, Msg('left', 'image'), Msg('left', 'voice', seconds=9, status='unplayed'))
        self.tick()
        self.clock.sleep(self.driver.cal['timing']['transcript_wait'])
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'image', None), ('Z01', 'voice', None)])
        voice = self.driver.events.since(0)[0][-1]
        self.assertEqual(voice['voiceSeconds'], 9)

    def test_low_confidence_peer_text_is_a_gap_not_their_words(self):
        self.s.incoming(MOM, left('先垫一条'))
        self.tick()
        self.new_events()
        self.s.incoming(MOM, Msg('left', 'text', '看不清的字', conf=0.68), left('清楚的一条'))
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'gap', None), ('Z01', 'text', '清楚的一条')])
        self.assertEqual(len(self.logs.evts('low_conf')), 1)

    def test_message_arriving_before_park_is_read_in_the_same_round(self):
        self.s.incoming(MOM, left('先垫一条'))
        self.tick()
        self.new_events()
        first = self.driver.read_conversation
        arrived = []

        def read_then_arrive(account, badge):
            first(account, badge)
            if not arrived:          # comes in while the chat is still open: no badge
                arrived.append(1)
                self.s.incoming(MOM, left('刚到的一条'))
        self.driver.read_conversation = read_then_arrive
        self.s.incoming(MOM, left('第一条'))
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'text', '第一条'), ('Z01', 'text', '刚到的一条')])
        self.assertEqual(len(self.logs.evts('reread')), 1)
        self.tick(3)
        self.assertEqual(self.new_events(), [])

    def test_no_reread_when_nothing_changed(self):
        self.s.incoming(MOM, left('一条'))
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'text', '一条')])
        self.assertEqual(self.logs.evts('reread'), [])

    def test_recalled_message_is_a_recall_not_a_gap(self):
        self.s.incoming(MOM, left('第一条'), left('要撤回的'), left('第三条'))
        self.tick()
        self.new_events()
        self.s.chats[MOM][-2] = system('"妈妈" 撤回了一条消息')
        self.s.incoming(MOM, left('新的'))
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'recall', None), ('Z01', 'text', '新的')])
        self.s.incoming(MOM, left('再一条'))          # the tail now has the recall line
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'text', '再一条')])

    def test_two_recalls_at_once_are_a_gap(self):
        self.s.incoming(MOM, left('一'), left('二'), left('三'), left('四'))
        self.tick()
        self.new_events()
        self.s.chats[MOM][-3] = system('"妈妈" 撤回了一条消息')
        self.s.chats[MOM][-2] = system('"妈妈" 撤回了一条消息')
        self.s.incoming(MOM, left('新的'))
        self.tick()
        self.assertEqual([k for _, k, _ in self.new_events()][0], 'gap')

    def test_scroll_stitch_many_new_messages(self):
        self.s.incoming(MOM, left('基线'))
        self.tick()
        self.new_events()
        msgs = [left('第%02d条新消息' % i) for i in range(16)]   # more than one screen
        self.s.incoming(MOM, *msgs)
        self.tick()
        got = self.new_events()
        self.assertEqual([t for _, _, t in got], [m.text for m in msgs])
        self.assertEqual(self.s.scroll_off, 0)

    def test_unalignable_reports_gap(self):
        self.s.incoming(MOM, left('基线'))
        self.tick()
        self.new_events()
        # history rewritten under us (e.g. OCR now reads old lines differently)
        self.s.chats[MOM] = [left('完全不同的%02d' % i) for i in range(30)]
        self.s.incoming(MOM, left('新的一条'))
        self.tick()
        got = self.new_events()
        self.assertEqual(got[0][1], 'gap')
        self.assertEqual(got[1:], [('Z01', 'text', '新的一条')])
        self.assertEqual(len(self.logs.evts('gap')), 1)

    def test_unattributed_chat_is_ignored(self):
        self.s.add_chat('张三', [])
        self.s.incoming('张三', left('我是陌生人'))
        self.tick()
        self.assertEqual(self.new_events(), [])
        self.assertEqual(self.logs.evts('unattributed')[0]['reason'], 'no_code')
        self.assertEqual(self.s.current, self.driver.cal['park_title'])

    def test_self_sent_elsewhere_but_not_our_own_send(self):
        self.s.incoming(MOM, left('基线'))
        self.tick()
        self.new_events()
        r = do_send(self.driver, 'Z01', 'T0002 我发的', 'send-1')
        self.assertEqual(r['status'], 'sent')
        self.s.incoming(MOM, right('有人在手机上用小号说话'), left('收到吗'))
        self.tick()
        got = self.new_events()
        self.assertEqual(got, [('Z01', 'self_sent_elsewhere', None), ('Z01', 'text', '收到吗')])

    def test_messages_arriving_in_the_chat_during_a_send_are_kept(self):
        self.s.incoming(MOM, left('基线'))
        self.tick()
        self.new_events()

        def reply(s):
            s.chats[MOM].append(left('秒回'))      # arrives while the chat is open: no badge
        self.s.on_enter = reply
        do_send(self.driver, 'Z01', 'T0003 问一句', 'send-2')
        got = self.new_events()
        self.assertEqual(got, [('Z01', 'text', '秒回')])

    def test_nothing_happens_outside_logged_in(self):
        self.s.incoming(MOM, left('掉线时来的'))
        self.s.wins, self.s.mode = [WindowInfo(500, 200, 280, 380)], 'qr'
        self.tick(2)
        self.assertEqual(self.new_events(), [])
        self.assertEqual(self.s.unread[MOM], 1)            # chat was never opened
        self.s.wins, self.s.mode = [WindowInfo(0, 0, 1280, 800)], 'main'
        self.tick()
        self.assertEqual(self.new_events(), [('Z01', 'text', '掉线时来的')])

    def test_without_ocr_nothing_is_opened_or_sent(self):
        from ocr import UnavailableOcr
        driver, s, _, _ = make_driver(self, ocr=UnavailableOcr())
        s.add_chat(MOM, [left('早')])
        s.incoming(MOM, left('没有 OCR 时来的'))
        driver.tick()
        self.assertEqual(s.unread[MOM], 1)                 # not opened, not marked read
        self.assertEqual(driver.send('Z01', '你好', 'n1'),
                         {'sendId': 'n1', 'status': 'failed', 'reason': 'ocr_unavailable'})
        self.assertEqual(s.enter_count, 0)

    def test_main_window_is_moved_to_fill_the_screen(self):
        small = WindowInfo(180, 70, 917, 667)
        self.s.wins = [small]
        self.tick()
        self.assertEqual(self.s.moves, [(0, 0, 1280, 800)])
        self.assertEqual(self.s.wins, [WindowInfo(0, 0, 1280, 800)])
        self.assertEqual(self.driver.tracker.snapshot()[0], 'LOGGED_IN')
        self.assertEqual([r['count'] for r in self.logs.evts('window_fill')], [1])
        self.tick()                                        # filled: nothing more to do
        self.assertEqual(len(self.s.moves), 1)

    def test_window_fill_is_tried_at_most_every_30_seconds(self):
        self.s.wins = [WindowInfo(180, 70, 917, 667)]
        self.tick()
        self.s.wins = [WindowInfo(180, 70, 917, 667)]      # it did not stick
        self.clock.sleep(29)
        self.tick()
        self.assertEqual(len(self.s.moves), 1)
        self.clock.sleep(2)
        self.tick()
        self.assertEqual(len(self.s.moves), 2)
        self.assertEqual(len(self.logs.evts('window_fill')), 2)

    def test_small_windows_are_never_moved(self):
        self.s.wins = [WindowInfo(0, 0, 1280, 800), WindowInfo(400, 300, 400, 200)]   # a popup
        self.tick()
        self.s.wins, self.s.mode = [WindowInfo(500, 200, 280, 380)], 'qr'              # login window
        self.clock.sleep(60)
        self.tick()
        self.assertEqual(self.s.moves, [])
        self.assertEqual(self.logs.evts('window_fill'), [])

    def test_heartbeat_written(self):
        import json
        import os
        self.tick()
        with open(os.path.join(self.driver.cfg['state_dir'], 'heartbeat.json')) as f:
            hb = json.load(f)
        self.assertEqual(hb['state'], 'LOGGED_IN')


if __name__ == '__main__':
    unittest.main()
