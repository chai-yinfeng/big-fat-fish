"""wxscreen main loop: one thread does every screen action.

Each tick:
  1. classify health from windows + pixels; outside LOGGED_IN nothing is
     received or sent (queued sends are refused as failed/not_logged_in)
  2. run queued sends one at a time (each send then reads that chat, so
     messages it marked read are not lost, and parks again)
  3. when the list fingerprint changed (or every force_rescan seconds):
     find unread badges; for each: open the row, check the title code,
     read the visible messages, align with the tail, emit events, park
  4. look again at a private chat where a voice has no transcript yet, a
     picture is still loading or not opened yet, a file is not saved yet or a
     link's address has not been asked for (Wait): its messages from that one on are held, in
     order, until it is ready or its time is up; sends and other chats' badges
     go on between the looks
  5. heartbeat every 5 minutes (state, since, last receive/send time)

The HTTP server runs in its own threads and only touches the event store,
the ledger and the send queue.
"""

import argparse
import hashlib
import os
import queue
import signal
import sys
import threading
import time
from dataclasses import replace

import numpy as np

import attribution
import badges as bd
import bubbles
import config
import dedup
import emoji
import frame as fr
import health
import store
from calibration import CALIBRATION
from events import EventStore, iso
from files import MAX_BYTES, ReceivedFiles, size_range
from links import OpenedLinks
from log import Log
from media import MediaStore
from nav import Navigator
from ocr import OcrUnavailable, UnavailableOcr, load_engine
from pictures import CopiedPictures, fits
from sender import SendLedger, Sender, own_digest, own_file, result_of

EMIT_LEFT = ('text', 'image', 'voice', 'card', 'sticker')
NEWER = EMIT_LEFT                 # what makes a checkNewer send wait (newer_messages)
SEND_WAIT = 90.0
LINK_TRIES = 3                    # looks for a link card or picture that is not where it had been; it is clicked once
CLOSE_TRIES = 3                   # a window that is still there after that is put behind the main one


class _Job:
    def __init__(self, account, text, send_id, check_newer=False):
        self.account, self.text, self.send_id = account, text, send_id
        self.check_newer = check_newer
        self.done = threading.Event()
        self.result = None


def _window(win):
    """What tells a window from another: its id, whatever became of its size."""
    return win if win.wid is None else win.wid


class Held:
    """A message not reported yet, and what is known of it so far."""

    def __init__(self, seen, at):
        self.seen, self.at = seen, at      # first seen (mono, and by the clock)
        self.digest = None         # voice: of its transcript's pixels at the last look
        self.again = False         # voice: it failed and was asked for once more
        self.read = False          # card: its lines have been read
        self.card = None           # ... and say this
        self.file = None           # file card: its bytes
        self.opened = None         # picture: (bytes, (w, h)) from the viewer
        self.pressed = None        # ... when Ctrl+C was pressed there, while its file has not been dealt with
        self.done = False          # file or link card, picture: got, or given up (logged then)
        self.tries = 0             # link card, picture: how often it was looked for
        self.url = None            # ... and what came
        self.clicked = False       # file card: clicked once to have it downloaded


class Wait:
    """A private chat with messages held back: `held` has one Held per
    message, `lefts` how many of them are the peer's."""

    def __init__(self, lefts=0):
        self.held = []
        self.lefts = lefts
        self.looked = None         # when the chat was last looked at
        self.pressed = None        # when the 转文字 button was last clicked
        self.settling = False      # a transcript has been seen once: look again
        self.pictures = 0          # how many were opened
        self.failed = 0            # looks in a row that could not open the chat or find its place in it


