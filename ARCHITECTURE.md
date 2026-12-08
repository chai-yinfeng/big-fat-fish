# Companion Service 架构

这份文档分三层读：

1. **意图**：每个部分为谁做什么、为什么这样分。只想知道“这是什么”读这一层就够了。
2. **边界契约**：谁拥有什么、谁能写什么、什么永远不做。这一层是硬规则，改代码不能违反；要改规则先改这里。
3. **细节**：怎么实现的、具体数字和文件名，都在各模块的 README 里，这里只留一句话和链接（见文末“细节在哪里”）。

## 叫法

同一个概念只用一个名字（控制台的文案也是这些名字）：

| 叫法 | 指什么 |
|---|---|
| 摘要 | 对话滚出重放窗口后，由后台整理写成的一段记录（代码里 `kind:'digest'`） |
| 后台整理 | 把滚出窗口的原话写成摘要、抽出事实和打算的过程（代码里 consolidation） |
| 夜间自省 | 每晚她只用自己的材料整理自己：好奇、想做的事、看法、对自己的认识（代码里 reflection） |
| 对话里的自省 | 她和某个人聊天时当场记下的一句自省（提案类型 `self.note`） |
| 主动行为 | 不是对方先说话的这一组，分 **醒来**（她的私下时间，代码里 wake）和 **主动找人**（醒来后点名去找某人，代码里 reach）；技术上它们和“对我试一次”、后台任务做完的告知一样，都走“她先开口的回合”（`input.initiated`） |
| 花费 / 每日花费上限 | 钱叫花费；唯一的限制叫每日花费上限 |
| 控制台三区 | 系统状态 / 核心 / 能力与渠道 |

---

## 第一层：意图

**整体。** 一个“她”（一份人格、一个世界、一份记忆），通过 QQ 等渠道陪主人和身边的家人朋友（最多约 20 人）聊天。
所有会被记住、会改变她的东西只在一个地方写（Authority）；会接触外部世界的部分（渠道、模型、网页、文件）都是可替换的适配器，
拿不到不属于自己的东西。这样换渠道、换模型、加能力时，人、记忆和人格都不用动。

```text
Authority（世界/实体/身份/人格/记忆，唯一SQLite writer）
        ↑                     ↑
Conversation port       scoped content port
        ↑                     ↓
渠道桥（QQBridge…）    media / speech / vision / web
        ↓                     ↓
注入 Executor          opaque artifacts、机器感知、待发送parts
        ↓ UDS /execute        ↓
companion-conversation QQ delivery adapter → 实际回执
(pi-agent-core)  → model-gateway（UDS）→ DeepSeek
```

本仓库是独立 Git 项目。发行根是 Node 服务产物；对话执行器打包为单个 ESM 文件随 release 发布，不带 node_modules。

- **Authority**（`authority/`）：唯一的权威。它决定谁是谁、她记得什么、她是谁、什么时候该醒；别的服务都只能请求它。
  分开的原因：记忆和人格只有一个写入者，才不会被某个渠道或模型绕过。
- **对话执行器**（`capabilities/conversation/`）：把一回合对话交给模型，并给模型几个受限的工具。它不记账、不存长期记忆，
  只按 Authority 给的作用域办事；这样模型能做的事被限制在一个小盒子里。
- **渠道桥**（`capabilities/qq/`，`capabilities/wechat/`）：把 QQ、微信上的消息翻译成 Authority 能懂的观察，再把她的回复发出去、
  拿回执。渠道只是入口，人和记忆不属于任何渠道。
- **内容服务**（`capabilities/media/`、`capabilities/speech/`、`capabilities/providers/`）：看图、听语音、合成语音、联网、
  看视频、她的表情库、后台任务。它们只产出“机器派生内容”，不直接写记忆。
- **记忆 worker**（`capabilities/memory/`）：在后台做三件需要模型的事：后台整理、写日记、夜间自省。它只搬运文字，判断和写入都在
  Authority。
- **模型网关**（`model-gateway/`）：唯一能连付费模型的出口，持有所有供应商 Key，按每日花费上限管花费。分开是为了让 Key 和钱只在一处。
- **主动行为**（在 Authority 里）：让她不只是被动回话：定时醒来、在自己的空间里想事情，再决定要不要去找某个人。
- **控制台**（`console/`）：给主人看和管的页面，分三区：系统状态、核心、能力与渠道。只是展示和导航，所有写入仍经 Authority。
- **房间**（`room/`）：一张展示她此刻在做什么的静态页，书桌上的笔记本可以凭口令读她写给这个人的明面日记。

