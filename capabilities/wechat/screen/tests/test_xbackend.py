import unittest

from health import WindowInfo
from xbackend import XdotoolBackend


class Recording(XdotoolBackend):
    def __init__(self, **kw):
        super().__init__(**kw)
        self.calls = []

    def _run(self, args):
        self.calls.append(args)
        return 0, b''


class XdotoolCommandsTest(unittest.TestCase):
    def test_move_resize_uses_the_window_id(self):
        x = Recording()
        x.move_resize(WindowInfo(180, 70, 917, 667, wid='14680078'), 0, 0, 1280, 800)
        self.assertEqual(x.calls, [['xdotool', 'windowmove', '14680078', '0', '0',
                                    'windowsize', '14680078', '1280', '800']])

    def test_move_resize_without_id_does_nothing(self):
        x = Recording()
        x.move_resize(WindowInfo(180, 70, 917, 667), 0, 0, 1280, 800)
        self.assertEqual(x.calls, [])

    def test_pointer_rests_after_click_and_scroll(self):
        x = Recording(rest=(1100, 20))
        x.click(795, 705)
        x.scroll(796, 368, 'up', 5)
        self.assertEqual(x.calls[0][-3:], ['mousemove', '1100', '20'])
        self.assertEqual(x.calls[1][-3:], ['mousemove', '1100', '20'])
        self.assertEqual(Recording().calls, [])
        plain = Recording()
        plain.click(1, 2)
        self.assertEqual(plain.calls, [['xdotool', 'mousemove', '--sync', '1', '2', 'click', '1']])


if __name__ == '__main__':
    unittest.main()
