import unittest

from log import sanitize
from tests.synth import LogBuffer


class PrivacyLogTest(unittest.TestCase):
    def test_only_metadata_survives(self):
        out = sanitize({'evt': 'send', 'status': 'sent', 'len': 7, 'ms': 1234.9,
                        'conf': 0.912345, 'hmac': 'ab12' * 8,
                        'text': '妈妈说的话', 'title': 'Z01 妈妈', 'account': 'Z01',
                        'reason': '包含正文的原因', 'kind': 'text 你好'})
        self.assertEqual(out, {'evt': 'send', 'status': 'sent', 'len': 7, 'ms': 1234,
                               'conf': 0.912, 'hmac': 'ab12' * 8})

    def test_written_line_has_no_text(self):
        logs = LogBuffer()
        logs.log('gap', text='秘密', count=2, hmac='not-hex!')
        line = logs.stream.getvalue()
        self.assertNotIn('秘密', line)
        self.assertNotIn('not-hex', line)
        self.assertEqual(logs.records()[0]['count'], 2)


if __name__ == '__main__':
    unittest.main()