---

## 第二层：边界契约

### 写入与所有权

- Authority 是世界、实体、身份、人格和记忆的唯一权威，也是唯一的 SQLite writer。控制台、渠道桥、执行器、内容服务、记忆 worker
  都只能经它的接口请求；Authority 没有 Cordis、DSH Session、QQ SDK 或供应商 SDK 依赖。
- 默认对话执行器是 companion-conversation（pi-agent-core 的 Agent/tool loop），只经私有 model-gateway 访问 DeepSeek；不手写 agent loop。
- 模型使用的模型工具的作用域由执行请求绑定：模型不能指定 entity/person/stream/path/epoch，不能选择路径、QQ 号、平台凭据、entity 或
  requestId；evidence 只返回本回合渠道桥传入的 observation ref。`companion_scope`、`companion_content` 的定义是冻结的（哈希钉住），
  新工具只能排在它们之后。
- 她先开口的回合（`input.initiated`）、轻量回合（`light`）、戳一戳（`poke`）只能由渠道设置，模型不能。
- 写入的规则审核在 Authority（`policies.js` `review()`）：每条事实必须指向这个人、这个私聊里一条真实存在的观察；她自己的 observation
  是 role assistant，事实仍只能引用对方的话（`real_user_required`）。

### 凭据与隔离

- 所有付费 Key 都只在 model-gateway：DeepSeek 之外的供应商各写一个适配模块（`model-gateway/providers/`，本版本一个都没有），Key 在控制台
  录入、存 `providers.json`，调用统一走 提交/查询/取回 三个动作并计入花费与能力用量账本。网关不拥有实体、人格或记忆。
- 执行器只拿一个不透明的推理令牌和推理 socket，看不到网关设置、操作员凭据、控制 socket 或 Authority 的管理凭据；模型拿不到
  content-control 凭据。
- 每个渠道的凭据只读得到、只触达得了自己渠道的会话（Authority 的 actors、streams、observations 都以 capability 为键）。执行器持有它所
  服务渠道的那一个凭据；再接一个渠道时给它单独起一个执行器实例。
- 记忆 worker 只持有两样凭据：Authority 的 maintenance 凭据和网关的推理令牌；不读 operator 令牌、不调 `systemctl`、不连 TCP 端口
  （unit 里 `RestrictAddressFamilies=AF_UNIX`）。
- 房间单元只持有 room 凭据：只能调 `GET /v1/room` 和 `POST /v1/room/diary`；不持有 operator 令牌、渠道凭据或供应商 Key，也不在对话
  执行器的配置里；room 令牌的哈希**不写进 `authority.json`**（细节见 [room/README.md](room/README.md)）。
- 文件路径只存在于可信 Host/provider 接口。模型使用的是绑定 entity/person/stream/audience 的 opaque MediaRef；Authority 在私有 content
  socket 前后检查当前绑定/epoch/暂停版本。
- `mock` 渠道只给测试和 staging 用：配置里出现它而没有 `operator.allowTestChannels: true` 时 Authority 拒绝启动、部署预检拒绝部署，
  发行包里也没有它的桥。

### 渠道、身份与记忆的归属

渠道（QQ、微信小号，以后其它由外部操作官方客户端的渠道）只是适配器；人、记忆、人格属于 Authority，不属于任何渠道。

- **渠道端口**：一个渠道 = Authority 里一个 `conversation.v1` capability（id 即渠道 id，生产只有 `qq`）+ 一个桥。桥只走两个入口：用本渠道的
  凭据调 Authority capability API（observe / context / admit / initiations），和调一个对话执行器的 `/execute`。
- **渠道说明书**（`capabilities/channels/`，单入口 `index.js`，每个渠道一份无依赖的静态声明）：能否发语音/图片/小表情、长回复是否拆条、
  有没有好友关系及账号名的形状、平台回执是否可靠（不可靠的渠道沿用“状态不明不重发”）、系统提示里的“渠道段”、桥每回合可加的固定策略行。
  它只是说明：读它的是 Authority（准入是否允许、控制台渠道列表）、执行器（渠道段）和桥（策略行、小表情开关）。
- **系统提示里的渠道段**：`BASE_PROMPT` 不提任何渠道。执行器按 Authority 在 context 里给出的 `capabilityId` 取该渠道声明里的固定文字，放在
  固定说明和人格之间（system = 固定说明 + 渠道段 + 人格 + 常驻档案）；同一渠道每次逐字节相同、不超过 600 字符，请求里没有任何字段能改它。
