"""companion-workshop without root, systemd or a network: accounts, ownership and every command are pretended, files are
real below a temporary root. The two programs it hands to other accounts (reading a release with tar, the companion's
side) run for real, as this account. What only a host can show is in README.md ("核对加固")."""
import argparse
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tarfile
import tempfile
import threading
import unittest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent.parent
loader = importlib.machinery.SourceFileLoader('companion_workshop', str(HERE / 'companion-workshop'))
spec = importlib.util.spec_from_loader('companion_workshop', loader)
cw = importlib.util.module_from_spec(spec)
loader.exec_module(cw)
NAME = 'authority-0.10.0-0123456789ab'
PROBE_OK = '{"sandbox":"ok","homes":false}\n'


class FakeSystem(cw.System):
    def __init__(self, config):
        super().__init__(config)
        self.accounts = {'companion': {'uid': 9001, 'gid': 9001}}
        self.calls, self.said, self.asked, self.owners, self.modes = [], [], [], {}, []
        self.answer, self.probe, self.sick, self.up, self.enabled, self.closed, self.login_works = 'y', PROBE_OK, set(), False, False, set(), True
        self.jobs, self.requests, self.lacks = [], [], []

    def account(self, name):
        known = self.accounts.get(name)
        return known and {'home': str(self.config.state), 'shell': cw.NOLOGIN, 'group': name, 'members': [], 'also_in': [], **known}

    def group(self, name):
        return self.accounts.get(name, {}).get('gid')

    def host(self):
        return self.lacks

    def chown(self, path, uid, gid):
        self.owners[str(path)] = (uid, gid)

    def as_user(self, user, argv, check=True, **options):
        self.calls.append((user, str(argv[0])))
        options.setdefault('stdin', subprocess.DEVNULL)
        return subprocess.run([str(item) for item in argv], env={'PATH': os.environ['PATH'], 'COPYFILE_DISABLE': '1'}, check=check, **options)

    def run(self, argv, check=True, **options):
        argv = [str(item) for item in argv]
        self.calls.append(tuple(argv))
        code, out = 0, ''
        if argv[0] == 'useradd':
            self.accounts[cw.ACCOUNT] = {'uid': 9002, 'gid': 9002}
        elif argv[0] == 'userdel':
            del self.accounts[cw.ACCOUNT]
        elif argv[:2] == ['systemctl', 'restart']:
            self.up = os.readlink(self.config.current).split('/')[-1] not in self.sick
        elif argv[:2] == ['systemctl', 'enable']:
            self.enabled = True
        elif argv[:2] == ['systemctl', 'disable']:
            self.up = self.enabled = False
        elif argv[:2] == ['systemctl', 'is-active']:
            code = 0 if self.up else 3
        elif argv[0] == 'systemd-run' and 'ci' in argv:
            build = Path(argv[argv.index('--prefix') + 1])
            package = build / 'node_modules' / cw.PI
            package.mkdir(parents=True)
            (package / 'package.json').write_text(json.dumps({'version': '1.12.0'}))
            (build / 'node_modules/.bin').mkdir()
            (build / 'node_modules/.bin/pi').symlink_to('../x')
        elif argv[0] == 'systemd-run' and argv[-1].endswith('probe.mjs'):
            out, code = self.probe, 0
        elif argv[0] == 'systemd-run' and 'check' in argv:
            code = 0 if self.login_works else 1
        if check and code:
            raise cw.WorkshopError('failed')
        return subprocess.CompletedProcess(argv, code, out, '')

    def call(self, socket_path, token, body, timeout=15):
        self.requests.append(body)
        if not self.up or token != (self.config.token.read_text().strip() if self.config.token.exists() else None):
            raise cw.WorkshopError('the workshop does not answer on its socket')
        if body['action'] == 'submit':
            self.jobs = [{'id': body['id'], 'state': 'done', 'files': 1, 'busyMs': 5000, 'usage': {'inputTokens': 7, 'outputTokens': 8}}]
        return {'jobs': self.jobs}

    def reaches(self, proxy, host):
        return host not in self.closed

    def sleep(self, seconds):
        pass

    def ask(self, prompt):
        self.asked.append(prompt)
        return self.answer

    def say(self, text):
        self.said.append(text)


def options(**given):
    return argparse.Namespace(**{'check': False, 'release': None, 'node_archive': None, 'proxy': None, 'provider': None, 'model': None, 'thinking': None, 'delete_data': False, 'user': False, 'node': None, **given})


