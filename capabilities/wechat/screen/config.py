"""Runtime configuration (paths, not screen thresholds; those are in
calibration.py). A JSON file may override any default; unknown keys are an
error so a typo cannot silently fall back to a default path."""

import json

# What GET /health answers. Raised with every new image (deploy/wechat/prepare.mjs IMAGE carries it), so the
# bridge can tell a driver that is not the one its release was made with. 0.1.0: no thumbnails, no quotes.
# 0.2.0: no transcripts, nothing of what a card or file shows, quotes not recognised on the real screen.
# 0.3.0: takes a typed line ending in 27" for a voice, a light gray picture for a text, "语音未能转换" for a
# transcript; no files' bytes, no links' addresses. 0.4.0: takes a file that was sent before for an old one, and never
# gets as far as clicking a link card. 0.4.1: sends no files (no /send-file, and no `files` in /health). 0.5.0: a picture
# is its thumbnail only (no `opened`).
VERSION = '0.6.0'

DEFAULTS = {
    'socket_path': '/run/wxscreen/wxscreen.sock',
    'socket_mode': 0o600,
    'state_dir': '/state/wxscreen',          # durable: seq, tails (HMAC), send ledger
    'shot_dir': '/run/wxscreen/shots',       # must be tmpfs; anything else is refused
    'shot_ttl': 24 * 3600,
    'shot_width': 640,
    'fb_path': '/dev/shm/fb/Xvfb_screen0',
    'display': ':99',
    'hmac_key_path': '/run/secrets/wxscreen.hmac',   # 0600, >= 16 bytes
    'ocr_engine': 'none',                    # 'rapidocr' needs requirements-ocr.txt
    'known_accounts': None,                  # optional list like ["Z01", "Z02"]
    'emoji_dir': None,                       # emoji templates; None: emoji/ next to the code
    'self_nicknames': [],                    # our nicknames in groups, for mentionsSelf
    'files_root': '/home/wx/xwechat_files',  # WeChat's own; files.py reads msg/file in it, pictures.py temp/RWTemp, nothing else
    'link_dir': '/run/wx/links',             # where the image's xdg-open writes the addresses it is given (links.py)
    'out_dir': '/run/wx/out',                # tmpfs: a file being sent, while WeChat takes it (outfile.py)
    # thumbnails of the peer's images and stickers, and the peer's files, for GET /media (memory only):
    # each is taken once or dropped after media_ttl seconds; past either cap a new
    # one is not kept (the event still goes out, without mediaId, and is counted)
    'media_ttl': 600,
    'media_max_items': 300,
    'media_max_bytes': 96 * 1024 * 1024,
}


def load(path=None):
    cfg = dict(DEFAULTS)
    if path:
        with open(path) as f:
            override = json.load(f)
        unknown = set(override) - set(DEFAULTS)
        if unknown:
            raise ValueError('unknown config keys: %s' % ', '.join(sorted(unknown)))
        cfg.update(override)
    return cfg
