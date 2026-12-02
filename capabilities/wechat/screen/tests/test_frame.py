import os
import stat
import unittest

import numpy as np

import frame as fr
from tests.synth import FakeWeChat, cal_copy, left, temp_dir, write_xwd


class XwdTest(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(1)
        self.img = rng.integers(0, 256, size=(20, 33, 3)).astype(np.uint8)

    def test_round_trip_lsb_32(self):
        np.testing.assert_array_equal(fr.decode_xwd(write_xwd(self.img)), self.img)

    def test_round_trip_msb_32_with_row_padding(self):
        np.testing.assert_array_equal(fr.decode_xwd(write_xwd(self.img, msb=True, pad=4)), self.img)

    def test_round_trip_24bpp(self):
        np.testing.assert_array_equal(fr.decode_xwd(write_xwd(self.img, bpp=24)), self.img)

    def test_read_from_file(self):
        path = os.path.join(temp_dir(self), 'Xvfb_screen0')
        with open(path, 'wb') as f:
            f.write(write_xwd(self.img))
        np.testing.assert_array_equal(fr.read_xwd(path), self.img)

    def test_rejects_garbage_and_truncation(self):
        with self.assertRaises(ValueError):
            fr.decode_xwd(b'\x00' * 200)
        with self.assertRaises(ValueError):
            fr.decode_xwd(write_xwd(self.img)[:-10])


class FingerprintTest(unittest.TestCase):
    def test_watcher_fires_only_on_change(self):
        cal = cal_copy()
        screen = FakeWeChat(cal)
        screen.add_chat('Z01 x', [left('one')])
        screen._open('Z01 x')
        box = cal['regions']['chat_bottom']
        w = fr.RegionWatcher()
        self.assertTrue(w.changed('bottom', screen.capture(), box))      # first sight
        self.assertFalse(w.changed('bottom', screen.capture(), box))     # same frame
        screen.chats['Z01 x'].append(left('a much longer second message here'))
        self.assertTrue(w.changed('bottom', screen.capture(), box))

    def test_dhash_is_64_bits_and_stable(self):
        img = np.zeros((40, 40, 3), dtype=np.uint8)
        img[:, 20:] = 200
        self.assertEqual(fr.dhash(img), fr.dhash(img.copy()))
        self.assertLess(fr.dhash(img), 1 << 64)

    def test_components(self):
        m = np.zeros((10, 10), dtype=bool)
        m[1:3, 1:3] = True
        m[6:9, 5:9] = True
        comps = fr.components(m)
        self.assertEqual(comps, [(1, 1, 3, 3, 4), (5, 6, 9, 9, 12)])


class ThumbnailTest(unittest.TestCase):
    def test_refuses_non_tmpfs(self):
        d = temp_dir(self)
        img = np.zeros((80, 128, 3), dtype=np.uint8)
        self.assertIsNone(fr.save_thumbnail(img, d, tmpfs_check=lambda p: False))
        self.assertEqual(os.listdir(d), [])

    def test_writes_small_private_png_on_tmpfs(self):
        d = os.path.join(temp_dir(self), 'shots')
        img = np.zeros((800, 1280, 3), dtype=np.uint8)
        path = fr.save_thumbnail(img, d, width=64, now=0, tmpfs_check=lambda p: True)
        with open(path, 'rb') as f:
            self.assertEqual(f.read(8), b'\x89PNG\r\n\x1a\n')
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        fr.prune_shots(d, ttl=10, now=os.path.getmtime(path) + 11)
        self.assertEqual(os.listdir(d), [])

    def test_mount_type(self):
        mounts = ('overlay / overlay rw 0 0\n'
                  'tmpfs /dev/shm tmpfs rw 0 0\n'
                  'tmpfs /run/wxscreen tmpfs rw 0 0\n')
        self.assertEqual(fr.mount_fs_type('/run/wxscreen/shots', mounts), 'tmpfs')
        self.assertEqual(fr.mount_fs_type('/state/wxscreen', mounts), 'overlay')
        self.assertEqual(fr.mount_fs_type('/run/wxscreenX', mounts), 'overlay')


if __name__ == '__main__':
    unittest.main()
