# 生产运维

给查生产问题的 Agent 和操作生产主机的主人。部署命令见 [RELEASE.md](RELEASE.md)，微信容器见 [WECHAT_DRIVER.md](WECHAT_DRIVER.md)。

## 生产主机访问与远程命令

生产主机为 home-agent（Beelink SER8，x86_64，Ubuntu 24.04，经 Tailscale 的 SSH 别名
`home-agent`）。Mac 辅助脚本默认连它，可用环境变量 `COMPANION_HOST=<ssh 别名>` 覆盖。
旧的 arm64 VM（myvm）已退为旧环境、待退役，不再作为发布目标。该主机无法直连 huggingface.co，Docker Hub 只能经本机代理 127.0.0.1:7890。
语音安装在该主机上建议：`ops/install-speech.mjs --apply --models all --model-source modelscope
--proxy http://127.0.0.1:7890 --hf-endpoint https://hf-mirror.com --archive-dir <目录>`（GGUF 走
ModelScope 直连并校验固定 sha256；npm、git clone 走代理；小型模型卡走 hf-mirror）。该主机经代理下载
GitHub release 失败（SSL_ERROR_SYSCALL），sherpa Qwen3-ASR 压缩包须先在 Mac 上下载再拷到 `<目录>`，
安装器按 manifest 固定的 sha256 校验。已有安装补装长语音用的 Silero VAD（>30 秒的 ASR 需要它）：
`ops/install-speech.mjs --apply --models vad --model-source modelscope --proxy http://127.0.0.1:7890`
（只下载约 2.3MB 的固定 sha256 文件，并在 speech.json 补 `models.vad`、把旧默认 maxAudioSeconds 30 提到 120）。
看视频用的 yt-dlp 也是主人的一次性安装步骤：`ops/install-video.mjs --apply --index https://pypi.tuna.tsinghua.edu.cn/simple`
（固定版本和 wheel 的 sha256，装进私有运行时下独立的 venv `~/.local/opt/companion/video`，清华镜像直连即可，约 3 秒；不动任何服务）。
它打印 `operator/providers/video.json` 里与站点无关的部分，站点规则由主人补上后保存（0600）；没有这个文件时能力是关的。
该主机的 `/usr/bin/ffmpeg` 和 `/usr/bin/bwrap` 已具备（2026-11-19 在 agent 账号核对过；bwrap 里带网络的 yt-dlp 和断网的 ffmpeg 都能跑）。
详见 `capabilities/providers/video/README.md`。
按意思联想用的本地向量模型也是主人的一次性安装步骤（**装模型要主人批准**；没装时只按词联想）。
前提：`install-speech --models all` 已在 `~/.local/opt/companion/speech-node` 留下固定版本的 llama.cpp 源码和便携 CMake（本步只另编
`llama-server` 到 `llama.cpp/build-embed`，CPU、不带 web UI，不碰 TTS 的 build）：
```sh
# 以 companion 账号（约 26MB 的 GGUF，固定 sha256；编译约几分钟；写 operator/embed.json；不动任何服务）
sudo -u companion -H bash -c 'cd ~ && N=~/.local/opt/companion/bin/node R=~/src/companion/current/ops && $N $R/install-embed.mjs --plan --hf-endpoint https://hf-mirror.com'
sudo -u companion -H bash -c 'cd ~ && N=~/.local/opt/companion/bin/node R=~/src/companion/current/ops && $N $R/install-embed.mjs --apply --hf-endpoint https://hf-mirror.com'
# hf-mirror 不通时改走 huggingface.co 加代理：--hf-endpoint https://huggingface.co --proxy http://127.0.0.1:7890
sudo systemctl --user -M companion@ restart companion-content.service        # 内容服务起 llama-server 子进程
```
重启后不用再开什么：Authority 每秒补 16 条旧条目的向量（几千条几分钟内补完），新写入的条目随后就有；注入追踪里每条带 `semantic.state`
（`ok`/`timeout`/`unavailable`）和耗时。没装模型、模型没起来或超时时只按词联想，追踪里是 `unavailable` 或 `timeout`，别的都不受影响。
读 PDF、docx、xlsx、pptx 用的解析库也是主人的一次性安装步骤（没装时纯文本照样能读，其余如实说“没装”；内容服务和预检都不受影响）。
装进媒体运行时下独立的 `speech-node/file-reader`，不碰语音和看图的依赖；版本和完整性哈希由发行包里的 `package-lock.json` 固定，
约 38MB，不跑安装脚本，不装可选的原生包。重跑同样几行就是重装或升级：
```sh
sudo -u companion -H bash -c 'cd ~ && N=$(readlink -f ~/.local/opt/companion/bin/node) D=~/.local/opt/companion/speech-node/file-reader \
  && mkdir -p -m 700 $D && cp ~/src/companion/current/ops/file-reader/package.json ~/src/companion/current/ops/file-reader/package-lock.json $D/ \
  && cd $D && HTTPS_PROXY=http://127.0.0.1:7890 $N $(dirname $N)/../lib/node_modules/npm/bin/npm-cli.js ci --ignore-scripts --omit=optional --no-audit --no-fund && ls node_modules'
# 期望最后列出 pdfjs-dist、pend、sax、yauzl。不用重启：下一个文件就会用上。
```
`/usr/bin/bwrap` 在时读文件的子进程一律在沙盒里跑；日志每个文件一行 `file read: <代码> … sandbox=bwrap`，只有代码、大小和计数。
聊天里交办的活（[capabilities/providers/task/README.md](../capabilities/providers/task/README.md)）没有配置文件：有 `/usr/bin/bwrap` 就开着，没有就关着
（日志一行 `task: off (no bubblewrap)`）。沙箱里的 Python 库（pypdfium2 读扫描的 PDF、openpyxl、Pillow）是主人的一次性安装步骤；没装时能力照常，
只是 agent 知道没有这些库，扫描的 PDF 基本读不了。版本和哈希由发行包里的 `requirements.lock` 固定，只装现成的 wheel（Python 3.12、x86_64）。重跑同样几行就是重装或升级：
```sh
sudo -u companion -H bash -c 'cd ~ && D=~/.local/opt/companion/speech-node/task-tools && mkdir -p -m 700 $D \
  && HTTPS_PROXY=http://127.0.0.1:7890 python3 -m pip install --require-hashes --only-binary=:all: --no-deps --no-cache-dir --upgrade --target $D \
     -r ~/src/companion/current/ops/task-tools/requirements.lock && PYTHONPATH=$D python3 -c "import pypdfium2, openpyxl, PIL; print(\"ok\")"'
# 期望最后一行是 ok。不用重启：下一件活就会用上。代理不通时去掉 HTTPS_PROXY，加 --index-url https://pypi.tuna.tsinghua.edu.cn/simple
```
日志每件一行 `task: <代码> ms=… files=… calls=… looks=… uncached=… input=… output=… hurried=0|1`（接着做的那段多 `continued=1`，停下来问的代码是 `asked`），只有代码和数字；花费在控制台花费页的“交办的活”。
在等对方回答的活留在 `media-data/task-work/`，最多 7 天，自己会清，忘记时也一起删。退回到没有这项能力的版本后它不会被清，忘记也清不到；
不打算再升级时手工删（内容服务停着时）：`sudo rm -r ~companion/.local/share/companion-world-v1/media-data/task-work`。
`--models all` 默认以 Vulkan 编译 llama-tts（iGPU，需主机已装 glslc、libvulkan-dev、spirv-headers，缺少时报
`SPEECH_VULKAN_BUILD_DEPS` 且不下载任何东西；`--cpu-only` 编译旧的纯 CPU 版），重跑会在原 build 目录重新配置编译（-j2 约 3.5 分钟）。
运行时 `auto` 需要 content 服务进程在 render 组里（能读写 /dev/dri/renderD*）；companion 加入 render 组后须重启它的
user manager（`systemctl restart user@$(id -u companion).service`）才会生效，否则 TTS 回落 CPU，日志
`SPEECH_TTS_FALLBACK_CPU SPEECH_VULKAN_NO_DEVICE`。
安装后在控制台“音色”中登记参考录音。发布与安装工具按
`process.arch` / `uname -m` 在 arm64 与 x64 之间选择私有 Node、CMake、sherpa 原生包和
NapCat 平台。
home-agent 网络问题一律先走本机代理 `http://127.0.0.1:7890`（git/curl/pip/npm/Docker；PyPI 可用清华镜像），交给用户的联网命令须提示加代理，详见 AGENTS.md。代理工具在本仓库维护（含 status/update/diagnose 命令与回滚；节点域名依赖订阅自带的 DNS 规则），见 [deploy/home-agent-proxy/README.md](../deploy/home-agent-proxy/README.md)。

