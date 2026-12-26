"""The bytes of a file the peer sent (files.py), and its card in the loop.
Synthetic names, bytes and screens only."""

import json
import os
import time
import unittest
from unittest import mock

import files
from files import MAX_BYTES, ReceivedFiles, name_match, size_range
from health import WindowInfo
from tests.synth import Msg, left, temp_dir
from tests.test_waiting import MOM, DAD, Base

ARRIVED = files.arrived         # the real one; Store replaces it
NOW = 1_800_000_000.0
MONTH = time.strftime('%Y-%m', time.localtime(NOW))


class Store:
    """WeChat's directory. A ctime cannot be set, so files.arrived is replaced
    by what save() was told."""

    def __init__(self, test, root, account='wxid_mock_1'):
        self.root, self.came = root, {}
        patch = mock.patch.object(files, 'arrived', lambda st: self.came.get(st.st_ino, 0))
        patch.start()
        test.addCleanup(patch.stop)
        self.dir = os.path.join(root, account, 'msg', 'file', MONTH)
        os.makedirs(self.dir, exist_ok=True)

    def save(self, name, data, at=NOW, directory=None):
        path = os.path.join(directory or self.dir, name)
        with open(path, 'wb') as f:
            f.write(data)
        os.utime(path, (0, 0))           # says nothing
        self.came[os.stat(path).st_ino] = at
        return path


