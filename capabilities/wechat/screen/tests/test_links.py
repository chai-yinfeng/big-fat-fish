"""The address of a link card: its menu is looked at, never used; one click;
the one address the image's xdg-open wrote (links.py). Synthetic screens and
addresses only."""

import os
import unittest

from health import WindowInfo
from links import OpenedLinks
from tests.synth import Msg, left, temp_dir
from tests.test_waiting import DAD, MOM, Base

URL = 'https://video.mock.example/v/1?a=b&c=%5B1%5D'


def link(title='合成视频标题', opens=URL):
    m = Msg('left', 'card', card={'type': 'link', 'title': title, 'description': '合成简介', 'source': '合成视频站'})
    m.opens = opens
    return m


class OpenedLinksTest(unittest.TestCase):
    def test_taken_once_and_checked(self):
        d = temp_dir(self)
        links = OpenedLinks(d)
        for i, text in enumerate((URL, 'file:///etc/passwd', 'https://a b', 'https://a\nhttps://b', 'https://' + 'x' * 3000, '')):
            with open(os.path.join(d, 'url.%d' % i), 'w') as f:
                f.write(text)
        os.symlink('/etc/hosts', os.path.join(d, 'url.7'))
        with open(os.path.join(d, 'new.abc'), 'w') as f:
            f.write(URL)
        self.assertEqual(links.count(), 7)
        self.assertEqual(links.take(), [URL] + [None] * 6)
        self.assertEqual((links.take(), os.listdir(d)), ([], ['new.abc']))
        self.assertFalse(OpenedLinks(os.path.join(d, 'none')).there())


