"""Attribution by remark code (plan §2.3): the chat title must be, as a whole
string, a code `Z` + two digits, optionally followed by whitespace and a
name ("Z01", "Z01 妈妈"). Anything else is unattributed and is not read.
The code is the account: wechat:Z01.
"""

import re
import unicodedata
from dataclasses import dataclass

TITLE = re.compile(r'^(Z\d{2})(?:\s+\S.*)?$')
ACCOUNT = re.compile(r'^Z\d{2}$')


@dataclass(frozen=True)
class Attribution:
    account: object      # 'Z01' or None
    reason: str          # 'ok' | 'no_code' | 'low_confidence' | 'unknown_code' | 'mismatch'

    @property
    def ok(self):
        return self.account is not None


def attribute(title, confidence=1.0, min_confidence=0.0, known=None, expect=None):
    """known: optional set of allowed codes; expect: the code we navigated to."""
    if confidence is None or confidence < min_confidence:
        return Attribution(None, 'low_confidence')
    text = unicodedata.normalize('NFKC', title or '').strip()
    m = TITLE.match(text)
    if not m or '\n' in text:
        return Attribution(None, 'no_code')
    code = m.group(1)
    if known is not None and code not in known:
        return Attribution(None, 'unknown_code')
    if expect is not None and code != expect:
        return Attribution(None, 'mismatch')
    return Attribution(code, 'ok')