class FindTest(unittest.TestCase):
    def setUp(self):
        self.root = os.path.join(temp_dir(self), 'xwechat_files')
        self.store = Store(self, self.root)
        self.files = ReceivedFiles(self.root)

    def find(self, name, size, seen=NOW, now=NOW):
        self.why = self.files.find(name, size, seen, now)
        return self.why[2]

    def test_sent_again(self):
        # WeChat keeps the first time's mtime on the second copy; only the ctime says which came now.
        data = b'%PDF-mock'
        self.store.save('合成行程表.pdf', data, at=NOW - 86400)
        self.assertIsNone(self.find('合成行程表.pdf', '9B'))
        self.assertEqual(self.why[:2], ('old', 1))
        self.store.save('合成行程表(1).pdf', data, at=NOW)
        self.assertEqual(self.find('合成行程表.pdf', '9B'), data)
        self.assertEqual(self.why[:2], ('found', 1))

    def test_the_file_systems_own_ctime(self):
        path = os.path.join(self.root, 'wxid_mock_1', 'msg', 'file', time.strftime('%Y-%m'))
        os.makedirs(path, exist_ok=True)
        path = self.store.save('合成行程表.pdf', b'abc', directory=path)       # its mtime: 1970
        now = time.time()
        with mock.patch.object(files, 'arrived', ARRIVED):
            self.assertEqual(self.find('合成行程表.pdf', '3B', seen=now, now=now), b'abc')
            os.utime(path, (now + 7200, now + 7200))
            self.assertIsNone(self.find('合成行程表.pdf', '3B', seen=now + 3600, now=now))
        self.assertEqual(self.why[:2], ('old', 1))

    def test_why_there_is_none(self):
        self.assertIsNone(self.find('合成表.xlsx', '3B'))
        self.assertEqual(self.why[:2], ('no_name', 0))
        for n, name in enumerate(('合成表.xlsx', '合成表(1).xlsx', '别的.txt')):
            self.store.save(name, b'aa%d' % n)
        for args, why in ((('合成别的文件.pdf', '3B'), ('no_name', 3)), ((None, '3B'), ('no_name', 0)), (('合成表.xlsx', '9B'), ('size', 2)),
                          (('合成表.xlsx', None), ('size', 0)), (('合成表.xlsx', '9.5M'), ('size', 0))):
            self.assertIsNone(self.find(*args))
            self.assertEqual(self.why[:2], why, args)
        os.unlink(os.path.join(self.store.dir, '合成表.xlsx'))
        self.store.save('合成表(2).xlsx', b'aa9')
        self.assertIsNone(self.find('合成表.xlsx', '3B'))
        self.assertEqual(self.why[:2], ('several', 2))

    def test_by_name_size_and_time(self):
        data = b'x' * 68365
        self.store.save('合成行程表.pdf', data)
        self.assertEqual(self.find('合成行程表.pdf', '66.8K'), data)          # 68365 / 1024 = 66.76
        self.assertEqual(self.find('合成行 程表．pdf', '66.8K'), data)
        self.assertEqual(self.find('合成行租表.pdf', '66.8K'), data)          # one character misread
        self.assertIsNone(self.find('合成别的文件.pdf', '66.8K'))
        self.assertIsNone(self.find('合成行程表.pdf', '68.4K'))
        self.assertIsNone(self.find('合成行程表.pdf', None))
        self.assertIsNone(self.find('合成行程表.pdf', '66.8K', seen=NOW + 3600))     # there long before this message

    def test_a_copy_and_a_shortened_name(self):
        self.store.save('合成表.xlsx', b'old' * 10, at=NOW - 86400)
        self.store.save('合成表(1).xlsx', b'new' * 10)
        self.assertEqual(self.find('合成表.xlsx', '30B'), b'new' * 10)
        self.store.save('合成的一个名字特别特别长的文件最终版.docx', b'long')
        self.assertEqual(self.find('合成的一个名字…最终版.docx', '4B'), b'long')
        self.assertEqual(name_match('合…x', '合成的.docx'), 0.0)

    def test_another_number_is_another_file(self):
        self.store.save('合成报告的附件2.pdf', b'two')
        self.assertIsNone(self.find('合成报告的附件1.pdf', '3B'))
        self.store.save('合成报告的附件1.pdf', b'one')
        self.assertEqual(self.find('合成报告的附件1.pdf', '3B'), b'one')

    def test_several_that_fit(self):
        self.store.save('合成表.xlsx', b'aaa')
        self.store.save('合成表(1).xlsx', b'aaa')
        self.assertEqual(self.find('合成表.xlsx', '3B'), b'aaa')              # the same bytes: either one
        self.store.save('合成表(2).xlsx', b'bbb')
        self.assertIsNone(self.find('合成表.xlsx', '3B'))

    def test_last_month_too_and_nothing_else(self):
        t = time.localtime(NOW)
        last = '%04d-%02d' % ((t.tm_year, t.tm_mon - 1) if t.tm_mon > 1 else (t.tm_year - 1, 12))
        base = os.path.join(self.root, 'wxid_mock_1')
        for where, there in (((base, 'msg', 'file', last), True), ((base, 'msg', 'file', '2001-01'), False),
                             ((base, 'db_storage', 'message'), False), ((base, 'msg', 'attach'), False)):
            d = os.path.join(*where)
            os.makedirs(d)
            path = self.store.save('合成表.xlsx', b'aaa', directory=d)
            self.assertEqual(self.find('合成表.xlsx', '3B'), b'aaa' if there else None, where)
            os.unlink(path)

    def test_no_link_no_directory_no_pipe(self):
        outside = temp_dir(self)
        target = self.store.save('合成表.xlsx', b'aaa', directory=outside)
        os.symlink(target, os.path.join(self.store.dir, '合成表.xlsx'))
        os.mkdir(os.path.join(self.store.dir, '合成夹.pdf'))
        os.mkfifo(os.path.join(self.store.dir, '合成管.pdf'))
        for name in ('合成表.xlsx', '合成夹.pdf', '合成管.pdf'):
            for size in ('0B', '3B', '64B', '96B'):
                self.assertIsNone(self.find(name, size))
        os.symlink(os.path.dirname(os.path.dirname(os.path.dirname(self.store.dir))), os.path.join(self.root, 'wxid_mock_2'))
        os.unlink(os.path.join(self.store.dir, '合成表.xlsx'))
        month = os.path.join(self.root, 'wxid_mock_3', 'msg', 'file')
        os.makedirs(month)
        os.symlink(outside, os.path.join(month, MONTH))
        self.assertIsNone(self.find('合成表.xlsx', '3B'))

    def test_too_large_is_not_read(self):
        self.assertIsNone(self.find('合成大.zip', '9.5M'))
        path = os.path.join(self.store.dir, '合成大.zip')
        with open(path, 'wb') as f:
            f.truncate(MAX_BYTES + 1)
        self.store.came[os.stat(path).st_ino] = NOW
        self.assertIsNone(self.find('合成大.zip', '8.0M'))

    def test_sizes(self):
        for text, size in (('66.8K', 68365), ('12.5K', 12800), ('1.2M', 1258291), ('512B', 512), ('0B', 0)):
            low, high = size_range(text)
            self.assertTrue(low <= size <= high, text)
        for text in (None, '', '12.5', 'K', '-1K', '1.2T'):
            self.assertIsNone(size_range(text))

    def test_no_directory_at_all(self):
        files = ReceivedFiles('/nonexistent/xwechat_files')
        self.assertFalse(files.there())
        self.assertEqual(files.find('合成表.xlsx', '3B', NOW, NOW), ('no_name', 0, None))


