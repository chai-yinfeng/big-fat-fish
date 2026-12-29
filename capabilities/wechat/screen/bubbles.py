"""Chat-area segmentation (plan §2.2 step 6).

The chat area is split into horizontal blocks separated by background rows
(the avatar columns and the scrollbar are ignored). Each block is classified
by colour and position:
  green bubble               -> right, text
  white bubble               -> left text (a picture is only near that gray,
                                not filled with it); one of a card's exact width with
                                gray lines in it -> card (link, mini-program,
                                file: read_card);
                                with a voice's wave icon and something beside
                                it on its right (4.1: the unplayed dot, the
                                转文字 button) or "N″" in it -> voice, never
                                text
  no bubble colour, gray,
  centred                    -> center system line (time / recall / other)
  no bubble colour, at a side -> image, or sticker (small, square-ish, square
                                or transparent corners); an empty thin frame
                                is an image that is still loading
A block cut by the top or bottom edge of the chat area is partial and dropped.
What hangs right under a peer's bubble without an avatar of its own is no
message: a bubble there is a voice's transcript (result_box; a ring in it:
still being made), a gray line behind a thin bar is a quote (quote_box).
Thresholds: calibration 'bubbles', 'under', 'transcript', 'card', 'quote'.
"""

import difflib
import hashlib
import re
import unicodedata
from dataclasses import dataclass, field, replace

import numpy as np

import dedup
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
    result_box: object = None    # the avatarless bubble under a peer's bubble (a voice's transcript)
    loading: bool = False        # image: only its empty frame is there yet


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
    result_box: object = None    # a peer's voice: the finished transcript's bubble, or None (none, or being made)
    loading: bool = False        # image: not there yet, nothing to cut out
    # set by loop.py just before the event (read_transcript, read_card):
    transcript: object = None    # voice: {text, ocrConfidence}
    card: object = None          # card: {type?, title?, description?, source?, size?, ocrConfidence}
    file: object = field(default=None, compare=False, repr=False)    # a file card: the file's bytes (files.py)
    opened: object = field(default=None, compare=False, repr=False)  # image: (bytes, (w, h)) from the viewer (pictures.py)
    # a peer's image or sticker: the pixels of its box (in memory only, never
    # compared or hashed; loop.py turns it into a PNG for /media)
    crop: object = field(default=None, compare=False, repr=False)
    frame: object = field(default=None, compare=False, repr=False)   # voice, card: the frame it was read from
    look: object = field(default=None, compare=False, repr=False)    # _look: compared by dedup.alike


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
    """Is this band a quote: a thin light-gray bar at the bubbles' left edge
    from top to bottom, background right of it, then gray (not black) text?"""
    bc, qc = cal['bubbles'], cal['quote']
    h = band.shape[0]
    if not qc['min_h'] <= h <= qc['max_h']:
        return False
    cols = np.nonzero(fgband.any(axis=0))[0]
    if not len(cols) or abs(x_off + int(cols[0]) - bc['content_left']) > bc['side_slack']:
        return False
    x0, text = int(cols[0]), int(cols[0]) + qc['bar_w'] + qc['bar_gap']
    bar = band[1:-1, x0:x0 + qc['bar_w']]
    if (_saturation(bar) > bc['gray_max_saturation']).any() \
            or bar.min() < qc['bar_gray'][0] or bar.max() > qc['bar_gray'][1]:
        return False
    if fgband[:, x0 + qc['bar_w']:text].any() or not fgband[:, text:].any():
        return False
    x1 = _quote_thumb(fgband, x0, cal) or fgband.shape[1]
    px = band[:, text:x1][fgband[:, text:x1]].astype(np.int16)
    if len(px) < 4 or ((px.max(axis=1) - px.min(axis=1)) > bc['gray_max_saturation']).mean() > 0.1:
        return False
    return float(np.percentile(fr.gray(px[None]), 10)) >= qc['ink_min_gray']


def _quote_thumb(fgband, x0, cal):
    """The column where a quote's thumbnail starts (its last run of columns,
    filled over the quote's height), or None."""
    qc = cal['quote']
    if fgband.shape[0] < qc['thumb_min_h']:
        return None
    runs = _runs(np.nonzero(fgband.any(axis=0))[0], qc['thumb_gap'])
    a, b = runs[-1]
    if a <= x0 + qc['bar_w'] or fgband[:, a:b].mean() < qc['thumb_min_fill']:
        return None
    return a


