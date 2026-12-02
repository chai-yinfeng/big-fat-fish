import json
import os
import threading
import unittest

from events import EventStore
from tests.synth import FakeClock, LogBuffer, temp_dir


class EventStoreTest(unittest.TestCase):
    def test_seq_continues_after_restart(self):
        d = temp_dir(self)
        logs = LogBuffer()
        s = EventStore(d, logs.log, FakeClock())
        s.append('Z01', 'text', text='t', ocrConfidence=0.9)
        s.append('Z01', 'image')
        evs, last = s.since(0)
        self.assertEqual([e['seq'] for e in evs], [1, 2])
        self.assertEqual(evs[0]['eventId'], 'wechat:Z01:1')
        s.since(2)                                  # bridge acknowledges 2
        s2 = EventStore(d, logs.log, FakeClock())
        self.assertEqual(s2.last_seq(), 2)
        self.assertEqual(s2.since(0)[0], [])        # no gap: everything was acknowledged
        self.assertEqual(s2.append('Z02', 'voice', voiceSeconds=3)['seq'], 3)
        with open(os.path.join(d, 'seq.json')) as f:
            self.assertEqual(json.load(f), {'lastSeq': 3, 'acked': 2})

    def test_unacknowledged_events_become_a_gap_after_restart(self):
        d = temp_dir(self)
        logs = LogBuffer()
        s = EventStore(d, logs.log, FakeClock())
        s.append('Z01', 'text', text='t')
        s.append('Z01', 'text', text='u')
        s.since(1)
        s2 = EventStore(d, logs.log, FakeClock())
        evs, last = s2.since(1)
        self.assertEqual([(e['seq'], e['kind'], e['account']) for e in evs], [(3, 'gap', '*')])
        self.assertEqual(last, 3)
        self.assertNotIn('text', evs[0])

    def test_long_poll_wakes_on_append(self):
        s = EventStore(temp_dir(self), LogBuffer().log, FakeClock())
        out = {}
        t = threading.Thread(target=lambda: out.update(r=s.since(0, wait=5)))
        t.start()
        s.append('Z01', 'sticker')
        t.join(5)
        self.assertEqual([e['kind'] for e in out['r'][0]], ['sticker'])

    def test_rejects_unknown_kind(self):
        s = EventStore(temp_dir(self), LogBuffer().log, FakeClock())
        with self.assertRaises(ValueError):
            s.append('Z01', 'system')

    def test_event_text_never_logged(self):
        logs = LogBuffer()
        s = EventStore(temp_dir(self), logs.log, FakeClock())
        s.append('Z01', 'text', text='SECRET-WORDS', ocrConfidence=0.91)
        out = logs.stream.getvalue()
        self.assertNotIn('SECRET', out)
        rec = logs.evts('event')[0]
        self.assertEqual((rec['kind'], rec['len'], rec['conf']), ('text', 12, 0.91))


if __name__ == '__main__':
    unittest.main()
