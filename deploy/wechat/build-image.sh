#!/bin/sh
# Agent only, on home-agent-dev (agent account, rootless daemon; never the rootful daemon, never sudo), inside a
# `git archive` of the commit being released (README.md "构建"):
#   DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock sh deploy/wechat/build-image.sh <companion uid> <companion gid>
# Builds the driver image IMAGE (deploy/wechat/prepare.mjs) for companion's uid/gid, saves it to
# ~/wechat-image/<image>.tar (0600) and prints its sha256 and the image id for the owner. Removes nothing.
set -eu
cd "$(dirname "$0")"
case "${DOCKER_HOST:-}" in unix://*/docker.sock) ;; *) echo "build-image: set DOCKER_HOST to the rootless daemon's socket" >&2; exit 1 ;; esac
case "${1:-}:${2:-}" in [1-9]*:[1-9]*) ;; *) echo "usage: build-image.sh <companion uid> <companion gid>" >&2; exit 2 ;; esac
UID_ARG=$1 GID_ARG=$2
IMAGE=$(sed -n "s/^export const IMAGE = '\(.*\)';$/\1/p" prepare.mjs)
[ -n "$IMAGE" ] || { echo "build-image: IMAGE not found in prepare.mjs" >&2; exit 1; }
[ -f vendor/WeChatLinux_x86_64.deb ] || { echo "build-image: put the WeChat deb in deploy/wechat/vendor/ (README.md)" >&2; exit 1; }
(cd vendor && grep -v '^#' SHA256SUMS | sha256sum -c -)
docker build --build-arg "WX_UID=$UID_ARG" --build-arg "WX_GID=$GID_ARG" \
  --build-context screen=../../capabilities/wechat/screen -t "$IMAGE" -f Dockerfile .
OUT="$HOME/wechat-image"
install -d -m 0700 "$OUT"
TAR="$OUT/$(printf '%s' "$IMAGE" | tr ':/' '__').tar"
[ ! -e "$TAR" ] || { echo "build-image: $TAR exists; a new image needs a new tag (prepare.mjs IMAGE)" >&2; exit 1; }
(umask 077; docker save -o "$TAR" "$IMAGE")
echo "IMAGE $IMAGE"
echo "TAR $TAR"
echo "SHA256 $(sha256sum "$TAR" | cut -d' ' -f1)"
echo "ID $(docker image inspect --format '{{.Id}}' "$IMAGE")"
