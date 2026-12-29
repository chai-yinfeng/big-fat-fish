"""How the real WeChat takes a pasted file: one small harmless file at a time, in the owner's own chat only.
file-probe.mjs (the owner's Mac) hands this file to the container's Python as an argument; it uses the wxscreen modules
of the running image (0.4.1 is enough). Nothing in the container is changed but its own test file, in a directory of its
own on the tmpfs /run/wx, deleted at the end of its round.

The mouse and the keyboard are the driver's, and the driver has no switch to pause it. So its process is stopped (SIGSTOP)
for one round and continued (SIGCONT) after it: whatever it was asked meanwhile waits in its socket. It is stopped only
while it is idle, and that is checked again once it has stopped (Probe.busy): the parking chat is open, nothing is being
sent, no message is held back, no badge is left to click, none of its xdotool runs is unfinished. A round has HOLD
seconds and then restores the screen; the bridge waits 120 s for an answer, so a message she writes meanwhile is late,
not lost. A second process (guard) continues the driver whatever becomes of this one: at once when it is gone, and after
GUARD seconds it ends it first, so the two never hold the mouse together.

A round: the chat is opened as the driver opens it; its title must be this remark code, read twice at MIN_CONFIDENCE, and
the input box empty; the file is offered on the clipboard and pasted. Without `send` Enter is never pressed. With it Enter
is pressed once, if the paste changed something and the title is still that chat's. Then, whatever happened: windows
that were not there before are closed, the input box is emptied and compared with how it was, the parking chat is opened.
Pictures leave only of the part right of the conversation list (chat and input box, no title) while the title is that
chat's, and of a window the paste opened.
"""
import base64
import fcntl
import hashlib
import io
import json
import os
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import time
import zipfile
import zlib
from urllib.parse import quote

HOLD, GUARD = 45.0, 80.0   # s: a round's steps, and all of it with the restoring
IDLE_WAIT = 90.0           # s to wait for the driver to be idle
SETTLED = 10.0             # s a screen must stay as it is before `clean` takes it for left behind
GAP = 10.0                 # s between two rounds: the driver reads what came in
PASTE_WATCH, SEND_WATCH, SEND_STILL = 3.0, 25.0, 5.0
PENDING = 300.0            # s: an older send still marked pending was cut off by a restart, it is not running
MIN_CONFIDENCE = 0.9
CARET = 120                # pixels that may differ in the input box: the blinking caret
MAX_FRAMES = 40            # a round
ROOT = '/run/wx'
DRIVER = '/opt/wxscreen/main.py'


def xlsx():
    parts = {
        '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
        '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="test" sheetId="1" r:id="rId1"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        'xl/worksheets/sheet1.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>test</t></is></c><c r="B1"><v>1</v></c></row></sheetData></worksheet>',
    }
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, text in parts.items():
            z.writestr(name, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + text)
    return out.getvalue()


# One plain name and one in Chinese: a name that is not ASCII is written %XX in the address.
FILES = {'txt': ('file-test.txt', lambda: b'A test file. Nothing to do with it.\n'), 'xlsx': ('文件测试.xlsx', xlsx)}


class Stop(Exception):
    """The round ends here; the code says why."""


def png(img):
    h, w = img.shape[:2]
    raw = b''.join(b'\x00' + img[y].tobytes() for y in range(h))

    def chunk(tag, body):
        return struct.pack('>I', len(body)) + tag + body + struct.pack('>I', zlib.crc32(tag + body) & 0xFFFFFFFF)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))


class DriverProcess:
    """The running driver: found by its command line, stopped and continued."""

    def __init__(self, proc='/proc', program=DRIVER, kill=os.kill):
        self.proc, self.kill = proc, kill
        found = [p for p in self._pids() if program.encode() in self._read(p, 'cmdline').split(b'\0')]
        if len(found) != 1:
            raise Stop('driver_not_found')
        self.pid = found[0]

    def _pids(self):
        return [int(p) for p in os.listdir(self.proc) if p.isdigit()]

    def _read(self, *path):
        try:
            with open(os.path.join(self.proc, *map(str, path)), 'rb') as f:
                return f.read()
        except OSError:
            return b''

    def _stat(self, *path):
        """(state letter, parent)"""
        rest = self._read(*path, 'stat').rpartition(b')')[2].split()
        return (rest[0].decode(), int(rest[1])) if len(rest) > 1 else ('', 0)

    def stopped(self):
        """All its threads stopped, and no program it started still running."""
        tasks = os.listdir(os.path.join(self.proc, str(self.pid), 'task'))
        return (all(self._stat(self.pid, 'task', t)[0] == 'T' for t in tasks)
                and not any(parent == self.pid and state != 'Z' for state, parent in map(self._stat, self._pids())))

    def stop(self, clock=time.monotonic, sleep=time.sleep):
        self.kill(self.pid, signal.SIGSTOP)
        until = clock() + 3
        while clock() < until:
            if self.stopped():
                return True
            sleep(0.05)
        return False

    def resume(self):
        self.kill(self.pid, signal.SIGCONT)


