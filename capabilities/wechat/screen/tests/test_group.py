import unittest

import bubbles
from attribution import GROUP_ACCOUNT, attribute, mentions_self
from calibration import CALIBRATION
from tests.synth import FakeOcr, FakeWeChat, Msg, cal_copy, left, make_driver, right, said, system
from tests.test_sender import do_send

GT = CALIBRATION['group']['title']
FAMILY = '合成家人群(5)'


class GroupTitleTest(unittest.TestCase):
    def test_group_titles(self):
        a = attribute(FAMILY, group_title=GT)
        self.assertEqual((a.ok, a.account, a.member_count, a.group), (True, 'group:合成家人群', 5, True))
        self.assertEqual(attribute('合成 同学 群 （12）', group_title=GT).account, 'group:合成 同学 群')
        self.assertEqual(attribute('Z01 妈妈(3)', group_title=GT).account, 'Z01')   # a remark code wins
        for title in ('(5)', '合成群', '合成群(abc)', '合成\n群(5)'):
            self.assertFalse(attribute(title, group_title=GT).ok, title)
        self.assertFalse(attribute(FAMILY).ok)                                     # groups not recognised
        self.assertEqual(attribute(FAMILY, expect='group:别的群', group_title=GT).reason, 'mismatch')
        self.assertTrue(attribute(FAMILY, expect='group:合成家人群', group_title=GT).ok)
        self.assertTrue(attribute('合成群(5)', known={'Z01'}, group_title=GT).ok)   # known: codes only

    def test_group_account_pattern(self):
        for ok in ('group:合成家人群', 'group:a b'):
            self.assertTrue(GROUP_ACCOUNT.match(ok), ok)
        for bad in ('group:', 'group: a', 'group:a\n', 'group:' + 'x' * 65, 'group:a\tb'):
            self.assertFalse(GROUP_ACCOUNT.match(bad), bad)

    def test_mentions_self(self):
        self.assertTrue(mentions_self('@小鱼 晚上来吗', ['小鱼']))
        self.assertTrue(mentions_self('＠小 鱼 晚上来吗', ['小鱼']))   # full width @, spaces
        self.assertTrue(mentions_self('@ＡＢ 你好', ['AB']))
        self.assertFalse(mentions_self('@所有人 开会', ['小鱼']))
        self.assertFalse(mentions_self('@所有人 开会', ['所有人']))
        self.assertFalse(mentions_self('小鱼 晚上来吗', ['小鱼']))
        self.assertFalse(mentions_self('@小鱼', []))


class GroupSegmentTest(unittest.TestCase):
    def setUp(self):
        self.cal = cal_copy()
        self.s = FakeWeChat(self.cal)

    def show(self, *msgs):
        self.s.add_chat(FAMILY, list(msgs))
        self.s._open(FAMILY)
        return self.s.capture()

    def check(self):
        img = self.show(said('合成甲', '早'), said('合成乙', kind='image'), right('合成回复'),
                        said('合成甲', kind='sticker'), Msg('center', 'system', '12:01'), said('合成乙', '好'))
        items = bubbles.read_items(img, FakeOcr(self.s), self.cal, group=True)
        self.assertEqual([(i.side, i.kind, i.speaker, i.text) for i in items],
                         [('left', 'text', '合成甲', '早'), ('left', 'image', '合成乙', ''),
                          ('right', 'text', None, '合成回复'), ('left', 'sticker', '合成甲', ''),
                          ('left', 'text', '合成乙', '好')])

    def test_nickname_joined_to_its_message(self):
        self.s.speaker_gap = 3          # less than band_gap: one band
        self.check()

    def test_nickname_apart_from_its_message(self):
        self.s.speaker_gap = 8          # a band of its own
        self.check()

    def test_private_chat_reading_is_unchanged(self):
        img = self.show(left('早'), right('好'))
        items = bubbles.read_items(img, FakeOcr(self.s), self.cal)
        self.assertEqual([(i.side, i.text, i.speaker) for i in items], [('left', '早', None), ('right', '好', None)])


