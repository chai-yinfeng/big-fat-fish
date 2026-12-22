# wxscreen 在 PoC 容器上校准

**现在不要做**：同一个微信号只能一个桌面端在线，PoC 容器登录会把生产踢下线，生产再登录要小号的手机扫码。现在要看真机画面，用只读的截图工具
（[../README.md](../README.md)“真机截图”）。这里的步骤留给换微信版本这类要在另一个容器里完整走一遍收发的时候，并且小号手机在手边、生产容器停着。

只在 home-agent-dev（agent 账号、rootless daemon、PoC 容器 `wechat-poc`）上做，不碰生产、不碰 rootful daemon（NapCat 在那边）。
本目录的文件都只用于校准，不是生产驱动的定义。

| 文件 | 作用 |
|---|---|
| `Dockerfile` | 在 PoC 镜像上加 `python3-venv`、wxscreen 的 Python 依赖（`../requirements.lock`，逐个 sha256 校验）和 `/opt/wxscreen` |
| `compose.override.yaml` | 叠在 PoC 的 `compose.yaml` 上：换镜像，加 socket 目录、HMAC 密钥、驱动配置三个挂载；不发布新端口 |
| `wxscreen.json` | 驱动配置：socket `/run/wxscreen-sock/driver.sock`，`ocr_engine: rapidocr`，只认 `Z01` |
| `probe.mjs` | 读状态、取事件（只出序号、账号码、类型、长度、置信度、“校准 N”的编号）、发固定的“校准 N”、汇总驱动日志 |

## 先告知主人

**重建 PoC 容器前先告诉主人**：换镜像要重新创建容器，微信会被重启，可能需要重新扫码（PoC 两次启动都停在扫码页）。主人同意、并且方便扫码时再做第 3 步。
向主人大号发测试消息（`probe.mjs send`）要主人在本会话批准一次（AGENTS.md 的测试消息规则）。

## 一、准备（agent，无 sudo）

在 Mac 上把这一个提交的相关文件传过去（约 250 KB）：

```sh
SHA=$(git rev-parse --short=12 HEAD)
git archive "$SHA" deploy/wechat capabilities/wechat/screen capabilities/wechat/driver-client.js capabilities/wechat/package.json \
  | ssh home-agent-dev "install -d -m 0700 ~/wechat-poc/calib-$SHA && tar -x -C ~/wechat-poc/calib-$SHA"
```

在 home-agent-dev 上（以后所有 docker 命令都带 rootless 的 `DOCKER_HOST`，只按 `wechat-poc` 项目和名字操作，不用任何 prune）：

```sh
export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock SHA=<上面的 12 位>
install -d -m 0700 ~/wechat-poc/wxscreen-sock ~/wechat-poc/calib ~/wechat-poc/state/wxscreen
( umask 077; [ -s ~/wechat-poc/secrets/wxscreen.hmac ] || head -c 32 /dev/urandom > ~/wechat-poc/secrets/wxscreen.hmac )
install -m 0600 ~/wechat-poc/calib-$SHA/deploy/wechat/calibration/wxscreen.json ~/wechat-poc/calib/wxscreen.json
cd ~/wechat-poc/calib-$SHA/deploy/wechat
docker build -f calibration/Dockerfile --build-context screen=../../capabilities/wechat/screen -t wechat-poc-wxscreen:$SHA .
```

- apt 沿用 PoC 镜像里的 tuna 源，pip 走 tuna PyPI 镜像（`PIP_INDEX_URL`），通常直连就通。tuna 不通时按 PoC README 第二节第 2 步临时给构建开代理，
  构建完立刻关掉；代理地址不写进 Dockerfile、compose 或镜像。
- 期望：构建成功；`docker run --rm --entrypoint /opt/wxscreen-venv/bin/python wechat-poc-wxscreen:$SHA -I -c 'import numpy, rapidocr, onnxruntime; print("ok")'` 输出 `ok`。
  失败：`--require-hashes` 报哈希不符说明锁文件与镜像源不一致，不要去掉校验，回 Mac 重新生成 `requirements.lock`（文件头有命令）。

## 二、换镜像并启动驱动（主人同意后）

```sh
export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock WXSCREEN_TAG=$SHA
cd ~/wechat-poc/src
docker compose -f compose.yaml -f ~/wechat-poc/calib-$SHA/deploy/wechat/calibration/compose.override.yaml up -d
docker exec -d wechat-poc sh -c 'exec /opt/wxscreen-venv/bin/python -I /opt/wxscreen/main.py --config /etc/wxscreen.json 2>>/state/wxscreen/driver.log'
P="node $HOME/wechat-poc/calib-$SHA/deploy/wechat/calibration/probe.mjs"
$P state --socket ~/wechat-poc/wxscreen-sock/driver.sock
```

