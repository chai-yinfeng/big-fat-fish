"""The address of a link card: one click, the one address the image's
xdg-open wrote (links.py), and the windows a card opens instead. Synthetic
screens and addresses only."""

import json
import os
import unittest

import bubbles
import health
from health import WindowInfo
from links import OpenedLinks
from tests.synth import Msg, left, temp_dir
from tests.test_sender import do_send
from tests.test_waiting import DAD, MOM, Base

URL = 'https://video.mock.example/v/1?a=b&c=%5B1%5D'

MAIN = WindowInfo(0, 0, 1280, 800, wid='1')
WEB = WindowInfo(0, 0, 1100, 700, wid='9')               # as large as a main window
SMALL = WindowInfo(320, 90, 420, 560, wid='10')         # over the chat, small as a login window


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
        self.s.wins = [MAIN]
        self.dir = self.d.cfg['link_dir']
        os.makedirs(self.dir)
        self.wrote = 0
        self.s.on_card = lambda m: self.write(m.opens) if m.opens else None

    def write(self, url):
        self.wrote += 1
        with open(os.path.join(self.dir, 'url.%d' % self.wrote), 'w') as f:
            f.write(url)

    def link_log(self, evt='link'):
        rows = [json.loads(line) for line in self.logs.stream.getvalue().splitlines()]
        return [(r['status'], r.get('count')) for r in rows if r['evt'] == evt]

    def test_the_address_comes_with_the_card(self):
        m = link()
        self.s.incoming(MOM, m, left('合成你看看'))
        evs = self.ticks(3)
        self.assertEqual(self.kinds(evs), [('Z01', 'card'), ('Z01', 'text')])
        self.assertEqual(evs[0]['card'], {'type': 'link', 'title': '合成视频标题', 'description': '合成简介',
                                          'source': '合成视频站', 'url': URL, 'ocrConfidence': 0.97})
        self.assertEqual(self.s.card_clicks, [m])
        self.assertEqual(self.link_log(), [('address', 1)])
        self.assertEqual((os.listdir(self.dir), self.s.other_chat_clicks), ([], 0))
        log = self.logs.stream.getvalue()
        for word in ('合成', 'mock.example', '\\u'):
            self.assertNotIn(word, log)

    def test_none_or_several_addresses_are_none(self):
        self.write('https://old.mock.example/')                # of an earlier moment: not this card's
        self.s.on_card = None
        self.s.incoming(MOM, link('合成标题甲'))
        self.assertNotIn('url', self.ticks(3)[0]['card'])
        self.s.on_card = lambda m: (self.write(URL), self.write(URL + '2'))
        self.s.incoming(MOM, link('合成标题乙'))
        self.assertNotIn('url', self.ticks(3)[0]['card'])
        self.assertEqual(len(self.s.card_clicks), 2)
        self.assertEqual(self.link_log(), [('none', 0), ('several', 2)])

    def test_the_same_address_twice_is_one(self):
        self.s.on_card = lambda m: (self.write(URL), self.write(URL))
        self.s.incoming(MOM, link('合成标题甲'))
        self.assertEqual(self.ticks(3)[0]['card']['url'], URL)
        self.s.on_card = lambda m: (self.write(URL), self.write('file:///etc/passwd'))      # one that is none
        self.s.incoming(MOM, link('合成标题乙'))
        self.assertNotIn('url', self.ticks(3)[0]['card'])
        self.assertEqual(self.link_log(), [('address', 2), ('several', 2)])

    def test_several_cards_each_get_their_own_and_other_chats_go_on(self):
        cards = [link('合成标题' + n, 'https://mock.example/%d' % i) for i, n in enumerate('甲乙丙')]
        self.s.incoming(MOM, *cards)
        evs = self.ticks(1)
        self.s.incoming(DAD, left('合成另一个聊天'))
        evs += self.ticks(8)
        self.assertEqual([e['card']['url'] for e in evs if e['kind'] == 'card'], [m.opens for m in cards])
        self.assertLess([e['kind'] for e in evs].index('text'), 3)
        self.assertEqual(self.s.card_clicks, cards)

    def test_a_card_that_is_not_found_is_not_clicked(self):
        find, looked = bubbles.find_card, []
        self.addCleanup(setattr, bubbles, 'find_card', find)
        bubbles.find_card = lambda *a: looked.append(1)
        self.s.incoming(MOM, link(), left('合成你看看'))
        evs = self.ticks(8)
        self.assertEqual(self.kinds(evs), [('Z01', 'card'), ('Z01', 'text')])
        self.assertNotIn('url', evs[0]['card'])
        self.assertEqual((self.s.card_clicks, len(looked), self.link_log()), ([], 3, [('not_found', 3)]))

    def test_one_whose_turn_never_came(self):
        self.d.cal = dict(self.d.cal, timing=dict(self.d.cal['timing'], link_wait=0.0))
        self.s.incoming(MOM, link())
        self.assertEqual(self.kinds(self.ticks(2)), [('Z01', 'card')])
        self.assertEqual((self.s.card_clicks, self.link_log()), ([], [('not_found', 0)]))

    def test_a_window_it_opens_is_closed(self):
        self.s.on_card = lambda m: self.s.open_web(WEB)
        self.s.incoming(MOM, link(), left('合成你看看'))
        self.assertEqual(self.kinds(self.ticks(3)), [('Z01', 'card'), ('Z01', 'text')])
        self.assertEqual((self.s.closed, self.s.moves, self.link_log(), self.link_log('window')), ([WEB], [], [('none', 0)], [('closed', None)]))

    def test_a_window_that_comes_late_loses_nothing(self):
        self.late(True, ((WEB, range(1, 60, 2)), (SMALL, range(2, 60, 6))))

    def test_nor_does_one_that_comes_late_and_does_not_close(self):
        self.late(False, ((WEB, (10, 19, 22, 28, 48, 52)), (SMALL, (10, 20))))

    def late(self, closes, moments_of):
        # At this look or action after the click: also in the middle of reading, opening another chat, parking.
        for win, moments in moments_of:
            for n in moments:
                with self.subTest(win=win.wid, n=n):
                    self.setUp()
                    self.s.close_works = closes
                    self.s.on_card = lambda m: setattr(self.s, 'later', [n, lambda: self.s.open_web(win)])
                    self.s.incoming(MOM, link(), left('合成你看看'))
                    evs = self.ticks(1)
                    self.s.incoming(DAD, left('合成另一个聊天'))
                    evs += self.ticks(3)
                    self.s.incoming(MOM, left('合成又一句'))
                    evs += self.ticks(4) + self.ticks(4, step=11.0)
                    self.assertEqual(sorted((e['account'], e['kind'], e.get('text')) for e in evs if e['account'] == 'Z01'),
                                     [('Z01', 'card', None), ('Z01', 'text', '合成你看看'), ('Z01', 'text', '合成又一句')])
                    self.assertEqual([(e['kind'], e.get('text')) for e in evs if e['account'] == 'Z02'], [('text', '合成另一个聊天')])
                    self.assertEqual(([w.wid for w in self.s.closed], self.s.wins), ([win.wid], [MAIN]) if closes else ([], [MAIN, self.s.wins[-1]]))
                    self.assertEqual((self.s.current, self.d.tracker.snapshot()[0]), (self.d.cal['park_title'], health.LOGGED_IN))
                    self.assertEqual(len(self.s.card_clicks), 1)

    def test_a_window_that_does_not_close_is_put_behind(self):
        self.s.close_works = False
        for win in (WEB, SMALL):
            self.setUp()
            self.s.close_works = False
            self.s.on_card = lambda m: self.s.open_web(win)
            self.s.incoming(MOM, link(), left('合成你看看'))
            self.assertEqual(self.kinds(self.ticks(4)), [('Z01', 'card'), ('Z01', 'text')])
            self.assertEqual(self.link_log('window'), [('not_closed', 1), ('not_closed', 2), ('not_closed', 3)])
            self.ticks(70)                                      # long after the watch has ended too
            self.s.behind = []                                  # it came up again by itself
            self.s.incoming(DAD, left('合成另一个聊天'))
            self.assertEqual(self.kinds(self.ticks(2)), [('Z02', 'text')])
            self.assertEqual(do_send(self.d, 'Z02', '合成回你', 'x1')['status'], 'sent')
            self.assertEqual((self.s.wins, self.s.moves, self.d.tracker.snapshot()[0]), ([MAIN, win], [], health.LOGGED_IN))

    def test_a_reply_goes_out_though_the_window_comes_meanwhile(self):
        self.s.on_card = None
        self.s.incoming(MOM, link())
        self.ticks(3)
        self.s.on_enter = lambda s: s.open_web(WEB)
        self.assertEqual(do_send(self.d, 'Z01', '合成回你', 'x1')['status'], 'sent')
        self.assertEqual((self.s.enter_count, self.s.closed), (1, [WEB]))

    def test_the_login_and_the_main_window_are_never_closed(self):
        login = WindowInfo(490, 220, 300, 380, wid='20')
        self.s.on_card = None
        self.s.incoming(MOM, link())
        self.ticks(3)
        # logging out: both there for a moment, then the login window alone, then a new main window
        gone = [2, lambda: setattr(self.s, 'wins', [login])]
        self.s.wins = [MAIN, login]
        self.s.later = gone
        self.ticks(3)
        self.s.wins = [login]
        self.s.mode = 'qr'
        self.ticks(3)
        self.s.wins = [WindowInfo(0, 0, 1280, 800, wid='21')]
        self.s.mode = 'main'
        self.ticks(70)
        self.assertEqual(self.s.closed, [])
        # the code is on the screen while the main window is still counted
        self.s.incoming(MOM, link('合成标题乙'))
        self.ticks(3)
        self.s.wins = [login] + self.s.wins
        self.s.mode = 'qr'
        self.ticks(2)
        self.assertEqual(self.s.closed, [])

    def test_a_window_nobody_clicked_for_is_left_alone(self):
        self.s.wins = [MAIN, SMALL]
        self.ticks(3)
        self.assertEqual((self.s.closed, self.d.tracker.snapshot()[0]), ([], health.POPUP))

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
        self.assertEqual(self.s.card_clicks, [])


if __name__ == '__main__':
    unittest.main()