生产主机只用于生产。服务以专用用户 companion（uid 由主机分配，不固定；密码锁定、不可登录，
home 0700）运行，由 root 通过 `systemctl --user -M companion@ ...` 管理。人类和
Agent 都以 blackmagic 身份 SSH 登录：sudo 需要人类输入密码；home-agent 上它目前在 docker、lxd 组（等价 root），
交给 Agent 前须先隔离（staging 用的是另一个无 sudo 的 `agent` 账号，见 [STAGING.md](STAGING.md)）；blackmagic 属于 adm 组，不用 sudo 就能只读查看 companion 的日志和部署记录
（两个部署文件为 root:adm 0640，不含密钥；/var/lib/companion-deploy/state.json
仍只有 root 可读），查看命令见 [RELEASE.md](RELEASE.md)“发布与回退”第 3 步。

需要私有 token 的 Mac 辅助脚本（open-world、deploy/qq/open-login）都经
deploy/authority/companion-sudo.mjs 以 `ssh -t <生产主机> sudo -u companion` 读取，由用户
在终端输入 sudo 密码；Agent 不运行它们。

```sh
# 用户在 Mac 项目根执行；token 经 sudo -u companion 读取，会提示输入生产主机的 sudo 密码：
node deploy/authority/open-world.mjs
node deploy/authority/open-world.mjs --open-only
node deploy/qq/open-login.mjs        # NapCat WebUI 扫码登录（默认 home-agent）
```

