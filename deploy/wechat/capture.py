"""Read-only screenshots of one chat from the running driver container, for offline calibration. capture.mjs (the
owner's Mac) hands this file to the container's Python as an argument; nothing is installed or written there.

It reads the frame buffer and asks X for the window list, nothing else: no click, no key, no file, no signal, no call to
the driver. Its standard input carries nothing: when it closes (the owner pressed Ctrl-C, or the connection is gone),
this process ends at the next look. It uses the wxscreen modules the image already has (those of the image of
2026-12-12 are enough).

A frame leaves the container only when all of this holds, otherwise it is dropped here:
  - the driver's own health check calls the screen LOGGED_IN, with one WeChat window that fills the screen (no search
    popup, dialog or viewer over it);
  - the title is the owner's private chat: read twice (as it is and doubled), both times with that remark code at
    MIN_CONFIDENCE or more, and not a group's title;
  - it is not a chat being opened or left, when title and messages may change up to HOLD seconds apart: the title stayed
    and the window stayed alone while the very same picture of the chat stood for HOLD seconds (a picture of another
    chat, late or early under this title, does not last that long), or for HOLD seconds before and after the frame (a
    chat that moves all the time);
  - the strip at the left edge of the chat area is plain chat background (the conversation list has not moved into it).
What leaves is the chat area only: the conversation list, the title and the input box are cut off.
"""
import base64
import hashlib
import json
import os
import select
import signal
import struct
import sys
import time
import zlib

HOLD = 0.8             # seconds within which title and messages have both changed
STEP = 0.1             # seconds between looks
MAX_GAP = 0.7          # looks further apart than this say nothing about what was between them
SPACING = 1.0          # at most one frame a second
MIN_CONFIDENCE = 0.9
MAX_SECONDS = 900
MAX_FRAMES = 900       # one a second for the longest run: never why the last messages are missing
BEAT = 1.0             # seconds between reports of the counts


def input_closed(fd=0):
    """Whether the other side of standard input is gone; what was typed there is thrown away."""
    while select.select([fd], [], [], 0)[0]:
        if not os.read(fd, 4096):
            return True
    return False


class ReadOnly:
    """What this script may do with X: look."""

    def __init__(self, backend):
        self.capture, self.windows, self.process_alive = backend.capture, backend.windows, backend.process_alive


def png(img):
    h, w = img.shape[:2]
    raw = b''.join(b'\x00' + img[y].tobytes() for y in range(h))

    def chunk(tag, body):
        return struct.pack('>I', len(body)) + tag + body + struct.pack('>I', zlib.crc32(tag + body) & 0xFFFFFFFF)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))


