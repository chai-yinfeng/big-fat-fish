"""A peer's picture as WeChat's viewer copies it (pictures.py), and in the
loop: one click, Ctrl+C, the file read and deleted, the window closed.
Synthetic pictures, paths and screens only."""

import json
import os
import time
import unittest
import zlib
from urllib.parse import quote

import bubbles
import frame as fr
from health import WindowInfo
from pictures import MAX_BYTES, CopiedPictures, fits, size_of
from tests.synth import Msg, left, right, said, temp_dir
from tests.test_media import png_size
from tests.test_sender import do_send
from tests.test_waiting import DAD, MOM, Base

MAIN = WindowInfo(0, 0, 1280, 800, wid='1')
VIEWER = WindowInfo(209, 20, 860, 759, wid='9')          # as on the real client
OTHER = WindowInfo(300, 100, 300, 300, wid='10')
MONTH = '2026-12'


def jpeg(w, h, tail=b'mock'):
    """Only as much of a JPEG as says its size; an EXIF block with a size of its own comes first."""
    sof = b'\x00\x11\x08' + h.to_bytes(2, 'big') + w.to_bytes(2, 'big') + b'\x03' + bytes(9)
    small = b'\xff\xd8\xff\xc0' + b'\x00\x11\x08\x00\x10\x00\x10' + bytes(10) + b'\xff\xd9'
    return b'\xff\xd8\xff\xe1' + (len(small) + 2).to_bytes(2, 'big') + small + b'\xff\xff\xc0' + sof + tail + b'\xff\xd9'


def png(w, h):
    def chunk(kind, body):
        return len(body).to_bytes(4, 'big') + kind + body + zlib.crc32(kind + body).to_bytes(4, 'big')
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', w.to_bytes(4, 'big') + h.to_bytes(4, 'big') + b'\x08\x02\0\0\0')
            + chunk(b'IDAT', zlib.compress(b'')) + chunk(b'IEND', b''))


class Copies:
    """What Ctrl+C in the viewer leaves on the disk."""

    def __init__(self, root, account='wxid_mock_1'):
        self.root = root
        self.dir = os.path.join(root, account, 'temp', 'RWTemp', MONTH)
        os.makedirs(self.dir)
        self.n = 0

    def write(self, data, name=None, directory=None):
        self.n += 1
        path = os.path.join(directory or self.dir, name or '合成 图%d.jpg' % self.n)
        with open(path, 'wb') as f:
            f.write(data)
        return path


def uri(path):
    return 'file://' + quote(path) + '\r\n'


class SizeTest(unittest.TestCase):
    def test_png_and_jpeg_and_nothing_else(self):
        self.assertEqual(size_of(jpeg(4032, 3024)), (4032, 3024))
        self.assertEqual(size_of(png(1080, 2400)), (1080, 2400))
        for data in (b'', b'GIF89a' + bytes(20), jpeg(10, 10)[:-6], png(10, 10)[:-12], jpeg(0, 10), b'\xff\xd8\xff\xd9', b'\xff\xd8\xff\xe1\x00\x00' * 3):
            self.assertIsNone(size_of(data), data[:12])

    def test_fits(self):
        shown = (166, 223)
        self.assertEqual(fits((4032, 3024), shown), 'copied')        # on its side: the EXIF turns it
        self.assertEqual(fits((3024, 4032), shown), 'copied')
        self.assertEqual(fits((166, 223), shown), 'small')
        self.assertEqual(fits((2000, 2000), shown), 'other')
        self.assertEqual(fits((1080, 9000), shown), 'copied')        # shown cut short


