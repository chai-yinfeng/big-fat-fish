# Staging 与部署预检

给准备交付部署命令的 Agent，和要新增、修改回放场景的人。发版步骤见 [RELEASE.md](RELEASE.md)。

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
记下额度账本当天各行（`ledger-before-rollback`；回退后再记下旧包声明了哪些行 `ledger-rows-of-from`，旧包不认识的行不参与 Q3 比较并在结果里点名）→ 迁移演练（见 [RELEASE.md](RELEASE.md)「数据库迁移」）→ `companion-deploy rollback` 回到 from 包并冒烟（旧版本在新版本用过的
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

一次回放分段跑（场景的 `segment` 字段，不写是 1）：现有场景大多在第 1 段，SR1、SR3、SR4、SR2、SR5、SR6、PT1、OV1、OV2、WX6、OW1、OW2、OT1、SR7 在第 2 段，CT1 单独在第 3 段，CT2 单独在第 4 段。原因是自省对每个有新私聊摘要的人各调用一次，
第 1 段很多人有新摘要，请求和当天批次（后台整理、日记、夜间自省共用）就数不清了；重置时还把自省的“读到哪里”设成重置那一刻，之前回放留下的摘要不算新的。每段开始前 staging agent 做和每次回放开始前一样的完整重置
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
| WX | WX1–WX11 | 微信（第一阶段只有主人私聊；`fake-driver.mjs` 当屏幕驱动，WeChat 未准备或 Authority 连不到桥的控制 socket 时整组 SKIP）：WX1 暂停时经 operator `POST /wechat` 绑定主人备注码，屏幕读到的一句由微信执行器回到主人的微信会话，请求里有微信的 system 段和“屏幕识别”渠道事实，QQ 上什么都不发；WX2 驱动回 `unknown` 的回复只输入一次、不重发、不再调模型，下一回合带“发送状态未知”，回 `sent` 的照常一次；WX3 主人同时在 QQ 和微信说话，两个桥经 Authority 的回合租约一个接一个（`expectSerialTurns`，假模型规则 `delayMs` 拉长回合），各自回到原会话，请求里没有另一边的原话；WX4 忘记一条微信消息，微信桥（那条消息的去重记录）和微信执行器（旧会话）各自确认后才能恢复，之后的回合里没有那条事实；WX5 主人在回复发出前又说了一句，驱动打开会话时读到它、不输入（`newer_messages`），这一回合不发，两句只回一条，第二次请求里有第一句、她没发出的回复和“因为发之前对方又发来了新消息”；WX6 主人最后在微信说话，她的醒来跑在微信上（第 2 段：W5 留下当天的保险），她点名主人，找人请求发到主人的微信会话，只输入一次、驱动回 `sent`，请求里有 Authority 写的事件块（没有她的理由）和微信 system 段，QQ 上什么都不发；WX7 主人在微信发 MOCK 站点的视频链接，她当场回一句，任务做完后微信桥在那段会话的范围里读结果、自己起一个回合说出来（完成请求 `sent`、任务 `sent`），只输入一次；WX8 主人发视频后又说了一句，任务在这一回合还在跑时做完，交给微信桥的完成请求记 `dropped:person_spoke`、任务转为只随消息带，她不单独说，主人下一句微信消息带上结果（`carried`），这一回合的请求里有主人的话和视频笔记事件块；WX9 主人在微信发一张图和一个表情（`wechatSend`：假驱动 `POST /media` 放进按种子做的 1x1 PNG），微信桥各取一次缩略图交内容服务看（图片用默认问题、表情用表情问题），这一回合的请求里两条描述都在“附件派生感知”标题下、标“来自聊天窗口缩略图截屏”，表情没进她的表情库；再发一条带引用块的消息，请求里主人的话前有引用行；WX10 主人在微信里交办一件活，agent 在沙箱里留下一个文件，做完她附上，假驱动先收到文字再收到这个文件（内容逐字节核对）各一次；驱动发不了文件时她看进展就知道发不了，只有文字；WX11 主人只转来一张链接卡片、没有配字：她当场说看完再说，凭这张卡片定一个两分钟后的时间，到点先读再开口，只说一次；凭卡片记事实被拒 |
| OW | OW1、OW2 | 她自己做的东西拿给人看（微信；WeChat 未准备时跟 WX 一起 SKIP）：OW1 她在自己的时间里写一个文件，主人在微信里问起，她自己列出、读、附上，假驱动先收到文字再收到这个文件（内容逐字节核对）各一次；同一件在 QQ 上附不了，工具照实说，只有文字；OW2 写好后下一次想到人的时候用 w 编号带着它找主人，开口那一回合写明是哪一件、没有她的理由，她附上，文字和文件各发一次 |
| OT（第 2 段） | OT1 | 自己的时间里一次 run 做完几样：搜网页、读搜到的一页、写成文件、留一篇随笔、再读回那个文件；日志逐样计数，读回时标着外部内容，请求里没有主人说过的话，没有消息发出 |
| TT | TT1–TT4 | 定时任务：TT1 两人各定一次提醒，到点各自说到，她不说时发固定的一句；TT2 带证件号的提醒照样记下，带附注标记的不保存；TT3 要做的事到点只记进度、有变化才说；TT4 她说了读完再告诉，到点先接着读第 2 页（用留着的那份，不重新取）再开口，只说一次 |
| W | W1–W6 | 她的私下时间与主动找人：W1 “能醒”关着时“现在醒一次”只被计数；打开后醒一次，“能找人”关着所以一张小卡都没有，她点名的人被拒（不是候选），模型请求只带她一个人时的工具、没有任何人的账号和原话，她写的心情别人之后的回合读不到，没有消息发出。W2 选中甲并发出：小卡上有甲、乙（主人开关关着所以没有），理由里写了乙的事、只留在主人的页面，`about` 指甲小卡上的打算；甲的私聊里那一回合只带这条打算、没有理由和乙的任何东西，送达后打算了结。W3 点名甲、`about` 却指乙小卡上的打算、理由里写乙住院：编号被忽略并计数，甲的那一回合用通用说法，没有乙的任何东西。W4 开关关着的人不出小卡（连标签都没有），点名他被拒。W5 保险命中：这次被拒、主人收到一次固定提醒、别人什么都没收到、当天再点“现在醒一次”被挡。W6 一个人的事合成一个回合：主人托她看的视频还没看完时她醒来点名主人，视频在醒来期间看完，她想说的话和视频笔记在主人私聊的同一个回合里（找人的一段在前），只发一次，视频不再单独开口（排在 W5 之前，W5 会留下当天的保险） |

