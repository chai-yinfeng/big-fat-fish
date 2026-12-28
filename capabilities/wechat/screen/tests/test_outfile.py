"""Sending a file. The real client has never been seen doing it, so what shows on screen is this test's own FileLook on
the synthetic WeChat: the rules around it are tested (once per sendId, unknown before Enter, the right chat), not the
look. The driver as it ships has none and refuses."""
import json
import os
import stat
import unittest

import health
import outfile
from outfile import MAX_BYTES, OutFile, clean_name, placed
from tests.synth import FakeWeChat, left, make_driver, temp_dir
from tests.test_sender import do_send

DATA = '合成的文件内容'.encode()


class SyntheticLook(outfile.FileLook):
    target = 'text/uri-list'

    def __init__(self, screen):
        self.s = screen
        self.fails = False

    def pasted(self, img, file):
        if self.fails:
            raise RuntimeError('合成故障')
        self.there = len(self.s.chats[self.s.current])
        return not self.s.input and self.s.input_file == (file.name, file.data)

    def bubble(self, img, before, file):
        last = (self.s.chats[self.s.current][self.there:] or [None])[-1]
        if last is None or last.card['title'] != file.name:
            return None
        return 'clean' if last.status == 'ok' else last.status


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


class ShippedTest(unittest.TestCase):
    def test_every_file_is_refused_before_anything_touches_the_screen(self):
        driver, s, clock, logs = make_driver(self)
        s.add_chat('Z01 妈妈', [left('在吗')])
        driver.tick()
        s.keys.clear()
        refused = {'sendId': 'f1', 'status': 'failed', 'reason': 'not_calibrated'}
        self.assertEqual(driver.send('Z01', OutFile('报告.pdf', DATA), 'f1'), refused)
        self.assertEqual(driver.send('Z01', OutFile('报告.pdf', DATA), 'f1'), refused)
        # Nor by the sender itself.
        self.assertEqual(driver.sender.send('Z01', OutFile('报告.pdf', DATA), 'f2')[0]['reason'], 'not_calibrated')
        self.assertTrue(driver.queue.empty())
        self.assertEqual((s.keys, s.clipboard_file, os.path.exists(driver.cfg['out_dir'])), ([], None, False))


class SendFileTest(unittest.TestCase):
    def setUp(self):
        self.s = FakeWeChat()
        self.look = SyntheticLook(self.s)
        self.driver, _, self.clock, self.logs = make_driver(self, screen=self.s, file_look=self.look)
        self.s.add_chat('Z01 妈妈', [left('在吗')])
        self.driver.tick()

    def send(self, send_id='f1', account='Z01', **kw):
        return do_send(self.driver, account, OutFile('报告.pdf', DATA), send_id, **kw)

    def assert_nothing_went_out(self):
        self.assertEqual((self.s.enter_count, self.s.sent_files, self.s.input_file), (0, [], None))
        self.assertEqual(self.s.current, self.driver.cal['park_title'])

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
        again, _, _, _ = make_driver(self, screen=self.s, state_dir=self.driver.cfg['state_dir'], file_look=self.look)
        self.assertEqual(again.send('Z01', OutFile('报告.pdf', DATA), 'f1'), first)
        self.assertEqual(self.s.enter_count, 1)

    def test_outcomes(self):
        for n, (outcome, status, reason) in enumerate((('error', 'failed', 'exclamation'), ('vanish', 'unknown', 'timeout'))):
            self.s.send_outcome = outcome
            r = self.send('o%d' % n)
            self.assertEqual((r['status'], r['reason']), (status, reason))

        def crash(s):
            s.alive = False
        self.s.on_enter = crash
        r = self.send('o9')
        self.assertEqual((r['status'], r['reason']), ('unknown', 'state_lost'))

    def test_what_was_not_pasted_as_it_is_does_not_go(self):
        self.s.file_target = 'x-special/gnome-copied-files'          # this WeChat does not take what it is offered
        self.assertEqual(self.send()['reason'], 'readback_mismatch')
        self.s.file_target = 'text/uri-list'
        self.look.fails = True
        self.assertEqual(self.send('f2')['reason'], 'error_RuntimeError')
        self.assert_nothing_went_out()

    def test_the_wrong_chat_before_or_after_the_paste(self):
        self.assertEqual(self.send(account='Z05')['reason'], 'attribution')
        pasted = self.look.pasted

        def moved(img, file):                                       # the title is read again on the frame that shows the file
            self.s.registry[id(img)] = [r for r in self.s.registry[id(img)] if r[2] != 'Z01 妈妈'] + [(400, 58, 'Z02 别人', 0.97)]
            return pasted(img, file)
        self.look.pasted = moved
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