失败时只输出错误码（如 FORWARD_PORT_OCCUPIED、SUDO_FAILED、TOKEN_READ_FAILED），
不输出 token；token 只交给系统浏览器，operator fragment 即时消费移除。关闭本机转发
不等于停止生产服务或退出 QQ。不要为更新此 GUI 另起 Vite 服务器。

远程命令尽量合并为一次调用，只返回有限长度的摘要。

## 生产主机布局

```text
产品：/home/companion/src/companion/current → authority-<版本>-<sha>
正式数据：/home/companion/.local/share/companion-world-v1
私有运行时：/home/companion/.local/opt/companion
用户单元：/home/companion/.config/systemd/user/companion-*
会话记录：/home/companion/.local/share/companion-world-v1/conversation-data/sessions（每会话一个 JSONL）
执行器：companion-conversation（UDS ipc/conversation/execute.sock，无 TCP 端口；以 companion 用户运行、无文件系统隔离，网络经 seccomp 只允许 Unix socket，模型只能用三个不访问文件系统的工具）
3082 独立世界控制台与 operator API
4173 房间页面（companion-room.service，只读 room 凭据；对外只经主人配置的 tailscale serve，见 room/README.md“部署”）
room 凭据：令牌 <数据根>/room-config/room.token，哈希 <数据根>/operator/room-credential.json（ops/prepare-room.mjs 生成，不在 authority.json 里）
人格卡待导入目录：/srv/companion-persona-inbox（开发者账号:companion 2750，Authority 沙箱内只读 /authority/persona-inbox；见 deploy/persona/README.md）
NapCat WebUI 6099 / OneBot WS 3001（RELEASE.md “发布与回退”第 3 步用 ss 看它们是否在监听）
微信驱动容器 companion-wechat-driver：运行目录 <数据根>/wechat-runtime，驱动 socket wechat-runtime/socket/driver.sock，登录窗口 127.0.0.1:6080（平时关，见 WECHAT_DRIVER.md）
```

