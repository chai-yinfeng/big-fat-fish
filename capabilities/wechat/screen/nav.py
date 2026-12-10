"""Moving between conversations: open a list row, open by remark code via
the search box, park on 文件传输助手, read the title. Opening is never
trusted by itself; callers always check attribution of the title.

Search: Ctrl+F, paste, then click the one result row of the popup whose
name is the target (calibration 'search'). Enter is never pressed: it
opens the popup's first row, a suggestion (web search), not the contact.
"""

import random
import re
import unicodedata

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

    def _popup(self):
        """The search popup window, waiting up to search.popup_wait; None
        when no window of its size shows up."""
        sc = self.cal['search']
        waited = 0.0
        while True:
            for w in self.x.windows():
                if sc['popup_min_w'] <= w.w <= sc['popup_max_w'] and w.h >= sc['popup_min_h']:
                    return w
            if waited >= sc['popup_wait']:
                return None
            self.sleep(0.25)
            waited += 0.25

    def _search(self, query, accept):
        """Ctrl+F, paste the query, click the one result whose name `accept`
        takes. 0 or several such rows: nothing is clicked, the popup is
        closed with Escape. Returns True when a row was clicked."""
        self.x.key('ctrl+f')
        self.pause()
        self.x.set_clipboard(query)
        self.x.key('ctrl+v')
        self.pause(2)
        popup = self._popup()
        if popup is None:
            reason, hits = 'no_popup', []
        else:
            box = (popup.x, popup.y, popup.x + popup.w, popup.y + popup.h)
            min_dx = self.cal['search']['result_min_dx']
            hits = [line for line in self.ocr.lines(self.x.capture(), box)
                    if line.box[0] - popup.x >= min_dx
                    and accept(unicodedata.normalize('NFKC', line.text).strip())]
            reason = 'ok' if len(hits) == 1 else ('no_match' if not hits else 'ambiguous')
        self.log('search', reason=reason, count=len(hits))      # never the text
        if reason != 'ok':
            self.x.key('Escape')
            self.pause()
            return False
        x0, y0, x1, y1 = hits[0].box
        self.x.click((x0 + x1) // 2, (y0 + y1) // 2)
        self.pause(2)
        return True

    def open_account(self, account):
        """By remark code, or a group by its name. The caller checks the
        title afterwards either way."""
        if attribution.is_group(account):
            name = attribution.group_name(account)
            pattern = self.cal['group']['title']

            def accept(text):
                g = re.match(pattern, text)
                return text == name or bool(g and g.group(1).strip() == name)
            return self._search(name, accept)

        def accept(text):
            m = attribution.TITLE.match(text)
            return bool(m and m.group(1) == account)
        return self._search(account, accept)

    def park(self):
        """Back to the parking chat; True when its title is confirmed."""
        park = self.cal['park_title']
        if not self._search(park, lambda text: text == park):
            return False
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