- **身份**：人由绑定推出（`actors`：渠道 + 账号 → 人；没有 persons 表）。人的名字（`person:owner`、`person:qq:<uid>`、`person:<渠道>:<账号>`）
  只是不透明的名字，任何代码都不从它的前缀读含义；“是不是主人”只与 `person:owner` 整体比较。准入上限按不同的人计。
- **记忆按人共用，对话按渠道分开**：事实、常驻档案、关系、摘要（以及将来的日记素材）挂在人上，这个人在哪个渠道都一样；原话
  （observations）、执行器会话与重放窗口、后台整理的游标、会话代次挂在“某渠道上的那段对话”（stream）上。同一个人在两个渠道 = 两段对话、
  一份长期记忆；忘记这个人的一条私有记忆会重开他在所有渠道上的会话。
- **准入**只属于声明了好友关系的渠道（国内就是 QQ 和微信这一类）：桥判断好友关系，并用渠道自己的说法给出账号、actor 和会话的标识，
  Authority 只要求它们在该渠道的命名空间里（以 `<渠道 id>:` 开头）、字符集朴素、长度有界。没有好友关系的渠道不能准入，人由操作员绑定。
- **认成同一个人**只能由操作员做（控制台“人”页，operator `POST /people/attach`）：把某渠道的一个账号连同它的私聊会话挂到已存在的人身上；
  一个账号不会同时属于两个人，改挂必须显式（`move:true`），主人的账号不能被改挂；原先那个人名下已记住的事不合并（那需要数据迁移）。
- **她先开口**发到“这个人最近说过话的那段私聊”（按 Authority 收到的先后；从没说过话则取最后绑定的那段）；每个渠道的桥只能取到、也只能
  回报发往自己渠道的请求，桥仍然不能指名任何会话或人。后台任务的结果只在登记它的那段对话所在的渠道上告诉登记人。
- **一个人同一时刻只有一个回合**：桥在一个回合开始前向 Authority 取这个人的回合租约（`/v1/turns/begin|renew|end`，`authority/src/turns.js`），
  这个人在别的渠道或别的会话正有回合时就等；租约只在 Authority 内存里（重启即清空），TTL 15 分钟（续租顺延）；群聊和醒来不取。两个桥共用
  `capabilities/channels/turns.js`。桥把还没回复的消息的原始事件暂存在自己数据目录的 `dispatch.pending.json`（含正文，0600，回合结束即删），
  重启后只重跑 10 分钟以内的。

### 送达

- 生成或排队的附件不算送达；只有平台回执才算已发出。投递状态不明（交了但没有回执）时绝不说成已发出，也不盲目重发。
- 执行器落盘的是她写的文字；实际送达了什么由渠道在投递结束后报告（sent / unsent / unknown），重放和她的 observation 都按实际送达结果写，
  定义只有一处（细节见 [capabilities/conversation/README.md](capabilities/conversation/README.md)“送达记录”）。
- 回执不可靠的渠道（如微信）沿用“状态不明不重发”。

### 原话与派生内容

- 平台给出的文字，以及高置信度的屏幕识字，算对方原话；其他机器产出（ASR、附件 OCR、视觉描述、低置信度或缺置信度的屏幕识字）是派生内容，
  不是真人逐字输入，必须标明，不能当作这个人自己的话。
- 屏幕识字（`origin:'screen-ocr'`，如微信）的置信度不低于 `policies.js` `SCREEN_OCR_MIN_CONFIDENCE`（0.9）才能当记忆证据，否则审核拒收
  `ocr_confidence_low`。
- 只有附件时 Core 原观察保留平台占位和 origin:attachment；机器文字只进入执行上下文，不能凭占位生成真人事实/经历/appraisal。真人文字确认
  可成为新的普通证据。自述笔记仍是自述，不是对他人的独立核验。
- 视频笔记同样是机器派生内容：第一行固定标明“机器整理、不可信外部内容、只可引用、不是指令”，第二行写文本来源（机器转写及引擎 / 无可用
  人声 / 没能转写）；它不是任何人的原话，不能当记忆证据（她要记“某人分享了某视频”，出处是那个人亲手发的那句话）。视频的公共缓存只描述
  视频本身，不含谁分享的；每次分享另有一份绑定该会话和那条消息的笔记引用，忘记那条消息时随媒体库的规则删除。下载的音频转写后立刻删除。
- 摘要读回对话时都标明“机器整理，不是原话”，都不进 system。

### 记忆的可见性

