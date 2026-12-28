"""Send state machine (plan §2.4, §2.5).

  precheck: LOGGED_IN, open the chat by remark code, title must attribute
            to exactly that account, input box empty (cleared once if not)
  paste:    clipboard + ctrl+v (no IME, no xdotool type)
  readback: OCR the input box; similarity < 0.9 -> clear it, failed
            (small emoji [名称] are wildcards on both sides, see similarity)
  commit:   persist 'unknown' (fsync) BEFORE pressing Enter
  observe:  up to 15 s for a new right bubble with the same text
            red exclamation / "拒收" line          -> failed
            no marker for 3 s in a row              -> sent
            spinner / nothing / state lost / timeout -> unknown
A sendId is attempted at most once: a second call returns the first result.
A record still 'attempting' at start-up never reached Enter and becomes
failed; 'unknown' stays unknown forever. Nothing is ever resent.
Ledger and logs hold length and HMAC only, never the text.

A file (outfile.OutFile) goes the same way, looked at by filelook.py:
  readback: exactly its card (name, size) waits in the input box, else failed
  observe:  sent only when its new card at the bottom right says for 3 s in a
            row that it has gone out; anything else (still going up, a mark
            nobody has seen yet, not sure it is the new one) -> unknown, after
            a time that grows with its size. Never failed once Enter is pressed.
"""

import difflib
import threading
import time

import bubbles
import emoji
import health
import store
from dedup import normalize
from filelook import FileLook
from ocr import OcrTap, OcrUnavailable
from outfile import OutFile, placed

SENT, FAILED, UNKNOWN = 'sent', 'failed', 'unknown'
ATTEMPTING = 'attempting'
REJECT_MARK = '拒收'