class LinkCardTest(Base):
    def setUp(self):
        super().setUp()
        self.dir = self.d.cfg['link_dir']
        os.makedirs(self.dir)
        self.wrote = 0
        self.s.on_card = lambda m: self.write(m.opens) if m.opens else None

    def write(self, url):
        self.wrote += 1
        with open(os.path.join(self.dir, 'url.%d' % self.wrote), 'w') as f:
            f.write(url)

    def test_the_address_comes_with_the_card(self):
        m = link()
        self.s.incoming(MOM, m, left('合成你看看'))
        evs = self.ticks(3)
        self.assertEqual(self.kinds(evs), [('Z01', 'card'), ('Z01', 'text')])
        self.assertEqual(evs[0]['card'], {'type': 'link', 'title': '合成视频标题', 'description': '合成简介',
                                          'source': '合成视频站', 'url': URL, 'ocrConfidence': 0.97})
        self.assertEqual((self.s.card_clicks, self.s.menu_opened, self.s.menu_clicks, self.s.menu), ([m], 1, 0, None))
        self.assertEqual((os.listdir(self.dir), self.s.other_chat_clicks), ([], 0))
        log = self.logs.stream.getvalue()
        for word in ('合成', 'mock.example', '\\u'):
            self.assertNotIn(word, log)

    def test_one_that_opens_inside_wechat_is_not_clicked(self):
        self.s.incoming(MOM, link(opens=None))
        evs = self.ticks(3)
        self.assertEqual(self.kinds(evs), [('Z01', 'card')])
        self.assertNotIn('url', evs[0]['card'])
        self.assertEqual((self.s.card_clicks, self.s.menu_opened, self.s.menu_clicks, self.s.menu), ([], 1, 0, None))

    def test_none_or_several_addresses_are_none(self):
        self.write('https://old.mock.example/')                # of an earlier moment: not this card's
        self.s.on_card = None
        self.s.incoming(MOM, link('合成标题甲'))
        self.assertNotIn('url', self.ticks(3)[0]['card'])
        self.s.on_card = lambda m: (self.write(URL), self.write(URL + '2'))
        self.s.incoming(MOM, link('合成标题乙'))
        self.assertNotIn('url', self.ticks(3)[0]['card'])
        self.assertEqual(len(self.s.card_clicks), 2)

    def test_several_cards_each_get_their_own_and_other_chats_go_on(self):
        cards = [link('合成标题' + n, 'https://mock.example/%d' % i) for i, n in enumerate('甲乙丙')]
        self.s.incoming(MOM, *cards)
        evs = self.ticks(1)
        self.s.incoming(DAD, left('合成另一个聊天'))
        evs += self.ticks(8)
        self.assertEqual([e['card']['url'] for e in evs if e['kind'] == 'card'], [m.opens for m in cards])
        self.assertLess([e['kind'] for e in evs].index('text'), 3)
        self.assertEqual(self.s.card_clicks, cards)

    def test_a_menu_that_does_not_close_means_no_click(self):
        self.s.escape_works = False
        self.s.incoming(MOM, link())
        evs = self.ticks(8)
        self.assertEqual((self.s.card_clicks, self.s.menu_clicks), ([], 0))
        self.assertTrue(all('url' not in e.get('card', {}) for e in evs))

    def test_ocr_that_fails_over_the_menu_still_closes_it(self):
        read = self.d.ocr.lines

        def lines(frame, box):
            if self.s.menu:
                raise RuntimeError('mock')
            return read(frame, box)
        self.d.ocr.lines = lines
        self.s.incoming(MOM, link())
        evs = self.ticks(8)
        self.assertEqual(self.kinds(evs), [('Z01', 'card')])
        self.assertNotIn('url', evs[0]['card'])
        self.assertEqual((self.s.menu, self.s.card_clicks, self.s.menu_clicks), (None, [], 0))

    def test_a_late_menu_or_none_at_all(self):
        self.s.menu_after = 3
        self.s.incoming(MOM, link('合成标题甲'))
        self.assertEqual(self.ticks(3)[0]['card']['url'], URL)
        self.s.right_click = lambda x, y: None
        self.s.incoming(MOM, link('合成标题乙'))
        evs = self.ticks(6)
        self.assertEqual(self.kinds(evs), [('Z01', 'card')])
        self.assertEqual((len(self.s.card_clicks), 'url' in evs[0]['card']), (1, False))

    def test_a_card_that_moved_away_is_not_clicked(self):
        m = link()
        opened = self.s.right_click

        def then_more(x, y):
            opened(x, y)
            self.s.chats[MOM].append(left('合成新来的话'))       # everything moves up under the menu
        self.s.right_click = then_more
        self.s.incoming(MOM, m)
        evs = self.ticks(10)
        self.assertEqual([e['kind'] for e in evs][:1], ['card'])
        self.assertEqual((self.s.card_clicks, self.s.menu_clicks, self.s.other_chat_clicks), ([], 0, 0))

    def test_a_window_it_opens_is_closed(self):
        web = WindowInfo(0, 0, 1100, 700, wid='9')               # as large as a main window
        self.s.on_card = lambda m: setattr(self.s, 'wins', self.s.wins + [web])
        self.s.incoming(MOM, link(), left('合成你看看'))
        self.assertEqual(self.kinds(self.ticks(3)), [('Z01', 'card'), ('Z01', 'text')])
        self.assertEqual((self.s.closed, self.s.moves), ([web], []))

    def test_miniprograms_groups_and_an_older_image_are_left_alone(self):
        self.s.incoming(MOM, Msg('left', 'card', card={'type': 'miniprogram', 'title': '合成商品', 'source': '合成小店'}))
        self.assertEqual(self.kinds(self.ticks(1)), [('Z01', 'card')])
        group = '合成群(3)'
        self.s.add_chat(group, [left('合成早')])
        self.ticks(1)
        m = link()
        m.speaker = '合成甲'
        self.s.incoming(group, m)
        self.assertEqual(self.kinds(self.ticks(1)), [('group:合成群', 'card')])
        os.rmdir(self.dir)
        self.s.incoming(MOM, link())
        self.assertEqual(self.kinds(self.ticks(1)), [('Z01', 'card')])
        self.assertEqual((self.s.menu_opened, self.s.card_clicks), (0, []))


if __name__ == '__main__':
    unittest.main()