主机入口均只监听回环；执行器、Authority、model-gateway 之间只走 Unix socket。运行中的世界状态
（暂停、revision、QQ 登录等）以控制台和 status JSON 为准，文档不记录快照。

## 控制台操作要点

- 模型：deepseek-flash / deepseek-v4-pro 可选，视觉固定 Flash。Key 只填 password 框，
  留空保留旧 Key；显式 probe 可能计费。
- QQ：扫码后只在暂停且已登录时绑定本人发送号（须与机器人号不同）。机器人的 QQ 好友都可以各自私聊
  （自动准入，最多 40 人，彼此记忆隔离）；不广播，也不自动加好友。
- 群聊：“渠道”页的“群聊（QQ）”卡片列出她的账号所在的每个群，逐个启用（主人必须也在群里、群不超过 100 人，不需要暂停世界）。
  启用只是让她开始听，不会往群里发任何东西；第一次往一个真实群里发消息之前仍要主人单独批准。停用后她立刻不再回话，
  群摘要也不再进任何人的私聊，数据保留。卡片底部填她在群里的别名（2–12 字，最多 8 个，不接受单字）。没有“退群”按钮。
- 语音识别在本地，但转写会进入 DeepSeek 对话，不是全本地对话。
- 花费：“花费”页（系统状态区）有能力用量，每种能力一行（聊天、后台整理、看图、表情识别、联网、语音合成、语音识别、
  主动开口、看视频、视频摘要、视频静帧），可展开看被拒原因和最近 7 天；每行只计数，没有每日次数上限（唯一的限制是每日花费上限）。
  每日花费上限在“概览”的“今日花费”卡片或折叠的“参数”面板里改。
- 音色：暂停后在“音色”中上传参考 WAV 登记（ID、名称、参考语言、使用范围），可设默认、试听、移除。
  使用范围只是记录（“内部”=家人朋友间使用，私聊和群聊都可用；“可公开”=可公开发布）；没有默认音色时语音请求改回文字。
- 暂停：冻结世界、拒绝新模型/记忆效果、取消在途请求；不补算停机期间、不补发消息。
  已交给供应商/平台的请求不可撤回，仍可能计费。恢复须用户明确操作。

## 长期运行的清理

生产主机上会随时间增长的内容及负责清理的人：

