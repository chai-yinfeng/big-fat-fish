"""What a peer's voice, card, file and picture say, and waiting for a
transcript or a picture (loop.py Wait). Synthetic screens and texts only."""

import json
import os
import unittest

from loop import Driver
from tests.synth import FakeOcr, Msg, left, make_driver, said
from tests.test_sender import do_send

MOM, DAD = 'Z01 合成甲', 'Z02 合成乙'


def voice(seconds, transcript=None, **kw):
    return Msg('left', 'voice', seconds=seconds, status='new', transcript=transcript, **kw)


def card(status='ok', **fields):
    return Msg('left', 'card', status=status, card=fields)


class Base(unittest.TestCase):
    def setUp(self):
        self.d, self.s, self.clock, self.logs = make_driver(self)
        self.s.add_chat(MOM, [left('合成旧消息')])
        self.s.add_chat(DAD, [left('合成旧消息二')])
        self.s.incoming(MOM, left('合成垫底'))
        self.d.tick()
        self.seen = 0
        self.new()

    def new(self):
        evs, _ = self.d.events.since(self.seen)
        self.seen = evs[-1]['seq'] if evs else self.seen
        return evs

    def ticks(self, n, step=1.0):
        out = []
        for _ in range(n):
            self.clock.sleep(step)
            self.d.tick()
            out += self.new()
        return out

    def kinds(self, evs):
        return [(e['account'], e['kind']) for e in evs]


