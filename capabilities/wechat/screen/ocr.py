"""OCR engine port. The driver runs with UnavailableOcr (refuses every step
that needs to read text) unless an engine is configured; tests use a fake
engine. The real engine is RapidOCR on onnxruntime (CPU, local models shipped
inside the rapidocr wheel; see requirements-ocr.txt).

An engine reads one box of the full frame and returns line text joined in
reading order plus a confidence in [0, 1]. It must never log the text.
"""

import unicodedata
from dataclasses import dataclass


@dataclass(frozen=True)
class OcrResult:
    text: str
    confidence: float


@dataclass(frozen=True)
class OcrLine:
    box: tuple          # full-frame (x0, y0, x1, y1)
    text: str
    confidence: float


class OcrUnavailable(RuntimeError):
    pass


class OcrEngine:
    def read(self, frame, box, scale=1):  # pragma: no cover - interface
        """scale: enlarge the box this many times first (small gray text is
        read far better at 2)."""
        raise NotImplementedError

    def lines(self, frame, box):  # pragma: no cover - interface
        """Each text line in the box as an OcrLine, top to bottom."""
        raise NotImplementedError


class OcrTap:
    """Passes reads through to an engine and keeps the lowest confidence it
    saw (None before any read), so a caller can log that number without the
    text."""

    def __init__(self, engine):
        self.engine = engine
        self.confidence = None

    def read(self, frame, box, scale=1):
        res = self.engine.read(frame, box, scale)
        if self.confidence is None or res.confidence < self.confidence:
            self.confidence = res.confidence
        return res


class UnavailableOcr(OcrEngine):
    def read(self, frame, box, scale=1):
        raise OcrUnavailable('no OCR engine configured')

    def lines(self, frame, box):
        raise OcrUnavailable('no OCR engine configured')


def _wide(ch):
    return unicodedata.east_asian_width(ch) in ('W', 'F')


def join_lines(lines):
    """lines: [(corners, text, score)], corners being four (x, y) points as
    RapidOCR returns them. Rows are found by vertical overlap; a row is read
    left to right and its pieces are joined with a space; rows are joined top
    to bottom with nothing between them when either side of the break is a
    wide (CJK) character, as in a wrapped Chinese sentence, and with a space
    otherwise. A line break the person typed cannot be told from a wrap, so
    it is never reproduced. Returns (text, [score of each piece])."""
    pieces = []
    for pts, text, score in lines:
        text = (text or '').strip()
        if not text:
            continue
        ys = [p[1] for p in pts]
        xs = [p[0] for p in pts]
        pieces.append((min(ys), max(ys), min(xs), text, float(score)))
    pieces.sort(key=lambda p: (p[0], p[2]))
    rows = []
    for p in pieces:
        if rows:
            r = rows[-1]
            overlap = min(r['bottom'], p[1]) - max(r['top'], p[0])
            if overlap > 0.5 * min(r['bottom'] - r['top'], p[1] - p[0]):
                r['items'].append(p)
                r['top'], r['bottom'] = min(r['top'], p[0]), max(r['bottom'], p[1])
                continue
        rows.append({'top': p[0], 'bottom': p[1], 'items': [p]})
    out = ''
    for r in rows:
        line = ' '.join(p[3] for p in sorted(r['items'], key=lambda p: p[2]))
        if out and not (_wide(out[-1]) or _wide(line[0])):
            out += ' '
        out += line
    return out, [p[4] for p in pieces]


class RapidOcr(OcrEngine):
    """RapidOCR (PP-OCR models on onnxruntime, CPU only).

    The confidence of a box is the MINIMUM of its lines' scores, not an
    average: a message is only as trustworthy as its worst line, and the
    bridge marks a text below 0.9 as "may be misread"; an average over a long
    message would hide one garbled line. An empty box reads as ('', 1.0),
    like the test engine: there is confidently nothing there."""

    def __init__(self, engine=None):
        if engine is None:
            try:
                from rapidocr import RapidOCR
            except ImportError as e:
                raise OcrUnavailable(
                    'ocr_engine "rapidocr" needs the optional packages in requirements-ocr.txt '
                    '(rapidocr + onnxruntime); import failed: %s' % e) from None
            # Its own log only names model files; keep it quiet anyway.
            # Detection at native size (shrink only past 2000 px): the default
            # upscales the short side to 736 px, and on the real screen that
            # found nothing in wide strips (title, input box) or in tight boxes
            # (time lines), and took about 17x longer.
            engine = RapidOCR(params={'Global.log_level': 'critical',
                                      'Det.limit_type': 'max', 'Det.limit_side_len': 2000})
        self._engine = engine

    def _run(self, frame, box, scale=1):
        """(x0, y0, [(corners, text, score)]) for the box, corners in crop pixels (times scale)."""
        x0, y0, x1, y1 = (int(v) for v in box)
        h, w = frame.shape[:2]
        x0, y0, x1, y1 = max(0, x0), max(0, y0), min(w, x1), min(h, y1)
        if x1 <= x0 or y1 <= y0:
            return x0, y0, []
        # RapidOCR takes a 3-channel ndarray as BGR; frames are RGB.
        crop = frame[y0:y1, x0:x1, ::-1].repeat(scale, axis=0).repeat(scale, axis=1)
        res = self._engine(crop)
        if not res.txts:
            return x0, y0, []
        boxes = res.boxes.tolist() if hasattr(res.boxes, 'tolist') else res.boxes
        return x0, y0, list(zip(boxes, res.txts, res.scores))

    def lines(self, frame, box):
        x0, y0, found = self._run(frame, box)
        out = []
        for pts, text, score in found:
            text = (text or '').strip()
            if not text:
                continue
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            out.append(OcrLine((x0 + int(min(xs)), y0 + int(min(ys)), x0 + int(max(xs)) + 1,
                                y0 + int(max(ys)) + 1), text, max(0.0, min(1.0, float(score)))))
        out.sort(key=lambda l: (l.box[1], l.box[0]))
        return out

    def read(self, frame, box, scale=1):
        _, _, found = self._run(frame, box, scale)
        if not found:
            return OcrResult('', 1.0)
        text, scores = join_lines(found)
        if not text:
            return OcrResult('', 1.0)
        return OcrResult(text, max(0.0, min(1.0, min(scores))))


def load_engine(name):
    if name in (None, '', 'none'):
        return UnavailableOcr()
    if name == 'rapidocr':
        return RapidOcr()
    raise ValueError('unknown OCR engine %r (known: "none", "rapidocr")' % name)
