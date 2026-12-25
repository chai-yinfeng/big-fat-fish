"""The web addresses WeChat handed to the system's browser: the image's
xdg-open (deploy/wechat/xdg-open) writes each into a file url.* of a private
directory (config 'link_dir'). An address is checked again here, and never
reaches the log."""

import os
import re

WEB = re.compile(r'[Hh][Tt][Tt][Pp][Ss]?://[!-~]{1,2040}')


class OpenedLinks:
    def __init__(self, directory):
        self.directory = directory

    def there(self):
        return os.path.isdir(self.directory)

    def _names(self):
        try:
            return sorted(n for n in os.listdir(self.directory) if n.startswith('url.'))
        except OSError:
            return []

    def count(self):
        return len(self._names())

    def take(self):
        """Everything written so far, removed: [address, or None for what is none]."""
        out = []
        for name in self._names():
            path = os.path.join(self.directory, name)
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                with os.fdopen(fd, 'rb') as f:
                    text = f.read(4096).decode('ascii', 'replace')
            except OSError:
                text = ''
            try:
                os.unlink(path)
            except OSError:
                pass
            out.append(text if WEB.fullmatch(text) else None)
        return out
