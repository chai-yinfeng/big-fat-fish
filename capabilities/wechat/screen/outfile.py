"""A file we send: what may be sent, under which name, and where its bytes lie
while WeChat takes them. What WeChat shows of it is filelook.py, the rules of
sending it are sender.py.
"""

import contextlib
import hashlib
import os
import re
import shutil
import tempfile
import unicodedata

from files import MAX_BYTES         # one limit, both ways

# What she can read herself (capabilities/providers/file/notes.js FILE_FORMATS): no program, script, archive or old
# Office file. A picture is not here: WeChat may show a pasted one as a picture, which is another bubble.
EXTENSIONS = ('txt', 'md', 'csv', 'pdf', 'docx', 'xlsx', 'pptx')
NAME_CHARS = 80
NAME_BYTES = 200                    # a file system takes 255; WeChat may add "(1)"


def clean_name(name):
    """The name the file is sent under: one plain name whose extension is in
    EXTENSIONS, or None."""
    if not isinstance(name, str):
        return None
    name = re.split(r'[/\\]', unicodedata.normalize('NFC', name))[-1]
    # Control, format (text direction: "gpj.exe" shown as "exe.jpg"), private, unassigned and lone surrogates.
    name = ''.join(' ' if unicodedata.category(c)[0] in 'CZ' else '_' if c in '<>:"|?*' else c for c in name)
    stem, dot, ext = ' '.join(name.split()).rpartition('.')
    ext, stem = ext.lower(), stem.strip(' .')
    if not dot or ext not in EXTENSIONS or not stem:
        return None
    stem = stem[:NAME_CHARS - len(ext) - 1]
    while len(('%s.%s' % (stem, ext)).encode('utf-8')) > NAME_BYTES:
        stem = stem[:-1]
    return '%s.%s' % (stem.rstrip(' .'), ext)


class OutFile:
    """`name` as clean_name gives it."""

    def __init__(self, name, data):
        self.name, self.data = name, data

    def __len__(self):
        return len(self.data)

    def fingerprint(self):
        return 'file:' + hashlib.sha256(self.data).hexdigest()


@contextlib.contextmanager
def placed(root, file):
    """The path of the file while WeChat takes it: alone in a fresh private
    directory under `root` (tmpfs), gone afterwards."""
    os.makedirs(root, mode=0o700, exist_ok=True)
    directory = tempfile.mkdtemp(dir=root)          # 0700
    try:
        path = os.path.join(directory, file.name)
        with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as f:
            f.write(file.data)
        yield path
    finally:
        shutil.rmtree(directory, ignore_errors=True)
