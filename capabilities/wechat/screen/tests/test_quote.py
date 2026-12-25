"""Quote blocks under a peer's text bubble (bubbles.py). Synthetic screens;
the quote text is synthetic test text."""

import unittest

import bubbles
from tests.synth import INK, FakeOcr, FakeWeChat, Msg, cal_copy, left, right, said, system


def quoted(text, quote, **kw):
    return Msg('left', 'text', text, quote=quote, **kw)


class QuoteTest(unittest.TestCase):
    def setUp(self):
        self.cal = cal_copy()
        self.s = FakeWeChat(self.cal)

    def items(self, *msgs, title='Z01 t'):
        self.s.add_chat(title, list(msgs))
        self.s._open(title)
        img = self.s.capture()
        return bubbles.read_items(img, FakeOcr(self.s), self.cal, group=title.endswith(')'))

    def test_quote_is_attached_to_its_message_not_a_message(self):
        got = self.items(left('合成前一条'), quoted('合成回复内容', '合成甲：合成原话'), left('合成后一条'))
        self.assertEqual([(i.side, i.kind, i.text) for i in got],
                         [('left', 'text', '合成前一条'), ('left', 'text', '合成回复内容'),
                          ('left', 'text', '合成后一条')])
        self.assertIsNone(got[0].quote)
        self.assertEqual(got[1].quote, {'text': '合成甲：合成原话', 'ocrConfidence': 0.95})
        self.assertIsNone(got[2].quote)

    def test_quote_sharing_the_bubbles_band(self):
        # closer than band_gap: still parted from the bubble and read as a quote
        gap = self.cal['bubbles']['band_gap'] - 3
        got = self.items(quoted('合成回复内容', '合成乙: 合成原话', quote_gap=gap))
        self.assertEqual([(i.kind, i.text) for i in got], [('text', '合成回复内容')])
        self.assertEqual(got[0].quote['text'], '合成乙: 合成原话')

    def test_quote_in_a_group_keeps_the_speaker(self):
        got = self.items(said('合成甲', '合成早'), Msg('left', 'text', '合成回复', speaker='合成乙', quote='合成甲：合成早'),
                         title='合成群(3)')
        self.assertEqual([(i.speaker, i.text) for i in got], [('合成甲', '合成早'), ('合成乙', '合成回复')])
        self.assertEqual(got[1].quote['text'], '合成甲：合成早')

    def test_quoted_picture_says_so(self):
        got = self.items(quoted('合成回复内容', '合成甲：[图片]'), quoted('合成又一条', '合成甲：[图片]', quote_conf=0.4))
        self.assertEqual([(i.kind, i.text) for i in got], [('text', '合成回复内容'), ('text', '合成又一条')])
        self.assertEqual(got[0].quote['text'], '合成甲：[图片]')
        self.assertEqual(got[1].quote['text'], '[图片]')         # the name was not read surely

    def test_a_remark_name_leaves_its_code_only(self):
        got = self.items(quoted('合成回复内容', 'Z01 合成备注: 合成原话'))
        self.assertEqual(got[0].quote['text'], 'Z01: 合成原话')

    def test_dark_ink_is_not_a_quote(self):
        # a short box like a quote but with black text: a message of its own
        got = self.items(quoted('合成回复内容', '合成甲：合成原话', quote_ink=INK))
        self.assertEqual(len(got), 2)
        self.assertTrue(all(i.quote is None for i in got))

    def test_too_far_below_is_not_a_quote(self):
        far = self.cal['under']['max_gap'] + 4
        got = self.items(quoted('合成回复内容', '合成甲：合成原话', quote_gap=far))
        self.assertTrue(all(i.quote is None for i in got))
        self.assertEqual(len(got), 2)

    def test_not_under_a_peer_text(self):
        # under our own bubble, a centred line or a peer image: never a quote
        for first in (right('合成我说'), system('合成系统行'), Msg('left', 'image')):
            self.s = FakeWeChat(self.cal)
            m = Msg(first.side, first.kind, first.text, quote='合成甲：合成原话') if first.side == 'left' else first
            got = self.items(m)
            self.assertTrue(all(i.quote is None for i in got), first.kind)

    def test_unsure_reading_carries_no_quote_and_the_message_still_goes(self):
        for kw in ({'quote_conf': 0.5}, {'quote': '没有冒号的一行合成字'}):
            self.s = FakeWeChat(self.cal)
            args = dict({'quote': '合成甲：合成原话'}, **kw)
            got = self.items(quoted('合成回复内容', **args))
            self.assertEqual([(i.kind, i.text, i.quote) for i in got], [('text', '合成回复内容', None)], kw)

    def test_quote_of_a_message_cut_by_the_top_edge_is_dropped_with_it(self):
        import numpy as np
        from tests.synth import GRAY_TEXT, QUOTE_BAR, fill
        bc = self.cal['bubbles']
        cx0, cy0, cx1, cy1 = self.cal['regions']['chat']
        img = np.zeros((800, 1280, 3), dtype=np.uint8)
        img[cy0:cy1, cx0:cx1] = bc['background']
        x0 = bc['content_left']
        fill(img, (x0, cy0, x0 + 200, cy0 + 20), bc['white'])               # cut by the top edge
        fill(img, (x0, cy0 + 28, x0 + 2, cy0 + 47), QUOTE_BAR)              # its quote
        for x in range(x0 + 12, x0 + 160, 8):
            fill(img, (x, cy0 + 32, x + 5, cy0 + 43), GRAY_TEXT)
        fill(img, (x0, cy0 + 100, x0 + 150, cy0 + 136), bc['white'])        # a whole message
        blocks = bubbles.segment(img, self.cal)
        self.assertEqual([(b.side, b.kind, b.box[1], b.quote_box) for b in blocks],
                         [('left', 'text', cy0 + 100, None)])

    def test_peer_image_and_sticker_carry_their_crop_only(self):
        self.s.add_chat('Z01 t', [Msg('left', 'image'), Msg('left', 'sticker'), Msg('right', 'image')])
        self.s._open('Z01 t')
        img = self.s.capture()
        got = bubbles.read_items(img, FakeOcr(self.s), self.cal)
        self.assertEqual([(i.side, i.kind) for i in got],
                         [('left', 'image'), ('left', 'sticker'), ('right', 'image')])
        bc = self.cal['bubbles']
        for item in got[:2]:
            x0, y0, x1, y1 = item.box
            self.assertGreaterEqual(x0, bc['avatar_left'][1])
            self.assertEqual(item.crop.shape, (y1 - y0, x1 - x0, 3))
            self.assertTrue((item.crop == img[y0:y1, x0:x1]).all())
        self.assertIsNone(got[2].crop)
        # the crop never takes part in comparing items
        self.assertEqual(got[0], bubbles.Item(got[0].side, got[0].kind, got[0].box))

    def test_media_box_stays_inside_the_chat_between_avatars(self):
        bc, (cx0, cy0, cx1, cy1) = self.cal['bubbles'], self.cal['regions']['chat']
        self.assertEqual(bubbles.media_box((0, 0, 2000, 2000), self.cal),
                         (bc['avatar_left'][1], cy0, bc['avatar_right'][0], cy1))
        self.assertIsNone(bubbles.media_box((0, 0, 10, 10), self.cal))


if __name__ == '__main__':
    unittest.main()