class Capture:
    def __init__(self, code, backend, ocr, cal, emit, clock=time.monotonic, sleep=time.sleep, stopped=lambda: False):
        import attribution
        import frame
        import health
        self.attribution, self.fr, self.health = attribution, frame, health
        self.code, self.x, self.ocr, self.cal, self.emit = code, backend, ocr, cal, emit
        self.clock, self.sleep, self.stopped = clock, sleep, stopped
        self.titles = {}           # title pixels (digest) -> whether they are the owner's chat
        self.run_title = None      # the title pixels that have stood since run_start
        self.run_start = self.last_look = 0.0
        self.waiting = []          # [(time, chat crop)] not yet HOLD seconds old
        self.still = None          # digest of the chat area that has stood since still_start
        self.still_start = 0.0
        self.last_kept = None      # the time of the frame kept last
        self.seen = set()          # digests of the frames kept
        self.kept = 0
        self.dropped = {}

    def drop(self, reason, count=1):
        if count:
            self.dropped[reason] = self.dropped.get(reason, 0) + count

    def screen_ok(self, img, wins):
        """One WeChat window over the whole screen, logged in, nothing on top."""
        wins = [w for w in wins if w.w >= self.cal['windows']['min_side'] and w.h >= self.cal['windows']['min_side']]
        return (len(wins) == 1 and not self.health.unfilled_mains(wins, self.cal)
                and self.health.classify(True, wins, img, self.cal) == self.health.LOGGED_IN)

    def owners(self, img):
        """Whether the title is the owner's private chat; the same pixels are read once."""
        box = self.cal['regions']['title_text']
        strip = self.fr.crop(img, box)
        key = hashlib.sha256(strip.tobytes()).digest()
        if key not in self.titles:
            doubled = strip.repeat(2, axis=0).repeat(2, axis=1)
            reads = [self.ocr.read(img, box), self.ocr.read(doubled, (0, 0, doubled.shape[1], doubled.shape[0]))]
            self.titles[key] = all(self.is_owner(r.text, r.confidence) for r in reads)
        return self.titles[key]

    def is_owner(self, text, confidence):
        pattern = self.cal['group']['title']
        group = self.attribution.attribute('x' + (text or ''), group_title=pattern).ok   # "Z01 x(5)" is a group's shape
        return not group and self.attribution.attribute(text, confidence, MIN_CONFIDENCE, expect=self.code).ok

    def plain_edge(self, chat):
        bc = self.cal['bubbles']
        strip = chat[:, 4:bc['avatar_left'][0] - self.cal['regions']['chat'][0] - 3]
        return bool(self.fr.near(strip, bc['background'], bc['bg_tolerance']).all())

    def restart(self, reason):
        self.drop(reason, len(self.waiting))
        self.waiting, self.run_title, self.still = [], None, None

    def look(self):
        try:
            img = self.x.capture()
        except (OSError, ValueError):
            self.restart('unreadable')
            return self.drop('unreadable')
        now = self.clock()             # when the pixels were read
        # The window list is asked after the frame: a popup in the frame that has just closed was there a look ago.
        ok = self.x.process_alive() and self.screen_ok(img, self.x.windows())
        if self.clock() - self.last_look > MAX_GAP:
            self.restart('changing')
        self.last_look = self.clock()
        if not ok:
            self.restart('screen')
            return self.drop('screen')
        title = hashlib.sha256(self.fr.crop(img, self.cal['regions']['title_text']).tobytes()).digest()
        if title != self.run_title:
            self.restart('changing')
            self.run_title, self.run_start = title, now
        if self.titles.get(title) is False:
            return self.drop('other_chat')
        chat = self.fr.crop(img, self.cal['regions']['chat'])
        if not self.plain_edge(chat):
            self.still = None
            return self.drop('layout')
        digest = hashlib.sha256(chat.tobytes()).digest()
        if digest != self.still:
            self.still, self.still_start = digest, now
        # The title stood long enough on both sides of these frames.
        ready = [f for f in self.waiting if now - f[0] >= HOLD]
        older = len(ready)
        if now - self.still_start >= HOLD:
            ready.append((now, chat))
        if now - self.run_start >= HOLD:
            self.waiting.append((now, chat.copy()))
        elif not ready:
            self.drop('changing')
        if not ready:
            return
        # Only now is the title read: that may take longer than a chat stays open.
        if not self.owners(img):
            return self.restart('other_chat')
        self.waiting = self.waiting[older:]
        for at, crop in ready:
            self.keep(at, crop)

    def keep(self, at, chat):
        digest = hashlib.sha256(chat.tobytes()).digest()
        if digest in self.seen or self.last_kept is not None and at - self.last_kept < SPACING:
            return          # a picture already kept, or too soon after the last one: not a loss
        self.last_kept = at
        self.seen.add(digest)
        self.kept += 1
        data = png(chat)
        self.emit({'frame': self.kept, 'width': chat.shape[1], 'height': chat.shape[0],
                   'sha256': hashlib.sha256(data).hexdigest(), 'png': base64.b64encode(data).decode()})

    def run(self, seconds):
        end = self.clock() + seconds
        self.last_look = self.clock()
        beat = self.clock()
        while self.clock() < end and self.kept < MAX_FRAMES and not self.stopped():
            self.look()
            if self.clock() - beat >= BEAT:    # the counts so far: all the Mac side has after a Ctrl-C
                beat = self.clock()
                self.emit({'left': max(0, int(end - beat)), 'kept': self.kept, 'dropped': self.dropped})
            self.sleep(STEP)
        self.restart('changing')
        self.emit({'done': True, 'kept': self.kept, 'dropped': self.dropped})


def main(argv):
    code, seconds = argv[0], int(argv[1])
    if not (len(code) == 3 and code[0] == 'Z' and code[1:].isdigit() and code.isascii()) or not 1 <= seconds <= MAX_SECONDS:
        raise ValueError('arguments')
    sys.dont_write_bytecode = True
    sys.path.insert(0, '/opt/wxscreen')
    signal.alarm(seconds + 60)     # whatever happens, this process ends (the default action of SIGALRM)
    os.nice(10)                    # the driver goes first
    import config
    from calibration import CALIBRATION
    from ocr import load_engine
    from xbackend import XdotoolBackend
    cfg = config.load('/etc/wxscreen.json')
    out = sys.stdout

    def emit(row):
        out.write('@@wxcap@@' + json.dumps(row) + '\n')
        out.flush()
    backend = ReadOnly(XdotoolBackend(cfg['display'], cfg['fb_path']))
    capture = Capture(code, backend, load_engine(cfg['ocr_engine']), CALIBRATION, emit, stopped=input_closed)
    emit({'ready': True, 'seconds': seconds})
    capture.run(seconds)


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Exception as e:         # the type only: never a value that may hold text
        try:
            print('@@wxcap@@' + json.dumps({'error': type(e).__name__}), flush=True)
        except Exception:
            pass
        os._exit(1)