| 内容 | 位置 | 清理方式 |
| --- | --- | --- |
| 旧 release | /home/companion/src/companion/authority-*-<sha> | companion-deploy 自动保留最近 3 个及 current/previous；不符合 `authority-<版本>-<sha>` 命名的目录不归它管，不会自动删除 |
| 上传的发布包 | ~blackmagic/releases/*.tar.gz(.sha256) | 手动删除 |
| unit 快照与 Git 镜像 | /var/lib/companion-deploy/unit-snapshots/、mirror.git | 手动（root）；不要删掉 current/previous 对应的快照 |
| systemd 日志 | journald | `sudo journalctl --vacuum-size=…` / `--vacuum-time=…` |
| NapCat 镜像与容器日志 | docker（companion-world-qq） | 人类手动处理；companion-deploy 不碰。NapCat 上游与镜像已下架（2026-11），镜像只剩备份：不要 prune、重拉或重建这个容器和镜像 |
| 世界数据（聊天、记忆、媒体） | /home/companion/.local/share/companion-world-v1 | 从不自动删除；任何清理都须用户明确批准。例外：审计表里超过 365 天的行每晚自动分批删除（主人已批准） |
| 按次诊断导出 | /srv/companion-diag/<时间>-<标签> | 自动：导出工具每次运行先删 48 小时前的导出，systemd-tmpfiles 的 2 天规则兜底（见“生产问题的按次导出”） |

这里只是说明，除诊断导出目录外目前没有自动清理任务。

## 忘记之后的清理

三个服务都不停，各自在自己进程里清自己的文件，Authority 在清理任务上记
“各方确认表”（协议见 `authority/PROTOCOL.md`“Operator API and forgetting”）。主人在控制台的操作不变：暂停 → 预览 →
忘记 → 等清理完成 → 恢复。记忆页“刷新受控清理状态”现在会写出还没有确认的是谁（内容服务 / 渠道桥 qq / 会话执行器 qq）。
正常情况下内容服务立刻确认，执行器 15 秒内、QQ 桥在下一次轮询（生产 60 秒）内确认；全部确认前“恢复世界”会被拒绝。
某个服务没在运行时任务一直待清理，它起来后会自己补做，不需要别的操作。也可以直接看：

```sh
curl -sS -H "authorization: Bearer $TOKEN" http://127.0.0.1:3082/memory/cleanup/status   # 经控制台隧道，TOKEN 同控制台
```

回退兼容：
- `memory-worker.json` 的 `base`、`operatorTokenFile`、`operatorPort` 和 `entityId` 等属于“本版本不读、但留在文件里”
  （`capabilities/memory/config.js` 的 ROLLBACK）：`prepare-memory` 照旧写 `base` 和 `operatorTokenFile`；运行时静默忽略，预检不警告。
- 回退再升级时，仍待清理的任务由正在运行的那个版本的三个服务按上面的流程接着做（参与方每次从任务本身算出）。
- staging 的升级 → 回退 → 再升级覆盖回退和再升级：升级后和再升级后各重放一遍 F1、F2（见 [STAGING.md](STAGING.md) 的场景表）；另有三步把一个待清理任务
  带过回退再前滚——`forget-pending-before-rollback`（新版本下忘记一条受影响的他人会话只在 QQ 上的记忆——每次忘记都会一起退役她自己在各渠道的会话
  `<渠道>:self`，这些不算；她在微信上醒过（WX6）时也包括 `wechat:self`——先停掉任务涉及的每个渠道的桥，内容服务和执行器确认，
  任务只差这些桥（`bridge:qq`，以及有微信时的 `bridge:wechat`），世界保持暂停）、`forget-pending-under-from`（回退时启动的 from 版本各桥自己确认（from 没有微信时它不算微信的参与方，只看 QQ 桥），任务由各方关闭、不再有待清理，
  世界仍暂停）、`forget-closes-after-roll-forward`（再升级后新版本的服务确认剩下的部分，任务由各方关闭，世界恢复）。

离线兜底（某个服务起不来、任务一直待清理时，主人手动；**未在生产主机上演练过**）：世界保持暂停，停掉三个服务，
以 companion 身份对每个待清理任务跑一次 `ops/purge-execution.mjs`，再向 operator API 确认，最后启动服务：

```sh
sudo systemctl --user -M companion@ stop companion-qq.service companion-conversation.service companion-content.service
sudo -u companion -H bash -c 'export XDG_RUNTIME_DIR=/run/user/$(id -u); cd ~ && B=~/.local/share/companion-world-v1 && N=~/.local/opt/companion/bin/node && T=$(cat $B/operator/console.token) && A="authorization: Bearer $T" && U=http://127.0.0.1:3082 \
  && curl -sS -H "$A" $U/memory/cleanup/pending | $N -e "const jobs=JSON.parse(require(\"fs\").readFileSync(0)).value; jobs.forEach((job,i)=>require(\"fs\").writeFileSync(process.env.HOME+\"/cleanup-plan-\"+i+\".json\",JSON.stringify(job),{mode:0o600})); console.log(jobs.length+\" job(s)\")" \
  && for P in ~/cleanup-plan-*.json; do $N ~/src/companion/current/ops/purge-execution.mjs --base $B --plan $P \
     && curl -sS -H "$A" -H "content-type: application/json" -d "$($N -e "const j=JSON.parse(require(\"fs\").readFileSync(process.argv[1]));console.log(JSON.stringify({id:j.id,memoryEpoch:j.memoryEpoch,report:{sdkPurged:true,localSourcesPurged:true,platform:\"outside-control\"}}))" $P)" $U/memory/cleanup/complete && rm $P; done'
sudo systemctl --user -M companion@ start companion-content.service companion-conversation.service companion-qq.service
```

每个任务 purge 打印一行报告（各类删除数量），确认返回 `"status":"complete"`；`/memory/cleanup/status` 里该任务
`completedBy` 为 `operator`。之后再在控制台恢复世界。

## 生产问题的按次导出

Agent 的 `agent` 账号读不到 companion 数据目录（有意的隔离）。定位生产问题需要当时的聊天内容或状态时，
由主人在主机上跑一次 `ops/diag-export.mjs`，把**一个人、一段时间**导出到 agent 可读的 `/srv/companion-diag`；
主人跑这条命令就是这一次的显式允许。工具随发行包发布，格式由正在运行的那个版本定义；它全程只读：数据库按
`ops/preflight.mjs` 的方式以 `immutable=1` 无锁只读打开，数据目录里任何文件都不写。写权限、单元和部署流程都不变。

什么时候用：日志（`journalctl _UID=$(id -u companion)`、部署日志）看不出原因，需要看某段对话里发生了什么
（她为什么没回、回了什么、发出去没有、为什么没记住、当天花费状态）。只看状态流转时加 `--no-text`。

一次性准备（主人，自己的账号；需要 sudo，联网不需要）：

```sh
echo 'd /srv/companion-diag 2750 companion agent 2d' | sudo tee /etc/tmpfiles.d/companion-diag.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/companion-diag.conf
ls -ld /srv/companion-diag    # drwxr-s--- companion agent
```

含义：companion 可写，`agent` 组只读，setgid 让每次导出的目录和文件都归 `agent` 组；`2d` 让
`systemd-tmpfiles-clean.timer`（每天一次）清掉超过 2 天的内容。tmpfiles 按 atime/mtime 中最新的那个算年龄，
agent 读过的文件会从读的时候重新算 2 天，所以以工具自己的清理为准：每次运行先删 48 小时前的导出（只删它自己
命名的 `<UTC 时间>-<标签>` 目录）。

用法（主人已登录在主机上时，直接在主机上跑）：

```sh
# 1. 先列出来再选：每段对话的渠道、人（与控制台“人”页同一个标签，主人显示 owner）、会话标签 s-xxxxxx、
#    最近活动（北京时间）、最近 24 小时 / 7 天的消息条数。不输出任何正文，不写文件。
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/diag-export.mjs --list'
# 2. 导出一段对话（默认最近 2 小时）；或 --person p-xxxxxx / --person owner 导出这个人的所有私聊
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/diag-export.mjs --stream s-xxxxxx --since "2026-12-04 14:00" --until "2026-12-04 16:00"'
# 只要状态流转、不要正文：
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/diag-export.mjs --person owner --no-text'
```

备选：从 Mac 上跑，同样三条外面包一层 `ssh -t home-agent "…"`（里面的双引号要转义）：

```sh
ssh -t home-agent "sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/diag-export.mjs --list'"
ssh -t home-agent "sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/diag-export.mjs --stream s-xxxxxx --since \"2026-12-04 14:00\" --until \"2026-12-04 16:00\"'"
ssh -t home-agent "sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/diag-export.mjs --person owner --no-text'"
```

时间写北京时间（`2026-12-04 14:00`、`14:00` 表示今天）或带时区的 ISO（`2026-12-04T06:00:00Z`）；窗口最长 72 小时，
更宽要加 `--wide`。群聊只能用 `--stream` 指名一个已启用的群导出，`--person` 从不带群。结束时只打印导出了什么、
多少行、目录在哪、多久被清掉，不打印正文；然后告诉 Agent “为某某问题导出好了”和目录名。

导出目录里有什么：

| 文件 | 内容 |
| --- | --- |
| `manifest.json` | 发行版本与提交、导出时间、参数、涉及的会话（标签、渠道、人、记忆代次）、库的 schema 迁移账本与级别、每个文件的行数/字节/sha256、缺失来源的说明 |
| `observations.jsonl` | Authority 里窗口内的原话记录：时间、角色、eventId、正文（`--no-text` 时为长度+哈希）、origin（`attachment`、`screen-ocr` 等，机器转写/识别的标记）；群里的发言人只给群内标签 `m-xxxxxx`；QQ 戳一戳的 eventId 里的账号号码换成 `acct-xxxxxxxx`（同一次导出里同号同标记，盐每次随机、不写进导出；`dispatch.json`、`memory.json` 里的 eventId 同样处理） |
| `sessions.jsonl` | 该会话当前记忆代次的执行会话文件里窗口内的回合（发给模型的消息，含附注；图片数据只留长度和哈希） |
| `dispatch.json` | 渠道桥分发记录里属于这些消息的条目（状态、回执 id、记忆代次；微信另含发送记录），以及与这段对话有关的小状态（当天每日花费上限提醒、旧版本留下的个人份额提醒、群回合计数） |
| `memory.json` | 窗口内这些消息上的提案（类型、状态、被拒原因码）和这个人的记忆条目元数据（集合、类型、状态、时间、来源 eventId），不含内容 |
| `gateway.json` | 网关当天的花费状态（每人的花费标签只给个数）、用量账本、视觉/联网计数，不含内容 |

不导出：密钥、令牌、token 哈希、`spend.tagKey`、凭据和配置文件本身、参考录音、图片原始数据、别的人的任何内容、
未启用或未指名的群。导出前对状态类内容（分发、记忆元数据、网关、manifest）做一次密钥形态筛查（`sk-…`、PEM、
`Bearer …`、64 位十六进制、43 字符 base64url、名字像 token/secret/key 的字段），命中就整体中止
（`DIAG ERROR DIAG_SECRET_SHAPE <文件:字段路径>`，不打印值），什么都不写。输出目录不存在或不可写时报
`DIAG_OUT_UNAVAILABLE` 并打印上面的准备命令，工具不会尝试提权。

能定位到的：`--list` 由同一版本的代码从库里现算，标签与控制台一致，主人按“谁、最近什么时候说过话、最近多少条”
就能对上。定位不到的：她自己的会话（醒来，`person:self`）不在列表里；忘记过的原话不导出；记忆代次变过（被忘记过）
时只导出当前代次的会话文件；会话文件过 8 MB 会压成最近约 1 MB 的回合，更早的回合只剩 Authority 里的原话；桥里不带消息的记录（她主动发起的回合、群心跳）对不上某条消息就不导出；网关只有“当天”的
账本，窗口跨天时前一天的明细只在控制台花费页的历史里。

Agent 的规则见 AGENTS.md Permissions：只在主人说明“为某个问题导出好了”之后读，诊断完不在本机留副本。

不导出桥的待处理暂存（`*-data/dispatch.pending.json`：还没回复的消息的原始事件，含正文，回合结束即删；`wechat-data/dispatch.night.json`：
她睡着时收到的卡片、引用和图片描述，早上那一轮结束即删，最长 36 小时）。

## 语气数字（tone-metrics）

`ops/tone-metrics.mjs` 随发行包发布，只读 Authority 库（`immutable=1`，同 `ops/preflight.mjs`），只输出数字：
每段对话（随机盐哈希出的 6 位标签、渠道、私聊/群）和总体的她每回合字数（中位数、P90）、每回合条数、以问号/句号结尾的占比、带括号旁白和口头禅的回合占比、对方每回合字数中位数；
不输出任何正文、账号、会话 id 或名字，不写文件。主人在主机上跑（`--days` 只看最近几天；`--salt` 给定时
两次运行的标签相同，可对比前后）：

```sh
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/tone-metrics.mjs ~/.local/share/companion-world-v1/authority-data/authority.sqlite --days 7'
```

备选：从 Mac 上跑，同样外面包一层 `ssh -t home-agent "…"`。输出是 JSON，可以整段贴给 Agent。

## 旧数据预览（old-data-preview）

`ops/old-data-preview.mjs` 随发行包发布，**只读、只数数**：列出旧版本留下的数据（旧格式日记、醒来日志旧记录、旧 metadata 键、`initiative.oldFuses`（已存的三个旧保险字段）、网关旧文件、演示任务记录等）的数量和时间，
不输出内容，不写任何文件，不改表结构、不迁移、不删除。主人以 companion 账号手动运行（可加 `--json`）：

```sh
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/old-data-preview.mjs'
```
