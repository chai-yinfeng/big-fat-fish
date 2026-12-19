# 单 Agent 开发、同步与回退

## 开始与交接

```sh
git status --short
git log -3 --oneline
```

一次只让一个 Agent 写一个工作树。切换前把已完成的修改检查后本地提交，说明未完成项。
公开远端不包含 notes、录音、状态或模型；不要用 push --all/--mirror，推送须经用户授权。

首次 clone 后启用本地检查 `git config --local core.hooksPath .githooks`。pre-commit
只检查暂存文件中的可疑凭据、私有素材和大文件，不跑测试，也不替代推送前的人工确认。

## 依赖与定向检查

Node ≥24；前端使用 console 内的 pnpm 锁文件，对话执行器使用 capabilities/conversation
内的 npm 锁文件（固定 @earendil-works/pi-agent-core、pi-ai 1.5.0 与 esbuild 0.25.11）。
Mac 与 Linux 的原生依赖不能直接互拷。依赖只装在开发 checkout，不修改全局 npm 配置或生产运行时；
release 中执行器是 esbuild 打包的单文件，不含 node_modules：

```sh
pnpm --dir console install --frozen-lockfile --ignore-workspace --ignore-scripts
npm --prefix capabilities/conversation ci --ignore-scripts
node --run test:authority
node --run test:conversation
node --run test:qq
node --run test:speech
node --run test:media
node --run test:memory
node --run test:console
```

仅选择受影响的模块；迁移、发布或跨层改动再跑 node --run test。
UI 可单独 node --run build:console（输出 console/dist；没有 dev/watch/HMR）。
开发服务使用独立配置/数据根，不把复制到正式 release 当热更新。

## 测试发送与版本记录

- 向用户本人已绑定的 QQ 发测试消息/语音：用户在一个会话中批准一次即覆盖该会话后续
  的测试发送，不必逐条授权或另写私有记录。发给其他人或群仍需逐次单独授权。
- 每个版本只在根目录 CHANGELOG.md 写简短条目（改了什么、真实验证了什么、什么未验证），
  不再写长篇实机验收笔记。汇报只说真实运行过的内容，未验证的明确列出。

## 开发只在 Mac

开发、测试和构建只在 Mac 本机 checkout 进行；生产主机只运行正式服务，不在生产主机上
改源码。代码只通过下面的发布流程到达生产主机，不用 rsync、git pull 或手工复制。开发 QQ
用测试发送口/独立账号，不能和正式桥重复回应。

## 生产主机访问与远程命令

生产主机为 home-agent（Beelink SER8，x86_64，Ubuntu 24.04，经 Tailscale 的 SSH 别名
`home-agent`）。Mac 辅助脚本默认连它，可用环境变量 `COMPANION_HOST=<ssh 别名>` 覆盖。
旧的 arm64 VM（myvm）已退为旧环境、待退役，不再作为发布目标。home-agent 上全新初始化
世界，不安装 DSH；该主机无法直连 huggingface.co，Docker Hub 只能经本机代理 127.0.0.1:7890。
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
按意思联想（记忆改造第 5 步）用的本地向量模型也是主人的一次性安装步骤（**装模型要主人批准**；装完默认仍关，开关另开）。
前提：`install-speech --models all` 已在 `~/.local/opt/companion/speech-node` 留下固定版本的 llama.cpp 源码和便携 CMake（本步只另编
`llama-server` 到 `llama.cpp/build-embed`，CPU、不带 web UI，不碰 TTS 的 build）：
```sh
# 以 companion 账号（约 26MB 的 GGUF，固定 sha256；编译约几分钟；写 operator/embed.json；不动任何服务）
sudo -u companion -H bash -c 'cd ~ && N=~/.local/opt/companion/bin/node R=~/src/companion/current/ops && $N $R/install-embed.mjs --plan --hf-endpoint https://hf-mirror.com'
sudo -u companion -H bash -c 'cd ~ && N=~/.local/opt/companion/bin/node R=~/src/companion/current/ops && $N $R/install-embed.mjs --apply --hf-endpoint https://hf-mirror.com'
# hf-mirror 不通时改走 huggingface.co 加代理：--hf-endpoint https://huggingface.co --proxy http://127.0.0.1:7890
sudo systemctl --user -M companion@ restart companion-content.service        # 内容服务起 llama-server 子进程
# 打开开关（operator socket + 控制台凭据）
sudo -u companion -H bash -c 'B=~/.local/share/companion-world-v1 && curl -s --unix-socket $B/ipc/operator/operator.sock -H "authorization: Bearer $(cat $B/operator/console.token)" -H "content-type: application/json" -d "{\"semanticRecall\":true}" http://operator/memory/settings'
```
打开后 Authority 每秒补 16 条旧条目的向量（几千条几分钟内补完），新写入的条目随后就有；注入追踪里每条带 `semantic.state`
（`ok`/`timeout`/`unavailable`）和耗时。关掉：同一条命令传 `false`，立即回到只按词联想（向量留着，无害）。迁移 4 `memory-vectors`
只建一张空表（先备份，加性，旧版本可直接回退）。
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
交给 Agent 前须先隔离（staging 用的是另一个无 sudo 的 `agent` 账号，见下文）；blackmagic 属于 adm 组，不用 sudo 就能只读查看 companion 的日志和部署记录
（两个部署文件为 root:adm 0640，不含密钥；/var/lib/companion-deploy/state.json
仍只有 root 可读），查看命令见“发布与回退”第 3 步。

需要私有 token 的 Mac 辅助脚本（open-world、deploy/qq/open-login、
verify-standalone-console、verify-console-browser、verify-dialogue）都经
deploy/authority/companion-sudo.mjs 以 `ssh -t <生产主机> sudo -u companion` 读取，由用户
在终端输入 sudo 密码；Agent 不运行它们。verify-live 只能在生产主机上以 companion 身份
运行，且对正式世界只允许 status。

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
NapCat WebUI 6099 / OneBot WS 3001（部署后核查第 3 步用 ss 看它们是否在监听）
微信驱动容器 companion-wechat-driver：运行目录 <数据根>/wechat-runtime，驱动 socket wechat-runtime/socket/driver.sock，登录窗口 127.0.0.1:6080（平时关，见下文“微信驱动”）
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
| 世界数据（聊天、记忆、媒体） | /home/companion/.local/share/companion-world-v1 | 从不自动删除；任何清理都须用户明确批准 |
| 按次诊断导出 | /srv/companion-diag/<时间>-<标签> | 自动：导出工具每次运行先删 48 小时前的导出，systemd-tmpfiles 的 2 天规则兜底（见下节） |

这里只是说明，除诊断导出目录外目前没有自动清理任务。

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

不导出桥的待处理暂存（`*-data/dispatch.pending.json`：还没回复的消息的原始事件，含正文，回合结束即删）。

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

## Staging 与部署预检（交付部署命令前必做）

单元测试曾全部通过、上线却坏（旧 speech.json schema 被新代码拒绝；memory-worker.json
指向被保留策略删掉的 release）。因此 Agent 在把生产部署命令交给用户之前必须：

1. 在 Mac 上构建目标包：`node deploy/authority/stage-release.mjs --no-upload`
   （分支上的提交加 `--allow-unpublished`；只用于 staging，生产会拒绝）。
2. 跑 staging：`node deploy/staging/run.mjs --reset`（只清空）后
   `node deploy/staging/run.mjs`，或一次 `node deploy/staging/run.mjs --reset --to <包>`。
   `--from` 默认是生产当前 release（读 home-agent 上的 status JSON，包取自
   `.build/releases/`），`--to` 默认是 HEAD 的包。结果须为 `STAGING PASSED`，汇报时附上摘要。

staging 以 home-agent 上无 sudo 的 `agent` 账号（`ssh home-agent-dev`，已开 linger）运行，
直接调用 companion-deploy 本身的 deploy/预检/单元/健康检查/保留代码：全新安装 from 包 →
用该包的 bootstrap、prepare-memory、prepare-content、QQ prepare 初始化（无模型 Key、
不登录 QQ）→ start → disable 全部单元（模拟旧版 companion-deploy 留下的未 enable 状态）→
升级到 to 包（预检、切换、健康检查、enable）→ 房间（`room-unprepared`：页面 200、`/state` 503；`room-prepare`：to 包的
`ops/prepare-room.mjs` 写出两个 0600 文件且不动 `authority.json`；`room-restart`；`room-upgraded`：页面与 `/state` 200，
room 凭据在 Authority socket 上 `GET /v1/room` 200、其余路由和写入 403，别的凭据读 `/v1/room` 403，operator socket 不认它，
只监听 127.0.0.1:14173）→ 微信（`wechat-unprepared`：两个微信单元 active 且空转、没有配置、operator `GET /wechat` 被拒；`wechat-prepare`：
to 包的 `ops/prepare-wechat.mjs` 跑两次，文件 0600、`authority.json` 里只有一个 wechat 凭据和沙箱内的控制 socket 路径，再把回放用的短等待写进
`wechat-bridge.json`；to 包的 `ops/isolation/launch.py` 没有挂 `ipc/wechat-control` 时跳过准备，WX 场景随之跳过；`wechat-prepared`：重启后 `GET /wechat` 有应答） → 工作区（`workspace-prepare`：to 包的 `ops/prepare-conversation.mjs` 跑两次，`workspace` 目录 0700、`workspace.json` 0600 指向它；WK1 场景用它）→ 冒烟与场景回放（让新版本先用过这个数据根）→
记下额度账本当天各行（`ledger-before-rollback`；回退后再记下旧包声明了哪些行 `ledger-rows-of-from`，旧包不认识的行不参与 Q3 比较并在结果里点名）→ 迁移演练（见「数据库迁移」）→ `companion-deploy rollback` 回到 from 包并冒烟（旧版本在新版本用过的
数据根上健康启动、能读能写；`room-after-rollback`：from 包没有房间时，房间单元已删除、14173 无监听、room 凭据的两个文件仍在而旧 Authority 照常健康；`wechat-after-rollback`：from 包没有微信时两个微信单元已删除、微信配置仍在、旧 Authority 健康）→ 再 rollback 一次回到 to 包（`room-after-roll-forward`：房间用原来的凭据恢复；`wechat-after-roll-forward`）→ `Q3 ledger-survives-rollback`（账本当天的数字一项不少；跨了北京时间零点则要求那一天成为历史里的一行）→ 删除 from 包 → 重启全部单元 →
manager 重启代理（确认均已 enable，停掉全部单元但不 disable，daemon-reload 后确认
default.target 的依赖树覆盖全部单元，再 `systemctl --user start default.target sockets.target`
并做健康检查；已激活的 sockets.target 不会因 start default.target 被重新拉起，故单独启动）→ operator API 冒烟（/world、/runtime、/qq、/memory、人格预览与保存、对话执行器鉴权）→
房间再查一次（`room`）→ 场景回放（见下）→ 确认生产端口没有 staging 监听。全部位于 `~/companion-staging`（作为服务的 HOME），单元
改名为 `companion-staging-*`，operator 端口 13082，房间端口 14173；memory、qq 单元限制为 Unix socket，
旧 release 里写死的 3082/3001 连不到生产。`--reset` 只删除这个目录、staging 单元及其 enable 链接。
staging 不校验提交是否在 origin main（生产 companion-deploy 仍校验），不跑真实模型对话。

