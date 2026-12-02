import unittest

import badges
from tests.synth import RED, FakeOcr, FakeWeChat, cal_copy, disc, fill, left


class BadgeTest(unittest.TestCase):
    def setUp(self):
        self.cal = cal_copy()
        self.s = FakeWeChat(self.cal)
        self.s.add_chat('Z01 a', [left('x')], unread=3)
        self.s.add_chat('Z02 b', [left('y')], unread=0)
        self.s.add_chat('Z03 c', [left('z')], unread=120)

    def test_finds_red_round_badges_by_row(self):
        img = self.s.capture()
        found = badges.find_badges(img, self.cal)
        self.assertEqual([b.row for b in found], [1, 3])
        ocr = FakeOcr(self.s)
        self.assertEqual(badges.read_count(img, found[0], ocr), 3)
        self.assertIsNone(badges.read_count(img, found[1], ocr))   # "99+"

    def test_ignores_square_red_blob_gray_dot_and_tiny_noise(self):
        img = self.s.capture()
        top = self.cal['list']['row_top'] + 2 * self.cal['list']['row_height']
        fill(img, (105, top + 4, 130, top + 29), RED)                 # square: fill 1.0
        top4 = top + self.cal['list']['row_height'] * 2
        disc(img, 118, top4 + 14, 6, (190, 190, 190))                  # muted chat gray dot
        fill(img, (110, top4 + 4, 113, top4 + 7), RED)                 # 9 px of noise
        self.assertEqual([b.row for b in badges.find_badges(img, self.cal)], [1, 3])

    def test_badge_outside_avatar_corner_is_ignored(self):
        img = self.s.capture()
        top = self.cal['list']['row_top'] + 2 * self.cal['list']['row_height']
        disc(img, 250, top + 30, 9, RED)          # red disc in the title area of the row
        self.assertEqual([b.row for b in badges.find_badges(img, self.cal)], [1, 3])


if __name__ == '__main__':
    unittest.main()
