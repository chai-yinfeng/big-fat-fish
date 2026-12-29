"""How the real WeChat lets go of a picture as it was sent, tried on the newest picture the owner sent, in that chat only.
picture-probe.mjs (the owner's Mac) hands this file and file_probe.py to the container's Python as an argument. Who has the
mouse when (the driver stopped while it is idle, the guard that continues it), how the chat is opened and known, and the
restoring are file_probe.py's; this adds two rounds:

view  the picture is clicked once. A window of its own is measured and pictured, Ctrl+C is pressed in it and the clipboard
      looked at; then the keys that may close it, one after the other. Meanwhile: which files are new in WeChat's
      directories (path 2). Databases (db_storage) and .dat files are never opened.
menu  the picture is right-clicked and the menu pictured, its lines of text numbered, each with a code of its ink. Nothing in it is
      clicked, unless `copy` names a line by number and code, as an earlier run gave them: then that one, if its ink is
      still exactly the same.

Nothing is ever pasted or typed in the chat, and Enter is never pressed. A picture's content, a file's name and a window's
unknown title are never said: sizes, formats and the shape of a path only.
"""
import hashlib
import io
import os
import re
import stat
import subprocess
import time

import file_probe
from file_probe import Stop

OPEN_WATCH, SETTLE_WATCH, STILL = 8.0, 12.0, 2.0     # s: for the window; for what it shows; so long the same is loaded
COPY_WATCH, MENU_WATCH, CLOSE_WATCH = 4.0, 3.0, 2.0
SENTINEL = 'picture-probe'
PICTURE_DX = 6             # px a picture begins right of where a bubble's tip does: all six on real screens (2026-12-25)
MENU_W, MENU_H = (50, 420), (40, 700)
ROOTS = ('/home/wx', '/tmp')
NOT_ENTERED = ('db_storage', '.X11-unix')
NOT_OPENED = ('.dat', '.db', '.db-wal', '.db-shm', '.sqlite', '.mmkv', '.crc', '.key', '.ini', '.xlog', '.log')
SCAN, MOST_FILES, RECENT = 2.0, 300000, 900.0        # s for one look at the directories; files in one; s
TITLES = ('微信', 'WeChat', 'Weixin', '图片', '图片查看', '图片查看器', '图片和视频', '预览', 'Image', 'Photo')
MAGIC = ((b'\x89PNG\r\n\x1a\n', 'png'), (b'\xff\xd8\xff', 'jpeg'), (b'GIF8', 'gif'), (b'BM', 'bmp'), (b'wxgf', 'wxgf'),
         (b'II*\0', 'tiff'), (b'MM\0*', 'tiff'))


def kind_of(head):
    """The format by its first bytes, or None when it is none of a picture's."""
    if head[:4] == b'RIFF' and head[8:12] == b'WEBP':
        return 'webp'
    if head[4:8] == b'ftyp' and head[8:12] in (b'heic', b'heix', b'mif1', b'avif'):
        return 'heif'
    return next((kind for magic, kind in MAGIC if head.startswith(magic)), None)


def measure(f, size):
    """'png 4032x3024, 5123456 bytes' of an open picture file, or None."""
    kind = kind_of(f.read(16))
    if kind is None:
        return None
    try:
        from PIL import Image
        f.seek(0)
        with Image.open(f) as picture:           # its header only
            pixels = '%dx%d' % picture.size
    except Exception:
        pixels = 'size not read'
    return '%s %s, %d bytes' % (kind, pixels, size)


