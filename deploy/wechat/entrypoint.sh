#!/bin/bash
# The driver container's entrypoint. Runs as companion's uid/gid (compose `user:`, never root, no capabilities):
#   checks -> Xvfb :99 -> openbox -> WeChat -> wxscreen (socket /run/wxscreen-sock/driver.sock, 0600).
# x11vnc/noVNC are not started here: only `wx-vnc start` (the owner, through docker exec) opens them.
# When Xvfb, WeChat or wxscreen exits, the container stops; compose's `restart: unless-stopped` starts it again.
# Only this script's lines and wxscreen's metadata-only log reach the container log; WeChat's own output stays in
# the tmpfs /run/wx.
set -euo pipefail

RUN=/run/wx                      # tmpfs, 0700, owned by this uid (compose)
SOCKET_DIR=/run/wxscreen-sock    # bind mount of wechat-runtime/socket
HMAC=/run/secrets/wxscreen.hmac  # bind mount of wechat-runtime/private/wxscreen.hmac, read-only
DISPLAY_NUM=99
GEOMETRY=1280x800x24

log() { printf '%s wx-entrypoint: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
fail() { log "$*"; exit 1; }

uid=$(id -u) gid=$(id -g)
[ "$uid" != 0 ] || fail "refusing to run as root; compose must set user to companion's uid:gid"
[ "$uid" = "${WX_UID:-}" ] && [ "$gid" = "${WX_GID:-}" ] || fail "running as $uid:$gid but the image was built for ${WX_UID:-?}:${WX_GID:-?}; rebuild with companion's numbers"
[ -s "$HMAC" ] || fail "missing $HMAC (wechat-runtime/private/wxscreen.hmac from deploy/wechat/prepare.mjs)"
[ -d "$SOCKET_DIR" ] && [ -w "$SOCKET_DIR" ] || fail "$SOCKET_DIR is not a writable directory (wechat-runtime/socket)"
[ -d "$RUN" ] && [ -w "$RUN" ] || fail "$RUN is not a writable tmpfs"
[ "$(stat -c %u "$HOME")" = "$uid" ] || fail "$HOME (wechat-runtime/data/home) is not owned by $uid"
[ -d /tmp/.X11-unix ] || fail "/tmp/.X11-unix is missing (compose tmpfs)"
chmod 0700 "$HOME"

export DISPLAY=":$DISPLAY_NUM" XDG_RUNTIME_DIR="$RUN/xdg" QT_QPA_PLATFORM=xcb
# QT_QPA_PLATFORM=xcb: WeChat 4.1.13 is a Qt program; without it Qt picks a Wayland stub and aborts (PoC, strace).
install -d -m 0700 "$XDG_RUNTIME_DIR" "$RUN/shots" "$RUN/links" /dev/shm/fb

pids=()
cleanup() {
  wx-vnc stop >/dev/null 2>&1 || true
  kill "${pids[@]}" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap 'log "stopping"; cleanup; exit 143' TERM INT

Xvfb ":$DISPLAY_NUM" -screen 0 "$GEOMETRY" -fbdir /dev/shm/fb -nolisten tcp >"$RUN/xvfb.out" 2>&1 &
xvfb=$!; pids+=("$xvfb")
for _ in $(seq 1 50); do [ -S "/tmp/.X11-unix/X$DISPLAY_NUM" ] && break; sleep 0.2; done
[ -S "/tmp/.X11-unix/X$DISPLAY_NUM" ] || { cleanup; fail "Xvfb did not come up"; }

openbox >"$RUN/openbox.out" 2>&1 &
pids+=("$!")

dbus-run-session -- /opt/wechat/wechat >"$RUN/wechat.out" 2>&1 &
wechat=$!; pids+=("$wechat")

/opt/wxscreen-venv/bin/python -I /opt/wxscreen/main.py --config /etc/wxscreen.json &
driver=$!; pids+=("$driver")
log "started (uid $uid); VNC closed until wx-vnc start"

set +e
wait -n "$xvfb" "$wechat" "$driver"
rc=$?
set -e
log "a core process exited ($rc); stopping the container"
cleanup
exit 1