场景回放（`scenarios-upgraded` 与最后的 `scenarios` 两次，只对 to 包运行；摘要里的 `SCENARIOS` 行取最后一次）验证「谁发了什么 → 谁收到了什么回复」，
不登录 QQ、不用模型 Key：`fake-onebot.mjs` 在 13001 上冒充 NapCat（校验 access_token，记录
send_private_msg），`fake-model.mjs` 启动 release 里真实的 model-gateway（计费、三档、暂停检查不变），
只把上游换成按脚本应答的假 DeepSeek；这一步把 staging 的 model 单元改为经它启动，并放开 qq 单元到
回环地址的连接（先确认 qq-bridge.json 的 onebotPort 是 13001）。两者只是上传到
`~/companion-staging/tools/` 的 staging 工具，不进 release，生产网关没有可配置的上游。运行器
（`scenarios.mjs`）暂停世界、经 operator `/qq` 绑定主人、写入假 Key、恢复世界，然后按
`deploy/staging/scenarios.json` 注入私聊并断言：假 OneBot 收到的发送记录、operator 的
`/memory`、`/people`、`/conversations`、`/spend`，以及假模型收到的整个请求体（`expectPrompt`：
system、记忆中枢附注、用户原文、历史与工具结果全部在内；加 `"in": "context"` 时只看本回合的记忆中枢附注，
即 Authority 为这一回合检索到的内容；加 `"in": "system"` 时只看 system 消息，即固定说明、人格和对话人的常驻档案）。结束后世界保持暂停。

一次回放分段跑（场景的 `segment` 字段，不写是 1）：现有场景大多在第 1 段，SR2、SR5、SR6、PT1、OV1、OV2、WX6、SR7 在第 2 段，CT1 单独在第 3 段，CT2 单独在第 4 段。原因是一次回放就会用完当天全实体的
24 个维护批次（后台整理、日记、夜间自省共用），排在后面的自省场景拿不到批次。每段开始前 staging agent 做和每次回放开始前一样的完整重置
（`reset_replay`：停掉所有单元和假 OneBot、假渠道；清当日花费与账本、整合游标与批次、日记和自省的位置标记、她的自有条目和主人对
self 文档的锁、私下时间状态、后台任务、表情和视频缓存、桥里当天的群回合；再全部启动）。生产的批次计数和 Authority 的计数语义不变。
所以后面一段的场景不能依赖前面一段留下的自有条目、心情或批次（WX6 要一个没有被 W5 碰上保险的当天，CT1、CT2 各要前一段用剩之外的当天批次）；记忆、摘要、人和会话不在重置之列，跨段保留。回放之后的账本只剩最后一段（现在是第 4 段）的用量（生命周期后面 Q3 账本跨回退的核对用的是它）。
摘要的 `SCENARIOS` 行把各段合成一行。

现有场景（每个场景的标题和断言以 `deploy/staging/scenarios.json` 为准，这里只列分组和回放装置上的要点）：

| 组 | 场景 | 测什么 |
| --- | --- | --- |
| S | S1–S3 | 两个好友的记忆互不可见；非好友静默且不准入；每日花费上限到顶后所有人静默、主人只收到一次提醒 |
| M | M1–M10、M12、M13 | 注入追踪与实际附注一致、记忆页筛选翻页、提示前缀稳定、成批裁剪、常驻档案、改人格后裁剪、不重复注入、超长历史仍回复；后台整理（摘要与后台事实、摘要在本人下一轮附注里读回一次且别人问不出、引文不逐字仍入库、当天上限挡住整合、忘记一句原话的派生级联） |
| H | H1–H4 | 长回复拆条、附注里是北京时间、被拒的提案告诉模型怎么改、换算后的日期当场入库 |
| Q、P | Q1、Q2、P1 | 额度账本每个出口都记一行且与 `/spend` 对得上、被拒记原因；供应商适配骨架（假供应商 `mock`，提交—轮询—取回） |
| R | R1–R6 | 她先开口：只到主人、到当天上限不调模型、回执丢失不重发、暂停时当场作废、`<不说>` 不发送、没有安静时段（什么时候都照发） |
| V | V1、V2 | 看视频：主人发链接 → 她用 `companion_activity` 去看并当场回一句 → 做完在主人的会话里说一句，笔记带“机器整理、不可信外部内容”标注；同一链接再发走缓存、不再登记任务；好友在自己的私聊里分享同样去看、做完只告诉这位好友；名单外站点、已删除的视频各自被拒 |
| K | K1、K2、K4–K13 | 小表情（多个也照常回复；发送默认关闭时 `[微笑]` 原样当文字，她先开口时也一样）；表情包按哈希只看一次、商城表情用名字、表情识别单独计数；她的表情库（主人“收下这个”、`[表情:词]` 单独一条发送、匹配不到只发文字；下一回合的请求里那条回复的标记已换成送达结果）；从别人那里收集（K11–K13，用只在这三个场景里出现的 MOCK-P/Q/R/S）：好友发来的表情包待审时只发回给他、别人拿不到也读不到，主人在控制台通过后别人才收到；第 3 个不同的人发来后变公共；主人拒绝过的再发也不收、不再识别。忘记的级联不在回放里（回放不跑清理任务），由 `capabilities/media/stickers.test.js` 和 `purge-execution.test.mjs` 覆盖 |
| B | B1 | 连发两条只回一次：两条都记下，模型一个回合按顺序读到两句（回放与 staging 把 `qq-bridge.json` 的 `pacing` 调短：等 0.5 秒、拆条不停） |
| QT、PK | QT1、PK1 | 引用：被引用的话以“[引用 …]”一行放在对方这句前面（对方自己的话经 `get_msg` 取回，里面伪造的附注定界符被中和；她自己的话取自桥已送达的记录）；戳一戳：单独一下是一个她可以 `<不说>` 的回合，戳完紧接着说话合成一个回合（戳一戳是一行渠道事实）。QT1 另有两回合检查输出防护：模型回复里夹带的附注块、编造的后台事件段落不会发到对方，只有这些的回复什么都不发。本机回放栈把 `pacing.pokeCooldownMs` 设为 0（现在本机每段之前也重启桥，留着它无害）；staging 每次回放前都重启桥，不需要 |
| MS | MS1–MS3 | 按编号维护与多来源忘记：MOCK-P 一条事实被后一批整理 confirm（两条来源），忘第一句保留、忘第二句删除；MOCK-Q 的条目直接忘，连同两条来源；MOCK-R 的事实被 update 改成新值，忘掉 update 依据的那句后新值不在记忆和下一次请求里、旧值恢复。假模型整理规则带 `ops`（`@文字` 解析成编号）。 |
| MOCK | MOCK-1–MOCK-4 | 第二个渠道：准入与对话、同一个人两个渠道共用记忆而窗口分开、“对我试一次”发到主人最近说话的渠道、回执不可靠时不重发 |
| OV（第 2 段） | OV1、OV2 | 她自己看视频（来源是假的关注动态）：OV1 她要了才看到编号和标题，没有链接，太长的不给；按编号挑、编造的编号被拒、看完只有她自己一次短醒来、没人收到消息、自省留下看法、看过的不再给；OV2 看到一半时忘记一条消息，她的会话和任务一起退役，结果不回来 |
| F | F1、F2 | 忘记之后服务在线清理：F1 忘记一条带图和视频笔记的消息，内容服务（图、笔记、任务记录）、QQ 桥（收发记录）、执行器（旧代次会话）各自确认，确认都来自忘记之前就在运行的进程（没有重启），全部确认后才能恢复世界；F2 第二渠道的执行器不在线时任务保持待清理、控制台看得到差谁、世界拒绝恢复，执行器回来后自己补做并确认 |
| WX | WX1–WX9 | 微信（第一阶段只有主人私聊；`fake-driver.mjs` 当屏幕驱动，WeChat 未准备或 Authority 连不到桥的控制 socket 时整组 SKIP）：WX1 暂停时经 operator `POST /wechat` 绑定主人备注码，屏幕读到的一句由微信执行器回到主人的微信会话，请求里有微信的 system 段和“屏幕识别”渠道事实，QQ 上什么都不发；WX2 驱动回 `unknown` 的回复只输入一次、不重发、不再调模型，下一回合带“发送状态未知”，回 `sent` 的照常一次；WX3 主人同时在 QQ 和微信说话，两个桥经 Authority 的回合租约一个接一个（`expectSerialTurns`，假模型规则 `delayMs` 拉长回合），各自回到原会话，请求里没有另一边的原话；WX4 忘记一条微信消息，微信桥（那条消息的去重记录）和微信执行器（旧会话）各自确认后才能恢复，之后的回合里没有那条事实；WX5 主人在回复发出前又说了一句，驱动打开会话时读到它、不输入（`newer_messages`），这一回合不发，两句只回一条，第二次请求里有第一句、她没发出的回复和“因为发之前对方又发来了新消息”；WX6 主人最后在微信说话，她的醒来跑在微信上（第 2 段：W5 留下当天的保险），她点名主人，找人请求发到主人的微信会话，只输入一次、驱动回 `sent`，请求里有她的理由和微信 system 段，QQ 上什么都不发；WX7 主人在微信发 MOCK 站点的视频链接，她当场回一句，任务做完后微信桥在那段会话的范围里读结果、自己起一个回合说出来（完成请求 `sent`、任务 `sent`），只输入一次；WX8 主人发视频后又说了一句，任务在这一回合还在跑时做完，交给微信桥的完成请求记 `dropped:person_spoke`、任务转为只随消息带，她不单独说，主人下一句微信消息带上结果（`carried`），这一回合的请求里有主人的话和视频笔记事件块；WX9 主人在微信发一张图和一个表情（`wechatSend`：假驱动 `POST /media` 放进按种子做的 1x1 PNG），微信桥各取一次缩略图交内容服务看（图片用默认问题、表情用表情问题），这一回合的请求里两条描述都在“附件派生感知”标题下、标“来自聊天窗口缩略图截屏”，表情没进她的表情库；再发一条带引用块的消息，请求里主人的话前有引用行 |
| W | W1–W6 | 她的私下时间与主动找人：W1 “能醒”关着时“现在醒一次”只被计数；打开后醒一次，“能找人”关着所以一张小卡都没有，她点名的人被拒（不是候选），模型请求只带 `companion_self` 一个工具、没有任何人的账号和原话，她写的心情别人之后的回合读不到，没有消息发出。W2 选中甲并发出：小卡上有甲、乙（主人开关关着所以没有），理由里乙的标签被换成“另一个人”，甲的私聊里那一回合带着理由和甲自己的打算、没有乙的任何东西，送达后打算了结。W3 涉及健康的理由整条被拒，哪里都不留，没有消息发出。W4 开关关着的人不出小卡（连标签都没有），点名他被拒。W5 保险命中：这次被拒、主人收到一次固定提醒、别人什么都没收到、当天再点“现在醒一次”被挡。W6 一个人的事合成一个回合：主人托她看的视频还没看完时她醒来点名主人，视频在醒来期间看完，她的理由和视频笔记在主人私聊的同一个回合里（理由在前），只发一次，视频不再单独开口（排在 W5 之前，W5 会留下当天的保险） |