class TranscriptTest(Base):
    def test_a_voice_comes_once_with_its_transcript(self):
        self.s.incoming(MOM, voice(3, '合成转写一句'))
        evs = self.ticks(8)
        self.assertEqual(self.kinds(evs), [('Z01', 'voice')])
        self.assertEqual(evs[0]['voiceSeconds'], 3)
        self.assertEqual(evs[0]['transcript'], {'text': '合成转写一句', 'ocrConfidence': 0.97})
        self.assertNotIn('text', evs[0])
        self.assertEqual((self.s.button_clicks, self.s.other_chat_clicks), (1, 0))
        self.assertEqual(self.s.current, self.d.cal['park_title'])
        # the transcript under it is no message, then or later
        self.s.incoming(MOM, left('合成后一条'))
        self.assertEqual([e.get('text') for e in self.ticks(3)], ['合成后一条'])
        log = self.logs.stream.getvalue()
        self.assertNotIn('合成', log)
        self.assertNotIn('\\u', log)

    def test_a_burst_is_not_mixed_up_and_keeps_its_order(self):
        self.s.incoming(MOM, voice(2, '合成第一段'), voice(2, '合成第二段更长一些'), left('合成中间的话'), voice(5, '合成第三段'))
        evs = self.ticks(10)
        self.assertEqual([(e['kind'], e.get('transcript', {}).get('text'), e.get('text')) for e in evs],
                         [('voice', '合成第一段', None), ('voice', '合成第二段更长一些', None),
                          ('text', None, '合成中间的话'), ('voice', '合成第三段', None)])
        self.assertEqual(self.s.button_clicks, 1)       # WeChat does the ones below by itself

    def test_a_burst_longer_than_the_screen(self):
        self.d.cal['timing']['scroll_clicks'] = 3       # messages here; a page holds five of these
        msgs = [voice(2 + i % 3, '合成第%02d段的转写' % i) for i in range(12)]
        self.s.incoming(MOM, *msgs)
        evs = self.ticks(20)
        self.assertEqual([e.get('transcript', {}).get('text') for e in evs], [m.transcript for m in msgs])
        self.assertEqual(self.s.scroll_off, 0)

    def test_a_ring_is_never_a_transcript(self):
        self.s.incoming(MOM, voice(4), left('合成跟着的话'))
        self.assertEqual(self.ticks(20), [])
        self.assertEqual(self.s.chats[MOM][-2].result, 'spinning')
        evs = self.ticks(15)
        self.assertEqual(self.kinds(evs), [('Z01', 'voice'), ('Z01', 'text')])
        self.assertNotIn('transcript', evs[0])
        # it is done after all, too late: still the same message
        self.s.chats[MOM][-2].transcript = '合成迟到的转写'
        self.s.incoming(MOM, left('合成再一条'))
        self.assertEqual([(e['kind'], e.get('text')) for e in self.ticks(40)], [('text', '合成再一条')])

    def test_without_a_button_the_voice_goes_out_after_the_wait(self):
        self.s.incoming(MOM, Msg('left', 'voice', seconds=6, status='bare'))
        self.assertEqual(self.ticks(20), [])
        evs = self.ticks(15)
        self.assertEqual(self.kinds(evs), [('Z01', 'voice')])
        self.assertEqual((self.s.button_clicks, self.s.other_chat_clicks), (0, 0))

    def test_a_failed_one_is_no_transcript_and_is_not_waited_for(self):
        m = voice(3)
        m.fails = 1
        self.s.incoming(MOM, m, left('合成跟着的话'))
        evs = self.ticks(8)
        self.assertEqual(self.kinds(evs), [('Z01', 'voice'), ('Z01', 'text')])
        self.assertNotIn('transcript', evs[0])
        self.assertEqual((m.result, self.s.button_clicks, self.s.other_chat_clicks), ('failed', 1, 0))

    def test_a_failed_one_is_asked_for_once_more_when_the_button_is_back(self):
        self.s.button_after_failure = True
        for fails, said_then in ((1, '合成第二次成了'), (5, None)):
            clicks, m = self.s.button_clicks, voice(3, '合成第二次成了')
            m.fails = fails
            self.s.incoming(MOM, m)
            evs = self.ticks(20)
            self.assertEqual(self.kinds(evs), [('Z01', 'voice')])
            self.assertEqual(evs[0].get('transcript', {}).get('text'), said_then)
            self.assertEqual(self.s.button_clicks - clicks, 2)

    def test_a_person_who_says_those_words_is_heard(self):
        self.s.incoming(MOM, voice(3, '语音未能转换'))
        evs = self.ticks(8)
        self.assertEqual(evs[0]['transcript']['text'], '语音未能转换')

    def test_the_failed_line_is_known_though_misread(self):
        import bubbles
        from ocr import OcrResult

        class Reads:
            def __init__(self, text):
                self.text = text

            def read(self, frame, box, scale=1):
                return OcrResult(self.text, 0.6)
        m = voice(3)
        m.result = 'failed'
        self.s.add_chat(MOM, [m])
        self.s._open(MOM)
        item, = bubbles.read_items(self.s.capture(), FakeOcr(self.s), self.d.cal)
        for text, failed in (('i语音未能转换', True), ('①语音末能转换', True), ('语音未能转', True), ('明天能不能来', False), ('', False)):
            self.assertEqual(bubbles.transcript_failed(item, Reads(text), self.d.cal), failed, text)
            self.assertIsNone(bubbles.read_transcript(item, Reads(text), self.d.cal))

    def test_transcripts_that_come_by_themselves(self):
        # 自动转文字 in WeChat's settings: there is no button, the ring is there at once
        self.s.incoming(MOM, Msg('left', 'voice', seconds=3, status='auto', transcript='合成自动一'),
                        Msg('left', 'voice', seconds=4, status='auto', transcript='合成自动二'))
        evs = self.ticks(10)
        self.assertEqual([(e['kind'], e['transcript']['text']) for e in evs], [('voice', '合成自动一'), ('voice', '合成自动二')])
        self.assertEqual((self.s.button_clicks, self.s.other_chat_clicks), (0, 0))
        failed = Msg('left', 'voice', seconds=5, status='auto')
        failed.fails = 1
        self.s.incoming(MOM, failed)
        evs = self.ticks(10)
        self.assertEqual(self.kinds(evs), [('Z01', 'voice')])
        self.assertNotIn('transcript', evs[0])

    def test_an_unsure_transcript_is_left_out(self):
        self.s.incoming(MOM, voice(3, '合成看不清', conf=0.6))
        evs = self.ticks(8)
        self.assertEqual(self.kinds(evs), [('Z01', 'voice')])
        self.assertNotIn('transcript', evs[0])

    def test_sends_and_other_chats_go_on_meanwhile(self):
        self.s.incoming(MOM, voice(4), left('合成跟着的话'))
        self.ticks(3)
        self.s.incoming(DAD, left('合成另一个聊天'))
        self.assertEqual(self.kinds(self.ticks(2)), [('Z02', 'text')])
        self.assertEqual(do_send(self.d, 'Z02', '合成回复', 's1')['status'], 'sent')
        self.s.chats[MOM][-2].transcript = '合成转写'
        evs = self.ticks(6)
        self.assertEqual(self.kinds(evs), [('Z01', 'voice'), ('Z01', 'text')])
        self.assertEqual(evs[0]['transcript']['text'], '合成转写')

    def test_a_held_message_is_newer_than_the_reply(self):
        self.s.incoming(MOM, voice(4))
        self.ticks(2)
        r = do_send(self.d, 'Z01', '合成回复', 's1', check_newer=True)
        self.assertEqual((r['status'], r.get('reason')), ('failed', 'newer_messages'))

    def test_held_messages_survive_a_restart(self):
        self.s.incoming(MOM, left('合成第一条'), voice(4), left('合成跟着的话'))
        self.assertEqual(self.kinds(self.ticks(2)), [('Z01', 'text')])
        with open(os.path.join(self.d.cfg['state_dir'], 'waits.json')) as f:
            self.assertEqual(json.load(f), {'Z01': 2})
        self.d.events.since(self.seen)
        self.s._open(self.d.cal['park_title'])
        self.s.chats[MOM][-2].transcript = '合成转写'
        self.d = Driver(self.d.cfg, self.s, FakeOcr(self.s), self.d.cal, self.logs.log, clock=self.clock,
                        mono=self.clock, sleep=self.clock.sleep, tmpfs_check=lambda p: True)
        self.assertEqual(self.kinds(self.ticks(8)), [('Z01', 'voice'), ('Z01', 'text')])

    def test_groups_are_read_as_before(self):
        group = '合成群(3)'
        self.s.add_chat(group, [said('合成甲', '合成早')])
        self.s.incoming(group, said('合成甲', '合成又一句'))
        self.ticks(1)
        self.s.incoming(group, said('合成甲', kind='voice', seconds=3, status='new', transcript='合成群里的话'),
                        said('合成乙', kind='card', card={'type': 'link', 'title': '合成标题', 'source': '合成来源'}))
        evs = self.ticks(1)
        self.assertEqual(self.kinds(evs), [('group:合成群', 'voice'), ('group:合成群', 'card')])
        self.assertTrue(all('transcript' not in e and 'card' not in e for e in evs))
        self.assertEqual((self.s.button_clicks, self.d.waits), (0, {}))


