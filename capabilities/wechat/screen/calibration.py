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
        'bg_tolerance': 6,
        'white': (238, 238, 240),      # the peer's bubble (light gray on 4.1, the name is historical)
        'green': (157, 242, 159),
        'color_tolerance': 10,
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
        'gray_min': 110, 'gray_max': 210,
        'image_min_fill': 0.92,        # non-bubble block: fill >= this is an image
        'sticker_max_side': 180,       # sticker: no background, roughly square, small
        'sticker_min_aspect': 0.6, 'sticker_max_aspect': 1.6,
        'card_min_w': 230, 'card_max_w': 300, 'card_min_h': 80,
        'card_thumb_min_fraction': 0.06,  # colourful pixels in the right 35% of a card
        'text_pad': 4,                 # crop padding inside a bubble before OCR
        'run_gap': 4,                  # columns without bubble colour that end a bubble (voice: 11 to its dot)
        'voice_beside_min_px': 20,     # foreground right of a peer bubble: a voice (dot 30 px, button 140 px)
        'text_min_conf': 0.85,         # a peer text read below this is reported as a gap, never as their words
        'voice_icon_w': 34,            # wave icon at a voice's start: dx 21-33 from the bubble's box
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

    # --- quote block under a peer's text bubble (bubbles.py) ---
    # 4.1 draws a reply's quoted message as a short light-gray box right under
    # the bubble, left-aligned with it, one line of gray "名字：内容". All of
    # these are estimates.
    'quote': {
        'background': (236, 236, 236),  # the box's fill (estimate)
        'tolerance': 6,                # per channel, for the fill
        'min_fill': 0.55,              # share of the box in that fill
        'max_h': 40,                   # one line high
        'min_h': 14,
        'max_gap': 10,                 # background rows between the bubble and it
        'split_gap': 2,                # background rows that part it from the bubble within one band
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
    'input': {'color': (250, 250, 250)},   # measured background, for the readback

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
        'max_scroll_pages': 3,
        'scroll_clicks': 5,
    },

    'dhash': {'size': 8, 'min_bits': 1},
    'ocr': {'title_min_confidence': 0.80, 'readback_min_similarity': 0.90,
            'send_match_min_similarity': 0.90},
    'tail_length': 30,
    'park_title': '文件传输助手',
}

