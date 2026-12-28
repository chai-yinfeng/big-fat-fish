"""file_probe.py on the synthetic WeChat of the driver's own tests (numpy only; nothing here is a real screen or chat).
Run by file-probe.test.mjs, or: python -I deploy/wechat/test_file_probe.py. WXSCREEN: another copy of the driver source,
to check against the modules an older image has. `--container` stands in for the container's Python. What a pasted file
looks like here is invented: what is tested is who may touch the screen when, in which chat, and what is left behind."""
import base64
import hashlib
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCREEN = os.environ.get('WXSCREEN') or os.path.join(HERE, '../../capabilities/wechat/screen')
sys.path[:0] = [HERE, SCREEN, os.path.join(SCREEN, 'tests')]

import file_probe  # noqa: E402
import synth  # noqa: E402
from calibration import CALIBRATION as CAL  # noqa: E402
from file_probe import Stop  # noqa: E402
from health import WindowInfo  # noqa: E402
from ocr import OcrResult  # noqa: E402

OWNER, PARK = 'Z01 合成主人', CAL['park_title']
URI = 'text/uri-list'


class Process:
    """Stands in for the driver's process."""

    def __init__(self):
        self.held, self.stops, self.refuses = False, 0, 0

    def stop(self):
        self.stops += 1
        self.held = True
        self.refuses -= 1
        return self.refuses < 0

    def resume(self):
        self.held = False


class Screen(synth.FakeWeChat):
    """Acting on it while the driver is not stopped fails the test. `takes`: the clipboard type it takes a file from."""

    def __init__(self, process, clock):
        super().__init__()
        self.process, self.clock = process, clock
        self.takes, self.offered, self.waiting = URI, None, None
        self.dialog = None             # 'escape' | 'button': a pasted file opens a window, closed by that
        self.outcome, self.stuck, self.sent, self.pastes = 'ok', False, [], 0
        self.on_paste = lambda: None
        for i, title in enumerate([OWNER, 'Z02 合成他人']):
            self.add_chat(title, [synth.left('合成消息%d' % i)])

    def _acts(self):
        if not self.process.held:
            raise AssertionError('the screen was touched while the driver was running')

    def click(self, x, y):
        self._acts()
        super().click(x, y)

    def set_clipboard(self, text):
        self._acts()
        self.offered = None
        super().set_clipboard(text)

    def offer(self, path, target):
        self._acts()
        with open(path, 'rb') as f:
            self.offered = os.path.basename(path), f.read(), file_probe.TARGETS[target][0], path
        return True

    def _dialog(self):
        return next((w for w in self.wins if w.wid == 'dialog'), None)

    def close_window(self, win):
        self._acts()
        super().close_window(win)
        self.waiting = None if win.wid == 'dialog' else self.waiting

    def key(self, combo):
        self._acts()
        if self._dialog():
            if combo == 'Return':
                self.wins = [w for w in self.wins if w.wid != 'dialog']
                self._send()
            elif combo == 'Escape' and self.dialog == 'escape':
                self.wins = [w for w in self.wins if w.wid != 'dialog']
                self.waiting = None
            return
        if combo == 'ctrl+v' and self.search is None and self.offered:
            self.pastes += 1
            if self.offered[2] == self.takes:
                self.waiting = self.offered[:2]
                if self.dialog:
                    self.wins = self.wins + [WindowInfo(400, 250, 420, 300, wid='dialog')]
            self.on_paste()
        elif combo in ('Delete', 'BackSpace') and self.select_all and not self.stuck:
            self.waiting = None
            super().key('Delete')
        elif combo == 'Return' and self.search is None and self.waiting:
            self._send()
        else:
            super().key(combo)

    def _send(self):
        self.sent.append(self.waiting)
        self.waiting = None
        self.chats[self.current].append(synth.right('合成文件气泡', 'spinner'))
        self.sent_at = self.clock()

    def capture(self):
        if self.sent and self.clock() - self.sent_at > 2:
            self.chats[OWNER][-1].status = self.outcome
        img = super().capture()
        if self.waiting and not self._dialog():
            x0, y0, _, _ = CAL['regions']['input_text']
            synth.fill(img, (x0 + 4, y0 + 4, x0 + 200, y0 + 60), (225, 225, 225))
        if self._dialog():
            synth.fill(img, (400, 250, 820, 550), (255, 255, 255))
        return img


