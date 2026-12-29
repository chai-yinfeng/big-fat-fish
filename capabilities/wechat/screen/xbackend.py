"""Everything that touches X lives behind XBackend, so tests can replace it.

XdotoolBackend is the production implementation (xdotool + xclip + the
Xvfb -fbdir frame buffer). It is not exercised by the unit tests.
Text for the clipboard goes through xclip's stdin, never argv, so it does not show up in ps.
"""

import os
import subprocess
from urllib.parse import quote

import frame as fr
from health import WindowInfo


class XBackend:
    def capture(self):
        """Current screen as an (H, W, 3) uint8 array."""
        raise NotImplementedError

    def windows(self):
        """Visible WeChat windows as [WindowInfo]."""
        raise NotImplementedError

    def process_alive(self):
        raise NotImplementedError

    def click(self, x, y):
        raise NotImplementedError

    def key(self, combo):
        """xdotool key names: 'ctrl+v', 'ctrl+a', 'ctrl+f', 'Delete', 'Return', 'Escape', 'End'."""
        raise NotImplementedError

    def set_clipboard(self, text):
        raise NotImplementedError

    def set_clipboard_file(self, path):
        """Offer one file, as a file manager does."""
        raise NotImplementedError

    def clipboard_files(self):
        """The text/uri-list on the clipboard, or '' when it offers no file."""
        raise NotImplementedError

    def key_in(self, win, combo):
        """Press a key in one window (a WindowInfo from windows()), which is
        brought to the front. -> False, nothing pressed, when it is not there."""
        raise NotImplementedError

    def scroll(self, x, y, direction, clicks):
        """Mouse wheel at (x, y); direction 'up' or 'down'."""
        raise NotImplementedError

    def close_window(self, win):
        """Close one window (a WindowInfo from windows()) as its close button would."""
        raise NotImplementedError

    def activate(self, win):
        """Put one window before the others."""
        raise NotImplementedError

    def move_resize(self, win, x, y, w, h):
        """Move the window `win` (a WindowInfo from windows()) to (x, y) and
        resize it to w x h."""
        raise NotImplementedError


class XdotoolBackend(XBackend):
    """`rest`: where the pointer goes after each click and scroll. Xvfb draws
    the pointer into the frame buffer, so left over a text box (the input box
    after focusing it) it is read as an extra character."""

    def __init__(self, display=':99', fb_path='/dev/shm/fb/Xvfb_screen0', proc_name='wechat',
                 rest=None):
        self.env = dict(os.environ, DISPLAY=display)
        self.fb_path = fb_path
        self.proc_name = proc_name
        self.rest = ['mousemove', str(int(rest[0])), str(int(rest[1]))] if rest else []

    def _run(self, args, timeout=20):
        try:
            r = subprocess.run(args, env=self.env, capture_output=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired):
            return 1, b''
        return r.returncode, r.stdout

    def capture(self):
        return fr.read_xwd(self.fb_path)

    def process_alive(self):
        rc, _ = self._run(['pgrep', '-x', self.proc_name])
        return rc == 0

    def windows(self):
        rc, out = self._run(['xdotool', 'search', '--onlyvisible', '--class', 'wechat|weixin'])
        ids = out.decode().split() if rc == 0 else []
        # And the active one whatever its class: a window of WeChat's own browser has not been seen, and nothing but WeChat
        # has windows on this display.
        rc, out = self._run(['xdotool', 'getactivewindow'])
        ids += out.decode().split() if rc == 0 else []
        wins = []
        for wid in sorted(set(ids)):
            rc, out = self._run(['xdotool', 'getwindowgeometry', '--shell', wid])
            if rc != 0:
                continue
            vals = dict(line.split('=', 1) for line in out.decode().splitlines() if '=' in line)
            try:
                wins.append(WindowInfo(int(vals['X']), int(vals['Y']),
                                       int(vals['WIDTH']), int(vals['HEIGHT']), wid=wid))
            except (KeyError, ValueError):
                continue
        return wins

    def click(self, x, y):
        self._run(['xdotool', 'mousemove', '--sync', str(int(x)), str(int(y)), 'click', '1'] + self.rest)

    def key(self, combo):
        self._run(['xdotool', 'key', '--clearmodifiers', combo])

    def set_clipboard(self, text):
        self._xclip([], text)

    def set_clipboard_file(self, path):
        # The one type WeChat takes a file from (tried on the real client, 2026-12-28).
        self._xclip(['-t', 'text/uri-list'], 'file://' + quote(path) + '\r\n')

    def clipboard_files(self):
        rc, out = self._run(['xclip', '-selection', 'clipboard', '-o', '-t', 'text/uri-list'], timeout=2)
        text = out.decode('utf-8', 'replace') if rc == 0 else ''
        return text if text.startswith('file://') else ''      # xclip hands out its own text whatever is asked for

    def _xclip(self, args, text):
        # xclip forks to own the selection; with captured stdout run() would
        # wait for that child, so its output goes to /dev/null instead.
        try:
            r = subprocess.run(['xclip', '-selection', 'clipboard', '-i'] + args, env=self.env,
                               input=text.encode('utf-8'), stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=20)
        except (OSError, subprocess.TimeoutExpired):
            raise RuntimeError('xclip failed')
        if r.returncode != 0:
            raise RuntimeError('xclip failed')

    def scroll(self, x, y, direction, clicks):
        button = '4' if direction == 'up' else '5'
        self._run(['xdotool', 'mousemove', '--sync', str(int(x)), str(int(y)),
                   'click', '--repeat', str(int(clicks)), button] + self.rest)

    def key_in(self, win, combo):
        if win.wid is None:
            return False
        wid = str(win.wid)
        rc, out = self._run(['xdotool', 'windowactivate', wid, 'sleep', '0.3', 'getactivewindow'])
        if rc != 0 or out.decode().split()[-1:] != [wid]:
            return False
        self.key(combo)
        return True

    def close_window(self, win):
        self.key_in(win, 'alt+F4')          # openbox closes the active window: this one or none

    def activate(self, win):
        if win.wid is not None:
            self._run(['xdotool', 'windowactivate', str(win.wid)])

    def move_resize(self, win, x, y, w, h):
        if win.wid is None:
            return
        wid = str(win.wid)
        self._run(['xdotool', 'windowmove', wid, str(int(x)), str(int(y)),
                   'windowsize', wid, str(int(w)), str(int(h))])