class CopiedTest(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(temp_dir(self))
        self.root = os.path.join(self.tmp, 'xwechat_files')
        self.copies = Copies(self.root)
        self.p = CopiedPictures(self.root)
        self.since = time.time() - 5

    def take(self, uris, since=None):
        return self.p.take(uris, since or self.since, lambda s: None)

    def test_read_once_and_deleted(self):
        kept = self.copies.write(b'another file')
        path = self.copies.write(jpeg(4032, 3024))
        self.assertEqual(self.take(uri(path)), ('copied', jpeg(4032, 3024), (4032, 3024), False))
        self.assertEqual(os.listdir(self.copies.dir), [os.path.basename(kept)])
        self.assertEqual(self.take(uri(path))[0], 'gone')

    def test_what_is_no_picture_or_too_large_is_deleted_too(self):
        for data, why in ((b'mock video', 'format'), (b'', 'format'), (jpeg(9000, 9000), 'size'), (b'\xff\xd8\xff' + bytes(MAX_BYTES), 'size')):
            self.assertEqual(self.take(uri(self.copies.write(data))), (why, None, None, False))
        self.assertEqual(os.listdir(self.copies.dir), [])

    def test_only_a_new_file_of_that_very_directory(self):
        data = jpeg(100, 100)
        file = os.path.join(self.root, 'wxid_mock_1', 'msg', 'file', MONTH)
        deeper = os.path.join(self.copies.dir, 'a')
        for d in (file, deeper):
            os.makedirs(d)
        outside = self.copies.write(data, 'x.jpg', self.tmp)
        there = [outside, self.copies.write(data, 'x.jpg', file), self.copies.write(data, 'x.jpg', deeper)]
        link = os.path.join(self.copies.dir, 'link.jpg')
        os.symlink(outside, link)
        dots = os.path.join(self.copies.dir, '..', '..', '..', '..', '..', 'x.jpg')
        for path in there + [link, dots, self.copies.dir]:
            self.assertEqual(self.take(uri(path)), ('elsewhere', None, None, False), path)
        new = self.copies.write(data)
        for uris in ('', 'https://mock.example/x.jpg', uri(new) + uri(new), 'file://%00', uri(new)[7:]):
            self.assertEqual(self.take(uris)[0], 'elsewhere')
        self.assertEqual(self.take(uri(new), time.time() + 60), ('old', None, None, False))
        self.assertTrue(all(os.path.exists(p) for p in there + [link, new]))

    def test_a_directory_that_is_a_link(self):
        real = os.path.join(self.tmp, 'real')
        os.rename(os.path.join(self.root, 'wxid_mock_1'), real)
        os.symlink(real, os.path.join(self.root, 'wxid_mock_1'))
        path = self.copies.write(jpeg(100, 100))
        self.assertEqual(self.take(uri(path))[0], 'elsewhere')
        self.assertTrue(os.path.exists(path))

    def test_still_being_written(self):
        whole = jpeg(100, 200, bytes(5000))
        path = self.copies.write(whole[:4])

        def sleep(_):
            with open(path, 'wb') as f:
                f.write(whole)
        self.assertEqual(self.p.take(uri(path), self.since, sleep)[:3], ('copied', whole, (100, 200)))

    def test_one_that_cannot_be_deleted_is_said(self):
        path = self.copies.write(jpeg(100, 200))
        os.chmod(self.copies.dir, 0o500)
        self.addCleanup(os.chmod, self.copies.dir, 0o700)
        self.assertEqual((self.take(uri(path))[0], self.take(uri(path))[3]), ('copied', True))


class PictureTest(Base):
    """In the loop. The synthetic picture is shown 120x90."""

    def setUp(self):
        super().setUp()
        self.s.wins = [MAIN]
        self.copies = Copies(os.path.realpath(self.d.cfg['files_root']))
        self.s.on_picture = lambda m: self.s.open_web(VIEWER)
        self.s.on_copy = lambda: self.copy(jpeg(4000, 3000))
        # The files get the time the disk gives them, not the synthetic clock's.
        self.d.clock = time.time

    def copy(self, data):
        self.s.copied = uri(self.copies.write(data))

    def log_of(self, evt='picture'):
        return [r['status'] if 'status' in r else None for r in self.logs.evts(evt)]

    def again(self):
        self.setUp()

    def test_the_picture_comes_with_its_thumbnail(self):
        m = Msg('left', 'image')
        self.s.incoming(MOM, m, left('合成你看看'))
        start = self.clock.t
        evs = self.ticks(3)
        self.assertEqual(self.kinds(evs), [('Z01', 'image'), ('Z01', 'text')])
        opened = evs[0]['opened']
        self.assertEqual((opened['width'], opened['height']), (4000, 3000))
        self.assertNotEqual(opened['mediaId'], evs[0]['mediaId'])
        self.assertEqual(self.d.media_take(opened['mediaId']), jpeg(4000, 3000))
        self.assertEqual(png_size(self.d.media_take(evs[0]['mediaId'])), (120, 90))
        self.assertEqual(self.s.picture_clicks, [m])
        self.assertEqual((os.listdir(self.copies.dir), self.s.wins, self.s.copied), ([], [MAIN], ''))
        self.assertEqual((self.s.input, self.s.enter_count, self.s.other_chat_clicks), ('', 0, 0))
        self.assertEqual((self.s.current, self.d.waits), (self.d.cal['park_title'], {}))
        [row] = self.logs.evts('picture')
        self.assertEqual((row['status'], row['len']), ('copied', len(jpeg(4000, 3000))))
        self.assertLess(row['ms'], 6000)
        self.assertLess(self.clock.t - start, 12)
        self.assertNotIn('合成', self.logs.stream.getvalue())
        self.assertNotIn('RWTemp', self.logs.stream.getvalue())
        self.assertEqual(self.ticks(40), [])

    def test_whatever_fails_the_thumbnail_goes_and_all_is_as_before(self):
        s = lambda **kw: lambda: [setattr(self.s, k, v) for k, v in kw.items()]

        def restless():
            # Something moves in the window all the time (a video).
            capture = self.s.capture
            self.s.n = 0

            def moving():
                img = capture()
                self.s.n += 1
                if self.s._web():
                    img[300:310, 600 + self.s.n % 7] = 0
                return img
            self.s.capture = moving

        def broken():
            raise RuntimeError('xclip failed')
        cases = {
            'no_window': s(on_picture=None),
            'not_still': restless,
            'not_in_front': s(takes_keys=False),
            'not_copied': s(on_copy=None),
            'elsewhere': s(on_copy=lambda: setattr(self.s, 'copied', 'file:///etc/hosts\r\n')),
            'gone': s(on_copy=lambda: setattr(self.s, 'copied', uri(os.path.join(self.copies.dir, 'none.jpg')))),
            'format': s(on_copy=lambda: self.copy(b'mock video')),
            'size': s(on_copy=lambda: self.copy(bytes(MAX_BYTES + 1))),
            'small': s(on_copy=lambda: self.copy(jpeg(120, 90))),
            'other': s(on_copy=lambda: self.copy(jpeg(3000, 3000))),
            'error': s(on_copy=None, clipboard_files=broken),
        }
        for why, prepare in cases.items():
            with self.subTest(why):
                self.again()
                prepare()
                self.s.incoming(MOM, Msg('left', 'image'), left('合成你看看'))
                evs = self.ticks(4)
                self.assertEqual(self.kinds(evs), [('Z01', 'image'), ('Z01', 'text')])
                self.assertNotIn('opened', evs[0])
                self.assertEqual(png_size(self.d.media_take(evs[0]['mediaId'])), (120, 90))
                self.assertEqual(self.log_of(), [why])
                self.assertLess(self.logs.evts('picture')[0]['ms'], 16000)
                self.assertEqual((len(self.s.picture_clicks), self.s.wins, os.listdir(self.copies.dir)), (1, [MAIN], []))
                self.s.incoming(MOM, left('合成又一句'))
                self.assertEqual([e.get('text') for e in self.ticks(3)], ['合成又一句'])
                self.assertEqual(self.log_of('tick_error'), [])

    def test_an_old_file_is_neither_taken_nor_deleted(self):
        path = self.copies.write(jpeg(4000, 3000))
        self.s.on_copy = lambda: setattr(self.s, 'copied', uri(path))
        self.d.clock = lambda: time.time() + 60
        self.s.incoming(MOM, Msg('left', 'image'))
        self.assertNotIn('opened', self.ticks(3)[0])
        self.assertEqual((self.log_of(), os.path.exists(path)), (['old'], True))

    def test_a_copy_that_stays_is_logged(self):
        os.chmod(self.copies.dir, 0o700)
        self.d.pictures._delete = lambda *a: False
        self.s.incoming(MOM, Msg('left', 'image'))
        self.assertIn('opened', self.ticks(3)[0])
        self.assertEqual(len(self.logs.evts('picture_left')), 1)

    def test_a_copy_that_comes_late_is_deleted(self):
        def late():
            # The file and its address come once the window is closed.
            if VIEWER not in self.s.wins and not self.s.copied:
                self.copy(jpeg(4000, 3000))
            return self.s.copied

        def broken():
            # xclip fails while it is waited for, not afterwards.
            self.s.clipboard_files = lambda: self.s.copied
            raise RuntimeError('xclip failed')
        for why, prepare, then in (('not_copied', lambda: (setattr(self.s, 'on_copy', None), setattr(self.s, 'clipboard_files', late)), 'deleted'),
                                   ('not_copied', lambda: setattr(self.s, 'on_copy', None), 'none'),
                                   ('error', lambda: setattr(self.s, 'clipboard_files', broken), 'deleted')):
            with self.subTest(why=why, then=then):
                self.again()
                prepare()
                self.s.incoming(MOM, Msg('left', 'image'), left('合成你看看'))
                evs = self.ticks(3)
                self.assertEqual((self.kinds(evs), 'opened' in evs[0]), ([('Z01', 'image'), ('Z01', 'text')], False))
                self.assertEqual((self.log_of(), self.log_of('picture_late')), ([why], [then]))
                self.assertEqual((os.listdir(self.copies.dir), self.s.copied, self.s.wins), ([], '', [MAIN]))

    def test_a_late_copy_is_checked_like_any_and_nothing_else_is_deleted(self):
        other = self.copies.write(b'another file')
        for uris, then in ((lambda: 'file:///etc/hosts\r\n', 'elsewhere'), (lambda: uri(other), 'old')):
            with self.subTest(then):
                self.again()
                other = self.copies.write(b'another file')
                self.d.clock = lambda: time.time() + 60
                self.s.on_copy = None
                close = self.d._close_viewer
                self.d._close_viewer = lambda v: (close(v), setattr(self.s, 'copied', uris()))
                self.s.incoming(MOM, Msg('left', 'image'))
                self.ticks(3)
                self.assertEqual((self.log_of('picture_late'), os.path.exists(other)), ([then], True))

    def test_several_windows_are_none_and_all_closed(self):
        self.s.on_picture = lambda m: (self.s.open_web(VIEWER), self.s.open_web(OTHER))
        self.s.incoming(MOM, Msg('left', 'image'))
        self.assertNotIn('opened', self.ticks(3)[0])
        self.assertEqual((self.log_of(), self.s.wins), (['no_window'], [MAIN]))

    def test_one_that_does_not_take_escape_is_closed_otherwise(self):
        self.s.escape_works = False
        self.s.incoming(MOM, Msg('left', 'image'), left('合成你看看'))
        evs = self.ticks(3)
        self.assertIn('opened', evs[0])
        self.assertEqual((len(evs), self.s.closed, self.s.wins), (2, [VIEWER], [MAIN]))

    def test_one_that_does_not_close_at_all_stops_no_message(self):
        self.s.escape_works = self.s.close_works = False
        self.s.incoming(MOM, Msg('left', 'image', '甲'), Msg('left', 'image', '乙'), left('合成你看看'))
        evs = self.ticks(6)
        self.assertEqual([e['kind'] for e in evs], ['image', 'image', 'text'])
        self.assertEqual((self.log_of(), len(self.s.picture_clicks)), (['copied', 'window'], 1))     # not clicked again under it
        self.s.incoming(MOM, left('合成又一句'))
        self.assertEqual([e.get('text') for e in self.ticks(4)], ['合成又一句'])

    def test_a_window_that_comes_late_loses_nothing(self):
        for n in range(1, 60, 4):
            with self.subTest(n=n):
                self.again()
                self.s.on_picture = lambda m: setattr(self.s, 'later', [n, lambda: self.s.open_web(VIEWER)])
                self.s.incoming(MOM, Msg('left', 'image'), left('合成你看看'))
                evs = self.ticks(3)
                self.s.incoming(MOM, left('合成又一句'))
                evs += self.ticks(4) + self.ticks(4, step=11.0)
                self.assertEqual([e.get('text') for e in evs], [None, '合成你看看', '合成又一句'])
                self.assertEqual(self.s.wins, [MAIN])

    def test_of_a_burst_the_first_three(self):
        pictures = [Msg('left', 'image', '合成%d' % i) for i in range(5)]
        self.s.incoming(MOM, *pictures)
        evs = self.ticks(2)
        self.s.incoming(DAD, left('合成另一个聊天'))
        evs += self.ticks(8)
        mine = [e for e in evs if e['kind'] == 'image']
        self.assertEqual(['opened' in e for e in mine], [True] * 3 + [False] * 2)
        self.assertTrue(all('mediaId' in e for e in mine))
        self.assertEqual(self.s.picture_clicks, pictures[:3])
        self.assertEqual(self.log_of(), ['copied'] * 3 + ['limit'] * 2)
        self.assertLess([e['kind'] for e in evs].index('text'), 5)        # the other chat did not wait for all of them
        self.s.incoming(MOM, Msg('left', 'image', '合成又'))
        self.assertIn('opened', self.ticks(3)[0])

    def test_a_send_goes_between_pictures(self):
        self.s.incoming(MOM, *(Msg('left', 'image', n) for n in '甲乙丙'))
        evs = self.ticks(1)
        self.assertEqual(len(self.s.picture_clicks), 2)
        self.assertEqual(do_send(self.d, 'Z02', '合成回复', 'mock-1')['status'], 'sent')
        evs += self.new() + self.ticks(4)
        self.assertEqual([('opened' in e, e['kind']) for e in evs], [(True, 'image')] * 3)
        self.assertEqual(self.s.input, '')

    def test_never_opened(self):
        # A sticker, a group's picture, our own, one still loading, and what does not begin where pictures do.
        self.s.incoming(MOM, Msg('left', 'sticker'), Msg('right', 'image'))
        self.s.add_chat('合成群(3)', [said('甲', '合成早')])
        self.ticks(2)
        self.s.incoming('合成群(3)', said('甲', kind='image'))
        self.ticks(3)
        loading = Msg('left', 'image', status='loading')
        self.s.incoming(MOM, loading)
        self.assertNotIn('image', [e['kind'] for e in self.ticks(4) if e['account'] == 'Z01'])
        self.assertEqual(self.s.picture_clicks, [])
        loading.status = 'ok'
        self.assertIn('opened', self.ticks(3)[0])
        self.d.cal = dict(self.d.cal, picture=dict(self.d.cal['picture'], dx=0))
        self.s.incoming(MOM, Msg('left', 'image', '合成条'))
        self.assertNotIn('opened', self.ticks(3)[0])
        self.assertEqual((len(self.s.picture_clicks), self.log_of()), (1, ['copied', 'not_a_picture']))

    def test_not_where_it_was(self):
        find, looked = bubbles.find_picture, []
        self.addCleanup(setattr, bubbles, 'find_picture', find)
        bubbles.find_picture = lambda *a: looked.append(1)
        self.s.incoming(MOM, Msg('left', 'image'), left('合成你看看'))
        evs = self.ticks(6)
        self.assertEqual(self.kinds(evs), [('Z01', 'image'), ('Z01', 'text')])
        self.assertEqual((len(looked), self.s.picture_clicks, self.log_of()), (3, [], ['not_found']))

    def test_a_full_store_keeps_the_thumbnail(self):
        self.d.media.max_items = 1
        self.s.incoming(MOM, Msg('left', 'image'))
        [ev] = self.ticks(3)
        self.assertIn('mediaId', ev)
        self.assertNotIn('opened', ev)


if __name__ == '__main__':
    unittest.main()