class Ocr(synth.FakeOcr):
    """Reads the doubled title too, by its pixels."""
    doubled = None

    def __init__(self, screen):
        super().__init__(screen)
        self.known, current = {}, screen.current
        x0, y0, x1, y1 = CAL['regions']['title_text']
        for title in screen.chats:
            screen.current = title
            self.known[synth.FakeWeChat.capture(screen)[y0:y1, x0:x1].tobytes()] = title
        screen.current = current

    def read(self, frame, box):
        if frame.shape[:2] == (800, 1280):
            return super().read(frame, box)
        return OcrResult(self.doubled if self.doubled is not None else self.known.get(frame[::2, ::2].tobytes(), ''), 0.97)


class Guard:
    def __init__(self):
        self.said = ''

    def holding(self):
        self.said += 'h'

    def released(self):
        self.said += 'r'


class ProbeTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.clock, self.process, self.guard, self.rows = synth.FakeClock(), Process(), Guard(), []
        self.screen = Screen(self.process, self.clock)
        self.ocr, self.stop_at, self.watched = Ocr(self.screen), None, False
        self.state('sends.json', {})

    def state(self, name, value):
        with open(os.path.join(self.dir, name), 'w') as f:
            json.dump(value, f)

    def probe(self, code='Z01'):
        return file_probe.Probe(code, self.screen, self.ocr, CAL, self.process, self.guard, self.rows.append, self.dir,
                                self.screen.offer, lambda: self.watched, self.dir, clock=self.clock, sleep=self.clock.sleep, now=self.clock,
                                stopped=lambda: self.stop_at is not None and self.clock() >= self.stop_at)

    def said(self):
        return '\n'.join(r['say'] for r in self.rows if 'say' in r)

    def labels(self):
        return [r['label'] for r in self.rows if 'png' in r]

    def assert_as_before(self, chats=None):
        s = self.screen
        self.assertEqual((s.current, s.waiting, s.input, s.search, s.clipboard, len(s.wins)), (PARK, None, '', None, '', 1))
        self.assertEqual([n for n in os.listdir(self.dir) if n.startswith('file-probe-')], [])
        self.assertFalse(self.process.held)
        self.assertEqual(self.guard.said[-1:], 'r')
        self.assertEqual(self.guard.said.replace('hr', ''), '')

    def test_look_never_sends_and_leaves_nothing(self):
        for kind in file_probe.FILES:
            for target in file_probe.TARGETS:
                self.rows.clear()
                self.assertTrue(self.probe().round(kind, target, False), self.said())
                takes = target == 'uri'
                self.assertIn('input box %s, 0 new window(s), chat as before' % ('changed' if takes else 'as before'), self.said())
                self.assertEqual(self.labels(), ['before'] + ['pasted'] * takes)
                self.assert_as_before()
        self.assertEqual((self.screen.pastes, self.screen.sent, self.screen.enter_count, len(self.screen.chats[OWNER])), (4, [], 0, 1))

    def test_what_leaves_is_the_right_pane_without_list_and_title(self):
        self.probe().round('txt', 'uri', False)
        for row in self.rows:
            if 'png' in row:
                data = base64.b64decode(row['png'])
                self.assertEqual(hashlib.sha256(data).hexdigest(), row['sha256'])
                self.assertEqual((int.from_bytes(data[16:20], 'big'), int.from_bytes(data[20:24], 'big')), (965, 716))
        self.assertNotIn('合成', json.dumps([r for r in self.rows if 'png' not in r], ensure_ascii=False))

    def test_send_presses_enter_once_and_shows_the_bubble_change(self):
        self.assertTrue(self.probe().round('xlsx', 'uri', True), self.said())
        self.assertEqual([name for name, _ in self.screen.sent], ['文件测试.xlsx'])
        with zipfile.ZipFile(io.BytesIO(self.screen.sent[0][1])) as z:
            self.assertIn('xl/worksheets/sheet1.xml', z.namelist())
        self.assertGreaterEqual(self.labels().count('sent'), 2)          # the ring, then without
        self.assertIn('after Enter: chat changed, input box as before the paste', self.said())
        self.assert_as_before()

    def test_a_dialog_is_pictured_and_closed_or_confirmed_once(self):
        for closes in ('escape', 'button'):
            self.screen.dialog = closes
            self.rows.clear()
            self.assertTrue(self.probe().round('txt', 'uri', False), self.said())
            self.assertIn('1 new window(s)', self.said())
            self.assertIn('window', self.labels())
            self.assert_as_before()
        self.assertEqual(self.screen.sent, [])
        self.assertTrue(self.probe().round('txt', 'uri', True), self.said())
        self.assertEqual(len(self.screen.sent), 1)
        self.assert_as_before()

    def test_send_does_not_press_enter_when_nothing_was_pasted_or_the_title_changed(self):
        self.assertFalse(self.probe().round('txt', 'gnome', True))
        self.assertIn('stopped: nothing_pasted', self.said())
        self.screen.on_paste = lambda: self.screen._open('Z02 合成他人')
        self.assertFalse(self.probe().round('txt', 'uri', True))
        self.assertIn('stopped: not_your_chat', self.said())
        self.assertEqual((self.screen.sent, self.process.held), ([], False))

    def test_any_other_chat_is_not_touched(self):
        for code, doubled in (('Z02', 'Z03 x'), ('Z09', None), ('Z01', 'Z07 合成主人'), ('Z01', 'Z01 合成群(5)')):
            self.ocr.doubled = doubled
            self.assertFalse(self.probe(code).round('txt', 'uri', True))
            self.assertIn('stopped: not_your_chat', self.said())
            self.assertEqual((self.screen.pastes, self.screen.sent), (0, []))
            self.assert_as_before()

    def test_a_draft_that_was_there_is_not_ours_to_clear(self):
        self.screen.input = '合成草稿'
        self.assertFalse(self.probe().round('txt', 'uri', True))
        self.assertIn('stopped: input_not_empty', self.said())
        self.assertEqual((self.screen.input, self.screen.pastes, self.screen.current), ('合成草稿', 0, PARK))

    def test_stopped_at_any_moment_the_screen_is_restored(self):
        start = self.clock()
        self.assertTrue(self.probe().round('txt', 'uri', True))
        took, stopped = self.clock() - start, 0
        self.screen.sent.clear()
        for n in range(1, int(took * 2)):
            self.rows.clear()
            self.stop_at = self.clock() + n * 0.5
            done = self.probe().round('txt', 'uri', True)
            if 'driver paused' in self.said():
                self.assertIn('screen restored', self.said())
                self.assert_as_before()
            stopped += not done
            self.stop_at = None
        self.assertGreater(stopped, 8)

    def test_a_failure_at_any_action_restores_and_continues_the_driver(self):
        actions, original = [0], self.screen._acts
        for fail_at in range(1, 60):
            actions[0] = 0

            def acts():
                original()
                actions[0] += 1
                if actions[0] == fail_at:
                    raise RuntimeError('合成故障')
            self.screen._acts = acts
            self.rows.clear()
            self.probe().round('txt', 'uri', False)
            self.assertFalse(self.process.held)
            if actions[0] < fail_at:
                break
            if 'screen restored' in self.said():
                self.assert_as_before()
            else:                             # the very last one, clearing the clipboard
                self.assertEqual((self.screen.waiting, self.screen.current), (None, PARK))
        self.assertGreater(fail_at, 10)
        self.assertNotIn('合成', self.said())

    def test_out_of_time(self):
        self.screen.on_paste = lambda: self.clock.sleep(60)
        self.assertFalse(self.probe().round('txt', 'uri', True))
        self.assertIn('stopped: out_of_time', self.said())
        self.assertEqual(self.screen.sent, [])
        self.assert_as_before()

    def test_an_input_box_that_does_not_clear_is_said(self):
        self.screen.stuck = True
        self.assertFalse(self.probe().round('txt', 'uri', False))
        self.assertIn('SCREEN NOT RESTORED', self.said())
        self.assertFalse(self.process.held)
        # ... and tidied up later, when the driver has long been idle with that chat open.
        self.screen.stuck = False
        self.rows.clear()
        self.assertTrue(self.probe().clean(), self.said())
        self.assertIsNone(self.screen.waiting)
        self.assert_as_before()

    def test_clean_closes_a_dialog_left_open(self):
        self.screen._open(OWNER)
        self.screen.dialog = 'escape'
        self.screen.wins = self.screen.wins + [WindowInfo(400, 250, 420, 300, wid='dialog')]
        self.assertTrue(self.probe().clean(), self.said())
        self.assert_as_before()

    def test_the_driver_is_paused_only_while_idle(self):
        def nothing(why):
            self.rows.clear()
            self.assertFalse(self.probe().round('txt', 'uri', True))
            self.assertIn('not idle (%s): nothing was touched' % why, self.said())
            self.assertEqual((self.process.stops, self.screen.keys, self.screen.pastes), (0, [], 0))
        now = self.clock()
        self.state('sends.json', {'a': {'status': 'attempting', 'at': now}})
        nothing('sending')
        self.state('sends.json', {'a': {'status': 'unknown', 'reason': 'pending', 'at': self.clock()}})
        nothing('sending')
        self.state('sends.json', {'a': {'status': 'unknown', 'reason': 'pending', 'at': now - 9999}, 'b': {'status': 'sent', 'at': now}})
        self.state('waits.json', {'Z01': 1})
        nothing('reading')
        self.state('waits.json', {})
        self.screen.unread['Z02 合成他人'] = 2
        nothing('unread')
        self.screen.unread['Z02 合成他人'] = 0
        self.screen.current = OWNER
        nothing('chat_open')
        self.screen.current = PARK
        self.screen.mode = 'qr'
        nothing('screen')
        self.screen.mode = 'main'
        self.watched = True
        nothing('login_window_open')
        self.watched = False
        with open(os.path.join(self.dir, 'sends.json'), 'w') as f:
            f.write('{"a"')
        nothing('unreadable')
        self.state('sends.json', {})
        self.assertTrue(self.probe().round('txt', 'uri', False), self.said())

    def test_what_shows_only_once_it_is_stopped_lets_it_go_on(self):
        stop, looks = self.process.stop, [0]

        def caught():
            looks[0] += 1
            self.screen.unread['Z02 合成他人'] = 1 if looks[0] == 1 else 0      # it was just about to click that badge
            if looks[0] == 2:
                self.process.refuses = 1                                        # one of its programs still ran
            return stop()
        resume = self.process.resume
        self.process.resume = lambda: (resume(), self.screen.unread.update({'Z02 合成他人': 0}))
        self.process.stop = caught
        self.assertTrue(self.probe().round('txt', 'uri', False), self.said())
        self.assertEqual((self.process.stops, self.guard.said), (3, 'hrhrhr'))


