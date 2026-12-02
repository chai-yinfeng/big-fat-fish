import unittest

from attribution import attribute


class AttributionTest(unittest.TestCase):
    def test_accepts_code_alone_or_with_name(self):
        for title in ('Z01', 'Z01 妈妈', 'Z42  老王 (同事)', ' Z07 x '):
            self.assertTrue(attribute(title).ok, title)
        self.assertEqual(attribute('Z01 妈妈').account, 'Z01')

    def test_rejects_anything_not_starting_with_exact_code(self):
        for title in ('妈妈', '妈妈 Z01', 'Z1', 'Z012', 'Z01妈妈', 'z01 妈妈', 'ZO1 妈妈',
                      'Z01\n妈妈', '', 'XZ01', '群聊(3)', 'Z0１x'):
            res = attribute(title)
            self.assertFalse(res.ok, title)
            self.assertIsNone(res.account)

    def test_confidence_known_codes_and_expected_code(self):
        self.assertEqual(attribute('Z01 a', 0.5, 0.8).reason, 'low_confidence')
        self.assertEqual(attribute('Z09 a', known={'Z01'}).reason, 'unknown_code')
        self.assertEqual(attribute('Z02 a', expect='Z01').reason, 'mismatch')
        self.assertTrue(attribute('Z01 a', 0.9, 0.8, known={'Z01'}, expect='Z01').ok)


if __name__ == '__main__':
    unittest.main()
