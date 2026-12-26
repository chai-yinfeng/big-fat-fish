"""Health state (plan §2.2 step 2, §2.6). Window information plus pixel
features only, no OCR. Every threshold lives in calibration.CALIBRATION.

States: LOGGED_IN, QR_SHOWN, CONFIRM_ON_PHONE, BANNER, POPUP, NO_WINDOW, UNKNOWN.
Only LOGGED_IN allows receiving and sending.
"""

import json
import os
import threading
import time
from dataclasses import dataclass, field

import numpy as np

import frame as fr
import store

LOGGED_IN = 'LOGGED_IN'
QR_SHOWN = 'QR_SHOWN'
CONFIRM_ON_PHONE = 'CONFIRM_ON_PHONE'
BANNER = 'BANNER'
POPUP = 'POPUP'
NO_WINDOW = 'NO_WINDOW'
UNKNOWN = 'UNKNOWN'
STATES = (LOGGED_IN, QR_SHOWN, CONFIRM_ON_PHONE, BANNER, POPUP, NO_WINDOW, UNKNOWN)


@dataclass(frozen=True)
class WindowInfo:
    x: int
    y: int
    w: int
    h: int
    wid: object = field(default=None, compare=False)   # backend's window id (move_resize)


def _is_main(win, wc):
    return win.w >= wc['main_min_w'] and win.h >= wc['main_min_h']


def unfilled_mains(windows, cal):
    """Main windows that do not cover the whole screen at the origin (the
    regions are measured on a full-screen window; without a window manager
    WeChat comes back from a restart smaller and off the origin)."""
    wc, sc = cal['windows'], cal['screen']
    full = (0, 0, sc['width'], sc['height'])
    return [w for w in windows if w.w >= wc['min_side'] and w.h >= wc['min_side']
            and _is_main(w, wc) and (w.x, w.y, w.w, w.h) != full]


def mains(windows, cal):
    return [w for w in windows if _is_main(w, cal['windows'])]


def _is_login(win, wc):
    return win.w < wc['login_max_w'] and win.h < wc['login_max_h']


def is_login(win, cal):
    return _is_login(win, cal['windows'])


def login_shown(img, win, cal):
    return qr_shown(fr.crop(img, _window_box(img, win)), cal)


def _window_box(img, win):
    h, w = img.shape[:2]
    return (max(0, win.x), max(0, win.y), min(w, win.x + win.w), min(h, win.y + win.h))


def nav_matches(img, cal):
    nav = fr.crop(img, cal['regions']['nav'])
    if nav.size == 0:
        return False
    ok = fr.near(nav, cal['nav']['color'], cal['nav']['tolerance'])
    return ok.mean() >= cal['nav']['min_match_fraction']


def banner_shown(img, cal):
    region = fr.crop(img, cal['regions']['banner'])
    if region.size == 0:
        return False
    hit = fr.near(region, cal['banner']['color'], cal['banner']['tolerance'])
    return hit.mean() >= cal['banner']['min_fraction']


def qr_shown(win_img, cal):
    """A large, square, half-dark block with many dark/light edges."""
    lc = cal['login']
    if win_img.size == 0:
        return False
    dark = fr.gray(win_img.astype(np.float64)) <= lc['dark_max']
    if not dark.any():
        return False
    ys, xs = np.nonzero(dark.any(axis=1))[0], np.nonzero(dark.any(axis=0))[0]
    sq = dark[ys[0]:ys[-1] + 1, xs[0]:xs[-1] + 1]
    h, w = sq.shape
    if min(w, h) < lc['qr_min_side'] or abs(w / float(h) - 1) > lc['qr_max_aspect_skew']:
        return False
    if not lc['qr_dark_min'] <= sq.mean() <= lc['qr_dark_max']:
        return False
    return (sq[:, 1:] != sq[:, :-1]).mean() >= lc['qr_min_transitions']


def confirm_shown(win_img, cal):
    lc = cal['login']
    hit = fr.near(win_img, lc['confirm_green'], lc['confirm_tolerance'])
    return int(hit.sum()) >= lc['confirm_min_px']


def classify(proc_alive, windows, img, cal):
    wc = cal['windows']
    wins = [w for w in windows if w.w >= wc['min_side'] and w.h >= wc['min_side']]
    if not proc_alive or not wins:
        return NO_WINDOW
    if mains(wins, cal):
        others = [w for w in wins if not _is_main(w, wc)]
        if others:
            return POPUP
        if img is None or not nav_matches(img, cal):
            return UNKNOWN
        if banner_shown(img, cal):
            return BANNER
        return LOGGED_IN
    logins = [w for w in wins if _is_login(w, wc)]
    if len(logins) == 1 and img is not None:
        win_img = fr.crop(img, _window_box(img, logins[0]))
        if qr_shown(win_img, cal):
            return QR_SHOWN
        if confirm_shown(win_img, cal):
            return CONFIRM_ON_PHONE
    return UNKNOWN


class HealthTracker:
    """Current state with since-time, persisted to state_dir/state.json so
    'since' survives restarts. Logs one line per transition."""

    def __init__(self, state_dir, log, clock=time.time):
        self.path = os.path.join(state_dir, 'state.json')
        self.log = log
        self.clock = clock
        self.lock = threading.Lock()
        self.state, self.since = UNKNOWN, clock()
        try:
            with open(self.path) as f:
                saved = json.load(f)
            if saved.get('state') in STATES:
                self.state, self.since = saved['state'], float(saved['since'])
        except (OSError, ValueError, KeyError, TypeError):
            pass

    def snapshot(self):
        with self.lock:
            return self.state, self.since

    def update(self, state):
        """Returns the previous state when it changed, else None."""
        with self.lock:
            if state == self.state:
                return None
            prev, self.state, self.since = self.state, state, self.clock()
            store.write_json(self.path, {'state': state, 'since': self.since})
        self.log('state', state=state, prev=prev)
        return prev