| SR | 第 2 段：SR1、SR3、SR4、SR2、SR5、SR6、SR7 | 夜间自省：SR1“自己的”那次：醒来写一篇随笔、读一页网页，当晚的请求里只有网页的机器笔记，没有随笔、没有任何人的话，也不要自我认识；带附注定界符的条目被拒，条目只属于她：谁的记忆工具都查不到，只有说到星星的那个人的私聊联想到那条好奇；SR3 下一次醒来的简报里有随笔和“最近在想的事”；SR4 醒来里自己 search、read（只能读这次 search 返回的链接，第二次 read 被拒），want 变成已做。SR2 读过的东西留下看法和好奇，再读一次刷新其中一条；还没有刷新过的念头时不要自我认识，模型硬给的被拒（`doc_not_recurring`）；再下一次由那条刷新过的好奇写成，出现在私聊的 system 里、不在群里；主人锁定后改不了（`doc_locked`），清空后保留版本，都不算忘记；说到时私聊里各给一次（标明是她自己的想法、网页来的标外部内容），群里没有，想做的事不给。SR5 某个人那次和忘记：MOCK-R 的摘要单独成一次请求（没有原话、没有她读过的、没有心情、没有别的来源的条目），模型自称 `origin: own` 不起作用：那条好奇进 MOCK-R 的私聊，不进说了同样话的 MOCK-W 的私聊；忘掉原话后摘要、两条条目、看过那段摘要的醒来里写的心情都没了，她自己的条目还在。SR6 到当天上限不发自省请求、批次退回，上限调高后补上，当天批次 +1。SR7 心情和随笔是她自己的记录、不按条数删：两次醒来写了两条心情一篇随笔，第二次简报带着上一条心情，她的页面三条都在，按时间往前翻一页（`?before=`）是更早的两条。写自有条目的场景开头先 `settleReflection`（触发当天的自省并等它做完），免得前面留下的材料混进来；SR4 读的那页在它自己结尾就整理掉，否则会由 SR2 的规则应答 |
| CT | 第 3 段：CT1；第 4 段：CT2 | 聊天里的事变成她想做的事：CT1 MOCK-R 的一段聊天整理成摘要，由它写出私密日记；当晚 MOCK-R 那次自省的输入是这段摘要，没有原话也没有日记，她记下一条来源 `chat` 的 want；忘记那句原话后摘要、日记、want 都没了。单独一段，因为第 2 段已用完当天的整理批次。CT2 随笔只进日记、不进自省：她醒来写一篇随笔，当天的私密日记拿到这篇随笔和当天的摘要（`own`），当晚的自省只有摘要，记下一条 want；从她的页面忘记这篇随笔后日记没了，want 和摘要都在，只退役她自己的会话 |
| PT | 第 2 段：PT1 | 人物画像：MOCK-S 说一句被记下的事，这段对话整理时（假模型规则 `consolidate` 带 `portrait` 操作，引用那条事实）写出画像；整理请求不带账号；画像只出现在 MOCK-S 自己私聊的 system 消息里（带“机器整理”的档案头），MOCK-A 的请求里没有；忘记那句之后所有版本里都没有引用它的句子，之后的对话里也没有。重置时只清掉主人对画像的锁。 |
| G | G1–G15 | QQ 群聊：G1 没启用的群 @ 她和叫名字都沉默、无模型调用、无会话（主人不在的群不能启用）；G2 启用后 @ 她，回复发到群并引用那条消息，请求是群的 system、无档案、无工具，记“群聊”一行；G3 闲聊、@全体、@ 别人时提到她都不回，叫名字和引用她的话会回；G4 三句闲聊加一句叫她，模型一个回合按顺序读到四行和各自的 `m-` 标签，库里正好多 5 条；G5 好友私聊里进了档案的事，在群里问时整个请求里没有；G6 两个群各出一段群摘要（返回的事实和感受被丢弃），成员在私聊里只检索到自己所在群的、带自己的标签，不在任何群的人两个都没有，群之间互不可见；G7 摘要之后才入群的人、已经退群的人读不到，一直在的人读得到；G8 非好友在群里叫她会回，不准入、不记任何东西，私聊仍沉默；G9 到当天上限群里沉默、无模型调用、账本记一次 `spend_tier`，上限调高后私聊照常；G10 只叫名字要语音 → 文字且不告诉她会用语音，@ 加要求 → 告诉她会用语音（staging 没有语音运行时，能否真发语音由单元测试覆盖）；G11 群发送丢回执不重发，下一回合带“送达情况”；G12 忘记群里一句原话，群摘要一起删除，群和成员的私聊会话退役，各方确认后才能恢复；G13 停用后沉默且摘要从成员私聊消失，再启用恢复；G14 她的私下时间里没有任何群的内容，“对我试一次”仍只到主人私聊；G15 同一个人十分钟内第 7 次叫她沉默，别人仍然回 |

