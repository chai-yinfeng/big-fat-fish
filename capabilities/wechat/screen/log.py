"""Privacy-preserving log: one JSON line per record, metadata only.

Only time, state, kind, length, HMAC, duration and confidence (plus a short
fixed reason/status code, a count and a seq) ever reach the log. Any other
field, and any string value that does not look like a short identifier, is
dropped, so message text can never leak here by mistake.
"""

import json
import re
import sys
import time

ALLOWED = {
    'evt': str, 'state': str, 'prev': str, 'kind': str, 'status': str, 'reason': str,
    'len': int, 'hmac': str, 'ms': int, 'conf': float, 'seq': int, 'count': int,
}
_CODE = re.compile(r'^[A-Za-z0-9_.:-]{1,40}$')
_HMAC = re.compile(r'^[0-9a-f]{8,64}$')


def sanitize(fields):
    out = {}
    for key, value in fields.items():
        kind = ALLOWED.get(key)
        if kind is None or value is None:
            continue
        if kind is str:
            if not isinstance(value, str):
                continue
            pattern = _HMAC if key == 'hmac' else _CODE
            if not pattern.match(value):
                continue
        elif kind is int:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                continue
            value = int(value)
        elif kind is float:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                continue
            value = round(float(value), 3)
        out[key] = value
    return out


class Log:
    def __init__(self, stream=None, clock=time.time):
        self.stream = stream if stream is not None else sys.stderr
        self.clock = clock

    def __call__(self, evt, **fields):
        rec = {'ts': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(self.clock()))}
        rec.update(sanitize(dict(fields, evt=evt)))
        try:
            self.stream.write(json.dumps(rec, ensure_ascii=True, separators=(',', ':')) + '\n')
            self.stream.flush()
        except (OSError, ValueError):
            pass


def null_log(evt, **fields):
    return None
