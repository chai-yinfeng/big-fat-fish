# Rootless isolation and user units

This directory owns the Authority launch policy, the user-unit sources and
synthetic tests. Nothing here installs units, enables linger, invokes sudo,
initializes data or changes a running service. Bootstrap/build live one directory
above; `companion-deploy` installs the units of a release.

## Fixed layout

Host defaults (overridable as launcher flags before the role):

| Flag | Default |
| --- | --- |
| `--base` | `$HOME/.local/share/companion-world-v1` |
| `--release` | `$HOME/src/companion/current` (symlink switched by `companion-deploy`) |
| `--runtime` | `$HOME/.local/opt/companion` |
| `--ops` | `$HOME/src/companion/current/ops` (accepted, not mounted) |

The release and operations trees must contain code only, not operator
credentials, database snapshots, or unrelated host configuration. The broad
read-only `/usr` runtime tree also needs an operator secret audit.

| Host object below `--base` | Authority sandbox |
| --- | --- |
| `operator/authority.json` | `/authority/config.json`, RO file only |
| `operator/admin.token`, other tokens | absent |
| `authority-data/` | `/authority/state`, RW |
| `ipc/authority/`, `ipc/operator/` | `/authority/ipc`, `/authority/operator`, RW |
| `ipc/model-control/`, `ipc/qq-control/` | RO (connect only) |
| `ipc/wechat-control/` | `/authority/wechat-control`, RO (connect only), only once `prepare-wechat.mjs` has made it |
| `ipc/content/`, `authority-content/` | RO, only once content is prepared |
| `operator/room-credential.json` | `/authority/room-credential.json`, RO file, only once `prepare-room.mjs` has run |
| `room-config/room.token` | absent |
| `/srv/companion-persona-inbox/` (not below `--base`; `--persona-inbox`) | `/authority/persona-inbox`, RO, only when it is a real directory this user can read (deploy/persona/README.md) |

The Authority sees the read-only release at `/opt/companion/release` and the
pinned runtime at `/opt/companion/runtime`. The authority JSON must use
`databasePath=/authority/state/authority.sqlite` and
`socketPath=/authority/ipc/authority.sock`; credential hashes belong in that JSON,
never raw tokens. Mounting a socket directory RO permits connecting to its sockets
but prevents replacing/creating directory entries. Same-UID socket peer identity
is not admin authority; the Authority still enforces capabilities.

```sh
python3 "$OPS/isolation/launch.py" authority
```

It runs pinned Node 24.22.2 with
`/opt/companion/release/authority/src/main.js --config /authority/config.json` in
private user/PID/network/IPC/UTS namespaces with new proc/dev, dropped
capabilities, disabled nested user namespaces, a cleared environment and a new
session. Host `/run`, `/proc`, `/tmp`, `/home`, DBus, SSH agent and user-manager
socket trees are not mounted; only `/etc/ld.so.cache`, when present, is bound
from host `/etc`. Every inherited descriptor above stderr is closed.

## Other units

The conversation executor (`companion-conversation.service`) is not wrapped in
bwrap and runs as the companion user **without filesystem isolation**. On
home-agent (systemd 255, `apparmor_restrict_unprivileged_userns=1`) an
unprivileged user manager silently skips mount/namespace options (ProtectSystem,
ReadWritePaths, InaccessiblePaths, PrivateTmp, PrivateNetwork, also with
PrivateUsers), so the unit lists only options that take effect: `NoNewPrivileges`
and seccomp/prctl-based `RestrictAddressFamilies=AF_UNIX` (network limited to Unix
sockets), `SystemCallArchitectures=native`, `LockPersonality`, `RestrictRealtime`,
`RestrictSUIDSGID`, plus `UMask`. The model can reach only `recall`, `remember`,
`companion_content` and `companion_activity`, which have no filesystem access, and, in her work time,
`companion_workspace`: list, read, create, edit and delete (one regular file at a time: never a folder, nothing
recursive) text files under `<base>/workspace` only (`operator/workspace.json`, written by
`prepare-conversation.mjs`), every path checked in-process by `capabilities/conversation/workspace.js` (no link
followed, no special file, real path checked before and after each write); no command runs and no code is executed.
Both executors (QQ and WeChat) read the same `workspace.json`; no other unit reads or writes the directory (the console
sees only the sizes and names the executor reports to Authority). `companion-qq.service` requires the conversation service. Ports:
3082 (`companion-world-public.socket`) and 4173 (`companion-room.service`) are the companion-owned TCP listeners, both
on loopback.

The memory worker (`companion-memory.service`) carries the same seccomp/prctl options as the conversation executor,
`RestrictAddressFamilies=AF_UNIX` included: it holds Authority's maintenance credential and the gateway's inference
token, reaches both over Unix sockets, and no longer reads the operator token, dials the operator port or calls
`systemctl` (the cleanup after a forget is each service's own). It has no filesystem isolation either: the operator
token file and the operator Unix socket are still reachable by any process of the companion user, so this is the
worker no longer using them, plus no TCP, not an enforced boundary against a compromised worker.

The room page (`companion-room.service`) runs `room/serve.mjs` as the companion user, after the Authority, with the
same seccomp/prctl options and `RestrictAddressFamilies=AF_UNIX AF_INET`. It is given two paths only: the Authority
socket and `room-config/room.token`, a credential that may `GET /v1/room` and nothing else. Its hash is kept in
`operator/room-credential.json`, not in `authority.json`, so a release from before the room role (which refuses such
a credential and never reads that file) still starts after a rollback.

WeChat (phase 1, the owner's private chat only) has two units. `companion-conversation-wechat.service` is a second
instance of the conversation executor with its own configuration (`operator/conversation-wechat.json`: its own socket,
caller token, sessions and the `wechat` capability credential, so it reaches no QQ conversation) and the same options
as `companion-conversation.service`. `companion-wechat.service` is the bridge (`capabilities/wechat/main.mjs`, requires
the Authority and that executor) with `NoNewPrivileges` and `RestrictAddressFamilies=AF_UNIX`: it talks to the
Authority, its executor, the screen driver and its own control socket, all Unix sockets. Until
`ops/prepare-wechat.mjs` has written their configuration both stay up idle (no exit, so the deploy health check
passes); restart after preparing. The two channels take turns with one person through the Authority's turn lease.
The screen driver (the WeChat container) is not part of a release.

## Validation (no deployment)

```sh
python3 -B -m unittest discover -s "$OPS/isolation/tests" -v
python3 -B "$OPS/isolation/probe.py"          # Linux host only
systemd-analyze --user verify "$OPS"/isolation/units/*
```

The probe runs the **real launch.py** with a temporary synthetic pinned-node
fixture delegating to Python. It checks the Authority mount policy, outside read
and write denial, admin/reading token absence, fresh proc/PID and environment,
zero capabilities, denied nested userns, denied host TCP and abstract UDS against
live synthetic listeners, RO config, and persistent state writes. It installs no
units and reads no real profile, secret or database. Synthetic proof is not a
claim that the real deployment has been tested.