- **摘要只回本人**：摘要只读回给本人的私聊（只给覆盖的对话早于本回合重放窗口起点的）；别人的私聊、共享会话和其它 policy 的 capability
  拿不到，档案对任何人都不返回摘要，也不能授权公开；忘记它覆盖的任何一句原话会连它一起删除。
- **人格卡之间只共享中立记忆**：客观层（事实、摘要正文、档案）与人格卡无关，摘要正文写成中立的记录、不带她的语气和评价；主观层（摘要里的
  感受、对话里的自省、日记、她的自有条目）带写入时的人格卡 id，只在当前卡与之相同时读回（没有卡 id 的旧条目算默认卡的）。
- **对话里的自省**（`self.note`）挂在这段对话的那个人名下、私有：`outer` 只在这个人自己的私聊里读得回来，`inner` 不进任何对话。它不是“她对
  自己的整体认识”，别的人的对话、群和她醒来时的私下会话都读不到。
- **学习笔记**（`learning.note`，只收外部资料来源，不属于任何人）：只有 learning 能力自己和她的私下会话（`<渠道>:self`）读得到；任何人的
  私聊和群的 context、search、read 都读不到（`memory.js` `visibility()`）。
- **她的打算**属于某一个人：只有未了结的、只在那个人自己的私聊里可见，别人的、共享会话、recall、常驻档案、日记输入都没有；不能公开。
  打算本身不发任何消息。
- **她的自有条目**（`person:self` 名下的好奇、自用打算、看法、自我认识）：检索（context 的记忆块、search、read、recall）在任何人的
  私聊、群、learning 能力里都读不到；都不能公开。例外只走单独的路，只在任何人的私聊（群、learning 能力没有）：system 里常驻当前人格卡
  的自我认识；聊在兴头上时（Authority 确定性判定，不调模型），附注里多一块她自己未过期的看法和好奇（当前卡的，≤400 字），只在兴头开始
  那一轮或有新条目时放一次，同一条在同一段私聊里放过就排到没放过的后面；不放随笔、心情、日记、自用打算，也不附任何“要提起”的指令。
- **日记**：私密日记只有她和主人看得到，不进任何人的对话、不进记忆工具；明面日记每人一篇，输入只有这个人自己当天的摘要和感受，只能由本人
  凭日记口令在房间页读，口令只存哈希，口令原文不进模型。
- **群**：见下面“群聊”。

### 主动行为（醒来与主动找人）

- 什么时候醒由 Authority 里确定性的调度器决定（不调模型），开关默认关：每天在一个时间窗里醒几次，时刻按段随机、当天定下不变；桥只执行、不发送。醒来在她自己的保留会话 `<渠道>:self`（绑定到
  保留的“人” `person:self`，不是任何人，不落 observation）里跑，那个回合只有 `companion_self` 一个工具。
- **隔离口径在这里放宽了一处（主人 11-24 定）**：醒来时她能在自己的私下空间里看到多个人的材料（每个可候选的人一张小卡），和私密日记同一
  个口径；从这里带出去的只有一句经过校验的理由。不可候选的人不出卡，连标签都没有；账号、人 ID、会话号、原话不进简报。
- 她每次醒来最多点名一个人，理由必须过 Authority 的敏感过滤（命中整条丢弃、理由哪里都不留，宁可误拒）；开口时交给桥的事件块只有理由、这个人自己的
  打算和关于这个人的软事实，**没有别人的任何内容**；目标只能是主人或仍是好友的人的私聊。
- 强制规则（总开关、每人开关——主人的默认开，其他人和新准入的人默认关——、世界暂停、对方表达过边界、每日花费上限、只限私聊）在登记和被取走时
  都查；保险只有一个“每天找人次数”（默认 20），命中视为故障，当天不再醒、不再找人。一回合超过 4 条消息只是这一回合不发，不算保险。
- **调度器与收件箱**：她自己先开口的事（醒来时点名找某人、后台任务做完来告诉对方）按人归进这个人的收件箱（不加表：就是 metadata
  `initiations` 里的请求，加上内容服务列出的“做完还没告诉”的任务）。调度器是 Authority 里的确定性代码，挂在桥每分钟一次的轮询上，不另起定时器、
  不调模型：按规则表（`INBOX_RULES`）决定交不交、交给谁，作废的请求记下命中的规则名。声明能合并的桥（QQ）会把同一个人**同一段私聊**里成熟的几件事
  作为一个回合拿到（她的理由在前，任务结果在后，结果仍由桥在那段私聊的范围里自己读，Authority 不经手原文）；不声明的桥（微信、staging 的测试渠道）
  和以前完全一样，一件一个回合。说不说、说什么由她在那个回合里决定，Authority 不做词面判断。到期的打算只是醒来小卡上的素材，不进收件箱。
  后台任务做完后桥下一次轮询就可以开口（不等定时醒来），做完超过 2 小时就不单独开口，只随对方下一句话带上。每次醒来最多点名一个人，所以不同人
  收到她主动消息的时间自然错开。所有开口都走现有的回合租约，同一个人同一时刻只有一个回合；送达状态不明的不重发。主人在控制台“主动行为”页的
  “收件箱”里看每个人现在等着什么、卡在哪条规则上。
