"""Synthetic WeChat screens for tests. Nothing here is a real screenshot or
real chat text: frames are drawn with numpy from calibration.CALIBRATION,
and FakeOcr returns the strings the renderer placed at each box."""

import copy
import hashlib
import math
import os
import re
import struct
import tempfile

import numpy as np

from calibration import CALIBRATION
from health import WindowInfo
from xbackend import XBackend

BG = (245, 245, 245)
POPUP_X, POPUP_Y = 76, 75      # the search popup, measured
LIST_BG = (232, 232, 232)
INK = (40, 40, 40)
GRAY_TEXT = (150, 150, 150)
RED = (250, 81, 81)
QUOTE_BAR = (228, 228, 228)
VOICE_BUTTON = (237, 237, 237)     # 4.1's 转文字 button beside a peer voice
FAILED_INK = (170, 170, 170)     # WeChat's own line under a voice it could not transcribe
AVATAR = (180, 180, 180)


def cal_copy(**timing):
    cal = copy.deepcopy(CALIBRATION)
    cal['timing'].update(timing)
    return cal


def write_xwd(arr, msb=False, bpp=32, pad=0):
    """Encode an (H, W, 3) array as XWD bytes (TrueColor)."""
    h, w = arr.shape[:2]
    bypp = bpp // 8
    bpl = w * bypp + pad
    header_size = 100 + 8   # header plus a window name
    order = '>' if msb else '<'
    head = struct.pack(order + '25I', header_size, 7, 2, 24, w, h, 0,
                       1 if msb else 0, 32, 1 if msb else 0, 32, bpp, bpl, 4,
                       0xFF0000, 0x00FF00, 0x0000FF, 8, 256, 0, w, h, 0, 0, 0)
    a = arr.astype(np.uint32)
    value = (a[:, :, 0] << 16) | (a[:, :, 1] << 8) | a[:, :, 2]
    rows = np.zeros((h, bpl), dtype=np.uint8)
    for i in range(bypp):
        shift = 8 * (bypp - 1 - i) if msb else 8 * i
        rows[:, i:w * bypp:bypp] = (value >> shift) & 0xFF
    return head + b'Xvfb\x00\x00\x00\x00' + rows.tobytes()


def make_key_file(directory, mode=0o600, key=b'k' * 32):
    path = os.path.join(directory, 'hmac.secret')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(key)
    os.chmod(path, mode)
    return path


def _seed(text):
    return int.from_bytes(hashlib.sha256(text.encode('utf-8')).digest()[:4], 'big')


def fill(img, box, color):
    x0, y0, x1, y1 = box
    img[max(0, y0):max(0, y1), max(0, x0):max(0, x1)] = color


def disc(img, cx, cy, r, color, ring=0):
    h, w = img.shape[:2]
    ys, xs = np.ogrid[:h, :w]
    d = (xs - cx) ** 2 + (ys - cy) ** 2
    m = d <= r * r
    if ring:
        m &= d >= (r - ring) ** 2
    img[m] = color


EMOJI_TOKEN = re.compile(r'\[([^\[\]]{1,8})\]')
EMOJI_PALETTE = [(250, 200, 50), (230, 60, 60), (60, 100, 230), (250, 140, 30), (150, 60, 200)]
EMOJI_SIDE = 20


def emoji_pattern(name):
    """A synthetic 20x20 'emoji' for a name: colourful 4x4 cells."""
    rng = np.random.default_rng(_seed('emoji:' + name))
    cells = rng.integers(0, len(EMOJI_PALETTE), size=(5, 5))
    pal = np.array(EMOJI_PALETTE, dtype=np.uint8)
    return np.repeat(np.repeat(pal[cells], 4, axis=0), 4, axis=1)


class Msg:
    def __init__(self, side, kind, text='', seconds=None, status='ok', emoji=False, speaker=None, conf=0.97,
                 quote=None, quote_conf=0.95, quote_ink=None, quote_gap=8, transcript=None, card=None):
        self.side, self.kind, self.text, self.seconds, self.status = side, kind, text, seconds, status
        # a left message: the quote drawn under it ("名字：内容"; "名字：[图片]" with a
        # thumbnail), what the OCR reports for it, its ink (default gray), the rows between
        self.quote, self.quote_conf, self.quote_gap = quote, quote_conf, quote_gap
        self.quote_ink = quote_ink
        # a left voice of status 'new': what 转文字 makes of it (None: it never ends), and
        # what hangs under it now: None, 'spinning', 'done' or 'failed' (`fails` times first)
        self.transcript, self.result, self.fails, self.spun = transcript, None, 0, 0
        self.opens = None            # a left card WeChat opens outside itself: the address
        # a left card: {type: link|miniprogram|file, title, description, source, size}
        self.card = card or {'type': 'link', 'title': text or 'card', 'source': 'src'}
        self.conf = conf       # what the OCR reports for this bubble's text
        self.emoji = emoji     # draw [名称] tokens in text as small pictures (one line)
        self.speaker = speaker  # group chats: the nickname line drawn above a left message

    def tokens(self):
        """[(is_emoji, text_or_name)] of an emoji message."""
        out, pos = [], 0
        for m in EMOJI_TOKEN.finditer(self.text):
            if m.start() > pos:
                out.append((False, self.text[pos:m.start()]))
            out.append((True, m.group(1)))
            pos = m.end()
        if pos < len(self.text):
            out.append((False, self.text[pos:]))
        return out