def _avatarless(region, r0, x_off, cal):
    """No avatar beside the top of a band that starts at row r0."""
    bc = cal['bubbles']
    a0, a1 = bc['avatar_left'][0] - x_off, bc['avatar_left'][1] - x_off
    return bool(fr.near(region[r0:r0 + cal['under']['avatar_rows'], a0:a1],
                        bc['background'], bc['bg_tolerance']).all())


def segment(img, cal, group=False):
    """Blocks of the chat area, oldest first. In a group chat (group=True) a
    nickname line above a left message is not a block of its own: it becomes
    that block's speaker_box, whether it is joined to the message's band or
    stands apart by a gap (calibration 'group')."""
    bc = cal['bubbles']
    cx0, cy0, cx1, cy1 = cal['regions']['chat']
    region = fr.crop(img, (cx0, cy0, cx1, cy1))
    fg = ~fr.near(region, bc['background'], bc['bg_tolerance'])
    fg[:, max(0, bc['avatar_left'][0] - cx0):bc['avatar_left'][1] - cx0] = False
    fg[:, bc['avatar_right'][0] - cx0:] = False      # our avatars and the scrollbar

    def under(r0, r1):
        """'quote', 'result' or None: what of this band would hang under a bubble."""
        if not _avatarless(region, r0, cx0, cal):
            return None
        if _quote_line(region[r0:r1], fg[r0:r1], cx0, cal):
            return 'quote'
        b = _bubble(region[r0:r1], fg[r0:r1], cx0, cy0 + r0, cal)
        return 'result' if b is not None and b.side == LEFT else None
    bands = []
    for r0, r1 in _bands(fg.any(axis=1), bc['band_gap']):
        if group and r0 > 0:
            sub = _bands(fg[r0:r1].any(axis=1), cal['group']['speaker_gap'])
            if len(sub) > 1 and _speaker_line(region[r0 + sub[0][0]:r0 + sub[0][1]],
                                             fg[r0 + sub[0][0]:r0 + sub[0][1]], cx0, cal):
                bands.append((r0 + sub[0][0], r0 + sub[0][1]))
                r0 = r0 + sub[1][0]
        if r0 > 0:
            # a transcript (or a quote) close enough under its bubble to share the band
            sub = _bands(fg[r0:r1].any(axis=1), cal['under']['split_gap'])
            if len(sub) > 1 and under(r0 + sub[-1][0], r0 + sub[-1][1]):
                bands.append((r0, r0 + sub[-2][1]))
                r0 = r0 + sub[-1][0]
        bands.append((r0, r1))
    blocks = []
    speaker = None
    cut = None          # bottom row of a block dropped as cut by the top edge
    for r0, r1 in bands:
        band, fgband = region[r0:r1], fg[r0:r1]
        if (group and r0 > 0 and _speaker_line(band, fgband, cx0, cal)
                and not _quote_line(band, fgband, cx0, cal)):
            cols = np.nonzero(fgband.any(axis=0))[0]
            speaker = (cx0 + int(cols[0]), cy0 + r0, cx0 + int(cols[-1]) + 1, cy0 + r1)
            continue
        prev = blocks[-1] if blocks else None
        above = cy0 if cut is None and prev is None else cut if cut is not None else prev.box[3]
        kind = under(r0, r1) if 0 < r0 and cy0 + r0 - above <= cal['under']['max_gap'] else None
        if kind and (cut is not None or prev is None):
            cut = cy0 + r1
            continue    # it belongs to a message cut off by the top edge: dropped with it
        cut = None
        if kind and prev.side == LEFT and r1 < len(region):
            cols = np.nonzero(fgband.any(axis=0))[0]
            box = (cx0 + int(cols[0]), cy0 + r0, cx0 + int(cols[-1]) + 1, cy0 + r1)
            blocks[-1] = replace(prev, **{kind + '_box': box})
            speaker = None
            continue
        if r1 == len(region):
            speaker = None
            continue    # cut by the bottom edge (a page scrolled up)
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
        if (m[y0:y1, x0:x1].mean() < bc['bubble_min_fraction']      # a mini-program's cover fills most of it
                and not (name == 'white' and _is_card(band[y0:y1, x0:x1], cal))):
            continue
        if name == 'white':
            fill = fr.near(band, bc[name], bc['fill_tolerance']) & m
            if fill.sum() < bc['fill_min_share'] * m.sum():
                continue        # a light gray picture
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
        if _is_card(band[y0:y1, x0:x1], cal):
            return Block(side, 'card', box)
        # Beside a typed line it is the mouse pointer.
        if side == LEFT and beside >= bc['voice_beside_min_px'] and _voice_icon(band[y0:y1, x0:x1], cal):
            return Block(LEFT, 'voice', box)
        return Block(side, 'text', box)
    return None