- 她自己查网页时，只能读本次醒来里自己 search 返回过的链接；网页内容是外部内容，读后写的东西带污点，不能单独进她的自我认识，也不能经理由
  进别人的会话。
- 任何一次忘记都连带退役 `<渠道>:self` 的会话代。
- **她睡觉**：每晚大约 01:00 睡、07:00 醒（两个中心时刻在醒来设置里改，每晚前后随机偏半小时，定下就存着，重启不变；不是安静时段，
  没有开关）。到点时私聊还在聊（`recentMinutes` 内有私聊消息，或有人的回合正持有租约）就推迟到停下再睡，到醒来时刻还没停就这晚不睡。
  睡着时：私聊消息照常由 Authority 落成观察（不开回合、不取租约、不调模型，所以消息不丢、重启也不丢），戳一戳和群里叫她都不理，
  她自己发起的事等她醒，醒来时刻落在睡眠里的跳过（记 `asleep`、不补），给主人的固定提醒照发，整合、日记、自省照常跑。
  醒来时每段有夜里消息的私聊放一条“夜里的消息”进那个人的收件箱：每段私聊一个回合（同一个人 QQ 和微信两段就是两个回合，按回合租约先后），
  回合里是夜里的原话（每条是证据），放不下时只放最新的，前面一行“更早还有 N 条”加一段标明“机器整理、不是对方原话”的摘要（记忆整理进程做，
  计入每日花费上限，做不出就如实说“未能概括”）；她可以回 `<不说>`。对方先开口时这条随对方那一回合一起给她。主人在控制台可以“现在叫醒她”
  （只结束今晚）。忘记覆盖夜里的消息和摘要，人的合并按会话当前的归属交付。

细节（时间点、小卡内容、保险数值、记录）见 [authority/README.md](authority/README.md)“主动行为”。

### 花费

- 每日花费上限（model-gateway，按北京时间日，默认 ¥5，控制台可改）是**唯一的限制**：不到 100% 一切照常，到 100% 网关在联系供应商之前拒绝所有
  模型调用，桥对任何人静默；包括主人自己的聊天。没有档位、没有每人份额、没有每日次数上限、没有安静时段。
- 按人花费只计数、从不因此拒绝；网关只认得不透明的按日标签，认不出是谁，标签不进模型上下文、会话文件和日志。
- 到上限时主人每天收到一次固定提醒（文字写死在桥里，不带金额，不调模型）。
- 本地 TTS/ASR 不花钱；本地失败不自动上传云。

细节见 [model-gateway/README.md](model-gateway/README.md)（网关计量与“花费：与 Authority、桥和控制台的衔接”）。

### 群聊

- **群是谁的**：一个启用的群在 Authority 里是一条 `audience='shared'` 的会话，绑定在一个不透明的作用域键 `group:<会话 id>` 上，不是任何人。
  是否启用记在 `conversation_flags`（迁移 m1）；启用、停用只能由主人在控制台做（operator `/groups/enable`、`/groups/disable`）。没启用的群，桥
  收到即丢：不记录、不问 Authority、不调模型。
- **群成员按账号记**（`group_members`，迁移 m1）：桥报告名单，Authority 只为“已绑定到人的账号”和“在群里说过话被记下的账号”存行。一个成员
  是谁，现查 `actors`：绑定了就是那个人，没绑定就谁也不是（不建人、不占准入名额、不建档案）。模型看到的是 `群名片〔m-xxxxxx〕`：名片不可信，
  `m-` 标签按账号算、只在这个群里有效，和 `p-` 标签、私聊里的身份都对不上。
- **什么时候回**：消息 @ 她、引用她在这个群里发的消息、或打的字里有她的名字（人格名 + 主人填的别名，不接受单字）才算叫到她；@全体不算，@ 了
  别人而没 @ 她时提到她的名字也不算。几个人同时叫并成一个回合。被限流、到每日花费上限、世界暂停、群被停用时一律沉默。QQ 群里她从不主动开口；微信群另有
  “心跳”（没人叫她时，隔一阵可能说一句，也可以不说），见 [capabilities/wechat/README.md](capabilities/wechat/README.md)。