def left(text):
    return Msg('left', 'text', text)


def right(text, status='ok'):
    return Msg('right', 'text', text, status=status)


def with_emoji(side, text):
    return Msg(side, 'text', text, emoji=True)


def said(speaker, text='', kind='text', **kw):
    """A left message in a group, with its sender's nickname above it."""
    return Msg('left', kind, text, speaker=speaker, **kw)


SPEAKER_H = 12
QUOTE_H, QUOTE_PICTURE_H = 19, 41
RESULT_GAP = 4         # a voice and its transcript
CARD_W = 263
CARD_H = {'link': 149, 'miniprogram': 324, 'file': 95}


def system(text):
    return Msg('center', 'system', text)


class FakeWeChat(XBackend):
    """A tiny WeChat: list, title, chat, input; driven by XBackend calls."""

    def __init__(self, cal=CALIBRATION):
        self.cal = cal
        self.chats = {cal['park_title']: []}
        self.order = [cal['park_title']]
        self.unread = {}
        self.current = cal['park_title']
        self.scroll_off = 0
        self.input = ''
        self.clipboard = ''
        self.clipboard_file = None   # the path of a file, as WeChat is offered it
        self.input_file = None       # (name, bytes) waiting in the input box
        self.takes_files = True
        self.shown_name = lambda name: name     # how a card writes a file's name
        self.search = None
        self.select_all = False
        self.alive = True
        self.wins = [WindowInfo(0, 0, 1280, 800)]
        self.moves = []              # move_resize calls: (x, y, w, h)
        self.keys = []               # every key combo pressed, in order
        self.lines = {}              # id(frame) -> [(box, text, conf)] for FakeOcr.lines (the search popup)
        self.mode = 'main'           # main | qr | confirm | banner
        self.send_outcome = 'ok'     # ok | spinner | error | vanish (a file: 'odd' too, a mark nobody has seen)
        self.garble_paste = False
        self.emoji_pictures = False  # draw [名称] in the input box and in our sent bubble as pictures
        self.enter_count = 0
        self.sent_files = []         # [(name, bytes)]
        self.on_enter = None
        self.registry = {}
        self._frames = []
        self.button = None           # (box, message) of the 转文字 button on the last frame
        self.button_clicks = 0
        self.cards = []              # [(box, message)] of the peer's cards on the last frame
        self.pictures = []           # the same of the peer's pictures
        self.picture_clicks = []
        self.on_picture = None
        self.on_copy = None          # called for ctrl+c in a window of its own
        self.copied = ''             # the text/uri-list WeChat put on the clipboard
        self.takes_keys = True       # such a window comes to the front when told to
        self.escape_works = True
        self.card_clicks = []        # the messages whose card was left-clicked
        self.on_card = None          # called with the message then
        self.webs = []               # windows a card opened (open_web), the topmost last
        self.behind = []             # those of them behind the main window
        self.web_clicks = 0
        self.later = None            # [n, fn]: fn is called at the n-th action or look from now on
        self.close_works = True
        self.closed = []             # windows closed
        self.other_chat_clicks = 0   # clicks in the chat area on anything else
        self.button_after_failure = False
        self.spin_captures = 2       # frames a transcript spins for before it is there
        self.speaker_gap = 3         # rows between a nickname line and its message

    # ----- test helpers -----
    def add_chat(self, title, msgs=(), unread=0):
        self.chats[title] = list(msgs)
        if title not in self.order:
            self.order.append(title)
        self.unread[title] = unread

    def incoming(self, title, *msgs):
        self.chats.setdefault(title, []).extend(msgs)
        n = sum(1 for m in msgs if m.side == 'left')   # assumed: only peer messages count
        if title != self.current:
            self.unread[title] = self.unread.get(title, 0) + n
        if title in self.order:
            self.order.remove(title)
        self.order.insert(0, title)

    def file_card(self, name, data):
        n = len(data)
        size = '%dB' % n if n < 1024 else '%.1fK' % (n / 1024) if n < 1024 ** 2 else '%.1fM' % (n / 1024 ** 2)
        return {'type': 'file', 'title': self.shown_name(name), 'size': size}

    # ----- XBackend -----
    def process_alive(self):
        return self.alive

    def windows(self):
        self._step()
        popup = self._popup_layout()
        return list(self.wins) + ([popup[0]] if popup else [])

    def set_clipboard(self, text):
        self.clipboard, self.clipboard_file, self.copied = text, None, ''

    def set_clipboard_file(self, path):
        self.clipboard, self.clipboard_file = '', path

    def click(self, x, y):
        self._step()
        web = self._web()
        if web and web.x <= x < web.x + web.w and web.y <= y < web.y + web.h:
            self.web_clicks += 1
            return
        popup = self._popup_layout()
        if popup:
            win, rows = popup
            self.search = None                   # any click closes the popup
            if win.x <= x < win.x + win.w and win.y <= y < win.y + win.h:
                for (_, y0, _, y1), _, title in rows:
                    if title is not None and y0 <= y < y1:
                        self._open(title)
                return
        lx0, ly0, lx1, ly1 = self.cal['regions']['list']
        ix0, iy0, ix1, iy1 = self.cal['regions']['input']
        if lx0 <= x < lx1 and ly0 <= y < ly1:
            row = (y - self.cal['list']['row_top']) // self.cal['list']['row_height']
            if 0 <= row < len(self.order):
                self._open(self.order[row])
        elif ix0 <= x < ix1 and iy0 <= y < iy1:
            self.search = None
        elif self.button and self.button[0][0] <= x < self.button[0][2] and self.button[0][1] <= y < self.button[0][3]:
            # this voice and every one below it without a transcript
            self.button_clicks += 1
            msgs = self.chats[self.current]
            for m in msgs[msgs.index(self.button[1]):]:
                if m.status == 'new' and m.result in (None, 'failed'):
                    m.result, m.spun = 'spinning', 0
        elif any(b[0] <= x < b[2] and b[1] <= y < b[3] for b, _ in self.cards):
            self.card_clicks.append(next(m for b, m in self.cards if b[0] <= x < b[2] and b[1] <= y < b[3]))
            if self.on_card:
                self.on_card(self.card_clicks[-1])
        elif any(b[0] <= x < b[2] and b[1] <= y < b[3] for b, _ in self.pictures):
            self.picture_clicks.append(next(m for b, m in self.pictures if b[0] <= x < b[2] and b[1] <= y < b[3]))
            if self.on_picture:
                self.on_picture(self.picture_clicks[-1])
        else:
            self.other_chat_clicks += 1

    def key(self, combo):
        self._step()
        self.keys.append(combo)
        if self._web():
            return                   # the window on top has the keys
        if combo == 'Escape':
            self.search = None
        elif combo == 'ctrl+f':
            self.search = ''
        elif combo == 'ctrl+v':
            if self.search is not None:
                self.search = self.clipboard
            elif self.clipboard_file:
                if self.takes_files:
                    with open(self.clipboard_file, 'rb') as f:
                        self.input_file = (os.path.basename(self.clipboard_file), f.read())
            else:
                text = self.clipboard
                if self.garble_paste:
                    text = '乱' * max(1, len(text) // 2)
                self.input += text
        elif combo == 'ctrl+a':
            self.select_all = True
            return
        elif combo == 'Delete':
            if self.select_all:
                self.input, self.input_file = '', None
        elif combo == 'End':
            self.scroll_off = 0
        elif combo == 'Return':
            if self.search is not None:
                self.search = None     # as on 4.1: Enter takes the first suggestion, no chat opens
            elif self.input_file:
                self.enter_count += 1
                (name, data), self.input_file = self.input_file, None
                if self.send_outcome != 'vanish':
                    self.chats[self.current].append(Msg('right', 'card', status=self.send_outcome,
                                                        card=self.file_card(name, data)))
                    self.sent_files.append((name, data))
                if self.on_enter:
                    self.on_enter(self)
            elif self.input:
                self.enter_count += 1
                text, self.input = self.input, ''
                if self.send_outcome != 'vanish':
                    msg = right(text, self.send_outcome)
                    msg.emoji = self.emoji_pictures and bool(EMOJI_TOKEN.search(text))
                    self.chats[self.current].append(msg)
                if self.on_enter:
                    self.on_enter(self)
        self.select_all = False

    def _step(self):
        if self.later:
            self.later[0] -= 1
            if self.later[0] <= 0:
                fn, self.later = self.later[1], None
                fn()

    def open_web(self, win):
        """A window of WeChat's own over the main one: it hides what is under it and takes clicks and keys."""
        self.wins = self.wins + [win]
        self.webs.append(win)

    def _web(self):
        on_top = [w for w in self.webs if w in self.wins and w not in self.behind]
        return on_top[-1] if on_top else None

    def activate(self, win):
        self.behind = [w for w in self.webs if w != win]

    def clipboard_files(self):
        return self.copied

    def key_in(self, win, combo):
        self._step()
        if win.wid not in {w.wid for w in self.wins} or not self.takes_keys:
            return False
        self.keys.append(combo)
        if combo == 'ctrl+c' and self.on_copy:
            self.on_copy()
        elif combo == 'Escape' and self.escape_works:
            self.wins = [w for w in self.wins if w.wid != win.wid]
        return True

    def close_window(self, win):
        if not self.close_works:
            return
        self.closed.append(win)
        self.wins = [w for w in self.wins if w.wid != win.wid]

    def move_resize(self, win, x, y, w, h):
        self.moves.append((x, y, w, h))
        self.wins = [WindowInfo(x, y, w, h, wid=v.wid) if v == win else v for v in self.wins]

    def scroll(self, x, y, direction, clicks):
        self._step()
        if self._web():
            return
        n = len(self.chats.get(self.current, []))
        if direction == 'up':
            self.scroll_off = min(max(0, n - 1), self.scroll_off + clicks)
        else:
            self.scroll_off = max(0, self.scroll_off - clicks)

    def _popup_layout(self):
        """(window, [(row box, text, title or None)]) of the search popup, or
        None while there is none. Like the real one (calibration 'search'):
        a heading, a suggestion row repeating the query, a heading, then one
        result row with an avatar for every chat whose title contains it."""
        if not self.search or self.mode != 'main':
            return None
        sc = self.cal['search']
        x0, y, w = POPUP_X, POPUP_Y, 333
        rows = [((x0, y, x0 + w, y + sc['heading_h']), '搜索网络结果', None)]
        y += sc['heading_h']
        rows.append(((x0, y, x0 + w, y + sc['suggestion_h']), self.search, None))
        y += sc['suggestion_h']
        rows.append(((x0, y, x0 + w, y + sc['heading_h']), '联系人', None))
        y += sc['heading_h']
        for t in self.order + [t for t in self.chats if t not in self.order]:
            if self.search in t:
                rows.append(((x0, y, x0 + w, y + sc['result_h']), t, t))
                y += sc['result_h']
        h = max(sc['popup_min_h'], y - POPUP_Y)
        return WindowInfo(x0, POPUP_Y, w, h), rows

    def _render_popup(self, img, reg):
        popup = self._popup_layout()
        if not popup:
            return
        win, rows = popup
        fill(img, (win.x, win.y, win.x + win.w, win.y + win.h), (250, 250, 250))
        lines = []
        for (x0, y0, x1, y1), text, title in rows:
            dx = 55 if title is not None else 10
            if title is not None:
                fill(img, (x0 + 8, y0 + 15, x0 + 45, y0 + 52), AVATAR)
            box = (x0 + dx, (y0 + y1) // 2 - 8, x0 + dx + 14 * max(1, len(text)), (y0 + y1) // 2 + 8)
            self._text(img, reg, box, text)
            lines.append((box, text, 0.97))
        self.lines[id(img)] = lines

    def _open(self, title):
        self.current = title
        self.unread[title] = 0
        self.scroll_off = 0

    # ----- rendering -----
    def capture(self):
        self._step()
        img = np.zeros((800, 1280, 3), dtype=np.uint8)
        img[:] = BG
        reg = []
        if self.mode in ('qr', 'confirm'):
            self._render_login(img, reg)
        else:
            self._render_main(img, reg)
            self._render_popup(img, reg)
            web = self._web()
            if web:
                fill(img, (web.x, web.y, web.x + web.w, web.y + web.h), (255, 255, 255))
                reg[:] = [r for r in reg if not (web.x <= r[0] < web.x + web.w and web.y <= r[1] < web.y + web.h)]
                # An article's page: blocks that read as a peer's bubble would, were it taken for the chat.
                fill(img, (web.x + 380, web.y + 200, web.x + 420, web.y + 240), (90, 120, 200))
        for m in self.chats.get(self.current, []):
            if m.status == 'auto' and m.result is None:       # 自动转文字 is on: no button, it starts by itself
                m.result = 'spinning'
            elif m.result == 'spinning' and (m.transcript is not None or m.fails):
                m.spun += 1
                if m.spun > self.spin_captures:
                    m.result, m.fails = 'failed' if m.fails else 'done', max(0, m.fails - 1)
        self.registry[id(img)] = reg
        self._frames.append(img)
        if len(self._frames) > 16:
            old = self._frames.pop(0)
            self.registry.pop(id(old), None)
            self.lines.pop(id(old), None)
        return img

    def _text(self, img, reg, box, text, color=INK, conf=0.97):
        """Draw text-like bars that depend on the text, and register it."""
        x0, y0, x1, y1 = box
        rng = np.random.default_rng(_seed(text))
        x = x0
        while x < x1 - 2:
            seg = int(rng.integers(3, 12))
            fill(img, (x, y0, min(x1, x + seg), y1), color)
            x += seg + int(rng.integers(2, 5))
        reg.append(((x0 + x1) / 2.0, (y0 + y1) / 2.0, text, conf))

    def _render_login(self, img, reg):
        win = self.wins[0]
        box = (win.x, win.y, win.x + win.w, win.y + win.h)
        fill(img, box, (255, 255, 255))
        if self.mode == 'qr':
            rng = np.random.default_rng(7)
            cells = rng.integers(0, 2, size=(25, 25))
            qx, qy = win.x + 40, win.y + 60
            for i in range(25):
                for j in range(25):
                    if cells[i, j]:
                        fill(img, (qx + j * 8, qy + i * 8, qx + j * 8 + 8, qy + i * 8 + 8), (0, 0, 0))
        else:
            fill(img, (win.x + 40, win.y + 260, win.x + 240, win.y + 300), self.cal['login']['confirm_green'])

    def _render_main(self, img, reg):
        cal = self.cal
        fill(img, cal['regions']['nav'], cal['nav']['color'])
        fill(img, cal['regions']['list'], LIST_BG)
        if self.mode == 'banner':
            fill(img, cal['regions']['banner'], cal['banner']['color'])
        lc = cal['list']
        for i, title in enumerate(self.order):
            top = lc['row_top'] + i * lc['row_height']
            if top + lc['row_height'] > cal['regions']['list'][3]:
                break
            ax0, ay0, ax1, ay1 = lc['avatar']
            fill(img, (ax0, top + ay0, ax1, top + ay1), AVATAR)
            self._text(img, reg, (130, top + 18, 230, top + 30), title)
            n = self.unread.get(title, 0)
            if n:
                disc(img, 118, top + 14, 9, RED)
                reg.append((118.0, top + 14.0, str(n) if n < 100 else '99+', 0.99))
        tx0, ty0, tx1, ty1 = cal['regions']['title_text']
        self._text(img, reg, (tx0, ty0 + 12, tx0 + 16 * max(1, len(self.current)), ty1 - 12), self.current)
        self._render_chat(img, reg)
        ix0, iy0, ix1, iy1 = cal['regions']['input']
        fill(img, (ix0, iy0, ix1, iy1), cal['input']['color'])
        if self.input:
            x0, y0, _, _ = cal['regions']['input_text']
            if self.emoji_pictures and EMOJI_TOKEN.search(self.input):
                x = x0 + 4
                for is_emoji, t in Msg('right', 'text', self.input).tokens():
                    if is_emoji:
                        img[y0 + 4:y0 + 4 + EMOJI_SIDE, x + 2:x + 2 + EMOJI_SIDE] = emoji_pattern(t)
                        x += EMOJI_SIDE + 4
                    else:
                        self._text(img, reg, (x, y0 + 8, x + 14 * len(t), y0 + 20), t)
                        x += 14 * len(t)
            else:
                self._text(img, reg, (x0 + 4, y0 + 8, x0 + 4 + 14 * min(60, len(self.input)), y0 + 20), self.input)
        if self.input_file:          # as measured on 4.1 (calibration 'chip')
            x0, y0 = cal['regions']['input_text'][0] + 8, cal['regions']['input_text'][1] + 7
            card = self.file_card(*self.input_file)
            fill(img, (x0, y0, x0 + 236, y0 + 63), cal['bubbles']['white'])
            self._file_lines(img, reg, card, x0 + 11, y0 + 11, y0 + 36, card['size'])
            self._file_icon(img, x0 + 188, y0 + 10, 42, card['title'])
            fill(img, (x0 + 237, y0 - 2, x0 + 240, y0 + 65), cal['input']['caret'])

    def _render_chat(self, img, reg):
        cal, bc = self.cal, self.cal['bubbles']
        cx0, cy0, cx1, cy1 = cal['regions']['chat']
        msgs = self.chats.get(self.current, [])
        msgs = msgs[:len(msgs) - self.scroll_off] if self.scroll_off else msgs
        chat = np.zeros((cy1 - cy0, cx1 - cx0, 3), dtype=np.uint8)
        chat[:] = bc['background']
        sub_reg = []
        y = chat.shape[0] - 10
        centre = (cx1 - cx0) // 2
        self.button, offered, self.cards, self.pictures = None, [], [], []
        for m in reversed(msgs):
            h, w = self._size(m)
            extra = SPEAKER_H + self.speaker_gap if (m.speaker and m.side == 'left') else 0
            quote_h = QUOTE_PICTURE_H if (m.quote or '').endswith('[图片]') else QUOTE_H
            qextra = quote_h + m.quote_gap if (m.quote and m.side == 'left') else 0
            if m.result:
                qextra = RESULT_GAP + self._result_size(m)[0]
            y0 = y - h - extra - qextra
            if m.side == 'left':
                x0 = bc['content_left'] - cx0 + (cal['picture']['dx'] if m.kind == 'image' else 0)
                fill(chat, (bc['avatar_left'][0] - cx0, y0, bc['avatar_left'][1] - cx0, y0 + 36), AVATAR)
            elif m.side == 'right':
                x0 = bc['content_right'] - cx0 - w
                fill(chat, (bc['avatar_right'][0] - cx0, y0, bc['avatar_right'][1] - cx0, y0 + 36), AVATAR)
            else:
                x0 = centre - w // 2
            if y0 < 0:   # cut by the top edge: draw the visible stub only
                fill(chat, (x0, 0, x0 + w, y0 + extra + h + qextra), bc['white'] if m.side == 'left' else (200, 120, 60))
                break
            if extra:
                self._text(chat, sub_reg, (x0, y0, x0 + 12 * len(m.speaker), y0 + SPEAKER_H),
                           m.speaker, GRAY_TEXT)
            self._draw_msg(chat, sub_reg, m, x0, y0 + extra, w, h)
            if m.kind == 'card' and m.side == 'left':
                self.cards.append(((x0 + cx0, y0 + extra + cy0, x0 + w + cx0, y0 + extra + h + cy0), m))
            if m.kind == 'image' and m.side == 'left':
                self.pictures.append(((x0 + cx0, y0 + extra + cy0, x0 + w + cx0, y0 + extra + h + cy0), m))
            if m.kind == 'voice' and m.status == 'new' and (m.result is None or m.result == 'failed' and self.button_after_failure):
                offered.append((m, x0 + w, y0 + extra, h))
            if m.result:
                self._draw_result(chat, sub_reg, m, x0 + 1, y0 + extra + h + RESULT_GAP)
            elif qextra:
                qy = y0 + extra + h + m.quote_gap
                fill(chat, (x0, qy, x0 + 2, qy + quote_h), QUOTE_BAR)
                name = m.quote[:-len('[图片]')] if quote_h > QUOTE_H else m.quote
                qw = min(400, 12 * len(name))
                if name:
                    self._text(chat, sub_reg, (x0 + 12, qy + 4, x0 + 12 + qw, qy + 15), name,
                               m.quote_ink or GRAY_TEXT, m.quote_conf)
                if quote_h > QUOTE_H:
                    self._noise(chat, (x0 + 29 + qw, qy, x0 + 52 + qw, qy + quote_h), m.quote)
            y = y0 - 14
            if y < 0:
                break
        if offered:      # the button stands beside the topmost voice without a transcript only
            m, x, y, h = offered[-1]
            box = (x + 25, y + 8, x + 79, y + h - 8)
            self._draw_button(chat, sub_reg, box)
            self.button = ((box[0] + cx0, box[1] + cy0, box[2] + cx0, box[3] + cy0), m)
        img[cy0:cy1, cx0:cx1] = chat
        for cx, cy, text, conf in sub_reg:
            if 0 <= cy < chat.shape[0]:
                reg.append((cx + cx0, cy + cy0, text, conf))

    def _size(self, m):
        if m.kind == 'text' and m.emoji:
            w = sum(EMOJI_SIDE + 4 if e else 14 * len(t) for e, t in m.tokens())
            return 36, (30 if m.side == 'left' else 24) + w
        if m.kind in ('text', 'voice'):
            text = m.text if m.kind == 'text' else '%d″' % m.seconds
            lines = max(1, math.ceil(len(text) / 18))
            w = 40 + 14 * min(len(text), 18) if m.kind == 'text' else 80 + 4 * m.seconds
            return 16 + 20 * lines, w
        if m.kind == 'system':
            return 16, 12 * len(m.text) + 8
        if m.kind == 'image':
            return 90, 120
        if m.kind == 'sticker':
            return 100, 100
        if m.kind == 'card':
            return CARD_H[m.card['type']] - (24 if m.status == 'uploading' else 0), CARD_W
        raise ValueError(m.kind)

    def _result_size(self, m):
        if m.result == 'spinning':
            return 37, 60
        if m.result == 'failed':
            return 37, 140
        lines = max(1, math.ceil(len(m.transcript) / 18))
        return 16 + 20 * lines, 24 + 14 * min(18, len(m.transcript))

    def _draw_result(self, chat, reg, m, x0, y0):
        """The bubble under a voice: a ring, then the text; no avatar."""
        h, w = self._result_size(m)
        fill(chat, (x0, y0, x0 + w, y0 + h), self.cal['bubbles']['white'])
        if m.result == 'spinning':
            disc(chat, x0 + 21 + m.spun % 2, y0 + 18, 9, GRAY_TEXT, ring=3)
            reg.append((x0 + 21, y0 + 18, 'O', 0.9))
            return
        if m.result == 'failed':
            disc(chat, x0 + 21, y0 + 18, 8, FAILED_INK, ring=2)
            reg.append((x0 + 21, y0 + 18, 'i', 0.9))
            self._text(chat, reg, (x0 + 36, y0 + 13, x0 + 122, y0 + 24), '语音未能转换', FAILED_INK, conf=0.95)
            return
        for i in range(0, len(m.transcript), 18):
            part = m.transcript[i:i + 18]
            y = y0 + 10 + 20 * (i // 18)
            self._text(chat, reg, (x0 + 12, y, x0 + 12 + 14 * len(part), y + 8), part, conf=m.conf)

    def _draw_button(self, chat, reg, box):
        fill(chat, box, VOICE_BUTTON)
        reg.append(((box[0] + box[2]) / 2.0, (box[1] + box[3]) / 2.0, '转文字', 1.0))

    def _noise(self, chat, box, seed):
        """A colourful picture with rounded corners."""
        x0, y0, x1, y1 = box
        rng = np.random.default_rng(_seed(seed))
        cells = rng.integers(0, 200, size=((y1 - y0) // 10 + 1, (x1 - x0) // 10 + 1, 3)).astype(np.uint8)
        px = np.repeat(np.repeat(cells, 10, axis=0), 10, axis=1)[:y1 - y0, :x1 - x0]
        px[:, :, 0] = 200
        chat[y0:y1, x0:x1] = px
        for y in (y0, y1 - 1):
            for x in (x0, x1 - 1):
                chat[y, x] = self.cal['bubbles']['background']

    def _draw_card(self, chat, reg, m, x0, y0, w, h):
        """A card as measured on 4.1 (calibration 'card')."""
        c, bc = m.card, self.cal['bubbles']
        if m.side == 'right':
            return self._draw_own_file(chat, reg, m, x0, y0, w, h)
        fill(chat, (x0, y0, x0 + w, y0 + h), bc['white'])
        self._tip(chat, x0, y0, h)

        def line(dy, text, color, dx=15, max_w=178):
            if text:
                self._text(chat, reg, (x0 + dx, y0 + dy, x0 + dx + min(max_w, 12 * len(text)), y0 + dy + 13),
                           text, color, m.conf)
        if c['type'] == 'file':
            line(17, c['title'], INK)
            state = {'uploading': ' 对方上传中', 'pending': ' 未下载'}.get(m.status, '')
            line(38, c.get('size', '') + state, GRAY_TEXT)
            fill(chat, (x0 + 215, y0 + 15, x0 + 248, y0 + 56), (230, 70, 60))
            if m.status != 'uploading':
                line(75, '微信电脑版', GRAY_TEXT)
        elif c['type'] == 'miniprogram':
            disc(chat, x0 + 24, y0 + 20, 9, (240, 120, 60))
            line(14, c['source'], GRAY_TEXT, 38, 150)
            line(44, c['title'], INK, 15, 230)
            if m.status != 'loading':
                self._noise(chat, (x0 + 15, y0 + 90, x0 + 248, y0 + 285), c['title'])
            line(300, '小程序', GRAY_TEXT)
        else:
            line(16, c['title'], INK, 15, 230)
            line(64, c.get('description'), GRAY_TEXT)
            box = (x0 + 203, y0 + 64, x0 + 253, y0 + 114)
            fill(chat, box, (242, 242, 242))
            if m.status != 'loading':
                self._noise(chat, box, c['title'])
            line(126, c.get('source'), GRAY_TEXT)

    def _draw_own_file(self, chat, reg, m, x0, y0, w, h):
        """A file we sent, as measured on 4.1: the tip at the right; while it goes up 上传中 beside the size and a ring
        with a pause sign in place of the icon's sign."""
        bc = self.cal['bubbles']
        fill(chat, (x0, y0, x0 + w - 6, y0 + h), bc['white'])
        fill(chat, (x0 + w - 6, y0 + 14, x0 + w, y0 + 22), bc['white'])
        up = m.status == 'spinner'
        self._file_lines(chat, reg, m.card, x0 + 11, y0 + 16, y0 + 43, m.card['size'] + ('  上传中' if up else ''))
        self._text(chat, reg, (x0 + 31, y0 + 74, x0 + 93, y0 + 87), '微信电脑版', GRAY_TEXT)
        self._file_icon(chat, x0 + 209, y0 + 15, 41, m.card['title'], up)
        if m.status == 'error':          # not seen: as beside a text
            disc(chat, x0 - self.cal['marker']['gap'] - 16, y0 + h // 2, 10, RED)
        elif m.status == 'odd':          # not seen: something else on the icon
            fill(chat, (x0 + 215, y0 + 25, x0 + 235, y0 + 45), (250, 157, 59))

    def _file_lines(self, img, reg, card, x, name_y, size_y, size):
        self._text(img, reg, (x, name_y, x + min(170, 7 * len(card['title'])), name_y + 14), card['title'])
        self._text(img, reg, (x, size_y, x + 9 * len(size), size_y + 11), size, GRAY_TEXT)

    def _file_icon(self, img, x, y, h, name, up=False):
        color, sign = ((221, 225, 234), (100, 120, 180)) if name.endswith(('txt', 'md')) else ((6, 174, 86), (255, 255, 255))
        fill(img, (x, y, x + 34, y + h), color)
        if up:
            disc(img, x + 17, y + 21, 11, (120, 210, 160), ring=1)
            fill(img, (x + 14, y + 18, x + 16, y + 24), (255, 255, 255))
            fill(img, (x + 18, y + 18, x + 20, y + 24), (255, 255, 255))
        else:
            for row in (20, 26, 32):
                fill(img, (x + 9, y + row, x + 25, y + row + 3), sign)

    def _tip(self, chat, x0, y0, h):
        """The left edge of a peer's bubble as measured: its first 5 columns are page background but for the tip."""
        bc = self.cal['bubbles']
        fill(chat, (x0, y0, x0 + 5, y0 + h), bc['background'])
        for i, rows in enumerate((4, 4, 6, 8, 10)):
            fill(chat, (x0 + i, y0 + 18 - rows // 2, x0 + i + 1, y0 + 18 + rows // 2), bc['white'])

    def _draw_msg(self, chat, reg, m, x0, y0, w, h):
        bc = self.cal['bubbles']
        pad = 18 if m.side == 'left' else 12      # to the first character
        if m.kind == 'text' and m.emoji:
            fill(chat, (x0, y0, x0 + w, y0 + h), bc['green'] if m.side == 'right' else bc['white'])
            if m.side == 'left':
                self._tip(chat, x0, y0, h)
            x = x0 + pad
            for is_emoji, t in m.tokens():
                if is_emoji:
                    chat[y0 + 4:y0 + 4 + EMOJI_SIDE, x + 2:x + 2 + EMOJI_SIDE] = emoji_pattern(t)
                    x += EMOJI_SIDE + 4
                else:
                    self._text(chat, reg, (x, y0 + 10, x + 14 * len(t), y0 + 18), t)
                    x += 14 * len(t)
        elif m.kind == 'voice' and m.side == 'left':
            # 4.1's peer voice: wave icon, "N″", then (unplayed) a red dot and
            # the 转文字 button beside the bubble (other statuses: neither). OCR over
            # the whole bubble reads the icon as characters.
            fill(chat, (x0, y0, x0 + w, y0 + h), bc['white'])
            self._tip(chat, x0, y0, h)
            fill(chat, (x0 + 21, y0 + 10, x0 + 34, y0 + h - 10), (122, 122, 123))
            reg.append((x0 + 27, y0 + h / 2.0, '))', 0.7))
            self._text(chat, [], (x0 + 41, y0 + 12, x0 + 55, y0 + h - 12), '%d″' % m.seconds)
            reg.append((x0 + 48, y0 + h / 2.0, '%d″' % m.seconds, 0.99))
            if m.status == 'unplayed' or m.status == 'new' and m.result is None:
                disc(chat, x0 + w + 14, y0 + h // 2, 3, RED)
            if m.status in ('unplayed', 'played'):
                self._draw_button(chat, reg, (x0 + w + 25, y0 + 8, x0 + w + 79, y0 + h - 8))
        elif m.kind in ('text', 'voice'):
            colour = bc['green'] if m.side == 'right' else bc['white']
            fill(chat, (x0, y0, x0 + w, y0 + h), colour)
            if m.side == 'left':
                self._tip(chat, x0, y0, h)
            text = m.text if m.kind == 'text' else '%d″' % m.seconds
            lines = max(1, math.ceil(len(text) / 18))
            for i in range(lines):
                part = text[i * 18:(i + 1) * 18]
                self._text(chat, [], (x0 + pad, y0 + 10 + 20 * i, x0 + pad + 14 * len(part), y0 + 18 + 20 * i), part)
            reg.append((x0 + w / 2.0, y0 + h / 2.0, text, m.conf))
            if m.side == 'right' and m.status in ('spinner', 'error'):
                mx = x0 - self.cal['marker']['gap'] - 16
                if m.status == 'error':
                    disc(chat, mx, y0 + h // 2, 10, RED)
                else:
                    disc(chat, mx, y0 + h // 2, 10, (130, 130, 130), ring=3)
        elif m.kind == 'system':
            self._text(chat, [], (x0 + 4, y0 + 3, x0 + w - 4, y0 + h - 3), m.text, GRAY_TEXT)
            reg.append((x0 + w / 2.0, y0 + h / 2.0, m.text, 0.95))
        elif m.kind == 'image':
            if m.status == 'loading':        # an empty thin frame with a small gray icon
                fill(chat, (x0, y0, x0 + w, y0 + h), (240, 240, 240))
                fill(chat, (x0 + 1, y0 + 1, x0 + w - 1, y0 + h - 1), bc['background'])
                fill(chat, (x0 + w // 2 - 8, y0 + h // 2 - 6, x0 + w // 2 + 8, y0 + h // 2 + 6), (225, 225, 225))
            else:
                self._noise(chat, (x0, y0, x0 + w, y0 + h), m.text or 'img')
            if m.status in ('flat', 'light'):    # a picture that is nearly the peer's bubble colour
                px = np.full((h - 2, w - 2, 3), 240, dtype=np.uint8)
                if m.status == 'light':
                    px[:] = np.linspace(232, 246, w - 2).astype(np.uint8)[None, :, None]
                    px[20:24, 20:60] = 90
                chat[y0 + 1:y0 + h - 1, x0 + 1:x0 + w - 1] = px
                chat[[y0, y0 + h - 1], x0 + 1:x0 + w - 1] = 240
                chat[y0 + 1:y0 + h - 1, [x0, x0 + w - 1]] = 240
        elif m.kind == 'sticker':
            disc(chat, x0 + w // 2, y0 + h // 2, w // 2, (255, 160, 40))
        elif m.kind == 'card':
            self._draw_card(chat, reg, m, x0, y0, w, h)


class FakeOcr:
    """Returns the registered strings whose centre lies inside the box."""

    def __init__(self, screen, confidence=None):
        self.screen = screen
        self.confidence = confidence
        self.calls = 0

    def read(self, frame, box, scale=1):
        from ocr import OcrResult
        self.calls += 1
        x0, y0, x1, y1 = box
        hits = [(cy, cx, t, c) for cx, cy, t, c in self.screen.registry.get(id(frame), [])
                if x0 <= cx < x1 and y0 <= cy < y1]
        hits.sort()
        if not hits:
            return OcrResult('', 1.0)
        conf = self.confidence if self.confidence is not None else min(h[3] for h in hits)
        return OcrResult(''.join(h[2] for h in hits), conf)

    def lines(self, frame, box):
        """Line by line, for the lines the screen recorded (the search popup)."""
        from ocr import OcrLine
        self.calls += 1
        x0, y0, x1, y1 = box
        out = [OcrLine(b, t, self.confidence if self.confidence is not None else c)
               for b, t, c in self.screen.lines.get(id(frame), [])
               if x0 <= (b[0] + b[2]) / 2 < x1 and y0 <= (b[1] + b[3]) / 2 < y1]
        return sorted(out, key=lambda l: (l.box[1], l.box[0]))


class FakeClock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t

    def sleep(self, d):
        self.t += max(0.0, d)


def temp_dir(test):
    d = tempfile.TemporaryDirectory()
    test.addCleanup(d.cleanup)
    return d.name


class LogBuffer:
    """Collects log records (already sanitised) for assertions."""

    def __init__(self):
        import io
        from log import Log
        self.stream = io.StringIO()
        self.log = Log(self.stream)

    def records(self):
        import json
        return [json.loads(line) for line in self.stream.getvalue().splitlines()]

    def evts(self, name):
        return [r for r in self.records() if r.get('evt') == name]


def make_config(tmp, state_dir=None):
    import config
    cfg = dict(config.DEFAULTS)
    cfg.update(state_dir=state_dir or os.path.join(tmp, 'state'),
               shot_dir=os.path.join(tmp, 'shots'),
               hmac_key_path=make_key_file(tmp),
               socket_path=os.path.join(tmp, 's.sock'),
               files_root=os.path.join(tmp, 'xwechat_files'),
               link_dir=os.path.join(tmp, 'links'),
               out_dir=os.path.join(tmp, 'out'))
    return cfg


def make_driver(test, screen=None, cal=None, state_dir=None, ocr=None):
    from loop import Driver
    cal = cal or cal_copy()
    screen = screen or FakeWeChat(cal)
    cfg = make_config(temp_dir(test), state_dir)
    clock = FakeClock()
    logs = LogBuffer()
    driver = Driver(cfg, screen, ocr or FakeOcr(screen), cal, logs.log,
                    clock=clock, mono=clock, sleep=clock.sleep,
                    tmpfs_check=lambda p: True)
    return driver, screen, clock, logs