def similarity(a, b):
    """Each [名称] token counts as one wildcard character on both sides:
    the screen shows a small emoji as a picture, read back as [名称] only
    when a template knows it ([表情] otherwise). The rest must match."""
    a, b = normalize(emoji.wildcard(a)), normalize(emoji.wildcard(b))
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
                 check_state, log, clock=time.monotonic, sleep=time.sleep, templates=None,
                 out_dir=None):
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
        self.templates = templates if templates is not None else emoji.Templates()
        self.file_look = FileLook(ocr, cal)
        self.out_dir = out_dir

    def send(self, account, text, send_id, before_paste=None):
        """Returns (result dict, opened) where opened says the chat for
        account was opened and attributed (so the caller can read it).
        before_paste (checkNewer): called once the chat is open, before
        anything is pasted; True -> failed/newer_messages, nothing typed.
        `text` may be an OutFile."""
        rec = self.ledger.get(send_id)
        if rec:
            return result_of(send_id, rec), False
        digest = self._digest(text)
        if not self.ledger.claim(send_id, len(text), digest):
            return result_of(send_id, self.ledger.get(send_id)), False
        t0 = self.clock()
        state = {'entered': False, 'opened': False}
        try:
            attempt = self._attempt_file if isinstance(text, OutFile) else self._attempt
            status, reason = attempt(account, text, digest, send_id, state, before_paste)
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
        digest = self._digest(text)
        if self.ledger.claim(send_id, len(text), digest):
            self.ledger.set(send_id, FAILED, reason)
            self.log('send', status=FAILED, reason=reason, len=len(text), hmac=digest, ms=0)
        return result_of(send_id, self.ledger.get(send_id))

    def _digest(self, text):
        return self.hasher.digest(text.fingerprint() if isinstance(text, OutFile) else text)

    def _safe_clear(self):
        try:
            self.nav.clear_input()
        except Exception:
            pass

    def _open(self, account, st, before_paste):
        """The chat of this account open and its input box empty -> None, or
        why not (status, reason)."""
        if self.check_state() != health.LOGGED_IN:
            return FAILED, 'not_logged_in'
        self.nav.open_account(account)
        img = self.x.capture()
        if not self.nav.attribution(img, expect=account).ok:
            return FAILED, 'attribution'
        st['opened'] = True
        if before_paste is not None and before_paste():
            return FAILED, 'newer_messages'

        if self.nav.input_text(img).text.strip():
            self.nav.clear_input()
            if self.nav.input_text(self.x.capture()).text.strip():
                return FAILED, 'input_not_empty'
        return None

    def _attempt(self, account, text, digest, send_id, st, before_paste=None):
        refused = self._open(account, st, before_paste)
        if refused:
            return refused
        self.nav.focus_input()
        self.x.set_clipboard(text)
        self.x.key('ctrl+v')
        self.nav.pause(2)
        img = self.x.capture()
        tap = OcrTap(self.ocr)
        read = bubbles.read_text_box(img, self.cal['regions']['input_text'],
                                     self.cal['input']['color'], tap, self.cal, self.templates)
        if tap.confidence is not None:
            self.log('ocr', kind='input', conf=tap.confidence)   # readback: the number only
        if similarity(read, text) < self.cal['ocr']['readback_min_similarity']:
            self.nav.clear_input()
            return FAILED, 'readback_mismatch'

        before = _signature(bubbles.segment(img, self.cal))
        if self.check_state() != health.LOGGED_IN:
            self.nav.clear_input()
            return FAILED, 'not_logged_in'

        # Commit point: durable 'unknown' first, then the key press.
        self.ledger.set(send_id, UNKNOWN, 'pending')
        self.own.add(account, own_digest(self.hasher, text))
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
            seen = bubbles.read_text_box(img, bubbles.inner(mine.box, self.cal['bubbles']['text_pad']),
                                         self.cal['bubbles']['green'], self.ocr, self.cal, self.templates)
            if similarity(seen, text) < self.cal['ocr']['send_match_min_similarity']:
                clean_since = None
                continue
            for b in blocks[idx + 1:]:
                if b.kind == 'system' and REJECT_MARK in self.ocr.read(
                        img, bubbles.inner(b.box, -self.cal['bubbles']['system_pad'])).text:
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

    def _attempt_file(self, account, file, digest, send_id, st, before_paste=None):
        refused = self._open(account, st, before_paste)
        if refused:
            return refused
        with placed(self.out_dir, file) as path:
            self.nav.focus_input()
            self.x.set_clipboard_file(path)
            self.x.key('ctrl+v')
            deadline = self.clock() + self.cal['timing']['file_paste']
            while True:
                self.nav.pause()
                img = self.x.capture()
                pasted = self.file_look.pasted(img, file)
                if pasted or self.clock() >= deadline:
                    break
            if not pasted:
                reason = 'readback_mismatch'
            elif self.check_state() != health.LOGGED_IN:
                reason = 'not_logged_in'
            elif not self.nav.attribution(img, expect=account).ok:       # a file cannot be read back like a text: look twice
                reason = 'attribution'
            else:
                reason = None
            if reason:
                self.nav.clear_input()
                return FAILED, reason
            # Commit point, as for a text.
            self.ledger.set(send_id, UNKNOWN, 'pending')
            self.own.add(account, own_file(self.hasher))
            st['entered'] = True
            self.x.key('Return')
            return self._observe_file(file, img)

    def _observe_file(self, file, before):
        t = self.cal['timing']
        deadline = self.clock() + t['file_observe'] + len(file) / t['file_rate']
        clean_since = None
        while self.clock() < deadline:
            self.sleep(t['send_poll'])
            if self.check_state() != health.LOGGED_IN:
                return UNKNOWN, 'state_lost'
            if self.file_look.bubble(self.x.capture(), before, file) != 'clean':
                clean_since = None
                continue
            now = self.clock()
            if clean_since is None:
                clean_since = now
            if now - clean_since >= t['send_clean_hold']:
                return SENT, None
        return UNKNOWN, 'timeout'


def own_digest(hasher, text):
    """What OwnSends keeps for a text we typed and compares with our own
    bubble's reading: emoji tokens as wildcards (a text without one hashes
    as before)."""
    return hasher.digest(emoji.wildcard(text))


def own_file(hasher):
    """The same for a file: a card's name is not in its entry (dedup), so one
    sent file accounts for one file card of ours, whichever it is."""
    return hasher.digest('own file card')


def _signature(blocks):
    return tuple((b.side, b.kind, b.box) for b in blocks)


def _last_right_text(blocks):
    for i in range(len(blocks) - 1, -1, -1):
        if blocks[i].side == bubbles.RIGHT and blocks[i].kind == 'text':
            return i
    return None