def make_release(place):
    """The parts of a release, from this checkout."""
    for part in cw.PARTS:
        source, target = PROJECT / part.replace('ops/workshop-runtime', 'deploy/authority/workshop-runtime').replace('ops/workshop', 'deploy/workshop'), place / part
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(source, target, ignore=shutil.ignore_patterns('node_modules', '__pycache__'))
        else:
            shutil.copyfile(source, target)
    return place


class Fixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='cw-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        umask = os.umask(0o077)
        self.addCleanup(os.umask, umask)
        self.config = cw.Config(self.root)
        self.system = FakeSystem(self.config)
        self.workshop = cw.Workshop(self.config, self.system)
        # Ownership is only noted down here, so who owns a file is asked of the notes.
        self.workshop.private = lambda path, mode=0o600: os.lstat(path).st_mode & 0o7777 == mode and self.system.owners.get(str(path), self.system.owners.get(str(path.with_name('.%s.new' % path.name)))) == (9002, 9002)
        for directory in ('etc/systemd/system', 'etc/tmpfiles.d', 'run', 'opt', 'var/lib'):
            (self.root / directory).mkdir(parents=True)
        self.config.operator.mkdir(parents=True)
        releases = self.config.companion_home / 'src/companion'
        self.release = make_release(releases / NAME)
        self.config.source.symlink_to(NAME)
        # A stand-in for the official Node archive, and its number in place of the real one.
        self.archive = self.root / 'node.tar.xz'
        with tarfile.open(self.archive, 'w:xz') as archive:
            for name, mode in (('bin/node', 0o755), ('lib/node_modules/npm/bin/npm-cli.js', 0o755)):
                entry = tarfile.TarInfo(cw.NODE_NAME + '/' + name)
                entry.size, entry.mode, entry.uid, entry.gid = 4, mode, 1000, 1000
                archive.addfile(entry, io.BytesIO(b'MOCK'))
        number, cw.NODE_SHA256 = cw.NODE_SHA256, hashlib.sha256(self.archive.read_bytes()).hexdigest()
        self.addCleanup(setattr, cw, 'NODE_SHA256', number)

    def install(self, **given):
        return self.workshop.install(options(node_archive=str(self.archive), **given))

    def tree(self):
        """Everything there is, to see that nothing changed."""
        found = {}
        for current, dirs, files in os.walk(self.root):
            for name in dirs + files:
                path = Path(current) / name
                stat = path.lstat()
                found[str(path)] = (stat.st_mode, os.readlink(path) if path.is_symlink() else path.read_bytes() if path.is_file() else None)
        return found

    def mode(self, path):
        return os.lstat(path).st_mode & 0o7777

    def changing(self):
        """The commands run so far that change a host."""
        return [call for call in self.system.calls if call[0] in ('useradd', 'userdel', 'systemd-run', 'systemd-tmpfiles') or call[0] == 'systemctl' and call[1] != 'is-active']