class DriverProcessTest(unittest.TestCase):
    def setUp(self):
        self.proc = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.proc)
        self.add(1, ['tini'], 0)
        self.add(20, ['bash', '/usr/local/bin/wx-entrypoint'], 1)
        self.add(30, ['python', '-I', file_probe.DRIVER, '--config', 'x'], 20, threads=3)
        self.add(40, ['python', '-c', 'exec("%s")' % file_probe.DRIVER], 1)       # a command that only mentions it

    def add(self, pid, args, parent, state='S', threads=1):
        base = os.path.join(self.proc, str(pid))
        os.makedirs(base, exist_ok=True)
        with open(os.path.join(base, 'cmdline'), 'w') as f:
            f.write('\0'.join(args) + '\0')
        for path in [base] + [os.path.join(base, 'task', str(pid + n)) for n in range(threads)]:
            os.makedirs(path, exist_ok=True)
            with open(os.path.join(path, 'stat'), 'w') as f:
                f.write('%d (a ) S 9 b) %s %d 0 0' % (pid, state, parent))

    def test_found_by_its_command_line_and_known_to_be_still(self):
        killed, clock = [], synth.FakeClock()
        d = file_probe.DriverProcess(self.proc, kill=lambda *a: killed.append(a))
        self.assertEqual(d.pid, 30)
        self.assertFalse(d.stop(clock, clock.sleep))
        self.add(30, ['python', '-I', file_probe.DRIVER], 20, 'T', 3)
        self.assertTrue(d.stop(clock, clock.sleep))
        self.add(31, ['xdotool', 'key', 'Return'], 30)
        self.assertFalse(d.stop(clock, clock.sleep))
        self.add(31, [], 30, 'Z')
        self.assertTrue(d.stop(clock, clock.sleep))
        with open(os.path.join(self.proc, '30/task/32/stat'), 'w') as f:
            f.write('32 (x) R 20 0')
        self.assertFalse(d.stop(clock, clock.sleep))
        d.resume()
        self.assertEqual((killed[0], killed[-1]), ((30, signal.SIGSTOP), (30, signal.SIGCONT)))
        self.add(50, ['python', file_probe.DRIVER], 1)
        with self.assertRaises(Stop):
            file_probe.DriverProcess(self.proc)


