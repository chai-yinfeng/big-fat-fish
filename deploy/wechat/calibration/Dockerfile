# Calibration only (go-live plan step 2): the PoC image plus wxscreen and its OCR, for the PoC container on
# home-agent-dev (agent account, rootless daemon). Not the production driver image.
#
# Built from a `git archive` of one commit (see README.md here), with deploy/wechat as the context and the driver
# source as a named context:
#   docker build -f calibration/Dockerfile --build-context screen=../../capabilities/wechat/screen \
#     -t wechat-poc-wxscreen:<sha12> .
# apt keeps the PoC image's tuna sources; pip uses the tuna PyPI mirror (PIP_INDEX_URL) and checks every wheel
# against requirements.lock. No proxy is written into the image; if tuna is unreachable, see README.md.
ARG BASE=wechat-poc:4.1.13.29
FROM ${BASE}

# python3-venv: the PoC image has python3 but no ensurepip. libgomp1: OpenMP runtime for onnxruntime/opencv
# wheels (insurance; [unverified] whether the base image already has it).
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv libgomp1 \
 && rm -rf /var/lib/apt/lists/*

ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
COPY requirements.lock /tmp/wxscreen/requirements.lock
RUN python3 -m venv /opt/wxscreen-venv \
 && /opt/wxscreen-venv/bin/pip install --no-cache-dir --disable-pip-version-check --require-hashes \
      --only-binary=:all: --index-url "$PIP_INDEX_URL" -r /tmp/wxscreen/requirements.lock \
 && rm -rf /tmp/wxscreen

COPY --from=screen . /opt/wxscreen/
RUN find /opt/wxscreen -name __pycache__ -prune -exec rm -rf {} + \
 && chmod -R a+rX,go-w /opt/wxscreen
