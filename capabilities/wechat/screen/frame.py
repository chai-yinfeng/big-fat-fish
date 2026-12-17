"""Frame buffer access: XWD -> numpy, crops, dHash fingerprints, connected
components, and the one tmpfs-only thumbnail writer.

Xvfb -fbdir maps the screen as an XWD file (header, colormap, pixels); it is
rewritten in place, so a read may see a half-updated frame. That is fine for
fingerprints: a torn frame only causes one extra "changed".
"""

import os
import struct
import time
import zlib
from collections import deque

import numpy as np

XWD_VERSION = 7


def decode_xwd(data):
    """Return an (H, W, 3) uint8 RGB array from XWD bytes (24/32 bpp TrueColor)."""
    head = bytes(data[:100])
    if len(head) < 100:
        raise ValueError('not an XWD file')
    for order in ('>', '<'):
        fields = struct.unpack(order + '25I', head)
        if 100 <= fields[0] <= 4096 and fields[1] == XWD_VERSION:
            break
    else:
        raise ValueError('not an XWD file')
    (header_size, _ver, _fmt, _depth, width, height, _xoff, byte_order,
     _unit, _bitorder, _pad, bpp, bpl, _vclass, rmask, gmask, bmask,
     _bprgb, _cmap_entries, ncolors, _ww, _wh, _wx, _wy, _bdr) = fields
    if bpp not in (24, 32):
        raise ValueError('unsupported bits_per_pixel %d' % bpp)
    offset = header_size + ncolors * 12
    need = offset + bpl * height
    if len(data) < need:
        raise ValueError('truncated XWD')
    rows = np.frombuffer(data, dtype=np.uint8, count=bpl * height, offset=offset)
    rows = rows.reshape(height, bpl)
    bypp = bpp // 8
    px = rows[:, :width * bypp].reshape(height, width, bypp).astype(np.uint32)
    if byte_order == 1:   # MSBFirst
        weights = [1 << (8 * (bypp - 1 - i)) for i in range(bypp)]
    else:
        weights = [1 << (8 * i) for i in range(bypp)]
    value = np.zeros((height, width), dtype=np.uint32)
    for i, w in enumerate(weights):
        value += px[:, :, i] * np.uint32(w)
    out = np.empty((height, width, 3), dtype=np.uint8)
    for c, mask in enumerate((rmask, gmask, bmask)):
        out[:, :, c] = ((value & np.uint32(mask)) >> np.uint32(_shift(mask))) & 0xFF
    return out


def read_xwd(path):
    with open(path, 'rb') as f:
        return decode_xwd(f.read())


def _shift(mask):
    shift = 0
    while mask and not (mask >> shift) & 1:
        shift += 1
    return shift


def crop(img, box):
    x0, y0, x1, y1 = box
    return img[y0:y1, x0:x1]


def gray(img):
    return img[:, :, 0] * 0.299 + img[:, :, 1] * 0.587 + img[:, :, 2] * 0.114


def _block_mean(g, out_h, out_w):
    h, w = g.shape
    ys = np.linspace(0, h, out_h + 1).astype(int)
    xs = np.linspace(0, w, out_w + 1).astype(int)
    out = np.zeros((out_h, out_w))
    for i in range(out_h):
        for j in range(out_w):
            cell = g[ys[i]:max(ys[i + 1], ys[i] + 1), xs[j]:max(xs[j + 1], xs[j] + 1)]
            out[i, j] = cell.mean() if cell.size else 0.0
    return out


def dhash(region, size=8):
    """64-bit (size*size) difference hash of an RGB region."""
    small = _block_mean(gray(region.astype(np.float64)), size, size + 1)
    bits = (small[:, 1:] > small[:, :-1]).flatten()
    value = 0
    for b in bits:
        value = (value << 1) | int(b)
    return value


def hamming(a, b):
    return bin(a ^ b).count('1')


class RegionWatcher:
    """Remembers one dHash per named region; changed() is True on first sight
    and whenever the hash moved by at least min_bits."""

    def __init__(self, size=8, min_bits=1):
        self.size = size
        self.min_bits = min_bits
        self.hashes = {}

    def changed(self, name, img, box):
        h = dhash(crop(img, box), self.size)
        old = self.hashes.get(name)
        self.hashes[name] = h
        return old is None or hamming(old, h) >= self.min_bits


