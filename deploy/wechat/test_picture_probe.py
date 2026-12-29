"""picture_probe.py on the synthetic WeChat, as test_file_probe.py (numpy and Pillow; nothing here is a real screen or chat).
What the viewer, the menu and the clipboard look like here is invented: what is tested is that nothing is sent, that only
the owner's chat is touched and only while the driver is stopped, that doubt stops it, and what is said and left behind.
Run by picture-probe.test.mjs, or: python -I deploy/wechat/test_picture_probe.py."""
import io
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import test_file_probe as base  # noqa: E402  (it puts the driver's modules on the path)
import picture_probe  # noqa: E402
import synth  # noqa: E402
from health import WindowInfo  # noqa: E402
from PIL import Image  # noqa: E402

OWNER, PARK, CAL = base.OWNER, base.PARK, base.CAL
picture_probe.PICTURE_DX = 0        # where the synthetic WeChat draws one
MAIN = WindowInfo(0, 0, 1280, 800, wid='10')
MENU = ('转发', '收藏', '复制', '删除')
SECRET = '合成机密'


def picture(w, h, kind='PNG'):
    out = io.BytesIO()
    Image.new('RGB', (w, h), (10, 120, 200)).save(out, kind)
    return out.getvalue()


class Screen(base.Screen):
    """A picture opens a window (`viewer`: 'escape', 'ctrl+w' or 'alt' closes it; 'overlay': drawn in the chat; None:
    nothing), a right click a menu."""

    def __init__(self, process, clock, home):
        super().__init__(process, clock)
        self.wins, self.home = [MAIN], home
        self.viewer, self.menu, self.shown, self.menu_at = 'escape', MENU, None, None
        self.menu_shift, self.menu_works, self.offers, self.clicked, self.pressed = 0, True, None, [], []
        self.window_title, self.opens_too_many, self.steals = '图片', False, False
        self.on_open = lambda: None
        self.chats[OWNER] += [synth.Msg('left', 'image', '旧'), synth.Msg('right', 'image', '她的'), synth.Msg('left', 'image', '新'), synth.right('合成回复')]

    def picture_box(self):
        from bubbles import segment
        return [b.box for b in segment(synth.FakeWeChat.capture(self), CAL) if b.kind == 'image' and b.side == 'left'][-1]

    def click(self, x, y):
        self._acts()
        if self.menu_at:
            (mx, my), self.menu_at = self.menu_at, None
            n = (y - my - 8) // 30
            if mx <= x < mx + 120 and 0 <= n < len(self.menu):
                self.clicked.append(self.menu[n])
                if self.menu[n] == '复制':
                    self.copy()
            return
        if self.shown or self.current != OWNER or self.search is not None:
            return super().click(x, y)
        box = self.picture_box()
        if box[0] <= x < box[2] and box[1] <= y < box[3]:
            self.clicked.append('picture')
            if self.viewer:
                self.shown = True
                self.on_open()
                if self.viewer != 'overlay':
                    self.wins = self.wins + [WindowInfo(200, 100, 800, 600, wid='20')]
            return
        super().click(x, y)

    def right_click(self, x, y):
        self._acts()
        self.clicked.append('right')
        if self.menu:
            self.menu_at = (x + 4, y - 60)

    def copy(self):
        self.offers = {'image/png': picture(4032, 3024), 'text/plain': SECRET.encode()}

    def key(self, combo):
        self._acts()
        self.pressed.append(combo)
        if self.menu_at:
            if combo == 'Escape' and self.menu_works:
                self.menu_at = None
        elif self.shown and self.viewer == 'overlay':
            self.shown = None if combo == 'Escape' else self.shown
        elif self.shown:
            if combo == 'ctrl+c':
                self.copy()
            if combo.lower() == self.viewer:
                self.shown, self.wins = None, [MAIN]
        else:
            super().key(combo)

    def close_window(self, win):
        self._acts()
        self.pressed.append('alt+F4')
        if win.wid == '20':
            self.shown, self.wins = None, [MAIN]

    def set_clipboard(self, text):
        super().set_clipboard(text)
        self.offers = None

    def capture(self):
        img = super().capture()
        if self.shown and self.viewer == 'overlay':
            synth.fill(img, (330, 100, 1260, 640), (30, 30, 30))
        elif self.shown:
            synth.fill(img, (200, 100, 1000, 700), (40, 40, 40))
        if self.menu_at:
            x, y = self.menu_at
            synth.fill(img, (x, y, x + 120, y + 30 * len(self.menu) + 10), (255, 255, 255))
            for n, word in enumerate(self.menu):
                self._text(img, [], (x + 20, y + 16 + 30 * n, x + 60 + self.menu_shift, y + 30 + 30 * n), word)
        return img

    # what picture_probe.Tools asks
    def active(self):
        return '10' if self.steals or not self.shown or self.viewer == 'overlay' else '20'

    def title(self, wid):
        return self.window_title

    def kind(self, wid):
        return 'WM_CLASS(STRING) = "wechat", "wechat"\n'

    def targets(self):
        return list(self.offers) if self.offers else ['UTF8_STRING']

    def fetch(self, target):
        if self.offers:
            return self.offers.get(target, b'')
        return self.clipboard.encode() if target == 'UTF8_STRING' else b''


