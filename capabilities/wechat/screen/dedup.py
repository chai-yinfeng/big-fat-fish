"""Cross-scroll de-duplication (plan §2.2 step 7).

WeChat shows no message ids. Each account keeps a "tail": its last 30
entries (side, kind, HMAC(normalised text)). The visible messages are
aligned against the tail by the longest "tail suffix == visible prefix";
everything after the overlap is new.

- Repeated identical messages ("好", "好") are ambiguous; when the unread
  badge count is known, the overlap that yields exactly that many new
  left-side (peer) messages wins.
- When the visible screen does not reach back to the tail (or yields fewer
  new items than the badge says), the caller scrolls up and stitches the
  pages by their overlap; when that is impossible the result is a gap:
  report it, never guess.
- Right-side entries that this driver did not send are reported as
  self_sent_elsewhere (someone used the account from the phone).

Only HMACs are stored. The key comes from a 0600 file.
"""

import hashlib
import hmac
import os
import stat
import threading
import time
import unicodedata
from dataclasses import dataclass

import frame
import store

MIN_KEY_BYTES = 16


def load_hmac_key(path):
    st = os.stat(path)
    if not stat.S_ISREG(st.st_mode):
        raise ValueError('HMAC key is not a regular file')
    if st.st_mode & 0o077:
        raise PermissionError('HMAC key file must be mode 0600 (no group/other access)')
    with open(path, 'rb') as f:
        key = f.read().strip()
    if len(key) < MIN_KEY_BYTES:
        raise ValueError('HMAC key too short (need >= %d bytes)' % MIN_KEY_BYTES)
    return key


def normalize(text):
    text = unicodedata.normalize('NFKC', text or '')
    return ''.join(text.split())


class Hasher:
    def __init__(self, key):
        self._key = key

    def digest(self, text):
        return hmac.new(self._key, normalize(text).encode('utf-8'), hashlib.sha256).hexdigest()[:32]

    def entry(self, item):
        """(side, kind, hmac) for a bubbles.Item. What of a message may look
        different later is not part of it: a voice's transcript, a picture that
        has loaded since, a card's or file's content, thumbnail and download
        state. An animated sticker may look like a picture in some frames, so
        both are one kind here."""
        if item.kind == 'voice':
            payload = 'voice:%s' % item.voice_seconds
        elif item.kind in ('text', 'recall', 'system'):
            payload = item.text
        else:
            payload = ''
        if getattr(item, 'speaker', None):     # group chats: who said it is part of it
            payload = 'speaker:%s\x00%s' % (item.speaker, payload)
        return (item.side, 'image' if item.kind == 'sticker' else item.kind, self.digest(payload))


@dataclass(frozen=True)
class Alignment:
    start: int          # index into visible where new items begin
    gap: bool = False
    need_more: bool = False
    baseline: bool = False
    recall: int = None  # index into visible of a recall line that replaced a tail entry


def alike(a, b, max_size_diff, max_bits):
    """How far two equally long runs of looks (bubbles.Item.look) show the
    same things: +1 for each pair that does (texts do: their hashes have
    said it already), -1 for each that does not, 0 where one is unknown."""
    score = 0
    for x, y in zip(a, b):
        if x is not None and y is not None:
            same = x == y or (isinstance(x, tuple) and isinstance(y, tuple)
                              and abs(x[0] - y[0]) <= max_size_diff and abs(x[1] - y[1]) <= max_size_diff
                              and frame.hamming(x[2], y[2]) <= max_bits)
            score += 1 if same else -1
    return score