class CardTest(Base):
    def test_three_cards_say_what_they_show(self):
        self.s.incoming(MOM, card(type='link', title='合成文章标题', description='合成的摘要一行', source='合成公众号'),
                        card(type='link', title='合成视频标题', description='UP主：合成', source='合成视频站'))
        evs = self.ticks(2)
        self.s.incoming(MOM, card(type='miniprogram', title='合成商品标题', source='合成小店'))
        evs += self.ticks(2)
        self.assertEqual([e['card'] for e in evs], [
            {'type': 'link', 'title': '合成文章标题', 'description': '合成的摘要一行', 'source': '合成公众号', 'ocrConfidence': 0.97},
            {'type': 'link', 'title': '合成视频标题', 'description': 'UP主：合成', 'source': '合成视频站', 'ocrConfidence': 0.97},
            {'type': 'miniprogram', 'title': '合成商品标题', 'source': '合成小店', 'ocrConfidence': 0.97}])
        self.assertTrue(all('text' not in e for e in evs))
        self.assertNotIn('合成', self.logs.stream.getvalue())

    def test_a_late_thumbnail_is_not_another_message(self):
        m = card('loading', type='link', title='合成文章标题', source='合成公众号')
        self.s.incoming(MOM, m)
        self.assertEqual(self.kinds(self.ticks(1)), [('Z01', 'card')])
        m.status = 'ok'
        self.s.incoming(MOM, left('合成后一条'))
        self.assertEqual(self.kinds(self.ticks(2)), [('Z01', 'text')])
        m = card('loading', type='miniprogram', title='合成商品标题', source='合成小店')      # its cover fills most of it
        self.s.incoming(MOM, m)
        self.assertEqual(self.kinds(self.ticks(1)), [('Z01', 'card')])
        m.status = 'ok'
        self.s.incoming(MOM, left('合成又一条'))
        self.assertEqual(self.kinds(self.ticks(2)), [('Z01', 'text')])

    def test_a_file_is_one_message_in_all_its_states(self):
        for first, then in (('uploading', 'pending'), ('pending', 'ok'), ('uploading', 'ok')):
            m = card(first, type='file', title='合成文件%s.pdf' % (first + then)[:12], size='12.5K')
            self.s.incoming(MOM, m)
            evs = self.ticks(1)
            self.assertEqual([(e['kind'], e['card']) for e in evs],
                             [('card', {'type': 'file', 'title': m.card['title'], 'size': '12.5K', 'ocrConfidence': 0.97})])
            m.status = then
            self.s.incoming(MOM, left('合成后一条' + first + then))
            self.assertEqual(self.kinds(self.ticks(2)), [('Z01', 'text')])

    def test_an_unreadable_card_is_still_a_card(self):
        m = card(type='link', title='合成文章标题', source='合成公众号')
        m.conf = 0.2
        self.s.incoming(MOM, m)
        evs = self.ticks(1)
        self.assertEqual(self.kinds(evs), [('Z01', 'card')])
        self.assertNotIn('card', evs[0])

    def test_a_text_as_wide_as_a_card_is_a_text(self):
        import bubbles
        import numpy as np
        from tests.synth import INK, fill
        cal, bc = self.d.cal, self.d.cal['bubbles']
        cx0, cy0, cx1, cy1 = cal['regions']['chat']
        img = np.zeros((800, 1280, 3), dtype=np.uint8)
        img[cy0:cy1, cx0:cx1] = bc['background']
        x0, y0 = bc['content_left'], cy0 + 100
        fill(img, (x0, y0, x0 + cal['card']['w'], y0 + 80), bc['white'])
        fill(img, (x0 + 15, y0 + 12, x0 + 240, y0 + 26), INK)
        fill(img, (x0 + 15, y0 + 40, x0 + 35, y0 + 60), (250, 200, 50))     # a line of emoji only
        self.assertEqual([b.kind for b in bubbles.segment(img, cal)], ['text'])


