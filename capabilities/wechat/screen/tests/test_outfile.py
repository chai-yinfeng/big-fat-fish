"""Sending a file, on a synthetic WeChat that draws the input box's card and the chat's as measured on the real client
(2026-12-28). What a failure looks like there nobody has seen; the marks drawn here for one are invented."""
import json
import os
import stat
import unittest
from unittest import mock

import health
from outfile import MAX_BYTES, OutFile, clean_name, placed
from tests.synth import Msg, left, make_driver, system, temp_dir
from tests.test_sender import do_send

DATA = '合成的文件内容'.encode()


class NameTest(unittest.TestCase):
    def test_clean_name(self):
        for given, name in (('报告.pdf', '报告.pdf'), ('A.B.XLSX', 'A.B.xlsx'), ('../../etc/a.txt', 'a.txt'), ('C:\\x\\表 1.csv', '表 1.csv'),
                            ('a\n\tb\u202e.md', 'a b.md'), ('.隐藏.txt', '隐藏.txt'), ('a<b>:"|?*.txt', 'a_b______.txt'), ('程序.exe.pdf', '程序.exe.pdf')):
            self.assertEqual(clean_name(given), name, repr(given))
        for bad in ('a.exe', 'a.pdf.exe', 'a.zip', 'a.docm', 'a.doc', 'pdf', '.pdf', ' . .pdf', 'a.pdf/', '', 'a.', None, 3, ['a.pdf']):
            self.assertIsNone(clean_name(bad), repr(bad))
        for char, chars in (('a', 80), ('长', 70), ('😀', 53)):
            long = clean_name(char * 300 + '.docx')
            self.assertEqual((len(long), long[-6:]), (chars, char + '.docx'))
            self.assertLessEqual(len(long.encode()), 200)

    def test_placed_is_private_and_gone_afterwards(self):
        root = os.path.join(temp_dir(self), 'out')
        with self.assertRaises(KeyError):
            with placed(root, OutFile('报告.pdf', DATA)) as path:
                self.assertEqual(os.path.basename(path), '报告.pdf')
                self.assertEqual([stat.S_IMODE(os.stat(p).st_mode) for p in (root, os.path.dirname(path), path)], [0o700, 0o700, 0o600])
                with open(path, 'rb') as f:
                    self.assertEqual(f.read(), DATA)
                raise KeyError
        self.assertEqual(os.listdir(root), [])


def kb(n):
    return b'x' * (n * 1024)


