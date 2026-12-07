#!/usr/bin/python3
"""Rootless Authority launcher. Does not initialize data or manage user services."""
import argparse
import os
from pathlib import Path
import platform
import sys

PREFIX = '/opt/companion'
# The persona card inbox (deploy/persona/README.md): owned by the developer's SSH account, group companion, 2750.
PERSONA_INBOX = '/srv/companion-persona-inbox'


def node_arch(machine=None):
    """Map the host machine name to the official Node archive architecture."""
    machine = machine or platform.machine()
    if machine in ('aarch64', 'arm64'):
        return 'arm64'
    if machine in ('x86_64', 'amd64'):
        return 'x64'
    raise ValueError('unsupported machine: ' + machine)


NODE_HOME = PREFIX + '/runtime/node-v24.22.2-linux-' + node_arch()
NODE = NODE_HOME + '/bin/node'


def existing(path, directory=True):
    path = Path(path).resolve(strict=True)
    if directory != path.is_dir():
        raise ValueError('expected ' + ('directory: ' if directory else 'file: ') + str(path))
    return str(path)


def build_command(role, base, release, runtime, ops, arguments=(), persona_inbox=PERSONA_INBOX):
    """Build an allowlisted mount tree; no ambient HOME, /run, /etc or host /proc."""
    if role != 'authority':
        raise ValueError('unknown role')
    if arguments:
        raise ValueError('authority does not accept arbitrary command arguments')
    base, release, runtime = (existing(p) for p in (base, release, runtime))
    args = ['/usr/bin/bwrap', '--unshare-user', '--unshare-pid', '--unshare-net',
            '--unshare-ipc', '--unshare-uts', '--disable-userns', '--die-with-parent',
            '--new-session', '--cap-drop', 'ALL', '--clearenv',
            '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
            '--symlink', 'usr/lib', '/lib', '--proc', '/proc', '--dev', '/dev',
            '--tmpfs', '/tmp', '--tmpfs', '/run',
            '--ro-bind', release, PREFIX + '/release',
            '--ro-bind', runtime, PREFIX + '/runtime']
    # x86_64 ELF binaries load /lib64/ld-linux-x86-64.so.2; arm64 hosts have no /usr/lib64.
    if os.path.isdir('/usr/lib64'):
        args += ['--symlink', 'usr/lib64', '/lib64']
    # Dynamic linking needs this cache on some distributions, but no host /etc tree.
    if Path('/etc/ld.so.cache').is_file():
        args += ['--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache']
    env = {'PATH': NODE_HOME + '/bin:/usr/bin:/bin',
           'LANG': 'C.UTF-8', 'TZ': 'Asia/Shanghai', 'HOME': '/tmp'}
    args += ['--bind', existing(base + '/authority-data'), '/authority/state',
             '--bind', existing(base + '/ipc/authority'), '/authority/ipc',
             '--bind', existing(base + '/ipc/operator'), '/authority/operator',
             '--ro-bind', existing(base + '/ipc/model-control'), '/authority/model-control',
             '--ro-bind', existing(base + '/ipc/qq-control'), '/authority/qq-control',
             '--ro-bind', existing(base + '/operator/authority.json', False), '/authority/config.json',
             '--chdir', '/authority/state']
    if Path(base + '/authority-content/control.token').is_file():
        args += ['--ro-bind', existing(base + '/ipc/content'), '/authority/content-ipc',
                 '--ro-bind', existing(base + '/authority-content'), '/authority/content-config']
    # The WeChat bridge's control socket, connect only like QQ's, once ops/prepare-wechat.mjs has made its directory.
    if Path(base + '/ipc/wechat-control').is_dir():
        args += ['--ro-bind', existing(base + '/ipc/wechat-control'), '/authority/wechat-control']
    # The room page's credential hash (ops/prepare-room.mjs): its own file, so an older release never sees it.
    if Path(base + '/operator/room-credential.json').is_file():
        args += ['--ro-bind', existing(base + '/operator/room-credential.json', False), '/authority/room-credential.json']
    # The persona card inbox, read only, once the owner has made it (a real directory this user can read). Authority
    # reads it only when authority.json names it (operator.personaInboxDir = /authority/persona-inbox).
    inbox = Path(persona_inbox)
    if not inbox.is_symlink() and inbox.is_dir() and os.access(inbox, os.R_OK | os.X_OK):
        args += ['--ro-bind', str(inbox), '/authority/persona-inbox']
    command = [NODE, PREFIX + '/release/authority/src/main.js', '--config', '/authority/config.json']
    for key, value in env.items():
        args += ['--setenv', key, value]
    return args + ['--', *command]


def main():
    home = Path.home()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', default=str(home / '.local/share/companion-world-v1'))
    parser.add_argument('--release', default=str(home / 'src/companion/current'))
    parser.add_argument('--runtime', default=str(home / '.local/opt/companion'))
    parser.add_argument('--ops', default=str(home / 'src/companion/current/ops'))
    parser.add_argument('--persona-inbox', default=PERSONA_INBOX)
    parser.add_argument('role', choices=['authority'])
    parser.add_argument('arguments', nargs=argparse.REMAINDER)
    options = parser.parse_args()
    arguments = options.arguments
    if arguments[:1] == ['--']:
        arguments = arguments[1:]
    try:
        command = build_command(options.role, options.base, options.release, options.runtime, options.ops, arguments, options.persona_inbox)
        # Do not carry arbitrary inherited host handles into the sandbox.
        os.closerange(3, 1048576)
        os.execve(command[0], command, {'PATH': '/usr/bin:/bin'})
    except (OSError, ValueError) as error:
        print('isolation launcher: ' + str(error), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