class PictureTest(unittest.TestCase):
    def setUp(self):
        self.dir, self.home = os.path.realpath(tempfile.mkdtemp()), os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.addCleanup(shutil.rmtree, self.home)
        self.clock, self.process, self.guard, self.rows = synth.FakeClock(time.time()), base.Process(), base.Guard(), []
        self.screen = Screen(self.process, self.clock, self.home)
        self.screen.clipboard = '合成旧剪贴板'
        self.ocr, self.stop_at = base.Ocr(self.screen), None
        self.write('xwechat_files/wxid_secret1/db_storage/message.db', picture(5, 5))

    def write(self, name, data):
        path = os.path.join(self.home, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(data)

    def probe(self, code='Z01'):
        return picture_probe.PictureProbe(
            code, self.screen, self.ocr, CAL, self.process, self.guard, self.rows.append, self.dir, self.screen.offer, lambda: False, self.dir,
            clock=self.clock, sleep=self.clock.sleep, now=self.clock, stopped=lambda: self.stop_at is not None and self.clock() >= self.stop_at,
            tools=self.screen, files=picture_probe.Files((self.home,)))

    def view(self, code='Z01'):
        self.rows.clear()
        p = self.probe(code)
        return p.round('click it', p.view)

    def menu(self, copy=None):
        self.rows.clear()
        p = self.probe()
        return p.round('its menu', lambda: p.right_click(copy))

    def said(self):
        return '\n'.join(r['say'] for r in self.rows if 'say' in r)

    def labels(self):
        return [r['label'] for r in self.rows if 'png' in r]

    def line(self, word):
        return next(l for l in self.said().splitlines() if l.startswith('  line %d ' % (MENU.index(word) + 1))).split()[-1]

    def tearDown(self):
        s = self.screen
        self.assertEqual((s.sent, s.enter_count, s.pastes, s.input), ([], 0, 0, ''))
        self.assertNotIn('Return', s.pressed)
        self.assertFalse(self.process.held)
        for private in ('secret', '合成', SECRET, 'message', ascii(SECRET)[1:-1]):
            self.assertNotIn(private, self.said())

    def assert_as_before(self):
        s = self.screen
        self.assertEqual((s.current, s.shown, s.menu_at, s.wins, s.search, s.clipboard), (PARK, None, None, [MAIN], None, '合成旧剪贴板'), self.said())
        self.assertIn('screen restored', self.said())

    def test_the_viewer_its_copy_and_the_files(self):
        self.write('xwechat_files/wxid_secret1/temp/old.png', picture(30, 40))

        def opened():
            self.write('xwechat_files/wxid_secret1/temp/2026-12/0123456789abcdef0123456789abcdef/secret.jpg', picture(1920, 1440, 'JPEG'))
            self.write('xwechat_files/wxid_secret1/msg/attach/secret_t.dat', picture(7, 7))
            self.write('xwechat_files/wxid_secret1/db_storage/new.png', picture(8, 8))
        self.screen.on_open = opened
        self.assertTrue(self.view(), self.said())
        said = self.said()
        for line in ('a window of its own after', '800x600 at 200,100', "title: '\\u56fe\\u7247'", 'image/png is png 4032x3024,', 'path 1 (Ctrl+C in the viewer): YES', 'Escape closes it', 'your chat is there again',
                     '/xwechat_files/<account>/temp/YYYY-MM/<hex32>/<file>.jpg, jpeg 1920x1440,', 'YES, 1 ordinary pictures; 2 new or changed files, of them 1 .dat (not opened)', 'there already: ', 'png 30x40'):
            self.assertIn(line, said)
        self.assertNotIn('png 7x7', said)
        self.assertNotIn('png 8x8', said)
        self.assertEqual((self.labels(), self.screen.clicked), (['chat', 'viewer'], ['picture']))
        self.assert_as_before()

    def test_the_keys_that_close_it_are_tried_in_turn(self):
        for viewer, line in (('ctrl+w', 'Ctrl+W closes it'), ('alt', 'Alt+F4 closes it')):
            self.screen.viewer = viewer
            self.assertTrue(self.view(), self.said())
            self.assertIn('Escape does not close it', self.said())
            self.assertIn(line, self.said())
            self.assert_as_before()

    def test_no_window_of_its_own(self):
        for viewer, line in (('overlay', 'NO window of its own; the chat changed'), (None, 'NO window of its own; the chat is as before')):
            self.screen.viewer = viewer
            self.screen.pressed.clear()
            self.assertFalse(self.view())
            self.assertIn(line, self.said())
            self.assertIn('stopped: no_viewer_window', self.said())
            self.assertEqual('ctrl+c' in self.screen.pressed, False)
            self.assert_as_before()

    def test_a_viewer_that_is_not_in_front_is_neither_pictured_nor_typed_in(self):
        self.screen.steals = True
        self.screen.window_title = SECRET
        self.assertFalse(self.view())
        self.assertIn('stopped: viewer_not_in_front', self.said())
        self.assertEqual((self.labels(), 'ctrl+c' in self.screen.pressed), (['chat'], False))
        self.assert_as_before()

    def test_an_unknown_title_is_not_said(self):
        self.screen.window_title = 'Z01 ' + SECRET
        self.assertTrue(self.view(), self.said())
        self.assertIn('title: another one, 8 characters, with your code', self.said())

    def test_the_menu_is_only_looked_at(self):
        self.assertTrue(self.menu(), self.said())
        self.assertIn('4 lines of text', self.said())
        self.assertIn('Escape closes it', self.said())
        self.assertEqual((self.labels(), self.screen.clicked), (['chat', 'menu'], ['right']))
        self.assertEqual(len({self.line(w) for w in MENU}), 4)
        self.assert_as_before()

    def test_a_named_line_is_clicked_only_while_it_is_the_same(self):
        self.menu()
        copy = self.line('复制')
        self.screen.clicked.clear()
        self.assertTrue(self.menu(copy), self.said())
        self.assertEqual(self.screen.clicked, ['right', '复制'])
        self.assertIn('path 3 (copy from the menu): YES', self.said())
        self.assert_as_before()
        for change in (dict(menu=('转发', '收藏', '编辑', '复制', '删除')), dict(menu=('转发', '收藏')), dict(menu_shift=-10)):
            self.screen.menu, self.screen.menu_shift = MENU, 0
            for name, value in change.items():
                setattr(self.screen, name, value)
            self.screen.clicked.clear()
            self.assertFalse(self.menu(copy))
            self.assertIn('stopped: not_the_line_you_named', self.said())
            self.assertEqual(self.screen.clicked, ['right'])
            self.assert_as_before()

    def test_no_menu(self):
        self.screen.menu = ()
        self.assertFalse(self.menu())
        self.assertIn('stopped: no_menu', self.said())
        self.assert_as_before()

    def test_no_picture_or_another_chat_is_not_clicked(self):
        self.assertFalse(self.view('Z09'))
        self.assertIn('stopped: not_your_chat', self.said())
        self.assertEqual(self.labels(), [])
        self.screen.chats[OWNER] = [synth.left('合成'), synth.Msg('right', 'image', '她的')]
        self.assertFalse(self.view())
        self.assertIn('stopped: no_picture_of_yours_on_screen', self.said())
        self.screen.chats[OWNER].append(synth.Msg('left', 'image', status='loading'))
        self.assertFalse(self.view())
        self.assertIn('stopped: picture_still_loading', self.said())
        self.screen.chats[OWNER].append(synth.Msg('left', 'image', '像图的东西'))
        with mock.patch.object(picture_probe, 'PICTURE_DX', 6):
            self.assertFalse(self.view())
        self.assertIn('stopped: not_surely_a_picture', self.said())
        self.assertEqual(self.screen.clicked, [])
        self.assert_as_before()

    def test_stopped_at_any_moment_the_screen_is_restored(self):
        for run in (self.view, self.menu):
            start = self.clock()
            self.assertTrue(run(), self.said())
            took, stopped = self.clock() - start, 0
            for n in range(1, int(took * 2)):
                self.stop_at = self.clock() + n * 0.5
                done = run()
                if 'driver paused' in self.said():
                    self.assert_as_before()
                stopped += not done
                self.stop_at = None
            self.assertGreater(stopped, 3)

    def test_clean_closes_what_a_run_that_was_cut_off_left(self):
        self.screen.current, self.screen.shown, self.screen.viewer = OWNER, True, 'alt'
        self.screen.wins = [WindowInfo(0, 0, 1280, 800, wid='20'), MAIN]      # as large as WeChat's own, and before it
        self.assertTrue(self.probe().clean(), self.said())
        self.assertEqual((self.screen.wins, self.screen.current), ([MAIN], PARK))
        self.screen.current, self.screen.menu_at = OWNER, (500, 300)
        self.assertTrue(self.probe().clean(), self.said())
        self.assertEqual((self.screen.menu_at, self.screen.current), (None, PARK))
        self.screen.pressed.clear()
        self.assertTrue(self.probe().clean(), self.said())
        self.assertNotIn('Escape', self.screen.pressed)                          # nothing was left: nothing to close


class FilesTest(unittest.TestCase):
    def test_what_is_a_picture_and_what_is_not_opened(self):
        for kind, name in (('PNG', 'png'), ('JPEG', 'jpeg'), ('GIF', 'gif'), ('BMP', 'bmp'), ('WEBP', 'webp')):
            data = picture(33, 44, kind)
            self.assertEqual(picture_probe.measure(io.BytesIO(data), len(data)), '%s 33x44, %d bytes' % (name, len(data)))
        self.assertIsNone(picture_probe.measure(io.BytesIO(b'hello'), 5))
        self.assertEqual(picture_probe.measure(io.BytesIO(b'wxgf' + bytes(20)), 24), 'wxgf size not read, 24 bytes')
        with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as elsewhere:
            files = picture_probe.Files((home,))
            for where, name in ((home, 'a.png'), (home, 'a.dat'), (elsewhere, 'b.png')):
                with open(os.path.join(where, name), 'wb') as f:
                    f.write(picture(3, 3))
            os.symlink(os.path.join(elsewhere, 'b.png'), os.path.join(home, 'link.png'))
            os.mkdir(os.path.join(home, 'db_storage'))
            shutil.copy(os.path.join(home, 'a.png'), os.path.join(home, 'db_storage/a.png'))
            seen = {n: files.picture(os.path.join(home, n)) is not None for n in ('a.png', 'a.dat', 'link.png', 'db_storage/a.png', 'none.png')}
            self.assertEqual(seen, {'a.png': True, 'a.dat': False, 'link.png': False, 'db_storage/a.png': False, 'none.png': False})
            self.assertEqual(sorted(map(os.path.basename, files.now())), ['a.dat', 'a.png'])


def container(args):
    """As test_file_probe.container, with the picture on screen and WeChat's directories in PROBE_TEST_DIR."""
    import config
    import ocr
    import xbackend
    assert args[:3] == ['-I', '-B', '-c'], args[:3]
    root, process = os.environ['PROBE_TEST_DIR'], base.Process()
    screen = Screen(process, time.monotonic, root)
    screen.env = {}
    xbackend.XdotoolBackend = lambda display, fb_path, rest: screen
    ocr.load_engine = lambda name: base.Ocr(screen)
    config.load = lambda path: dict(config.DEFAULTS, state_dir=root)
    # The program as it came, but for what stands in for the container.
    program = {'__name__': 'picture_probe'}
    exec(args[3], program)
    program['file_probe'].__dict__.update(ROOT=root, GAP=0.2, DriverProcess=lambda: process)
    program.update(PICTURE_DX=0, Tools=lambda x: screen, Files=lambda: picture_probe.Files((root,)))
    program['main'](args[4:])
    with open(os.path.join(root, 'left.json'), 'w') as f:
        json.dump({'current': screen.current == PARK, 'windows': len(screen.wins), 'held': process.held, 'sent': len(screen.sent), 'clicked': screen.clicked}, f)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--container']:
        container(sys.argv[2:])
    else:
        unittest.main()
