"""What WeChat shows of a file being sent: its card in the input box, then its
card at the right of the chat. Measured offline on the real client's pictures
(2026-12-28, 4.1.13.29; one txt and one xlsx pasted, the xlsx sent): calibration
'chip' and 'card'.

Nothing here guesses. A card that is not surely this file, not surely new, or
that shows anything else than a file that has gone out is not "clean", and a
send that never sees a clean card stays unknown (sender.py). What a file that
could not be sent looks like has not been seen: it is one of those.
"""

import re

import numpy as np

import bubbles
import frame as fr
from files import MIN_SIMILARITY, name_match, size_range

SLACK = 2                           # px: what was there moves up by 154 or 155, a box is a row higher or lower
_SIZE = re.compile(r'^(\d+(?:\.\d+)?)\s*([BKMG])B?$', re.I)
_DOTS = re.compile(r'\.{2,}|[…‥⋯]+')     # a name WeChat shortened, however the dots were read


def shown_size(text):
    """'1.5K' of a line that says the size and nothing else, or None."""
    m = _SIZE.match((text or '').strip())
    return m.group(1) + m.group(2).upper() if m else None


def fits(file, title, size):
    """Could this name and size, as read on a card, be this file's?"""
    around = size_range(size)
    return bool(title and around and around[0] <= len(file) <= around[1]
                and name_match(_DOTS.sub('...', title), file.name) >= MIN_SIMILARITY)


