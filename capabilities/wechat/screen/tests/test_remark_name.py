"""A remark "Z01 张三": the code is the account; the name after it is for the
eye only and never leaves the driver (logs, events, /state, state files).
"""

import json
import os
import unittest

from tests.synth import left, make_driver
from tests.test_sender import do_send

NAME = '张三'
OTHER = '李四'


def everything_written(driver, logs):
    """All the driver hands out or keeps: logs, events, /state, state files."""
    out = [logs.stream.getvalue(),
           json.dumps(driver.events.since(0)[0], ensure_ascii=False),
           json.dumps(driver.state(), ensure_ascii=False)]
    for root, _, files in os.walk(driver.cfg['state_dir']):
        for name in files:
            with open(os.path.join(root, name), 'rb') as f:
                out.append(f.read().decode('utf-8', 'replace'))
    return '\n'.join(out)


def assert_absent(test, name, written):
    # Logs and some files are written with ensure_ascii: look for the escaped form too.
    for form in (name, json.dumps(name)[1:-1]):
        test.assertNotIn(form, written)


class RemarkWithNameTest(unittest.TestCase):
    def setUp(self):
        self.driver, self.s, self.clock, self.logs = make_driver(self)

    def test_name_after_the_code_is_never_in_any_output(self):
        title = 'Z01 ' + NAME
        self.s.add_chat(title, [left('很早以前')])
        self.driver.tick()
        self.s.incoming(title, left('T0001 晚上好'))
        self.driver.tick()
        evs = self.driver.events.since(0)[0]
        self.assertEqual([(e['account'], e['eventId']) for e in evs], [('Z01', 'wechat:Z01:1')])
        self.assertEqual(do_send(self.driver, 'Z01', 'T0002 好的', 'r1')['status'], 'sent')
        self.assertEqual(self.s.chats[title][-1].text, 'T0002 好的')
        assert_absent(self, NAME, everything_written(self.driver, self.logs))

    def test_same_code_on_two_people_is_not_detected(self):
        # Pinned current behaviour, not a goal: a code must be unique among her
        # contacts (an operating rule); the driver does not check it, so two
        # people sharing Z01 are mixed into one account (their messages share
        # one tail, so a gap may be reported between them).
        a, b = 'Z01 ' + NAME, 'Z01 ' + OTHER
        self.s.add_chat(a, [left('甲的旧消息')])
        self.s.add_chat(b, [left('乙的旧消息')])
        self.driver.tick()
        self.s.incoming(a, left('T0001 甲说'))
        self.driver.tick()
        self.s.incoming(b, left('T0002 乙说'))
        self.driver.tick(); self.driver.tick()
        evs = self.driver.events.since(0)[0]
        self.assertEqual(sorted((e['account'], e.get('text')) for e in evs if e['kind'] == 'text'),
                         [('Z01', 'T0001 甲说'), ('Z01', 'T0002 乙说')])
        # A send to Z01 finds two results in the search popup and opens neither.
        res = do_send(self.driver, 'Z01', 'T0003 回复', 'r1')
        self.assertEqual((res['status'], res['reason']), ('failed', 'attribution'))
        self.assertEqual(sum(self.s.chats[t][-1].text == 'T0003 回复' for t in (a, b)), 0)
        written = everything_written(self.driver, self.logs)
        assert_absent(self, NAME, written)
        assert_absent(self, OTHER, written)


if __name__ == '__main__':
    unittest.main()
