"""capture.py on the synthetic WeChat of the driver's own tests (numpy only; nothing here is a real screen or chat).
Run by capture.test.mjs, or: python -I deploy/wechat/test_capture.py. WXSCREEN: another copy of the driver source, to
check against the modules an older image has. `--container` stands in for the container's Python (capture.test.mjs)."""
import base64
import os
import random
import struct
import subprocess
import sys
import time
import unittest
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
SCREEN = os.environ.get('WXSCREEN') or os.path.join(HERE, '../../capabilities/wechat/screen')
sys.path[:0] = [HERE, SCREEN, os.path.join(SCREEN, 'tests')]

import numpy as np  # noqa: E402

import capture  # noqa: E402
import synth  # noqa: E402
from calibration import CALIBRATION as CAL  # noqa: E402
from health import WindowInfo  # noqa: E402
from ocr import OcrResult  # noqa: E402

OWNER, PARK = 'Z01 合成主人', CAL['park_title']


class Screen(synth.FakeWeChat):
    """Any way to act on the screen fails the test; `stale`: the chat area still shows another chat."""

    def __init__(self):
        super().__init__()
        self.stale = None
        self.drawn = (None, None)      # (what was on screen, its frame): the same screen is drawn once
        for i, title in enumerate([OWNER, 'Z02 合成他人', '合成家人群(5)', 'Z01 合成群(5)', '合成路人', 'Z010']):
            self.add_chat(title, [synth.left('合成消息%d' % i), synth.Msg('left', 'image', 'img%d' % i)])
        self.chats[PARK] = [synth.right('合成停车')]

    def _refuse(self, *a, **k):
        raise AssertionError('the capture touched the screen')
    click = key = set_clipboard = scroll = move_resize = _refuse

    def capture(self):
        shown = (self.mode, self.current, self.stale, self.search, [list(self.chats[t]) for t in (self.current, self.stale) if t])
        if shown != self.drawn[0]:
            img = super().capture()
            if self.stale:
                img[self.chat_slice()] = self.chat_of(self.stale)
            self.drawn = shown, img
        return self.drawn[1].copy()

    def chat_slice(self):
        x0, y0, x1, y1 = CAL['regions']['chat']
        return slice(y0, y1), slice(x0, x1)

    def chat_of(self, title):
        current, stale, search = self.current, self.stale, self.search
        self.current, self.stale, self.search = title, None, None
        img = synth.FakeWeChat.capture(self)[self.chat_slice()].copy()
        self.current, self.stale, self.search = current, stale, search
        return img


class TitleOcr:
    """Reads a title back from its pixels, at the frame's size or doubled."""

    def __init__(self, screen, confidence=0.97, doubled=None):
        self.confidence, self.doubled = confidence, doubled
        self.known = {}
        current = screen.current
        for title in screen.chats:
            screen.current = title
            self.known[self.strip(synth.FakeWeChat.capture(screen))] = title
        screen.current = current

    @staticmethod
    def strip(img):
        x0, y0, x1, y1 = CAL['regions']['title_text']
        return img[y0:y1, x0:x1].tobytes()

    def read(self, frame, box):
        if frame.shape[:2] == (800, 1280):
            return OcrResult(self.known.get(self.strip(frame), ''), self.confidence)
        text = self.known.get(frame[::2, ::2].tobytes(), '')
        return OcrResult(self.doubled if self.doubled is not None else text, self.confidence)


def unpng(data):
    w, h = struct.unpack('>II', data[16:24])
    at, body = 8, b''
    while at < len(data):
        n = struct.unpack('>I', data[at:at + 4])[0]
        if data[at + 4:at + 8] == b'IDAT':
            body += data[at + 8:at + 8 + n]
        at += 12 + n
    rows = np.frombuffer(zlib.decompress(body), dtype=np.uint8).reshape(h, 1 + 3 * w)
    return rows[:, 1:].reshape(h, w, 3)