class SendFileTest(unittest.TestCase):
    def setUp(self):
        self.driver, self.s, self.clock, self.logs = make_driver(self)
        self.driver.cal['timing']['send_poll'] = 2.5      # fewer frames to draw
        self.s.add_chat('Z01 妈妈', [left('在吗')])
        self.driver.tick()

    def send(self, send_id='f1', account='Z01', name='报告.pdf', data=DATA, **kw):
        return do_send(self.driver, account, OutFile(name, data), send_id, **kw)

    def assert_nothing_went_out(self):
        self.assertEqual((self.s.enter_count, self.s.sent_files, self.s.input_file), (0, [], None))
        self.assertEqual(self.s.current, self.driver.cal['park_title'])

    def events(self):
        return [e['kind'] for e in self.driver.events_since(0, 0)['events']]

    def goes_up_for(self, looks, then='ok'):
        """The next file is still going up for this many looks at the screen."""
        def entered(s):
            card = s.chats['Z01 妈妈'][-1]
            card.status = 'spinner'
            s.later = [looks, lambda: setattr(card, 'status', then)]
        self.s.on_enter = entered

    def tearDown(self):
        out = self.driver.cfg['out_dir']
        self.assertEqual(os.listdir(out) if os.path.exists(out) else [], [])        # never left behind

    def test_sent_once(self):
        self.assertEqual(self.send(), {'sendId': 'f1', 'status': 'sent'})
        self.assertEqual(self.send(), {'sendId': 'f1', 'status': 'sent'})
        self.assertEqual((self.s.enter_count, self.s.sent_files), (1, [('报告.pdf', DATA)]))
        self.assertEqual(self.s.current, self.driver.cal['park_title'])
        with open(os.path.join(self.driver.cfg['state_dir'], 'sends.json')) as f:
            kept = f.read()
        for text in (kept, self.logs.stream.getvalue()):
            self.assertNotIn('报告', text)
            self.assertNotIn(ascii('报告')[1:-1], text)
        rec = self.logs.evts('send')[0]
        self.assertEqual((rec['status'], rec['len']), ('sent', len(DATA)))

    def test_every_kind_and_size_and_a_name_cut_short(self):
        for n, (name, data) in enumerate((('a.txt', b'x'), ('笔记 2.md', kb(1)), ('表.xlsx', kb(66) + b'x' * 800), ('大.pdf', bytes(MAX_BYTES)))):
            self.assertEqual(self.send('k%d' % n, name=name, data=data)['status'], 'sent', name)
        self.s.shown_name = lambda name: name[:9] + '…' + name[-7:]
        self.assertEqual(self.send('k8', name='二〇二六年家里各项开支的整理和说明.docx')['status'], 'sent')
        self.s.shown_name = lambda name: name[:2] + '…'        # too little to go by
        self.assertEqual(self.send('k9', name='二〇二六年家里各项开支的整理和说明.docx')['reason'], 'readback_mismatch')

    def test_waits_while_it_goes_up(self):
        self.goes_up_for(10)
        t0 = self.clock()
        self.assertEqual(self.send()['status'], 'sent')
        self.assertGreater(self.clock() - t0, 10)

    def test_it_is_watched_for_as_long_as_its_size_takes(self):
        self.s.send_outcome = 'spinner'
        took = []
        for n, data in enumerate((DATA, bytes(MAX_BYTES // 4))):
            t0 = self.clock()
            self.assertEqual(self.send('w%d' % n, data=data)['reason'], 'timeout')
            took.append(self.clock() - t0)
        self.assertTrue(20 < took[0] < 35 and 52 < took[1] < 67, took)

    def test_a_call_that_ends_while_it_still_goes_up_says_so(self):
        answers = []

        def entered(s):
            with mock.patch('loop.SEND_WAIT', 0.01):              # the bridge asks again with the same sendId
                answers.append(self.driver.send('Z01', OutFile('报告.pdf', DATA), 'f1'))
        self.s.on_enter = entered
        self.assertEqual(self.send(), {'sendId': 'f1', 'status': 'sent'})
        self.assertEqual(answers, [{'sendId': 'f1', 'status': 'unknown', 'reason': 'in_progress'}])
        self.assertEqual(self.s.enter_count, 1)

    def test_unknown_is_persisted_before_enter_and_never_sent_again(self):
        seen = {}

        def entered(s):
            with open(os.path.join(self.driver.cfg['state_dir'], 'sends.json')) as f:
                seen.update(json.load(f)['f1'])
        self.s.on_enter = entered
        self.s.send_outcome = 'spinner'
        first = self.send()
        self.assertEqual(seen['status'], 'unknown')
        self.assertEqual(first, {'sendId': 'f1', 'status': 'unknown', 'reason': 'timeout'})
        self.s.send_outcome = 'ok'
        self.assertEqual(self.send(), first)
        again, _, _, _ = make_driver(self, screen=self.s, state_dir=self.driver.cfg['state_dir'])
        self.assertEqual(again.send('Z01', OutFile('报告.pdf', DATA), 'f1'), first)
        self.assertEqual(self.s.enter_count, 1)

    def test_whatever_is_not_surely_out_is_unknown(self):
        for outcome in ('error', 'odd', 'vanish'):
            self.s.send_outcome = outcome
            r = self.send(outcome)
            self.assertEqual((r['status'], r['reason']), ('unknown', 'timeout'), outcome)
        self.s.send_outcome = 'ok'
        refused = system('消息已发出，但被对方拒收了')
        self.s.on_enter = lambda s: s.chats['Z01 妈妈'].append(refused)
        self.assertEqual(self.send('refused')['status'], 'unknown')
        self.s.on_enter = lambda s: setattr(s, 'input', '又有字')
        self.assertEqual(self.send('input')['status'], 'unknown')
        self.s.on_enter = lambda s: s.chats['Z01 妈妈'][-1].card.update(title='别的东西.pdf')
        self.s.input = ''
        self.assertEqual(self.send('name')['status'], 'unknown')

        def crash(s):
            s.alive = False
        self.s.on_enter = crash
        r = self.send('o9')
        self.assertEqual((r['status'], r['reason']), ('unknown', 'state_lost'))

    def test_the_same_file_again_is_not_taken_for_the_old_one(self):
        # A chat not yet full, then one that moves up with each new card.
        for n in range(7):
            if n % 3 == 2:
                self.s.chats['Z01 妈妈'].append(left('第 %d 次' % n))
            self.assertEqual(self.send('a%d' % n)['status'], 'sent', n)
            self.s.send_outcome = 'vanish'
            self.assertEqual(self.send('b%d' % n)['status'], 'unknown', n)
            self.s.send_outcome = 'ok'
        self.assertEqual(len(self.s.sent_files), 7)

    def test_a_screen_full_of_the_same_card_does_not_say_whether_one_more_came(self):
        self.s.chats['Z01 妈妈'] += [Msg('right', 'card', card=self.s.file_card('报告.pdf', DATA)) for _ in range(6)]
        self.assertEqual(self.send()['reason'], 'timeout')

    def test_a_message_that_comes_in_meanwhile(self):
        do_send(self.driver, 'Z01', '先发一条', 's0')
        self.s.on_enter = lambda s: s.chats['Z01 妈妈'].append(left('收到了吗'))
        self.assertEqual(self.send()['status'], 'sent')
        self.assertEqual(self.events(), ['text'])

    def test_its_card_is_ours(self):
        do_send(self.driver, 'Z01', '先发一条', 's0')
        self.goes_up_for(5)
        self.send()
        self.s.on_enter = None
        self.s.send_outcome = 'spinner'
        self.assertEqual(self.send('f2')['status'], 'unknown')
        self.assertEqual(self.events(), [])
        # One sent on the phone is not.
        self.s.chats['Z01 妈妈'].append(Msg('right', 'card', card=self.s.file_card('手机上发的.pdf', DATA)))
        self.s.incoming('Z01 妈妈', left('这是什么'))
        self.driver.tick()
        self.assertEqual(self.events(), ['self_sent_elsewhere', 'text'])
        # The peer's is theirs, also right after ours.
        self.s.send_outcome = 'ok'
        self.assertEqual(self.send('f3')['status'], 'sent')
        self.s.incoming('Z01 妈妈', Msg('left', 'card', card=self.s.file_card('报告.pdf', DATA)))
        for _ in range(40):
            self.driver.tick()
            self.clock.sleep(1)
        self.assertEqual(self.events(), ['self_sent_elsewhere', 'text', 'card'])

    def test_what_was_not_pasted_as_it_is_does_not_go(self):
        self.s.takes_files = False
        self.assertEqual(self.send()['reason'], 'readback_mismatch')
        self.s.takes_files = True
        for n, change in enumerate((dict(title='别的.pdf'), dict(size='9.0K'), dict(title='报告1.pdf'))):
            card = self.s.file_card
            self.s.file_card = lambda name, data: dict(card(name, data), **change)
            self.assertEqual(self.send('c%d' % n)['reason'], 'readback_mismatch', change)
            self.s.file_card = card
        self.driver.sender.file_look.pasted = lambda *a: 1 / 0
        self.assertEqual(self.send('f2')['reason'], 'error_ZeroDivisionError')
        self.assert_nothing_went_out()

    def test_the_wrong_chat_before_or_after_the_paste(self):
        self.assertEqual(self.send(account='Z05')['reason'], 'attribution')
        pasted = self.driver.sender.file_look.pasted

        def moved(img, file):                                       # the title is read again on the frame that shows the file
            self.s.registry[id(img)] = [r for r in self.s.registry[id(img)] if r[2] != 'Z01 妈妈'] + [(400, 58, 'Z02 别人', 0.97)]
            return pasted(img, file)
        self.driver.sender.file_look.pasted = moved
        self.assertEqual(self.send('f2')['reason'], 'attribution')
        self.assert_nothing_went_out()

    def test_newer_messages_and_not_logged_in(self):
        self.assertEqual(do_send(self.driver, 'Z01', '先发一条', 's0')['status'], 'sent')
        self.s.enter_count = 0
        self.s.incoming('Z01 妈妈', left('又来一条'))
        self.assertEqual(self.send(check_newer=True)['reason'], 'newer_messages')
        self.s.alive = False
        self.driver.tick()
        self.assertEqual(self.driver.tracker.snapshot()[0], health.NO_WINDOW)
        self.assertEqual(self.driver.send('Z01', OutFile('报告.pdf', DATA), 'f2')['reason'], 'not_logged_in')
        self.assert_nothing_went_out()


if __name__ == '__main__':
    unittest.main()
