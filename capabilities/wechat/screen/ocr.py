"""OCR engine port. The real engine (RapidOCR on onnxruntime) arrives in
phase 1; until then the driver runs with UnavailableOcr and refuses every
step that needs to read text. Tests use a fake engine.

An engine reads one box of the full frame and returns line text joined in
reading order plus a confidence in [0, 1]. It must never log the text.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class OcrResult:
    text: str
    confidence: float


class OcrUnavailable(RuntimeError):
    pass


class OcrEngine:
    def read(self, frame, box):  # pragma: no cover - interface
        raise NotImplementedError


class UnavailableOcr(OcrEngine):
    def read(self, frame, box):
        raise OcrUnavailable('no OCR engine configured (phase 1)')


def load_engine(name):
    if name in (None, '', 'none'):
        return UnavailableOcr()
    raise ValueError('unknown OCR engine %r (only "none" exists before phase 1)' % name)