class Driver:
    def __init__(self, cfg, backend, ocr, cal=CALIBRATION, log=None,
                 clock=time.time, mono=time.monotonic, sleep=time.sleep,
                 tmpfs_check=fr.is_tmpfs):
        self.cfg, self.cal, self.x, self.ocr = cfg, cal, backend, ocr
        self.log = log or Log()
        self.clock, self.mono, self.sleep = clock, mono, sleep
        self.tmpfs_check = tmpfs_check
        sd = cfg['state_dir']
        os.makedirs(sd, mode=0o700, exist_ok=True)
        hasher = dedup.Hasher(dedup.load_hmac_key(cfg['hmac_key_path']))
        self.hasher = hasher
        self.events = EventStore(sd, self.log, clock)
        self.tracker = health.HealthTracker(sd, self.log, clock)
        self.tails = dedup.Tails(os.path.join(sd, 'tails.json'), cal['tail_length'])
        self.own = dedup.OwnSends(os.path.join(sd, 'own_sends.json'), clock=clock)
        # Chats with held messages (a badge will not bring us back to them): the counts survive a restart.
        self.waits_path = os.path.join(sd, 'waits.json')
        self.waits = {a: Wait(int(n)) for a, n in store.read_json(self.waits_path, {}).items()}
        self.ledger = SendLedger(os.path.join(sd, 'sends.json'), clock)
        self.media = MediaStore(cfg['media_ttl'], cfg['media_max_items'], cfg['media_max_bytes'], mono)
        known = set(cfg['known_accounts']) if cfg.get('known_accounts') else None
        self.nav = Navigator(backend, ocr, cal, sleep, known=known, log=self.log)
        self.emoji = emoji.Templates.load(cfg.get('emoji_dir'))
        self.sender = Sender(backend, ocr, self.nav, cal, self.ledger, self.own, hasher,
                             self.check_state, self.log, clock=mono, sleep=sleep, templates=self.emoji,
                             out_dir=cfg['out_dir'])
        self.watcher = fr.RegionWatcher(cal['dhash']['size'], cal['dhash']['min_bits'])
        self.ocr_ready = not isinstance(ocr, UnavailableOcr)
        self.queue = queue.Queue()
        self.inflight = {}
        self.inflight_lock = threading.Lock()
        self.last_scan = None
        self.looks = {}               # account -> the looks of its tail (in memory only: dedup.alike)
        self.links = OpenedLinks(cfg['link_dir'])
        self.files = ReceivedFiles(cfg['files_root'])
        self.pictures = CopiedPictures(cfg['files_root'])
        self.opened = None            # (when, the windows there were) of the last click on a card
        self.stuck = {}               # window it opened -> how often it did not close
        self.last_chat = None         # chat area of the frame read last (for _reread)
        self.last_fill = None
        self.last_heartbeat = None
        self.last_recv = None
        self.last_send = None
        self.groups = {}              # group account -> what /state says of it (since start-up)
        self.groups_lock = threading.Lock()
        self.stop = threading.Event()

    # ---------- API used by server.py (other threads) ----------

    def health(self):
        return {'ok': True, 'version': config.VERSION, 'files': True}

    def state(self):
        st, since = self.tracker.snapshot()
        with self.groups_lock:
            groups = sorted((dict(g) for g in self.groups.values()), key=lambda g: g['title'])
        return {'state': st, 'since': iso(since), 'lastEventSeq': self.events.last_seq(),
                'groups': groups, 'media': self.media.stats()}

    def events_since(self, after, wait):
        evs, last = self.events.since(after, wait)
        return {'events': evs, 'lastEventSeq': last}

    def media_take(self, media_id):
        """The PNG of an image or sticker event, once; None when unknown,
        already taken or expired."""
        return self.media.take(media_id)

    def send(self, account, text, send_id, check_newer=False):
        """`text`: a string, or an outfile.OutFile."""
        with self.inflight_lock:
            job = self.inflight.get(send_id)       # a duplicate of a running send waits for it
        if job is None:
            rec = self.ledger.get(send_id)
            if rec:
                return result_of(send_id, rec)
            if self.tracker.snapshot()[0] != health.LOGGED_IN:
                return self.sender.refuse(send_id, text, 'not_logged_in')
            if not self.ocr_ready:
                return self.sender.refuse(send_id, text, 'ocr_unavailable')
            with self.inflight_lock:
                job = self.inflight.get(send_id)
                if job is None:
                    job = self.inflight[send_id] = _Job(account, text, send_id, check_newer)
                    self.queue.put(job)
        if job.done.wait(SEND_WAIT):
            return job.result
        # Not the ledger's word: from Enter on it says 'pending', which is what a restart leaves for good.
        return {'sendId': send_id, 'status': 'unknown', 'reason': 'in_progress'}

    # ---------- screen side (main thread only) ----------

    def check_state(self):
        state, _ = self._classify()
        return state

    def _classify(self):
        try:
            img = self._capture()
        except (OSError, ValueError):
            img = None
        alive = self.x.process_alive()
        wins = self._windows() if alive else []
        if self._fill(wins):
            self.sleep(self.cal['timing']['pace'])
            try:
                img = self.x.capture()
            except (OSError, ValueError):
                img = None
            wins = self._windows()
        state = health.classify(alive, wins, img, self.cal)
        prev = self.tracker.update(state)
        if prev is not None and state in (health.QR_SHOWN, health.CONFIRM_ON_PHONE) and img is not None:
            path = fr.save_thumbnail(img, self.cfg['shot_dir'], self.cfg['shot_width'],
                                     self.clock(), self.tmpfs_check)
            self.log('shot', state=state, status='saved' if path else 'refused_not_tmpfs')
        return state, img

    def _fill(self, wins):
        """Move a main window that does not fill the screen to the origin and
        resize it to the screen (all regions are measured that way); at most
        once per timing.window_fill seconds. Other windows are left alone."""
        targets = health.unfilled_mains(wins, self.cal)
        if not targets:
            return False
        now = self.mono()
        if self.last_fill is not None and now - self.last_fill < self.cal['timing']['window_fill']:
            return False
        self.last_fill = now
        sc = self.cal['screen']
        for w in targets:
            self.x.move_resize(w, 0, 0, sc['width'], sc['height'])
        self.log('window_fill', count=len(targets))
        return True

    def tick(self):
        self.media.prune()
        state, img = self._classify()
        if self._run_sends(state):
            # The screen moved on while sending (chats opened, read, parked): a
            # badge in the old frame may be one that is read already.
            state, img = self._classify()
        # Without OCR a chat cannot be attributed, and opening it would mark
        # its messages read, so nothing is opened at all.
        if state == health.LOGGED_IN and img is not None and self.ocr_ready:
            self._scan(img)
            self._look_again()
        self._heartbeat(state)

    def _run_sends(self, state):
        """-> whether any send was taken."""
        ran = False
        while True:
            try:
                job = self.queue.get_nowait()
            except queue.Empty:
                return ran
            ran = True
            if state != health.LOGGED_IN:
                job.result = self.sender.refuse(job.send_id, job.text, 'not_logged_in')
            else:
                newer = (lambda account=job.account: self._newer_before_send(account)) if job.check_newer else None
                job.result, opened = self.sender.send(job.account, job.text, job.send_id, before_paste=newer)
                self.last_send = self.clock()
                if opened:
                    try:
                        self.read_conversation(job.account, None)
                        if job.account not in self.waits:
                            self._reread(job.account)
                    except OcrUnavailable:
                        pass
                self._park()
                state = self.check_state()
            with self.inflight_lock:
                self.inflight.pop(job.send_id, None)
            job.done.set()

    def _scan(self, img):
        now = self.mono()
        # One small fingerprint per row's badge corner: a badge appearing in a
        # single row barely moves a fingerprint of the whole list.
        changed = False
        for row, box in bd.search_boxes(self.cal):
            changed = self.watcher.changed('badge:%d' % row, img, box) or changed
        due = self.last_scan is None or now - self.last_scan >= self.cal['timing']['force_rescan']
        if not (changed or due):
            return
        self.last_scan = now
        found = bd.find_badges(img, self.cal)
        if not found:
            return
        # One chat per tick: opening and parking can reorder the list, so
        # the remaining badges are found again on a fresh frame next tick.
        b = found[0]
        count = bd.read_count(img, b, self.ocr, self.log)
        self.nav.open_row(b.row)
        account = None
        covered = self._uncover()
        try:
            att = self.nav.attribution(self._capture())
            if not att.ok:
                self.log('unattributed', reason=att.reason)
            else:
                account = att.account
                # The click may have met that window: a chat left open is then still open, and this is not its badge.
                self._read_open(account, None if covered and account in self.waits else count)
        finally:
            if account not in self.waits:
                self._park()
            self.last_scan = None     # look again on the next tick

    def _read_open(self, account, badge):
        """Read the chat that is open, and what came in meanwhile, before it
        is parked (not when it stays open: _look_again reads it again)."""
        self.read_conversation(account, badge)
        if account not in self.waits:
            self._reread(account)

    def _look_again(self):
        """One look at the chat that has waited longest. It is left open until
        nothing is held any more; when a send or another chat's badge has
        closed it meanwhile it is opened again."""
        if not self.waits:
            return
        account, wait = next(iter(self.waits.items()))
        now, t = self.mono(), self.cal['timing']
        if wait.looked is not None and now - wait.looked < t['wait_look']:
            return
        wait.looked = now
        img = self._capture()
        if not self.nav.attribution(img, expect=account).ok:
            self.nav.open_account(account)
            img = self._capture()
            if not self.nav.attribution(img, expect=account).ok:
                self._park()
                wait.failed += 1
                self.waits[account] = self.waits.pop(account)      # the next one's turn
                if wait.failed >= 5:
                    del self.waits[account]
                    self._save_waits()
                    self.events.append(account, 'gap')
                    self.log('gap', count=wait.lefts)
                return
        elif (not wait.settling and wait.pressed is None and self._unchanged(img)
              and all(now - h.seen < t['picture_wait'] for h in wait.held)):
            return
        try:
            self._read_open(account, None)
        finally:
            if account not in self.waits:
                self._park()

    def _save_waits(self):
        store.write_json(self.waits_path, {a: w.lefts for a, w in self.waits.items()})

    def _hold(self, account, new):
        """-> (how many of the new [(entry, item)] can be reported now, what to
        do on the screen meanwhile: None, 'ask' (transcripts), ('again',
        item), ('download', item, its Held), ('link', item, its Held) or
        ('picture', item, its Held)). The
        first one that is not ready and was first seen less than its time ago
        holds itself and all after it back."""
        now = self.mono()
        wait = self.waits.get(account) or Wait()
        held, count, settling, do = [], None, False, None
        for j, (_, item) in enumerate(new):
            h = wait.held[j] if j < len(wait.held) else Held(now, self.clock())
            limit, settles, act = self._pending(h, item, wait) if item.side == bubbles.LEFT else (0, False, None)
            if now - h.seen < limit:
                count = j if count is None else count
                settling = settling or settles
                do = act if do in (None, 'ask') and act else do      # asking can wait: it is asked at every look
            held.append(h)
        if count is None:
            if self.waits.pop(account, None) is not None:
                self._save_waits()
            return len(new), None, held
        wait.held, wait.settling, wait.failed = held[count:], settling, 0
        wait.lefts = sum(1 for _, item in new[count:] if item.side == bubbles.LEFT)
        self.waits.setdefault(account, wait)
        self._save_waits()
        return count, do, held

    def _pending(self, h, item, wait):
        """A message of the peer's -> (how long after it was first seen it is
        waited for: 0 when it is ready; whether to look again though the
        screen does not change; what to do, see _hold)."""
        t = self.cal['timing']
        if item.kind == 'voice':
            last, h.digest = h.digest, None
            if item.result_box is None:
                return t['transcript_wait'], False, 'ask'
            h.digest = hashlib.sha256(fr.crop(item.frame, item.result_box).tobytes()).digest()
            if h.digest != last:
                return t['transcript_wait'], True, None       # it counts once two looks in a row saw the same
            if h.again or not bubbles.transcript_failed(item, self.ocr, self.cal):
                return 0, False, None
            # WeChat could not: once more when it offers the button again, never twice.
            if bubbles.transcribe_button(item.frame, self.ocr, self.cal, item.box) is None:
                return 0, False, None
            if wait.pressed is not None and self.mono() - wait.pressed < t['button_again']:
                return t['transcript_wait'], True, None
            h.again, h.digest = True, None
            return t['transcript_wait'], True, ('again', item)
        if item.loading:
            return t['picture_wait'], False, None
        if item.kind == 'image' and not h.done and item.crop is not None and self.pictures.there():
            return self._picture_pending(h, item, wait)
        if item.kind == 'card' and not h.read:
            h.card, h.read = bubbles.read_card(item, self.ocr, self.cal), True
        if item.kind == 'card' and h.card and h.card.get('type') == 'file':
            return self._file_pending(h, item)
        if item.kind == 'card' and h.card and h.card.get('type') == 'link' and not h.done and self.links.there():
            if self.mono() - h.seen < t['link_wait']:
                return t['link_wait'], True, ('link', item, h)
            self._link_done(h, 'not_found', h.tries)
        return 0, False, None

    def _picture_pending(self, h, item, wait):
        turn = self.cal['timing']['picture_turn']
        why = ('not_a_picture' if not bubbles.is_picture(item, self.cal)
               else 'limit' if wait.pictures >= self.cal['picture']['most']
               else 'not_found' if self.mono() - h.seen >= turn
               else 'window' if self.stuck else None)       # a viewer that would not close may show this one behind our back
        if why is None:
            return turn, True, ('picture', item, h)
        self._picture_done(h, why)
        return 0, False, None

    def _file_pending(self, h, item):
        if h.done:
            return 0, False, None
        t, name, size = self.cal['timing'], h.card.get('title'), size_range(h.card.get('size'))
        status, count, h.file = self.files.find(name, h.card.get('size'), h.at, self.clock())
        waited = self.mono() - h.seen
        if h.file is None and name and size and size[0] <= MAX_BYTES and self.files.there() and waited < t['file_wait']:
            return t['file_wait'], True, ('download', item, h) if not h.clicked and waited >= t['file_click'] else None
        h.done = True
        self.log('file', status=status, count=count)
        return 0, False, None

    def _do(self, account, do):
        """What _hold asked for. -> whether it was done."""
        if do == 'ask':
            return self._ask_transcripts(account)
        if do is None:
            return False
        if do[0] == 'again':
            return self._ask_transcripts(account, do[1].box)
        if do[0] == 'link':
            return self._ask_link(account, do[1], do[2])
        if do[0] == 'picture':
            return self._ask_picture(account, do[1], do[2])
        do[2].clicked = self._click_card(account, do[1])
        return do[2].clicked

    def _find(self, account, item, find):
        """A card or picture of the open chat, found again in a fresh frame of that
        very chat with nothing over it. -> (windows, its box) or None."""
        self._uncover()
        img, wins = self.x.capture(), self._windows()
        if self._close_opened():
            return None             # of the card before, only now: `wins` may have it
        box = find(img, item, self.cal)
        if (box is None or health.classify(True, wins, img, self.cal) != health.LOGGED_IN
                or not self.nav.attribution(img, expect=account).ok):
            return None
        return wins, box

    def _click_card(self, account, item):
        """One left click on a card. -> whether it was. What it may open is
        closed again (_close_opened)."""
        found = self._find(account, item, bubbles.find_card)
        if found is None:
            return False
        wins, box = found
        dx, dy = self.cal['card']['click']
        self.opened = (self.mono(), wins)
        self.x.click(box[0] + dx, box[1] + dy)
        self.log('card_click')
        self.nav.pause()
        return True

    def _ask_link(self, account, item, h):
        """The address behind a link card (h.url), if WeChat hands it to the
        system's browser: the card is clicked once, and the one address written
        down after that is it (the same one twice is one); none or different
        ones are none. Seen on the real client (2026-12-26): a video site's card
        and an official account's article both go that way and open no window.
        -> whether the card was found."""
        h.tries += 1
        t = self.cal['timing']
        self.links.take()           # whatever was there is not of this click
        if not self._click_card(account, item):
            if h.tries >= LINK_TRIES:
                self._link_done(h, 'not_found', h.tries)
            return False
        until = self.mono() + t['link_open']
        while self.mono() < until and not self.links.count():
            self.sleep(0.25)
        if self.links.count():
            self.sleep(t['link_more'])
        self._uncover()
        got = self.links.take()
        h.url = got[0] if len(set(got)) == 1 else None
        self._link_done(h, 'address' if h.url else 'several' if len(set(got)) > 1 else 'none', len(got))
        return True

    def _link_done(self, h, status, count):
        h.done = True
        self.log('link', status=status, count=count)

    def _ask_picture(self, account, item, h):
        """A peer's picture as WeChat's viewer copies it (h.opened): one click
        opens the viewer in a window of its own, Ctrl+C there writes the file,
        Escape closes it. Whatever goes otherwise, the message goes with its
        thumbnail. -> whether the picture was found."""
        h.tries += 1
        found = self._find(account, item, bubbles.find_picture)
        if found is None:
            if h.tries >= LINK_TRIES:
                self._picture_done(h, 'not_found')
            return False
        wins, box = found
        self.waits[account].pictures += 1
        h.done = True                # once, whatever comes of it
        start, viewer, status = self.mono(), None, 'error'
        self.opened = (start, wins)
        try:
            self.x.click((box[0] + box[2]) // 2, (box[1] + box[3]) // 2)
            viewer = self._viewer(wins, start + self.cal['timing']['picture_window'])
            status = self._copy_picture(viewer, start, (box[2] - box[0], box[3] - box[1]), h) if viewer else 'no_window'
        except (OSError, RuntimeError, ValueError):
            pass                     # xclip, or a frame that could not be read
        finally:
            self._close_viewer(viewer)
            self._late_copy(h)
        self._picture_done(h, status, start)
        return True

    def _viewer(self, before, until):
        """The one window the click opened, or None: none came, or several."""
        known = {_window(w) for w in before}
        while True:
            new = [w for w in self.x.windows() if _window(w) not in known and min(w.w, w.h) >= self.cal['windows']['min_side']]
            if new or self.mono() >= until:
                return new[0] if len(new) == 1 and not health.is_login(new[0], self.cal) else None
            self.sleep(0.1)

    def _copy_picture(self, viewer, start, shown, h):
        """-> what became of it ('copied': h.opened is set)."""
        t, box = self.cal['timing'], (max(0, viewer.x), max(0, viewer.y), viewer.x + viewer.w, viewer.y + viewer.h)
        last, since = None, self.mono()
        while last is None or self.mono() - since < t['picture_still']:
            if self.mono() - start >= t['picture_open']:
                return 'not_still'
            now = fr.crop(self.x.capture(), box).copy()
            if last is None or not np.array_equal(now, last):
                last, since = now, self.mono()
            self.sleep(0.25)
        self.x.set_clipboard(' ')            # so that what is there afterwards is of this Ctrl+C
        h.pressed = self.clock()
        if not self.x.key_in(viewer, 'ctrl+c'):
            h.pressed = None
            return 'not_in_front'
        until = self.mono() + t['picture_copy']
        uris = self.x.clipboard_files()
        while not uris:
            if self.mono() >= until:
                return 'not_copied'
            self.sleep(0.1)
            uris = self.x.clipboard_files()
        status, data, size, left = self.pictures.take(uris, h.pressed, self.sleep)
        h.pressed = None
        if left:
            self.log('picture_left')         # our copy could not be deleted
        if status == 'copied':
            status = fits(size, shown)
        if status == 'copied':
            h.opened = (data, size)
        return status

    def _close_viewer(self, viewer):
        try:
            if viewer is not None and self.x.key_in(viewer, 'Escape'):
                until = self.mono() + self.cal['timing']['window_close']
                while _window(viewer) in {_window(w) for w in self.x.windows()} and self.mono() < until:
                    self.sleep(0.1)
        except (OSError, RuntimeError):
            pass
        self._uncover()                      # still there, or another one: as for any window a click opened

    def _late_copy(self, h):
        """Ctrl+C was pressed and nothing came of it in time: the file may have come
        since, and must not stay. It is known by the clipboard only (no
        directory is searched), so one that comes later still does stay: the
        log then says 'none'. The clipboard is emptied."""
        try:
            if h.pressed is not None:
                uris = self.x.clipboard_files()
                status, _, _, left = self.pictures.take(uris, h.pressed, self.sleep) if uris else ('none', None, None, False)
                self.log('picture_late', status='left' if left else 'deleted' if status in ('copied', 'size', 'format') else status)
            self.x.set_clipboard(' ')        # not the address of a file that is gone
        except (OSError, RuntimeError, ValueError):
            if h.pressed is not None:
                self.log('picture_late', status='error')
        h.pressed = None

    def _picture_done(self, h, status, start=None):
        h.done = True
        self.log('picture', status=status, len=len(h.opened[0]) if h.opened else None,
                 ms=None if start is None else (self.mono() - start) * 1000)

    def _windows(self):
        """The windows there are, but for those put behind the main one."""
        return [w for w in self.x.windows() if self.stuck.get(_window(w), 0) < CLOSE_TRIES]

    def _capture(self):
        """A frame of the main window: what a click on a card opened, late
        perhaps, is closed first, or it would be read as the chat."""
        img = self.x.capture()
        return self.x.capture() if self._uncover() else img

    def _uncover(self):
        """_close_opened until nothing is left to close. -> whether there was."""
        n = 0
        while n <= CLOSE_TRIES and self._close_opened():
            n += 1
        return n > 0

    def _park(self):
        """A chat left open raises no badge for what comes in: when a window
        opened by a card took the keys, once more without it."""
        if not self.nav.park() and self._uncover():
            self.nav.park()

    def _close_opened(self):
        """A click on a card may open a window, at once or some seconds later (none
        seen so far; other cards, or the system's browser turned off in WeChat's
        settings, may), and under one nothing can be read: a
        window that was not there before the click is closed; one that does not
        close is put behind the main window and no longer counted. Nothing is
        closed while the main window of before is gone, nor a login window (they
        are not ours to close). -> whether there was one to close."""
        if self.opened is None and not self.stuck:
            return False
        wins = self.x.windows()
        now = {_window(w) for w in wins}
        self.stuck = {w: n for w, n in self.stuck.items() if w in now}
        if any(n >= CLOSE_TRIES for n in self.stuck.values()):
            for w in health.mains([w for w in wins if _window(w) not in self.stuck], self.cal)[:1]:
                self.x.activate(w)
        if self.opened is None:
            return False
        at, before = self.opened
        late = self.mono() - at > self.cal['timing']['opened_watch']
        known, mains = {_window(w) for w in before}, {_window(w) for w in health.mains(before, self.cal)}
        new = [w for w in wins if _window(w) not in known and min(w.w, w.h) >= self.cal['windows']['min_side']
               and self.stuck.get(_window(w), 0) < CLOSE_TRIES] if mains & now else []
        if late and not new:
            self.opened = None
        closed = False
        for w in new:
            if health.is_login(w, self.cal):
                # Logging out, the login window may be there a moment before the main one has gone.
                self.nav.pause(2)
                if (not mains & {_window(o) for o in self.x.windows()}
                        or health.login_shown(self.x.capture(), w, self.cal)):
                    continue
            self._close(w)
            closed = True
        return closed

    def _close(self, win):
        sc = self.cal['search']
        if win.wid not in self.stuck and sc['popup_min_w'] <= win.w <= sc['popup_max_w']:
            self.x.key('Escape')           # as wide as the search popup, whose Escape the window took
        else:
            self.x.close_window(win)
        until = self.mono() + self.cal['timing']['window_close']
        while True:
            self.nav.pause(2)              # what was under it is drawn again
            if _window(win) not in {_window(w) for w in self.x.windows()}:
                self.stuck.pop(_window(win), None)
                self.log('window', status='closed')
                return
            if self.mono() >= until:
                break
        n = self.stuck[_window(win)] = self.stuck.get(_window(win), 0) + 1
        self.log('window', status='not_closed', count=n)

    def _ask_transcripts(self, account, voice=None):
        """Click 转文字 beside the topmost voice without a transcript: WeChat
        then writes one for it and for every such voice below it (`voice`:
        beside the voice with that box, which failed). The button is found,
        then found again unchanged in a fresh frame just before the click, so
        nothing else is ever clicked. -> whether it was."""
        wait, now = self.waits[account], self.mono()
        if wait.pressed is not None and now - wait.pressed < self.cal['timing']['button_again']:
            return True
        img = self._capture()
        box = bubbles.transcribe_button(img, self.ocr, self.cal, voice)
        if box is None:
            return False
        # A message that came in meanwhile moves everything: the button must still be there.
        if not (fr.crop(self.x.capture(), box) == fr.crop(img, box)).all():
            return False
        self.x.click((box[0] + box[2]) // 2, (box[1] + box[3]) // 2)
        wait.pressed = now
        self.log('transcribe')
        self.nav.pause()
        return True

    def _visible(self, group=False):
        img = self._capture()
        self.last_chat = fr.crop(img, self.cal['regions']['chat']).copy()
        items = bubbles.read_items(img, self.ocr, self.cal, self.emoji, group)
        return [(self.hasher.entry(i), i) for i in items]

    def _newer_before_send(self, account):
        """checkNewer: the chat is open, nothing pasted yet. Reads it once; True
        when that reported a message of the peer's or holds one back (Wait: its
        event follows). A gap (a low-confidence text included) is not: no turn
        would follow it, and she sees it as a gap in her next turn anyway.
        Recalls and our own bubbles are not."""
        kinds = self.read_conversation(account, None)
        return any(k in NEWER for k in kinds) or account in self.waits

    def _unchanged(self, img):
        chat, last = fr.crop(img, self.cal['regions']['chat']), self.last_chat
        return last is not None and chat.shape == last.shape and bool((chat == last).all())

    def _reread(self, account):
        """Once, just before parking: a message that came in while the chat
        was open raises no badge, so look again if the chat area changed."""
        if self._unchanged(self._capture()):
            return
        self.log('reread')
        self.read_conversation(account, None)

    def read_conversation(self, account, badge):
        """Align what is on screen with the account's tail and emit events.
        -> the kinds of the events emitted, in order."""
        tail = self.tails.get(account)
        group = attribution.is_group(account)
        if group:
            self._saw_group(account)
        elif account in self.waits:
            badge = (badge or 0) + self.waits[account].lefts     # the held ones were read before
        pairs = self._visible(group)
        key = lambda p: p[0]
        pages = 0
        max_pages = self.cal['timing']['max_scroll_pages']
        seen = self.looks.get(account, [])
        seen = [None] * (len(tail) - len(seen)) + seen

        def alike(a, b):
            return dedup.alike(a, [p[1].look for p in b], **self.cal['alike'])

        def align(badge, can_scroll):
            return dedup.align(tail, [p[0] for p in pairs], badge, can_scroll,
                               lambda k: alike(seen[len(seen) - k:], pairs[:k]))
        a = align(badge, pages < max_pages)
        while a.need_more:
            self.nav.scroll_chat('up')
            pages += 1
            upper = self._visible(group)
            merged, overlap = dedup.stitch(upper, pairs, key, lambda x, y: alike([p[1].look for p in x], y))
            if overlap == 0 or len(merged) == len(pairs):
                a = align(badge, False)
                break
            pairs = merged
            a = align(badge, pages < max_pages)
        if a.gap and account in self.waits:
            # Fewer than were held before (one was recalled): the tail alone still says where the new ones begin.
            alone = align(None, False)
            a = a if alone.gap else alone
            wait = self.waits[account]
            if a.gap and wait.failed < 5:
                # Transcripts coming in move the pages while they are scrolled: look again before calling it a gap.
                wait.failed += 1
                wait.settling = True
                for _ in range(pages + 1 if pages else 0):
                    self.nav.scroll_chat('down')
                return []
        # Groups are read as they are: nothing is waited for or clicked there.
        count, do, facts = (len(pairs) - a.start, None, {}) if group else self._hold(account, pairs[a.start:])
        done = self._do(account, do)
        for _ in range(pages + 1 if pages else 0):
            self.nav.scroll_chat('down')     # back to the newest messages
        if pages and not done:
            self._do(account, do)
        end = a.start + count
        # Read before anything is reported: a failing OCR then leaves all of it for the next look.
        new = [(entry, item if group else self._read_more(item, facts[i])) for i, (entry, item) in enumerate(pairs[a.start:end])]
        if a.baseline:
            self.log('baseline', count=len(pairs))
        kinds = []
        if a.gap:
            self.events.append(account, 'gap', **self._group(account))
            self.log('gap', count=len(pairs) - a.start)
            kinds.append('gap')
        visible, looks = [p[0] for p in pairs[:end]], [p[1].look for p in pairs[:end]]
        if a.recall is not None:
            # a message in the tail was recalled: the line stands in its place
            kinds.append(self._emit(account, *pairs[a.recall]))
            self._set_tail(account, tail[:len(tail) - a.start] + visible, seen[:len(tail) - a.start] + looks)
        for entry, item in new:
            kinds.append(self._emit(account, entry, item))
        if a.recall is None:
            k = 0 if a.gap or a.baseline or not tail else a.start     # the overlap: seen now, as it looks now
            self._set_tail(account, tail[:len(tail) - k] * bool(k) + visible, seen[:len(tail) - k] * bool(k) + looks)
        if new:
            self.last_recv = self.clock()
        return [k for k in kinds if k]

    def _set_tail(self, account, entries, looks):
        self.tails.set(account, entries)
        self.looks[account] = looks[-len(self.tails.get(account)):] if entries else []

    def _read_more(self, item, h):
        """A new message with what is read only once: a voice's transcript, a
        card's lines (of our own too: is it a file?) and a file's bytes."""
        if item.side == bubbles.RIGHT and item.kind == 'card':
            return replace(item, card=bubbles.read_card(item, self.ocr, self.cal))
        if item.side == bubbles.LEFT and item.kind == 'voice':
            return replace(item, transcript=bubbles.read_transcript(item, self.ocr, self.cal))
        if item.side == bubbles.LEFT and item.kind == 'card':
            return replace(item, card=dict(h.card, url=h.url) if h.url else h.card, file=h.file)
        if item.side == bubbles.LEFT and item.kind == 'image':
            return replace(item, opened=h.opened)
        return item

    def _saw_group(self, account):
        g = {'account': account, 'title': attribution.group_name(account),
             'lastSeen': iso(self.clock())}
        count = self.nav.member_counts.get(account)
        if count is not None:
            g['memberCount'] = count
        with self.groups_lock:
            self.groups[account] = g

    def _group(self, account, item=None):
        """The `group` field of a group chat's event ({} for a private chat):
        speaker and mentionsSelf belong to a person's message only; system
        says the event comes from a centred system line (a recall), which
        never has a speaker."""
        if not attribution.is_group(account):
            return {}
        g = {'title': attribution.group_name(account),
             'speaker': item.speaker if item is not None else None,
             'system': item is not None and item.side == bubbles.CENTER,
             'mentionsSelf': bool(item is not None and item.kind == 'text'
                                  and attribution.mentions_self(item.text, self.cfg.get('self_nicknames')))}
        count = self.nav.member_counts.get(account)
        if count is not None:
            g['memberCount'] = count
        return {'group': g}

    def _emit(self, account, entry, item):
        if item.side == bubbles.RIGHT:
            if item.kind == 'text':
                digest = own_digest(self.hasher, item.text)
            elif item.kind == 'card' and (item.card or {}).get('type') in (None, 'file'):
                digest = own_file(self.hasher)
            else:
                digest = entry[2]
            if not self.own.consume(account, digest):
                self.events.append(account, 'self_sent_elsewhere', **self._group(account))
                return 'self_sent_elsewhere'
            return None
        if item.kind == 'recall':
            self.events.append(account, 'recall', ocrConfidence=item.conf, **self._group(account, item))
            return 'recall'
        elif (item.side == bubbles.LEFT and item.kind == 'text'
              and (item.conf is None or item.conf < self.cal['bubbles']['text_min_conf'])):
            # Not sure it is what they wrote: never pass it on as their words.
            self.events.append(account, 'gap', **self._group(account))
            self.log('low_conf', kind=item.kind, conf=item.conf)
            return 'gap'
        elif item.side == bubbles.LEFT and item.kind in EMIT_LEFT:
            fields = {}
            if item.kind == 'text':
                fields = {'text': item.text, 'ocrConfidence': item.conf}
                if item.quote is not None:
                    fields['quote'] = dict(item.quote)
            elif item.kind in ('image', 'sticker'):
                fields = {'mediaId': self._keep_media(item)}
                if item.opened is not None:
                    data, (w, h) = item.opened
                    mid = self._keep(item.kind, data)
                    fields['opened'] = {'mediaId': mid, 'width': w, 'height': h} if mid else None
            elif item.kind == 'voice':
                fields = {'ocrConfidence': item.conf}
                if item.voice_seconds is not None:
                    fields['voiceSeconds'] = item.voice_seconds
                fields['transcript'] = item.transcript
            elif item.kind == 'card':
                fields = {'card': item.card}
                if item.file is not None:
                    fields['mediaId'] = self._keep(item.kind, item.file)
            self.events.append(account, item.kind, **fields, **self._group(account, item))
            return item.kind
        else:
            self.log('not_emitted', kind=item.kind)
        return None

    def _keep_media(self, item):
        """The mediaId of the thumbnail of a peer's image or sticker, or None
        (no crop, or the store is full: counted and logged, never the picture)."""
        if item.crop is None:
            return None
        return self._keep(item.kind, fr.png_bytes(item.crop))

    def _keep(self, kind, data):
        mid = self.media.put(data)
        if mid is None:
            self.log('media_full', kind=kind, count=self.media.stats()['refused'])
        return mid

    def _heartbeat(self, state):
        now = self.mono()
        if self.last_heartbeat is not None and now - self.last_heartbeat < self.cal['timing']['heartbeat']:
            return
        self.last_heartbeat = now
        st, since = self.tracker.snapshot()
        store.write_json(os.path.join(self.cfg['state_dir'], 'heartbeat.json'), {
            'at': iso(self.clock()), 'state': st, 'since': iso(since),
            'lastRecv': iso(self.last_recv) if self.last_recv else None,
            'lastSend': iso(self.last_send) if self.last_send else None,
        })
        fr.prune_shots(self.cfg['shot_dir'], self.cfg['shot_ttl'], self.clock())
        self.log('heartbeat', state=st)

    def run(self):
        tick = self.cal['timing']['tick']
        while not self.stop.is_set():
            t0 = self.mono()
            try:
                self.tick()
            except Exception as e:   # the loop must not die; log the type only
                self.log('tick_error', reason=type(e).__name__)
            self.stop.wait(max(0.0, tick - (self.mono() - t0)))


class Api:
    """Adapter between server.py and the Driver."""

    def __init__(self, driver):
        self.d = driver

    def health(self):
        return self.d.health()

    def state(self):
        return self.d.state()

    def events(self, after, wait):
        return self.d.events_since(after, wait)

    def send(self, account, text, send_id, check_newer=False):
        return self.d.send(account, text, send_id, check_newer)

    def media(self, media_id):
        return self.d.media_take(media_id)


def main(argv=None):
    import server
    from xbackend import XdotoolBackend
    p = argparse.ArgumentParser(prog='wxscreen')
    p.add_argument('--config', help='JSON file overriding config.DEFAULTS')
    p.add_argument('--fake', action='store_true',
                   help='TEST ONLY: a synthetic screen scripted on stdin (fake.py), no X, no OCR')
    args = p.parse_args(argv)
    cfg = config.load(args.config)
    if args.fake:
        import fake
        driver = fake.make_driver(cfg)
    else:
        backend = XdotoolBackend(cfg['display'], cfg['fb_path'],
                                 rest=CALIBRATION['windows']['pointer_rest'])
        driver = Driver(cfg, backend, load_engine(cfg['ocr_engine']))
    os.makedirs(os.path.dirname(cfg['socket_path']), mode=0o700, exist_ok=True)
    srv = server.serve_in_thread(cfg['socket_path'], Api(driver), cfg['socket_mode'])
    signal.signal(signal.SIGTERM, lambda *_: driver.stop.set())
    signal.signal(signal.SIGINT, lambda *_: driver.stop.set())
    driver.log('start', status=config.VERSION.replace('.', '_'))
    try:
        driver.run()
    finally:
        srv.shutdown()
        srv.server_close()
        try:
            os.unlink(cfg['socket_path'])
        except OSError:
            pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
