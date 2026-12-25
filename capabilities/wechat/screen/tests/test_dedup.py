import os
import unittest

import dedup
from dedup import align, stitch
from tests.synth import FakeClock, make_key_file, temp_dir


def L(name):
    return ('left', 'text', name)


def R(name):
    return ('right', 'text', name)


def RC(name):
    return ('center', 'recall', name)


class AlignTest(unittest.TestCase):
    def test_recall_in_place_of_a_tail_message(self):
        tail = [L('a'), L('b'), R('c'), L('d')]
        a = align(tail, [L('b'), RC('r'), L('d'), L('e')])
        self.assertEqual((a.start, a.recall, a.gap), (3, 1, False))
        a = align(tail, [L('a'), L('b'), R('c'), RC('r')], badge=0)   # the newest one recalled
        self.assertEqual((a.start, a.recall, a.gap), (4, 3, False))

    def test_recall_not_unique_or_unsure_is_a_gap(self):
        # 好 好 嗯 -> 好 [recall] 嗯: either the second 好 was recalled, or 嗯 was
        # (and the screen starts one message later); which cannot be told
        a = align([L('好'), L('好'), L('嗯')], [L('好'), RC('r'), L('嗯')])
        self.assertEqual((a.recall, a.gap), (None, True))
        # only the recall line overlaps: nothing else confirms the place
        a = align([L('a'), L('b')], [RC('r'), L('x')])
        self.assertEqual((a.recall, a.gap), (None, True))
        # two differences: a recall and something else changed
        a = align([L('a'), L('b'), L('c')], [L('a'), RC('r'), L('z')])
        self.assertEqual((a.recall, a.gap), (None, True))
        # a centred line that is not a recall does not stand in for a message
        a = align([L('a'), L('b'), L('c')], [L('a'), ('center', 'system', 's'), L('c')])
        self.assertEqual((a.recall, a.gap), (None, True))

    def test_normal_append(self):
        tail = [L('a'), L('b'), R('c')]
        a = align(tail, [L('b'), R('c'), L('d'), L('e')])
        self.assertEqual((a.start, a.gap, a.need_more), (2, False, False))

    def test_nothing_new(self):
        tail = [L('a'), L('b')]
        self.assertEqual(align(tail, [L('a'), L('b')]).start, 2)

    def test_looks_tell_one_picture_from_the_next(self):
        img = ('left', 'image', 'h')
        looks = {'a': (120, 90, 0), 'b': (90, 120, 0xffff), None: None}

        def fit(tail, seen):
            return lambda k: dedup.alike([looks[x] for x in tail[len(tail) - k:]], [looks[x] for x in seen[:k]], 2, 12)
        # the tail ends with picture a; the screen shows b only: not the same message
        self.assertTrue(align([img], [img], None, True, fit(['a'], ['b'])).need_more)
        self.assertEqual(align([img], [img], None, True, fit(['a'], ['a'])).start, 1)
        self.assertEqual(align([img], [img], None, True, fit([None], ['b'])).start, 1)     # not known: as before
        # a, b seen; now b and two like it: only the first is old
        self.assertEqual(align([img, img], [img, img], None, False, fit(['a', 'b'], ['b', 'a'])).start, 1)
        up, down = [(img, 'a'), (img, 'b')], [(img, 'b'), (img, 'a')]
        merged, k = stitch(up, down, lambda p: p[0], lambda a, b: dedup.alike(
            [looks[p[1]] for p in a], [looks[p[1]] for p in b], 2, 12))
        self.assertEqual((k, [p[1] for p in merged]), (1, ['a', 'b', 'a']))

    def test_one_changed_picture_among_texts_is_no_gap(self):
        tail = [L('x'), ('left', 'image', 'h'), L('y')]
        a = align(tail, tail + [L('z')], None, False, lambda k: {3: 1}.get(k, 0))
        self.assertEqual((a.start, a.gap), (3, False))

    def test_repeated_same_message_uses_badge(self):
        tail = [L('x'), L('好')]
        visible = [L('x'), L('好'), L('好')]
        self.assertEqual(align(tail, visible, badge=1).start, 2)    # one new 好
        # tail ends x, 好, 好; screen shows 好, 好, 好: the overlap of two
        # (one new 好) matches badge 1 and is also the longest overlap
        tail = [L('x'), L('好'), L('好')]
        visible = [L('好'), L('好'), L('好')]
        self.assertEqual(align(tail, visible, badge=1).start, 2)
        self.assertEqual(align(tail, visible).start, 2)              # no badge: longest overlap

    def test_repeat_needs_history_when_badge_says_more(self):
        tail = [L('a'), L('好')]
        # truth: a, 好, 好, 好, c  -> 3 new; screen shows only [好, c]
        a = align(tail, [L('好'), L('c')], badge=3, can_scroll=True)
        self.assertTrue(a.need_more)
        merged, overlap = stitch([L('a'), L('好'), L('好')], [L('好'), L('c')])
        # longest overlap is ambiguous with repeats; stitched list is a,好,好,c
        self.assertEqual(overlap, 1)
        a = align(tail, merged, badge=3, can_scroll=False)
        self.assertTrue(a.gap)         # cannot prove 3 new: report, do not guess
        merged, _ = stitch([L('a'), L('好'), L('好'), L('好')], [L('好'), L('好'), L('c')])
        a = align(tail, merged, badge=3)
        self.assertEqual((a.start, a.gap), (2, False))

    def test_scroll_stitch(self):
        tail = [L('m1'), L('m2')]
        lower = [L('n3'), L('n4'), L('n5')]
        a = align(tail, lower, badge=5, can_scroll=True)
        self.assertTrue(a.need_more)
        upper = [L('m1'), L('m2'), L('n1'), L('n2'), L('n3')]
        merged, overlap = stitch(upper, lower)
        self.assertEqual(overlap, 1)
        a = align(tail, merged, badge=5)
        self.assertEqual((a.start, a.gap), (2, False))
        self.assertEqual(merged[a.start:], [L('n1'), L('n2'), L('n3'), L('n4'), L('n5')])

    def test_unalignable_is_gap(self):
        tail = [L('a'), L('b')]
        a = align(tail, [L('x'), L('y')], badge=None, can_scroll=False)
        self.assertEqual((a.gap, a.start), (True, 2))   # no badge: report gap, emit nothing
        a = align(tail, [L('x'), L('y'), L('z')], badge=2, can_scroll=False)
        self.assertEqual((a.gap, a.start), (True, 1))   # badge: the last 2 are new
        self.assertEqual(stitch([L('p')], [L('q')]), ([L('q')], 0))

    def test_empty_tail(self):
        self.assertTrue(align([], [L('a'), L('b')]).baseline)
        self.assertEqual(align([], [L('a'), L('b')], badge=1).start, 1)
        self.assertTrue(align([], [L('a')], badge=3, can_scroll=False).gap)

    def test_more_new_than_badge_takes_longest_overlap(self):
        a = align([L('a')], [L('a'), L('x'), L('y')], badge=1)
        self.assertEqual((a.start, a.gap), (1, False))