class Files:
    """WeChat's directories, by what is new in them."""

    def __init__(self, roots=ROOTS, clock=time.monotonic):
        self.roots, self.clock = roots, clock

    def now(self):
        """{path: what changes when it is written}, or None when there are too many. No link is followed."""
        found, todo, until = {}, list(self.roots), self.clock() + SCAN
        while todo:
            try:
                with os.scandir(todo.pop()) as entries:
                    for e in entries:
                        if e.is_dir(follow_symlinks=False):
                            if e.name not in NOT_ENTERED:
                                todo.append(e.path)
                        elif e.is_file(follow_symlinks=False):
                            st = e.stat(follow_symlinks=False)
                            found[e.path] = (st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime)
            except OSError:
                pass                             # gone meanwhile, or not ours to read
            if len(found) > MOST_FILES or self.clock() > until:
                return None
        return found

    def picture(self, path):
        """measure() of the file, or None: no ordinary picture, not opened, not in these directories."""
        real = os.path.realpath(path)
        if (path.lower().endswith(NOT_OPENED) or set(real.split('/')) & set(NOT_ENTERED)
                or not any(real.startswith(os.path.realpath(root) + '/') for root in self.roots)):
            return None
        try:
            fd = os.open(real, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return None
        with os.fdopen(fd, 'rb') as f:
            st = os.fstat(fd)
            return measure(f, st.st_size) if stat.S_ISREG(st.st_mode) else None

    def shape(self, path):
        """Where it lies without anything that names a person, a chat or the file."""
        root = next((r for r in self.roots if path.startswith(r + '/')), '')
        parts, out = path[len(root) + 1:].split('/'), []
        for n, part in enumerate(parts[:-1]):
            if n and parts[n - 1] in ('xwechat_files', 'login') and part not in ('all_users', 'Backup'):
                out.append('<account>')
            elif re.fullmatch(r'\d{4}-\d{2}(-\d{2})?', part):
                out.append('YYYY-MM' + ('-DD' if len(part) > 7 else ''))
            elif re.fullmatch(r'\.?[A-Za-z_]{1,20}', part):
                out.append(part)
            else:
                out.append('<%s%d>' % ('hex' if re.fullmatch('[0-9a-f]+', part) else 'other', len(part)))
        end = os.path.splitext(parts[-1])[1]
        return '/'.join([root] + out + ['<file>' + (end if re.fullmatch(r'\.[A-Za-z]{1,5}', end) else '')])


class Tools:
    """What the driver's backend has no call for."""

    def __init__(self, x):
        self.x = x

    def _out(self, args, timeout=5):
        try:
            r = subprocess.run(args, env=self.x.env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired):
            return b''
        return r.stdout if r.returncode == 0 else b''

    def right_click(self, x, y):
        self._out(['xdotool', 'mousemove', '--sync', str(int(x)), str(int(y)), 'click', '3'] + self.x.rest)

    def active(self):
        return self._out(['xdotool', 'getactivewindow']).decode().strip()

    def title(self, wid):
        return self._out(['xdotool', 'getwindowname', str(wid)]).decode('utf-8', 'replace').strip()

    def kind(self, wid):
        """WM_CLASS and the like, as xprop writes them."""
        return self._out(['xprop', '-id', str(wid), 'WM_CLASS', '_NET_WM_WINDOW_TYPE', '_NET_WM_STATE']).decode('ascii', 'replace')

    def targets(self):
        return self._out(['xclip', '-selection', 'clipboard', '-o', '-t', 'TARGETS']).decode('ascii', 'replace').split()

    def fetch(self, target):
        return self._out(['xclip', '-selection', 'clipboard', '-o', '-t', target], 6)


def rows_of(menu):
    """[(first row, last row + 1, code)] of the lines of text in a menu's pixels; the code is of its ink alone."""
    import numpy as np
    gray = menu[:, 6:-6].astype('int32').sum(axis=2) / 3
    ink = abs(gray - np.median(gray)) > 40
    out, start = [], None
    for y, there in enumerate(list(ink.any(axis=1)) + [False] * 3):
        if there:
            start, last = y if start is None else start, y
        elif start is not None and y - last >= 3:
            if 6 <= last + 1 - start <= 40:                   # not a line drawn between two
                part = ink[start:last + 1]
                part = part[:, part.any(axis=0).argmax():part.shape[1] - part.any(axis=0)[::-1].argmax()]
                out.append((start, last + 1, hashlib.sha256(repr(part.shape).encode() + part.tobytes()).hexdigest()[:12]))
            start = None
    return out


class PictureProbe(file_probe.Probe):
    def __init__(self, code, x, *args, tools=None, files=None, **more):
        import bubbles
        self.bubbles, self.tools, self.files = bubbles, tools or Tools(x), files or Files()
        super().__init__(code, x, *args, **more)

    def reset(self):
        super().reset()
        self.sent = self.changed = False
        self.over = False          # something is drawn over the chat that is no window: Escape closes it
        self.clip = b''            # the clipboard as it was
        self.restored = False

    def ms(self):
        return int((self.clock() - self.zero) * 1000)

    def keep(self, label, shot):
        self.frames.append((label, self.clock() - self.zero, shot.copy()))

    # ---------- the picture ----------

    def open_chat(self):
        """-> (frame, box) with the owner's newest picture on screen."""
        self.known = {w.wid for w in self.windows()}
        self.clip = self.tools.fetch('UTF8_STRING')
        self.nav.open_account(self.code)
        img = self.x.capture()
        if self.new_windows() or not self.title_ok(img):
            raise Stop('not_your_chat')
        self.say('your chat is open, its title read twice')
        self.keep('chat', self.fr.crop(img, self.pane))
        pictures = [b for b in self.bubbles.segment(img, self.cal) if b.kind == 'image' and b.side == self.bubbles.LEFT]
        if not pictures:
            raise Stop('no_picture_of_yours_on_screen')
        if pictures[-1].loading:
            raise Stop('picture_still_loading')
        if abs(pictures[-1].box[0] - self.cal['bubbles']['content_left'] - PICTURE_DX) > 1:
            raise Stop('not_surely_a_picture')
        box = self.bubbles.media_box(pictures[-1].box, self.cal)
        self.say('newest picture of yours on screen: shown %dx%d' % (box[2] - box[0], box[3] - box[1]))
        self.x.set_clipboard(SENTINEL)
        return img, box

    def middle(self, img, box):
        """Where to click it: only if chat and picture are still as they were."""
        now = self.x.capture()
        if self.new_windows() or not self.title_ok(now) or (self.fr.crop(now, box) != self.fr.crop(img, box)).any():
            raise Stop('chat_moved')
        self.wait(0)                       # the last moment to stop
        self.zero = self.clock()
        return (box[0] + box[2]) // 2, (box[1] + box[3]) // 2

    # ---------- the clipboard ----------

    def clipboard(self, path):
        """What a copy left there. -> whether it was a picture."""
        start = self.clock()
        while self.tools.fetch('UTF8_STRING') == SENTINEL.encode():
            if self.clock() - start > COPY_WATCH:
                self.say('%s: NO, the clipboard did not change' % path)
                return False
            self.wait(0.2)
        took, targets = int((self.clock() - start) * 1000), self.tools.targets()
        self.say('%s: the clipboard changed after %d ms, %d targets' % (path, took, len(targets)))
        names = [re.sub(r'[^\w/.+;=-]', '?', t)[:50] for t in targets[:30]]
        for n in range(0, len(names), 4):
            self.say('  ' + ' '.join(names[n:n + 4]))
        images = [t for t in targets if t.startswith('image/')]
        got = False
        for t in [t for t in ('image/png', 'image/jpeg') if t in images] or images[:1]:
            at = self.clock()
            data = self.tools.fetch(t)
            what = measure(io.BytesIO(data), len(data))
            self.say('%s: %s %s, read in %d ms' % (path, re.sub(r'[^\w/.+-]', '?', t), 'is ' + what if what else 'gave no picture', (self.clock() - at) * 1000))
            got = got or what is not None
        for t in ('text/uri-list', 'text/html'):
            if t in targets:
                from urllib.parse import unquote
                for address in re.findall(r'file://(/[^\s"\'<>]+)', self.tools.fetch(t).decode('utf-8', 'replace'))[:3]:
                    file = unquote(address)
                    what = self.files.picture(file)
                    self.say('%s: %s names a file: %s, %s' % (path, t, self.files.shape(file), 'is ' + what if what else 'no ordinary picture there'))
                    got = got or what is not None
        self.say('%s: %s' % (path, 'YES' if got else 'NO, no picture in it'))
        return got

    # ---------- the first round: click it ----------

    def view(self):
        img, box = self.open_chat()
        before = self.files.now()
        if before is None:
            self.say('path 2 (files): not tried, too many files')
        else:
            recent = [p for p, st in before.items() if self.now() - st[3] < RECENT and not p.lower().endswith(NOT_OPENED)]
            shown = [(p, what) for p in recent[:500] for what in [self.files.picture(p)] if what]
            self.say('path 2 (files): %d files, ordinary pictures that came in the last %d min: %d' % (len(before), RECENT / 60, len(shown)))
            for p, what in shown[:5]:
                self.say('  there already: %s, %s' % (self.files.shape(p), what))
        x, y = self.middle(img, box)
        self.x.click(x, y)
        new = []
        while not new and self.clock() - self.zero < OPEN_WATCH:
            self.wait(0.2)
            new = self.new_windows()
        if not new:
            now = self.x.capture()
            self.over = bool((self.fr.crop(now, self.pane) != self.fr.crop(img, self.pane)).any())
            self.say('path 1 (viewer): NO window of its own; the chat %s' % ('changed' if self.over else 'is as before'))
            if self.over and self.title_ok(now):
                self.keep('after', self.fr.crop(now, self.pane))
            self.report(before)
            raise Stop('no_viewer_window')
        took = self.ms()
        self.wait(0.4)
        new = self.new_windows()
        w = next((v for v in new if self.tools.active() == str(v.wid)), None)
        if w is None and len(new) == 1:
            w = new[0]
            self.x.activate(w)
            self.wait(0.4)
        for v in new:
            self.say('path 1 (viewer): a window of its own after %d ms, %dx%d at %d,%d%s' % (took, v.w, v.h, v.x, v.y, '' if v is w else ' (another one)'))
        if w is None:
            raise Stop('viewer_not_in_front')
        self.front(w)
        title = self.tools.title(w.wid)
        self.say('  title: %s' % (ascii(title) if title in TITLES or not title else 'another one, %d characters%s' % (len(title), ', with your code' if self.code in title else '')))
        for line in self.tools.kind(w.wid).splitlines():
            self.say('  ' + line)
        w = self.settle(w)
        self.report(before)
        self.front(w)
        self.x.key('ctrl+c')
        self.clipboard('path 1 (Ctrl+C in the viewer)')
        self.report(before)
        closed = self.close(w)
        if before is not None:
            self.report(before, 'after closing it')
        if not closed:
            raise Stop('viewer_does_not_close')
        if not self.title_ok(self.x.capture()):
            raise Stop('not_your_chat')
        self.say('path 1 (viewer): your chat is there again')

    def front(self, w):
        """Keys go to this window, and its place on the screen shows it and nothing else."""
        if self.tools.active() != str(w.wid):
            raise Stop('viewer_not_in_front')

    def settle(self, w):
        """Until it shows the same for a while: the first and the last look are kept. -> the window as it is then"""
        last, still, start = None, self.clock(), self.clock()
        while self.clock() - start < SETTLE_WATCH and (last is None or self.clock() - still < STILL):
            now = [v for v in self.windows() if v.wid == w.wid]
            img = self.x.capture()
            self.front(w)
            if not now:
                raise Stop('viewer_gone')
            w = now[0]
            shot = img[max(0, w.y):w.y + w.h, max(0, w.x):w.x + w.w]
            if last is None or shot.shape != last.shape or (shot != last).any():
                if last is None:
                    self.keep('viewer', shot)
                last, still = shot.copy(), self.clock()
            self.wait(0.3)
        self.say('  shows the same since %d ms after the click%s' % ((still - self.zero) * 1000, '' if self.clock() - still >= STILL else ' (STILL CHANGING)'))
        if (last.shape != self.frames[-1][2].shape) or (last != self.frames[-1][2]).any():
            self.keep('viewer', last)
        return w

    def close(self, w):
        for name, press in (('Escape', lambda: self.x.key('Escape')), ('Ctrl+W', lambda: self.x.key('ctrl+w')), ('Alt+F4', lambda: self.x.close_window(w))):
            self.front(w)
            start = self.clock()
            press()
            while self.clock() - start < CLOSE_WATCH:
                self.wait(0.2)
                if w.wid not in {v.wid for v in self.windows()}:
                    self.say('path 1 (viewer): %s closes it, in %d ms' % (name, (self.clock() - start) * 1000))
                    return True
            self.say('path 1 (viewer): %s does not close it' % name)
        return False

    def report(self, before, when=''):
        """The files that are new since `before`, or were written again."""
        if before is None:
            return
        now = self.files.now()
        if now is None:
            self.say('path 2 (files): too many files')
            return
        new = [p for p, st in now.items() if before.get(p) != st]
        shown = [(p, what) for p in new for what in [self.files.picture(p)] if what]
        closed = sum(p.lower().endswith('.dat') for p in new)
        self.say('path 2 (files) %s: %s; %d new or changed files, of them %d .dat (not opened)'
                 % (when or 'at %d ms' % self.ms(), 'YES, %d ordinary pictures' % len(shown) if shown else 'NO ordinary picture', len(new), closed))
        for p, what in shown[:8]:
            self.say('  %s, %s' % (self.files.shape(p), what))
        if not shown:
            for shape in sorted({self.files.shape(p) for p in new})[:8]:
                self.say('  other: %s' % shape)

    # ---------- the second round: its menu ----------

    def find_menu(self, img, now, wins):
        """The box of what a right click drew: a small window, or the one large thing that changed in the chat."""
        def fits(b):
            return (MENU_W[0] <= b[2] - b[0] <= MENU_W[1] and MENU_H[0] <= b[3] - b[1] <= MENU_H[1]
                    and self.pane[0] <= b[0] and self.pane[1] <= b[1] and b[2] <= self.pane[2] and b[3] <= self.pane[3])
        new = [(w.x, w.y, w.x + w.w, w.y + w.h) for w in self.x.windows() if w.wid not in wins]
        if new:
            return new[0] if len(new) == 1 and fits(new[0]) else None
        px, py = self.pane[:2]
        parts = self.fr.components((self.fr.crop(now, self.pane) != self.fr.crop(img, self.pane)).any(axis=2), 1000)
        if not parts:
            return None
        x0, y0, x1, y1, _ = max(parts, key=lambda c: c[4])
        b = (x0 + px, y0 + py, x1 + px, y1 + py)
        return b if fits(b) else None

    def right_click(self, copy=None):
        img, box = self.open_chat()
        wins = {w.wid for w in self.x.windows()}
        x, y = self.middle(img, box)
        self.over = True
        self.tools.right_click(x, y)
        menu, seen = None, None
        while self.clock() - self.zero < MENU_WATCH:
            self.wait(0.3)
            now = self.x.capture()
            b = self.find_menu(img, now, wins)
            shot = self.fr.crop(now, b).copy() if b else None
            if b and b == menu and (shot == seen).all():
                break
            menu, seen = b, shot
        else:
            self.say('path 3 (menu): NO, nothing that looks like a menu')
            raise Stop('no_menu')
        if not self.title_ok(now):
            raise Stop('not_your_chat')
        self.keep('menu', seen)
        rows = rows_of(seen)
        self.say('path 3 (menu): %dx%d after %d ms, %d,%d from where it was clicked; %d lines of text' % (menu[2] - menu[0], menu[3] - menu[1], self.ms(), menu[0] - x, menu[1] - y, len(rows)))
        for n, (y0, y1, ink) in enumerate(rows, 1):
            self.say('  line %d at y %d-%d: %d:%s' % (n, y0, y1, n, ink))
        if copy is None:
            self.x.key('Escape')
            self.gone(img, menu, 'Escape closes it')
            self.say('path 3 (menu): nothing in it was clicked')
            return
        n, ink = copy.split(':')
        if int(n) > len(rows) or rows[int(n) - 1][2] != ink:
            raise Stop('not_the_line_you_named')
        if (self.fr.crop(self.x.capture(), menu) != seen).any():
            raise Stop('menu_changed')
        self.wait(0)
        y0, y1, _ = rows[int(n) - 1]
        self.x.click((menu[0] + menu[2]) // 2, menu[1] + (y0 + y1) // 2)
        self.say('path 3 (menu): line %s clicked once' % n)
        self.clipboard('path 3 (copy from the menu)')
        self.gone(img, menu, 'it is closed')

    def gone(self, img, menu, how):
        """Wait until what the menu covered is there again; else restoring presses Escape."""
        start = self.clock()
        while self.clock() - start < CLOSE_WATCH:
            self.wait(0.2)
            if (self.fr.crop(self.x.capture(), menu) == self.fr.crop(img, menu)).all():
                self.over = False
                self.say('path 3 (menu): %s, in %d ms' % (how, (self.clock() - start) * 1000))
                return
        self.say('path 3 (menu): what it covered looks different now')

    # ---------- around them ----------

    def _restore(self, attempt):
        if self.over and not self.new_windows():
            self.x.key('Escape')
            self.nav.pause()
        self.over = False
        return super()._restore(attempt)

    def restore(self):
        ok = super().restore()
        try:
            text = self.clip.decode('utf-8')
            if text and text != SENTINEL:
                self.x.set_clipboard(text)
        except Exception:
            ok = False
        self.restored = ok
        return ok

    def round(self, name, work):
        self.reset()
        self.say(name)
        return self._held(work)

    def clean(self):
        """After a run that was cut off: every window but WeChat's first is closed, the parking chat opened."""
        self.reset()

        def work():
            full = (0, 0, self.cal['screen']['width'], self.cal['screen']['height'])
            mains = [w for w in self.windows() if (w.x, w.y, w.w, w.h) == full] or self.health.mains(self.windows(), self.cal)
            if not mains:
                raise Stop('no_main_window')
            self.known = {min(mains, key=lambda w: int(w.wid or 0)).wid}       # the viewer came later: a higher number
            # A menu left open has the chat behind it, not the parking chat.
            self.over = not self.new_windows() and self.nav.title(self.x.capture())[0].strip() != self.cal['park_title']
        return self._held(work, clean=True)


def main(argv):
    code, mode, copy = argv
    if (not re.fullmatch(r'Z[0-9]{2}', code) or mode not in ('look', 'copy', 'clean')
            or not (re.fullmatch(r'[1-9][0-9]?:[0-9a-f]{12}', copy) if mode == 'copy' else copy == '-')):
        raise ValueError('arguments')

    def work(probe, stopped):
        if mode == 'clean':
            return probe.clean()
        if mode == 'copy':
            return probe.round('its menu, and one line of it', lambda: probe.right_click(copy))
        ok = probe.round('click it', probe.view)
        if probe.restored:                 # what one way did not give, the other may
            file_probe.between(stopped)
        return not stopped() and probe.restored and probe.round('its menu', probe.right_click) and ok
    file_probe.session(code, work, PictureProbe)


if __name__ == '__main__':
    file_probe.start(main)