回放装置要点：

- G 场景：`scenarios.json` 的 `groups` 是假 OneBot 上的群（群号 9999 开头，成员是 `people` 里的人，群名片就是 MOCK- 名字），回放开始时写给 `fake-onebot.mjs`（`/groups`、`/group-message`、`/group-members`，群发送记在 `groupSent`，和私聊的 `sent` 分开）。G 组排在 D 组之后、H 组之前：群的整合排在所有私聊之后，放得太靠后时当天的整合批次（全实体 200 批）会先被别的场景用完；也必须在 W 组之前（W5 会留下当天的保险）。场景文本里的 `{member:群:人}` 换成 Authority 给这个人在这个群里的 `m-` 标签。群回合的缺省限流照常生效，所以每个群每次回放发送不超过 10 条、每人每群叫她不超过 3 次（G15 除外）；每个群每天 2 批整合，G6 之后的 G7、G12、G13 用同一段摘要，单独回放它们之前要先回放 G6。G15 的限流记在桥的内存里，同一个桥进程里不能回放两次（生命周期两次回放之间会重启桥）。回放前 staging agent 清掉 `dispatch.json` 里各群当天的回合计数（`groupTurns`），并和私聊一样把每个群会话的整合游标推到最新、当天批次清零（否则同一天的第二次回放里群的 2 批已被第一次用完，G6 写不出群摘要）。
- 生命周期里的群：`groups-before-rollback` 记下回放留下的群会话和行数；回退之后 `group-after-rollback` 在 from 包下核对这些群会话和行数都还在，再把 from 包的桥接到假 OneBot、在启用过的群里 @ 她：不许有任何发送、不许多记一行（此时世界因带过回退的清理任务仍是暂停的；桥接不上假 OneBot 时只报告“未注入”，不算失败）。主人私聊在 from 包下的回复不在这里回放（没有编排好的模型）。

