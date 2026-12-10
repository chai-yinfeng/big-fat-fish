import importlib.util
import os
import unittest

import numpy as np

from ocr import OcrUnavailable, RapidOcr, UnavailableOcr, join_lines, load_engine

HAVE_RAPIDOCR = importlib.util.find_spec('rapidocr') is not None and \
    importlib.util.find_spec('onnxruntime') is not None
HAVE_PIL = importlib.util.find_spec('PIL') is not None

# A CJK font to draw the synthetic test text with (macOS, then common Linux paths).
FONTS = [
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
    '/System/Library/Fonts/STHeiti Light.ttc',
    '/System/Library/Fonts/Supplemental/Songti.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
    '/usr/share/fonts/wenquanyi/wqy-microhei/wqy-microhei.ttc',
]
FONT = next((f for f in FONTS if os.path.exists(f)), None)


def quad(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


class JoinLinesTest(unittest.TestCase):
    def test_rows_top_to_bottom_pieces_left_to_right(self):
        text, scores = join_lines([
            (quad(10, 40, 90, 60), '吃饺子吧', 0.9),
            (quad(120, 10, 200, 30), 'b', 0.95),
            (quad(10, 12, 100, 31), '今天晚上a', 0.99),
        ])
        self.assertEqual(text, '今天晚上a b吃饺子吧')
        self.assertEqual(sorted(scores), [0.9, 0.95, 0.99])

    def test_latin_rows_get_a_space_cjk_rows_none(self):
        self.assertEqual(join_lines([(quad(0, 0, 50, 20), 'see', 1), (quad(0, 30, 50, 50), 'you', 1)])[0],
                         'see you')
        self.assertEqual(join_lines([(quad(0, 0, 50, 20), '明天', 1), (quad(0, 30, 50, 50), '见', 1)])[0],
                         '明天见')
        self.assertEqual(join_lines([(quad(0, 0, 50, 20), '  ', 1)])[0], '')


class LoadEngineTest(unittest.TestCase):
    def test_none_and_unknown(self):
        self.assertIsInstance(load_engine('none'), UnavailableOcr)
        with self.assertRaises(ValueError):
            load_engine('tesseract')

    @unittest.skipIf(HAVE_RAPIDOCR, 'rapidocr is installed')
    def test_missing_rapidocr_says_what_to_install(self):
        with self.assertRaises(OcrUnavailable) as cm:
            load_engine('rapidocr')
        self.assertIn('requirements-ocr.txt', str(cm.exception))


class FakeRapid:
    """Stands in for rapidocr.RapidOCR: records what it was given."""

    def __init__(self, out):
        self.out = out
        self.seen = None

    def __call__(self, img):
        self.seen = img

        class R:
            pass
        r = R()
        r.boxes, r.txts, r.scores = self.out
        return r


class RapidOcrAdapterTest(unittest.TestCase):
    def test_crop_is_bgr_and_confidence_is_the_minimum(self):
        frame = np.zeros((40, 60, 3), dtype=np.uint8)
        frame[:, :, 0] = 200                       # red in RGB
        eng = FakeRapid((np.array([quad(0, 0, 9, 9), quad(0, 12, 9, 20)], dtype=float),
                         ('早', '安'), (0.97, 0.61)))
        res = RapidOcr(eng).read(frame, (5, 5, 25, 15))
        self.assertEqual(eng.seen.shape, (10, 20, 3))
        self.assertEqual(eng.seen[0, 0].tolist(), [0, 0, 200])   # handed over as BGR
        self.assertEqual((res.text, res.confidence), ('早安', 0.61))

    def test_lines_in_full_frame_pixels_top_to_bottom(self):
        frame = np.zeros((40, 60, 3), dtype=np.uint8)
        eng = FakeRapid((np.array([quad(2, 12, 9, 20), quad(0, 0, 9, 9), quad(4, 22, 8, 28)], dtype=float),
                         ('安', '早', ' '), (0.61, 0.97, 0.5)))
        lines = RapidOcr(eng).lines(frame, (5, 5, 25, 35))
        self.assertEqual([(l.box, l.text, l.confidence) for l in lines],
                         [((5, 5, 15, 15), '早', 0.97), ((7, 17, 15, 26), '安', 0.61)])
        self.assertEqual(RapidOcr(FakeRapid((None, None, None))).lines(frame, (0, 0, 10, 10)), [])

    def test_nothing_read(self):
        frame = np.zeros((40, 60, 3), dtype=np.uint8)
        res = RapidOcr(FakeRapid((None, None, None))).read(frame, (0, 0, 10, 10))
        self.assertEqual((res.text, res.confidence), ('', 1.0))
        self.assertEqual(RapidOcr(FakeRapid((None, None, None))).read(frame, (50, 50, 70, 70)).text, '')


@unittest.skipUnless(HAVE_RAPIDOCR, 'SKIP: rapidocr/onnxruntime not installed (requirements-ocr.txt)')
@unittest.skipUnless(HAVE_PIL and FONT, 'SKIP: no Pillow or no CJK font to draw the test text')
class RapidOcrRealTest(unittest.TestCase):
    """Runs the real models on text drawn here (never a screenshot)."""

    @classmethod
    def setUpClass(cls):
        cls.engine = load_engine('rapidocr')

    def draw(self, lines, size=15):
        from PIL import Image, ImageDraw, ImageFont
        img = Image.new('RGB', (1280, 800), (245, 245, 245))
        d = ImageDraw.Draw(img)
        d.rectangle((377, 300, 377 + 24 + size * 12, 300 + 20 + 22 * len(lines)), fill=(255, 255, 255))
        font = ImageFont.truetype(FONT, size)
        for i, line in enumerate(lines):
            d.text((389, 310 + 22 * i), line, font=font, fill=(25, 25, 25))
        return np.asarray(img), (377, 300, 377 + 24 + size * 12, 300 + 20 + 22 * len(lines))

    def test_reads_a_wrapped_chinese_bubble(self):
        frame, box = self.draw(['今天晚上一起去', '吃饺子吧'])
        res = self.engine.read(frame, box)
        self.assertEqual(res.text, '今天晚上一起去吃饺子吧')
        self.assertGreater(res.confidence, 0.8)
        self.assertLessEqual(res.confidence, 1.0)

    def test_mixed_line_and_empty_box(self):
        frame, box = self.draw(['明天见 abc 123'])
        res = self.engine.read(frame, box)
        self.assertEqual(res.text.replace(' ', ''), '明天见abc123')
        self.assertGreater(res.confidence, 0.8)
        empty = self.engine.read(frame, (700, 100, 900, 200))
        self.assertEqual((empty.text, empty.confidence), ('', 1.0))


if __name__ == '__main__':
    unittest.main()
