"""Moving between conversations: open a list row, open by remark code via
the search box, park on 文件传输助手, read the title. Opening is never
trusted by itself; callers always check attribution of the title.
"""

import random

import attribution
import badges


class Navigator:
    def __init__(self, backend, ocr, cal, sleep, known=None, rand=random.random, log=None):
        self.x = backend
        self.log = log or (lambda *a, **k: None)
        self.ocr = ocr
        self.cal = cal
        self.sleep = sleep
        self.known = known
        self.rand = rand
        self.member_counts = {}     # group account -> the count its title showed last

    def pause(self, factor=1.0):
        t = self.cal['timing']
        self.sleep(factor * (t['pace'] + t['pace_jitter'] * self.rand()))

    def title(self, img):
        res = self.ocr.read(img, self.cal['regions']['title_text'])
        self.log('ocr', kind='title', conf=res.confidence)    # the number only, never the title
        return res.text, res.confidence

    def attribution(self, img, expect=None):
        text, conf = self.title(img)
        att = attribution.attribute(text, conf, self.cal['ocr']['title_min_confidence'],
                                    known=self.known, expect=expect,
                                    group_title=self.cal['group']['title'])
        if att.group:
            self.member_counts[att.account] = att.member_count
        return att

    def open_row(self, row):
        self.x.click(*badges.row_center(self.cal, row))
        self.pause(2)

    def _search(self, query):
        self.x.key('ctrl+f')
        self.pause()
        self.x.set_clipboard(query)
        self.x.key('ctrl+v')
        self.pause(2)
        self.x.key('Return')
        self.pause(2)

    def open_account(self, account):
        """By remark code, or a group by its name."""
        if attribution.is_group(account):
            self._search(attribution.group_name(account))
        else:
            self._search(account)

    def park(self):
        """Back to the parking chat; True when its title is confirmed."""
        self._search(self.cal['park_title'])
        try:
            text, _ = self.title(self.x.capture())
        except Exception:
            return False
        return text.strip() == self.cal['park_title']

    def focus_input(self):
        x0, y0, x1, y1 = self.cal['regions']['input_text']
        self.x.click((x0 + x1) // 2, (y0 + y1) // 2)
        self.pause()

    def clear_input(self):
        self.focus_input()
        self.x.key('ctrl+a')
        self.pause(0.5)
        self.x.key('Delete')
        self.pause()

    def input_text(self, img):
        return self.ocr.read(img, self.cal['regions']['input_text'])

    def scroll_chat(self, direction):
        x0, y0, x1, y1 = self.cal['regions']['chat']
        self.x.scroll((x0 + x1) // 2, (y0 + y1) // 2, direction, self.cal['timing']['scroll_clicks'])
        self.pause()
