import base64
import http.client
import json
import os
import socket
import stat
import threading
import unittest

import server
from files import MAX_BYTES
from loop import Api
from tests.synth import Msg, cal_copy, left, make_driver


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout=10):
        super().__init__('localhost', timeout=timeout)
        self.unix_path = path

    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self.unix_path)
        self.sock = s


def call(path, method, url, body=None):
    conn = UnixHTTPConnection(path)
    try:
        data = None if body is None else json.dumps(body).encode('utf-8')
        headers = {} if data is None else {'Content-Type': 'application/json'}
        conn.request(method, url, body=data, headers=headers)
        resp = conn.getresponse()
        return resp.status, json.loads(resp.read().decode('utf-8'))
    finally:
        conn.close()


def get_raw(path, url):
    conn = UnixHTTPConnection(path)
    try:
        conn.request('GET', url)
        resp = conn.getresponse()
        return resp.status, resp.getheader('Content-Type'), resp.read()
    finally:
        conn.close()


class ServerEndToEndTest(unittest.TestCase):
    def setUp(self):
        # AF_UNIX paths are short (104 bytes on macOS): keep this one short.
        import tempfile
        d = tempfile.mkdtemp(prefix='wxs')
        self.addCleanup(lambda: os.path.exists(d) and os.rmdir(d))
        self.sock = os.path.join(d, 's')
        self.addCleanup(lambda: os.path.exists(self.sock) and os.unlink(self.sock))
        cal = cal_copy(tick=0.01)
        self.driver, self.s, self.clock, self.logs = make_driver(self, cal=cal)
        self.s.add_chat('Z01 妈妈', [left('早')])
        self.srv = server.serve_in_thread(self.sock, Api(self.driver))
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.loop = threading.Thread(target=self.driver.run, daemon=True)
        self.loop.start()
        self.addCleanup(self.loop.join, 5)
        self.addCleanup(self.driver.stop.set)

    def wait_logged_in(self):
        for _ in range(500):
            status, st = call(self.sock, 'GET', '/state')
            if st['state'] == 'LOGGED_IN':
                return st
            threading.Event().wait(0.01)
        self.fail('never LOGGED_IN')

    def test_full_interface(self):
        self.assertEqual(stat.S_IMODE(os.stat(self.sock).st_mode), 0o600)
        self.assertEqual(call(self.sock, 'GET', '/health'), (200, {'ok': True, 'version': '0.6.0', 'files': True}))
        st = self.wait_logged_in()
        self.assertEqual(st['lastEventSeq'], 0)
        self.assertRegex(st['since'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')

        # long poll returns when the loop sees a new message
        self.s.incoming('Z01 妈妈', left('T0001 你好'))
        status, body = call(self.sock, 'GET', '/events?after=0&wait=10')
        self.assertEqual(status, 200)
        self.assertEqual(body['lastEventSeq'], 1)
        ev = body['events'][0]
        self.assertEqual({k: ev[k] for k in ('seq', 'eventId', 'account', 'kind', 'text')},
                         {'seq': 1, 'eventId': 'wechat:Z01:1', 'account': 'Z01',
                          'kind': 'text', 'text': 'T0001 你好'})
        self.assertIn('at', ev)
        self.assertEqual(call(self.sock, 'GET', '/events?after=1&wait=0'),
                         (200, {'events': [], 'lastEventSeq': 1}))

        # an image: its event has a mediaId, /media answers the PNG once
        self.s.incoming('Z01 妈妈', Msg('left', 'image'))
        status, body = call(self.sock, 'GET', '/events?after=1&wait=10')
        ev = body['events'][0]
        self.assertEqual(ev['kind'], 'image')
        status, ctype, data = get_raw(self.sock, '/media/' + ev['mediaId'])
        self.assertEqual((status, ctype, data[:8]), (200, 'image/png', b'\x89PNG\r\n\x1a\n'))
        self.assertEqual(call(self.sock, 'GET', '/media/' + ev['mediaId']), (404, {'error': 'not_found'}))
        self.assertEqual(call(self.sock, 'GET', '/media/a/b')[0], 404)
        self.assertEqual(call(self.sock, 'GET', '/media/..')[0], 404)
        st = call(self.sock, 'GET', '/state')[1]
        self.assertEqual((st['media']['stored'], st['media']['taken'], st['media']['held']), (1, 1, 0))

        # send, then the same sendId again
        req = {'account': 'Z01', 'text': '收到 #0001', 'sendId': 'req-1:0'}
        self.assertEqual(call(self.sock, 'POST', '/send', req),
                         (200, {'sendId': 'req-1:0', 'status': 'sent'}))
        self.assertEqual(call(self.sock, 'POST', '/send', req),
                         (200, {'sendId': 'req-1:0', 'status': 'sent'}))
        self.assertEqual(self.s.enter_count, 1)

        # validation
        for bad in ({'account': 'Z1', 'text': 'x', 'sendId': 'a'},
                    {'account': 'Z01 妈妈', 'text': 'x', 'sendId': 'a'},
                    {'account': 'group:', 'text': 'x', 'sendId': 'a'},
                    {'account': 'group:a\n', 'text': 'x', 'sendId': 'a'},
                    {'account': 'group:' + 'x' * 65, 'text': 'x', 'sendId': 'a'},
                    {'account': 'Z01', 'text': '  ', 'sendId': 'a'},
                    {'account': 'Z01', 'text': 'x', 'sendId': 'a b'},
                    {'account': 'Z01', 'text': 'x' * 2001, 'sendId': 'a'},
                    {'account': 'Z01', 'text': 'x', 'sendId': 'a', 'checkNewer': 'yes'}):
            self.assertEqual(call(self.sock, 'POST', '/send', bad)[0], 400)
        # a file: checked; the largest one still fits the request
        def file(name='报告.pdf', data=b'x', **kw):
            return dict({'account': 'Z01', 'name': name, 'data': base64.b64encode(data).decode(), 'sendId': 'file-1'}, **kw)
        for bad in (file(account='Z1'), file('a.exe'), file(name=None), file(data=b''), file(data=b'x' * (MAX_BYTES + 1)), dict(file(), data='不是'),
                    dict(file(), data=None), file(sendId='a b'), file(checkNewer=1)):
            self.assertEqual(call(self.sock, 'POST', '/send-file', bad)[0], 400)
        self.assertEqual(call(self.sock, 'POST', '/send-file', file(data=b'x' * MAX_BYTES)),
                         (200, {'sendId': 'file-1', 'status': 'sent'}))
        self.assertEqual((self.s.enter_count, len(self.s.sent_files[0][1])), (2, MAX_BYTES))
        # a group account is a valid request (there is no such group on this screen)
        self.assertEqual(call(self.sock, 'POST', '/send', {'account': 'group:合成群', 'text': 'x', 'sendId': 'g-1'}),
                         (200, {'sendId': 'g-1', 'status': 'failed', 'reason': 'attribution'}))
        self.assertEqual(call(self.sock, 'GET', '/events?after=x')[0], 400)
        self.assertEqual(call(self.sock, 'GET', '/events?after=0&wait=31')[0], 400)
        self.assertEqual(call(self.sock, 'GET', '/nope')[0], 404)
        self.assertNotIn('你好', self.logs.stream.getvalue())
        self.assertNotIn('#0001', self.logs.stream.getvalue())


if __name__ == '__main__':
    unittest.main()
