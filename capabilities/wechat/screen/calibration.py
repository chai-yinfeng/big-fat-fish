"""All screen thresholds and coordinates in one place.

Values for WeChat Linux 4.1.13.29, its main window filling a 1280x800x24
Xvfb at the origin, light theme, default font size. Measured on the real
screen (2026-12-10, PoC container): regions, nav colour, list rows and
avatar, badge search zone, chat background, both bubble colours, avatar
and content columns, pointer rest, and what a comment below calls
measured. Everything else is an estimate. The synthetic tests draw their screens from these
same numbers, so a passing test proves the logic, not the numbers.

Coordinates are full-frame pixels; a box is (x0, y0, x1, y1), half-open.
Colours are (R, G, B).
"""

CALIBRATION = {
    'screen': {'width': 1280, 'height': 800},

    # --- window information (xdotool), shared with notes/wechat-poc/probe.py ---
    'windows': {
        'min_side': 100,           # smaller windows (tray, helpers) are ignored
        'main_min_w': 700,         # the logged-in main window
        'main_min_h': 450,
        'login_max_w': 600,        # the login window (QR / confirm on phone)
        'login_max_h': 750,
        'pointer_rest': (640, 10),   # the pointer waits here after clicks (top bar, in no region; at (1100, 20) a tooltip covered the title)
    },

    # --- regions (dHash fingerprints and crops) ---
    'regions': {
        'nav': (0, 0, 64, 800),            # left navigation bar
        'list': (64, 84, 313, 800),        # conversation list (rows only, below the search box)
        'title_text': (318, 34, 1140, 83),  # where the title text sits (header icons from x 1148 on)
        'chat': (314, 84, 1279, 653),      # message area
        'chat_bottom': (314, 463, 1279, 653),  # bottom third of the chat area
        'input': (314, 655, 1279, 800),    # input box
        'input_text': (330, 660, 1260, 750),  # above the toolbar (y 753-789)
        'banner': (64, 86, 313, 132),      # "network unavailable" banner on top of the list (measured y 84-134)
    },

    # --- navigation bar "template" (pixel feature until a real template exists) ---
    'nav': {
        'color': (224, 224, 224),
        'tolerance': 14,           # max |mean - color| per channel
        'min_match_fraction': 0.80,  # share of nav pixels within tolerance of color
    },

    # --- conversation list ---
    'list': {
        'row_top': 84,
        'row_height': 68,
        'avatar': (76, 15, 113, 52),   # within a row: x0, y-offset0, x1, y-offset1
        'row_click_x': 190,            # where to click to open a row
    },

    # --- unread badge (red round connected component) ---
    'badge': {
        'search': (93, 3, 137, 37),    # within a row, around the avatar's top-right corner
        'red_min_r': 200, 'red_max_g': 110, 'red_max_b': 110,
        'min_area': 60, 'max_area': 700,
        'min_aspect': 0.7, 'max_aspect': 2.6,   # "99+" badges are pills
        'min_fill': 0.55, 'max_fill': 0.98,     # area / bbox; a disc is ~0.785
    },

    # --- chat bubbles ---
    'bubbles': {
        'background': (250, 250, 250),
        'bg_tolerance': 3,             # the background is exact on screen; white (255) in a picture is not background
        'white': (238, 238, 240),      # the peer's bubble (light gray on 4.1, the name is historical)
        'green': (157, 242, 159),
        'color_tolerance': 10,
        'fill_tolerance': 1,           # (measured: 0.89 of a bubble and more)
                                       # a bubble is filled flat with its colour; a light gray picture only comes near it
        'fill_min_share': 0.3,         # share of the near-colour pixels that are the fill itself (a card's cover may be near too)
        'bubble_min_fraction': 0.45,   # share of a block in bubble colour to call it a bubble
        'avatar_left': (333, 372),     # x range of the peer's avatar column (excluded)
        'avatar_right': (1217, 1256),  # x range of our avatar column (excluded)
        'content_left': 381,           # left bubbles start here
        'content_right': 1209,         # right bubbles end here
        'side_slack': 12,              # how close to content_left/right counts as touching
        'band_gap': 6,                 # rows of background that separate two blocks
        'min_block_h': 8,
        'center_tolerance': 60,        # |block centre - chat centre| for a centred line
        'center_max_w': 520,
        'gray_max_saturation': 24,     # max(R,G,B) - min(R,G,B) for gray text
        'picture_min_h': 40,           # a non-bubble block at a side, at least this high: a picture
        'image_min_fill': 0.92,        # a small one filled this much and with rounded corners is an image
        'sticker_max_side': 180,       # sticker: roughly square, small, square corners (measured 137x137) or no background
        'sticker_min_aspect': 0.6, 'sticker_max_aspect': 1.6,
        'placeholder_edge': 0.85,      # a picture still loading: a thin frame, drawn along this share of each side
        'placeholder_max_fill': 0.15,  # ... with little in it (measured 0.02-0.04: the small gray icon)
        'text_pad': 4,                 # crop padding inside a bubble before OCR
        'run_gap': 4,                  # columns without bubble colour that end a bubble (voice: 11 to its dot)
        'voice_beside_min_px': 20,     # foreground right of a peer bubble: a voice (dot 30 px, button 140 px)
        'text_min_conf': 0.85,         # a peer text read below this is reported as a gap, never as their words
        # Measured offline (2026-12-25), columns from the bubble's box: 0-4 hold the tip and page background, a voice's
        # wave icon is at 21-33 and 16 rows high, then nothing until its digits at 41-42; a typed line starts at 18-21
        # and runs on.
        'voice_edge_w': 8,
        'voice_icon_dx': (20, 35),
        'voice_icon_h': (14, 18),
        'voice_icon_w': 38,            # the seconds are read from here on
        'system_pad': 4,               # margin around a centred line before OCR (none: often read as empty)
    },

    # --- small emoji inside a text bubble (emoji.py) ---
    'emoji': {
        'min_side': 14, 'max_side': 30,  # px; WeChat's inline emoji are about one line high
        'min_aspect': 0.75, 'max_aspect': 1.33,
        'min_fill': 0.35,              # colourful share of the box (link text is sparse)
        'merge_gap': 2,                # colourful parts this close are one emoji
        'max_diff': 0.08,              # mean |crop - template| / 255 to count as a match
        'min_margin': 0.02,            # best must beat the second best by this much
        'row_gap': 3,                  # ink rows closer than this are one text line
    },

    # --- what hangs under a peer's bubble: no avatar of its own, no message ---
    # Measured offline (2026-12-25): two messages are at least 16 rows apart.
    'under': {
        'max_gap': 10,                 # background rows between the bubble and it (transcript 3-5, quote 8-9)
        'split_gap': 3,                # background rows that part a transcript from its voice within one band
        'avatar_rows': 20,             # rows of the avatar column looked at beside its top
    },

    # --- a voice's transcript and the button that asks for it ---
    # Measured offline (2026-12-25): the button is a 54x21 pill (237, 237, 237), 24-26 px right of the bubble, beside
    # the topmost voice on screen that has no transcript; the transcript is a bubble like a text's, 1 px further in,
    # 12 px of padding; while WeChat works on it the bubble is 60x37 with an 18x20 ring at its left.
    'transcript': {
        'button_color': (237, 237, 237),
        'button_tolerance': 2,
        'button_w': (44, 64), 'button_h': (17, 26),
        'button_dx': (14, 40),         # from the voice bubble's right edge
        'button_text': '转文字',
        'spinner_max_w': 70, 'spinner_max_h': 45,
        # What WeChat writes there when it could not: a circled i and this in light gray (seen in a photo of the real
        # screen, its gray not measured). A transcript's ink is black: 10th percentile of its luminance 25 (measured).
        'failed_text': '语音未能转换',
        'failed_min_lum': 90,
        'failed_min_similarity': 0.75,
        'spinner_min_pad': 20,         # background right of the ring (a short text has 12)
    },

    # --- cards: links, mini-programs, files ---
    # Measured offline (2026-12-25): always 263 px wide with the 5 px tip towards the avatar (dx counts from the tip).
    # Title lines black, the rest gray; the last line (source) ends 7-11 px above the bottom; a link's 50x50 thumbnail
    # at dx 203-253 below the title, a file's 33x41 icon at dx 215-248, rows 15-56, beside the name.
    'card': {
        'w': 263, 'w_slack': 3, 'min_h': 64,
        'text_dx': (10, 197),          # columns that hold text only (left of the thumbnail and the icon)
        'title_max_lum': 100,          # 5th percentile of a line's ink: black title, gray rest (124 and up)
        'line_h': (7, 60),             # rows of ink that can be text (a cover picture is higher)
        'footer_max_pad': 13,          # the source line: at most this far above the bottom (a file's status line: 15)
        'icon': (220, 20, 243, 50),    # inside a file's icon: dx0, dy0, dx1, dy1
        'icon_min_fill': 0.7,
        'thumb_dx': (205, 251), 'thumb_min_rows': 45,
        'app_dx': 38,                  # a mini-program's name starts right of its icon
        'min_conf': 0.5,               # a line read below this is left out
        'max_chars': 200,              # per field
        'click': (60, 24),             # where a card is clicked, from its box: on the title
        # Our own (measured offline, 2026-12-28): the tip is at the right, so everything is 5 px further left.
        'own_text_dx': (6, 197), 'own_icon_dx': (200, 250),
    },

    # --- a peer's picture opened in WeChat's viewer (loop.py _ask_picture, pictures.py) ---
    'picture': {
        'dx': 6,                       # begins this far right of content_left: six on real screens (2026-12-25)
        'most': 3,                     # opened of those held together; the rest go with their thumbnails
    },

    # --- quote block under a peer's text bubble (bubbles.py) ---
    # Measured offline (2026-12-25): on the page background, a 2 px light-gray bar at the bubble's left edge, then
    # gray "名字: 内容", 19 rows high; a quoted picture is "名字:" and a small thumbnail, 41 rows.
    'quote': {
        'min_h': 14, 'max_h': 48,
        'bar_w': 2, 'bar_gray': (200, 245),
        'bar_gap': 6,                  # background columns right of the bar (measured 10)
        'thumb_min_h': 28, 'thumb_min_fill': 0.85,
        'thumb_gap': 8,                # background columns that part the thumbnail from the name (measured 17)
        'ink_min_gray': 80,            # 10th percentile of its ink's luminance: gray text, not black
        'min_conf': 0.85,              # OCR below this: no quote on the event
        'max_chars': 300,
    },

    # --- group chats ---
    'group': {
        # window title of a group: "群名(人数)"; full-width brackets too
        'title': r'^(.+?)\s*[(（](\d{1,4})[)）]$',
        'speaker_max_h': 20,           # the nickname line above a left message
        'speaker_gap': 2,              # background rows between nickname and message
        'speaker_max_gap': 12,         # when they are separate bands: at most this far apart
    },

    # --- send status marker left of our newest bubble ---
    'marker': {
        # measured offline: spinner and red exclamation both sit 9-29 px left of our
        # bubble (20x20); spinner ~145 gray px, exclamation ~250 px of which ~180 red
        'gap': 6,                      # px between marker zone and bubble
        'width': 32,
        'red_min_r': 200, 'red_max_g': 110, 'red_max_b': 110,
        'error_min_px': 30,            # red pixels -> red exclamation -> failed
        'spinner_min_px': 20,          # gray pixels -> spinner (still sending)
    },

    # --- login screens ---
    'login': {
        'dark_max': 40,                # "black" QR module
        'light_min': 220,
        'qr_min_side': 120,            # bbox of the dark pixels: a large square
        'qr_max_aspect_skew': 0.25,    # |w/h - 1|
        'qr_dark_min': 0.30, 'qr_dark_max': 0.70,   # dark share inside that square
        'qr_min_transitions': 0.04,    # dark/light changes per horizontal pixel pair
        'confirm_green': (7, 193, 96),  # the green "进入微信" button
        'confirm_tolerance': 24,
        'confirm_min_px': 1500,
    },

    # --- search popup (Ctrl+F, then paste) ---
    # Measured 2026-12-10: the popup is a window of its own at (76, 75),
    # 333 px wide, 311 or 588 px high depending on the results. It is made of
    # sections: a 32 px heading band (heading text at dx 8-9) closed by a
    # 1 px line, then rows. Suggestion rows (search history, web search) are
    # 35 px high, text at dx 9-14, no avatar; result rows (contacts, chats)
    # are 67 px high with an avatar, their name at dx 54-55. The first row of
    # the first section is highlighted, so Enter opens a suggestion, not the
    # contact: a result is clicked instead. dx is from the popup's left edge.
    'search': {
        'popup_min_w': 300, 'popup_max_w': 400,   # measured 333
        'popup_min_h': 100,                       # measured 311 and 588
        'popup_wait': 3.0,             # seconds to wait for the popup after pasting
        'result_min_dx': 40,           # a line starting at least this far in is a result's name
        'heading_h': 32,               # measured; documentation only
        'suggestion_h': 35,            # measured; documentation only
        'result_h': 67,                # measured; documentation only
    },

    # --- the input box ---
    'input': {'color': (250, 250, 250),    # measured background, for the readback
              'caret': (0, 195, 117)},     # measured: 3 px wide, 23 high, 67 beside a file

    # --- a file waiting in the input box: one card (filelook.py) ---
    # Measured offline (2026-12-28, a txt and an xlsx): 237x64 with its light edge, filled like a peer's bubble; the black
    # name at dx 11, the gray size under it, the icon at dx 188-222, 34x42.
    'chip': {
        'w': 236, 'w_slack': 3, 'h': (60, 100),       # a name on two lines would be higher (not seen)
        'min_fill': 0.6,               # share of it that is the fill (measured 0.81 and up)
        'text_dx': (6, 182), 'icon_dx': (183, 230),
        'min_conf': 0.5,               # a line read below this counts as not read
        # Its icon against the one on the card in the chat (34x41), both averaged over 3x3: pixels further apart than
        # icon_diff.
        'icon_diff': 40, 'icon_max_px': 60,
    },

    # --- network banner ---
    'banner': {
        'color': (238, 221, 223),      # measured offline; the list rows move down by its 50 px
        'tolerance': 8,
        'min_fraction': 0.35,
    },

    # --- loop / timings (seconds) ---
    'timing': {
        'tick': 1.0,
        'force_rescan': 30.0,          # re-look for badges even if the list did not change
        'window_fill': 30.0,           # at most this often: move a main window that does not fill the screen
        'heartbeat': 300.0,
        'pace': 0.25,                  # base pause between X actions
        'pace_jitter': 0.15,
        'send_observe': 15.0,          # watch for our bubble at most this long
        'send_clean_hold': 3.0,        # no spinner/exclamation for this long -> sent
        'send_poll': 0.5,
        'file_paste': 3.0,             # for a pasted file to show in the input box (measured: there after 0.25 s)
        # The same as send_observe for a file, which goes up first: this and one second for every file_rate bytes. An
        # xlsx of 1.5K took about 1 s; the rate is a guess on the slow side (0.5 Mbit/s): 8 MiB are given 148 s.
        'file_observe': 20.0,
        'file_rate': 64 * 1024,
        'max_scroll_pages': 3,
        # A voice's transcript and a picture still loading are waited for (loop.py), the chat left open meanwhile.
        'transcript_wait': 30.0,       # at most this long after the voice was first seen, then without
        'picture_wait': 20.0,          # the same for a picture (one took 11 s)
        'wait_look': 1.0,              # seconds between two looks at that chat
        # A file WeChat has not saved yet (files.py): so long until its card is clicked, once, to have it downloaded,
        # and so long in all.
        'file_click': 5.0,
        'file_wait': 30.0,
        'link_open': 6.0,              # for the address after the click
        'link_more': 1.0,              # ... and then for a second one, which would make both worthless
        'link_wait': 60.0,             # a link card's turn to be asked comes within this, or it goes without
        # Real client (2026-12-29, one picture of 3.5 MB): the viewer's window was there after 0.3 s and showed the same
        # from 2.4 s on; Ctrl+C took a few ms, Escape 0.2 s.
        'picture_window': 3.0,         # for the viewer's window after the click
        'picture_still': 1.0,          # it has shown the same for this long: loaded, as far as can be seen
        'picture_open': 8.0,           # from the click until then, at most
        'picture_copy': 1.5,           # for the clipboard after Ctrl+C
        'picture_turn': 60.0,          # a picture's turn to be opened comes within this, or it goes with its thumbnail
        'opened_watch': 60.0,          # so long after a click a new window is taken for what it opened, and closed
        'window_close': 2.0,           # for such a window to go once it was told to
        'button_again': 3.0,           # the button is not clicked again sooner
        'scroll_clicks': 5,
    },

    'dhash': {'size': 8, 'min_bits': 1},
    'alike': {'max_size_diff': 2, 'max_bits': 12},   # two looks at one picture: measured 0-7 dHash bits, others 17 and up
    'ocr': {'title_min_confidence': 0.80, 'readback_min_similarity': 0.90,
            'send_match_min_similarity': 0.90},
    'tail_length': 30,
    'park_title': '文件传输助手',
}