class Install(Fixture):
    def test_from_nothing(self):
        self.assertTrue(self.install())
        config, owners = self.config, self.system.owners
        self.assertEqual(os.readlink(config.current), 'releases/' + NAME)
        self.assertEqual(cw.digest_of(config.current), cw.digest_of(self.release))
        self.assertTrue((config.current / 'pi/node_modules' / cw.PI / 'package.json').is_file())
        self.assertFalse((config.current / 'pi/node_modules/.bin').exists())
        # Code is root's (never handed to the account) and readable; what is private is the account's alone.
        self.assertEqual({path for path, owner in owners.items() if owner[0] == 9002 and '/opt/' in path and '/.build-' not in path}, set())
        for path in (config.opt, config.releases, config.current.resolve(), config.current / 'capabilities/workshop', config.node_home, config.node_home / 'bin', config.node, (config.current / 'pi').resolve()):
            self.assertEqual(self.mode(path), 0o755, path)
        self.assertEqual(self.mode(config.current / 'capabilities/workshop/main.mjs') & 0o022, 0)
        self.assertEqual((self.mode(config.etc), owners[str(config.etc)]), (0o750, (0, 9002)))
        self.assertEqual((self.mode(config.state), owners[str(config.state)]), (0o700, (9002, 9002)))
        self.assertEqual([self.mode(path) for path in (config.agent, config.token, config.service_json, config.unit, config.tmpfiles)], [0o700, 0o600, 0o600, 0o644, 0o644])
        self.assertEqual(sorted(path.name for path in config.opt.iterdir()), sorted(['current', 'releases', cw.NODE_NAME, self.workshop.pi_name(self.release)]))
        self.assertTrue(self.system.up and self.system.enabled)
        # The account: a system one that nobody can sign in to, put into no group.
        self.assertIn(('useradd', '--system', '--user-group', '--no-create-home', '--home-dir', str(config.state), '--shell', '/usr/sbin/nologin', cw.ACCOUNT), self.system.calls)
        self.assertFalse(any(call[0] in ('usermod', 'gpasswd', 'adduser') for call in self.system.calls))
        # The release was read as the companion's account, and the offer to her is another step.
        self.assertIn(('companion', 'tar'), self.system.calls)
        self.assertEqual(list(config.operator.iterdir()), [])
        # Neither the token nor a path to it is said.
        self.assertNotIn(config.token.read_text().strip(), '\n'.join(map(str, self.system.said + self.system.calls)))

    def test_npm_runs_as_the_account_without_scripts(self):
        self.install()
        call = next(call for call in self.system.calls if call[0] == 'systemd-run' and 'ci' in call)
        for item in ('--uid=' + cw.ACCOUNT, '--gid=' + cw.ACCOUNT, '--ignore-scripts', '--setenv=HTTPS_PROXY=http://127.0.0.1:7890', '--property=ProtectHome=yes', '--property=ProtectSystem=strict', '--property=NoNewPrivileges=yes'):
            self.assertIn(item, call)

    def test_again_changes_nothing(self):
        self.install()
        before, calls, asked = self.tree(), len(self.changing()), len(self.system.asked)
        self.assertTrue(self.install())
        self.assertTrue(self.workshop.install(options()))  # the archive is not needed any more
        self.assertEqual((self.tree(), len(self.changing()), len(self.system.asked)), (before, calls, asked))

    def test_check_only_looks(self):
        before = self.tree()
        self.assertFalse(self.workshop.install(options(check=True)))
        self.assertEqual((self.tree(), self.changing(), self.system.asked), (before, [], []))
        self.assertIn('Digest  ' + cw.digest_of(self.release), self.system.said[0])
        self.install()
        before, calls = self.tree(), len(self.changing())
        self.assertFalse(self.workshop.install(options(check=True)))  # not signed in, not offered
        self.assertEqual((self.tree(), len(self.changing())), (before, calls))
        said = '\n'.join(self.system.said[-20:])
        self.assertRegex(said, r'login +not signed in yet')
        self.assertRegex(said, r'offered to her +not yet')
        os.chmod(self.config.token, 0o644)
        (self.config.current / 'capabilities/workshop/limits.js').write_text('changed')
        self.system.said.clear()
        self.workshop.install(options(check=True))
        self.assertRegex('\n'.join(self.system.said), r'token +absent, or wrong[\s\S]*code +another version')

    def test_no_is_no(self):
        self.system.answer = ''
        before = self.tree()
        with self.assertRaisesRegex(cw.WorkshopError, 'declined'):
            self.install()
        self.assertEqual((self.tree(), self.changing()), (before, []))

    def test_a_host_that_lacks_something(self):
        self.system.lacks = ['/usr/bin/bwrap is not there']
        before = self.tree()
        with self.assertRaisesRegex(cw.WorkshopError, 'bwrap'):
            self.install()
        self.assertEqual((self.tree(), self.changing()), (before, []))

    def test_an_account_in_another_group_is_refused(self):
        for wrong in ({'also_in': ['docker']}, {'shell': '/bin/bash'}, {'uid': 0}, {'members': ['companion']}):
            self.system.accounts[cw.ACCOUNT] = {'uid': 9002, 'gid': 9002, **wrong}
            with self.assertRaisesRegex(cw.WorkshopError, 'not as it should be'):
                self.install()
        self.assertFalse(self.config.unit.exists() or self.config.opt.exists())

    def test_node_is_the_official_archive_or_nothing(self):
        with self.assertRaisesRegex(cw.WorkshopError, '--node-archive'):
            self.workshop.install(options())
        self.archive.write_bytes(self.archive.read_bytes() + b'x')
        with self.assertRaisesRegex(cw.WorkshopError, 'sha256'):
            self.install()
        self.assertFalse(self.config.node_home.exists() or self.config.unit.exists())
        self.assertEqual([path.name for path in self.config.opt.iterdir()], ['releases'])

    def test_a_sandbox_that_does_not_work_stops_before_the_service(self):
        for answer in ('', '{"sandbox":"failed","homes":false}', '{"sandbox":"ok","homes":true}'):
            self.system.probe = answer
            with self.assertRaisesRegex(cw.WorkshopError, 'sandbox does not work'):
                self.install()
        self.assertFalse(self.config.unit.exists() or self.config.current.is_symlink() or self.system.up)

    def test_first_installation_unhealthy_stays_stopped(self):
        self.system.sick.add(NAME)
        with self.assertRaisesRegex(cw.WorkshopError, 'stopped and stays so'):
            self.install()
        self.assertFalse(self.system.up or self.system.enabled)

    def test_update_and_back(self):
        self.install(model='mock-1')
        newer = 'authority-0.10.1-ba9876543210'
        shutil.copytree(self.release, self.release.with_name(newer))
        (self.release.with_name(newer) / 'ops/workshop' / cw.UNIT).write_text('[Service]\nMemoryMax=1G\n')
        self.system.sick.add(newer)
        token, before, unit = self.config.token.read_text(), self.config.service_json.read_text(), self.config.unit.read_text()
        with self.assertRaisesRegex(cw.WorkshopError, 'runs again as before'):
            self.workshop.install(options(release=str(self.release.with_name(newer)), model='mock-2'))
        self.assertEqual((os.readlink(self.config.current), self.config.service_json.read_text(), self.config.unit.read_text()), ('releases/' + NAME, before, unit))
        self.assertTrue(self.system.up)
        self.system.sick.clear()
        self.workshop.install(options(release=str(self.release.with_name(newer))))
        self.assertEqual(os.readlink(self.config.current), 'releases/' + newer)
        # What the owner chose and the token stay; the packages of the same lock file are not fetched again.
        self.assertEqual((self.config.token.read_text(), self.config.service_json.read_text()), (token, before))
        self.assertEqual(sum('ci' in call for call in self.system.calls), 1)

    def test_same_name_other_contents_is_refused(self):
        self.install()
        (self.release / 'capabilities/workshop/limits.js').write_text('other')
        with self.assertRaisesRegex(cw.WorkshopError, 'other contents'):
            self.install()
        self.assertTrue(self.system.up)

    def test_a_link_in_the_release_is_refused(self):
        (self.release / 'capabilities/workshop/x.js').symlink_to('/etc/hosts')
        with self.assertRaisesRegex(cw.WorkshopError, 'unexpected entry'):
            self.install()
        self.assertEqual(self.changing(), [])


