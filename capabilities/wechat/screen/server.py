"""HTTP/1.1 + JSON on a Unix domain socket.

  GET  /state                      -> {state, since, lastEventSeq, groups}
  GET  /events?after=<seq>&wait=<s> (wait <= 30, long poll)
                                   -> {events: [...], lastEventSeq}
  POST /send {account, text, sendId, checkNewer?} -> {sendId, status, reason?}
                                   (account 'Z01' or 'group:<name>')
  POST /send-file {account, name, data (base64), sendId, checkNewer?}
                                   -> as /send
  GET  /health                     -> {ok: true, version, files: true}
  GET  /media/<mediaId>            -> image/png or image/jpeg (another file: application/octet-stream),
                                   once (then 404); 404 when
                                   unknown or expired

The api object (loop.Driver) does the work; this module only parses,
validates and serialises. Requests are never logged (no paths, no bodies).
"""

import base64
import binascii
import json
import os
import re
import socketserver
import stat
import threading
import unicodedata
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlsplit

from attribution import ACCOUNT, GROUP_ACCOUNT
from outfile import MAX_BYTES, OutFile, clean_name

MAX_BODY = 64 * 1024
MAX_FILE_BODY = 4 * ((MAX_BYTES + 2) // 3) + 4096     # the largest file as base64, and the rest
MAX_TEXT = 2000
MAX_WAIT = 30.0
SEND_ID = re.compile(r'^[A-Za-z0-9:_.-]{1,128}$')
MEDIA_ID = re.compile(r'^/media/([A-Za-z0-9_-]{8,64})$')


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'wxscreen'

    def log_message(self, fmt, *args):
        pass

    def _reply(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        api = self.server.api
        url = urlsplit(self.path)
        if url.path == '/health':
            return self._reply(200, api.health())
        if url.path == '/state':
            return self._reply(200, api.state())
        m = MEDIA_ID.match(url.path)
        if m:
            data = api.media(m.group(1))
            if data is None:
                return self._reply(404, {'error': 'not_found'})
            self.send_response(200)
            self.send_header('Content-Type', 'image/png' if data.startswith(b'\x89PNG\r\n\x1a\n')
                             else 'image/jpeg' if data.startswith(b'\xff\xd8\xff') else 'application/octet-stream')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)
            return
        if url.path == '/events':
            q = parse_qs(url.query)
            try:
                after = int(q.get('after', ['0'])[0])
                wait = float(q.get('wait', ['0'])[0])
            except ValueError:
                return self._reply(400, {'error': 'bad_query'})
            if after < 0 or not (0 <= wait <= MAX_WAIT):
                return self._reply(400, {'error': 'bad_query'})
            return self._reply(200, api.events(after, wait))
        return self._reply(404, {'error': 'not_found'})

    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in ('/send', '/send-file'):
            return self._reply(404, {'error': 'not_found'})
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            return self._reply(411, {'error': 'length_required'})
        if not 0 < length <= (MAX_BODY if path == '/send' else MAX_FILE_BODY):
            self.close_connection = True         # its body is not read
            return self._reply(413, {'error': 'bad_length'})
        try:
            body = json.loads(self.rfile.read(length).decode('utf-8'))
        except (ValueError, UnicodeDecodeError):
            return self._reply(400, {'error': 'bad_json'})
        if not isinstance(body, dict):
            return self._reply(400, {'error': 'bad_json'})
        account, send_id = body.get('account'), body.get('sendId')
        if isinstance(account, str) and account.startswith('group:'):
            account = unicodedata.normalize('NFKC', account)     # as titles are read
            if not GROUP_ACCOUNT.match(account):
                return self._reply(400, {'error': 'bad_account'})
        elif not isinstance(account, str) or not ACCOUNT.match(account):
            return self._reply(400, {'error': 'bad_account'})
        if path == '/send':
            what = body.get('text')
            if not isinstance(what, str) or not what.strip() or len(what) > MAX_TEXT:
                return self._reply(400, {'error': 'bad_text'})
        else:
            name = clean_name(body.get('name'))
            if name is None:
                return self._reply(400, {'error': 'bad_name'})
            try:
                data = base64.b64decode(body.get('data'), validate=True)
            except (TypeError, ValueError, binascii.Error):
                data = b''
            if not 0 < len(data) <= MAX_BYTES:
                return self._reply(400, {'error': 'bad_data'})
            what = OutFile(name, data)
        if not isinstance(send_id, str) or not SEND_ID.match(send_id):
            return self._reply(400, {'error': 'bad_send_id'})
        check_newer = body.get('checkNewer', False)
        if not isinstance(check_newer, bool):
            return self._reply(400, {'error': 'bad_check_newer'})
        return self._reply(200, self.server.api.send(account, what, send_id, check_newer))


class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, path, api, mode=0o600):
        _remove_stale_socket(path)
        self.api = api
        old = os.umask(0o177)
        try:
            super().__init__(path, Handler)
        finally:
            os.umask(old)
        os.chmod(path, mode)

    def get_request(self):
        conn, _ = super().get_request()
        return conn, ('unix', 0)    # BaseHTTPRequestHandler wants a tuple


def _remove_stale_socket(path):
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(st.st_mode):
        raise FileExistsError('socket path exists and is not a socket')
    os.unlink(path)


def serve_in_thread(path, api, mode=0o600):
    srv = UnixHTTPServer(path, api, mode)
    t = threading.Thread(target=srv.serve_forever, name='wxscreen-http', daemon=True)
    t.start()
    return srv
