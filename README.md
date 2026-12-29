# 大肥鱼 · big-fat-fish

独立 Companion 项目：同一人格、世界与记忆，通过 QQ 等渠道与用户身边的家人朋友
（最多约 20 人）交互。当前版本 0.10.0（见 [CHANGELOG](CHANGELOG.md)），Node.js ≥24。

## 当前产品

| 目录 | 职责 |
|---|---|
| authority | 唯一世界、人格、记忆权威及用户 operator API |
| console | 独立世界控制台（同源 operator 入口） |
| capabilities/conversation | 执行契约与基于 pi-agent-core 的对话执行器服务（companion-conversation） |
| capabilities/qq、media、speech、memory | 渠道、受控素材、本地文件语音与记忆维护 |
| capabilities/wechat | 微信渠道：桥的平台部分（`bridge.js`）和读官方 Linux 客户端屏幕的驱动 `screen/`（wxscreen） |
| capabilities/channels | QQ 和微信两个桥共用的流程（见该目录 README），和渠道说明书：每个渠道一份静态声明（能发什么、有没有好友关系、回执是否可靠、系统提示里的渠道段），入口 `index.js` |
| capabilities/providers | 能力声明（注册表）：每个能力一份数据声明，入口 `index.js`；额度账本、控制台花费页和模型工具 `companion_activity` 读它。`video/` 另有实现：看对方在私聊里分享的视频；`task/`：私聊里交办的活（见各目录 README） |
| model-gateway | 私有模型出口及预算，不拥有角色记忆；所有付费供应商的 Key 只在这里（`providers/` 放供应商适配，目前为空） |
| deploy | 完整发布与运维入口；不可直接修改正式版本目录 |
| room | 房间：占位画的静态页（`node room/serve.mjs` 本机预览，默认假数据）；发行包里作为用户单元 `companion-room.service` 读 Authority 的只读出口 `GET /v1/room`，书桌上的笔记本凭本人的“日记口令”读她写给这个人的明面日记（`POST /v1/room/diary`），只听回环、经 tailscale serve 在 tailnet 内访问，见 [room/README.md](room/README.md) |

文字、语音识别、图片描述（表情包按图片只看一次）、授权素材回发、她自己的表情库（只收主人给的）与本地 TTS（Qwen3-TTS）已有实现；QQ 小表情能收，发送默认关闭。

当前限制：
- 对话执行器只经私有 model-gateway 访问 DeepSeek。
- Qwen3-TTS 只用 speaker-file 条件，参考转写不参与合成（不是完整 ICL 克隆）。
- 合成音色由 operator 上传参考录音登记（可多个、设默认）；使用范围（内部/可公开）目前只记录，不强制。
- 多人私聊：机器人的 QQ 好友可各自私聊（最多准入 40 人，按不同的人计），彼此记忆隔离；群临时会话不接。QQ 群聊（阶段 2）：只在主人在控制台“渠道”页逐个启用的群里，被 @、被叫到名字或被引用她的话时才回；默认一个群都不听，她也从不主动在群里开口（见 ARCHITECTURE.md“群聊”）。NapCat 的群相关字段还没有在真机上核对过，第一次往真实群里发消息前要主人单独批准。身份、长期记忆和“她先开口”不绑定 QQ（记忆按人共用、对话按渠道分开，见 ARCHITECTURE.md），生产上 QQ 和微信两个渠道都在运行（见下一条）。主动行为：控制台“主动行为”页的“对我试一次”（目标只能是主人本人，发到主人最近说话的渠道）；醒来（多数是她自己的时间：上网、看视频、在工作区里做东西；其余是想到人的时候，决定要不要去某人的私聊里说一句；开关默认关，主人在控制台打开；每人开关默认都开，主人可逐个关）；定时任务（答应某人到点提醒、她自己定的事，见 ARCHITECTURE.md“定时任务”）；另有到每日花费上限、保险命中时给主人的固定提醒（不调模型）。后台任务框架已有（做完后她在登记人的私聊里说一声，或随对方下一条消息带上），任务是看视频：任何已准入的人在自己的私聊里发一个视频链接，她用 `companion_activity` 去看（yt-dlp 取音频、本地语音识别、模型摘要成一份标明“机器整理”的笔记），做完在那个人的私聊里说一句；排队上限所有人共用，公共缓存不记是谁分享的，主人放了 Cookie（`operator/secrets/video-cookies.txt`）时先取平台字幕、取不到再用语音识别，画面只在对方问起或视频没有人声时看几张静帧，站点规则由主人写在数据根（没写就是关的），生产上还要主人先装 yt-dlp。
- 微信（`capabilities/wechat`，私聊和群聊）：桥随发行包发布，屏幕驱动在单独构建的容器镜像里，2026-12-12 起在生产上运行。现在是驱动 0.6.0：能点开图片看、认表情、看引用、读语音转写、看卡片和文件名、读文件内容、拿链接网址，能发文件（点开图片和发文件还没在真机上验收）。QQ 开发暂停，QQ 桥仍在运行。
- 图片生成、Live2D 未启用；房间已进发行包（占位画；只在 tailnet 内访问，上线步骤见 room/README.md），是否已在生产启用以部署记录为准。

## 开发

在本项目根执行，不依赖 Playground 的目录位置：

```sh
# 本地依赖只装在开发 checkout，不安装到正式运行时（release 里是打包后的单文件）。
pnpm --dir console install --frozen-lockfile --ignore-workspace --ignore-scripts
npm --prefix capabilities/conversation ci --ignore-scripts

git config --local core.hooksPath .githooks
node --run test:qq       # 按变更选择模块，不默认每次全测
node --run test:conversation
node --run test:speech
node --run build:console
node --run test          # 迁移、跨层变更或发布前
```

日常开发和文档目录见 [docs/DEV_WORKFLOW.md](docs/DEV_WORKFLOW.md)，发布与回退（stage-release → companion-deploy）见 [docs/RELEASE.md](docs/RELEASE.md)。
架构见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 数据与发布

Git 只维护源码、锁文件和公开开发文档。密钥、模型、运行状态、参考录音、
构建产物与本地 notes 不进入 Git；克隆源码不会复制生产世界或 QQ 登录态。

开发 checkout 与正式 release/data 分开。发布器拒绝覆盖现有产物，并记录
干净 Git commit 和逐文件摘要；发布/回滚须有明确授权和可核对版本。
clone、安装开发依赖或跑测试不会恢复世界、发 QQ 消息或付费。
