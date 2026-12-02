"""Send state machine (plan §2.4, §2.5).

  precheck: LOGGED_IN, open the chat by remark code, title must attribute
            to exactly that account, input box empty (cleared once if not)
  paste:    clipboard + ctrl+v (no IME, no xdotool type)
  readback: OCR the input box; similarity < 0.9 -> clear it, failed
  commit:   persist 'unknown' (fsync) BEFORE pressing Enter
  observe:  up to 15 s for a new right bubble with the same text
            red exclamation / "拒收" line          -> failed
            no marker for 3 s in a row              -> sent
            spinner / nothing / state lost / timeout -> unknown
A sendId is attempted at most once: a second call returns the first result.
A record still 'attempting' at start-up never reached Enter and becomes
failed; 'unknown' stays unknown forever. Nothing is ever resent.
Ledger and logs hold length and HMAC only, never the text.
"""

import difflib
import threading
import time

import bubbles
import health
import store
from dedup import normalize
from ocr import OcrUnavailable

SENT, FAILED, UNKNOWN = 'sent', 'failed', 'unknown'
ATTEMPTING = 'attempting'
REJECT_MARK = '拒收'


def similarity(a, b):
    a, b = normalize(a), normalize(b)
    if not a and not b:
        return 1.0
    return difflib.SequenceMatcher(None, a, b).ratio()


class SendLedger:
    """sendId -> {status, reason, at, len, hmac}; persisted on every change."""

    def __init__(self, path, clock=time.time, keep=30 * 24 * 3600):
        self.path = path
        self.clock = clock
        self.keep = keep
        self.lock = threading.Lock()
        self.recs = store.read_json(path, {})
        changed = False
        for rec in self.recs.values():
            if rec.get('status') == ATTEMPTING:
                rec['status'], rec['reason'] = FAILED, 'interrupted_before_enter'
                changed = True
        if changed:
            self._save()

    def _save(self):
        now = self.clock()
        self.recs = {k: v for k, v in self.recs.items() if now - v.get('at', now) <= self.keep}
        store.write_json(self.path, self.recs)

    def get(self, send_id):
        with self.lock:
            rec = self.recs.get(send_id)
            return dict(rec) if rec else None

    def claim(self, send_id, length, digest):
        """Create the record; False when the sendId was already used."""
        with self.lock:
            if send_id in self.recs:
                return False
            self.recs[send_id] = {'status': ATTEMPTING, 'at': self.clock(),
                                  'len': length, 'hmac': digest}
            self._save()
            return True

    def set(self, send_id, status, reason=None):
        with self.lock:
            rec = self.recs[send_id]
            rec['status'] = status
            if reason:
                rec['reason'] = reason
            else:
                rec.pop('reason', None)
            self._save()


def result_of(send_id, rec):
    status = rec['status']
    if status == ATTEMPTING:
        status, reason = UNKNOWN, 'in_progress'
    else:
        reason = rec.get('reason')
    out = {'sendId': send_id, 'status': status}
    if reason:
        out['reason'] = reason
    return out