| SR | SR1、SR3、SR4；第 2 段：SR2、SR5、SR6、SR7 | 夜间自省：SR1 一晚自省（带标签、复述原话的条目被拒，条目只属于她）；SR3 下一次醒来的简报里有随笔和“最近在想的事”；SR4 醒来里自己 search、read（只能读这次 search 返回的链接，第二次 read 被拒），want 变成已做。SR2 文档与污点：同一次醒来里读网页之前和之后各写一篇随笔，网页摘录单独、读后的随笔和由它产生的条目都不能上提进 self 文档（`doc_taint`），反复出现的条目加读前的随笔可以；主人锁定后改不了（`doc_locked`），清空后保留版本，都不算忘记。SR5 忘记级联：一句原话 → 摘要 → 看过那段摘要的醒来里写的心情 → 由心情刷新的条目 → 由条目上提的文档，忘掉原话后全部删除（预览计数对得上，她自己的会话一起退役）。SR6 到当天上限不发自省请求、批次退回，上限调高后补上，当天批次 +1。SR7 心情和随笔是她自己的记录、不按条数删：两次醒来写了两条心情一篇随笔，第二次简报带着上一条心情，她的页面三条都在，按时间往前翻一页（`?before=`）是更早的两条。SR2 开头先 `settleReflection`（触发当天的自省并等它做完）：重置后已结束那一晚还没整理，否则记忆 worker 会在场景中途插进来做它 |
| CT | 第 3 段：CT1 | 聊天话题变成她想做的事：MOCK-R 的一段聊天整理成摘要，从它写的私密日记带一个话题（`from` 指向那段摘要），当晚自省的输入里有这个话题、没有原话和摘要，她记下一条来源 `chat` 的 want；忘记那句原话后摘要、日记、want 都没了。单独一段，因为第 2 段已用完当天的整理批次。第 4 段 CT2：她醒来写一篇随笔，当天的私密日记拿到这篇随笔和当天的摘要（`own`），话题只来自随笔，标成来自她自己；当晚自省记下一条来源 `self` 的 want；从她的页面忘记这篇随笔后日记连同话题、want 都没了，只退役她自己的会话，摘要不动 |
| PT | 第 2 段：PT1 | 人物画像（开头关掉按编号维护 `memory.settings.maintainById`，走保留一个版本的夜间画像，结束时打开）：MOCK-S 说一句被记下的事，触发当天的画像（假模型规则 `portrait` 按引用写一句）；画像请求不带账号和标签；画像只出现在 MOCK-S 自己私聊的 system 消息里（带“机器整理”的档案头），MOCK-A 的请求里没有；忘记那句之后所有版本里都没有引用它的句子，之后的对话里也没有。重置时画像的位置标记记到昨天（保留各人上次依据的版本号），主人的锁和未完成请求清掉。 |
| G | G1–G15 | QQ 群聊：G1 没启用的群 @ 她和叫名字都沉默、无模型调用、无会话（主人不在的群不能启用）；G2 启用后 @ 她，回复发到群并引用那条消息，请求是群的 system、无档案、无工具，记“群聊”一行；G3 闲聊、@全体、@ 别人时提到她都不回，叫名字和引用她的话会回；G4 三句闲聊加一句叫她，模型一个回合按顺序读到四行和各自的 `m-` 标签，库里正好多 5 条；G5 好友私聊里进了档案的事，在群里问时整个请求里没有；G6 两个群各出一段群摘要（返回的事实和感受被丢弃），成员在私聊里只检索到自己所在群的、带自己的标签，不在任何群的人两个都没有，群之间互不可见；G7 摘要之后才入群的人、已经退群的人读不到，一直在的人读得到；G8 非好友在群里叫她会回，不准入、不记任何东西，私聊仍沉默；G9 到当天上限群里沉默、无模型调用、账本记一次 `spend_tier`，上限调高后私聊照常；G10 只叫名字要语音 → 文字且不告诉她会用语音，@ 加要求 → 告诉她会用语音（staging 没有语音运行时，能否真发语音由单元测试覆盖）；G11 群发送丢回执不重发，下一回合带“送达情况”；G12 忘记群里一句原话，群摘要一起删除，群和成员的私聊会话退役，各方确认后才能恢复；G13 停用后沉默且摘要从成员私聊消失，再启用恢复；G14 她的私下时间里没有任何群的内容，“对我试一次”仍只到主人私聊；G15 同一个人十分钟内第 7 次叫她沉默，别人仍然回 |

回放装置要点：

- G 场景：`scenarios.json` 的 `groups` 是假 OneBot 上的群（群号 9999 开头，成员是 `people` 里的人，群名片就是 MOCK- 名字），回放开始时写给 `fake-onebot.mjs`（`/groups`、`/group-message`、`/group-members`，群发送记在 `groupSent`，和私聊的 `sent` 分开）。G 组排在 D 组之后、H 组之前：群的整合排在所有私聊之后，放得太靠后时当天的整合批次（全实体 24 批）会先被别的场景用完；也必须在 W 组之前（W5 会留下当天的保险）。场景文本里的 `{member:群:人}` 换成 Authority 给这个人在这个群里的 `m-` 标签。群回合的缺省限流照常生效，所以每个群每次回放发送不超过 10 条、每人每群叫她不超过 3 次（G15 除外）；每个群每天 2 批整合，G6 之后的 G7、G12、G13 用同一段摘要，单独回放它们之前要先回放 G6。G15 的限流记在桥的内存里，同一个桥进程里不能回放两次（生命周期两次回放之间会重启桥）。回放前 staging agent 清掉 `dispatch.json` 里各群当天的回合计数（`groupTurns`），并和私聊一样把每个群会话的整合游标推到最新、当天批次清零（否则同一天的第二次回放里群的 2 批已被第一次用完，G6 写不出群摘要）。
- 生命周期里的群：`groups-before-rollback` 记下回放留下的群会话和行数；回退之后 `group-after-rollback` 在 from 包下核对这些群会话和行数都还在，再把 from 包的桥接到假 OneBot、在启用过的群里 @ 她：不许有任何发送、不许多记一行（此时世界因带过回退的清理任务仍是暂停的；桥接不上假 OneBot 时只报告“未注入”，不算失败）。主人私聊在 from 包下的回复不在这里回放（没有编排好的模型）。

