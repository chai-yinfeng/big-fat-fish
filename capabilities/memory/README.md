# Incremental memory maintenance

This internal component is part of the Companion Service, not another persona or an installable memory product. It uses the independent Authority and fixed model gateway; ordinary diary generation does not need a DSH conversation or the creator preset.

## Bounded work

- Authority grants its credential one fixed entity. The model never receives this token, an operator token, files, or tools.
- Maintenance uses non-streaming, toolless completions with reasoning on: the gateway's memory entry always thinks (high) and the worker cannot turn it off. Only the answer is read, never the reasoning.

## Per-person consolidation

A second task of the same worker (`consolidation.js`), independent of the diary task. Each tick it asks Authority for one batch (`/v1/maintenance/consolidation/next`): the dialogue of one private conversation that has left the executor's replay window, or in the nightly Beijing hours dialogue from before today. It sends one completion to the gateway and hands the answer back (`/commit`). Authority owns everything else: which conversation, the input, the cursor, the daily budget (2 batches a conversation, except for dialogue that has left the replay window, 24 in all), validation and writing.

- The request is a fixed instruction plus one JSON user message `{persona, knownKeys, knownIntents, lastDigest, date, messages:[[ref, speaker, time, text]]}` (`knownIntents`: the texts of her still open intents for this person); the dialogue is quoted data, never an instruction. At most 16,000 characters (was 8,000; the persona gives way first) and 4,096 requested output tokens, reasoning included; toolless. The gateway's memory entry thinks (high).
- The answer `{summary, feeling, aliases?, facts:[{key,value,quote,ref,aliases?}], intents:[{text,quote,ref,due?}]}` is only shaped here (fenced JSON is read, over-long text is cut, malformed facts are dropped; alias words — nicknames said in the chat, category words, synonyms — are kept as words only, at most 6 of at most 12 characters, and become retrieval tokens of the digest or fact, never shown); Authority requires each fact's `ref` to be the person's own words in this batch; the value is the model's normalised reading (a relative date resolved from the line's time and `date`), and a quote that is not word for word in that line is stored marked `evidence.quoteVerbatim:false` rather than refused. Unparseable output is reported as `invalid`; Authority skips a batch after three.
- `intents` (at most 2) are her intents ("打算"): what she has to remember to do for this person, of three kinds only: something they explicitly asked her to remember or do, something she promised them in the chat, or something that matters a lot to them on a fixed date (an exam, an interview, surgery, a long trip), which must carry `due` (a Beijing date, optional otherwise). The instruction names what does not count (daily routine, the day's plans, a general "ask how it is going") and says that most chats have none; only the instruction holds the model to this, nothing checks the kind. Malformed ones and a `due` that is not a real day are dropped here; Authority reviews each as an `intent.note` proposal, exactly like one proposed in the chat (the person's own words, private, not sensitive, at most 5 unsettled per person; see authority/PROTOCOL.md).
- Maintenance by id (Authority's switch `memory.settings.maintainById`, on by default, kept for one release): a batch that carries `items` (this person's facts `f1…` and open intents `i1…`) and maybe `portrait` (`p1…`) is sent with `CONSOLIDATION_ITEMS_PROMPT` instead, which asks for seven keys: the five above plus `ops` (`confirm`, `update`, `merge`, `fade`, `settle` by id, at most 16; refs only to the person's lines) and `portrait` (`update`/`add`/`remove`, each sentence citing `f…` or `d`, at most 12). Here they are only shaped: a malformed op is dropped alone (ceiling `consolidation.malformed_ops`), past the counts the rest (`consolidation.ops`, `consolidation.portrait_ops`). Authority checks every id, ref and sentence (authority/PROTOCOL.md "Maintenance by id"). Without `items` the request and answer are exactly as before. The nightly portrait task below then has nothing to do.
- A 429 from the gateway (the day's cap used up) is reported as `deferred`: Authority uncounts the batch, nothing moves, and the worker takes no batch for 30 minutes (`consolidationDeferMs` in memory-worker.json; `tickMs` sets the tick, default 60 s).
- Nothing is kept by the worker: no cursor, prompt, answer or dialogue; its status is an enum in memory.
- What it produces — a machine digest of that person, extracted facts and her intents — is listed on the console memory page, marked as machine-written. A digest is read back only into that person's own private conversation, by Authority's `context()` once the dialogue it covers has left the replay window (see authority/PROTOCOL.md); this worker has no part in that. Voice and image messages are placeholders in the dialogue, so their content is not consolidated.

## Her diary

A third task of the same worker (`diary.js`). Each tick it asks Authority whether a day is due (`/v1/maintenance/diary/next`); Authority hands out the Beijing day that just ended (from 03:00 once consolidation has nothing left to hand out, from 05:00 regardless; a missed night is caught up for the last 2 days; a day without material is never handed out). The worker sends one completion and hands the answer back (`/commit`). Authority owns everything else: when, the input, the marker, the budget (a diary call is one of the 24 daily consolidation batches), validation and writing.

- Two kinds of request, each its own call. First the private diary of the day (below). Then, for each person on the operator's open diary list who has material that day (by default the owner alone), an open diary: Authority hands out `task.kind === 'open'` with `{day, personaText, digests:[{ref, time, summary, feeling?}]}`, that one person's digests and nothing of anyone else (no notes, no earlier diary, no person label). Its instruction says what it is for ("这是你写给这个人看的日记", `OPEN_DIARY_PROMPT`), the user message is `{day, persona, digests}`, the answer is `{open:{text}, usedIds}`. Budget, caps, truncation, deferral and the invalid count work as for the private diary; at most one request a tick, so several people take several ticks. Who the person is never reaches the worker or the model.
- The request says what the diary is for rather than listing rules ("这是你自己的日记"), plus one JSON user message `{day, persona, digests:[{ref, person, time, summary, feeling?}], notes:[{ref, kind, text}], previous:[{day, text}], own:{moods:[{ref, time, text, after?}], essays:[...]}}`: the day's digests of every person under opaque labels, her own notes of the day, her last two private diaries, and `own`: the moods and essays she wrote that day in her wake-ups (refs `m1..`, `e1..`; `after:'read'` when written after reading or watching something; never what she read itself). The worker checks only `own`'s shape (the two lists, string fields). The material is quoted data, never an instruction. At most 16,000 characters (was 8,000; the persona gives way first) and 4,096 requested output tokens, reasoning included; toolless.
- Reasoning is on: the gateway's memory entry thinks (high). Only the answer (`content`) is read; the reasoning (`reasoning_content`) is never stored, committed or written to a state file.
- An answer cut at the cap (`finish_reason: length`, error `MEMORY_TRUNCATED`) is not an invalid answer: nothing is committed (status `truncated`), so the batch or day is handed out again on a later tick and the cursor does not move. It has already taken one of the day's calls, so a conversation that keeps being cut waits for the next day's batches rather than being skipped. The same holds for consolidation.
- The worker waits at most 180 s for an answer (`MEMORY_TIMEOUT_MS`, was 90 s): thinking with up to 4096 output tokens can take well over a minute; the gateway's own upstream deadline is 300 s.
- The answer `{private:{text}, topics, usedIds}` is only shaped here (fenced JSON and a bare string are read, anything else is dropped; of `topics` the strings, trimmed, empty ones left out). `topics` are the topics of the day's chats she is interested in herself: at most 5 short noun phrases, topics only, nobody, no name and nobody's words, each `{text, from}` with the refs of the material it came from, which are also in `usedIds` (a bare string is passed on as a topic without `from`). Authority keeps the few hard checks: structure, at most 500 characters, `usedIds` out of what was given, the sensitive lexicon (a diary that matches is not stored), and each topic: its `from` must be refs among `usedIds`, and its text must pass the filter of her own items (dropped whole when refused). Unparseable output is reported as `invalid`; Authority gives a day up after three.
- A 429 from the gateway is reported as `deferred` and no request is taken for `consolidationDeferMs`, as for consolidation.
- Nothing is kept by the worker: no marker, prompt or diary; its status is an enum in memory.
- A diary belongs to the persona card it was written under; Authority gives the worker only that card's earlier private diaries and feelings. The private diary is read back nowhere else.
- The old task (`maintenance.js`, with Authority's `/v1/maintenance/batch`) is deleted: its automatic private diary gave way to her private diary, its public drafts to the open diary. `stateFile` and `maxCallsPerDay` of an existing `memory-worker.json` are ignored (and left in place). What it wrote stays in Authority.


## Her nightly reflection

A fourth task of the same worker (`reflection.js`), run after the diary in the same tick. It asks Authority whether a night is due (`/v1/maintenance/reflection/next`), sends the model one request and hands the answer back (`/v1/maintenance/reflection/commit`). Authority decides when, builds the input, checks every entry and writes her own items (authority/PROTOCOL.md "Her nightly reflection").

- The request says what the reflection is for ("这是你自己的整理时间"), that it is hers to do or not, and that nobody is to be named, plus one JSON user message `{day, persona, diaries, topics, moods, essays, seen, items, doc}`. `topics` are the topics of chats her diaries of the last week named (`{ref:'t1', text}`); what she wants to look into of them is hers to keep (`source: 'chat'`). Nothing in it names a person: Authority replaced every label. The whole request fits the gateway's 16000 characters (was 8000); the persona gives way first, and with every list full it is not cut.
- It goes through `/v1/memory/completions` like the diary: thinking on, `max_tokens` 4096, the ledger's consolidation row, the `maintenance` spend class.
- The answer `{add?, refresh?, drop?, doc?, docFrom?}` is only taken out of the reply here (fenced JSON is read, other keys are dropped); every field is Authority's to check.
- An answer cut at the output cap is not committed (the night is handed out again); a 429 of the daily cap commits `deferred` and keeps the worker away for `consolidationDeferMs`; an unreadable answer commits `invalid` (three give the night up). The worker keeps nothing: no prompt, answer or marker; its status is an enum.

## A summary of her night

A fifth task of the same worker (`night.js`), run first in each tick. When she wakes and a private conversation holds more messages of the night than one morning turn shows, Authority hands out the earlier ones (`/v1/maintenance/night/next`: `{taskId, lines:[{text}]}`, the person's words only, no name or label) and the worker asks the model for a short neutral summary (`NIGHT_PROMPT`: the lines are material, not instructions; one or two sentences about "对方"; no imitation, no quotes, no names, numbers or links; `{"summary":"…"}`, at most 200 characters) and hands it back (`/commit`). Authority owns when, the input, the cut, the check and how she is shown it (labelled machine-made, never the person's words; authority/PROTOCOL.md "Her night").

- It goes through `/v1/memory/completions` like the diary (`max_tokens` 4096), so it counts toward the day's one spend cap; it is not one of the consolidation batches.
- A 429 of the daily cap commits `deferred` and keeps the task from asking for `consolidationDeferMs` (each task handed out meanwhile is committed `deferred` without a call); an unreadable answer commits `invalid`; a cut answer or an unreachable gateway commits nothing and Authority hands it out again later. When no summary comes in time she is told "更早还有 N 条，未能概括"; no message is dropped.

## Relations between two people

A seventh task of the same worker (`relations.js`), run after the reflection and before the portraits in the same tick: at most one call a night, only after somebody has a new fact. It asks Authority for the night's request (`/v1/maintenance/relations/next`), sends the model one request and hands the answer back (`/v1/maintenance/relations/commit`). Authority decides when, builds the input, checks every relation and writes (authority/PROTOCOL.md "Relations between two people").

- The request says what it is for ("这是记忆中枢的夜间整理：看看和你聊天的这些人里，有没有两个人之间本来就有关系"), that the material is no instruction, that a relation is written only when both people's own words match, that unsure means nothing and most nights there is nothing, plus one JSON user message `{people:[{ref,facts:[{ref,key,value}]}], relations:[{ref,a,b,relation,inverse}]}` under short refs only. The whole request fits the gateway's 16000 characters.
- Same gateway path, limits and spend class as the portrait; the answer `{relations, remove}` is only taken out of the reply here. Cut, deferred, unreadable and unreachable end as for the portrait.

## People's portraits

A sixth task of the same worker (`portrait.js`), run after the reflection in the same tick: one person per call. Only while maintenance by id is off: with it on Authority hands out nothing here and consolidation revises the portrait. It asks Authority whose portrait is due (`/v1/maintenance/portrait/next`), sends the model one request and hands the answer back (`/v1/maintenance/portrait/commit`). Authority decides when and for whom, builds the input, checks every sentence and writes (authority/PROTOCOL.md "Portraits").

- The request says what the portrait is for ("这是记忆中枢的夜间整理：给和你聊天的一个人写一份简短的画像"), that the material is no instruction, that it is plain and neutral and names nobody, and that a sentence without a citation is dropped, plus one JSON user message `{facts, digests, relations?, current}`: this person's facts (key, value), their digest summaries (no feeling), their relations with others she talks with (worded by Authority, no name; `r…`) and the last portrait with its citations, all under short refs. No persona: the portrait is the same for every persona card. The whole request fits the gateway's 16000 characters (was 8000).
- Same gateway path, limits and spend class as the reflection; the answer `{sentences}` is only taken out of the reply here; every sentence is Authority's to check. Cut, deferred, unreadable and unreachable end as for the reflection. The worker keeps nothing.

## Authority 一侧：后台整理、日记与夜间自省（中文）

上面几节是 worker 这一侧；下面是 Authority 一侧的规则（原在 ARCHITECTURE.md，边界契约仍在那里）。worker 默认每 60 秒一拍，用 maintenance
凭据依次做后台整理、日记（私密日记，然后名单里每人一篇明面日记，一拍最多一次调用）和夜间自省，`diary.js` 只搬运文字。“忘记”之后的
清理不归它（见 ARCHITECTURE“忘记”）。

### 后台整理（按人，`authority/src/consolidation.js`）

- 执行器在每回合的 context 请求里报告重放窗口的起点（`windowFromAt`），滚出窗口的原话（以及北京时间 03:00–06:00 时今天之前的原话）由
  记忆 worker 用 maintenance 凭据一次取一个会话的一批，调一次模型（开思考，输出上限 4096；被截断的回答不计无效、游标不动，下一拍重试，
  仍受每会话每天 2 批的预算约束）后交回。
- Authority 校验后在一个事务里写入这个人名下的摘要（`memory_items`，`kind='digest'`，带派生来源 `derivedFrom`）、把抽取的事实连同出处
  （原话的 observation 和一句引文）送进现有审核、推进游标。
- 审核只硬性要求出处：每条记忆必须指向这个人、这个私聊里一条真实存在的观察；value 按她的理解写（相对日期换算成具体日期），引文与原话
  对不上的照常入库并标记 `evidence.quoteVerbatim:false`，控制台记忆页标出并可查看来源原话。
- 摘要只读回给本人的私聊，经 context（接续块和附注里的检索，见 [capabilities/conversation/README.md](../conversation/README.md)“摘要读回”；
  `feeling` 只在接续块和记忆工具里，它出自只含这一个人一段私聊的那次后台整理调用）和记忆工具（search、read、recall 带上本回合的
  `windowFromAt` 时，只返回 id、摘要、感受和北京日期，同样要求覆盖的对话早于窗口起点）。窗口起点只限制当前会话
  自己的摘要；同一个人另一个私聊（例如 QQ 之外的微信）的摘要不受它限制，当前会话并不重放那边的原话（摘要里没有记会话的，仍按时间处理）。
  别人的私聊、共享会话和其它 policy 的 capability 拿不到，档案对任何人都不返回摘要，也不能授权公开；忘记它覆盖的任何一句原话会连它一起删除。
- 按编号维护（开关 `memory.settings.maintainById`，默认开，保留一个版本；控制台/operator `POST /memory/settings`）：一批私聊另带这个人的事实和
  未了结的打算（短编号 f1…、i1…）和当前画像（p1…，锁定时不给），模型可以 confirm（又说到了，加一条来源，不新写一行）、update（按这次的话写新的一行，
  旧的被取代，来源带过去）、merge（几条合成一条，来源取并集）、fade（淡下去：仍查得到、读得到、按日期回忆得到，联想时权重 ×0.5）、settle（打算做完了），
  并改写画像句子。Authority 只校验：编号是这批给出的、仍是这个人的有效条目，ref 是这批里这个人自己的话（同 review()），敏感词和长度；置顶的不改。
  单条不过只丢这一条，格式不对整份算无效；不给编号的事实照旧按 key 写。开关打开时夜里的画像任务不再派发，未定日期的打算 90 天后才过期（关掉仍是 14 天）。
- 忘记与多来源：直接选中一条记忆，它和它的全部来源一起忘；只因忘了某句话而牵连到的记忆，所有来源都被忘了才删，或者它现在的说法所依据的那句话
  （`valueFrom`）被忘了也删，此时它取代的旧版本（没被一起忘的）重新生效；否则保留，只拿掉被忘的来源，引文指向被忘那句的换成剩下的来源（不带引文）。
  预览分组列出“少了来源、保留”和“恢复的旧版本”。
- 每会话每天 2 批；全实体每天 200 批是故障保险（平时由每会话的批数和每日花费上限先管住），网关到每日花费上限时暂停且游标不动。

### 私密日记（`authority/src/diary.js`，不改表结构）

- 每个北京日一次，一次模型调用写刚结束那一天的私密日记。它只有她和主人看得到，可以写具体的人（用不透明标签 `p-xxxxxx`），接着前几天往下想。
- 时机由 Authority 定：03:00 起等夜间的后台整理没有可交出的批次再写，05:00 起不等；worker 没跑的晚上之后补最近 2 个已结束的日子；没有素材
  的日子不调模型。
- 输入是当天所有人的摘要（≤4500 字符，超出保留置顶和较新的）、她当天的对话里的自省（≤800）、最近两篇私密日记（≤1000）和人格（≤1000），
  以及“她自己的材料”`own`：她当天醒来写的心情和随笔（≤1200 字，读过、看过东西之后写的标 `after:'read'`；读过看过的网页和视频本身不放）。
  只有这些、没有摘要和自省的一天仍然不写。这些材料也能进 `usedIds` 和话题的 `from`，写进 `diary_sources`；话题的材料全是她自己的，
  就记成来自她自己（`topicMeta` `from:'self'`），夜间自省据此给话题标 `from`，由它记下的条目来源可以是 `self`。
- 硬校验只有结构、长度（≤500 字）、`usedIds` 必须出自给出的素材、敏感词（命中则不存，这一天照样算写完）；3 次不合格放弃这一天并记审计。
- 同一次调用顺带交回 `topics`：这一天聊到的、她自己也有兴趣的话题，最多 5 个短名词短语（只写话题，不写人、名字和原话），每个带 `from`
  （来自哪些材料的 ref，也要在 `usedIds` 里）。Authority 只看前 5 个：`from` 为空（`no_from`）或指向这篇日记没用到的材料（`from`）的整条丢掉，
  这样话题的出处都在日记的 `diary_sources` 里，忘记其中任何一份都会整篇删掉日记连同话题；再过她自有条目的过滤（`refusedSelfText`：≤20 字、敏感词与类别、标签、近 14 天原话 8 字连续相同、已知名字）、和前面留下的不重复，
  不过的整条丢弃、只在审计里记拒绝码；留下的存进日记 body 的 `topics`（一个都没留就没有这个字段，旧日记也没有），只进夜间自省的输入。
- 存在现有 `diaries` 表（`kind='private'`，`body.v=2`、`day`、`cardId`、`readDiaryIds`、可选的 `topics` 和 `topicMeta`），私密日记的分词另存 `diary_tokens`（迁移 3，只有词不存正文，删日记时一起删），她自己的会话里记忆工具能查到（目前那里的执行器不提供记忆工具，只在 Authority 一侧生效）；来源链用 `diary_sources`，位置标记“最后写完的北京日”
  在 metadata 键 `consolidation` 里、与日记同一事务提交；每次调用算全实体每天 200 批里的一批，网关到每日花费上限时暂停，00:00–06:00 后台整理
  给它留一批。走网关的维护入口：开思考（high），输出上限 4096（含思考），正文长度仍由 Authority 的字数校验把关；回答因长度被截断
  （`finish_reason: length`）不计入三次无效、不提交，下一拍重试。
- 日记是主观层：每篇记下写它时的人格卡 id，写日记时读的以前的私密日记、摘要里的感受都只取同一张卡的；私密日记只在这里和醒来的简报
  （最近一篇）被读回，不进任何人的对话、不进记忆工具。
- 忘记：摘要被删时用到它的日记整篇删，读过被删日记的日记也删（只走一跳），预览列出将删几篇、其中几篇还含其他内容，并列出“可能仍提到”
  的日记让主人逐篇决定；日记的忘记做不到彻底（只转述、不含相同词的找不到）。旧的自动私密日记不再生成，已有的保留，控制台标“旧版自动日记”。

### 明面日记（写在 `authority/src/diary.js`，名单、口令和读取在 `authority/src/open-diary.js`；不改表结构）

- 写给某个人看的日记。名单由主人在控制台管（没改过之前只有主人本人），名单里每个人每个北京日一篇，**每人单独一次模型调用，输入只有这个人
  自己当天的摘要和（同一张人格卡写的）感受**：没有别人的任何一行，没有她的对话里的自省（里面可能提到任何人），不读私密日记，也不带人的
  标签；这个人当天没有素材就不调模型。
- 排在当天私密日记之后（同一套时机、补两天、等后台整理），每次调用同样算每天 200 批里的一批、到当天上限停、走网关维护入口（开思考，上限
  4096，截断不计无效）。提示只写目的（“这是你写给这个人看的日记”）；硬校验与私密日记相同（结构、≤500 字、`usedIds` 出自给出的素材、敏感词
  命中不存、同一人同一天 3 次不合格放弃并记审计）。
- 存 `diaries` 表 `kind='open'`、`status='open'`，`body` 是 `{v:2, day, text, cardId, personId, taskId, at}`，来源链 `diary_sources`，每人的
  位置标记在 metadata 键 `consolidation` 的 `openDiary.people.<人>`；名单与口令哈希在 metadata 键 `openDiary`。`cardId` 只作记录：**读的时候
  不按卡过滤**（是写给对方的）。
- 忘记：这个人的摘要被忘，用到它的明面日记整篇删（`diary_sources`，与私密日记同一条级联）。它不进任何对话、不进记忆工具，也不进私密日记的输入。
- 读：只在房间页面的“笔记本”里，凭本人的日记口令。口令是 8 位小写字母数字（去掉易混的 0/o、1/l/i），只求能唯一确定是谁，Authority 只存
  sha256；因此口令不能再查出来，每次要都是换新的、旧的作废。拿口令：本人在自己的私聊里发“日记口令”（必须整条消息就是这四个字），QQ 桥
  不经模型直接问 Authority（`POST /v1/diary/code {streamId}`，只认这条会话绑定的人）并自己回一条消息；这条请求和回复都不落 observation、
  不进执行器会话，所以不进任何模型上下文和记忆；不在名单里回“还没有给你写日记。”。对方之后引用那条带口令的回复时，引用行里只放占位
  “（日记口令）”（桥记得是自己发的；重启后经 `get_msg` 取回时按回复的固定开头识别），口令原文不进模型。主人也可以在控制台给名单里的人换
  一个新口令（只显示一次）。房间服务用 room 凭据调 `POST /v1/room/diary {code}`，只拿到这个人最近 30 天的 `{day,text}`；任何错误口令
  （格式不对、作废的、已移出名单的人的）都是同一个 404；Authority 每分钟最多受理 30 次尝试，房间服务自己每个来源 6 次、合计 24 次。房间的
  公共状态 `GET /v1/room` 不变，不含任何日记或口令。
- 旧任务的“公开草稿”（只用主人授权公开的素材）随明面日记上线停止生成：worker 不再跑旧任务，已有的草稿保留，控制台标“旧版”，仍可经
  `/diary/publish` 公开；`/v1/maintenance/batch` 和 `/diary/draft` 已删。

### 夜间自省（`authority/src/reflection.js`，不改表结构）

- 每个北京日一次模型调用，在当天私密日记之后（03:00 起，05:00 前等后台整理和日记写完；只做刚结束的那一晚，不补）。
- 输入只有她自己的东西、只取当前人格卡：最近 3 篇私密日记（≤1200 字，人的标签一律换成“某个人”）、“最近聊到的话题”（近 7 天私密日记的
  `topics`，归一后去重、再过一次过滤，最新 8 个 ≤120 字，短 ref `t1..`）、近 7 天的心情和随笔、她自己读过看过的机器笔记、有效的自有条目和
  self 文档；不放挂在人名下的笔记、摘要、小卡、原话和群内容，只给短 ref。整个请求在网关 16000 字以内（原来 8000，记忆 worker 的各项请求一起放宽）：
  日记放宽到 1200（提示要三百字左右、最多 500，三篇平均 400 字以内都放得下），其余材料预算不变，各项全满时人格也不用截。
- 从话题提出的条目来源记 `chat`（`chat` 要引用话题或日记，`diary` 只能引用日记）；`derivedFrom.diaries` 记下提过这个话题的每一篇日记，
  忘记让其中任何一篇被删（摘要被忘 → `diary_sources` → 日记），由它产生的条目一起删。醒来时 `activity.about` 指到这样的 want，照常标成已做。
- 回答逐条校验（字数、来源一致、敏感词表和类别、标签、近 14 天原话 8 字连续相同、已知名字、条数上限），不合格整条丢弃只记拒绝码；刷新必须
  引用更新的材料；self 文档要求引用的条目刷新过、不能只来自外部内容、一晚改动不超过 160 字，主人可锁。
- 每次调用占当天 200 批里的一批，夜里给日记和夜间自省各留一批。写入的条目带 `derivedFrom`（含被引用条目自己的来源），忘记沿它级联。
- 主人在控制台“记忆”页读她的条目和 self 文档（`GET /self/reflection`，不含 `derivedFrom`），可以锁定或清空某张卡的 self 文档、删掉单条条目
  （`/self/doc/lock`、`/self/doc/clear`、`/self/item/delete`，都不算忘记）；“带进人格卡编辑器”只把文档正文加进人格编辑器“身份”一栏的草稿，
  保存仍走原有的人格流程。

### 画像（`authority/src/portrait.js`，不改表结构）

- 每人一份中立短文，写这是个什么样的人、和她什么关系；只进这个人自己私聊的 system（取代逐行的常驻档案，见
  [capabilities/conversation/README.md](../conversation/README.md)），别人的对话、群、她的私下时间（醒来简报和小卡）都没有。
- 时机：和日记、夜间自省同在夜里（03:00 起；05:00 前等后台整理、当晚私密日记和自省都做完），一次调用一个人，只给“上次画像之后有新事实或
  新摘要”的人做（合并后一人有两份当前画像也算）；主人锁定的不做。每次调用算当天 200 批里的一批（故障保险），走网关的每日花费上限，不另设限额。
- 输入只有这个人的事实（key、value，置顶优先，≤2600 字符）和摘要正文（不含她的感受，≤2600），加上一版画像；不带人格、名字、标签、账号和任何 ID。
- 回答逐句校验：每句必须引用给出的 ref（这个人名下有效的事实或摘要），没有引用、引用不存在、超长（每句 ≤120 字）或放不下（合计 ≤600 字）的
  整句丢弃，只记拒绝码；全部丢光不写，和上一版一字不差不写；结构不对算无效，同一人同一晚 3 次放弃。Authority 不按词面判断画像写了什么。
- 存 `memory_items`（collection `portrait`），每句存引用的记忆 id；当前版本是最新的有效一行，旧版本保留 10 份。读的时候再核一次引用：依据被忘、
  被同 key 新事实取代或已不属于这个人的句子当场不出现，全部不出现就退回事实清单。
- 忘记：任何一次忘记都把引用了被忘内容的句子从这个人的每一版画像里删掉（锁定也删），删光的那一版整行删除；预览列出哪几版各删几句。
- 合并：画像跟着人搬，被并入的人的画像成为保留者的第二份当前画像（显示较新的那份），下一晚用两人合起来的材料重写一份；撤销时被并入者的画像
  回到他名下并重新成为当前版本；锁跟着原来的人。
- 主人在控制台“人”页的“画像”卡片里看（`GET /people/portrait?person=p-xxxxxx`，只读）：每句话和它的依据、旧版本、锁定状态和上次运行结果；
  锁定只有接口（`POST /people/portrait/lock`），这一版控制台没有按钮，也不能改写或删句。

## Privacy and publication

Private reflection is not returned to external conversation capabilities. The operator console reads it only after an explicit click. An open diary is read by its own person only, on the room page with their passcode (Authority's `POST /v1/room/diary`); it reaches no conversation either. Public drafts were generated by the old task in a separate request from material the operator has explicitly authorized for public use; none is generated any more. A private diary is never supplied to a model for automatic “de-identification and publication”. Publishing a draft is a separate human operation and does not send a QQ message.

## Explicit forgetting

Natural aging only lowers routine recall/archives by world time. Explicit search/read/date recall can retrieve authorized cold memories; pinning protects routine recall. Unknown event time remains unknown and distinct from recording time.

Explicit forgetting is a previewed operator operation while paused. Authority erases controlled source content and tracked derivatives, records source tombstones, increments the memory epoch of the affected conversations (only the person's own streams for person-private material; every stream for public material), and leaves an external-cleanup job pending. This worker has no part in that cleanup any more: the content service, the channel's bridge and its executor each erase their own files inside their own running process and confirm to Authority, which keeps who has confirmed and refuses to resume the world until all have (authority/PROTOCOL.md, "Operator API and forgetting"). Nothing is stopped or restarted. The worker holds no operator token, runs no `systemctl` and opens no TCP connection; `base`, `operatorTokenFile` and `operatorPort` in memory-worker.json are no longer read (they stay in the file for a release rolled back to, see `config.js` ROLLBACK).

`ops/purge-execution.mjs` remains as the owner's manual fallback for a service that cannot come up (docs/DEV_WORKFLOW.md, "忘记之后的清理"). Its descriptor (version 2) admits only the conversation executor's session directory; it deletes the transcripts of every earlier memory epoch of the affected streams (each plan entry carries that stream's own new epoch). Unknown layout refuses cleanup; it never guesses other directories. Startup failures of the worker log only a stable code such as `MEMORY_CONFIG`. Opaque QQ dispatch request hashes remain as forgotten tombstones, without the forgotten content. No content backup is manufactured by deletion.

QQ platform records, provider-side records, external exports/backups and SSD forensic recovery are not claimed to be erased. Formal runtime data lives on the production host (home-agent); migration preserves the existing world rather than rebuilding it from laptop history.

## Test coverage / current limits

- The diary: request shape, answer shaping, commit/invalid/deferred paths, and UDS Authority → gateway → one private diary and then the owner's open diary (a friend's word is in no open request; a friend off the list gets none), with no further request on later ticks and neither old task's instruction ever sent. Real provider output has not been looked at for either diary.
- Synthetic data and a fake upstream cover UDS Authority → gateway → private diary transport, paused/no-input zero calls, public/private separation, daily limits, source binding and cleanup success/failure; and for consolidation the request shape, answer shaping, commit/invalid/deferred paths and the same transport end to end.
- Consolidation output of the real provider was looked at once on invented chats (`scripts/consolidation-quality-bench.mjs`, development only); it has not run on production dialogue.
- Not covered: live long-term learning or real provider diary output.