class Guard:
    """The process that continues the driver when this one does not."""

    def __init__(self, resume, report, seconds=GUARD):
        parent = os.getpid()
        r, self.w = os.pipe()
        self.pid = os.fork()
        if self.pid == 0:
            try:
                os.close(self.w)
                os.setsid()
                for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
                    signal.signal(s, signal.SIG_IGN)
                self._watch(r, parent, resume, report, seconds)
            finally:
                os._exit(0)
        os.close(r)

    @staticmethod
    def _watch(r, parent, resume, report, seconds):
        end = None              # while the driver is stopped: when it is continued at the latest
        while True:
            late = not select.select([r], [], [], None if end is None else max(0.0, end - time.monotonic()))[0]
            said = b'' if late else os.read(r, 64)
            if said:
                end = time.monotonic() + seconds if said.endswith(b'h') else None
                continue
            if late:
                os.kill(parent, signal.SIGKILL)
            if end is not None:
                resume()
                report()
            return

    def holding(self):
        os.write(self.w, b'h')          # a guard that is gone raises here: before the driver is stopped

    def released(self):
        os.write(self.w, b'r')

    def close(self):
        os.close(self.w)
        os.waitpid(self.pid, 0)


def offer(env, path):
    """Put the file on the clipboard. -> whether it can be read back."""
    data = ('file://%s\r\n' % quote(path)).encode()
    xclip = ['xclip', '-selection', 'clipboard', '-t', 'text/uri-list']
    subprocess.run(xclip + ['-i'], env=env, input=data, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=True)
    return subprocess.run(xclip + ['-o'], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10).stdout == data


