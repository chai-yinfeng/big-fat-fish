"""Chat-area segmentation (plan §2.2 step 6).

The chat area is split into horizontal blocks separated by background rows
(the avatar columns are ignored). Each block is classified by colour and
position:
  green bubble               -> right, text (or voice by its "N″" text)
  white bubble               -> left text; a white box of card width with a
                                colourful thumbnail on its right -> card;
                                with something beside it on its right (4.1:
                                the unplayed dot, the 转文字 button) -> voice,
                                never text
  no bubble colour, gray,
  centred                    -> center system line (time / recall / other)
  no bubble colour, colourful -> image (fills its box) or sticker (small,
                                square-ish, transparent corners)
A block cut by the top edge of the chat area is partial and dropped.
A short light-gray box right under a peer's text bubble, left-aligned with
it, with gray text is that message's quote (4.1's reply preview), not a
message of its own: it becomes the block's quote_box.
Thresholds: calibration 'bubbles' and 'quote' (待第 1 阶段实测标定).
"""

import re
import unicodedata
from dataclasses import dataclass, field, replace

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
    speaker_box: object = None   # group chats: the nickname line above it
    quote_box: object = None     # the quote block under a peer's text bubble


@dataclass(frozen=True)
class Item:
    side: str
    kind: str        # text | voice | card | image | sticker | recall | system | unknown
    box: tuple
    text: str = ''
    conf: object = None
    voice_seconds: object = None
    speaker: object = None       # group chats: the nickname OCR read above it, or None
    quote: object = None         # {text, ocrConfidence} of the quote under it, or None
    # a peer's image or sticker: the pixels of its box (in memory only, never
    # compared or hashed; loop.py turns it into a PNG for /media)
    crop: object = field(default=None, compare=False, repr=False)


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


def _speaker_line(band, fgband, x_off, cal):
    """In a group: is this band a sender's nickname line (thin gray text
    starting at the left content edge, no bubble colour)?"""
    bc, gc = cal['bubbles'], cal['group']
    if band.shape[0] > gc['speaker_max_h']:
        return False
    cols = np.nonzero(fgband.any(axis=0))[0]
    if not len(cols) or abs(x_off + int(cols[0]) - bc['content_left']) > bc['side_slack']:
        return False
    px = band[fgband]
    sat = px.astype(np.int16).max(axis=1) - px.astype(np.int16).min(axis=1)
    if (sat > bc['gray_max_saturation']).mean() > 0.1:
        return False
    bubble = (fr.near(band, bc['white'], bc['color_tolerance'])
              | fr.near(band, bc['green'], bc['color_tolerance'])) & fgband
    return bubble.sum() <= 0.05 * fgband.sum()


def _quote_line(band, fgband, x_off, cal):
    """Is this band a quote block: short, starting at the left content
    edge, mostly the quote fill, with gray (not black) ink in it?"""
    bc, qc = cal['bubbles'], cal['quote']
    h = band.shape[0]
    if not qc['min_h'] <= h <= qc['max_h']:
        return False
    cols = np.nonzero(fgband.any(axis=0))[0]
    if not len(cols) or abs(x_off + int(cols[0]) - bc['content_left']) > bc['side_slack']:
        return False
    x0, x1 = int(cols[0]), int(cols[-1]) + 1
    if x_off + x1 >= bc['content_right'] - bc['side_slack']:
        return False
    box, fgb = band[:, x0:x1], fgband[:, x0:x1]
    fill = fr.near(box, qc['background'], qc['tolerance']) & fgb
    if fill.sum() < qc['min_fill'] * fgb.size:
        return False
    ink = fgb & ~fr.near(box, qc['background'], qc['tolerance'])
    if ink.sum() < 4:
        return False
    px = box[ink].astype(np.int16)
    if ((px.max(axis=1) - px.min(axis=1)) > bc['gray_max_saturation']).mean() > 0.1:
        return False
    lum = px[:, 0] * 0.299 + px[:, 1] * 0.587 + px[:, 2] * 0.114
    return float(np.percentile(lum, 10)) >= qc['ink_min_gray']


