"""Thumbnails of the peer's images and stickers, and the peer's files, held in
memory for GET /media.

Each PNG (the bubble's box only, see bubbles.media_box) or file (files.py) is kept under a random
mediaId until the bridge takes it once, or until it is ttl seconds old. Nothing
is written to disk and nothing of a picture or file reaches the log. When holding a new
one would pass max_items or max_bytes it is not kept: put() returns None (the
event goes out without mediaId) and the refusal is counted, so hitting the cap
shows in /state and the log instead of silently pushing out pictures the bridge
has not taken yet.
"""

import secrets
import threading
import time

MEDIA_ID_CHARS = 32     # hex


class MediaStore:
    def __init__(self, ttl=600, max_items=300, max_bytes=96 * 1024 * 1024, clock=time.monotonic):
        self.ttl, self.max_items, self.max_bytes = ttl, max_items, max_bytes
        self.clock = clock
        self.lock = threading.Lock()
        self.items = {}          # mediaId -> (bytes, stored at)
        self.size = 0
        self.counts = {'stored': 0, 'taken': 0, 'expired': 0, 'refused': 0}

    def _prune(self, now):
        for mid in [m for m, (_, t) in self.items.items() if now - t >= self.ttl]:
            data, _ = self.items.pop(mid)
            self.size -= len(data)
            self.counts['expired'] += 1

    def put(self, data):
        """-> a new mediaId, or None when the store is full (counted)."""
        with self.lock:
            now = self.clock()
            self._prune(now)
            if len(self.items) + 1 > self.max_items or self.size + len(data) > self.max_bytes:
                self.counts['refused'] += 1
                return None
            mid = secrets.token_hex(MEDIA_ID_CHARS // 2)
            self.items[mid] = (data, now)
            self.size += len(data)
            self.counts['stored'] += 1
            return mid

    def take(self, mid):
        """-> the bytes once, then never again; None when unknown or expired."""
        with self.lock:
            self._prune(self.clock())
            got = self.items.pop(mid, None)
            if got is None:
                return None
            self.size -= len(got[0])
            self.counts['taken'] += 1
            return got[0]

    def prune(self):
        with self.lock:
            self._prune(self.clock())

    def stats(self):
        """What /state says: held now (count, bytes), the caps, and counters
        since start-up."""
        with self.lock:
            self._prune(self.clock())
            return dict(self.counts, held=len(self.items), bytes=self.size,
                        maxItems=self.max_items, maxBytes=self.max_bytes)