class Sender:
    def __init__(self, backend, ocr, nav, cal, ledger, own_sends, hasher,
                 check_state, log, clock=time.monotonic, sleep=time.sleep):
        self.x = backend
        self.ocr = ocr
        self.nav = nav
        self.cal = cal
        self.ledger = ledger
        self.own = own_sends
        self.hasher = hasher
        self.check_state = check_state   # () -> state, re-reads the screen
        self.log = log
        self.clock = clock
        self.sleep = sleep

    def send(self, account, text, send_id):
        """Returns (result dict, opened) where opened says the chat for
        account was opened and attributed (so the caller can read it)."""
        rec = self.ledger.get(send_id)
        if rec:
            return result_of(send_id, rec), False
        digest = self.hasher.digest(text)
        if not self.ledger.claim(send_id, len(text), digest):
            return result_of(send_id, self.ledger.get(send_id)), False
        t0 = self.clock()
        state = {'entered': False, 'opened': False}
        try:
            status, reason = self._attempt(account, text, digest, send_id, state)
        except OcrUnavailable:
            status, reason = (UNKNOWN, 'ocr_unavailable') if state['entered'] else (FAILED, 'ocr_unavailable')
        except Exception as e:  # never let a crash turn into a resend
            status = UNKNOWN if state['entered'] else FAILED
            reason = 'error_' + type(e).__name__
            if not state['entered']:
                self._safe_clear()
        self.ledger.set(send_id, status, reason)
        self.log('send', status=status, reason=reason, len=len(text), hmac=digest,
                 ms=int((self.clock() - t0) * 1000))
        return result_of(send_id, self.ledger.get(send_id)), state['opened']

    def refuse(self, send_id, text, reason):
        """Record a send that is refused before any screen action."""
        digest = self.hasher.digest(text)
        if self.ledger.claim(send_id, len(text), digest):
            self.ledger.set(send_id, FAILED, reason)
            self.log('send', status=FAILED, reason=reason, len=len(text), hmac=digest, ms=0)
        return result_of(send_id, self.ledger.get(send_id))

    def _safe_clear(self):
        try:
            self.nav.clear_input()
        except Exception:
            pass

    def _attempt(self, account, text, digest, send_id, st):
        if self.check_state() != health.LOGGED_IN:
            return FAILED, 'not_logged_in'
        self.nav.open_account(account)
        img = self.x.capture()
        if not self.nav.attribution(img, expect=account).ok:
            return FAILED, 'attribution'
        st['opened'] = True

        if self.nav.input_text(img).text.strip():
            self.nav.clear_input()
            if self.nav.input_text(self.x.capture()).text.strip():
                return FAILED, 'input_not_empty'

        self.nav.focus_input()
        self.x.set_clipboard(text)
        self.x.key('ctrl+v')
        self.nav.pause(2)
        img = self.x.capture()
        read = self.nav.input_text(img).text
        if similarity(read, text) < self.cal['ocr']['readback_min_similarity']:
            self.nav.clear_input()
            return FAILED, 'readback_mismatch'

        before = _signature(bubbles.segment(img, self.cal))
        if self.check_state() != health.LOGGED_IN:
            self.nav.clear_input()
            return FAILED, 'not_logged_in'

        # Commit point: durable 'unknown' first, then the key press.
        self.ledger.set(send_id, UNKNOWN, 'pending')
        self.own.add(account, digest)
        st['entered'] = True
        self.x.key('Return')
        return self._observe(text, before)

    def _observe(self, text, before):
        t = self.cal['timing']
        deadline = self.clock() + t['send_observe']
        clean_since = None
        while self.clock() < deadline:
            self.sleep(t['send_poll'])
            if self.check_state() != health.LOGGED_IN:
                return UNKNOWN, 'state_lost'
            img = self.x.capture()
            blocks = bubbles.segment(img, self.cal)
            if _signature(blocks) == before:
                continue
            idx = _last_right_text(blocks)
            if idx is None:
                continue
            mine = blocks[idx]
            res = self.ocr.read(img, bubbles.inner(mine.box, self.cal['bubbles']['text_pad']))
            if similarity(res.text, text) < self.cal['ocr']['send_match_min_similarity']:
                clean_since = None
                continue
            for b in blocks[idx + 1:]:
                if b.kind == 'system' and REJECT_MARK in self.ocr.read(img, b.box).text:
                    return FAILED, 'rejected'
            marker = bubbles.send_marker(img, mine.box, self.cal)
            if marker == 'error':
                return FAILED, 'exclamation'
            if marker == 'spinner':
                clean_since = None
                continue
            now = self.clock()
            if clean_since is None:
                clean_since = now
            if now - clean_since >= t['send_clean_hold']:
                return SENT, None
        return UNKNOWN, 'timeout'


def _signature(blocks):
    return tuple((b.side, b.kind, b.box) for b in blocks)


def _last_right_text(blocks):
    for i in range(len(blocks) - 1, -1, -1):
        if blocks[i].side == bubbles.RIGHT and blocks[i].kind == 'text':
            return i
    return None