- 场景文本里的 `{run}` 每次回放换成新标记（生命周期会回放两次）。M9 起每个场景用自己的人（MOCK-C…MOCK-H），因为每个会话每天只有 2 批整合。M1 起的场景排在 S3 之后（S3 要求当日花费从零开始）。M11（整合游标与崩溃重启）由 `authority/test/consolidation.test.js` 覆盖，运行器没有杀进程的手段。
- R 场景：回放时 QQ 桥每 3 秒取一次（`qq-bridge.json` 的 `initiationPollMs`，生产缺省 60 秒）；没有安静时段，任何时刻回放结果相同；回放前 staging agent 在 Authority 停着时删掉 `initiations` 状态（`reset_initiations`）。“对方先开口则作废”有时序竞争，由 `authority/test/initiations.test.js` 与 `capabilities/qq/test/initiation.test.js` 覆盖。
- W 场景：假模型规则里的 `self` 让它在私下回合里按给定参数调一次 `companion_self`；回放前 staging agent 连同发起请求一起删掉 metadata 键 `initiative`、`initiative.log`（两个开关回到关、每人开关和找人记录清空、当天命中的保险解除），所以每次回放（和每一段）都从头开始。`wake` 步骤打开醒来时由运行器设成每天 1 次、时间窗是北京时间 6 小时之后开始的那一个整点小时（跨午夜时改用 22:00–23:00；场景不能自己给次数或时间窗）：默认的 09:00–23:00 里每天 6 次，回放期间几乎一定会多出按时醒来（12-06 的 staging 里 SR5 就因为一次多出的按时醒来在摘要生成前醒了而失败）；场景只用 `wakeNow` 叫醒她。W5 必须排在 W 场景最后。假模型规则里的 `{label:MOCK-X}` 由运行器换成那个人的匿名标签；W 场景各自把“最近聊过多久不出卡”设成 0、把每天找人次数调高（W5 把它设成 1，它靠 W2 当天已经找过 MOCK-T 一次来触发；`reach` 步骤的 `fuses` 只能是 `per_day`），结尾恢复默认。`reach` 的 `about` 写 `@文字` 时，假模型换成简报里含这段文字的那一行的编号（`c1`、`i1`）。场景开头先让主人在 QQ 上说一句：`wake` 只交给主人最近说话的那个渠道的桥，测试渠道 MOCK 的桥不会跑它。
- N 场景（她睡觉）：每次回放（和每一段）开始时运行器先 `POST /initiative/sleep/wake` 结束正在过的夜，再把入睡、醒来中心设成北京时间 9 小时之后的那个整点起的 2 小时（`nightWindow(now, true)`），所以别的场景跑的时候她不会睡着。`night({at:'now'})` 把中心设成“现在前 60 分钟到之后 3 小时”，`at:'away'` 再挪开；`expectSleep({asleep, postponed?})` 轮询 `GET /initiative` 的 `sleep`（入睡要等私聊 `recentMinutes` 内没动过，N1 先设 30 看推迟、再设 0 看入睡）；`wakeHer({woke?, morning?})` 就是控制台的“现在叫醒她”。N1 用只在这个场景出现的 MOCK-N 夜里发 10 条，早上的回合里看到最新几条加假模型的摘要（假模型规则里的 `night:{summary}` 只回答夜间摘要请求），结尾把 `recentMinutes` 恢复成 30、把夜挪开。
- 后台任务：演示任务和它的 J 场景已删，回放里的后台任务只有 V 场景和 WX7、WX8 的看视频，以及 WX10 交办的活（agent 的回答也由假模型给，规则 `task`；本机没有 bubblewrap 时用替身）；回放前删掉 `media-data/jobs.json`。做完后告诉谁、上限挡住时随下一条消息带上、排队上限、时序竞争、重启恢复、超时、取消和“及时请求先于后台任务”由 `capabilities/media/jobs.test.js`、`authority/test/completions.test.js`、`capabilities/qq/test/completion.test.js`、`capabilities/wechat/test/completion.test.js` 覆盖；staging 没有语音模型，“语音回复抢占后台任务”不回放。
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
  时回 `reply`；带 `propose` 则先用 `remember` 记一条，再带 `retry` 则在第一次工具结果后再调一次 `remember`；带 `scope` 则先用 `recall` 查一次；带 `activity` 则先按给定参数发起一次 companion_activity；`usage` 决定计费）；`steps`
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
  `userText` 为空，所以按用户原文匹配的步骤看不到它。带 `diary` 的规则只应答写日记的请求（按当天素材里出现的 `match` 选规则，素材含她当天的心情和随笔 `own`；`usedIds` 取含 `match` 的那些素材；没有规则时回一篇固定的合法私密日记，只用摘要和对话里的自省、不用 `own`），同样单独标记；明面日记的请求（只有一个人的摘要、没有 `notes`）用同一条规则的 `diary.open` 应答，日志里标 `openDiary`。生产只写已结束的北京日，回放等不到，所以 staging 在 `authority.json` 写入 `operator.allowDiaryTrigger: true`（发行包的 prepare 脚本不写），场景用 `triggerDiary` 让当天的日记立刻写（preflight 见到这个字段会给警告 `DIARY_TRIGGER_ENABLED`，不拒绝，因为 staging 自己带着它过 preflight）；回放前 staging agent 把私密日记和每晚回看的位置标记设回“写到昨天”（明面日记的标记清掉），当天可以再回放。`forget` 里清理任务由运行器自己确认（staging 的 memory 单元连不到
  operator 端口），不清理会话文件。所有人名必须是 `MOCK-xx`，QQ 号必须是
  9999 开头的 12 位假号，否则运行器拒绝。