- 场景文本里的 `{run}` 每次回放换成新标记（生命周期会回放两次）。M9 起每个场景用自己的人（MOCK-C…MOCK-H），因为每个会话每天只有 2 批整合。M1 起的场景排在 S3 之后（S3 要求当日花费从零开始）。M11（整合游标与崩溃重启）由 `authority/test/consolidation.test.js` 覆盖，运行器没有杀进程的手段。
- R 场景：回放时 QQ 桥每 3 秒取一次（`qq-bridge.json` 的 `initiationPollMs`，生产缺省 60 秒）；没有安静时段，任何时刻回放结果相同；回放前 staging agent 在 Authority 停着时删掉 `initiations` 状态（`reset_initiations`）。“对方先开口则作废”有时序竞争，由 `authority/test/initiations.test.js` 与 `capabilities/qq/test/initiation.test.js` 覆盖。
- W 场景：假模型规则里的 `self` 让它在私下回合里按给定参数调一次 `companion_self`；回放前 staging agent 连同发起请求一起删掉 metadata 键 `initiative`、`initiative.log`（两个开关回到关、每人开关和找人记录清空、当天命中的保险解除），所以每次回放（和每一段）都从头开始。`wake` 步骤打开醒来时由运行器设成每天 1 次、时间窗是北京时间 6 小时之后开始的那一个整点小时（跨午夜时改用 22:00–23:00；场景不能自己给次数或时间窗）：默认的 09:00–23:00 里每天 6 次，回放期间几乎一定会多出按时醒来（12-06 的 staging 里 SR5 就因为一次多出的按时醒来在摘要生成前醒了而失败）；场景只用 `wakeNow` 叫醒她。W5 必须排在 W 场景最后。假模型规则里的 `{label:MOCK-X}` 由运行器换成那个人的匿名标签；W 场景各自把“最近聊过多久不出卡”设成 0、把每天找人次数调高（W5 把它设成 1，它靠 W2 当天已经找过 MOCK-T 一次来触发；`reach` 步骤的 `fuses` 只能是 `per_day`），结尾恢复默认。理由文字不带 `{run}` 前缀：理由不能和候选者说过的话有连续 8 个字相同。场景开头先让主人在 QQ 上说一句：`wake` 只交给主人最近说话的那个渠道的桥，测试渠道 MOCK 的桥不会跑它。
- N 场景（她睡觉）：每次回放（和每一段）开始时运行器先 `POST /initiative/sleep/wake` 结束正在过的夜，再把入睡、醒来中心设成北京时间 9 小时之后的那个整点起的 2 小时（`nightWindow(now, true)`），所以别的场景跑的时候她不会睡着。`night({at:'now'})` 把中心设成“现在前 60 分钟到之后 3 小时”，`at:'away'` 再挪开；`expectSleep({asleep, postponed?})` 轮询 `GET /initiative` 的 `sleep`（入睡要等私聊 `recentMinutes` 内没动过，N1 先设 30 看推迟、再设 0 看入睡）；`wakeHer({woke?, morning?})` 就是控制台的“现在叫醒她”。N1 用只在这个场景出现的 MOCK-N 夜里发 10 条（这段私聊之后半小时内算“兴头”，换成别的场景也用的人，第二遍回放里那人的私聊会带上她的好奇，SR1 就会失败），早上的回合里看到最新几条加假模型的摘要（假模型规则里的 `night:{summary}` 只回答夜间摘要请求），结尾把 `recentMinutes` 恢复成 30、把夜挪开。
- 后台任务：演示任务和它的 J 场景已删，回放里的后台任务只有 V 场景和 WX7、WX8 的看视频；回放前删掉 `media-data/jobs.json`。做完后告诉谁、上限挡住时随下一条消息带上、排队上限、时序竞争、重启恢复、超时、取消和“及时请求先于后台任务”由 `capabilities/media/jobs.test.js`、`authority/test/completions.test.js`、`capabilities/qq/test/completion.test.js`、`capabilities/wechat/test/completion.test.js` 覆盖；staging 没有语音模型，“语音回复抢占后台任务”不回放。
- K 场景与看图：staging 没有图片运行时（sharp）。Q1/Q2 的看图和搜索由运行器用 `gatewayCall` 直接打到网关的 inference socket；表情包场景要走 QQ 这条路，所以回放期间 staging agent 在 `content.json` 写入 `allowRawSmallPng: true`（不超过 512×512 的 PNG 原样送去看图），回放结束（`finally`）立刻删掉（旧版本不认这个键，随后的回退会用到同一份配置）；生产的配置生成不写它。假 OneBot 发的图是由种子生成的 1×1 PNG，种子带 `{run}`。回放前删掉 `media-data/describe-cache.json` 和 `media-data/stickers/`。
- V 场景：`fake-ytdlp.mjs` 冒充 yt-dlp（只认 MOCK 站点的假域名，不联网，无状态；特殊编号模拟被拦截、要登录、已删除、不应答等；编号里带 `SLOWISH` 的晚 4 秒应答，保证登记任务的那一回合先结束；带 `LATER` 的晚 12 秒，W6 用它让任务在随后那次醒来期间结束）。回放期间 staging agent 写入 `operator/providers/video.json`（站点条目取自 `fake-ytdlp.mjs --mock-site`，子进程照生产的方式放进 bubblewrap：只读挂 node 运行时和 tools 目录），回放结束（`finally`）删掉，回放前清掉 `media-data/video-cache/`。staging 没有语音模型，所以不下载、不转码、不摘要，笔记只有标题和简介；下载、切片、时间偏移、人声太少丢弃、摘要、被拦截后停用、忘记时清任务由 `capabilities/media/video.test.js` 与 `deploy/authority/purge-execution.test.mjs` 覆盖。视频编号带 `{run}`，每次回放都是新视频。
- OV 场景：`fake-curl.mjs` 冒充取关注动态的 curl（不联网；核对固定的命令行和工作目录里 0600 的假 Cookie 副本，回一页 MOCK 视频，视频号带当时的时钟，所以复跑时总是没看过的）。回放期间 staging agent 另写 `operator/providers/video-feeds.json`（内容取自 `fake-curl.mjs --mock-feed`，加上 `curl` 键；只给有这个功能的 release），回放后删除；每段回放前清掉她看过的记录和上次取到的那一页。`curl` 键只在两个地址都是 `.invalid` 域名时合法，别的地址带了它预检就拒绝，所以生产只会用 `/usr/bin/curl`。回放期间所有醒来的简报都会多一句“你关注的人最近发了些视频”。
- MOCK 场景：`fake-channel.mjs` 是只存在于 staging 的测试渠道 MOCK 的桥（纯文字、回执不可靠），用自己的 Authority 凭据（capability `mock`）和它自己启动的一个 release 对话执行器；staging 在回放前把 `mock` 的 capability、凭据和 `operator.allowTestChannels` 写进 staging 的 `authority.json`（没有这个开关 Authority 和部署预检都拒绝测试渠道；旧 release 不认识这个字段、照常启动）。涉及主人的 MOCK 场景在 `finally` 里让主人回到 QQ 说一句，之后的回放仍以 QQ 为最近渠道。
- WX 场景：`capabilities/wechat/test/fake-driver.mjs` 作为 staging 工具上传，回放每段开始时在单元启动之前起在 `wechat-bridge.json` 的 `driverSocket` 上，
  `--seq` 取桥 `dispatch.json` 的 `cursor`（真驱动的事件号跨重启递增），控制 socket 是 `scenario/wechat.sock`（`--wechat-control`，每个场景开头 `/reset`）。
  `scenarios.json` 顶层的 `wechat` 写主人的备注码（`Z00`）。运行器在暂停时经 operator `POST /wechat` 绑定，先于 QQ 绑定：
  主人还没说过话时，给她的提醒发到她最新的私聊会话，S3 的额度提醒要在 QQ 上。WX 场景都在 `finally` 里让主人回到 QQ 说一句。回放要求 Authority 的沙箱挂了
  `ipc/wechat-control`（`ops/isolation/launch.py`），否则 operator 连不到桥，staging 不准备微信、WX 场景记 SKIP。
- 本机回放栈（`scenarios.test.mjs`）也启动内容服务（没有语音模型和图片运行时，与 staging 相同）。本地 TTS/ASR 在 staging 没有模型，上报与计数由单元测试覆盖。每次回放开始时，账本当天文件和上限随花费一起清零（历史不清）。

摘要里有一行 `SCENARIOS n/n passed: ...`，任一场景失败则是 `STAGING FAILED`。

- 新功能开工前先加场景：在 `scenarios.json` 的 `scenarios` 里加一项
  `{ id, title, model, steps, finally }`。`model` 是假模型的规则（最新一条用户消息包含 `match`
  时回 `reply`；带 `propose` 则先发起一次 companion_scope propose，再带 `retry` 则在第一次工具结果后不带 id 再提一次；带 `activity` 则先按给定参数发起一次 companion_activity；`usage` 决定计费）；`steps`
  每步一个键：`say`（可带 `quote`: `"her"` 引用她最近送达给这个人的一条、`"own"` 引用这个人本场景里上一句）、`pokeHer`（这个人在私聊里戳她一下）、`converse`、`expectReply`、`expectSilence`、`expectSentCount`、`expectMemory`、
  `expectMemoryPages`、`expectPrompt`、`expectTrace`、`expectStablePrefix`、`expectBatchTrim`、`expectHistory`、
  `expectInjectedOnce`、`pinMemory`、`setPersona`、`restorePersona`、`expectNoModelCall`、`expectAdmitted`、`spendSettings`、`expectSpend`、
  `expectDigest`、`expectNoDigest`、`expectExtracted`、`expectProvenance`、`expectConsolidationInput`、`expectNoChatContains`、
  `expectConsolidation`、`noteExtracted`、`expectRejected`、`forget`（带 `diaries` 时预览必须正好列出这么多篇将删的日记；清理由各服务自己确认，步骤只等确认表清空再恢复）、`forgetSelfRecord`（像控制台那样从她的页面忘记一条心情或随笔：预览的日记数和她自己的条目数，只退役她自己的会话）、`expectSelfRecords`（她页面上的心情随笔条数，`older`：往前翻一页能看到更早的那条）、`resume`、
  `forgetMessage`（由某人的一条记忆找到它出自的那条消息，预览、暂停、忘记，停在清理任务待确认）、`expectCleanup`（`waiting`: 正好还差这几方且世界拒绝恢复；`complete`: 全部确认；`reports`: 各方报告的最少数量；`restarted`: 哪几方是忘记之后才启动的进程，其余必须是之前就在运行的）、`mockExecutor`（停/启第二渠道的执行器）、
  `triggerDiary`、`expectDiaryTriggerUsed`（等之前的触发用完：写了日记或遇到世界暂停的那一拍不算用完，这时把人加进明面名单会立刻用他当天已有的摘要写掉当天的明面日记）、`expectDiary`、`expectNoDiary`、`expectDiaryInput`、
  `openDiaryList`（主人把某人加进/移出明面日记名单）、`expectOpenDiary`、`expectOpenDiaryInput`（明面日记的请求里只有这个人自己的摘要）、
  `askDiaryCode`（这个人在私聊里发“日记口令”：桥直接回，不产生聊天请求、Authority 不多一行记录）、`renewDiaryCode`、
  `readDiary`（用拿到的口令经房间服务的 `POST /diary` 读笔记本；不带 `contains` 时要求和乱编的口令得到同一个 404）、`expectRoomState`
  （后两个需要房间服务：staging 在房间已 prepare 时给回放加 `--room-port`，本机测试自己起一个）、
  `expectSplitReply`、`expectBeijingTime`、`expectToolResult`、
  `gatewayCall`、`noteUsage`、`expectUsage`、`expectUsageMatchesSpend`、`expectVisionRequests`、
  `expectVideoCookie`（operator `/runtime` 里看视频的 Cookie 状态；回放时 staging 和本机测试在 `operator/secrets/` 放一份假 Cookie，回放后 staging 只删这份假的）、
  `providerKey`、`providerJob`、
  `pause`、`poke`、`expectInitiation`、`loseReceipts`、`expectLostSends`、`expectModelCalls`、
  `noteMessages`、`expectMessages`、`expectInitiatedPrefix`、
  `expectWake` 带 `watched: true` 时看的是她自己挑的视频看完后那次短醒来、
  `expectJob`（必须带 `capability`，看该能力最新的一个任务）、`noteCompletions`、`expectCompletions`、
  `expectSticker`（operator `/stickers` 里描述含某段文字的那张表情包的级别和发过的人数，或 `absent`）、`stickerDecide`（主人在控制台的决定：`approve` / `reject` / `disable`），
  第二渠道用 `mockFriends`、`mockSay`、`mockExpectReply`、`mockExpectSilence`、`mockExpectSentCount`、`mockLoseReceipts`、
  `mockExpectLostSends`、`mockAttach`（operator `/people/attach`）、`mockExpectAdmitted`、`expectChannel`（`noteMessages`/`expectMessages` 可带 `"channel": "mock"`）
  （含义见 `scenarios.mjs` 的 `STEPS`，缺的断言在那里加）。带 `consolidate` 的规则只应答记忆 worker 的整合请求
  （按该批对话里出现的 `match` 选规则，没有规则时回一段固定的合法摘要），不应答聊天；整合请求在请求日志里单独标记，
  `userText` 为空，所以按用户原文匹配的步骤看不到它。带 `diary` 的规则只应答写日记的请求（按当天素材里出现的 `match` 选规则，素材含她当天的心情和随笔 `own`；`usedIds` 取含 `match` 的那些素材；没有规则时回一篇固定的合法私密日记，只用摘要和自省、不用 `own`），同样单独标记；明面日记的请求（只有一个人的摘要、没有 `notes`）用同一条规则的 `diary.open` 应答，日志里标 `openDiary`。生产只写已结束的北京日，回放等不到，所以 staging 在 `authority.json` 写入 `operator.allowDiaryTrigger: true`（发行包的 prepare 脚本不写），场景用 `triggerDiary` 让当天的日记立刻写（preflight 见到这个字段会给警告 `DIARY_TRIGGER_ENABLED`，不拒绝，因为 staging 自己带着它过 preflight）；回放前 staging agent 把私密日记和每晚回看的位置标记设回“写到昨天”（明面日记的标记清掉），当天可以再回放。`forget` 里清理任务由运行器自己确认（staging 的 memory 单元连不到
  operator 端口），不清理会话文件。所有人名必须是 `MOCK-xx`，QQ 号必须是
  9999 开头的 12 位假号，否则运行器拒绝。