class Probe:
    def __init__(self, code, x, ocr, cal, driver, guard, emit, state_dir, offer, watched=lambda: False, root=ROOT,
                 clock=time.monotonic, sleep=time.sleep, now=time.time, stopped=lambda: False):
        import attribution
        import badges
        import frame
        import health
        import nav
        self.attribution, self.badges, self.fr, self.health = attribution, badges, frame, health
        self.code, self.x, self.ocr, self.cal, self.driver, self.guard = code, x, ocr, cal, driver, guard
        self.emit, self.state_dir, self.offer, self.watched, self.root = emit, state_dir, offer, watched, root
        self.clock, self.sleep, self.now, self.stopped = clock, sleep, now, stopped
        self.nav = nav.Navigator(x, ocr, cal, self.wait)
        r = cal['regions']
        self.pane = (r['chat'][0], r['chat'][1], r['input'][2], r['input'][3])
        self.end = None            # when this round's steps are over; None: no limit (between rounds, and restoring)
        self.reset()

    def reset(self):
        self.frames = []           # [(label, seconds since the paste, picture)]
        self.titles = {}           # title pixels (digest) -> whether they are the owner's chat
        self.known = None          # windows there were before
        self.empty = None          # the input box before the paste
        self.chat = None           # the chat before the paste
        self.pasted = False
        self.dir = None
        self.zero = self.clock()

    def say(self, text):
        self.emit({'say': text})

    def wait(self, seconds):
        until = self.clock() + seconds
        while True:
            if self.end is not None:
                if self.stopped():
                    raise Stop('interrupted')
                if self.clock() > self.end:
                    raise Stop('out_of_time')
            left = until - self.clock()
            if left <= 0:
                return
            self.sleep(min(left, 0.2))

    # ---------- the driver ----------

    def _json(self, name):
        try:
            with open(os.path.join(self.state_dir, name)) as f:
                return json.load(f)
        except FileNotFoundError:
            return {}

    def busy(self):
        """Why the driver must not be stopped now, or None. What it is about to do shows: a send is in its ledger before
        it touches the screen, a chat it goes on reading is in waits.json, a badge it is about to click is still there."""
        try:
            return self._busy()
        except (OSError, ValueError):          # a file or frame caught half written
            return 'unreadable'

    def _busy(self):
        if self.watched():
            return 'login_window_open'
        if self._json('waits.json'):
            return 'reading'
        for rec in self._json('sends.json').values():
            if (rec.get('status') == 'attempting' or rec.get('reason') == 'pending') and self.now() - rec.get('at', 0) < PENDING:
                return 'sending'
        img = self.x.capture()
        if self.health.classify(self.x.process_alive(), self.x.windows(), img, self.cal) != self.health.LOGGED_IN:
            return 'screen'
        if self.nav.title(img)[0].strip() != self.cal['park_title']:
            return 'chat_open'
        if self.badges.find_badges(img, self.cal):
            return 'unread'
        return None

    def hold(self, clean=False):
        """Stop the driver while it is idle. -> None, or why it never was. `clean`: a screen that stays as it is with a
        popup or a chat open is what an earlier run left; the driver does nothing about it."""
        until, why, since = self.clock() + IDLE_WAIT, None, self.clock()
        while self.clock() < until and not self.stopped():
            before, why = why, self.busy()
            if why != before:
                since = self.clock()
            if why is None or clean and why in ('screen', 'chat_open') and self.clock() - since >= SETTLED:
                self.guard.holding()
                if self.driver.stop():
                    self.sleep(0.4)            # a key it pressed last has shown its effect
                    if self.busy() == why:
                        self.end = self.clock() + HOLD
                        return None
                self.release()
            self.sleep(0.5)
        return 'interrupted' if self.stopped() else why or 'never_still'

    def release(self):
        self.end = None
        self.driver.resume()
        self.guard.released()

    # ---------- looking ----------

    def title_ok(self, img):
        """The title is the owner's private chat, read as it is and doubled; the same pixels are read once."""
        box = self.cal['regions']['title_text']
        strip = self.fr.crop(img, box)
        key = hashlib.sha256(strip.tobytes()).digest()
        if key not in self.titles:
            big = strip.repeat(2, axis=0).repeat(2, axis=1)
            reads = [self.ocr.read(img, box), self.ocr.read(big, (0, 0, big.shape[1], big.shape[0]))]
            self.titles[key] = all(self.is_owner(r.text, r.confidence) for r in reads)
        return self.titles[key]

    def is_owner(self, text, confidence):
        pattern = self.cal['group']['title']
        group = self.attribution.attribute('x' + (text or ''), group_title=pattern).ok   # "Z01 x(5)" is a group's shape
        return not group and self.attribution.attribute(text, confidence, MIN_CONFIDENCE, expect=self.code).ok

    def windows(self):
        side = self.cal['windows']['min_side']
        return [w for w in self.x.windows() if min(w.w, w.h) >= side]

    def new_windows(self):
        return [w for w in self.windows() if w.wid not in self.known]

    def differ(self, img, region, before):
        return int((abs(self.fr.crop(img, region).astype('int16') - before.astype('int16')).max(axis=2) > 12).sum())

    def flat(self, img):
        """An input box with nothing in it, as calibrated."""
        box = self.fr.crop(img, self.cal['regions']['input_text']).copy()
        box[:] = self.cal['input']['color']
        return box

    def ink(self, img):
        return self.differ(img, self.cal['regions']['input_text'], self.flat(img))

    def look(self, label):
        """One look. -> (frame, new windows); it is kept when it shows something else than the last one kept."""
        img, new = self.x.capture(), self.new_windows()
        at = self.clock() - self.zero
        shots = [('window', img[max(0, w.y):w.y + w.h, max(0, w.x):w.x + w.w].copy()) for w in new]
        if self.title_ok(img):
            shots.append((label, self.fr.crop(img, self.pane).copy()))
        for name, shot in shots:
            last = next((f[2] for f in reversed(self.frames) if (f[0] == 'window') == (name == 'window')), None)
            moved = last is None or last.shape != shot.shape
            if not moved:
                # Any change in the chat (a turning ring is small), in the rest more than a caret.
                cut = 0 if name == 'window' else self.cal['regions']['chat'][3] - self.pane[1]
                changed = (last != shot).any(axis=2)
                moved = bool(changed[:cut].any()) or int(changed[cut:].sum()) > CARET
            if moved and len(self.frames) < MAX_FRAMES:
                self.frames.append((name, at, shot))
        return img, new

    # ---------- one round ----------

    def paste(self, kind, send):
        r = self.cal['regions']
        self.known = {w.wid for w in self.windows()}
        self.nav.open_account(self.code)
        img = self.x.capture()
        if self.new_windows() or not self.title_ok(img):
            raise Stop('not_your_chat')
        self.say('your chat is open, its title read twice')
        ink = self.ink(img)
        if self.nav.input_text(img).text.strip() or send and ink > CARET:     # a file left there need not read as text
            raise Stop('input_not_empty')
        self.say('input box empty (%d px of something)' % ink)
        self.nav.focus_input()
        img = self.x.capture()
        self.empty, self.chat = self.fr.crop(img, r['input_text']).copy(), self.fr.crop(img, r['chat']).copy()
        self.look('before')
        name, data = FILES[kind]
        self.dir = tempfile.mkdtemp(prefix='file-probe-', dir=self.root)
        path = os.path.join(self.dir, name)
        with open(path, 'xb') as f:
            f.write(data())
        if not self.offer(path):
            raise Stop('clipboard')
        img, new = self.look('before')
        if new or not self.title_ok(img):
            raise Stop('not_your_chat')
        self.pasted, self.zero = True, self.clock()
        self.x.key('ctrl+v')
        until = self.clock() + PASTE_WATCH
        while self.clock() < until:
            self.wait(0.2)
            img, new = self.look('pasted')
        box, chat = self.differ(img, r['input_text'], self.empty), self.differ(img, r['chat'], self.chat)
        shown = box > CARET or bool(new)
        self.say('pasted: input box %s, %d new window(s), chat %s' % ('changed' if box > CARET else 'as before', len(new), 'CHANGED' if chat else 'as before'))
        if not send:
            return
        if not shown:
            raise Stop('nothing_pasted')
        if not self.title_ok(img):
            raise Stop('not_your_chat')
        self.wait(0)                       # the last moment to stop
        self.zero = self.clock()
        self.x.key('Return')
        self.say('Enter pressed once')
        self.sent = True
        until, last, still = self.clock() + SEND_WATCH, self.chat, None
        while self.clock() < until and (still is None or self.clock() - still < SEND_STILL):
            self.wait(0.1 if self.clock() - self.zero < 3 else 0.4)
            img, _ = self.look('sent')
            now = self.fr.crop(img, r['chat'])
            if (now != last).any():
                last, still = now.copy(), self.clock()
        self.say('after Enter: chat %s, input box %s' % ('changed' if still else 'as before', 'as before the paste' if self.differ(img, r['input_text'], self.empty) <= CARET else 'NOT empty'))

    def restore(self):
        """No window that was not there, an empty input box, the parking chat, no test file. -> whether all of it holds."""
        self.end = None
        ok = False
        for attempt in range(3):
            try:
                ok = self._restore(attempt)
            except Exception as e:             # the type only
                self.say('restoring: %s' % type(e).__name__)
            if ok:
                break
        if self.dir:
            shutil.rmtree(self.dir, ignore_errors=True)
            ok = ok and not os.path.exists(self.dir)
        try:
            self.x.set_clipboard('')
        except Exception:
            ok = False
        return ok

    def _restore(self, attempt):
        for w in self.new_windows():
            self.x.activate(w)
            self.x.key('Escape')
            self.nav.pause(2)
            if w.wid in {v.wid for v in self.windows()}:
                self.x.close_window(w)
                self.nav.pause(2)
        if self.new_windows():
            return False
        img = self.x.capture()
        if self.health.classify(True, self.windows(), img, self.cal) != self.health.LOGGED_IN:
            self.x.key('Escape')               # something drawn over the main window
            self.nav.pause(2)
        if self.pasted:
            self.nav.clear_input()
            if attempt:
                self.x.key('ctrl+a')
                self.x.key('BackSpace')
                self.nav.pause()
            img = self.x.capture()
            left = self.differ(img, self.cal['regions']['input_text'], self.empty)
            if not self.title_ok(img) or left > CARET:
                self.say('restoring: input box still differs by %d px' % left)
                return False
            self.pasted = False
            if self.chat is not None:
                self.changed = self.differ(img, self.cal['regions']['chat'], self.chat) > 0
        return (self.nav.park() and not self.new_windows()
                and self.health.classify(True, self.windows(), self.x.capture(), self.cal) == self.health.LOGGED_IN)

    def round(self, kind, send):
        """-> whether another round may follow."""
        self.reset()
        self.sent = self.changed = False
        self.say(kind + (', and send it' if send else ''))
        return self._held(lambda: self.paste(kind, send)) and not (self.changed and not self.sent)

    def clean(self):
        """After a run that was cut off: the same restoring, of whatever is there."""
        self.reset()
        self.sent = self.changed = False

        def work():
            self.known = {w.wid for w in self.health.mains(self.windows(), self.cal)}
            if not self._restore(0):
                raise Stop('windows_left')
            self.nav.open_account(self.code)
            img, _ = self.look('before')
            if not self.title_ok(img):
                raise Stop('not_your_chat')
            self.empty, self.pasted = self.flat(img), True
        return self._held(work, clean=True)

    def _held(self, work, clean=False):
        why = self.hold(clean)
        if why:
            self.say('the driver was not idle (%s): nothing was touched' % why)
            return False
        self.say('driver paused')
        failed = None
        try:
            work()
        except Stop as e:
            failed = str(e)
        except Exception as e:             # the type only: never a value that may hold text
            failed = type(e).__name__
        finally:
            restored = False
            try:
                restored = self.restore()
            finally:
                self.release()
        for label, at, shot in self.frames:
            data = png(shot)
            self.emit({'label': label, 'ms': int(at * 1000), 'sha256': hashlib.sha256(data).hexdigest(), 'png': base64.b64encode(data).decode()})
        if failed:
            self.say('stopped: %s' % failed)
        if self.changed and not self.sent:
            self.say('THE CHAT CHANGED although Enter was not pressed: look at it before another run')
        self.say('driver goes on; screen restored' if restored else 'driver goes on; SCREEN NOT RESTORED')
        self.emit({'round': True, 'restored': restored, 'failed': failed})
        return restored and failed is None


