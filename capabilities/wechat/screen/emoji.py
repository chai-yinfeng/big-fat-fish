"""Small emoji inside a text bubble ([微笑] and the like).

WeChat draws them as little pictures among the characters, so OCR cannot
read them. In a text bubble, a compact, roughly square, colourful patch that
is neither bubble colour nor gray ink is an emoji. Each one is matched
against templates (emoji/<名称>.npy): the best match within the distance
limit becomes "[名称]"; one that matches nothing becomes the placeholder
"[表情]". The text around it is read piecewise, row by row, between the
emoji, so the result keeps their places.

Templates are (H, W, 3) uint8 RGB arrays saved with numpy (np.save), cropped
from real screens with the same detector (find_emoji) so crop and template
line up; the directory is empty until phase 1 captures them. Thresholds:
calibration 'emoji' (待第 1 阶段实测标定).
"""

import os
import re
import unicodedata

import numpy as np

import frame as fr

PLACEHOLDER = '[表情]'
TOKEN = re.compile(r'\[[^\[\]]{1,8}\]')
WILD = '\ufffc'
DEFAULT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'emoji')


def wildcard(text):
    """The text (NFKC) with every [名称] token replaced by one wildcard
    character, so '[微笑]', '[表情]' and an emoji the templates do not know
    all compare equal, while the count and place of the emoji and the rest
    of the text still count."""
    return TOKEN.sub(WILD, unicodedata.normalize('NFKC', text or ''))


def _saturation(img):
    i = img.astype(np.int16)
    return i.max(axis=2) - i.min(axis=2)


class Templates:
    def __init__(self, items=()):
        self.items = [(name, np.asarray(arr, dtype=np.uint8)) for name, arr in items]

    @classmethod
    def load(cls, directory=None):
        directory = directory or DEFAULT_DIR
        items = []
        if os.path.isdir(directory):
            for fn in sorted(os.listdir(directory)):
                if not fn.endswith('.npy'):
                    continue
                name = unicodedata.normalize('NFC', fn[:-4])
                if not name or len(name) > 8 or any(c in name for c in '[]'):
                    raise ValueError('bad emoji template name')
                arr = np.load(os.path.join(directory, fn), allow_pickle=False)
                if arr.ndim != 3 or arr.shape[2] != 3 or arr.dtype != np.uint8:
                    raise ValueError('emoji template must be an (H, W, 3) uint8 array')
                items.append((name, arr))
        return cls(items)

    def match(self, patch, ec):
        """'[名称]' for the best template within ec['max_diff'] and clearly
        ahead of the next best (ec['min_margin']); else the placeholder."""
        scores = []
        for name, tpl in self.items:
            th, tw = tpl.shape[:2]
            h, w = patch.shape[:2]
            if not h or not w:
                continue
            ys = (np.arange(th) * h // th).clip(0, h - 1)
            xs = (np.arange(tw) * w // tw).clip(0, w - 1)
            scaled = patch[ys][:, xs]          # nearest neighbour to the template's size
            diff = np.abs(scaled.astype(np.int16) - tpl.astype(np.int16)).mean() / 255.0
            scores.append((diff, name))
        scores.sort()
        if not scores or scores[0][0] > ec['max_diff']:
            return PLACEHOLDER
        if len(scores) > 1 and scores[1][0] - scores[0][0] < ec['min_margin']:
            return PLACEHOLDER
        return '[%s]' % scores[0][1]


def _merge(boxes, gap):
    boxes = [list(b) for b in boxes]
    merged = True
    while merged:
        merged = False
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, b = boxes[i], boxes[j]
                if (a[0] - gap <= b[2] and b[0] - gap <= a[2]
                        and a[1] - gap <= b[3] and b[1] - gap <= a[3]):
                    boxes[i] = [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
                    del boxes[j]
                    merged = True
                    break
            if merged:
                break
    return [tuple(b) for b in boxes]


def find_emoji(img, box, bubble_colour, cal):
    """Full-frame boxes of the emoji inside a bubble's text box, in reading
    order (top to bottom, left to right)."""
    ec, bc = cal['emoji'], cal['bubbles']
    region = fr.crop(img, box)
    if region.size == 0:
        return []
    colourful = (~fr.near(region, bubble_colour, bc['color_tolerance'])
                 & (_saturation(region) > bc['gray_max_saturation']))
    if not colourful.any():
        return []
    parts = [c[:4] for c in fr.components(colourful)]
    out = []
    for x0, y0, x1, y1 in _merge(parts, ec['merge_gap']):
        w, h = x1 - x0, y1 - y0
        if not (ec['min_side'] <= w <= ec['max_side'] and ec['min_side'] <= h <= ec['max_side']):
            continue
        if not ec['min_aspect'] <= w / float(h) <= ec['max_aspect']:
            continue
        if colourful[y0:y1, x0:x1].mean() < ec['min_fill']:
            continue
        out.append((box[0] + x0, box[1] + y0, box[0] + x1, box[1] + y1))
    out.sort(key=lambda b: (b[1], b[0]))
    return out


def _wide(ch):
    return unicodedata.east_asian_width(ch) in ('W', 'F')


def read_text(img, box, bubble_colour, emojis, ocr, templates, cal):
    """Text of a bubble with emoji at the given boxes: each ink row is cut
    at its emoji, the pieces between are OCR'd, the emoji are matched.
    Returns (text, confidence): the lowest confidence of the OCR'd pieces
    (1.0 when only emoji were there)."""
    ec, bc = cal['emoji'], cal['bubbles']
    region = fr.crop(img, box)
    ink = ~fr.near(region, bubble_colour, bc['color_tolerance'])
    rows = []
    start = None
    for y, v in enumerate(ink.any(axis=1).tolist() + [False]):
        if v and start is None:
            start = y
        elif not v and start is not None:
            if rows and start - rows[-1][1] < ec['row_gap']:
                rows[-1] = (rows[-1][0], y)
            else:
                rows.append((start, y))
            start = None
    confs = []
    lines = []
    for r0, r1 in rows:
        y0, y1 = box[1] + r0, box[1] + r1
        here = [e for e in emojis if y0 <= (e[1] + e[3]) / 2.0 < y1]
        here.sort(key=lambda e: e[0])
        line = ''
        x = box[0]
        for e in here + [None]:
            x_end = e[0] if e else box[2]
            if x_end > x and ink[r0:r1, x - box[0]:x_end - box[0]].any():
                res = ocr.read(img, (x, y0, x_end, y1))
                line += res.text.strip()
                if res.text.strip():
                    confs.append(res.confidence)
            if e:
                line += templates.match(fr.crop(img, e), ec)
                x = e[2]
        if line:
            lines.append(line)
    text = ''
    for line in lines:
        if text and not (_wide(text[-1]) or _wide(line[0])):
            text += ' '
        text += line
    return text, (min(confs) if confs else 1.0)