def align(tail, visible, badge=None, can_scroll=False, score=lambda k: 0):
    """badge: the unread count, which counts the peer's (left) messages
    only; our own right-side bubbles and centred lines never raise it.
    score(k): how well an overlap of k fits by its looks (`alike`): pictures
    and cards have no text to tell one from the next. Below 0 it is none."""
    tail = [tuple(e) for e in tail]
    visible = [tuple(e) for e in visible]
    n, m = len(tail), len(visible)
    lefts = [i for i, e in enumerate(visible) if e[0] == 'left']

    def new_lefts(k):
        return sum(1 for i in lefts if i >= k)

    def from_badge():
        return lefts[-badge] if 0 < badge <= len(lefts) else (m if badge == 0 else 0)

    if n == 0:
        if badge is None:
            return Alignment(m, baseline=True)          # nothing to compare with
        if badge <= len(lefts):
            return Alignment(from_badge())
        if can_scroll:
            return Alignment(0, need_more=True)
        return Alignment(0, gap=True)
    cands = [k for k in range(min(n, m), 0, -1) if tail[n - k:] == visible[:k]]
    if not cands:
        r = _recalled(tail, visible)
        if r is not None and (badge is None or new_lefts(r[0]) >= badge):
            return Alignment(r[0], recall=r[1])
    enough = [k for k in cands if score(k) >= 0 and (badge is None or new_lefts(k) >= badge)]
    if enough:
        return Alignment(max(enough, key=lambda k: (score(k), k)))     # the longest also comes closest to the badge
    if can_scroll:
        return Alignment(cands[0] if cands else 0, need_more=True)
    if badge is not None:
        return Alignment(from_badge(), gap=True)
    return Alignment(m, gap=True)


def _recalled(tail, visible):
    """(k, j) when exactly one overlap k matches with a single difference:
    visible[j] is a recall line where the tail had a person's message (WeChat
    puts the line in its place). At least one other entry must match; None
    when there is no such overlap or more than one."""
    n, m = len(tail), len(visible)
    found = []
    for k in range(min(n, m), 1, -1):
        diff = [j for j in range(k) if tail[n - k + j] != visible[j]]
        if len(diff) != 1:
            continue
        j = diff[0]
        if visible[j][:2] == ('center', 'recall') and tail[n - k + j][0] in ('left', 'right'):
            found.append((k, j))
    return found[0] if len(found) == 1 else None


def stitch(upper, lower, key=lambda x: x, score=lambda a, b: 0):
    """Merge an upper (older) page onto a lower page by an overlap (upper
    suffix == lower prefix): of several, the one that fits best by its looks
    (score of the two overlapping runs, not below 0), then the longest. Returns
    (merged, overlap); overlap 0 means the pages could not be joined."""
    ku, kl = [key(x) for x in upper], [key(x) for x in lower]
    fits = [(score(upper[len(ku) - k:], lower[:k]), k)
            for k in range(min(len(ku), len(kl)), 0, -1) if ku[len(ku) - k:] == kl[:k]]
    best = max((f for f in fits if f[0] >= 0), default=(0, 0))[1]
    if not best:
        return list(lower), 0
    return list(upper) + list(lower[best:]), best


class Tails:
    """Per-account tails, persisted (HMACs only)."""

    def __init__(self, path, length=30):
        self.path = path
        self.length = length
        raw = store.read_json(path, {})
        self.tails = {a: [tuple(e) for e in t] for a, t in raw.items()}

    def get(self, account):
        return list(self.tails.get(account, []))

    def set(self, account, entries):
        self.tails[account] = [tuple(e) for e in entries][-self.length:]
        store.write_json(self.path, {a: [list(e) for e in t] for a, t in self.tails.items()})


class OwnSends:
    """HMACs of texts this driver typed, so their right-side bubbles are not
    reported as self_sent_elsewhere. Entries expire after ttl seconds."""

    def __init__(self, path, ttl=24 * 3600, clock=time.time):
        self.path = path
        self.ttl = ttl
        self.clock = clock
        self.lock = threading.Lock()
        self.items = [tuple(e) for e in store.read_json(path, [])]

    def _save(self):
        now = self.clock()
        self.items = [e for e in self.items if now - e[2] <= self.ttl]
        store.write_json(self.path, [list(e) for e in self.items])

    def add(self, account, digest):
        with self.lock:
            self.items.append((account, digest, self.clock()))
            self._save()

    def consume(self, account, digest):
        with self.lock:
            for i, e in enumerate(self.items):
                if e[0] == account and e[1] == digest:
                    del self.items[i]
                    self._save()
                    return True
            return False
