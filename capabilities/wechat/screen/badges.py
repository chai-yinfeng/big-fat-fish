"""Unread badges in the conversation list (plan §2.2 step 4): red round
connected components at the top-right of an avatar. A muted chat shows a
gray dot instead, which is deliberately not detected.
"""

import re
from dataclasses import dataclass

import numpy as np

import frame as fr


@dataclass(frozen=True)
class Badge:
    row: int
    box: tuple   # full-frame (x0, y0, x1, y1)
    count: object = None   # int, or None when unread count is unknown/"99+"


def red_mask(img, bc):
    r = img[:, :, 0].astype(np.int16)
    g = img[:, :, 1].astype(np.int16)
    b = img[:, :, 2].astype(np.int16)
    return (r >= bc['red_min_r']) & (g <= bc['red_max_g']) & (b <= bc['red_max_b'])


def search_boxes(cal):
    """(row, full-frame box) of the badge search zone for every list row."""
    bc, lc = cal['badge'], cal['list']
    lx0, ly0, lx1, ly1 = cal['regions']['list']
    sx0, sy0, sx1, sy1 = bc['search']
    out = []
    row = 0
    while lc['row_top'] + (row + 1) * lc['row_height'] <= ly1:
        top = lc['row_top'] + row * lc['row_height']
        out.append((row, (max(sx0, lx0), max(top + sy0, ly0), min(sx1, lx1), min(top + sy1, ly1))))
        row += 1
    return out


def find_badges(img, cal):
    """Badges sorted by row; at most one per row."""
    bc = cal['badge']
    found = []
    for row, box in search_boxes(cal):
        mask = red_mask(fr.crop(img, box), bc)
        for x0, y0, x1, y1, area in fr.components(mask, bc['min_area']):
            w, h = x1 - x0, y1 - y0
            if not (bc['min_area'] <= area <= bc['max_area']):
                continue
            if not (bc['min_aspect'] <= w / h <= bc['max_aspect']):
                continue
            if not (bc['min_fill'] <= area / float(w * h) <= bc['max_fill']):
                continue
            found.append(Badge(row, (box[0] + x0, box[1] + y0, box[0] + x1, box[1] + y1)))
            break
    return found


_COUNT = re.compile(r'^\d{1,2}$')


def read_count(img, badge, ocr, log=None):
    """Unread count from the badge digits; None for '99+' or unreadable.
    `log` gets the confidence only (calibration), never the digits."""
    try:
        res = ocr.read(img, badge.box)
    except Exception:
        return None
    if log is not None:
        log('ocr', kind='badge', conf=res.confidence)
    text = res.text.strip()
    if not _COUNT.match(text):
        return None
    n = int(text)
    return n if n > 0 else None


def row_center(cal, row):
    lc = cal['list']
    return lc['row_click_x'], lc['row_top'] + row * lc['row_height'] + lc['row_height'] // 2