def segment(img, cal, group=False):
    """Blocks of the chat area, oldest first. In a group chat (group=True) a
    nickname line above a left message is not a block of its own: it becomes
    that block's speaker_box, whether it is joined to the message's band or
    stands apart by a gap (calibration 'group', 待第 1 阶段实测标定)."""
    bc = cal['bubbles']
    cx0, cy0, cx1, cy1 = cal['regions']['chat']
    region = fr.crop(img, (cx0, cy0, cx1, cy1))
    fg = ~fr.near(region, bc['background'], bc['bg_tolerance'])
    for a0, a1 in (bc['avatar_left'], bc['avatar_right']):
        fg[:, max(0, a0 - cx0):max(0, a1 - cx0)] = False
    bands = []
    for r0, r1 in _bands(fg.any(axis=1), bc['band_gap']):
        if group and r0 > 0:
            sub = _bands(fg[r0:r1].any(axis=1), cal['group']['speaker_gap'])
            if len(sub) > 1 and _speaker_line(region[r0 + sub[0][0]:r0 + sub[0][1]],
                                             fg[r0 + sub[0][0]:r0 + sub[0][1]], cx0, cal):
                bands.append((r0 + sub[0][0], r0 + sub[0][1]))
                r0 = r0 + sub[1][0]
        if r0 > 0:
            # a quote close enough under its bubble to share the band
            sub = _bands(fg[r0:r1].any(axis=1), cal['quote']['split_gap'])
            if len(sub) > 1 and _quote_line(region[r0 + sub[-1][0]:r0 + sub[-1][1]],
                                            fg[r0 + sub[-1][0]:r0 + sub[-1][1]], cx0, cal):
                bands.append((r0, r0 + sub[-2][1]))
                r0 = r0 + sub[-1][0]
        bands.append((r0, r1))
    blocks = []
    speaker = None
    cut = None          # bottom row of a block dropped as cut by the top edge
    for r0, r1 in bands:
        band, fgband = region[r0:r1], fg[r0:r1]
        if group and r0 > 0 and _speaker_line(band, fgband, cx0, cal):
            cols = np.nonzero(fgband.any(axis=0))[0]
            speaker = (cx0 + int(cols[0]), cy0 + r0, cx0 + int(cols[-1]) + 1, cy0 + r1)
            continue
        if (cut is not None and 0 <= cy0 + r0 - cut <= cal['quote']['max_gap']
                and _quote_line(band, fgband, cx0, cal)):
            cut = None
            continue    # the quote of a message cut by the top edge: dropped with it
        cut = None
        prev = blocks[-1] if blocks else None
        if (prev is not None and prev.side == LEFT and prev.kind == 'text' and prev.quote_box is None
                and 0 <= cy0 + r0 - prev.box[3] <= cal['quote']['max_gap']
                and _quote_line(band, fgband, cx0, cal)):
            cols = np.nonzero(fgband.any(axis=0))[0]
            quote = (cx0 + int(cols[0]), cy0 + r0, cx0 + int(cols[-1]) + 1, cy0 + r1)
            blocks[-1] = replace(prev, quote_box=quote)
            speaker = None
            continue
        if r1 - r0 < bc['min_block_h'] or r0 == 0:
            speaker = None
            cut = cy0 + r1 if r0 == 0 else None
            continue    # too thin, or cut by the top edge (partial)
        block = _bubble(band, fgband, cx0, cy0 + r0, cal)
        if block is None:
            cols = np.nonzero(fgband.any(axis=0))[0]
            x0, x1 = int(cols[0]), int(cols[-1]) + 1
            box = (cx0 + x0, cy0 + r0, cx0 + x1, cy0 + r1)
            block = _non_bubble(band[:, x0:x1], fgband[:, x0:x1], box, cal)
        if speaker is not None and block.side == LEFT \
                and block.box[1] - speaker[3] <= cal['group']['speaker_max_gap']:
            block = replace(block, speaker_box=speaker)
        speaker = None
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


def _runs(cols, gap):
    """Runs of column indices, a gap of at least `gap` columns ending one."""
    out = []
    for c in cols.tolist():
        if out and c - out[-1][1] < gap:
            out[-1][1] = c + 1
        else:
            out.append([c, c + 1])
    return out


def _bubble(band, fgband, x_off, y_off, cal):
    """A green or white bubble in this band, boxed by its own colour so a
    send marker beside it is not part of the box. None if there is none.
    The box is then narrowed to its largest run of bubble-colour columns: a
    light patch beside a bubble (4.1's 转文字 button next to a voice) is not
    part of it."""
    bc = cal['bubbles']
    for name in ('green', 'white'):
        m = fr.near(band, bc[name], bc['color_tolerance']) & fgband
        if not m.any():
            continue
        ys, xs = np.nonzero(m.any(axis=1))[0], np.nonzero(m.any(axis=0))[0]
        y0, y1, x0, x1 = int(ys[0]), int(ys[-1]) + 1, int(xs[0]), int(xs[-1]) + 1
        if m[y0:y1, x0:x1].mean() < bc['bubble_min_fraction']:
            continue
        runs = _runs(xs, bc['run_gap'])
        if len(runs) > 1:
            x0, x1 = max(runs, key=lambda r: int(m[:, r[0]:r[1]].sum()))
            ys = np.nonzero(m[:, x0:x1].any(axis=1))[0]
            y0, y1 = int(ys[0]), int(ys[-1]) + 1
        box = (x_off + x0, y_off + y0, x_off + x1, y_off + y1)
        if name == 'green':
            return Block(RIGHT, 'text', box)
        side = _side(box, bc)
        beside = int(fgband[:, x1 + bc['run_gap']:].sum())
        if side == LEFT and beside >= bc['voice_beside_min_px']:
            return Block(LEFT, 'voice', box)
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
_VOICE_END = re.compile(r'\d\s*(?:″|"|”|\'\')$')
_RECALL = '撤回了一条消息'