class GroupLoopTest(unittest.TestCase):
    def setUp(self):
        self.driver, self.s, self.clock, self.logs = make_driver(self)
        self.driver.cfg['self_nicknames'] = ['合成小鱼']
        self.s.add_chat(FAMILY, [said('合成甲', '很早以前')])
        self.seen = 0

    def new_events(self):
        evs, _ = self.driver.events.since(self.seen)
        if evs:
            self.seen = evs[-1]['seq']
        return evs

    def test_group_events(self):
        self.s.incoming(FAMILY, said('合成甲', '好'), said('合成乙', '好'),
                        said('合成乙', '@合成小鱼 晚上来吗'), said('合成甲', '@所有人 开会'),
                        said('合成甲', kind='image'))
        self.driver.tick()
        evs = self.new_events()
        self.assertEqual([(e['account'], e['kind'], e.get('text')) for e in evs],
                         [('group:合成家人群', 'text', '好'), ('group:合成家人群', 'text', '好'),
                          ('group:合成家人群', 'text', '@合成小鱼 晚上来吗'),
                          ('group:合成家人群', 'text', '@所有人 开会'),
                          ('group:合成家人群', 'image', None)])
        self.assertEqual(evs[0]['eventId'], 'wechat:group:合成家人群:1')
        self.assertEqual([e['group'] for e in evs], [
            {'title': '合成家人群', 'speaker': '合成甲', 'mentionsSelf': False, 'system': False, 'memberCount': 5},
            {'title': '合成家人群', 'speaker': '合成乙', 'mentionsSelf': False, 'system': False, 'memberCount': 5},
            {'title': '合成家人群', 'speaker': '合成乙', 'mentionsSelf': True, 'system': False, 'memberCount': 5},
            {'title': '合成家人群', 'speaker': '合成甲', 'mentionsSelf': False, 'system': False, 'memberCount': 5},
            {'title': '合成家人群', 'speaker': '合成甲', 'mentionsSelf': False, 'system': False, 'memberCount': 5}])
        log = self.logs.stream.getvalue()
        self.assertNotIn('合成', log)                    # no title, nickname or text in the log

    def test_system_line_in_a_group_is_marked_system(self):
        self.s.incoming(FAMILY, said('合成甲', '在吗'))
        self.driver.tick()
        self.new_events()
        self.s.incoming(FAMILY, system('合成甲撤回了一条消息'), system('合成丙加入了群聊'),
                        said('合成乙', '好'))
        self.driver.tick()
        evs = self.new_events()
        self.assertEqual([(e['kind'], e['group']['speaker'], e['group']['system']) for e in evs],
                         [('recall', None, True), ('text', '合成乙', False)])   # a join line is no event

    def test_state_lists_the_groups_seen(self):
        self.assertEqual(self.driver.state()['groups'], [])
        self.s.add_chat('Z01 妈妈', [left('早')])
        self.s.incoming(FAMILY, said('合成甲', '好'))
        self.driver.tick()
        self.s.incoming('Z01 妈妈', left('在吗'))
        self.driver.tick()
        self.assertEqual(self.driver.state()['groups'], [
            {'account': 'group:合成家人群', 'title': '合成家人群', 'memberCount': 5,
             'lastSeen': '2027-01-15T08:00:00Z'}])

    def test_same_text_from_another_speaker_is_new(self):
        self.s.incoming(FAMILY, said('合成甲', '好'))
        self.driver.tick()
        self.new_events()
        self.s.incoming(FAMILY, said('合成乙', '好'))
        self.driver.tick()
        evs = self.new_events()
        self.assertEqual([(e['kind'], e['group']['speaker']) for e in evs], [('text', '合成乙')])

    def test_send_to_a_group(self):
        self.s.incoming(FAMILY, said('合成甲', '在吗'))
        self.driver.tick()
        self.new_events()
        r = do_send(self.driver, 'group:合成家人群', '合成回复在的', 'g1')
        self.assertEqual(r, {'sendId': 'g1', 'status': 'sent'})
        self.assertEqual(self.s.chats[FAMILY][-1].text, '合成回复在的')
        self.assertEqual(self.s.chats[FAMILY][-1].side, 'right')
        self.s.incoming(FAMILY, said('合成乙', '收到'))
        self.driver.tick()
        self.assertEqual([(e['kind'], e.get('text')) for e in self.new_events()], [('text', '收到')])

    def test_send_to_a_group_checks_the_title(self):
        self.s.add_chat('合成家人群二(3)', [])
        self.driver.tick()
        r = do_send(self.driver, 'group:合成家人', '合成回复', 'g2')   # opens 合成家人群(5): not this group
        self.assertEqual((r['status'], r['reason']), ('failed', 'attribution'))
        self.assertEqual(self.s.enter_count, 0)


if __name__ == '__main__':
    unittest.main()