class FileLook:
    def __init__(self, ocr, cal):
        self.ocr, self.cal = ocr, cal

    # ---------- the input box ----------

    def _ink(self, img):
        """What is in the input box besides the caret."""
        box = fr.crop(img, self.cal['regions']['input_text'])
        return ~(fr.near(box, self.cal['input']['color'], self.cal['bubbles']['bg_tolerance'])
                 | fr.near(box, self.cal['input']['caret'], 2))

    def empty(self, img):
        return not self._ink(img).any()

    def _chip(self, img):
        """The box of the one card that is all there is in the input box, or None."""
        ch, bc = self.cal['chip'], self.cal['bubbles']
        ink = self._ink(img)
        if not ink.any():
            return None
        ys, xs = np.nonzero(ink.any(axis=1))[0], np.nonzero(ink.any(axis=0))[0]
        rx, ry = self.cal['regions']['input_text'][:2]
        x0, y0, x1, y1 = rx + int(xs[0]), ry + int(ys[0]), rx + int(xs[-1]) + 1, ry + int(ys[-1]) + 1
        if (abs(x1 - x0 - ch['w']) > ch['w_slack'] or not ch['h'][0] <= y1 - y0 <= ch['h'][1]
                or fr.near(img[y0:y1, x0:x1], bc['white'], 1).mean() < ch['min_fill']):
            return None
        return x0, y0, x1, y1

    def pasted(self, img, file):
        """Whether exactly this file, and nothing else, waits in the input box."""
        box = self._chip(img)
        return box is not None and fits(file, *self._read(img, box, self.cal['chip']['text_dx'], 0))

    def _read(self, img, box, text_dx, more):
        """(name, size) on a file's card whose lines are a black name, a gray
        size and at most `more` gray lines; the size is None when anything
        stands beside it (上传中) or a line is not as it should be."""
        x0, y0, _, _ = box
        lines = bubbles.card_lines(fr.crop(img, box), self.cal, text_dx)
        name = [l for l in lines if l[2]]
        rest = lines[len(name):]
        if not name or any(l[2] for l in rest) or not 1 <= len(rest) <= 1 + more:
            return None, None

        def read(rows):
            res = self.ocr.read(img, (x0 + text_dx[0], y0 + rows[0][0] - 3, x0 + text_dx[1], y0 + rows[-1][1] + 3), 2)
            return res.text.strip() if res.confidence is not None and res.confidence >= self.cal['chip']['min_conf'] else None
        return read(name), shown_size(read(rest[:1]))

    # ---------- the chat ----------

    def _stays(self, img):
        """[(block, its pixels)] of the blocks that look the same when they are
        only moved: no pictures, stickers or voices."""
        return [(b, fr.crop(img, b.box).tobytes() if b.kind != 'card' else bubbles.title_pixels(img, b, self.cal))
                for b in bubbles.segment(img, self.cal) if b.kind in ('text', 'card', 'system')]

    def _new(self, img, before):
        """The blocks of `img` below everything that was there in the frame
        `before`, or None when that cannot be told. What was there has moved up
        by some rows; the fewest that explain it count, so a card that was
        there before is never taken for a new one."""
        old, now = self._stays(before), self._stays(img)
        blocks = bubbles.segment(img, self.cal)
        cx0, top, cx1, _ = self.cal['regions']['chat']
        if not old:
            bc = self.cal['bubbles']
            chat = fr.crop(before, (cx0, top, bc['avatar_right'][0], self.cal['regions']['chat'][3]))
            return blocks if fr.near(chat, bc['background'], bc['bg_tolerance']).all() else None
        last, look = old[-1]
        bottom = max(b.box[3] for b in bubbles.segment(before, self.cal))

        def same(a, b, up):
            (was, look), (now, seen) = a, b
            return (was.side, was.kind, look) == (now.side, now.kind, seen) and all(
                abs(p - q) <= SLACK for p, q in zip((was.box[0], was.box[1] - up, was.box[2], was.box[3] - up), now.box))
        for up in sorted({last.box[1] - b.box[1] for b, seen in now if seen == look and b.box[1] <= last.box[1] + SLACK}):
            here = [(b, seen) for b, seen in now if (b.box[1] + b.box[3]) / 2 <= bottom - up]
            n = min(len(old), len(here))
            # A block that touches the top edge is cut and not listed.
            gone = [b.box[1] - up for b, _ in old[:-n]] + [b.box[1] for b, _ in here[:-n]] if n else [bottom]
            if all(same(a, b, up) for a, b in zip(old[-n:], here[-n:])) and all(y <= top + 2 * SLACK for y in gone):
                return [b for b in blocks if (b.box[1] + b.box[3]) / 2 > bottom - up]
        return None

    def bubble(self, img, before, file):
        """Of this file's card, new since the frame `before` (the one that
        showed it in the input box): 'clean' when it says that the file has
        gone out, 'waiting' when it is there and does not, None when it is not
        surely there."""
        new = self._new(img, before)
        ours = [i for i, b in enumerate(new or []) if b.side == bubbles.RIGHT]
        if len(ours) != 1 or new[ours[0]].kind != 'card':
            return None
        box = new[ours[0]].box
        cc, bc = self.cal['card'], self.cal['bubbles']
        title, size = self._read(img, box, cc['own_text_dx'], 1)
        if title is None:
            return None
        around = (fr.crop(img, (bc['content_left'], box[1], box[0], box[3])), fr.crop(img, (box[2], box[1], bc['avatar_right'][0], box[3])))
        if (not fits(file, title, size)
                or any(b.side == bubbles.CENTER for b in new[ours[0] + 1:])            # a line of WeChat's own under it
                or not all(fr.near(side, bc['background'], bc['bg_tolerance']).all() for side in around)     # any mark beside it
                or not self._same_icon(before, img, box) or not self.empty(img)):
            return 'waiting'
        return 'clean'

    def _icon(self, img, box, dx):
        """The icon's pixels in a card with this box, without its edge, or None."""
        x0, y0 = box[:2]
        part = img[y0:box[3], x0 + dx[0]:x0 + dx[1]]
        ink = ~fr.near(part, self.cal['bubbles']['white'], self.cal['bubbles']['color_tolerance'])
        if not ink.any():
            return None
        ys, xs = np.nonzero(ink.any(axis=1))[0], np.nonzero(ink.any(axis=0))[0]
        return _soft(part[ys[0]:ys[-1] + 1, xs[0]:xs[-1] + 1])[2:-2, 2:-2]

    def _same_icon(self, before, img, box):
        """The card's icon is the one it had in the input box: while a file
        goes up a ring with a pause sign stands in its place."""
        ch = self.cal['chip']
        chip = self._chip(before)
        a = self._icon(before, chip, ch['icon_dx']) if chip else None
        b = self._icon(img, box, self.cal['card']['own_icon_dx'])
        if a is None or b is None or max(abs(a.shape[0] - b.shape[0]), abs(a.shape[1] - b.shape[1])) > 2:
            return False
        h, w = min(a.shape[0], b.shape[0]), min(a.shape[1], b.shape[1])
        # It is drawn a pixel lower in one than in the other.
        off = [(np.abs(a[i:h - 1 + i, :w] - b[j:h - 1 + j, :w]).max(axis=2) > ch['icon_diff']).sum() for i, j in ((0, 0), (0, 1), (1, 0))]
        return int(min(off)) <= ch['icon_max_px']


def _soft(img):
    """Each pixel averaged with its neighbours: the two icons are not drawn at quite the same size."""
    p = np.pad(img.astype(np.float64), ((1, 1), (1, 1), (0, 0)), mode='edge')
    h, w = img.shape[:2]
    return sum(p[i:h + i, j:w + j] for i in range(3) for j in range(3)) / 9
