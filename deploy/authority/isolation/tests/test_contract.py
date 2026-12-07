"""Portable launcher contract tests; real namespace tests live in probe.py."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('isolation_launch', ROOT / 'launch.py')
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='companion-isolation-contract-', dir='/tmp')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        for part in ['base/authority-data', 'base/ipc/authority', 'base/ipc/operator',
                     'base/ipc/model-control', 'base/ipc/qq-control', 'base/ipc/model',
                     'base/operator', 'base/service-config', 'base/conversation-data',
                     'release', 'runtime', 'ops']:
            (self.root / part).mkdir(parents=True, exist_ok=True)
        (self.root / 'base/operator/authority.json').write_text('{}')
        (self.root / 'base/service-config/inference.token').write_text('synthetic\n')
        self.parameters = [str(self.root / p) for p in ['base', 'release', 'runtime', 'ops']]

    def command(self, role, arguments=()):
        return launch.build_command(role, *self.parameters, arguments)

    def mounts(self, command):
        return [(command[i], command[i + 1], command[i + 2])
                for i in range(len(command)) if command[i] in ('--bind', '--ro-bind')]

    def test_required_namespace_and_environment_policy(self):
        for role in ['authority']:
            command = self.command(role)
            for flag in ['--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc',
                         '--unshare-uts', '--disable-userns', '--new-session', '--clearenv']:
                self.assertIn(flag, command)
            self.assertNotIn('--share-net', command)
            self.assertNotIn('--preserve-fds', command)
            self.assertEqual(command[command.index('--cap-drop') + 1], 'ALL')
            destinations = [m[2] for m in self.mounts(command)]
            self.assertNotIn('/proc', destinations)
            self.assertNotIn('/run', destinations)
            self.assertNotIn('/etc', destinations)
            self.assertNotIn(str(Path.home()), destinations)

    def test_node_arch_selects_official_archive_name(self):
        self.assertEqual(launch.node_arch('aarch64'), 'arm64')
        self.assertEqual(launch.node_arch('x86_64'), 'x64')
        with self.assertRaises(ValueError):
            launch.node_arch('riscv64')
        self.assertEqual(launch.NODE, '/opt/companion/runtime/node-v24.22.2-linux-' + launch.node_arch() + '/bin/node')
        self.assertTrue(self.command('authority')[self.command('authority').index('PATH') + 1].startswith(launch.NODE_HOME + '/bin:'))

    def test_authority_mounts_never_include_capability_or_admin(self):
        command = self.command('authority')
        sources = [m[1] for m in self.mounts(command)]
        self.assertNotIn(str(self.root / 'base/service-config'), sources)
        self.assertNotIn(str(self.root / 'base/conversation-data'), sources)
        self.assertNotIn(str(self.root / 'base/operator'), sources)
        self.assertNotIn(str(self.root / 'ops'), sources)
        self.assertIn(('--ro-bind', str(self.root / 'base/operator/authority.json'), '/authority/config.json'), self.mounts(command))
        self.assertEqual(command[-4:], [launch.NODE, '/opt/companion/release/authority/src/main.js', '--config', '/authority/config.json'])

    def test_room_credential_hash_is_mounted_only_when_prepared_and_never_the_token(self):
        mount = ('--ro-bind', str(self.root / 'base/operator/room-credential.json'), '/authority/room-credential.json')
        self.assertNotIn(mount, self.mounts(self.command('authority')))
        (self.root / 'base/operator/room-credential.json').write_text('{}')
        (self.root / 'base/room-config').mkdir()
        (self.root / 'base/room-config/room.token').write_text('synthetic\n')
        command = self.command('authority')
        self.assertIn(mount, self.mounts(command))
        self.assertNotIn('room-config', ' '.join(command))

    def test_wechat_control_socket_is_mounted_read_only_only_once_prepared(self):
        mount = ('--ro-bind', str(self.root / 'base/ipc/wechat-control'), '/authority/wechat-control')
        self.assertNotIn(mount, self.mounts(self.command('authority')))
        (self.root / 'base/ipc/wechat-control').mkdir()
        command = self.command('authority')
        self.assertIn(mount, self.mounts(command))
        self.assertNotIn(('--bind', str(self.root / 'base/ipc/wechat-control'), '/authority/wechat-control'), self.mounts(command))
        self.assertNotIn('wechat-worker', ' '.join(command))

    def test_persona_inbox_is_mounted_read_only_only_when_it_is_a_readable_directory(self):
        inbox = self.root / 'persona-inbox'
        mounts = lambda: self.mounts(launch.build_command('authority', *self.parameters, (), str(inbox)))
        mount = ('--ro-bind', str(inbox), '/authority/persona-inbox')
        self.assertNotIn(mount, mounts())
        inbox.mkdir(mode=0o750)
        self.assertIn(mount, mounts())
        self.assertNotIn(('--bind', str(inbox), '/authority/persona-inbox'), mounts())
        inbox.chmod(0o000)
        try:
            if os.geteuid() != 0:
                self.assertNotIn(mount, mounts())
        finally:
            inbox.chmod(0o750)
        inbox.rmdir()
        (self.root / 'elsewhere').mkdir()
        inbox.symlink_to(self.root / 'elsewhere')
        self.assertNotIn('/authority/persona-inbox', mounts().__repr__())
        self.assertEqual(launch.PERSONA_INBOX, '/srv/companion-persona-inbox')

    def test_lib64_symlink_only_when_host_has_usr_lib64(self):
        isdir = os.path.isdir
        for present in (True, False):
            def fake(path, present=present):
                return present if path == '/usr/lib64' else isdir(path)
            with patch.object(launch.os.path, 'isdir', side_effect=fake):
                command = self.command('authority')
            links = [(command[i + 1], command[i + 2]) for i in range(len(command)) if command[i] == '--symlink']
            self.assertEqual(('usr/lib64', '/lib64') in links, present)

    def test_no_missing_mount_creation_or_unknown_roles(self):
        with self.assertRaises(ValueError):
            self.command('authority', ['--arbitrary'])
        for role in ['capability', 'dsh', 'unknown']:
            with self.assertRaises(ValueError):
                self.command(role)
        with self.assertRaises(FileNotFoundError):
            launch.build_command('authority', str(self.root / 'missing'), *self.parameters[1:])

    def test_main_closes_ambient_handles_and_sterilizes_exec_environment(self):
        class ExecCaptured(Exception):
            pass
        for role, first in [('authority', 3)]:
            argv = ['launch.py']
            for flag, value in zip(['--base', '--release', '--runtime', '--ops'], self.parameters):
                argv += [flag, value]
            argv += [role]
            with patch('sys.argv', argv), patch.object(launch.os, 'closerange') as close, patch.object(launch.os, 'execve', side_effect=ExecCaptured) as execute:
                with self.assertRaises(ExecCaptured):
                    launch.main()
                close.assert_called_once_with(first, 1048576)
                self.assertEqual(execute.call_args.args[2], {'PATH': '/usr/bin:/bin'})

    def test_units_have_no_dsh_runtime_and_conversation_is_hardened(self):
        units = {p.name: p.read_text() for p in (ROOT / 'units').iterdir()}
        self.assertFalse([name for name in units if 'dsh' in name])
        self.assertNotIn('3081', ''.join(units.values()))
        conversation = units['companion-conversation.service']
        for line in ['Requires=companion-authority.service companion-model.service', 'NoNewPrivileges=true',
                     'RestrictAddressFamilies=AF_UNIX', 'SystemCallArchitectures=native']:
            self.assertIn(line, conversation)
        # Namespace/mount options are skipped by an unprivileged user manager; do not imply them.
        for option in ['ProtectSystem=', 'ReadWritePaths=', 'InaccessiblePaths=', 'PrivateTmp=', 'PrivateNetwork=', 'PrivateUsers=', 'bwrap']:
            self.assertNotIn(option, conversation)
        self.assertIn('Requires=companion-authority.service companion-conversation.service', units['companion-qq.service'])
        # The memory worker gave up the operator token and systemctl: Unix sockets only, like the executor.
        for line in ['NoNewPrivileges=true', 'RestrictAddressFamilies=AF_UNIX', 'SystemCallArchitectures=native', 'LockPersonality=true', 'RestrictRealtime=true', 'RestrictSUIDSGID=true']:
            self.assertIn(line + '\n', units['companion-memory.service'])
        self.assertNotIn('AF_INET', units['companion-memory.service'])
        self.assertNotIn('ExecStartPre', units['companion-qq.service'])
        # The room page: after Authority, loopback TCP and Unix sockets only, the room credential and nothing else.
        room = units['companion-room.service']
        for line in ['Requires=companion-authority.service', 'After=companion-authority.service', 'NoNewPrivileges=true',
                     'RestrictAddressFamilies=AF_UNIX AF_INET', 'WantedBy=default.target',
                     '/room/serve.mjs 4173 --authority-socket %h/.local/share/companion-world-v1/ipc/authority/authority.sock '
                     '--credential-file %h/.local/share/companion-world-v1/room-config/room.token']:
            self.assertIn(line, room)
        for secret in ['console.token', 'admin.token', 'operator.sock', 'inference', '0.0.0.0']:
            self.assertNotIn(secret, room)

    def test_wechat_units_are_unix_only_and_idle_until_prepared(self):
        units = {p.name: p.read_text() for p in (ROOT / 'units').iterdir()}
        executor, bridge = units['companion-conversation-wechat.service'], units['companion-wechat.service']
        # The second executor: the same bundle and hardening as the first, its own configuration, idle without it.
        for line in ['Requires=companion-authority.service companion-model.service', 'NoNewPrivileges=true', 'RestrictAddressFamilies=AF_UNIX\n',
                     'SystemCallArchitectures=native', 'LockPersonality=true', 'RestrictRealtime=true', 'RestrictSUIDSGID=true', 'WantedBy=default.target',
                     '/capabilities/conversation/conversation.mjs --config %h/.local/share/companion-world-v1/operator/conversation-wechat.json --idle-without-config\n']:
            self.assertIn(line, executor)
        for line in ['Requires=companion-authority.service companion-conversation-wechat.service', 'NoNewPrivileges=true', 'RestrictAddressFamilies=AF_UNIX\n',
                     'WantedBy=default.target', '/capabilities/wechat/main.mjs --config %h/.local/share/companion-world-v1/operator/wechat-bridge.json\n']:
            self.assertIn(line, bridge)
        for text in (executor, bridge):
            for option in ['ProtectSystem=', 'ReadWritePaths=', 'PrivateNetwork=', 'bwrap', 'AF_INET', 'ExecStartPre', 'qq-bridge', 'operator/conversation.json']:
                self.assertNotIn(option, text)

if __name__ == '__main__':
    unittest.main()