class Files(Fixture):
    def test_configuration_is_what_the_service_accepts(self):
        self.install()
        value = json.loads(self.config.service_json.read_text())
        self.assertEqual((value['shared'], *(value['executor'][key] for key in ('provider', 'model', 'thinking', 'proxy'))), (True, 'openai', 'gpt-6-luna', 'high', {'host': '127.0.0.1', 'port': 7890}))
        node = shutil.which('node')
        if not node:
            self.skipTest('needs node')
        script = 'const c = await import(process.argv[1]); const v = c.loadServiceConfig(process.argv[2]); c.validPiConfig(v.executor); console.log("ok")'
        result = subprocess.run([node, '--input-type=module', '-e', script, (PROJECT / 'capabilities/workshop/config.js').as_uri(), str(self.config.service_json)], capture_output=True, text=True)
        self.assertEqual(result.stdout, 'ok\n', result.stderr)

    def test_the_parts_are_enough_to_run(self):
        node = shutil.which('node')
        if not node:
            self.skipTest('needs node')
        self.install()
        code = self.config.current.resolve() / 'capabilities/workshop'
        result = subprocess.run([node, str(code / 'main.mjs'), '--config', '/nonexistent'], capture_output=True, text=True)
        self.assertIn('(WORKSHOP_CONFIG)', result.stderr)
        self.assertIn('"sandbox"', subprocess.run([node, str(code / 'probe.mjs')], capture_output=True, text=True).stdout)
        # The process of a piece ends on its input, not on a module that is not there.
        self.assertNotIn('ERR_MODULE_NOT_FOUND', subprocess.run([node, str(code / 'executors/pi-runner.mjs')], input='', capture_output=True, text=True).stderr)

    def test_suffixes_are_the_proxys_download_list_without_the_model(self):
        text = (PROJECT / 'deploy/home-agent-proxy/manage.py').read_text()
        listed = set(re.findall(r'"([a-z.]+)"', re.search(r'DOWNLOAD_DOMAINS = \(([^)]*)\)', text)[1]))
        self.assertEqual(set(cw.SUFFIXES), listed - {'openai.com'})
        self.assertFalse(any('openai' in item or 'chatgpt' in item for item in cw.SUFFIXES))

    def test_unit(self):
        text = (HERE / cw.UNIT).read_text()
        self.assertIn('ExecStart=/opt/companion-workshop/%s/bin/node /opt/companion-workshop/current/capabilities/workshop/main.mjs --config /etc/companion-workshop/service.json' % cw.NODE_NAME, text)
        found = dict(line.split('=', 1) for line in cw.unit_properties(text))
        for key, value in {'KillMode': 'control-group', 'ProtectSystem': 'strict', 'ProtectHome': 'yes', 'NoNewPrivileges': 'yes', 'CapabilityBoundingSet': '', 'PrivateTmp': 'yes', 'OOMPolicy': 'continue',
                           'ReadWritePaths': '/var/lib/companion-workshop /run/companion-workshop'}.items():
            self.assertEqual(found.get(key), value, key)
        self.assertEqual([found[key] for key in ('MemoryHigh', 'MemoryMax', 'MemorySwapMax', 'TasksMax', 'CPUQuota')], ['7G', '8G', '0', '1024', '200%'])
        self.assertIn('AF_NETLINK', found['RestrictAddressFamilies'])
        # What bubblewrap cannot live with (the reasons are in the unit).
        for key in ('RestrictNamespaces', 'PrivateUsers', 'ProtectKernelTunables', 'ProtectKernelLogs', 'ProtectHostname', 'ProtectProc', 'ProcSubset', 'MemoryDenyWriteExecute', 'PrivateNetwork'):
            self.assertNotIn(key, found)
        self.assertNotRegex(found['SystemCallFilter'], '@mount|@privileged')
        self.assertNotIn('User', found)
        self.assertTrue(re.search(r'^User=companion-workshop$', text, re.M) and not re.search(r'^SupplementaryGroups=', text, re.M))
        user = [line.split('=')[0] for line in cw.unit_properties(text, user=True)]
        self.assertTrue('SystemCallFilter' in user and 'ProtectHome' not in user)
        self.assertIn('\nd /run/companion-workshop 2750 companion-workshop companion -\n', (HERE / 'companion-workshop.conf').read_text())

    def test_unpack_takes_plain_files_only(self):
        for name, kind in (('../x', tarfile.REGTYPE), ('/x', tarfile.REGTYPE), ('x', tarfile.SYMTYPE), ('x', tarfile.LNKTYPE), ('x', tarfile.FIFOTYPE)):
            archive = self.root / 'bad.tar'
            with tarfile.open(archive, 'w') as writer:
                entry = tarfile.TarInfo(name)
                entry.type, entry.linkname = kind, '/etc/hosts'
                writer.addfile(entry)
            with self.assertRaises(cw.WorkshopError):
                cw.unpack(archive, self.root / 'out')