- 本机先跑：`node --test deploy/staging/scenarios.test.mjs` 用本 checkout 的真实 Authority、
  网关、执行器、QQ 桥和记忆 worker 进程回放同一份场景（静默等待缩短，worker 每秒一拍）。同样分段：段与段之间停掉所有服务进程、
  用 python 调 staging-agent.py 的 `reset_replay` 重置同一个数据根、再全部启动；第一遍开始前也先让世界运行、等记忆 worker 写出整合状态后照样重置一次；第二遍是完整回放（每段之前都这样重置），不再挑场景。
  本机回放分成几份同时跑（`scenarios.test.mjs` 的 `SHARDS`）：每份一套独立的数据根、端口和 socket，按文件顺序跑自己那些场景两遍；
  合起来每个场景仍然恰好两遍、断言不变。一份必须带上它的场景依赖的前面场景：要先成为 Authority 里的人（B1 数 MOCK-A 的行、PK1 数 MOCK-E 的行、MOCK-2 挂 MOCK-B、W 组找 MOCK-T/MOCK-U）、
  同组前面的场景（G7/G12/G13 读 G6 的摘要、W5 在 W 最后、SR3/SR4 在 SR1 之后），以及第二遍里 G10、Z1 需要 S1–M8 先跑过（否则它们的 `absent` 会看到第一遍那一回合；看来是 M6 改人格把它移出了重放的历史）。
  新场景放进它依赖的那份；份与份之间的先后（比如整合批次够不够用、G 在 W 之前）本机不再检查，staging 仍按整个文件在一个世界上回放。
  停服务时假微信驱动立刻应答微信桥挂着的长轮询（`fake-driver.mjs` 的 `POST /wake`），否则每次重启要等 25 秒。
  最长的一份两遍约 9 分钟；完整测试的 python 部分（`node --run test:python`）与 node 部分同时跑（`scripts/run-tests.mjs`，输出放在 node 之后）。测试超时仍是 60 分钟。
- staging 的记忆 worker 每 5 秒一拍、被当天上限拒绝后 10 秒重试（memory-worker.json 的 `tickMs`、`consolidationDeferMs`；
  生产缺省 60 秒 / 30 分钟）。每次回放前，staging agent 在 Authority 停着的时候把每个私聊会话的整合游标放到它最新的一条
  原话、清零当日批次（`reset_consolidation`），所以两次回放的起点相同；已写入的摘要和事实保留。私密日记和每晚回看的标记设为写到北京时间的昨天（不是删掉）：北京 06:00 前 Authority 会为还没写完昨天的这两项各留一批，删掉标记会让夜里回放只剩 22 批、白天 24 批（G6/G12 夜里失败）；这样回放在任何时间都是 24 批。
- 在 staging 上单独重跑（沿用上一次生命周期留下的 release，会重置当日花费、主人提醒状态和上面的整合起点）：
  `node deploy/staging/run.mjs --scenarios`，或 `--scenarios --only S1,S3`（`--only` 跨段时按段分别跑，每段之前照样重置；只跑 SR5 之类依赖同段前面场景的不行）。

部署预检：companion-deploy 在停止任何单元、切换 current 之前，以 companion 身份运行新包的
`ops/preflight.mjs`，用新包自己的校验逻辑检查现有数据根中的全部配置（speech 用
loadSpeechConfig，对话用 loadConfig，其余与各服务启动检查一致），并拒绝指向某个具体
release 目录的路径（`current/` 下的路径须在新包中存在）。失败时只输出稳定错误码、文件名和
字段名，删除刚安装的包，生产不变。旧配置里已被忽略的 `purgeModule` 只给警告（`base`、`operatorTokenFile`、`operatorPort` 从第 7c 步起也不读，但不警告，见“忘记之后的清理”）。

## 发布与回退

发布单位是 main 上的一个提交。release 目录名为 authority-<版本>-<提交前12位>，
版本取根 package.json。source-manifest.json（schemaVersion 2）记录完整
sourceRevision、productVersion、每个文件的 sha256 和可执行文件列表；unit 文件
随代码一起位于 release 的 ops/isolation/units/。unit 与 launch.py 只引用
~/src/companion/current，这是指向当前 release 的符号链接。

1. Agent 在 Mac 上暂存（要求工作树干净、HEAD 已包含在 origin/main）：

   ```sh
   node --run stage:release
   ```

   它会 git fetch、构建前端、运行 build-release、生成确定性的
   .build/releases/<release>.tar.gz 与 .sha256，scp 到 <生产主机>:~/releases/，并打印
   部署命令。本地试构建用 `node deploy/authority/stage-release.mjs --no-upload`
   （未推送的提交需再加 `--allow-unpublished`，这样的包会被 companion-deploy 拒绝）。
   目标主机取 `COMPANION_HOST`，默认 home-agent。

2. 用户在有 TTY 的终端上部署：

   ```sh
   ssh -t home-agent 'sudo companion-deploy deploy ~blackmagic/releases/<release>.tar.gz'
   ```

   companion-deploy 把包复制到 root 目录后校验 .sha256、安全解包（拒绝绝对路径、
   `..`、链接、设备文件和 setuid/setgid）、逐文件核对 manifest，再用 root 自己的
   origin 镜像（/var/lib/companion-deploy/mirror.git，URL 写死在脚本里）确认该提交
   在 main 上。显示版本、提交、标题、日期和包的 sha256（对 root 目录里实际解包的那份副本计算）后要求输入 y；sha256 必须与 Agent 给的值一致才输入 y。随后：安装只读
   release（属主 companion）→ 以 companion 身份运行新包预检（失败则删除该包并拒绝，服务不动）→
   停 companion-* 单元 → 快照旧 unit 并安装新 unit →
   daemon-reload → 原子切换 current → 启动 → 健康检查（全部单元无 failed、
   3082 在监听、约 20 秒内无重启）。全新主机（没有任何 release 与 companion 单元）
   首次 deploy 只安装 release、单元与 current，不启动服务；完成下文一次性初始化后由用户执行
   `sudo companion-deploy start` 启动并做同样的健康检查（失败则再次停止服务）。房间单元 `companion-room.service` 和其他
   单元一样在检查之内（须 active 且窗口内无重启）；端口检查仍只有 3082。失败则自动恢复上一个 release 及其 unit
   快照，删除失败的 release 目录（同一个包修好环境后可直接重新 deploy），并以非零退出；
   若恢复后的 release 也不健康，则停止全部 companion 服务和 socket，不留在重启循环里
   （rollback 失败同理），排除原因后用 `sudo companion-deploy start`。
   只重启 companion 服务和 socket，不碰 NapCat，不重启机器。
   开机与 user manager 重启：companion-deploy 只在健康检查通过后对单元执行
   `systemctl --user enable`（`WantedBy=default.target`，socket 为 sockets.target；
   companion 已开 linger），凡是它停掉的单元都先 disable 再 stop（deploy/rollback 切换前、
   健康检查失败、恢复后仍不健康、`start` 失败、`stop`）。因此
   `systemctl restart user@<uid>` 或重启机器后，user manager 会按单元里的
   Requires/After 顺序自动拉起上次 companion-deploy 留下的、健康的那组单元；
   单元文件名固定且只引用 current，不会指向已删除的 release。自动拉起不做
   companion-deploy 的健康检查（start 本身也只是 systemctl start 加检查，没有别的
   启动前步骤），失败的单元按 Restart=on-failure 重试，事后用第 3 步核查。
   有意停服用 `sudo companion-deploy stop`：disable 后 stop，重启机器也保持停止，
   直到 `sudo companion-deploy start`。旧版 companion-deploy 装的单元从未 enable，
   换上新版后第一次 deploy 或 start 健康通过即会 enable。
   保留最近 3 个部署管理的 release 及 current/previous；不符合部署命名的旧目录
   从不删除。日志在 /var/log/companion-deploy.log，摘要在
   /var/log/companion-deploy.status.json（均 root:adm 0640，Agent 可直接 cat）。

   Agent 交给用户的除命令外还要有核对值：提交 sha 与标题、tarball sha256；
   若 companion-deploy 本身有改动，再给出
   `git show <SHA>:deploy/authority/companion-deploy/companion-deploy | shasum -a 256`。
   Agent 不运行 sudo/companion-deploy，也不经手 sudo 密码；用户核对后输入 y。

3. 部署后核查（Agent，无需 sudo）：

   ```sh
   ssh home-agent 'cat /var/log/companion-deploy.status.json'   # current/previous、last.ok
   ssh home-agent 'tail -n 20 /var/log/companion-deploy.log'
   ssh home-agent 'journalctl _UID=$(id -u companion) --since -15min --no-pager | tail -n 80'
   ssh home-agent "ss -Hltn | grep -E ':(3001|3082|4173|6099) '"   # 4173 是房间，只应在 127.0.0.1 上
   ```

   last.ok 为 false 表示部署已被拒绝或健康检查失败并自动恢复了 previous：从日志
   诊断，在 Mac 上修复后重新发布，不在生产主机上打补丁。2026-11 教训：release 经
   `current` 符号链接运行，入口判断必须用 realpath（否则进程静默退出 0）；由
   model-gateway/entrypoint.test.mjs 强制检查。

