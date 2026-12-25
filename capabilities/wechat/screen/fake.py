"""TEST ONLY: the whole driver process (main loop, socket server, ledger,
event store) on a synthetic WeChat. `main.py --fake --config <test.json>`
runs the real loop.Driver against tests/synth.py's FakeWeChat and FakeOcr
instead of X and an OCR engine, so a test in another language can drive it
end to end over the real socket.

It is a command-line flag only, never a config key, and it refuses a config
whose socket, state or key path is the production default. The screen is
scripted through stdin, one JSON object per line (applied on the loop
thread at the start of the next tick):

  {"op": "add_chat", "title": "Z01 妈妈", "msgs": [{"side": "left", "text": "早"}]}
  {"op": "incoming", "title": "Z01 妈妈", "msgs": [{"text": "晚上吃什么"}]}
  {"op": "dump", "title": "Z01 妈妈"}   -> stdout: {"op":"dump","title":…,"msgs":[…],"enterCount":n}

A message is {side: left|right|center (default left), kind (default text),
text, seconds, status, speaker, quote, quoteConf, transcript, card}; a chat titled "名字(人数)" is a group and its
left messages carry a speaker (nickname line). A left text with `quote`
("名字：内容") has a quote block drawn under it, and its event carries
quote: {text, ocrConfidence}. A left voice of status "new" offers the 转文字
button; once it is clicked `transcript` appears under it. A left card shows
`card` ({type, title, description, source, size}). A left image or sticker is drawn as synthetic
pixels; its event carries a mediaId, and GET /media/<mediaId> answers that
crop as a (MOCK) PNG once. Everything on this screen is synthetic test data;
stdin closing stops the process, so it never outlives its test.
"""

import json
import queue
import sys
import threading

import config
from loop import Driver
from tests.synth import FakeOcr, FakeWeChat, Msg, cal_copy

# Real time, but quick: the fake screen reacts at once.
FAST = {'tick': 0.05, 'pace': 0.005, 'pace_jitter': 0.0, 'send_clean_hold': 0.3,
        'send_poll': 0.05, 'force_rescan': 1.0, 'wait_look': 0.05}


def _msg(d):
    return Msg(d.get('side', 'left'), d.get('kind', 'text'), d.get('text', ''),
               d.get('seconds'), d.get('status', 'ok'), speaker=d.get('speaker'),
               quote=d.get('quote'), quote_conf=d.get('quoteConf', 0.95),
               transcript=d.get('transcript'), card=d.get('card'))


class FakeDriver(Driver):
    def __init__(self, cfg, out):
        cal = cal_copy(**FAST)
        self.screen = FakeWeChat(cal)
        super().__init__(cfg, self.screen, FakeOcr(self.screen), cal)
        self.commands = queue.Queue()
        self.out = out

    def tick(self):
        while True:
            try:
                cmd = self.commands.get_nowait()
            except queue.Empty:
                break
            self._apply(cmd)
        super().tick()

    def _apply(self, cmd):
        op, s = cmd.get('op'), self.screen
        if op == 'add_chat':
            s.add_chat(cmd['title'], [_msg(m) for m in cmd.get('msgs', [])])
        elif op == 'incoming':
            s.incoming(cmd['title'], *[_msg(m) for m in cmd.get('msgs', [])])
        elif op == 'dump':
            msgs = [{'side': m.side, 'kind': m.kind, 'text': m.text}
                    for m in s.chats.get(cmd['title'], [])]
            self.out.write(json.dumps({'op': 'dump', 'title': cmd['title'], 'msgs': msgs,
                                       'enterCount': s.enter_count}, ensure_ascii=False).encode('utf-8') + b'\n')
            self.out.flush()
        else:
            raise ValueError('unknown fake op')

    def read_commands(self, stream):
        for line in stream:
            line = line.strip()
            if line:
                self.commands.put(json.loads(line.decode('utf-8')))
        self.stop.set()


def make_driver(cfg, stdin=None, out=None):
    for key in ('socket_path', 'state_dir', 'hmac_key_path'):
        if cfg[key] == config.DEFAULTS[key]:
            raise SystemExit('--fake is for tests only: its config must not use the production %s' % key)
    driver = FakeDriver(cfg, out or sys.stdout.buffer)
    threading.Thread(target=driver.read_commands, args=(stdin or sys.stdin.buffer,),
                     name='wxscreen-fake-stdin', daemon=True).start()
    return driver