class PictureTest(Base):
    def test_a_loading_picture_is_waited_for_and_one_message(self):
        m = Msg('left', 'image', status='loading')
        self.s.incoming(MOM, left('合成前一条'), m, left('合成后一条'))
        self.assertEqual(self.kinds(self.ticks(5)), [('Z01', 'text')])
        m.status = 'ok'
        evs = self.ticks(3)
        self.assertEqual(self.kinds(evs), [('Z01', 'image'), ('Z01', 'text')])
        self.assertIsNotNone(self.d.media_take(evs[0]['mediaId']))
        self.assertEqual(self.ticks(40), [])

    def test_a_picture_that_never_loads_goes_out_without_a_thumbnail(self):
        m = Msg('left', 'image', status='loading')
        self.s.incoming(MOM, m, left('合成后一条'))
        self.assertEqual(self.ticks(15), [])
        evs = self.ticks(10)
        self.assertEqual(self.kinds(evs), [('Z01', 'image'), ('Z01', 'text')])
        self.assertNotIn('mediaId', evs[0])
        m.status = 'ok'                         # loaded later: the same message
        self.s.incoming(MOM, left('合成再一条'))
        self.assertEqual(self.kinds(self.ticks(3)), [('Z01', 'text')])


if __name__ == '__main__':
    unittest.main()
