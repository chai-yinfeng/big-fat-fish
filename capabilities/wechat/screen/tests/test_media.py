"""MediaStore and the image/sticker mediaId on events (synthetic screens)."""

import unittest
import zlib

import numpy as np

import frame as fr
from media import MediaStore
from tests.synth import FakeClock, Msg, left, make_driver

MOM = 'Z01 妈妈'


def png_size(data):
    assert data[:8] == b'\x89PNG\r\n\x1a\n'
    return int.from_bytes(data[16:20], 'big'), int.from_bytes(data[20:24], 'big')


class MediaStoreTest(unittest.TestCase):
    def test_take_once(self):
        m = MediaStore(clock=FakeClock())
        mid = m.put(b'x' * 10)
        self.assertRegex(mid, r'^[0-9a-f]{32}$')
        self.assertEqual(m.take(mid), b'x' * 10)
        self.assertIsNone(m.take(mid))
        self.assertIsNone(m.take('0' * 32))
        st = m.stats()
        self.assertEqual((st['held'], st['bytes'], st['stored'], st['taken']), (0, 0, 1, 1))

    def test_expires(self):
        clock = FakeClock()
        m = MediaStore(ttl=600, clock=clock)
        mid = m.put(b'abc')
        clock.t += 599
        self.assertEqual(m.stats()['held'], 1)
        clock.t += 1
        self.assertIsNone(m.take(mid))
        self.assertEqual(m.stats()['expired'], 1)
        self.assertEqual(m.stats()['bytes'], 0)

    def test_caps_refuse_new_keep_old(self):
        m = MediaStore(max_items=2, max_bytes=100, clock=FakeClock())
        a, b = m.put(b'1' * 10), m.put(b'2' * 10)
        self.assertIsNone(m.put(b'3'))                 # count cap
        self.assertEqual(m.take(a), b'1' * 10)
        self.assertIsNone(m.put(b'4' * 95))            # byte cap: 10 + 95 > 100
        self.assertIsNotNone(m.put(b'5' * 90))
        self.assertEqual(m.take(b), b'2' * 10)         # old ones are not pushed out
        self.assertEqual(m.stats()['refused'], 2)

    def test_png_bytes_roundtrip(self):
        img = np.arange(4 * 3 * 3, dtype=np.uint8).reshape(4, 3, 3)
        data = fr.png_bytes(img)
        self.assertEqual(png_size(data), (3, 4))
        idat = data[data.index(b'IDAT') + 4:data.index(b'IEND') - 8]
        raw = zlib.decompress(idat)
        self.assertEqual(raw, b''.join(b'\x00' + img[y].tobytes() for y in range(4)))


class MediaEventTest(unittest.TestCase):
    def setUp(self):
        self.d, self.s, self.clock, self.logs = make_driver(self)
        self.s.add_chat(MOM, [left('早')])
        self.d.tick()

    def new(self):
        return [e for e in self.d.events.since(0)[0]]

    def test_image_and_sticker_events_carry_a_media_id_taken_once(self):
        self.s.incoming(MOM, Msg('left', 'image'), Msg('left', 'sticker'),
                        Msg('left', 'text', '合成回复', quote='合成甲：合成原话'))
        self.d.tick()
        evs = self.new()
        self.assertEqual([e['kind'] for e in evs], ['image', 'sticker', 'text'])
        img, sticker, text = evs
        self.assertNotEqual(img['mediaId'], sticker['mediaId'])
        self.assertEqual(png_size(self.d.media_take(img['mediaId'])), (120, 90))
        self.assertIsNone(self.d.media_take(img['mediaId']))
        self.assertEqual(png_size(self.d.media_take(sticker['mediaId'])), (101, 101))   # the synthetic disc, r 50
        self.assertNotIn('mediaId', text)
        self.assertEqual(text['quote'], {'text': '合成甲：合成原话', 'ocrConfidence': 0.95})
        log = self.logs.stream.getvalue()
        self.assertNotIn('合成', log)
        self.assertNotIn(img['mediaId'], log)

    def test_full_store_still_reports_without_media_id(self):
        self.d.media.max_items = 1
        self.s.incoming(MOM, Msg('left', 'image'), Msg('left', 'sticker'))
        self.d.tick()
        evs = self.new()
        self.assertEqual([e['kind'] for e in evs], ['image', 'sticker'])
        self.assertIn('mediaId', evs[0])
        self.assertNotIn('mediaId', evs[1])
        self.assertEqual(self.d.state()['media']['refused'], 1)
        self.assertEqual([r.get('count') for r in self.logs.evts('media_full')], [1])

    def test_expired_after_ttl(self):
        self.s.incoming(MOM, Msg('left', 'image'))
        self.d.tick()
        mid = self.new()[0]['mediaId']
        self.clock.t += self.d.cfg['media_ttl']
        self.d.tick()
        self.assertEqual(self.d.state()['media']['held'], 0)
        self.assertIsNone(self.d.media_take(mid))


if __name__ == '__main__':
    unittest.main()