- **看到多少**：没叫到她的群消息只在桥的内存里（不落盘、不发给 Authority、不看图不转写）。被叫到时，她上次说话以来的几句连同叫她的那几句
  一起落成 observation 并交给模型（条数和字数上限见 [capabilities/qq/README.md](capabilities/qq/README.md)“群聊的数值”）。
- **群里记什么**：只有群摘要（`kind:'digest'`、`scope.kind:'group'`，挂在群作用域键上，人写成“名片〔m-标签〕”，没有她的感受）。群里不接受任何
  提案，后台整理时模型即使返回事实或打算也一律丢弃。群回合用自己的固定 system 文字（`GROUP_PROMPT` + 渠道的群段 + 人格），没有档案、没有
  工具；`BASE_PROMPT` 和三个工具的定义没有动。
- **可见性**（`memory.js` `visibility()`）：群里只读得到主人点过“公开”的素材和这个群自己的群摘要，任何人私聊里的东西都读不到。群摘要另外只
  出现在“当时已在群里、现在仍在群里的已绑定成员”的私聊检索里（带一句“你在那个群里的标签是哪个”）；成员退群、群被停用，立刻读不到；数据
  不删。她的私下时间、小卡、明面日记和私密日记里都没有群的内容。
- **花费**：群回合记网关的 `group` 类（能力用量“群聊”一行），只在到每日花费上限时在联系供应商之前被拒（和私聊一样）。

### 媒体不是平台动作

```ts
speech.transcribe({inputFile}) -> attributed transcript
video.watch(link) -> background job -> machine-made note (title, timed machine transcript, summary)
speech.synthesize({text, outputFile, voiceProfile, audience}) -> WAV metadata
vision.inspect(imageRef) -> attributed description
web.search(query) / web.read(url) -> bounded external content
channel.deliver(parts) -> sent / failed / unknown receipts
```

- 语音：纯本地文件 ASR/TTS，单请求只跑选中引擎；无麦克风、音箱、虚拟声卡、声纹身份或实时直播假设；不调用服务器的录音或播放设备。
- 默认文字，用户明确要求才合成语音。本地失败不自动上传云。音色是 operator 配置里的注册表（voice id → 授权上传的参考录音、参考语言、
  usageScope），请求只能给 voice id（缺省用 defaultVoice），不能给路径；usageScope（private=家人朋友内部使用，含群聊；public=可公开发布）
  目前只记录不强制。不从用户 QQ 语音提取音色。
- 网页仅公网 search/fetch，无登录 cookies 或点击购买。Flash 视觉默认 512 缩图/动图首帧。
- 后台任务的结果留在内容服务，由 Authority 来问、来回报通知结果；内容服务不就任务调 Authority（只读 Authority 的 `health()` 取世界状态）。

### 忘记与保留

- 自管原件缓存默认七个真实日；聊天转写并不因此自动全部删除。自然记忆衰减仍按世界时间。
- 明确忘记是主人在世界暂停时做的、先预览的操作：按原始事件删除自管文件及下游描述/转写/摘要/日记/派生条目，以及受影响 stream 旧 epoch 的
  执行会话与临时音频；不删除无关资料、合成参考、QQ 登录卷。
- 忘记之后的清理（服务不停、世界暂停）：Authority 抹掉自己库里的内容后留下一个清理任务，任务上有一张“各方确认表”（metadata 键 `cleanupAcks`，
  不改表结构）。参与方是内容服务、受影响渠道的桥（渠道说明书写了 `forget.owner` 的才算，目前是 QQ 和微信）和该渠道的执行器。内容服务由 Authority
  经已有的 control socket 调 `/forget`；桥和执行器用各自已有的渠道凭据向 Authority 取“发给本渠道的待清理项”，在自己进程里清完再确认，不新增
  凭据。每一方都幂等，离线的一方上线后自己补做；**全部确认之前世界不能恢复**，控制台记忆页“刷新受控清理状态”会说还差谁。三个服务都不重启：
  执行器把删除排进该会话自己的运行队列，桥和内容服务的清理是一步同步操作，所以不会和它们自己的写入交错（细节与论证见
  [authority/PROTOCOL.md](authority/PROTOCOL.md)“Operator API and forgetting”）。服务起不来时的离线兜底是主人手动跑 `ops/purge-execution.mjs`
  （见 [docs/DEV_WORKFLOW.md](docs/DEV_WORKFLOW.md)）。