- wxscreen 以容器 root 运行：rootless 下它就是主机上的 agent，socket（0600）属 agent，只有 agent 能连；它能读 `wx` 的帧缓冲（PoC 加回的 `DAC_OVERRIDE`）。
- 期望 `state` 为 `LOGGED_IN`（要扫码时是 `QR_SHOWN`，主人按 PoC README 第三节扫码）。容器重启后桌面端停在“进入微信”页：在远程桌面点“进入微信”，再在手机上确认；驱动把这一页判为 `CONFIRM_ON_PHONE`。驱动日志 `~/wechat-poc/state/wxscreen/driver.log` 只有白名单字段（无正文），
  重启驱动：`docker exec wechat-poc pkill -f /opt/wxscreen/main.py`，再执行上面的 `docker exec -d`。
- 回到 PoC 原样：`docker compose -f compose.yaml up -d`（同样会重启微信，先告知主人）。

## 三、校准清单（只针对私聊）

先在小号（她的号）里，把主人大号的备注设为 `Z01` 或 `Z01 称呼`。语料一律是“校准 NN”开头（主人从手机发，或 agent 用 `probe.mjs send`），比对只看编号，不看其余文字。
每项记录：结果（过/不过）、`probe.mjs events` 的编号序列、`probe.mjs log` 的计数。改 `calibration.py` 后回 Mac 改代码、提交，再从第一节重新构建。

| # | 项 | 主人配合 | 通过判定 |
|---|---|---|---|
| 1 | 健康分类：二维码、确认、登录后、弹窗 | 扫码时看一眼 | `log` 的 `states` 依次出现 `QR_SHOWN`/`CONFIRM_ON_PHONE`/`LOGGED_IN`，登录后 10 分钟内不再跳 |
| 2 | 角标只计对方消息；停车在“文件传输助手”时来消息必出角标 | 发 校准 01–03 | `events` 依次出编号 1、2、3，账号 `Z01`，无 `gap` |
| 3 | 连发与翻页 | 30 秒内连发 校准 04–15（12 条） | 编号 4–15 各一次、不重不漏；`gap` 为 0（若有 gap，其后补报的编号仍不重复） |
| 4 | 两次 OCR 稳定 | 无（重启驱动一次） | 驱动重启后不重报已报过的编号，只有一条账号 `*` 的 `gap` |
| 5 | Ctrl+F 搜备注码打开会话、xclip 中文粘贴、输入框回读 | 无 | `send --number 16` 回 `sent`；主人手机上看到“校准 16”；`log` 的 `sends` 没有 `readback_mismatch` |
| 6 | 送达判定 | 对照手机 | 连发 `send` 17–21：每条 `sent` 的手机上都有，没有 `sent` 却实际发出的为 0（误报 sent = 0）；`unknown` 的不重发 |
| 7 | `[微笑]` 回读 | 对照手机 | `send --number 22 --smile` 回 `sent`，手机上是表情 |
| 8 | 时间分隔线、撤回 | 发 校准 23 后撤回 | 撤回出 `recall` 事件，不出编号 23 的第二次；分隔线不出事件 |
| 9 | 手机上用小号发话 | 主人用小号手机发 校准 24 给大号 | 出 `self_sent_elsewhere`（不带正文），不出编号 24 的 `text` |
| 10 | 断网标记（转圈/感叹号） | 约定时间，agent 断容器网络 1 分钟 | 断网时 `send --number 25` 回 `failed` 或 `unknown`，**不是** `sent`；恢复后状态回 `LOGGED_IN`，`unknown` 的不重发；手机核对 25 是否到达并记下 |
| 11 | 非文字 | 发一张图、一条语音 | 出 `image`、`voice` 事件，无正文 |
| 12 | 置信度分布 | 无 | `log` 的 `confidence.text`：记 n、min、p10、p50、below090；只记数字，不记文字、不存截图 |

断网（第 10 项）：`docker network disconnect` 对 rootless 的默认网络【未验证】是否可用；可用时
`docker network disconnect wechat-poc_default wechat-poc`，1 分钟后 `docker network connect wechat-poc_default wechat-poc`。不可用就请主人让小号手机断网 1 分钟代替，并记下用的哪种。

通过线：错归属 0、误报 `sent` 0、自动重发 0。任一项不过：记录编号序列和计数，改 `calibration.py` 或驱动后重来；同一项两轮不过，停下报告主人。

置信度：消息气泡在驱动日志的 `evt:"event"` 行，标题、输入框回读、角标数字在 `evt:"ocr"` 行（`kind` 为 `title`、`input`、`badge`），都只有数字；`probe.mjs log` 按类分别给出 n、min、p10、p50、max 和低于 0.9、0.8 的条数（键名 `text`、`ocr.title`、`ocr.input`、`ocr.badge`）。

## 四、收尾

- 汇报只写：通过/不过、编号序列、`probe.mjs log` 的数字。不贴驱动日志原文以外的任何东西，不导出截图。
- 停掉 PoC 容器：`docker compose -f compose.yaml stop`（同一账号只能一个桌面端），再让生产登录。PoC 的数据卷和 `secrets/wxscreen.hmac` 留到主人决定删除；删除要主人确认。