class HmacTest(unittest.TestCase):
    def test_key_must_be_0600_and_long(self):
        d = temp_dir(self)
        path = make_key_file(d)
        self.assertEqual(dedup.load_hmac_key(path), b'k' * 32)
        os.chmod(path, 0o644)
        with self.assertRaises(PermissionError):
            dedup.load_hmac_key(path)
        short = make_key_file(os.path.join(d), key=b'short')
        with self.assertRaises(ValueError):
            dedup.load_hmac_key(short)

    def test_normalised_text_hmac(self):
        h = dedup.Hasher(b'k' * 32)
        self.assertEqual(h.digest('你 好\n'), h.digest('你好'))
        self.assertEqual(h.digest('ＡＢＣ'), h.digest('ABC'))      # NFKC
        self.assertNotEqual(h.digest('你好'), h.digest('您好'))
        self.assertNotIn('你好', h.digest('你好'))
        self.assertNotEqual(dedup.Hasher(b'j' * 32).digest('x'), h.digest('x'))

    def test_tails_persist_hmac_only(self):
        d = temp_dir(self)
        path = os.path.join(d, 'tails.json')
        t = dedup.Tails(path, length=3)
        t.set('Z01', [L('1'), L('2'), L('3'), L('4')])
        self.assertEqual(dedup.Tails(path, 3).get('Z01'), [L('2'), L('3'), L('4')])

    def test_own_sends_consumed_once_and_expire(self):
        d = temp_dir(self)
        clock = FakeClock()
        own = dedup.OwnSends(os.path.join(d, 'own.json'), ttl=100, clock=clock)
        own.add('Z01', 'aa')
        self.assertTrue(own.consume('Z01', 'aa'))
        self.assertFalse(own.consume('Z01', 'aa'))
        own.add('Z01', 'bb')
        clock.sleep(101)
        own.add('Z02', 'cc')      # saving prunes expired entries
        self.assertFalse(dedup.OwnSends(os.path.join(d, 'own.json'), 100, clock).consume('Z01', 'bb'))


if __name__ == '__main__':
    unittest.main()