def main(argv):
    code, mode, kind = argv
    if not (len(code) == 3 and code[0] == 'Z' and code[1:].isdigit() and code.isascii()) or mode not in ('look', 'send', 'clean'):
        raise ValueError('arguments')
    rounds = [k for k in FILES if kind in (k, 'all')]
    if not rounds or mode == 'send' and len(rounds) != 1:
        raise ValueError('arguments')

    def work(probe, stopped):
        if mode == 'clean':
            return probe.clean()
        for n, k in enumerate(rounds):
            if n:
                between(stopped)
            if stopped() or not probe.round(k, mode == 'send'):
                return False
        return True
    session(code, work)


def between(stopped):
    for _ in range(int(GAP * 5)):
        if not stopped():
            time.sleep(0.2)


def session(code, work, make=Probe):
    """Alone, with the guard and the running driver's own modules: work(probe, stopped) -> whether all went well."""
    sys.dont_write_bytecode = True
    sys.path.insert(0, '/opt/wxscreen')

    def emit(row):
        line = ('@@wxfile@@' + json.dumps(row) + '\n').encode()
        try:
            while line:
                line = line[os.write(1, line):]
        except OSError:
            pass                       # nobody listens any more: the screen is restored all the same

    def sweep():
        for name in os.listdir(ROOT):
            if name.startswith('file-probe-'):
                shutil.rmtree(os.path.join(ROOT, name), ignore_errors=True)

    def cut_off():
        sweep()
        emit({'say': 'the run was cut off, the driver goes on; run it again with --clean', 'cut': True})
    lock = os.open(ROOT, os.O_RDONLY)  # held until this process and its guard are gone
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        raise Stop('already_running')
    driver = DriverProcess()
    driver.resume()                    # one left stopped (nobody else holds the lock): it goes on now
    sweep()
    # Before anything starts a thread. From here on the driver is continued whatever happens.
    guard = Guard(driver.resume, cut_off)
    ended = []
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, lambda *_: ended.append(1))

    def stopped():
        while not ended and select.select([0], [], [], 0)[0]:
            if not os.read(0, 4096):
                ended.append(1)
        return bool(ended)
    import config
    from calibration import CALIBRATION
    from ocr import load_engine
    from xbackend import XdotoolBackend
    cfg = config.load('/etc/wxscreen.json')
    x = XdotoolBackend(cfg['display'], cfg['fb_path'], rest=CALIBRATION['windows']['pointer_rest'])

    def watched():
        return subprocess.run(['pgrep', '-x', 'x11vnc'], stdout=subprocess.DEVNULL).returncode == 0
    probe = make(code, x, load_engine(cfg['ocr_engine']), CALIBRATION, driver, guard, emit, cfg['state_dir'],
                 lambda path: offer(x.env, path), watched, ROOT, stopped=stopped)
    emit({'ready': True})
    ok = work(probe, stopped)
    guard.close()
    emit({'done': True, 'ok': ok})


def start(run):
    try:
        run(sys.argv[1:])
    except Exception as e:             # a code or a type only: never a value that may hold text
        try:
            print('@@wxfile@@' + json.dumps({'error': str(e) if isinstance(e, Stop) else type(e).__name__}), flush=True)
        except Exception:
            pass
        os._exit(1)


if __name__ == '__main__':
    start(main)