def components(mask, min_area=1):
    """4-connected components of a boolean mask.
    Returns [(x0, y0, x1, y1, area)] with half-open boxes, top-to-bottom."""
    h, w = mask.shape
    seen = np.zeros_like(mask, dtype=bool)
    out = []
    ys, xs = np.nonzero(mask)
    for sy, sx in zip(ys.tolist(), xs.tolist()):
        if seen[sy, sx]:
            continue
        seen[sy, sx] = True
        q = deque([(sy, sx)])
        x0 = x1 = sx
        y0 = y1 = sy
        area = 0
        while q:
            y, x = q.popleft()
            area += 1
            x0, x1, y0, y1 = min(x0, x), max(x1, x), min(y0, y), max(y1, y)
            for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    q.append((ny, nx))
        if area >= min_area:
            out.append((x0, y0, x1 + 1, y1 + 1, area))
    out.sort(key=lambda c: (c[1], c[0]))
    return out


def near(img, color, tol):
    diff = np.abs(img.astype(np.int16) - np.array(color, dtype=np.int16))
    return np.all(diff <= tol, axis=2)


def png_bytes(img):
    """An (H, W, 3) uint8 array as PNG bytes, in memory (for /media; nothing
    is written anywhere)."""
    h, w = img.shape[:2]
    raw = b''.join(b'\x00' + img[y].astype(np.uint8).tobytes() for y in range(h))

    def chunk(tag, body):
        return (struct.pack('>I', len(body)) + tag + body
                + struct.pack('>I', zlib.crc32(tag + body) & 0xFFFFFFFF))

    return (b'\x89PNG\r\n\x1a\n'
            + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 6))
            + chunk(b'IEND', b''))


# ---------- the only screenshot writer: tmpfs only, downscaled ----------

def mount_fs_type(path, mounts_text):
    """Filesystem type of the longest mount point containing path."""
    path = os.path.realpath(path)
    best, best_type = '', None
    for line in mounts_text.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        mnt = parts[1].replace('\\040', ' ')
        if (path == mnt or path.startswith(mnt.rstrip('/') + '/')) and len(mnt) >= len(best):
            best, best_type = mnt, parts[2]
    return best_type


def is_tmpfs(path):
    try:
        with open('/proc/mounts') as f:
            text = f.read()
    except OSError:
        return False
    return mount_fs_type(path, text) == 'tmpfs'


def save_thumbnail(img, shot_dir, width=640, now=None, tmpfs_check=is_tmpfs):
    """Write one downscaled PNG into shot_dir, only if shot_dir is on tmpfs.
    Returns the file path, or None when refused."""
    if not tmpfs_check(shot_dir):
        return None
    os.makedirs(shot_dir, mode=0o700, exist_ok=True)
    h, w = img.shape[:2]
    out_w = min(width, w)
    out_h = max(1, h * out_w // w)
    ys = (np.arange(out_h) * h // out_h)
    xs = (np.arange(out_w) * w // out_w)
    small = img[ys][:, xs].astype(np.uint8)
    raw = b''.join(b'\x00' + small[y].tobytes() for y in range(out_h))

    def chunk(tag, body):
        return (struct.pack('>I', len(body)) + tag + body
                + struct.pack('>I', zlib.crc32(tag + body) & 0xFFFFFFFF))

    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', struct.pack('>IIBBBBB', out_w, out_h, 8, 2, 0, 0, 0))
           + chunk(b'IDAT', zlib.compress(raw, 6))
           + chunk(b'IEND', b''))
    now = time.time() if now is None else now
    name = 'state-%s.png' % time.strftime('%Y%m%dT%H%M%SZ', time.gmtime(now))
    path = os.path.join(shot_dir, name)
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(png)
    os.replace(tmp, path)
    return path


def prune_shots(shot_dir, ttl, now=None):
    now = time.time() if now is None else now
    try:
        names = os.listdir(shot_dir)
    except OSError:
        return
    for n in names:
        p = os.path.join(shot_dir, n)
        try:
            if now - os.path.getmtime(p) > ttl:
                os.remove(p)
        except OSError:
            pass