4. 回退与查看：

   ```sh
   ssh -t home-agent 'sudo companion-deploy rollback'   # 用户执行：切回 previous 及其 unit 快照
   ssh -t home-agent 'sudo companion-deploy stop'       # 用户执行：停服并 disable，重启机器也不自动拉起
   ssh home-agent 'cat /var/log/companion-deploy.status.json'   # 无需 sudo
   ssh -t home-agent 'sudo companion-deploy status'     # 用户执行：另含各单元状态
   ssh -t home-agent 'sudo companion-deploy list'       # 用户执行：列出所有 release 目录
   ```

   current、previous 与最近一次结果可不用 sudo 从 status JSON 读取；单元状态与
   release 目录清单在 companion 的 0700 目录下，只能由用户 sudo 查看。

   再次 rollback 会切回刚才的版本。

5. 房间（第一次升级到带 `companion-room.service` 的版本时做一次，命令和核查见 room/README.md“部署”）：部署后以 companion
   身份运行 `ops/prepare-room.mjs` 生成 room 凭据 → `sudo companion-deploy start` 重启让 Authority 读到 →
   `sudo tailscale serve --bg --https=8443 http://127.0.0.1:4173` 只在 tailnet 内开放（不要用 funnel）。没做这一步时
   房间单元照常运行，只是 `/state` 回 503。回退到没有房间的版本不需要任何手工步骤：room 凭据在单独的文件里
   （`operator/room-credential.json`，不在 `authority.json`），旧 Authority 不读它；旧单元快照里没有房间单元，它随回退被删除。

6. 微信（第一阶段只有主人私聊；带 `companion-wechat.service` 和 `companion-conversation-wechat.service` 的版本起）：
   没准备时两个单元照常运行、空转（不退出，健康检查通过）。要用时以 companion 身份运行 `ops/prepare-wechat.mjs`（写
   `operator/wechat-bridge.json`、`operator/conversation-wechat.json`、两个 0600 令牌，并在 `authority.json` 里加 wechat 凭据、
   capability 和 `operator.wechatSocketPath`）→ `sudo companion-deploy start` 重启 → 控制台渠道页填主人的备注码（暂停时）。
   部署预检只在 `wechat-bridge.json` 存在时检查这两份配置；bootstrap 不跑 prepare-wechat。屏幕驱动（微信容器）的镜像不在 release 里，
   release 只带它的运行目录准备脚本 `deploy/wechat/prepare.mjs`；容器的构建、首次登录、日常和回退见下文“微信驱动：构建、首次登录、日常、回退”。
   回退到没有微信的版本：两个单元随单元快照删除，配置留在数据根。

数据库迁移只有一种：`authority/src/migrations.js` 里登记的加法式迁移，由新版本的 Authority
启动时自动备份后应用（见下节「数据库迁移」）。authority SCHEMA_VERSION（SQLite user_version）
保持 2 不变；新 release 的 SCHEMA_VERSION 与当前 release 不同则部署仍被拒绝。配置迁移不在部署
范围内。回退只切换代码与 unit，不覆盖数据库、人设、记忆或登录态，也不撤销已应用的迁移。

配置里的未知键（目前只对 `model-gateway.json`、`qq-bridge.json`、`providers/video.json`、`providers/video-feeds.json` 四个文件）：每个文件一个
模块（`model-gateway/config.mjs`、`capabilities/qq/config.js`、`capabilities/providers/video/config.js`、
`capabilities/providers/video/feeds-config.js`，导出
`KEYS`/`validate`/`load`/`defaults`），服务启动和预检调同一个 `load`。**预检遇到本版本不认识的键就拒绝部署**
（`PREFLIGHT FAIL <文件> CONFIG_UNKNOWN_KEY <键名>`，嵌套键写成 `authority.x`、`pacing.x`、`sites.0.x`、`limits.x`；
`providers/video.json`、`providers/video-feeds.json` 在输出里去掉 `providers/`），**服务运行时只忽略未知键**（stderr 一行列出键名，不打印值），
值越界、缺必填仍拒绝启动（看视频是关掉该能力，关注动态只关掉这个来源）。`qq-bridge.json` 里 DSH 时代的 `accessFile`、`inboxFile`、
`workerConfigFile`、`workerAuthoritySocket`、`workerTokenFile`、`workerInboxFile` 运行时静默忽略，预检只给
`IGNORED_LEGACY_FIELD` 警告。回退兼容：新版本读旧文件——旧文件的键新版本都认识，照常启动；旧版本读新文件——
从这一版起，以后新加的键在回退到这一版（或更新）时只被忽略，不会让服务起不来；回退到这一版**之前**的版本，
旧代码仍按原规则拒绝它不认识的键（网关、看视频拒绝任何未知键，QQ 拒绝 `pacing` 里的未知键），所以新加键后
在回退到更早版本前要先删掉那个键。

第 6c 步起 `authority.json`、`memory-worker.json`、`content.json` 也按同一规则（模块 `authority/src/config.js`、
`capabilities/memory/config.js`、`capabilities/media/config.js`）：预检拒绝未知键（`authority.json` 只查顶层键，
`operator` 里的键仍原样交给控制台服务），运行时忽略并记一行，值越界、缺必填仍拒绝启动；`room-credential.json`
仍是 Authority 启动时单独读的旁挂文件，规则不变。`memory-worker.json` 的 `purgeModule` 运行时静默忽略、预检只给
`IGNORED_LEGACY_FIELD` 警告；`entityId`、`stateFile`、`maxCallsPerDay` 本版本不读，但 prepare-memory 仍写（c843d93
之前的版本读后两个），运行时静默忽略，预检也不警告，不要删。回退兼容：回退到 6c **之前**的版本时，旧 Authority
与旧内容服务拒绝任何未知顶层键、旧记忆 worker 不管多余的键，所以给这三个文件新加键后，回退到更早版本前要先删掉
（Authority 的 `operator.*` 与以前一样不受限）。其余配置文件（conversation、speech 等）仍是原来的规则。

`prepare-*`/`bootstrap.mjs` 从这些模块取版本号与默认值（`authority.json` 的 `schemaVersion`、`speech.json` 的
`schemaVersion`、`content.json` 的 `store.ttlMs`/`maxBytes`），生成的文件与以前逐字节相同。发行包带
`ops/config-keys.mjs`：`node ops/config-keys.mjs` 打印一行 JSON `{version, files: {<文件>: [键名…]}}`（有配置
模块的 7 个文件，含 `wechat-bridge.json`，嵌套键写成 `pacing.x`；只有键名，无值）。staging agent 写可选键前先问它，没有这个脚本的旧版本
退回搜源码。

回退到有后台整理之前的版本（965c638 及更早）时，库里已有的摘要、后台事实、整合游标都原样留着，旧版本能直接运行，
但它不认识摘要：①摘要会被当成普通“会话经验”检索进**本人**的对话（仍然只有本人，没有“机器整理”的提示）；②忘记一句
原话时不会连带删除覆盖它的摘要；③控制台允许对摘要点“授权公开”。所以回退期间不要执行忘记，不要对摘要授权公开。重新
升级后，“后台”页的“后台整理”卡片会列出仍覆盖已忘记原话的摘要，用正常的忘记流程清掉。

### 忘记之后的清理（能力驱动层第 7b 步起）

以前：记忆 worker 用 operator 令牌取清理任务，`systemctl` 停掉 QQ 桥、执行器、内容服务，跑 `ops/purge-execution.mjs`
直接改它们的文件，再把服务启动。现在：三个服务都不停，各自在自己进程里清自己的文件，Authority 在清理任务上记
“各方确认表”（协议见 `authority/PROTOCOL.md`“Operator API and forgetting”）。主人在控制台的操作不变：暂停 → 预览 →
忘记 → 等清理完成 → 恢复。记忆页“刷新受控清理状态”现在会写出还没有确认的是谁（内容服务 / 渠道桥 qq / 会话执行器 qq）。
正常情况下内容服务立刻确认，执行器 15 秒内、QQ 桥在下一次轮询（生产 60 秒）内确认；全部确认前“恢复世界”会被拒绝。
某个服务没在运行时任务一直待清理，它起来后会自己补做，不需要别的操作。也可以直接看：

```sh
curl -sS -H "authorization: Bearer $TOKEN" http://127.0.0.1:3082/memory/cleanup/status   # 经控制台隧道，TOKEN 同控制台
```

回退兼容：
- 第 7c 步起记忆 worker 不再读 `memory-worker.json` 的 `base`、`operatorTokenFile`、`operatorPort`（不持有 operator 令牌、
  不调 `systemctl`、不连 TCP），这三个键和 `entityId` 等一样归入“本版本不读、但留在文件里”（`capabilities/memory/config.js`
  的 ROLLBACK）：`prepare-memory` 照旧写 `base` 和 `operatorTokenFile`，生成的文件逐字节不变；运行时静默忽略，预检不警告。
  选 ROLLBACK 而不是 LEGACY 的理由：7b 之前的 worker 缺 `base`/`operatorTokenFile` 就拒绝启动，回退的健康检查会失败；
  staging 写的 `operatorPort` 让旧 worker 连不到生产端口。所以这三个键**不要删**。
- 第 7c 步改了 unit：`companion-memory.service` 多了 `RestrictAddressFamilies=AF_UNIX`、`SystemCallArchitectures=native`、
  `LockPersonality=true`、`RestrictRealtime=true`、`RestrictSUIDSGID=true` 五行和一段注释，其余不变。unit 随 release 安装、
  回退时随旧 release 的快照装回，所以旧 worker 回退后仍能连 operator 端口、调 `systemctl`。部署时主人核对：
  `sudo -u companion cat ~companion/.config/systemd/user/companion-memory.service` 与
  `git show <sha>:deploy/authority/isolation/units/companion-memory.service` 一致；`journalctl _UID=$(id -u companion)` 里记忆
  worker 启动行是 `Incremental memory maintenance ready`，没有 `Memory maintenance failed`。
- 回退到 7b **之前**的版本：库里还待清理的任务旧版本照样看得到（`cleanup_jobs` 表没变；确认表在 metadata 键
  `cleanupAcks` 里，旧 Authority 不读它），旧记忆 worker 走旧路径——停三个服务、离线清理、向 operator API 确认——把它
  清完，已经确认过的一方被再清一遍也无害（每一步幂等）。所以 `memory-worker.json` 里的 `base`、`operatorTokenFile`
  （以及 staging 写的 `operatorPort`）不要删，旧 worker 要读；回退时 companion-deploy 会连旧版本的 unit 一起装回去。
