import subprocess
import unittest
from unittest import mock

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

    def test_a_window_is_closed_only_when_it_is_the_active_one(self):
        for active, keys in ((b'42\n', 1), (b'7\n', 0), (b'', 0)):
            x = Recording()
            x._run = lambda args: (x.calls.append(args), (0, active))[1]
            x.close_window(WindowInfo(1, 1, 200, 200, wid='42'))
            self.assertEqual(sum('alt+F4' in c for c in x.calls), keys)
        x = Recording()
        x.close_window(WindowInfo(1, 1, 200, 200))
        self.assertEqual(x.calls, [])

    def test_the_active_window_counts_whatever_its_class(self):
        x = Recording()

        def run(args):
            x.calls.append(args)
            if args[1] == 'search':
                return 0, b'42\n'
            if args[1] == 'getactivewindow':
                return 0, b'7\n'
            return 0, b'WINDOW=%s\nX=1\nY=2\nWIDTH=300\nHEIGHT=400\nSCREEN=0\n' % args[-1].encode()
        x._run = run
        self.assertEqual([w.wid for w in x.windows()], ['42', '7'])
        x._run = lambda args: (1, b'') if args[1] == 'getactivewindow' else run(args)
        self.assertEqual([w.wid for w in x.windows()], ['42'])

    def test_activate(self):
        x = Recording()
        x.activate(WindowInfo(1, 1, 200, 200, wid='42'))
        x.activate(WindowInfo(1, 1, 200, 200))
        self.assertEqual(x.calls, [['xdotool', 'windowactivate', '42']])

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

    def test_a_file_is_offered_by_address_as_one_clipboard_type(self):
        for target, content in (('text/uri-list', 'file:///run/wx/out/a%20b/%E8%A1%A8%231.xlsx\r\n'),
                                ('x-special/gnome-copied-files', 'copy\nfile:///run/wx/out/a%20b/%E8%A1%A8%231.xlsx')):
            with mock.patch('subprocess.run', return_value=subprocess.CompletedProcess([], 0)) as run:
                Recording().set_clipboard_file('/run/wx/out/a b/表#1.xlsx', target)
            self.assertEqual(run.call_args.args[0], ['xclip', '-selection', 'clipboard', '-i', '-t', target])
            self.assertEqual(run.call_args.kwargs['input'].decode(), content)
        with self.assertRaises(KeyError):
            Recording().set_clipboard_file('/a', 'text/html')


if __name__ == '__main__':
    unittest.main()
