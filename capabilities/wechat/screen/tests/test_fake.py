import io
import json
import os
import unittest

import config
import fake
from tests.synth import make_config, temp_dir


class FakeModeTest(unittest.TestCase):
    def test_refuses_production_paths(self):
        cfg = make_config(temp_dir(self))
        for key in ('socket_path', 'state_dir', 'hmac_key_path'):
            bad = dict(cfg, **{key: config.DEFAULTS[key]})
            with self.assertRaises(SystemExit):
                fake.make_driver(bad, stdin=io.BytesIO(b''), out=io.BytesIO())

    def test_fake_is_not_a_config_key(self):
        path = os.path.join(temp_dir(self), 'c.json')
        with open(path, 'w') as f:
            json.dump({'fake': True}, f)
        with self.assertRaises(ValueError):
            config.load(path)

    def test_stdin_script_and_dump(self):
        cfg = make_config(temp_dir(self))
        out = io.BytesIO()
        script = '\n'.join(json.dumps(c, ensure_ascii=False) for c in [
            {'op': 'add_chat', 'title': 'Z01 t', 'msgs': [{'text': '合成甲'}]},
            {'op': 'incoming', 'title': 'Z01 t', 'msgs': [{'text': '合成乙'}]},
            {'op': 'dump', 'title': 'Z01 t'},
        ]).encode('utf-8')
        d = fake.FakeDriver(cfg, out)
        d.read_commands(io.BytesIO(script))
        self.assertTrue(d.stop.is_set())          # stdin closed: the process stops
        d.tick()
        self.assertEqual([e['text'] for e in d.events.since(0)[0]], ['合成乙'])
        dump = json.loads(out.getvalue().decode('utf-8'))
        self.assertEqual(dump['msgs'], [{'side': 'left', 'kind': 'text', 'text': '合成甲'},
                                        {'side': 'left', 'kind': 'text', 'text': '合成乙'}])


if __name__ == '__main__':
    unittest.main()