class CaptureTest(unittest.TestCase):
    def setUp(self):
        self.screen, self.clock, self.rows = Screen(), synth.FakeClock(), []

    def go(self, seconds=10, ocr=None, steps=None, code='Z01', stopped=lambda: False):
        """steps: called before every look with the seconds so far."""
        start = self.clock()

        def sleep(d):
            self.clock.sleep(d)
            if steps:
                steps(self.clock() - start)
        c = capture.Capture(code, capture.ReadOnly(self.screen), ocr or TitleOcr(self.screen), CAL,
                            self.rows.append, clock=self.clock, sleep=sleep, stopped=stopped)
        c.run(seconds)
        frames = [unpng(base64.b64decode(r['png'])) for r in self.rows if 'frame' in r]
        self.assertEqual(self.rows[-1]['kept'], len(frames))
        return frames, self.rows[-1]['dropped']

    def test_the_owners_chat_area_and_nothing_else(self):
        self.screen.current = OWNER
        frames, _ = self.go()
        self.assertEqual(len(frames), 1)            # the same picture once
        self.assertEqual(frames[0].shape, (569, 965, 3))
        self.assertTrue((frames[0] == self.screen.chat_of(OWNER)).all())

    def test_every_other_title_is_dropped(self):
        for title in (PARK, 'Z02 合成他人', '合成家人群(5)', 'Z01 合成群(5)', '合成路人', 'Z010'):
            self.rows = []
            self.screen.current = title
            frames, dropped = self.go()
            self.assertEqual((title, len(frames)), (title, 0))
            self.assertGreater(dropped['other_chat'], 0)

    def test_an_unsure_title_is_dropped(self):
        self.screen.current = OWNER
        self.assertEqual(self.go(ocr=TitleOcr(self.screen, confidence=0.89))[0], [])
        self.assertEqual(self.go(ocr=TitleOcr(self.screen, doubled='Z07 合成主人'))[0], [])
        self.assertEqual(self.go(ocr=TitleOcr(self.screen, doubled=''))[0], [])

    def test_a_popup_another_window_a_banner_or_a_smaller_window_is_dropped(self):
        self.screen.current = OWNER
        self.screen.search = '合成'
        self.assertEqual(self.go()[0], [])
        self.screen.search = None
        for wins in ([WindowInfo(0, 0, 1280, 800), WindowInfo(300, 200, 400, 300)], [WindowInfo(0, 0, 1280, 800)] * 2,
                     [WindowInfo(20, 20, 1200, 760)], []):
            self.screen.wins = wins
            self.assertEqual(self.go()[0], [])
        self.screen.wins = [WindowInfo(0, 0, 1280, 800)]
        self.screen.mode = 'banner'
        self.assertEqual(self.go()[0], [])

    def test_a_list_that_reaches_into_the_chat_area_is_dropped(self):
        self.screen.current = OWNER
        plain = self.screen.capture

        def wider():
            img = plain()
            img[84:800, 313:340] = synth.LIST_BG
            return img
        self.screen.capture = wider
        frames, dropped = self.go()
        self.assertEqual(frames, [])
        self.assertGreater(dropped['layout'], 0)

    def test_new_messages_give_new_frames_at_most_one_a_second(self):
        self.screen.current = OWNER

        def steps(t):
            self.screen.chats[OWNER].append(synth.left('合成新消息%d' % int(t * 5)))
        frames, _ = self.go(10, steps=steps)
        self.assertGreaterEqual(len(frames), 5)
        self.assertLessEqual(len(frames), 10)

    def test_ten_minutes_of_new_messages_keep_the_last_ones_and_no_picture_twice(self):
        self.screen.current = OWNER
        sent = []

        def steps(t):
            # A message every 4 s; between two of them the driver goes to its parking chat and comes back.
            if t >= 4 * (len(sent) + 1) and t < 590:
                sent.append(t)
                self.screen.chats[OWNER].append(synth.left('合成新消息%d' % len(sent)))
            self.screen.current = PARK if t % 4 > 3 else OWNER
        frames, _ = self.go(600, steps=steps)
        self.assertGreater(len(sent), 140)
        self.assertEqual(len(frames), len({f.tobytes() for f in frames}))
        self.assertGreaterEqual(len(frames), len(sent))
        self.assertTrue((frames[-1] == self.screen.chat_of(OWNER)).all())

    def test_a_chat_open_for_little_more_than_a_second_is_kept(self):
        # As the driver does it: open the chat (its messages a little late), read, search box, parking chat.
        self.screen.current = PARK
        owners = []

        def steps(t):
            visit, at = int(t / 5), t % 5
            if visit == len(owners):
                self.screen.chats[OWNER].append(synth.left('合成新消息%d' % visit))
                owners.append(self.screen.chat_of(OWNER))
            self.screen.current = OWNER if 3 <= at < 4.6 else PARK
            self.screen.search = '合成' if 4.2 <= at < 4.6 else None
            self.screen.stale = PARK if 3 <= at < 3.2 else OWNER if at < 0.3 and visit else None
        frames, _ = self.go(50, steps=steps)
        self.assertEqual(len(frames), 10)
        for frame, expected in zip(frames, owners):
            self.assertTrue((frame == expected).all())

    def test_a_picture_that_comes_back_is_kept_once(self):
        self.screen.current = OWNER
        messages = self.screen.chats[OWNER]
        more = messages + [synth.left('合成动图另一格')]

        def steps(t):
            self.screen.chats[OWNER] = more if int(t / 2) % 2 else messages
        self.assertEqual(len(self.go(20, steps=steps)[0]), 2)

    def test_the_counts_are_reported_every_second_and_a_stop_ends_it_at_once(self):
        self.screen.current = OWNER
        start = self.clock()
        frames, dropped = self.go(900, stopped=lambda: self.clock() - start > 10)
        self.assertLess(self.clock() - start, 11)
        self.assertEqual(len(frames), 1)
        reports = [r for r in self.rows if 'left' in r]
        self.assertGreaterEqual(len(reports), 7)
        self.assertEqual((reports[-1]['kept'], reports[-1]['dropped']), (1, dropped))

    def test_the_process_ends_when_its_input_closes_though_its_output_is_still_read(self):
        with open(os.path.join(HERE, 'capture.py'), encoding='utf-8') as f:
            program = f.read()
        p = subprocess.Popen([sys.executable, '-I', '-B', os.path.abspath(__file__), '--container', '-I', '-B', '-c', program, 'Z01', '900'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            self.assertIn(b'"ready"', p.stdout.readline())
            p.stdin.write(b'typed\n')
            p.stdin.flush()
            rows = iter(p.stdout.readline, b'')
            self.assertTrue(any(b'"left"' in row for row in rows))       # typing alone does not end it
            p.stdin.close()
            self.assertIn(b'"done"', p.stdout.read().splitlines()[-1])
            self.assertEqual(p.wait(10), 0)
        finally:
            p.kill()
            p.wait()
            p.stdout.close()

    def test_whatever_the_screen_does_only_the_owners_chat_leaves(self):
        titles, taken = list(self.screen.chats), 0
        for seed in range(6):
            rng = random.Random(seed)
            self.rows = []
            owners = self.screen.chat_of(OWNER)
            state = {'next': 0.0, 'fresh': 0.0, 'title': self.screen.current}

            def steps(t):
                if t >= state['fresh']:
                    self.screen.stale, self.screen.current = None, state['title']
                if t >= state['next']:
                    # A chat opens: its title at once, its messages up to 0.6 s later, or the other way round.
                    before, after = self.screen.current, rng.choice(titles + [OWNER] * 4)
                    state['title'] = after
                    early = rng.random() < 0.5
                    self.screen.stale, self.screen.current = (after, before) if early else (before, after)
                    self.screen.search = '合成' if rng.random() < 0.2 else None
                    state['fresh'] = t + rng.random() * 0.6
                    state['next'] = state['fresh'] + rng.random() * 5
            for frame in self.go(40, steps=steps)[0]:
                self.assertTrue((frame == owners).all())
                taken += 1
            self.screen.stale = self.screen.search = None
        self.assertGreater(taken, 0)


def container(args):
    """The arguments of the container's Python (-I -B -c <program> ...), with a synthetic screen behind XdotoolBackend."""
    import config
    import ocr
    import xbackend
    screen = Screen()
    screen.current = OWNER
    look, started, fails = screen.capture, time.monotonic(), os.environ.get('CAPTURE_TEST_FAILS_AFTER')

    def looked():
        if fails and time.monotonic() - started > float(fails):
            raise RuntimeError('合成故障')
        if os.environ.get('CAPTURE_TEST_GROWS'):         # a new message every 2 s
            screen.chats[OWNER] = [synth.left('合成新消息%d' % i) for i in range(1 + int((time.monotonic() - started) / 2))]
        return look()
    screen.capture = looked
    xbackend.XdotoolBackend = lambda display, fb_path: screen
    ocr.load_engine = lambda name: TitleOcr(screen)
    config.load = lambda path: dict(config.DEFAULTS)
    assert args[:3] == ['-I', '-B', '-c'], args[:3]
    sys.argv = ['-c'] + args[4:]
    exec(args[3], {'__name__': '__main__'})


if __name__ == '__main__':
    if sys.argv[1:2] == ['--container']:
        container(sys.argv[2:])
    else:
        unittest.main()
