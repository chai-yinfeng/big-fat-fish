"""Attribution by remark code (plan §2.3): the chat title must be, as a whole
string, a code `Z` + two digits, optionally followed by whitespace and a
name ("Z01", "Z01 妈妈"). The code is the account: wechat:Z01.

A group chat's title is "群名(人数)" (pattern: calibration group.title); its
account is 'group:' + the name without the count. Group members have no
stable id on screen, only the nickname above each message.
Anything else is unattributed and is not read.
"""

import re
import unicodedata
from dataclasses import dataclass

TITLE = re.compile(r'^(Z\d{2})(?:\s+\S.*)?$')
ACCOUNT = re.compile(r'^Z\d{2}$')
GROUP_PREFIX = 'group:'
GROUP_ACCOUNT = re.compile(r'^group:\S(?:[^\x00-\x1f\x7f]{0,62}\S)?\Z')
EVERYONE = '所有人'


@dataclass(frozen=True)
class Attribution:
    account: object      # 'Z01', 'group:<name>' or None
    reason: str          # 'ok' | 'no_code' | 'low_confidence' | 'unknown_code' | 'mismatch'
    member_count: object = None   # groups: the count in the title

    @property
    def ok(self):
        return self.account is not None

    @property
    def group(self):
        return self.account is not None and self.account.startswith(GROUP_PREFIX)


def is_group(account):
    return account.startswith(GROUP_PREFIX)


def group_name(account):
    return account[len(GROUP_PREFIX):]


def attribute(title, confidence=1.0, min_confidence=0.0, known=None, expect=None, group_title=None):
    """known: optional set of allowed codes (remark codes only); expect: the
    account we navigated to; group_title: the group title pattern (None:
    groups are not recognised)."""
    if confidence is None or confidence < min_confidence:
        return Attribution(None, 'low_confidence')
    text = unicodedata.normalize('NFKC', title or '').strip()
    if '\n' in text:
        return Attribution(None, 'no_code')
    m = TITLE.match(text)
    if m:
        account, count = m.group(1), None
        if known is not None and account not in known:
            return Attribution(None, 'unknown_code')
    else:
        g = re.match(group_title, text) if group_title else None
        name = unicodedata.normalize('NFKC', g.group(1)).strip() if g else ''
        account = GROUP_PREFIX + name
        if not name or not GROUP_ACCOUNT.match(account):
            return Attribution(None, 'no_code')
        count = int(g.group(2))
    if expect is not None and account != unicodedata.normalize('NFKC', expect).strip():
        return Attribution(None, 'mismatch')
    return Attribution(account, 'ok', count)


def _squash(text):
    return ''.join(unicodedata.normalize('NFKC', text or '').split())


def mentions_self(text, nicknames):
    """'@<one of our group nicknames>' in the text, ignoring whitespace and
    full/half width. '@所有人' never counts."""
    flat = _squash(text)
    for nick in nicknames or ():
        n = _squash(nick)
        if n and n != EVERYONE and '@' + n in flat:
            return True
    return False