class Companion(Fixture):
    """The companion's side, the real program, against a pretended workshop on a real socket."""
    def serve(self):
        # The path of a socket is short; the temporary root is not.
        place = tempfile.TemporaryDirectory(prefix='cw', dir='/tmp')
        self.addCleanup(place.cleanup)
        self.config.socket = Path(place.name) / 's'
        server = socket.socket(socket.AF_UNIX)
        server.bind(str(self.config.socket))
        server.listen()
        self.addCleanup(server.close)
        token = lambda: self.config.token.read_text().strip()

        def answer():
            while True:
                try:
                    link, _ = server.accept()
                except OSError:
                    return
                with link:
                    good = ('Bearer ' + token() + '\r\n').encode() in link.recv(4096)
                    link.sendall(b'HTTP/1.1 200 OK\r\n\r\n' if good else b'HTTP/1.1 401 Unauthorized\r\n\r\n')
        threading.Thread(target=answer, daemon=True).start()

    def test_connect_and_take_back(self):
        self.serve()
        self.install()
        operator = self.config.operator
        (operator / 'authority.json').write_text('{}')
        self.assertTrue(self.workshop.connect(options()))
        self.assertEqual(json.loads((operator / 'workshop.json').read_text()), {'socketPath': str(self.config.socket), 'tokenFile': str(operator / 'workshop.token')})
        self.assertEqual((operator / 'workshop.token').read_text(), self.config.token.read_text())
        self.assertEqual([self.mode(operator / name) for name in ('workshop.json', 'workshop.token')], [0o600, 0o600])
        self.assertIn(('companion', '/usr/bin/python3'), self.system.calls)
        self.assertEqual(self.workshop.companion_side('look'), 'connected')
        self.config.token.write_text('x' * 40 + '\n')
        self.assertEqual(self.workshop.companion_side('look'), 'stale')
        self.workshop.connect(options())
        self.assertEqual(self.workshop.companion_side('look'), 'connected')
        self.workshop.disconnect(options())
        self.assertEqual([path.name for path in operator.iterdir()], ['authority.json'])
        self.workshop.disconnect(options())

    def test_not_reached_or_not_signed_in_offers_nothing(self):
        self.install()
        with self.assertRaisesRegex(cw.WorkshopError, 'does not reach'):
            self.workshop.connect(options())
        self.system.login_works = False
        with self.assertRaisesRegex(cw.WorkshopError, 'not signed in'):
            self.workshop.connect(options())
        self.assertEqual(list(self.config.operator.iterdir()), [])

    def test_a_link_in_place_of_her_directory_is_not_followed(self):
        self.serve()
        self.install()
        elsewhere = self.root / 'elsewhere'
        self.config.operator.rename(elsewhere)
        self.config.operator.symlink_to(elsewhere)
        with self.assertRaisesRegex(cw.WorkshopError, 'no world'):
            self.workshop.connect(options())
        self.assertEqual(list(elsewhere.iterdir()), [])


