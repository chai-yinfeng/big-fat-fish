"""The picture WeChat's viewer copies: Ctrl+C there writes an ordinary file
<root>/<account dir>/temp/RWTemp/YYYY-MM/<name> and puts its address on the
clipboard (tried on the real client, 2026-12-29).

Only a file of that shape is read, reached without a symbolic link and written
since that Ctrl+C, and it is deleted right away: WeChat's own copies are
encrypted, this one is not, and it is there because of us. Nothing else is
read or deleted, and no name reaches the log.
"""

import os
import re
import stat
from urllib.parse import unquote

from files import _DIR, MAX_BYTES

MAX_PIXELS = 40_000_000          # what the content service opens (capabilities/media/normalize.js)
_MONTH = re.compile(r'\d{4}-\d{2}')


def size_of(data):
    """(width, height) a PNG or JPEG says it has, or None for anything else."""
    if data[:8] == b'\x89PNG\r\n\x1a\n' and data[12:16] == b'IHDR':
        w, h = int.from_bytes(data[16:20], 'big'), int.from_bytes(data[20:24], 'big')
        return (w, h) if w and h and data.rstrip(b'\0')[-8:-4] == b'IEND' else None
    if data[:3] != b'\xff\xd8\xff':
        return None
    at = 2
    while at + 9 <= len(data) and data[at] == 0xFF:
        marker = data[at + 1]
        if marker == 0xFF:
            at += 1                         # padding
        elif 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            h, w = int.from_bytes(data[at + 5:at + 7], 'big'), int.from_bytes(data[at + 7:at + 9], 'big')
            return (w, h) if w and h and data.find(b'\xff\xd9', at) > 0 else None        # its end is there
        else:
            at += 2 + int.from_bytes(data[at + 2:at + 4], 'big')
    return None


def fits(size, shown):
    """'copied' when a picture of `size` can be the one the chat shows as `shown`
    (both (w, h)), else 'small' (no larger: nothing gained) or 'other'. The
    sides count without their order: a phone's picture may lie on its side and
    say so in its EXIF only. The chat may cut a very long one short."""
    (a, b), (c, d) = sorted(size), sorted(shown)
    if a * b <= c * d:
        return 'small'
    return 'copied' if b / a >= d / c * 0.92 else 'other'


class CopiedPictures:
    def __init__(self, root):
        self.root = os.path.realpath(root)

    def there(self):
        return os.path.isdir(self.root)

    def _parts(self, uris):
        """The path below the root of the one file named, or None."""
        lines = [l for l in uris.splitlines() if l and not l.startswith('#')]
        if len(lines) != 1 or not lines[0].startswith('file:///'):
            return None
        path = unquote(lines[0][len('file://'):])
        if '\0' in path:
            return None
        parts = os.path.relpath(os.path.realpath(path), self.root).split(os.sep)
        ok = len(parts) == 5 and parts[0] != os.pardir and parts[1:3] == ['temp', 'RWTemp'] and _MONTH.fullmatch(parts[3])
        return parts if ok else None

    def take(self, uris, since, sleep):
        """What the clipboard's text/uri-list names, written at `since` or later
        -> (status, bytes or None, (w, h) or None, whether it was left on the
        disk against our will). Status: 'copied', or why it is not taken:
        'elsewhere', 'gone', 'old', 'size', 'format'."""
        parts = self._parts(uris)
        if parts is None:
            return 'elsewhere', None, None, False
        fds = []
        try:
            fds.append(os.open(self.root, _DIR))
            for part in parts[:-1]:
                fds.append(os.open(part, _DIR, dir_fd=fds[-1]))
            fds.append(os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fds[-1]))
            st = os.fstat(fds[-1])
            if not stat.S_ISREG(st.st_mode):
                return 'elsewhere', None, None, False
            if st.st_ctime < since:
                return 'old', None, None, False           # not of this Ctrl+C: not ours to delete
            try:
                status, data, size = self._read(fds[-1], sleep)
            finally:
                left = not self._delete(fds[-2], parts[-1], st)
            return status, data, size, left
        except OSError:
            return 'gone', None, None, False
        finally:
            for fd in reversed(fds):
                os.close(fd)

    def _read(self, fd, sleep):
        for _ in range(10):                 # it may still be being written
            before = os.fstat(fd).st_size
            if before > MAX_BYTES:
                return 'size', None, None
            sleep(0.1)
            data = os.pread(fd, MAX_BYTES + 1, 0)
            if len(data) == before == os.fstat(fd).st_size and data:
                size = size_of(data)
                if size is not None:
                    big = size[0] * size[1] > MAX_PIXELS
                    return ('size', None, None) if big else ('copied', data, size)
        return 'format', None, None

    def _delete(self, directory, name, st):
        try:
            now = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if (now.st_dev, now.st_ino) == (st.st_dev, st.st_ino):
                os.unlink(name, dir_fd=directory)
            return True
        except FileNotFoundError:
            return True
        except OSError:
            return False
