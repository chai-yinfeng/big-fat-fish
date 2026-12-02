"""Event buffer with a durable, monotonically increasing seq.

Only the counters are persisted (state_dir/seq.json: lastSeq and the highest
`after` the bridge has acknowledged). Event bodies stay in memory: the driver
keeps no message text on disk. If the previous run produced events past the
acknowledged seq, they may be lost, so start-up emits one 'gap' event
(account '*') to say so.
"""

import os
import threading
import time
from collections import deque

import store

KINDS = ('text', 'image', 'voice', 'card', 'sticker', 'recall', 'self_sent_elsewhere', 'gap')


def iso(t):
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(t))


class EventStore:
    def __init__(self, state_dir, log, clock=time.time, buffer=2000):
        self.path = os.path.join(state_dir, 'seq.json')
        self.log = log
        self.clock = clock
        saved = store.read_json(self.path, {'lastSeq': 0, 'acked': 0})
        self.last = int(saved['lastSeq'])
        self.acked = int(saved['acked'])
        self.buf = deque(maxlen=buffer)
        self.cond = threading.Condition()
        if self.last > self.acked:
            self.log('restart_gap', seq=self.last, count=self.last - self.acked)
            self.append('*', 'gap')

    def _save(self):
        store.write_json(self.path, {'lastSeq': self.last, 'acked': self.acked})

    def append(self, account, kind, **fields):
        if kind not in KINDS:
            raise ValueError('bad event kind')
        with self.cond:
            seq = self.last + 1
            self.last = seq
            self._save()            # durable before anyone can see the seq
            ev = {'seq': seq, 'eventId': 'wechat:%s:%d' % (account, seq),
                  'account': account, 'kind': kind, 'at': iso(self.clock())}
            ev.update({k: v for k, v in fields.items() if v is not None})
            self.buf.append(ev)
            self.cond.notify_all()
        self.log('event', kind=kind, seq=seq, len=len(fields.get('text') or ''),
                 conf=fields.get('ocrConfidence'))
        return ev

    def since(self, after, wait=0.0):
        with self.cond:
            if self.acked < after <= self.last:
                self.acked = after
                self._save()
            if self.last <= after and wait > 0:
                self.cond.wait_for(lambda: self.last > after, timeout=wait)
            return [dict(e) for e in self.buf if e['seq'] > after], self.last

    def last_seq(self):
        with self.cond:
            return self.last
