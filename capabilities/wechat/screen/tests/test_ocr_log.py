"""Calibration numbers: title, input readback and badge reads log their OCR
confidence (evt "ocr"), never the text they read."""

import json
import unittest

import badges
from nav import Navigator
from ocr import OcrResult, OcrTap
from tests.synth import FakeClock, FakeOcr, FakeWeChat, LogBuffer, cal_copy, left, make_driver
from tests.test_sender import do_send


class OcrLogTest(unittest.TestCase):
    def test_tap_keeps_the_lowest_confidence_and_passes_results_through(self):
        class Engine:
            def __init__(self):
                self.values = [0.97, 0.81, 0.93]

            def read(self, frame, box, scale=1):
                return OcrResult('secret text', self.values.pop(0))

        tap = OcrTap(Engine())
        self.assertIsNone(tap.confidence)
        self.assertEqual([tap.read(None, (0, 0, 1, 1)).text for _ in range(3)], ['secret text'] * 3)
        self.assertEqual(tap.confidence, 0.81)

    def test_title_and_badge_reads_log_only_the_number(self):
        cal = cal_copy()
        screen = FakeWeChat(cal)
        screen.add_chat('Z01 张三', [left('今天去医院复查')], unread=3)
        logs = LogBuffer()
        nav = Navigator(screen, FakeOcr(screen, confidence=0.876), cal, FakeClock().sleep, log=logs.log)
        img = screen.capture()
        nav.title(img)
        found = badges.find_badges(img, cal)
        badges.read_count(img, found[0], FakeOcr(screen, confidence=0.912), logs.log)
        rows = logs.evts('ocr')
        self.assertEqual([(r['kind'], r['conf']) for r in rows], [('title', 0.876), ('badge', 0.912)])
        for r in rows:
            self.assertEqual(set(r), {'ts', 'evt', 'kind', 'conf'})
        out = json.dumps(logs.records(), ensure_ascii=False)
        for word in ('张三', 'Z01', '医院'):
            self.assertNotIn(word, out)

    def test_a_send_logs_the_readback_confidence_and_no_text(self):
        driver, screen, clock, logs = make_driver(self)
        screen.add_chat('Z01 妈妈', [left('在吗')])
        driver.tick()
        result = do_send(driver, 'Z01', '明天下午三点见', 'calib-1')
        self.assertEqual(result['status'], 'sent')
        kinds = [r['kind'] for r in logs.evts('ocr')]
        self.assertIn('input', kinds)
        self.assertNotIn('明天下午三点见', logs.stream.getvalue())


if __name__ == '__main__':
    unittest.main()
