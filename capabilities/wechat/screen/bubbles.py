"""Chat-area segmentation (plan §2.2 step 6).

The chat area is split into horizontal blocks separated by background rows
(the avatar columns are ignored). Each block is classified by colour and
position:
  green bubble               -> right, text (or voice by its "N″" text)
  white bubble               -> left text; a white box of card width with a
                                colourful thumbnail on its right -> card
  no bubble colour, gray,
  centred                    -> center system line (time / recall / other)
  no bubble colour, colourful -> image (fills its box) or sticker (small,
                                square-ish, transparent corners)
A block cut by the top edge of the chat area is partial and dropped.
Thresholds: calibration 'bubbles' (待第 1 阶段实测标定).
"""

import re
from dataclasses import dataclass

import numpy as np

import emoji
import frame as fr
from badges import red_mask

LEFT, RIGHT, CENTER = 'left', 'right', 'center'


@dataclass(frozen=True)
class Block:
    side: str
    kind: str        # text | card | image | sticker | system | unknown
    box: tuple       # full-frame (x0, y0, x1, y1)


@dataclass(frozen=True)
class Item:
    side: str
    kind: str        # text | voice | card | image | sticker | recall | system | unknown
    box: tuple
    text: str = ''
    conf: object = None
    voice_seconds: object = None


def _saturation(img):
    i = img.astype(np.int16)
    return i.max(axis=2) - i.min(axis=2)


def _bands(rows, gap):
    """Runs of True in a 1-D bool array, merging runs separated by < gap."""
    out = []
    start = None
    last = None
    for i, v in enumerate(rows.tolist()):
        if v:
            if start is None:
                start = i
            elif i - last - 1 >= gap:
                out.append((start, last + 1))
                start = i
            last = i
    if start is not None:
        out.append((start, last + 1))
    return out


def segment(img, cal):
    bc = cal['bubbles']
    cx0, cy0, cx1, cy1 = cal['regions']['chat']
    region = fr.crop(img, (cx0, cy0, cx1, cy1))
    fg = ~fr.near(region, bc['background'], bc['bg_tolerance'])
    for a0, a1 in (bc['avatar_left'], bc['avatar_right']):
        fg[:, max(0, a0 - cx0):max(0, a1 - cx0)] = False
    blocks = []
    for r0, r1 in _bands(fg.any(axis=1), bc['band_gap']):
        if r1 - r0 < bc['min_block_h'] or r0 == 0:
            continue    # too thin, or cut by the top edge (partial)
        band, fgband = region[r0:r1], fg[r0:r1]
        block = _bubble(band, fgband, cx0, cy0 + r0, cal)
        if block is None:
            cols = np.nonzero(fgband.any(axis=0))[0]
            x0, x1 = int(cols[0]), int(cols[-1]) + 1
            box = (cx0 + x0, cy0 + r0, cx0 + x1, cy0 + r1)
            block = _non_bubble(band[:, x0:x1], fgband[:, x0:x1], box, cal)
        blocks.append(block)
    return blocks


def _side(box, bc):
    touch_left = box[0] <= bc['content_left'] + bc['side_slack']
    touch_right = box[2] >= bc['content_right'] - bc['side_slack']
    if touch_left and not touch_right:
        return LEFT
    if touch_right and not touch_left:
        return RIGHT
    return CENTER


def _bubble(band, fgband, x_off, y_off, cal):
    """A green or white bubble in this band, boxed by its own colour so a
    send marker beside it is not part of the box. None if there is none."""
    bc = cal['bubbles']
    for name in ('green', 'white'):
        m = fr.near(band, bc[name], bc['color_tolerance']) & fgband
        if not m.any():
            continue
        ys, xs = np.nonzero(m.any(axis=1))[0], np.nonzero(m.any(axis=0))[0]
        y0, y1, x0, x1 = int(ys[0]), int(ys[-1]) + 1, int(xs[0]), int(xs[-1]) + 1
        if m[y0:y1, x0:x1].mean() < bc['bubble_min_fraction']:
            continue
        box = (x_off + x0, y_off + y0, x_off + x1, y_off + y1)
        if name == 'green':
            return Block(RIGHT, 'text', box)
        w, h = x1 - x0, y1 - y0
        if bc['card_min_w'] <= w <= bc['card_max_w'] and h >= bc['card_min_h']:
            thumb = band[y0:y1, x0 + int(w * 0.65):x1]
            colourful = (_saturation(thumb) > bc['gray_max_saturation']).mean()
            if colourful >= bc['card_thumb_min_fraction']:
                return Block(_side(box, bc), 'card', box)
        return Block(_side(box, bc), 'text', box)
    return None


