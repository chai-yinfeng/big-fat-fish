import unittest

import bubbles
from tests.synth import FakeOcr, FakeWeChat, Msg, cal_copy, left, right, system


class BubbleTest(unittest.TestCase):
    def setUp(self):
        self.cal = cal_copy()
        self.s = FakeWeChat(self.cal)

    def show(self, *msgs):
        self.s.add_chat('Z01 t', list(msgs))
        self.s._open('Z01 t')
        return self.s.capture()

    def test_sides_left_white_right_green_center_gray(self):
        img = self.show(left('早上好'), system('09:30'), right('收到 #0001'),
                        left('一条比较长的消息，会折成两行显示出来的那种'))
        got = [(b.side, b.kind) for b in bubbles.segment(img, self.cal)]
        self.assertEqual(got, [('left', 'text'), ('center', 'system'),
                               ('right', 'text'), ('left', 'text')])

    def test_non_text_shapes(self):
        img = self.show(Msg('left', 'image'), Msg('left', 'sticker'), Msg('left', 'card', 'c'),
                        Msg('right', 'image'))
        got = [(b.side, b.kind) for b in bubbles.segment(img, self.cal)]
        self.assertEqual(got, [('left', 'image'), ('left', 'sticker'), ('left', 'card'),
                               ('right', 'image')])

    def test_read_items_voice_recall_and_time_skipped(self):
        img = self.show(system('昨天 21:04'), left('嗯'), Msg('left', 'voice', seconds=8),
                        system('对方撤回了一条消息'), system('你已添加了对方'))
        items = bubbles.read_items(img, FakeOcr(self.s), self.cal)
        self.assertEqual([(i.side, i.kind) for i in items],
                         [('left', 'text'), ('left', 'voice'), ('center', 'recall'),
                          ('center', 'system')])
        self.assertEqual(items[0].text, '嗯')
        self.assertEqual(items[1].voice_seconds, 8)

    def test_partial_top_block_is_dropped(self):
        msgs = [left('第%02d条' % i) for i in range(30)]
        img = self.show(*msgs)
        blocks = bubbles.segment(img, self.cal)
        top = self.cal['regions']['chat'][1]
        self.assertTrue(all(b.box[1] > top for b in blocks))
        self.assertLess(len(blocks), 30)

    def test_send_markers(self):
        img = self.show(right('ok'), right('wait', 'spinner'), right('bad', 'error'))
        blocks = bubbles.segment(img, self.cal)
        self.assertEqual([b.side for b in blocks], ['right'] * 3)   # marker not in the box
        self.assertEqual([bubbles.send_marker(img, b.box, self.cal) for b in blocks],
                         ['none', 'spinner', 'error'])


if __name__ == '__main__':
    unittest.main()