class Owner(Fixture):
    def test_login_is_the_accounts_through_the_proxy(self):
        with self.assertRaisesRegex(cw.WorkshopError, 'not installed'):
            self.workshop.login(options())
        self.install()
        self.assertTrue(self.workshop.login(options()))
        call = next(call for call in self.system.calls if 'login' in call)
        for item in ('--pty', '--uid=' + cw.ACCOUNT, '--setenv=PI_CODING_AGENT_DIR=' + str(self.config.agent), '--setenv=HTTPS_PROXY=http://127.0.0.1:7890', '--property=ProtectHome=yes'):
            self.assertIn(item, call)
        self.assertEqual(call[-4:], ('auth', 'login', 'openai', '--no-browser'))
        self.system.closed.add('api.openai.com')
        with self.assertRaisesRegex(cw.WorkshopError, 'does not lead to api.openai.com'):
            self.workshop.login(options())

    def test_try_leaves_nothing_for_her(self):
        self.install()
        self.assertTrue(self.workshop.attempt(options()))
        self.assertEqual([body['action'] for body in self.system.requests[-3:]], ['submit', 'list', 'collect'])
        self.assertIs(self.system.requests[-1]['taken'], True)
        self.assertIn('done: files=1 seconds=5 in=7 out=8', self.system.said)

    def test_uninstall_keeps_the_data(self):
        self.install()
        (self.config.agent / 'auth.json').write_text('MOCK-LOGIN')
        self.system.answer = 'n'
        with self.assertRaisesRegex(cw.WorkshopError, 'declined'):
            self.workshop.uninstall(options())
        self.assertTrue(self.system.up)
        self.system.answer = 'y'
        for _again in range(2):
            self.assertTrue(self.workshop.uninstall(options()))
            self.assertFalse(self.config.opt.exists() or self.config.unit.exists() or self.config.tmpfiles.exists() or self.system.up)
            self.assertEqual((self.config.agent / 'auth.json').read_text(), 'MOCK-LOGIN')
            self.assertTrue(self.config.token.exists() and cw.ACCOUNT in self.system.accounts)
        # And back again, with the same login.
        self.install()
        self.assertEqual((self.config.agent / 'auth.json').read_text(), 'MOCK-LOGIN')
        with self.assertRaisesRegex(cw.WorkshopError, 'declined'):
            self.workshop.uninstall(options(delete_data=True))  # "y" is not enough
        self.assertTrue(self.config.state.exists())
        self.system.answer = 'delete'
        self.workshop.uninstall(options(delete_data=True))
        self.assertFalse(self.config.state.exists() or self.config.etc.exists() or cw.ACCOUNT in self.system.accounts)


if __name__ == '__main__':
    unittest.main()