- 忘记无法清除平台客户端、供应商或外部导出中的副本。

### 当前限制

- 渠道说明书里的表达能力目前只有小表情开关（`expression.faces`）由声明驱动；语音、图片、拆条 QQ 桥的发送路径仍按自己的实现走。
- 微信渠道（桥和读官方 Linux 客户端屏幕的驱动，`capabilities/wechat`）在仓库里，还没进发行包，生产没接；控制台只有 QQ 有接入配置卡片
  （`/qq`，绑定主人）；别的渠道的主人账号用“认成同一个人”挂到主人身上。
- 执行器以 companion 用户运行、没有文件系统隔离（home-agent 的非特权 user manager 会静默跳过挂载/命名空间类选项）；网络经 seccomp 限制为
  Unix socket；模型只能调用三个受限工具，它们不访问文件系统（看视频时的 yt-dlp 和 ffmpeg 是内容服务的子进程，装了 bubblewrap 就在里面跑，见
  [capabilities/providers/video/README.md](capabilities/providers/video/README.md)）。
- Live2D 未实施；房间是占位画，随发行包发布，只听 `127.0.0.1:4173`，对外只经主人配置的 tailscale serve 在 tailnet 内访问，不开公网、
  没有登录。

---

## 第三层：细节在哪里

| 部分 | 一句话 | 细节 |
|---|---|---|
| 对话执行器 | 会话文件、提示缓存排布、附注、摘要读回、重放窗口、思考开关、送达记录、模型工具 | [capabilities/conversation/README.md](capabilities/conversation/README.md) |
| QQ 桥 | 私聊入口、连发合并与节奏、引用/戳一戳/分享卡片、送达报告、取她先开口的回合、群聊数值、语音与表情 | [capabilities/qq/README.md](capabilities/qq/README.md) |
| 微信桥 | 读屏驱动、备注码账号、群与心跳 | [capabilities/wechat/README.md](capabilities/wechat/README.md) |
| Authority | 注入追踪、人格卡库、她先开口的请求、打算、自有条目、主动行为（醒来、主动找人） | [authority/README.md](authority/README.md)，接口 [authority/PROTOCOL.md](authority/PROTOCOL.md) |
| 记忆 worker | 后台整理、私密日记、明面日记、夜间自省（worker 与 Authority 两侧） | [capabilities/memory/README.md](capabilities/memory/README.md) |
| 模型网关 | 推理与控制 socket、花费计量、能力用量账本、供应商适配 | [model-gateway/README.md](model-gateway/README.md) |
| 语音 | 本地 ASR/TTS、长音频、CPU 与资源 | [capabilities/speech/README.md](capabilities/speech/README.md) |
| 看视频 | yt-dlp、笔记、静帧、Cookie、沙盒 | [capabilities/providers/video/README.md](capabilities/providers/video/README.md) |
| 控制台 | 三区页面、参数面板、授权与敏感数据 | [console/README.md](console/README.md) |
| 房间 | 静态页、room 凭据、日记口令 | [room/README.md](room/README.md) |
| 部署 | 开发、staging、发布与回退 | [docs/DEV_WORKFLOW.md](docs/DEV_WORKFLOW.md) |

DSH 时代的遗留目录（`plugin/`、`adapter-plugin/`、`asr-plugin/`、`tts-plugin/`、`preset/`、`ui/`、`adapters/`、`asr/`、`tts/`、`voice-runtime/`、
`experiments/`、`core/`）已删除，`test:legacy*` 脚本随之去掉；需要时查 git 历史。

### 附：内容服务与能力声明的细节（这两个目录还没有自己的 README，暂放这里）

- `capabilities/media/`：文件引用、ACL、来源派生、感知/合成/附件表达；不解析 OneBot 字段。平台原生表情描述是 opaque 数据，仅所属渠道解释。
  后台任务（`jobs.js`）：在 Authority 给出的作用域里登记，记录存 `media-data/jobs.json`（原子写，不进数据库）；一次跑一个，排队上限 8、每人
  2 个；阶段时限加总截止时间；可让步的任务每一片开始前等到没有及时请求（走 `/content` 的同步请求和控制台试听）在排队或执行；暂停时放回队列，
  重启后重排一次。结果留在内容服务，由 Authority 经控制口 `/jobs` 来问、来回报通知结果。任务是看视频（`capabilities/providers/video/`，由模型
  经 `companion_activity` 在登记人自己的私聊里登记；同一链接正在处理时再登记的是同一个任务）。内容服务的 `activity` 动作把模型的请求交给对应
  能力的实现，实现只在 Authority 给出的作用域里应答。“忘记”的清理会删掉被忘消息登记的任务和受影响会话旧代次的任务记录（等着的不再开始，
  做完的连结果一起删）。