class GuardTest(unittest.TestCase):
    """With real processes: a stand-in for the driver is stopped by a stand-in for the probe."""
    PROBE = '''import os, signal, sys, time
sys.path.insert(0, sys.argv[1])
import file_probe
pid, how, report = int(sys.argv[2]), sys.argv[3], sys.argv[4]
g = file_probe.Guard(lambda: os.kill(pid, signal.SIGCONT), lambda: open(report, 'w').close(), 2 if how == 'hangs' else 60)
g.holding()
os.kill(pid, signal.SIGSTOP)
print('held', flush=True)
if how == 'ends':
    os.kill(pid, signal.SIGCONT)
    g.released()
    g.close()
else:
    time.sleep(60)
'''

    def test_the_driver_goes_on_whatever_becomes_of_the_probe(self):
        for how in ('killed', 'hangs', 'ends'):
            driver = subprocess.Popen(['sleep', '60'])
            report = os.path.join(tempfile.mkdtemp(), 'report')
            probe = subprocess.Popen([sys.executable, '-I', '-c', self.PROBE, HERE, str(driver.pid), how, report], stdout=subprocess.PIPE)
            try:
                self.assertEqual(probe.stdout.readline(), b'held\n')
                state = lambda: subprocess.run(['ps', '-o', 'state=', '-p', str(driver.pid)], capture_output=True, text=True).stdout.strip()[:1]
                if how != 'ends':
                    self.assertEqual(state(), 'T')
                if how == 'killed':
                    probe.kill()
                self.assertEqual(probe.wait(10), 0 if how == 'ends' else -signal.SIGKILL)
                until = time.monotonic() + 5
                while (state() == 'T' or how != 'ends' and not os.path.exists(report)) and time.monotonic() < until:
                    time.sleep(0.05)
                self.assertNotEqual(state(), 'T', how)
                self.assertEqual(os.path.exists(report), how != 'ends', how)
            finally:
                probe.stdout.close()
                driver.send_signal(signal.SIGCONT)
                driver.kill()
                driver.wait()
                shutil.rmtree(os.path.dirname(report))


def container(args):
    """The arguments of the container's Python (-I -B -c <program> ...): the program's own main() with a synthetic
    screen behind XdotoolBackend and a stand-in for the driver's process. PROBE_TEST_DIR: its /run/wx."""
    import config
    import ocr
    import xbackend
    assert args[:3] == ['-I', '-B', '-c'], args[:3]
    program = {'__name__': 'file_probe'}
    exec(args[3], program)
    process = Process()
    screen = Screen(process, time.monotonic)
    screen.env = {}
    root = os.environ['PROBE_TEST_DIR']
    xbackend.XdotoolBackend = lambda display, fb_path, rest: screen
    ocr.load_engine = lambda name: Ocr(screen)
    config.load = lambda path: dict(config.DEFAULTS, state_dir=root)
    program.update(ROOT=root, GAP=0.2, PASTE_WATCH=0.6, DriverProcess=lambda: process, offer=lambda env, path, target: screen.offer(path, target))
    program['main'](args[4:])
    with open(os.path.join(root, 'left.json'), 'w') as f:
        json.dump({'current': screen.current == PARK, 'waiting': screen.waiting, 'held': process.held, 'sent': len(screen.sent)}, f)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--container']:
        container(sys.argv[2:])
    else:
        unittest.main()