def card_lines(card, cal, text_dx=None):
    """[(row0, row1, dark, coloured)] of the text lines of a card (its box's
    pixels), seen in the columns left of its thumbnail or icon."""
    bc, cc = cal['bubbles'], cal['card']
    a, b = text_dx or cc['text_dx']
    part = card[:, a:b]
    ink = ~fr.near(part, bc['white'], bc['color_tolerance'])
    lum, sat = fr.gray(part), _saturation(part)
    out = []
    for r0, r1 in _bands(ink.any(axis=1), 1):
        if r0 > 0 and r1 < len(card) and cc['line_h'][0] <= r1 - r0 <= cc['line_h'][1]:
            here = ink[r0:r1]
            out.append((r0, r1, float(np.percentile(lum[r0:r1][here], 5)) < cc['title_max_lum'],
                        (sat[r0:r1][here] > bc['gray_max_saturation']).mean() > 0.1))
    return out


def _is_card(card, cal):
    """A card has one fixed width and gray lines besides its title (a text of
    that width is black, its emoji are coloured)."""
    cc = cal['card']
    return (abs(card.shape[1] - cc['w']) <= cc['w_slack'] and card.shape[0] >= cc['min_h']
            and any(not dark and not coloured for _, _, dark, coloured in card_lines(card, cal)))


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
        if side == CENTER or h < bc['picture_min_h']:
            return Block(side, 'unknown', box)
    edges = (fgb[:2].any(axis=0), fgb[-2:].any(axis=0), fgb[:, :2].any(axis=1), fgb[:, -2:].any(axis=1))
    if fgb.mean() <= bc['placeholder_max_fill'] and min(e.mean() for e in edges) >= bc['placeholder_edge']:
        return Block(side, 'image', box, loading=True)
    aspect = w / float(h)
    rounded = not (fgb[0, 0] and fgb[0, -1] and fgb[-1, 0] and fgb[-1, -1])
    if (max(w, h) <= bc['sticker_max_side']
            and bc['sticker_min_aspect'] <= aspect <= bc['sticker_max_aspect']
            and (fgb.mean() < bc['image_min_fill'] or not rounded)):
        return Block(side, 'sticker', box)
    return Block(side, 'image', box)


_VOICE = re.compile(r'^(\d{1,2})\s*(?:″|"|”|\'\')$')
_TIME = re.compile(r'^(?:\d{1,2}[:：·.]\d{2}|刚刚|昨天.*|前天.*|星期.*|周.*|\d{4}年.*|\d{1,2}月\d{1,2}日.*|\d{4}/\d{1,2}/\d{1,2}.*)$')
_VOICE_END = re.compile(r'\d\s*(?:″|"|”|\'\')$')
_RECALL = '撤回了一条消息'


def _voice_seconds(img, b, ocr, cal):
    """(seconds or None, confidence) of a peer's voice bubble, read past the
    wave icon at its start."""
    bc = cal['bubbles']
    _, y0, x1, y1 = inner(b.box, bc['text_pad'])
    res = ocr.read(img, (b.box[0] + bc['voice_icon_w'], y0, x1, y1), 2)
    m = _VOICE.match(res.text.strip())
    return (int(m.group(1)) if m else None), res.confidence


def _voice_icon(bubble, cal):
    """Is the first ink in a peer's bubble (its box's pixels) a voice's wave
    icon: of its height, at its place, with nothing between it and the digits?"""
    bc = cal['bubbles']
    a, b = bc['voice_edge_w'], bc['voice_icon_w']
    ink = ~fr.near(bubble[bc['text_pad']:-bc['text_pad'], a:b], bc['white'], bc['color_tolerance'])
    dx, dy = np.nonzero(ink.any(axis=0))[0] + a, np.nonzero(ink.any(axis=1))[0]
    return (len(dx) > 0 and dx[0] >= bc['voice_icon_dx'][0] and dx[-1] < bc['voice_icon_dx'][1]
            and bc['voice_icon_h'][0] <= dy[-1] + 1 - dy[0] <= bc['voice_icon_h'][1])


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
        items.append(replace(item, look=_look(img, item, cal)))
    return items


