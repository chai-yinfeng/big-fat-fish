import os
import unittest

import health
from health import WindowInfo
from tests.synth import FakeClock, FakeWeChat, LogBuffer, cal_copy, temp_dir

LOGIN_WIN = WindowInfo(500, 200, 280, 380)


class ClassifyTest(unittest.TestCase):
    def setUp(self):
        self.cal = cal_copy()
        self.s = FakeWeChat(self.cal)

    def state(self):
        return health.classify(self.s.alive, self.s.windows(), self.s.capture(), self.cal)

    def test_logged_in(self):
        self.assertEqual(self.state(), health.LOGGED_IN)

    def test_no_process_or_no_window(self):
        self.s.alive = False
        self.assertEqual(self.state(), health.NO_WINDOW)
        self.s.alive, self.s.wins = True, [WindowInfo(0, 0, 50, 50)]   # tray-sized only
        self.assertEqual(self.state(), health.NO_WINDOW)

    def test_qr_and_confirm(self):
        self.s.wins, self.s.mode = [LOGIN_WIN], 'qr'
        self.assertEqual(self.state(), health.QR_SHOWN)
        self.s.mode = 'confirm'
        self.assertEqual(self.state(), health.CONFIRM_ON_PHONE)

    def test_banner_and_popup(self):
        self.s.mode = 'banner'
        self.assertEqual(self.state(), health.BANNER)
        self.s.mode = 'main'
        self.s.wins = [WindowInfo(0, 0, 1280, 800), WindowInfo(400, 300, 400, 200)]
        self.assertEqual(self.state(), health.POPUP)

    def test_main_window_without_nav_is_unknown(self):
        img = self.s.capture()
        img[:, :64] = (0, 0, 0)
        self.assertEqual(health.classify(True, self.s.windows(), img, self.cal), health.UNKNOWN)


class TrackerTest(unittest.TestCase):
    def test_transition_logged_and_since_persisted(self):
        d = temp_dir(self)
        clock, logs = FakeClock(), LogBuffer()
        t = health.HealthTracker(d, logs.log, clock)
        self.assertEqual(t.update(health.LOGGED_IN), health.UNKNOWN)
        self.assertIsNone(t.update(health.LOGGED_IN))
        clock.sleep(60)
        t.update(health.QR_SHOWN)
        again = health.HealthTracker(d, logs.log, clock)
        self.assertEqual(again.snapshot(), (health.QR_SHOWN, clock.t))
        self.assertEqual([r['state'] for r in logs.evts('state')], ['LOGGED_IN', 'QR_SHOWN'])
        self.assertTrue(os.path.exists(os.path.join(d, 'state.json')))


if __name__ == '__main__':
    unittest.main()
