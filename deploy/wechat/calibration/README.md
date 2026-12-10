# wxscreen 真机校准（上线计划第 2 步）

只在 home-agent-dev（agent 账号、rootless daemon、PoC 容器 `wechat-poc`）上做，不碰生产、不碰 rootful daemon（NapCat 在那边）。
本目录的文件都只用于校准，不是生产驱动的定义。

| 文件 | 作用 |
|---|---|
| `Dockerfile` | 在 PoC 镜像上加 `python3-venv`、wxscreen 的 Python 依赖（`../requirements.lock`，逐个 sha256 校验）和 `/opt/wxscreen` |
| `compose.override.yaml` | 叠在 PoC 的 `compose.yaml` 上：换镜像，加 socket 目录、HMAC 密钥、驱动配置三个挂载；不发布新端口 |
| `wxscreen.json` | 驱动配置：socket `/run/wxscreen-sock/driver.sock`，`ocr_engine: rapidocr`，只认 `Z01` |
| `probe.mjs` | 读状态、取事件（只出序号、账号码、类型、长度、置信度、“校准 N”的编号）、发固定的“校准 N”、汇总驱动日志 |

## 先告知主人

**重建 PoC 容器前先告诉主人**：换镜像要重新创建容器，微信会被重启，可能需要重新扫码（PoC 第 3 天的重启是否免扫，以 `~/wechat-poc/state/probe.log` 的结论为准）。主人同意、并且方便扫码时再做第 3 步。
向主人大号发测试消息（`probe.mjs send`）要主人在本会话批准一次（AGENTS.md 的测试消息规则；扩到微信是计划 Q5，按主人答复执行）。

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

通过线（沿用 PoC 计划 Q1/Q2）：错归属 0、误报 `sent` 0、自动重发 0。任一项不过：记录编号序列和计数，改 `calibration.py` 或驱动后重来；同一项两轮不过，停下报告主人。

置信度：消息气泡在驱动日志的 `evt:"event"` 行，标题、输入框回读、角标数字在 `evt:"ocr"` 行（`kind` 为 `title`、`input`、`badge`），都只有数字；`probe.mjs log` 按类分别给出 n、min、p10、p50、max 和低于 0.9、0.8 的条数（键名 `text`、`ocr.title`、`ocr.input`、`ocr.badge`）。

## 四、真实桥（清单通过后）

用 staging 留下的开发世界跑真实的桥：只在 home-agent-dev、agent 账号、`~/companion-staging` 这个数据根上，**绝不连生产**（生产的 socket 和配置都在 companion 的 0700 目录里，agent 本来也打不开）。

**执行前须主人确认**（隔离上的取舍，见本节末“会落到哪里”）：这一步会让主人大号发来的文字进入 agent 能读的开发世界，开发世界里的她也会真实回复到主人大号。

前提：
- 一次 staging（`node deploy/staging/run.mjs`）用带微信的 release 跑完并留在原地：`~/companion-staging/src/companion/current` 存在，`companion-staging-wechat.service`、`companion-staging-conversation-wechat.service` 都是 active。
- 开发世界的模型是假模型：`systemctl --user cat companion-staging-model.service | grep -c tools/fake-model.mjs` 输出 1。不是 1 就停（staging 没有模型 key，调不到真模型，回合会失败，测不出东西）。
- 第二节的 PoC 驱动在跑；从这里开始不再用 `probe.mjs events`（桥和探针会抢事件的确认序号）。

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)
S=~/companion-staging; B=$S/.local/share/companion-world-v1; N=$S/.local/opt/companion/bin/node; U=http://127.0.0.1:13082
H="authorization: Bearer $(cat $B/operator/console.token)"          # 开发世界自己的令牌，不是生产的
# 1. 假模型对“校准”只回一句固定的话（规则格式见 deploy/staging/fake-model.mjs 文件头）
printf '[{"match":"校准","reply":"收到"}]\n' > $S/scenario/model-script.json
# 2. 桥改连 PoC 驱动（文件保持 0600），重启桥
$N -e 'const fs=require("fs"),[f,p]=process.argv.slice(1),c=JSON.parse(fs.readFileSync(f));c.driverSocket=p;fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n",{mode:0o600})' \
  $B/operator/wechat-bridge.json $HOME/wechat-poc/wxscreen-sock/driver.sock
systemctl --user restart companion-staging-wechat.service
curl -sS -H "$H" $U/wechat                       # 期望 connected 与 loggedIn 为 true
# 3. 暂停 → 绑定主人备注码 → 恢复（只在测试的这几分钟不暂停）
rev() { curl -sS -H "$H" $U/world | $N -pe 'JSON.parse(require("fs").readFileSync(0)).revision'; }
curl -sS -H "$H" -H 'content-type: application/json' -d "{\"paused\":true,\"expectedRevision\":$(rev)}" $U/world/pause
curl -sS -H "$H" -H 'content-type: application/json' -d '{"ownerAccount":"Z01"}' $U/wechat
curl -sS -H "$H" -H 'content-type: application/json' -d "{\"paused\":false,\"expectedRevision\":$(rev)}" $U/world/pause
```

清单（通过线同第三节）：

| # | 项 | 主人配合 | 通过判定 |
|---|---|---|---|
| B1 | 一问一答 | 发 校准 40 | 大号收到一条“收到”；`journalctl --user -u companion-staging-wechat --since -5min` 无报错 |
| B2 | 连发合并 | 10 秒内发 校准 41–45 | 只回一条 |
| B3 | 桥重启 | 无 | `systemctl --user restart companion-staging-wechat.service` 后发 校准 46：回一条，之前的不重回 |
| B4 | 驱动重启 | 无 | 按第二节重启驱动后发 校准 47：回一条，之前的不重回 |
| B5 | 掉线不发 | 约定时间 | 驱动停着时发 校准 48：15 分钟内不回（`held`），驱动恢复后不补发 |

QQ 与微信的回合租约在这里测不了（开发世界没有真实的 QQ），以 staging WX3（假驱动）为准。

收尾（每次都做）：暂停开发世界（同第 3 步）；`printf '[]\n' > $S/scenario/model-script.json`；`driverSocket` 改回 `$B/wechat-runtime/socket/driver.sock` 并重启桥，或直接 `python3 -I $S/tools/staging-agent.py reset`（删掉整个开发世界，下次 staging 重建）。

会落到哪里（主人确认的就是这些）：
- 主人大号发来的文字（应当只有“校准 NN”）经 OCR 进开发世界的数据库、桥和执行器的会话，以及假模型的请求日志 `$S/scenario/model-requests.jsonl`，agent 账号可读；`staging-agent.py reset` 删掉整个开发世界。
- 开发世界恢复期间，她可能按开发世界的设置自己醒来、找主人说话；所以只在测试的几分钟恢复，其余时间保持暂停。
- 回复只会发到绑定的 `Z01`；驱动只认 `Z\d{2}` 备注码，其他人没有码。

## 五、收尾

- 汇报只写：通过/不过、编号序列、`probe.mjs log` 的数字。不贴驱动日志原文以外的任何东西，不导出截图。
- 生产上线前（计划第 5a 步）停掉 PoC 容器：`docker compose -f compose.yaml stop`（同一账号只能一个桌面端）。PoC 的数据卷和 `secrets/wxscreen.hmac` 留到主人决定删除；删除要主人确认。