def _look(img, item, cal):
    """What tells one message from the next beyond its kind, for dedup.alike,
    or None when nothing does (yet): a picture's (w, h, dHash); the exact
    pixels of a voice's transcript or of a card's title lines (thumbnail and
    download state change), as a digest; 'text' for what has words. Not of a
    sticker: it may be animated."""
    if item.kind in ('text', 'recall', 'system'):
        return 'text'
    if item.kind == 'image' and not item.loading:
        x0, y0, x1, y1 = item.box
        return (x1 - x0, y1 - y0, fr.dhash(fr.crop(img, item.box), cal['dhash']['size']))
    if item.kind == 'voice' and item.result_box is not None:
        bc = cal['bubbles']
        px = fr.crop(img, inner(item.result_box, bc['text_pad']))      # its ink only: the bubble's edge may move by a pixel
        ys, xs = np.nonzero(~fr.near(px, bc['white'], bc['color_tolerance']))
        px = px[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
    elif item.kind == 'card':
        return title_pixels(img, item, cal)
    else:
        return None
    return hashlib.sha256(px.tobytes()).digest() if len(px) else None


def title_pixels(img, card, cal):
    """A digest of the exact pixels of a card's title lines, or None."""
    a, b = cal['card']['text_dx']
    px = fr.crop(img, card.box)
    px = np.concatenate([px[r0:r1, a:b] for r0, r1, dark, _ in card_lines(px, cal) if dark] or [px[:0]])
    return hashlib.sha256(px.tobytes()).digest() if len(px) else None


_QUOTE = re.compile(r'^[^:：]{1,64}[:：]\s*\S')
_QUOTE_NAME = re.compile(r'^([^:：]{1,64})[:：]$')
_REMARK = re.compile(r'^(Z\d{2})(?!\d)[^:：]*(?=[:：])')
QUOTED_PICTURE = '[图片]'


def read_quote(img, box, ocr, cal):
    """{text, ocrConfidence} of a quote, its "名字：内容" as OCR read it
    (nobody is identified from it; of a remark name only the code is kept, the
    name stays here), or None when the reading is not sure: below
    quote.min_conf, too long, or not of the form name + colon + text. A quoted
    picture's content is "[图片]", with the name when that was read."""
    bc, qc = cal['bubbles'], cal['quote']
    x0, y0, x1, y1 = box
    fg = ~fr.near(fr.crop(img, box), bc['background'], bc['bg_tolerance'])
    thumb = _quote_thumb(fg, 0, cal)
    if thumb is not None:
        x1 = x0 + thumb - 2
    pad = bc['system_pad']
    res = ocr.read(img, (x0 + qc['bar_w'] + 1, y0 - pad, x1 + (pad if thumb is None else 0), y1 + pad), 2)
    text = _REMARK.sub(r'\1', res.text.strip())
    sure = res.confidence is not None and res.confidence >= qc['min_conf']
    if thumb is not None:
        named = sure and _QUOTE_NAME.match(text)
        return {'text': (text if named else '') + QUOTED_PICTURE, 'ocrConfidence': res.confidence}
    if not sure or len(text) > qc['max_chars'] or not _QUOTE.match(text):
        return None
    return {'text': text, 'ocrConfidence': res.confidence}


def _spinning(img, box, cal):
    """Is the bubble under a voice still the ring WeChat shows while it works
    on the transcript (or empty)?"""
    bc, tc = cal['bubbles'], cal['transcript']
    ink = ~fr.near(fr.crop(img, inner(box, bc['text_pad'])), bc['white'], bc['color_tolerance'])
    cols = np.nonzero(ink.any(axis=0))[0]
    if not len(cols):
        return True
    return (box[2] - box[0] <= tc['spinner_max_w'] and box[3] - box[1] <= tc['spinner_max_h']
            and ink.shape[1] - int(cols[-1]) - 1 + bc['text_pad'] >= tc['spinner_min_pad'])


def same_words(a, b):
    """0..1: how alike two short fixed texts are, the way OCR may misread one."""
    a, b = (''.join(unicodedata.normalize('NFKC', s).split()) for s in (a, b))
    return difflib.SequenceMatcher(None, a, b, autojunk=False).ratio()


def _gray_result(item, cal):
    """Is what stands under a voice written in gray: WeChat's own line, not a transcript?"""
    bc = cal['bubbles']
    px = fr.crop(item.frame, inner(item.result_box, bc['text_pad']))
    ink = fr.gray(px)[~fr.near(px, bc['white'], bc['color_tolerance'])]
    return len(ink) > 0 and float(np.percentile(ink, 10)) >= cal['transcript']['failed_min_lum']


def transcript_failed(item, ocr, cal):
    """Did WeChat write under this voice that it could not transcribe it?
    Both its words and their gray: the person may have said the same words."""
    tc = cal['transcript']
    if item.result_box is None or not _gray_result(item, cal):
        return False
    text = ocr.read(item.frame, inner(item.result_box, cal['bubbles']['text_pad'])).text
    words = ''.join(re.findall(r'[\u4e00-\u9fff]', text))        # without the icon, whatever it was read as
    return same_words(words, tc['failed_text']) >= tc['failed_min_similarity']


def read_transcript(item, ocr, cal):
    """{text, ocrConfidence} of a voice's finished transcript, or None (none
    there, empty, not read surely enough, or WeChat's own gray line)."""
    if item.result_box is None or _gray_result(item, cal):
        return None
    res = ocr.read(item.frame, inner(item.result_box, cal['bubbles']['text_pad']))
    text = res.text.strip()
    if not text or res.confidence is None or res.confidence < cal['bubbles']['text_min_conf']:
        return None
    return {'text': text, 'ocrConfidence': res.confidence}


def transcribe_button(img, ocr, cal, voice=None):
    """The box of the 转文字 button beside a peer's voice that has nothing
    under it (`voice`: beside the one with that box, whatever is under it), or
    None: a pill of its exact gray and size at its place right of a voice
    bubble, whose text OCR reads as 转文字."""
    bc, tc = cal['bubbles'], cal['transcript']
    for b in segment(img, cal):
        if b.side != LEFT or b.kind != 'voice' or (b.result_box is not None if voice is None else b.box != voice):
            continue
        x0, x1 = b.box[2] + tc['button_dx'][0], b.box[2] + tc['button_dx'][1] + tc['button_w'][1]
        pill = fr.near(img[b.box[1]:b.box[3], x0:x1], tc['button_color'], tc['button_tolerance'])
        ys, xs = np.nonzero(pill.any(axis=1))[0], np.nonzero(pill.any(axis=0))[0]
        if not len(xs):
            continue
        box = (x0 + int(xs[0]), b.box[1] + int(ys[0]), x0 + int(xs[-1]) + 1, b.box[1] + int(ys[-1]) + 1)
        w, h = box[2] - box[0], box[3] - box[1]
        if (tc['button_w'][0] <= w <= tc['button_w'][1] and tc['button_h'][0] <= h <= tc['button_h'][1]
                and xs[0] <= tc['button_dx'][1] - tc['button_dx'][0]
                and pill[ys[0]:ys[-1] + 1, xs[0]:xs[-1] + 1].mean() >= 0.5
                and ocr.read(img, box, 2).text.strip() == tc['button_text']):
            return box
    return None


_SIZE = re.compile(r'^(\d+(?:\.\d+)?)\s*([BKMG])B?(?![A-Za-z0-9])', re.I)
MINIPROGRAM = '小程序'


def read_card(item, ocr, cal):
    """What a peer's card shows, as OCR read it: {type?: 'link' |
    'miniprogram' | 'file', title?, description?, source?, size?,
    ocrConfidence} (the lowest of what is in it), or None when nothing was
    read. A file has its name as title and its size; what WeChat says of its
    download is left out. A picture on the card is never read."""
    cc, img = cal['card'], item.frame
    x0, y0, x1, y1 = item.box
    card = fr.crop(img, item.box)
    lines = card_lines(card, cal)
    left_x, right_x = x0 + cc['text_dx'][0], x1 - 5
    text_x = x0 + cc['text_dx'][1]
    confs = []

    def read(rows, a, b):
        if not rows:
            return None
        res = ocr.read(img, (a, y0 + rows[0][0] - 3, b, y0 + rows[-1][1] + 3), 2)
        text = res.text.strip()[:cc['max_chars']]
        if not text or res.confidence is None or res.confidence < cc['min_conf']:
            return None
        confs.append(res.confidence)
        return text

    footer = [l for l in lines[-1:] if not l[2] and len(card) - l[1] <= cc['footer_max_pad']]
    body = lines[:-1] if footer else lines
    dx0, dy0, dx1, dy1 = cc['icon']
    white = cal['bubbles']['white']
    icon = ~fr.near(card[dy0:dy1, dx0:dx1], white, cal['bubbles']['color_tolerance'])
    out = {}
    if icon.mean() >= cc['icon_min_fill']:
        out['type'] = 'file'
        out['title'] = read([l for l in body if l[2]], left_x, text_x + 8)
        size = _SIZE.match(read([l for l in body if not l[2]][:1], left_x, text_x + 8) or '')
        out['size'] = size.group(1) + size.group(2).upper() if size else None
    else:
        source = read(footer, left_x, right_x)
        if source and source.endswith(MINIPROGRAM) and len(source) <= len(MINIPROGRAM) + 2:
            # the app's icon and name, the title, a cover that is no text
            out['type'] = 'miniprogram'
            source = read(body[:1], x0 + cc['app_dx'], right_x)
            title = []
            for l in body[1:]:
                if not l[2] or title and l[0] - title[-1][1] > l[1] - l[0]:
                    break
                title.append(l)
            out['title'] = read(title, left_x, right_x)
        else:
            title = []
            for l in body:
                if not l[2]:
                    break
                title.append(l)
            plain = fr.near(card[:, cc['thumb_dx'][0]:cc['thumb_dx'][1]], white, 1)
            below = title[-1][1] if title else 0
            if max((b - a for a, b in _bands(plain[below:].mean(axis=1) < 0.2, 1)), default=0) >= cc['thumb_min_rows']:
                out['type'] = 'link'
            out['title'] = read(title, left_x, right_x)
            # line by line: a wrap cannot be told from lines of their own ("UP主：…", "播放：…")
            out['description'] = ' '.join(filter(None, (read([l], left_x, text_x) for l in body[len(title):])))[:cc['max_chars']]
        out['source'] = source
    out = {k: v for k, v in out.items() if v}
    return dict(out, ocrConfidence=min(confs)) if confs else None


def find_card(img, item, cal):
    """The box of a peer's card in another frame, by its title's pixels, or
    None: not there, or there twice and neither at its old place."""
    return _find(img, item, cal, lambda look: look == item.look)


def find_picture(img, item, cal):
    """The same for a peer's picture, by how it looks."""
    return _find(img, item, cal, lambda look: dedup.alike([look], [item.look], **cal['alike']) > 0)


def _find(img, item, cal, same):
    boxes = [b.box for b in segment(img, cal)
             if b.side == LEFT and b.kind == item.kind and item.look is not None and same(_look(img, b, cal))]
    return boxes[0] if len(boxes) == 1 else item.box if item.box in boxes else None


def is_picture(item, cal):
    """Does an 'image' begin where WeChat's pictures do? Another thing taken
    for one (a strip where a bubble's tip is) is not clicked."""
    return abs(item.box[0] - cal['bubbles']['content_left'] - cal['picture']['dx']) <= 1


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
    if b.side == LEFT and b.kind in ('text', 'voice'):
        item = _read_bubble(img, b, ocr, cal, templates)
        if item.kind != 'voice':
            return item
        done = b.result_box is not None and not _spinning(img, b.result_box, cal)
        return replace(item, frame=img, result_box=b.result_box if done else None)
    if b.kind in ('text', 'voice'):
        return _read_bubble(img, b, ocr, cal, templates)
    if b.kind == 'system':
        res = ocr.read(img, inner(b.box, -bc['system_pad']))
        text = res.text.strip()
        if _TIME.match(text):
            return None
        kind = 'recall' if _RECALL in text else 'system'
        return Item(CENTER, kind, b.box, text, res.confidence)
    if b.side == LEFT and b.kind in ('image', 'sticker'):
        box = None if b.loading else media_box(b.box, cal)
        return Item(b.side, b.kind, b.box, crop=fr.crop(img, box).copy() if box else None, loading=b.loading)
    if b.kind == 'card':
        return Item(b.side, b.kind, b.box, frame=img)
    return Item(b.side, b.kind, b.box)


def _read_bubble(img, b, ocr, cal, templates):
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
        if b.side == LEFT and _VOICE_END.search(text) and _voice_icon(fr.crop(img, b.box), cal):
            # A voice; its icon may have been read as characters (a digit too): read again without it.
            seconds, conf = _voice_seconds(img, b, ocr, cal)
            if seconds is not None:
                return Item(b.side, 'voice', b.box, '', conf, seconds)
        return Item(b.side, 'text', b.box, text, res.confidence)
    seconds, conf = _voice_seconds(img, b, ocr, cal)
    return Item(b.side, 'voice', b.box, '', conf, seconds)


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