- 回退后再升级：旧版本期间由旧 worker 确认完的任务已是 `complete`，新版本不再处理；仍待清理的任务由新版本的三个
  服务按上面的流程接着做（参与方每次从任务本身算出，旧版本创建的任务也一样）。
- staging 的升级 → 回退 → 再升级覆盖这两个方向：升级后和再升级后各重放一遍 F1、F2（见上表）；另有三步把一个待清理任务
  带过回退再前滚——`forget-pending-before-rollback`（新版本下忘记一条受影响的他人会话只在 QQ 上的记忆——每次忘记都会一起退役她自己在各渠道的会话
  `<渠道>:self`，这些不算；她在微信上醒过（WX6）时也包括 `wechat:self`——先停掉任务涉及的每个渠道的桥，内容服务和执行器确认，
  任务只差这些桥（`bridge:qq`，以及有微信时的 `bridge:wechat`），世界保持暂停）、`forget-pending-under-from`（from 早于 7b——没有 `GET /memory/cleanup/status`——时：回退后旧 Authority 仍把它列为
  待清理，恢复世界被 409 拒绝；from 是 7b 及之后时：回退时启动的 from 版本各桥自己确认（from 没有微信时它不算微信的参与方，只看 QQ 桥），任务由各方关闭、不再有待清理，
  世界仍暂停）、`forget-closes-after-roll-forward`（再升级后新版本的服务确认剩下的部分，任务由各方关闭，世界恢复）。staging 里旧 worker 的真实清理
  路径跑不了（记忆单元被限制为只能用 Unix socket，够不到 operator 端口，且它停的是生产单元名），这一点没有被 staging 验证。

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

## 微信驱动：构建、首次登录、日常、回退

容器定义、隔离和风险见 [deploy/wechat/README.md](../deploy/wechat/README.md)；以下命令**尚未在生产主机上运行过**。项目名 `companion-world-wechat`、容器名
`companion-wechat-driver`，与 QQ 的 NapCat 完全分开：只按这两个名字操作，不 pull、不在主机上 build、不用任何 prune，不碰 NapCat。

### 首次上线前 Agent 做的（无 sudo，不碰生产）

1. 真机校准在 PoC 上通过（[deploy/wechat/calibration/README.md](../deploy/wechat/calibration/README.md)），带本节的版本已按“发布与回退”部署（含 staging）。
2. 在 home-agent-dev 上按该提交构建镜像：`git archive <SHA> deploy/wechat capabilities/wechat/screen` 解到 agent 的目录，放入微信 deb，
   `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock sh deploy/wechat/build-image.sh <UID> <GID>`（`<UID>`/`<GID>` 是 companion 的，`id -u companion`、`id -g companion` 不需要 sudo）。
3. 交给主人这些值：`<IMAGE>`、`<TAR>`（`/home/agent/wechat-image/…tar`）、`<TAR_SHA256>`、`<IMAGE_ID>`，以及在 Mac 上该提交处算出的
   `<COMPOSE_SHA256>`：`node deploy/wechat/prepare.mjs --expected-sha256 <UID> <GID>`。
4. 停掉 PoC 容器（同一个微信号只能一个桌面端在线，生产登录会把 PoC 踢下线）：home-agent-dev 上 rootless 的 `docker compose -f ~/wechat-poc/src/compose.yaml stop`。PoC 的数据留到主人决定删。

### 主人首次上线（一次给全，按顺序在 Mac 终端执行；每条都会问 sudo 密码）

```sh
# 1. 运行目录（以 companion 身份；不启动任何东西）
ssh -t home-agent "sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/deploy/wechat/prepare.mjs'"
# 2. 桥和第二执行器的配置、wechat 凭据（以 companion 身份）
ssh -t home-agent "sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/prepare-wechat.mjs'"
# 3. 核对 tar 的 sha256 后载入镜像，再看镜像 id
ssh -t home-agent 'echo "<TAR_SHA256>  <TAR>" | sudo sha256sum -c - && sudo docker load -i <TAR> && sudo docker image inspect --format "{{.Id}}" <IMAGE>'
# 4. 核对 compose.yaml 的 sha256 后起容器（不一致就不执行）
ssh -t home-agent 'C=/home/companion/.local/share/companion-world-v1/wechat-runtime/compose.yaml; echo "<COMPOSE_SHA256>  $C" | sudo sha256sum -c - && sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" up -d'
# 5. 容器状态、网络隔离、socket
ssh -t home-agent 'sudo docker ps --filter name=^companion-wechat-driver$ --format "{{.Names}} {{.Status}} {{.Ports}}"; sudo docker exec companion-wechat-driver wx-netcheck; sudo ls -l /home/companion/.local/share/companion-world-v1/wechat-runtime/socket'
# 6. 重启 companion 服务，让 Authority 读到 wechat 凭据、桥读到配置
ssh -t home-agent 'sudo companion-deploy start'
# 7. 扫码登录（Mac 项目根；保持运行，扫完 Ctrl-C）
node deploy/wechat/open-login.mjs
# 8. 控制台：暂停世界 → 渠道页“微信主人备注码”填 Z01 → 恢复世界
node deploy/authority/open-world.mjs
```

| 步 | 期望输出 | 失败时 |
|---|---|---|
| 1 | 一行 JSON：`"prepared":true`、`"image":"<IMAGE>"`，`"composeSha256"` 等于 `<COMPOSE_SHA256>` | `WeChat driver preparation refused (<码>)`：什么都没启动，不要删目录，把码发给 Agent。哈希不等：停，告诉 Agent（uid/gid 或版本不对） |
| 2 | `{"prepared":true,"existingWorldPreserved":true,"wechatConfigured":false}` | `WeChat infrastructure preparation failed; no world reset.`：停，告诉 Agent |
| 3 | `<TAR>: OK`、`Loaded image: <IMAGE>`、一行 `sha256:…` 等于 `<IMAGE_ID>` | `FAILED`：不会载入，停，Agent 重新构建。只有 id 不同：rootful 的镜像存储可能另算 id（deploy/wechat/README.md），tar 已 OK 可继续，并告诉 Agent |
| 4 | `…/compose.yaml: OK`，然后 `Container companion-wechat-driver Started` | `FAILED`：compose.yaml 被改过，**不要起容器**，告诉 Agent。compose 报错：把报错发给 Agent（里面没有密钥） |
| 5 | `companion-wechat-driver Up … 127.0.0.1:6080->6080/tcp`；10 行 `closed` 和 `NETCHECK PASSED`；`srw------- 1 companion companion … driver.sock` | 状态 `Restarting`：`ssh -t home-agent 'sudo docker logs --tail 30 companion-wechat-driver'`（只有入口和驱动的元数据行），发给 Agent。`NETCHECK FAILED`：先停容器（见下文“日常”），告诉 Agent |
| 6 | 健康检查通过（同“发布与回退”第 2 步） | 自动回退时按“发布与回退”第 3 步诊断 |
| 7 | 终端打印一次性密码（8 位）、浏览器打开登录页；在 noVNC 输入密码，用小号手机扫码并确认；然后在客户端里：关闭全部消息通知、发送键设为 Enter、浅色主题、主窗口最大化、关闭自动更新提示；Ctrl-C 后打印 `Login window closed; the password is void.` | `LOGIN_WINDOW_NOT_OPENED`：容器没在跑，回第 5 步。`PORT_6080_OCCUPIED`：本机 6080 被占（常见是 PoC 的隧道），关掉再试。Ctrl-C 后关闭失败：照提示手动执行 `wx-vnc stop` |
| 8 | 渠道页显示已配置、已连接、已登录 | 恢复被拒：按页面提示；绑定被拒：世界没暂停 |

之后 Agent 只读核对（无 sudo）：`ssh home-agent 'journalctl _UID=$(id -u companion) --since -15min --no-pager | grep -i wechat | tail -n 20'`，
`ssh home-agent "ss -Hltn | grep ':6080 '"`（只应是 127.0.0.1）。第一轮真机实测（主人在微信和 QQ 各发一句、连发 5 条、断网 1 分钟）按上线计划进行，测试消息按 AGENTS.md 先获批准。

### 日常

```sh
C=/home/companion/.local/share/companion-world-v1/wechat-runtime/compose.yaml   # 以下都在 ssh -t home-agent '…' 里执行，先核对哈希
echo "<COMPOSE_SHA256>  $C" | sudo sha256sum -c - && sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" restart   # 重启（微信会重启，可能要重扫）
echo "<COMPOSE_SHA256>  $C" | sudo sha256sum -c - && sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" stop      # 停
sudo docker logs --tail 50 companion-wechat-driver                                                                                          # 只有元数据
```

- 掉线（控制台渠道页显示未登录）：`node deploy/wechat/open-login.mjs` 重扫。只在控制台看状态，不推送提醒。
- 微信或驱动崩溃：容器自己退出，`restart: unless-stopped` 拉起；主机重启后 Docker 自动拉起。
- `<COMPOSE_SHA256>` 随版本和 companion 的 uid/gid 定，不变就一直用同一个；忘了可在 Mac 上该版本处 `node deploy/wechat/prepare.mjs --expected-sha256 <UID> <GID>` 重算。

### 换镜像（驱动或 Dockerfile 有改动的版本）

新版本的 `deploy/wechat/prepare.mjs` 里 `IMAGE` 换了标签。版本按“发布与回退”部署后：Agent 照首次上线前第 2、3 步给出新值；主人做第 3 步（载入新镜像），然后
以 companion 身份 `…/deploy/wechat/prepare.mjs --upgrade`（期望 `"upgraded":true`，`composeSha256` 等于新的期望值；只改 compose.yaml 和标记，不动密钥和数据），
再做第 4 步（容器按新镜像重建，微信会重启，可能要重扫，扫码用第 7 步）。

### 回退

- 只回退 release（`sudo companion-deploy rollback`）不动容器：驱动接口没变，旧桥照常用它。回退到没有微信单元的版本时，桥随单元快照删除，驱动空转；要停就用上面的 `stop`。
- 镜像也要回到旧的：回退 release 后以 companion 身份运行回退后版本的 `deploy/wechat/prepare.mjs --upgrade`（写回旧 `IMAGE`；旧镜像还在，因为从不 prune），
  Agent 按旧版本算出 `<COMPOSE_SHA256>`，主人做第 4 步。
- 整个撤掉：核对哈希后 `sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" down`（删容器和项目网络；`wechat-runtime/` 里的登录数据、密钥都留着）。
  删除登录数据或密钥要主人另外决定；PoC 的数据同理。