def _voice_seconds(img, b, ocr, cal):
    """(seconds or None, confidence) of a voice bubble, read past the wave
    icon at its start (left: the icon is on the left)."""
    bc = cal['bubbles']
    x0, y0, x1, y1 = inner(b.box, bc['text_pad'])
    if b.side == RIGHT:
        x1 = b.box[2] - bc['voice_icon_w']
    else:
        x0 = b.box[0] + bc['voice_icon_w']
    res = ocr.read(img, (x0, y0, x1, y1))
    m = _VOICE.match(res.text.strip())
    return (int(m.group(1)) if m else None), res.confidence


def inner(box, pad):
    return (box[0] + pad, box[1] + pad, box[2] - pad, box[3] - pad)


def read_text_box(img, box, colour, ocr, cal, templates):
    """Text in a box on a plain background of the given colour (a bubble's
    inside, the input box), small emoji read as [名称] or [表情]."""
    found = emoji.find_emoji(img, box, colour, cal)
    if found:
        text, _ = emoji.read_text(img, box, colour, found, ocr, templates, cal)
        return text
    return ocr.read(img, box).text.strip()


def read_items(img, ocr, cal, templates=None, group=False):
    """Visible messages, oldest first. Time separators are not messages and
    are left out. Small emoji in a text bubble become [名称] or [表情]
    (emoji.py; templates None means none are known). In a group chat a left
    message carries the nickname read above it as speaker (None when there
    is no nickname line). Raises OcrUnavailable when no engine is configured."""
    templates = templates if templates is not None else emoji.Templates()
    items = []
    for b in segment(img, cal, group):
        item = _read_block(img, b, ocr, cal, templates)
        if item is None:
            continue
        if b.speaker_box is not None:
            name = unicodedata.normalize('NFKC', ocr.read(img, b.speaker_box).text).strip()
            item = replace(item, speaker=name or None)
        if b.quote_box is not None and item.kind == 'text':
            item = replace(item, quote=read_quote(img, b.quote_box, ocr, cal))
        items.append(item)
    return items


_QUOTE = re.compile(r'^[^:：]{1,64}[:：]\s*\S')


def read_quote(img, box, ocr, cal):
    """{text, ocrConfidence} of a quote block, its "名字：内容" as OCR read
    it (nobody is identified from it), or None when the reading is not sure:
    below quote.min_conf, too long, or not of the form name + colon + text."""
    qc = cal['quote']
    res = ocr.read(img, inner(box, cal['bubbles']['text_pad']))
    text = res.text.strip()
    if (res.confidence is None or res.confidence < qc['min_conf'] or len(text) > qc['max_chars']
            or not _QUOTE.match(text)):
        return None
    return {'text': text, 'ocrConfidence': res.confidence}


def media_box(box, cal):
    """A block's box clipped to the chat area between the two avatar
    columns: a crop of it holds nothing but that bubble."""
    bc = cal['bubbles']
    cx0, cy0, cx1, cy1 = cal['regions']['chat']
    x0 = max(box[0], cx0, bc['avatar_left'][1])
    x1 = min(box[2], cx1, bc['avatar_right'][0])
    y0, y1 = max(box[1], cy0), min(box[3], cy1)
    return (x0, y0, x1, y1) if x1 > x0 and y1 > y0 else None


def _read_block(img, b, ocr, cal, templates):
    bc = cal['bubbles']
    if b.kind == 'text':
        box = inner(b.box, bc['text_pad'])
        colour = bc['green'] if b.side == RIGHT else bc['white']
        found = emoji.find_emoji(img, box, colour, cal)
        if found:
            text, conf = emoji.read_text(img, box, colour, found, ocr, templates, cal)
            return Item(b.side, 'text', b.box, text, conf)
        res = ocr.read(img, box)
        text = res.text.strip()
        m = _VOICE.match(text)
        if m:
            return Item(b.side, 'voice', b.box, '', res.confidence, int(m.group(1)))
        if _VOICE_END.search(text):
            # A voice whose icon was read as characters: read again without it.
            seconds, conf = _voice_seconds(img, b, ocr, cal)
            if seconds is not None:
                return Item(b.side, 'voice', b.box, '', conf, seconds)
        return Item(b.side, 'text', b.box, text, res.confidence)
    if b.kind == 'voice':
        seconds, conf = _voice_seconds(img, b, ocr, cal)
        return Item(b.side, 'voice', b.box, '', conf, seconds)
    if b.kind == 'system':
        res = ocr.read(img, inner(b.box, -bc['system_pad']))
        text = res.text.strip()
        if _TIME.match(text):
            return None
        kind = 'recall' if _RECALL in text else 'system'
        return Item(CENTER, kind, b.box, text, res.confidence)
    if b.side == LEFT and b.kind in ('image', 'sticker'):
        box = media_box(b.box, cal)
        return Item(b.side, b.kind, b.box, crop=fr.crop(img, box).copy() if box else None)
    return Item(b.side, b.kind, b.box)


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