- 本机先跑：`node --test deploy/staging/scenarios.test.mjs` 用本 checkout 的真实 Authority、
  网关、执行器、QQ 桥和记忆 worker 进程回放同一份场景（静默等待缩短，worker 每秒一拍）。同样分段：段与段之间停掉所有服务进程、
  用 python 调 staging-agent.py 的 `reset_replay` 重置同一个数据根、再全部启动；第一遍开始前也先让世界运行、等记忆 worker 写出整合状态后照样重置一次；第二遍是完整回放（每段之前都这样重置），不再挑场景。
  本机回放分成几份同时跑（`scenarios.test.mjs` 的 `SHARDS`）：每份一套独立的数据根、端口和 socket，按文件顺序跑自己那些场景两遍；
  合起来每个场景仍然恰好两遍、断言不变。一份必须带上它的场景依赖的前面场景：要先成为 Authority 里的人（B1 数 MOCK-A 的行、PK1 数 MOCK-E 的行、MOCK-2 挂 MOCK-B、W 组找 MOCK-T/MOCK-U）、
  同组前面的场景（G7/G12/G13 读 G6 的摘要、W5 在 W 最后、SR3/SR4 在 SR1 之后），以及第二遍里 G10 需要 S1–M8 先跑过（否则它的 `absent` 会看到第一遍那一回合；看来是 M6 改人格把它移出了重放的历史）。
  新场景放进它依赖的那份；份与份之间的先后（比如整合批次够不够用、G 在 W 之前）本机不再检查，staging 仍按整个文件在一个世界上回放。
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
字段名，删除刚安装的包，生产不变。旧配置里已被忽略的 `purgeModule` 只给警告（`base`、`operatorTokenFile`、`operatorPort` 也不读，但不警告，见 [OPERATIONS.md](OPERATIONS.md)“忘记之后的清理”）。