class FileCardTest(Base):
    def setUp(self):
        super().setUp()
        self.store = Store(self, self.d.cfg['files_root'])
        self.data = b'%PDF-mock' * 20
        self.card = Msg('left', 'card', card={'type': 'file', 'title': '合成行程.pdf', 'size': '180B'})

    def save(self, *_):
        self.store.save('合成行程.pdf', self.data, at=self.clock())

    def test_a_saved_file_comes_with_its_card_and_is_answered_once(self):
        self.save()
        self.s.incoming(MOM, self.card, left('合成你看看'))
        evs = self.ticks(1)
        self.assertEqual(self.kinds(evs), [('Z01', 'card'), ('Z01', 'text')])
        self.assertEqual(evs[0]['card'], {'type': 'file', 'title': '合成行程.pdf', 'size': '180B', 'ocrConfidence': 0.97})
        self.assertEqual(self.d.media_take(evs[0]['mediaId']), self.data)
        self.assertIsNone(self.d.media_take(evs[0]['mediaId']))
        self.assertEqual(self.s.card_clicks, [])
        self.assertTrue(os.path.exists(os.path.join(self.store.dir, '合成行程.pdf')))
        self.assertNotIn('合成', self.logs.stream.getvalue())

    def test_one_not_saved_yet_is_waited_for_then_clicked_once(self):
        self.s.on_card = self.save
        self.s.incoming(MOM, self.card, left('合成你看看'))
        self.assertEqual((self.ticks(5), self.s.card_clicks), ([], []))
        evs = self.ticks(4)
        self.assertEqual(self.kinds(evs), [('Z01', 'card'), ('Z01', 'text')])
        self.assertEqual(self.d.media_take(evs[0]['mediaId']), self.data)
        self.assertEqual((self.s.card_clicks, self.s.other_chat_clicks), ([self.card], 0))

    def test_one_that_never_comes_goes_out_without_and_holds_no_other_chat(self):
        self.s.incoming(MOM, self.card, left('合成你看看'))
        self.ticks(8)
        self.s.incoming(DAD, left('合成另一个聊天'))
        self.assertEqual(self.kinds(self.ticks(2)), [('Z02', 'text')])
        self.assertEqual(self.ticks(15), [])
        evs = self.ticks(8)
        self.assertEqual(self.kinds(evs), [('Z01', 'card'), ('Z01', 'text')])
        self.assertNotIn('mediaId', evs[0])
        self.assertEqual(self.s.card_clicks, [self.card])

    def file_log(self):
        return [(r['status'], r['count']) for r in map(json.loads, self.logs.stream.getvalue().splitlines()) if r['evt'] == 'file']

    def test_what_became_of_it_is_logged_once(self):
        self.save()
        other = Msg('left', 'card', card={'type': 'file', 'title': '合成另一份文件.docx', 'size': '20B'})
        self.s.incoming(MOM, other, self.card, Msg('left', 'card', card={'type': 'file', 'title': '合成大.zip', 'size': '9.5M'}))
        self.ticks(10)
        self.assertEqual(self.file_log(), [('found', 1), ('size', 0)])        # held behind the first one, looked at often
        self.assertEqual(self.kinds(self.ticks(30)), [('Z01', 'card')] * 3)
        self.assertEqual(self.file_log(), [('found', 1), ('size', 0), ('no_name', 1)])
        self.assertNotIn('合成', self.logs.stream.getvalue())

    def test_a_file_too_large_or_a_group_is_not_waited_for(self):
        self.card.card['size'] = '9.5M'
        self.s.incoming(MOM, self.card)
        self.assertEqual(self.kinds(self.ticks(1)), [('Z01', 'card')])
        group = '合成群(3)'
        self.s.add_chat(group, [left('合成早')])
        self.ticks(1)
        self.s.incoming(group, Msg('left', 'card', speaker='合成甲', card={'type': 'file', 'title': '合成行程.pdf', 'size': '180B'}))
        self.save()
        evs = self.ticks(1)
        self.assertEqual(self.kinds(evs), [('group:合成群', 'card')])
        self.assertNotIn('mediaId', evs[0])
        self.assertEqual(self.s.card_clicks, [])

    def test_a_window_the_click_opened_is_closed_and_no_other(self):
        viewer = WindowInfo(100, 100, 800, 600, wid='9')

        def opens(_):
            self.s.wins = self.s.wins + [viewer]
        self.s.on_card = opens
        self.s.incoming(MOM, self.card)
        self.ticks(8)
        self.assertEqual(self.s.closed, [viewer])
        self.s.incoming(DAD, left('合成另一个聊天'))
        self.assertEqual(self.kinds(self.ticks(2)), [('Z02', 'text')])
        # the main window gone (logged out), another one there: left alone
        login = WindowInfo(400, 200, 300, 400, wid='10')
        self.d.opened = (self.clock(), list(self.s.wins))
        self.s.wins = [login]
        self.ticks(2)
        self.assertEqual(self.s.closed, [viewer])


if __name__ == '__main__':
    unittest.main()
