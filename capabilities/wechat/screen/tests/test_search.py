"""Opening a chat through the search popup: click the one result row whose
name is the target; never Enter (on 4.1 it opens a web-search suggestion)."""

import unittest

from tests.synth import left, make_driver
from tests.test_sender import do_send

MOM = 'Z01 妈妈'


class SearchTest(unittest.TestCase):
    def setUp(self):
        self.driver, self.s, self.clock, self.logs = make_driver(self)
        self.nav = self.driver.nav
        self.park = self.driver.cal['park_title']

    def searches(self):
        return [(r['reason'], r['count']) for r in self.logs.evts('search')]

    def test_unique_result_is_clicked(self):
        self.s.add_chat(MOM, [left('早')])
        self.s.add_chat('Z02 爸爸', [left('早')])
        self.assertTrue(self.nav.open_account('Z01'))
        self.assertEqual(self.s.current, MOM)
        # the suggestion row repeating "Z01" has no avatar and is not a result
        self.assertEqual(self.searches(), [('ok', 1)])
        self.assertNotIn('Return', self.s.keys)
        self.assertIsNone(self.s.search)

    def test_no_result_clicks_nothing_and_closes_the_popup(self):
        self.s.add_chat('Z02 爸爸', [left('早')])
        self.assertFalse(self.nav.open_account('Z03'))
        self.assertEqual(self.s.current, self.park)
        self.assertEqual(self.searches(), [('no_match', 0)])
        self.assertEqual(self.s.keys[-1], 'Escape')
        self.assertIsNone(self.s.search)

    def test_several_results_click_nothing(self):
        self.s.add_chat('Z01 张三', [left('早')])
        self.s.add_chat('Z01 李四', [left('早')])
        self.assertFalse(self.nav.open_account('Z01'))
        self.assertEqual(self.s.current, self.park)
        self.assertEqual(self.searches(), [('ambiguous', 2)])
        self.assertEqual(self.s.keys[-1], 'Escape')

    def test_a_longer_code_with_the_same_prefix_is_not_the_target(self):
        self.s.add_chat('Z011 别人', [left('早')])
        self.assertFalse(self.nav.open_account('Z01'))          # only Z011 is found
        self.assertEqual(self.searches(), [('no_match', 0)])
        self.s.add_chat(MOM, [left('早')])
        self.assertTrue(self.nav.open_account('Z01'))
        self.assertEqual(self.s.current, MOM)
        self.assertEqual(self.searches()[-1], ('ok', 1))

    def test_park_needs_the_exact_name(self):
        self.s.add_chat(MOM, [left('早')])
        self.s.add_chat(self.park + '2', [])                  # contains the name, is not it
        self.nav.open_account('Z01')
        self.assertTrue(self.nav.park())
        self.assertEqual(self.s.current, self.park)
        self.assertEqual(self.searches()[-1], ('ok', 1))

    def test_no_popup_is_a_safe_failure(self):
        self.s._popup_layout = lambda: None
        self.assertFalse(self.nav.open_account('Z01'))
        self.assertEqual(self.searches(), [('no_popup', 0)])
        self.assertEqual(self.s.keys[-1], 'Escape')

    def test_send_to_an_account_that_is_not_found_fails_before_enter(self):
        self.s.add_chat('Z011 别人', [left('早')])
        self.driver.tick()                                     # LOGGED_IN
        res = do_send(self.driver, 'Z01', 'T0001 你好', 's1')
        self.assertEqual((res['status'], res['reason']), ('failed', 'attribution'))
        self.assertEqual(self.s.enter_count, 0)
        self.assertNotIn('Return', self.s.keys)


if __name__ == '__main__':
    unittest.main()
