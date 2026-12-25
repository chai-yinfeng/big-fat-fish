"""The bytes of a file the peer sent, from where WeChat itself puts it:
<root>/<account dir>/msg/file/YYYY-MM/<name> (root: config 'files_root').

Only that directory is read, this month's and last month's, never another one
(the chat databases are next to it). No symbolic link is followed, only
regular files are opened, nothing is written or deleted, and no name reaches
the log. The file is known by the card on screen, whose name OCR read: the
size has to fit, the file has to be as new as the message, and of several
that fit none is taken unless they hold the same bytes.
"""

import difflib
import os
import re
import stat
import time
import unicodedata

MAX_BYTES = 8 * 1024 * 1024      # what the content service takes (capabilities/providers/file/notes.js FILE.bytes)
MIN_SIMILARITY = 0.85            # of the names, OCR's against the disk's
BEFORE = 600                     # s: the file may be this much older than the moment its card was first seen
_SIZE = re.compile(r'^(\d+)(?:\.(\d+))?([BKMG])$')
_COPY = re.compile(r'\s*\(\d{1,3}\)(?=(?:\.[^.]*)?$)')      # 报告(1).pdf: WeChat's own, for a name it has already
_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def size_range(text):
    """(least, most) bytes a card's size ("66.8K": units of 1024, rounded) can stand for, or None."""
    m = _SIZE.match(text or '')
    if not m:
        return None
    unit = 1024 ** 'BKMG'.index(m.group(3))
    value = float(text[:-1])
    step = 0 if unit == 1 else 10.0 ** -len(m.group(2) or '')
    return (value - step) * unit, (value + step) * unit


def _plain(name):
    return ''.join(unicodedata.normalize('NFKC', name).casefold().split())


def _alike(a, b):
    # A digit read wrong is more likely another file (报告1, 报告2) than OCR's mistake.
    if re.findall(r'\d+', a) != re.findall(r'\d+', b):
        return 0.0
    return difflib.SequenceMatcher(None, a, b, autojunk=False).ratio()


def name_match(card, disk):
    """0..1: is this the name on the card? One WeChat shortened with an
    ellipsis is compared by its two ends."""
    card, disk = _plain(card), _plain(disk)
    head, dots, tail = card.partition('...')            # NFKC writes … that way
    names = (disk, _COPY.sub('', disk))
    if not dots:
        return max(_alike(card, n) for n in names)
    if len(head) + len(tail) < 6:
        return 0.0
    return max(0.0 if len(n) < len(head) + len(tail) else
               min(_alike(head, n[:len(head)]) if head else 1.0, _alike(tail, n[-len(tail):]) if tail else 1.0) for n in names)


class ReceivedFiles:
    def __init__(self, root):
        self.root = root

    def there(self):
        return os.path.isdir(self.root)

    def _months(self, now):
        t = time.localtime(now)
        last = (t.tm_year, t.tm_mon - 1) if t.tm_mon > 1 else (t.tm_year - 1, 12)
        return ['%04d-%02d' % m for m in ((t.tm_year, t.tm_mon), last)]

    def _directories(self, now):
        """Open descriptors of the month directories, each reached without a symbolic link."""
        try:
            root = os.open(self.root, _DIR)
        except OSError:
            return
        try:
            for account in sorted(os.listdir(root)):
                for month in self._months(now):
                    fds = [root]
                    try:
                        for part in (account, 'msg', 'file', month):
                            fds.append(os.open(part, _DIR, dir_fd=fds[-1]))
                        yield fds[-1]
                    except OSError:
                        pass
                    finally:
                        for fd in fds[1:]:
                            os.close(fd)
        finally:
            os.close(root)

    def find(self, name, size, seen, now):
        """The bytes of the file on a card (its name and size as read), first
        seen at `seen`; None when there is none, or no telling which."""
        around = size_range(size)
        if not name or not around or around[0] > MAX_BYTES:
            return None
        found = []           # (exact name?, bytes)
        for fd in self._directories(now):
            for entry in os.listdir(fd):
                match = name_match(name, entry)
                if match < MIN_SIMILARITY:
                    continue
                data = self._read(fd, entry, around, seen)
                if data is not None:
                    found.append((match == 1.0, data))
        found = [d for exact, d in found if exact] or [d for _, d in found]
        return found[0] if found and all(d == found[0] for d in found) else None

    def _read(self, directory, entry, around, seen):
        try:
            fd = os.open(entry, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        except OSError:
            return None
        try:
            st = os.fstat(fd)
            if (not stat.S_ISREG(st.st_mode) or not around[0] <= st.st_size <= around[1]
                    or st.st_size > MAX_BYTES or st.st_mtime < seen - BEFORE):
                return None
            with os.fdopen(os.dup(fd), 'rb') as f:
                data = f.read(MAX_BYTES + 1)
            return data if len(data) == st.st_size else None        # still being written
        except OSError:
            return None
        finally:
            os.close(fd)
