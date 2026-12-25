import unittest

import bubbles
from tests.synth import FakeOcr, FakeWeChat, Msg, cal_copy, fill, left, right, system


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

    def test_voice_41_layout(self):
        # 4.1: wave icon + N″ in the bubble, a red dot and the 转文字 button beside it
        img = self.show(Msg('left', 'voice', seconds=9, status='unplayed'),
                        Msg('left', 'voice', seconds=4, status='played'),
                        Msg('left', 'voice', seconds=12, status='bare'), left('嗯'))
        blocks = bubbles.segment(img, self.cal)
        self.assertEqual([(b.side, b.kind) for b in blocks],
                         [('left', 'voice'), ('left', 'voice'), ('left', 'text'), ('left', 'text')])
        width = blocks[0].box[2] - blocks[0].box[0]
        self.assertEqual(width, 80 + 4 * 9)      # the button is not part of the bubble
        items = bubbles.read_items(img, FakeOcr(self.s), self.cal)
        self.assertEqual([(i.kind, i.voice_seconds, i.text) for i in items],
                         [('voice', 9, ''), ('voice', 4, ''), ('voice', 12, ''), ('text', None, '嗯')])

    def test_a_typed_line_that_ends_like_a_voice_is_text(self):
        class PastTheIcon(FakeOcr):
            # What a real OCR gives for the part of the line right of a voice's icon.
            def read(self, frame, box, scale=1):
                res = super().read(frame, box, scale)
                return res if scale == 1 else type(res)('27"', 0.99)
        for text in ('屏幕是27"', '他说“我今年5”', "量了 27''", '27″'):
            for show in (left, right):
                item, = bubbles.read_items(self.show(show(text)), PastTheIcon(self.s), self.cal)
                self.assertEqual((item.kind, item.text, item.voice_seconds), ('text', text, None))

    def test_a_voice_is_one_with_or_without_something_beside_it(self):
        for status in ('new', 'unplayed', 'played', 'bare'):
            for result in (None, 'spinning', 'done'):
                m = Msg('left', 'voice', seconds=5, status=status, transcript='合成转写')
                m.result, m.spun = result, 0
                item, = bubbles.read_items(self.show(m), FakeOcr(self.s), self.cal)
                self.assertEqual((item.kind, item.voice_seconds, item.result_box is not None), ('voice', 5, result == 'done'),
                                 (status, result))

    def test_the_pointer_beside_a_typed_line_makes_it_no_voice(self):
        img = self.show(left('合成一句话'))
        block, = bubbles.segment(img, self.cal)
        x, y = block.box[2] + 45, block.box[1] + 10
        fill(img, (x + 4, y, x + 5, y + 17), (0, 0, 0))          # an I-beam, 9 px wide
        fill(img, (x, y, x + 9, y + 1), (0, 0, 0))
        fill(img, (x, y + 16, x + 9, y + 17), (0, 0, 0))
        self.assertEqual(bubbles.segment(img, self.cal), [block])       # and it is not in the box that is read
        item, = bubbles.read_items(img, FakeOcr(self.s), self.cal)
        self.assertEqual((item.kind, item.text), ('text', '合成一句话'))

    def test_a_light_gray_picture_is_no_text_bubble(self):
        for status in ('flat', 'light'):
            img = self.show(left('嗯'), Msg('left', 'image', status=status), left('好'))
            items = bubbles.read_items(img, FakeOcr(self.s), self.cal)
            self.assertEqual([i.kind for i in items], ['text', 'image', 'text'], status)
            self.assertIsNotNone(items[1].crop)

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