## 数据库迁移

Authority 是唯一写库方。表结构变更一律登记在 `authority/src/migrations.js` 的 `MIGRATIONS`
（当前三条：m1 `group-chat-tables`，群聊的两张空表 `conversation_flags`、`group_members`；m2 `self-records`，她的心情、随笔和读过看过的记录从 metadata `initiative` 搬成 `memory_items` 行并加一个索引；m3 `diary-tokens`，私密日记分词表 `diary_tokens` 并回填）。Store 打开数据库时应用尚未应用的条目：全部待应用条目在一个事务里
执行，记入台账表 `schema_migrations`（第一条迁移时才创建）；任何一条失败则整批回滚、Authority 拒绝
启动（日志带 `MIGRATION_*` 码），companion-deploy 健康检查失败后自动恢复上一版。

规则（代码里的 additive 检查会拒绝违反前四条的迁移）：

- 只追加：id 从 1 连续递增，已发布的条目不改不删。
- 只做加法：新表、新索引、给旧表加可空或带默认值的列。不删、不改名、不重定义已有的表/列/索引，
  不改 user_version 与 application_id，不改写已有行。这样被替换的旧版本仍能打开迁移后的库
  （`inspect()` 在 user_version 2 下只要求必需的表存在，容忍多出的表和列），`rollback` 无需恢复数据。
- 给旧表加列必须声明 `rollbackLevel: 1`。旧版本的 INSERT 具名列之后（`ROLLBACK_LEVEL` 1，即带有
  `authority/src/migrations.js` 的版本）才不受加列影响；生产的 7987e8b 及更早版本按位置插入，表一加列写入就全部失败。
  预检在 `current` 的回退级别不够时以 `MIGRATION_ROLLBACK_UNSAFE` 拒绝部署。所以：**在生产跑过
  一个含具名列的版本之前，只能建新表/新索引，不能给旧表加列。**
- 迁移只做结构变更，不放耗时的数据回填。例外须主人批准：m2、m3 是主人批准的数据搬迁（量小：各列表原本最多 30 条，私密日记一天一篇），
  只插入新行、不改旧行，metadata 里的旧列表原样留着；回退时旧版本读 metadata（这一版双写最新 30 条，下一版去掉）。
- 加一条迁移：在 `MIGRATIONS` 末尾加 `{ id, name, up(db) { db.exec(...) } }`（name 为小写短横线），
  在 `authority/test/` 补它的测试（测试用 `new Authority({ file, migrations })` 注入列表），
  CHANGELOG 写明。迁移属于数据迁移，按 AGENTS.md **须先经主人批准才能登记和发布**；交付部署命令时
  写明这次会应用哪些迁移（staging 预检输出的 `MIGRATION_PENDING` 行）。

迁移前备份：只要有待应用的迁移且数据库不是本次新建的，先用 `VACUUM INTO`（由持有写锁的同一连接
执行，一致）备份到数据库旁的 `migration-backups/`，生产为
`~companion/.local/share/companion-world-v1/authority-data/migration-backups/authority-m<迁移前>-m<迁移后>-<UTC时间>.sqlite`，
目录 0700、文件 0600，校验（quick_check）通过后才迁移；备份失败则不迁移并拒绝启动
（`MIGRATION_BACKUP_FAILED`）。只保留最近 3 份。没有登记迁移或没有待应用迁移时不读不写、不备份。

预检（`ops/preflight.mjs`，只读；Authority 运行时持有写锁，预检用 `immutable=1` 无锁读取）：
新包打不开现有库 → `SCHEMA_ERROR` / `DATABASE_UNREADABLE`；库里有新包不认识的已应用迁移（库比包新，
回旧版本应当用 `rollback` 而不是 deploy 旧包）→ `MIGRATION_UNKNOWN`；有待应用迁移时逐条给出
`PREFLIGHT WARN authority-db MIGRATION_PENDING m<id>-<name>`，并检查备份目录可写
（`MIGRATION_BACKUP_UNWRITABLE`）、剩余空间不少于两倍库大小加 16 MiB（`MIGRATION_DISK_SPACE`）
和上面的回退级别。注意 companion-deploy 是先询问 y 再跑预检，待应用迁移要在交付时事先告知。

staging 验证（`migration-drill (copy)` 步骤，工具 `deploy/staging/migration-drill.mjs`，不进 release）：
停掉 staging 单元复制一份数据库再启动，然后只对这份副本操作：用 to 包的 Store 注入一条建
`staging_drill_*` 表的测试迁移，断言先有备份（0600、文件名带版本、不含新表）、迁移已应用并记入台账、
重开不重复应用；再用 from 包的代码打开迁移后的副本并完成一次 observe → submit → 审核写入。
from 包的回退级别 ≥ 1 时再演练一轮「给旧表加列」，否则跳过并在摘要里注明。随后的
`rollback (to from)` / `smoke-from` 在真实 staging 数据根上验证旧版本可用。本机：
`node --test authority/test/migrations.test.js deploy/staging/migration-drill.test.mjs`。m2/m3 的逐条一致、只跑一次、备份和回退期间新记录的收回在
`authority/test/self-records.test.js`。

用备份手工恢复（**需主人批准并由主人执行**；会丢失备份之后的全部写入，只在迁移确实损坏了数据时用——
单纯回退版本不需要恢复）：

```sh
# 1. 停服
ssh -t home-agent 'sudo companion-deploy stop'
# 2. 以 companion 身份换回备份；现库（以及若存在的 -journal）改名保留，不删除
sudo -u companion -H bash -c 'cd ~/.local/share/companion-world-v1/authority-data && ls -l migration-backups && T=$(date +%Y%m%dT%H%M%S) && mv authority.sqlite authority.sqlite.before-restore-$T && { [ ! -e authority.sqlite-journal ] || mv authority.sqlite-journal authority.sqlite-journal.before-restore-$T; } && cp -p migration-backups/<备份文件名> authority.sqlite && chmod 600 authority.sqlite'
# 3. 回到迁移前的版本（留在新版本上启动会再迁移一次）：
ssh -t home-agent 'sudo companion-deploy rollback'   # current 仍是新版本时；它会启动旧版本
ssh -t home-agent 'sudo companion-deploy start'      # 健康检查失败已自动恢复到旧版本时
```

一次性维护命令须以 companion 身份运行（需要人类 sudo，并按 AGENTS.md 先获批准）。
全新主机上用户在自己的账号下执行：

```sh
# 已在 home-agent 验证：
sudo -u companion -H bash -c 'cd ~ && N=~/.local/opt/companion/bin/node R=~/src/companion/current/ops && $N $R/bootstrap.mjs && $N $R/prepare-memory.mjs && $N $R/prepare-content.mjs'
# 她的工作区（已有世界重跑 prepare-conversation：建 <数据根>/workspace 0700、写 operator/workspace.json 0600，
# 保留 caller token、会话、已有文件和运维调低的 maxBytes；之后须 sudo companion-deploy start 重启两个执行器才读到。
# 不跑则工作区时间照常给，但工具回“你的工作区现在用不了”。忘记不删除工作区里的文件；要删用控制台的清空（下次醒来时执行））：
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/prepare-conversation.mjs'
# 房间凭据（未在 home-agent 上运行过；staging 每次都跑）。已有世界补这一步后须 sudo companion-deploy start 重启：
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/prepare-room.mjs'
# NapCat prepare：只写配置/token（含 qq-runtime/private/onebot.token），不启动容器；首次 start 前必须运行
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/deploy/qq/prepare.mjs'
```

单独运行时的各命令：

```sh
# 仅全新数据根不存在时；已有世界禁止重跑 bootstrap：
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/bootstrap.mjs
# 已有世界只补对应基础设施，保留 Key/人格/绑定（bootstrap 已含 conversation 配置）：
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-memory.mjs
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-content.mjs
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-conversation.mjs
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-room.mjs
# 微信（可选，见「发布与回退」第 6 步；之后须重启）：
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-wechat.mjs
```

全新主机顺序：用户安装私有 Node（deploy/vm/install-runtime.sh，不再安装 DSH/pnpm）→
首次 `companion-deploy deploy`（不启动服务）→ 以 companion 身份运行 bootstrap、prepare-memory、
prepare-content、prepare-room（可选，不跑则房间没有数据）和 NapCat prepare（`deploy/qq/prepare.mjs`，否则 companion-qq 因缺 onebot.token
反复退出）→ `sudo companion-deploy start`。旧 DSH 会话历史不迁移，长期记忆在 Authority。

首次安装（用户在生产主机上执行一次）：

```sh
sudo install -d -o root -g root -m 0700 /var/lib/companion-deploy
# 二选一。可直连 GitHub 的主机：
sudo git clone --mirror https://github.com/chai-yinfeng/big-fat-fish.git /var/lib/companion-deploy/mirror.git
# home-agent 需经本机代理访问 GitHub，写入镜像自身的配置：
sudo git clone -c http.https://github.com/.proxy=http://127.0.0.1:7890 --mirror https://github.com/chai-yinfeng/big-fat-fish.git /var/lib/companion-deploy/mirror.git
```

companion-deploy 运行 git 时设置 GIT_CONFIG_NOSYSTEM 并使用自己的 HOME，只有镜像仓库本地
配置生效，所以代理必须用 `clone -c` 写进镜像，不能放在 /etc/gitconfig 或 ~/.gitconfig。

之后以及每次 companion-deploy 有改动时，按顺序升级（用户执行；<SHA> 是 main 上
已审阅的提交，Agent 给出该提交的期望 sha256）：

```sh
# 1. 更新镜像
sudo git --git-dir=/var/lib/companion-deploy/mirror.git fetch --prune
# 2. 可选：先读一遍脚本
sudo git --git-dir=/var/lib/companion-deploy/mirror.git show <SHA>:deploy/authority/companion-deploy/companion-deploy | less
# 3. 从 <SHA> 安装
sudo sh -c 'git --git-dir=/var/lib/companion-deploy/mirror.git show <SHA>:deploy/authority/companion-deploy/companion-deploy > /usr/local/sbin/.companion-deploy.new && chmod 0755 /usr/local/sbin/.companion-deploy.new && mv /usr/local/sbin/.companion-deploy.new /usr/local/sbin/companion-deploy'
# 4. 与 Agent 给出的期望值比对
sha256sum /usr/local/sbin/companion-deploy
```

代码撤销优先用 git revert <commit> 并检查后提交；不要擅自重写已公开历史。
Git 管理代码版本，不替代数据库迁移策略，也不备份平台登录态与用户录音。