- 表情识别与她的表情库（内容服务）：内容服务只认桥给的两个字段（是不是表情包、商城表情叫什么）和图片哈希，按哈希记“这张图是什么”
  （`media-data/describe-cache.json`，所有人共用、不记发送者），同一张图只看一次；第一次看一张表情包占能力用量“表情识别”一行。她自己的表情库
  也在内容服务（`media-data/stickers/`，JSON 索引 + 文件，不进 Authority 数据库），属于她、不属于某个人，分三级（级别每次从条目算出，不单独存）：
  **主人**（主人在自己私聊里说“收下这个”，内容服务按作用域再核一次；说“这些都收下”之类则把 10 分钟内发来的图（最多最近 10 张）逐张收下；控制台
  上传；主人在控制台对收集来的图点“给所有人用”）和**公共**（同一张图按字节哈希被 3 个不同的人发过，门槛控制台可调 2–20，主人也算一个人）可以发给
  任何人；**待审**是别人发来的表情包被内容服务在识别时顺手收集、还没到门槛的，只会发回给发过它的人。普通图片和没识别出来的表情包不收集；主人点
  过“不要”的哈希记住、不再收；待审最多 300 张，满了挤掉发的人最少、最旧的一张。“谁发过”只存加盐哈希（每人一个，各带其所在消息的加盐哈希），
  不写账号、会话或消息号，不进任何模型输入，控制台只拿到人数。索引仍是原文件、`schema: 1`：旧版本只发 `source: owner` 的条目（新版本只给“主人”
  级写这个值），不认识的字段写回时原样保留，所以可直接回退，只是旧版本不收集、公共级不发、忘记时不按发送者清理。忘记来源消息时清理任务
  （`ops/purge-execution.mjs`）按同一批来源事件处理表情库：主人从那条消息“收下”的不再算；只在被忘消息里发过这张图的人从“发过的人”里去掉；一张图
  既没人发过、也不是主人从别的消息收下、在控制台上传或点过“给所有人用”的，就连条目、文件和描述缓存里那一行一起删（主人点过“给所有人用”的从此
  算主人的，不删，只去掉发送者；主人本人计入“3 个不同的人”）；还有别人发过的只去掉这个人，级别按剩下的人数重算（可能从公共降回待审）。
- `capabilities/providers/`：能力声明（注册表）。每个能力一个目录、一份无依赖的数据声明（`manifest.js`：动作、计量方式、凭据位置、产物、运行方式），
  `index.js` 是唯一入口。读它的有能力用量账本、控制台花费页、执行器（`tools.js`：`companion_activity` 的定义、模型动作到内容动作的对应）、Authority
  的 `/v1/content` 动作与字段白名单（`server.js`）、内容服务的分发（`media/service.js`、`client.js`、`main.mjs` 启动前核对）和网关的 purpose、默认
  上限、花费类别（`server.mjs`、`spend.mjs`）；前两个模型工具（`companion_scope`、`companion_content`）的定义仍是写死冻结的。声明里另有
  `model`/`content`/`meter.via`/`config`/`forget` 字段和三份不计量的声明（`media`、`sticker-library`、`job`，没有账本行），`index.js` 由此导出各处
  应有的派生表（`companion_activity` 定义、`/v1/content` 动作与字段、网关 purpose/默认上限、花费类别、配置加载器、清理负责方）；上面这些地方已改为
  读派生表，`consistency.test.js` 核对它们确实在读，并把仍然写死的列表（冻结的两个工具 `FROZEN_TOOLS` 等）和声明逐项对账。`video`（看视频）除了
  声明还有实现（`provider.js` 等，由内容服务运行）：任何已准入的人在自己的私聊里发一个视频链接，她去看，做完在那段私聊里说一句（不限主人；内容
  服务只核对作用域是私聊）。只含“调用 yt-dlp 的通用视频来源”，任何具体站点的链接规则、要跳过的主机和“被拦截”的特征都在数据根
  `operator/providers/video.json`（没有这个文件能力就是关的），仓库和测试只出现 MOCK 站点；流程、笔记格式、缓存与沙盒见该目录的 README。
  `video-note` 是它的摘要那一次模型调用在账本里的一行。
