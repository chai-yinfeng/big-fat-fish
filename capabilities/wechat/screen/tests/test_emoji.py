import os
import unittest

import numpy as np

import bubbles
import emoji
from tests.synth import FakeOcr, FakeWeChat, cal_copy, emoji_pattern, left, temp_dir, with_emoji


class EmojiTest(unittest.TestCase):
    def setUp(self):
        self.cal = cal_copy()
        self.s = FakeWeChat(self.cal)
        self.dir = temp_dir(self)

    def show(self, *msgs):
        self.s.add_chat('Z01 t', list(msgs))
        self.s._open('Z01 t')
        return self.s.capture()

    def capture_template(self, name):
        """As phase 1 will do on the real screen: show one emoji, crop what
        the detector finds, save it as <名称>.npy."""
        img = self.show(with_emoji('left', '[%s]' % name))
        b = bubbles.segment(img, self.cal)[0]
        box = bubbles.inner(b.box, self.cal['bubbles']['text_pad'])
        found = emoji.find_emoji(img, box, self.cal['bubbles']['white'], self.cal)
        self.assertEqual(len(found), 1)
        np.save(os.path.join(self.dir, name + '.npy'), np.array(img[found[0][1]:found[0][3], found[0][0]:found[0][2]]))

    def read(self, *msgs, templates=None):
        img = self.show(*msgs)
        return bubbles.read_items(img, FakeOcr(self.s), self.cal, templates)

    def test_known_emoji_are_named_unknown_get_a_placeholder(self):
        self.capture_template('微笑')
        self.capture_template('再见')
        tpl = emoji.Templates.load(self.dir)
        self.assertEqual(sorted(n for n, _ in tpl.items), ['再见', '微笑'])
        items = self.read(with_emoji('left', '你好[微笑]呀[大哭]'), with_emoji('right', '[再见]明天见'),
                          left('没有表情的一句'), templates=tpl)
        self.assertEqual([(i.side, i.kind, i.text) for i in items],
                         [('left', 'text', '你好[微笑]呀[表情]'),
                          ('right', 'text', '[再见]明天见'),
                          ('left', 'text', '没有表情的一句')])
        self.assertEqual(items[0].conf, 0.97)

    def test_without_templates_every_emoji_is_a_placeholder(self):
        items = self.read(with_emoji('left', '[微笑][微笑]好的'))
        self.assertEqual(items[0].text, '[表情][表情]好的')
        only = self.read(with_emoji('left', '[微笑]'))
        self.assertEqual((only[0].text, only[0].conf), ('[表情]', 1.0))

    def test_ambiguous_match_is_a_placeholder(self):
        pat = emoji_pattern('微笑')
        tpl = emoji.Templates([('甲', pat), ('乙', pat)])
        self.assertEqual(tpl.match(pat, self.cal['emoji']), '[表情]')
        self.assertEqual(emoji.Templates([('甲', pat)]).match(pat, self.cal['emoji']), '[甲]')

    def test_load(self):
        self.assertEqual(emoji.Templates.load(os.path.join(self.dir, 'missing')).items, [])
        self.assertEqual(emoji.Templates.load().items, [])            # the shipped directory is empty
        np.save(os.path.join(self.dir, 'bad.npy'), np.zeros((4, 4), dtype=np.uint8))
        with self.assertRaises(ValueError):
            emoji.Templates.load(self.dir)

    def test_driver_reads_emoji_with_configured_templates(self):
        from tests.synth import make_driver
        self.capture_template('微笑')
        driver, s, _, _ = make_driver(self)
        driver.emoji = emoji.Templates.load(self.dir)
        s.add_chat('Z01 妈妈', [left('早')])
        s.incoming('Z01 妈妈', with_emoji('left', '收到[微笑]'))
        driver.tick()
        evs = driver.events.since(0)[0]
        self.assertEqual([(e['kind'], e.get('text')) for e in evs], [('text', '收到[微笑]')])


if __name__ == '__main__':
    unittest.main()
