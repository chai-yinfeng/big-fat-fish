# The WeChat screen driver image for production: the official Linux WeChat client on Xvfb + openbox, the screen
# driver wxscreen (capabilities/wechat/screen) with its local OCR, and x11vnc/noVNC that start only on demand
# (wx-vnc). Derived from the PoC image (notes/wechat-poc, 2026-12-01/02); the PoC's probe is not here.
#
# Built by the agent on home-agent-dev (rootless daemon, never the rootful one) with deploy/wechat/build-image.sh,
# from a `git archive` of one commit, deploy/wechat as the context and the driver source as a named context:
#   docker build --build-arg WX_UID=<companion uid> --build-arg WX_GID=<companion gid> \
#     --build-context screen=../../capabilities/wechat/screen -t <IMAGE from prepare.mjs> .
# The whole container runs as companion's uid/gid (compose `user:`), so the image's user `wx` must carry the same
# numbers: the entrypoint refuses any other uid, and root.
# Network: apt uses the tuna mirror, pip the tuna PyPI mirror (PIP_INDEX_URL), both usually direct from home-agent.
# No proxy, token or password is written into the image (build args here are uid/gid and a public index URL).
FROM ubuntu:24.04

ARG WX_UID
ARG WX_GID
ARG WECHAT_DEB=WeChatLinux_x86_64.deb

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=zh_CN.UTF-8 \
    LC_ALL=zh_CN.UTF-8 \
    TZ=Asia/Shanghai

RUN sed -i \
      -e 's|http://archive.ubuntu.com/ubuntu|http://mirrors.tuna.tsinghua.edu.cn/ubuntu|g' \
      -e 's|http://security.ubuntu.com/ubuntu|http://mirrors.tuna.tsinghua.edu.cn/ubuntu|g' \
      /etc/apt/sources.list.d/ubuntu.sources

# The PoC's package list (display, remote desktop, xdotool/xclip, WeChat's runtime libraries), plus python3-venv for
# wxscreen's venv and libgomp1 for the onnxruntime/opencv wheels ([unverified] whether the base already has it).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates tzdata locales procps dbus dbus-bin python3 python3-venv libgomp1 \
      xvfb x11vnc novnc websockify xdotool xclip x11-utils openbox \
      fonts-noto-cjk \
      libegl1 libgl1 libgl1-mesa-dri libegl-mesa0 libglx-mesa0 libgbm1 \
      libice6 libsm6 libx11-6 libx11-xcb1 libxcomposite1 libxdamage1 libxext6 \
      libxfixes3 libxrandr2 libxcursor1 libxkbcommon0 libxkbcommon-x11-0 \
      libxcb1 libxcb-keysyms1 libxcb-shm0 libxcb-xfixes0 libxcb-icccm4 \
      libxcb-image0 libxcb-randr0 libxcb-render-util0 libxcb-xkb1 \
      libxcb-shape0 libxcb-cursor0 \
      libasound2t64 libpulse0 libjack-jackd2-0 \
      libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 \
      libatomic1 libcairo2 libcups2t64 libdbus-1-3 libexpat1 libfontconfig1 \
      libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libstdc++6 libudev1 zlib1g \
 && sed -i 's/^# *zh_CN.UTF-8 UTF-8/zh_CN.UTF-8 UTF-8/' /etc/locale.gen \
 && locale-gen \
 && rm -rf /var/lib/apt/lists/*

# WeChat: only the bytes pinned in vendor/SHA256SUMS; any other file fails the build.
COPY vendor/${WECHAT_DEB} vendor/SHA256SUMS /tmp/wechat/
RUN cd /tmp/wechat \
 && grep -v '^#' SHA256SUMS | sha256sum -c - \
 && apt-get update \
 && apt-get install -y --no-install-recommends "./${WECHAT_DEB}" \
 && rm -rf /tmp/wechat /var/lib/apt/lists/*

# wxscreen's Python packages, every wheel checked against requirements.lock.
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
COPY requirements.lock /tmp/wxscreen/requirements.lock
RUN python3 -m venv /opt/wxscreen-venv \
 && /opt/wxscreen-venv/bin/pip install --no-cache-dir --disable-pip-version-check --require-hashes \
      --only-binary=:all: --index-url "$PIP_INDEX_URL" -r /tmp/wxscreen/requirements.lock \
 && rm -rf /tmp/wxscreen

# User wx = companion's numbers. The base image's `ubuntu` user holds 1000; it goes first.
RUN test -n "$WX_UID" && test -n "$WX_GID" && test "$WX_UID" -gt 0 && test "$WX_GID" -gt 0 \
 && (userdel -r ubuntu 2>/dev/null || true) \
 && (getent group "$WX_GID" >/dev/null || groupadd -g "$WX_GID" wx) \
 && useradd -m -u "$WX_UID" -g "$WX_GID" -s /bin/bash wx

COPY --from=screen . /opt/wxscreen/
COPY entrypoint.sh /usr/local/bin/wx-entrypoint
COPY wx-vnc /usr/local/bin/wx-vnc
COPY wx-netcheck /usr/local/bin/wx-netcheck
COPY wxscreen.json /etc/wxscreen.json
# WeChat opens a web page through this; it only writes the address down (the .desktop file: for a program that asks GIO
# for the default browser instead).
COPY xdg-open /usr/bin/xdg-open
COPY wx-link.desktop /usr/share/applications/wx-link.desktop
RUN find /opt/wxscreen -name __pycache__ -prune -exec rm -rf {} + \
 && chmod -R a+rX,go-w /opt/wxscreen /etc/wxscreen.json \
 && chmod 0755 /usr/local/bin/wx-entrypoint /usr/local/bin/wx-vnc /usr/local/bin/wx-netcheck /usr/bin/xdg-open \
 && chmod 0644 /usr/share/applications/wx-link.desktop \
 && printf '[Default Applications]\nx-scheme-handler/http=wx-link.desktop\nx-scheme-handler/https=wx-link.desktop\n' >/usr/share/applications/mimeapps.list

ENV WX_UID=${WX_UID} WX_GID=${WX_GID} HOME=/home/wx
USER ${WX_UID}:${WX_GID}
ENTRYPOINT ["/usr/local/bin/wx-entrypoint"]