def _non_bubble(blk, fgb, box, cal):
    bc = cal['bubbles']
    cx0, _, cx1, _ = cal['regions']['chat']
    w, h = box[2] - box[0], box[3] - box[1]
    side = _side(box, bc)
    sat = _saturation(blk)
    colourful = (fgb & (sat > bc['gray_max_saturation'])).sum() / float(max(fgb.sum(), 1))
    if colourful < 0.1:
        centre = (box[0] + box[2]) / 2.0
        if abs(centre - (cx0 + cx1) / 2.0) <= bc['center_tolerance'] and w <= bc['center_max_w']:
            return Block(CENTER, 'system', box)
        return Block(side, 'unknown', box)
    if fgb.mean() >= bc['image_min_fill']:
        return Block(side, 'image', box)
    aspect = w / float(h)
    if (max(w, h) <= bc['sticker_max_side']
            and bc['sticker_min_aspect'] <= aspect <= bc['sticker_max_aspect']):
        return Block(side, 'sticker', box)
    return Block(side, 'unknown', box)


_VOICE = re.compile(r'^(\d{1,2})\s*(?:″|"|”|\'\')$')
_TIME = re.compile(r'^(?:\d{1,2}:\d{2}|刚刚|昨天.*|前天.*|星期.*|周.*|\d{4}年.*|\d{1,2}月\d{1,2}日.*|\d{4}/\d{1,2}/\d{1,2}.*)$')
_RECALL = '撤回了一条消息'


def inner(box, pad):
    return (box[0] + pad, box[1] + pad, box[2] - pad, box[3] - pad)


def read_items(img, ocr, cal, templates=None):
    """Visible messages, oldest first. Time separators are not messages and
    are left out. Small emoji in a text bubble become [名称] or [表情]
    (emoji.py; templates None means none are known). Raises OcrUnavailable
    when no engine is configured."""
    bc = cal['bubbles']
    pad = bc['text_pad']
    templates = templates if templates is not None else emoji.Templates()
    items = []
    for b in segment(img, cal):
        if b.kind == 'text':
            box = inner(b.box, pad)
            colour = bc['green'] if b.side == RIGHT else bc['white']
            found = emoji.find_emoji(img, box, colour, cal)
            if found:
                text, conf = emoji.read_text(img, box, colour, found, ocr, templates, cal)
                items.append(Item(b.side, 'text', b.box, text, conf))
                continue
            res = ocr.read(img, box)
            text = res.text.strip()
            m = _VOICE.match(text)
            if m:
                items.append(Item(b.side, 'voice', b.box, '', res.confidence, int(m.group(1))))
            else:
                items.append(Item(b.side, 'text', b.box, text, res.confidence))
        elif b.kind == 'system':
            res = ocr.read(img, b.box)
            text = res.text.strip()
            if _TIME.match(text):
                continue
            kind = 'recall' if _RECALL in text else 'system'
            items.append(Item(CENTER, kind, b.box, text, res.confidence))
        else:
            items.append(Item(b.side, b.kind, b.box))
    return items


def send_marker(img, box, cal):
    """What sits just left of our (right-side) bubble: 'error' (red
    exclamation), 'spinner' (still sending) or 'none'."""
    mc, bc = cal['marker'], cal['bubbles']
    x1 = box[0] - mc['gap']
    zone = fr.crop(img, (max(0, x1 - mc['width']), box[1], max(0, x1), box[3]))
    if zone.size == 0:
        return 'none'
    red = int(red_mask(zone, mc).sum())
    if red >= mc['error_min_px']:
        return 'error'
    other = ~fr.near(zone, bc['background'], bc['bg_tolerance'])
    if int(other.sum()) >= mc['spinner_min_px']:
        return 'spinner'
    return 'none'
