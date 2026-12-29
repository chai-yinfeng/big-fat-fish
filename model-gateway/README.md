# Private model gateway

Node 24, standard library only. The network-capable host gateway owns the real
DeepSeek credential. The conversation executor (and the content/memory workers)
get only an opaque inference token and the inference socket; it must not see the settings file, launch configuration,
operator credential, control socket, or Authority credential.

```sh
node model-gateway/main.mjs --config /absolute/private/model-gateway.json
node --test model-gateway/server.test.mjs
```

The launch JSON must be an owner-only regular file (0600), never environment
variables containing the provider key:

```json
{
  "settingsFile": "/absolute/private/model-settings.json",
  "inferenceSocket": "/absolute/private/inference.sock",
  "controlSocket": "/absolute/private/control.sock",
  "inferenceTokenHash": "<sha256 lowercase hex of opaque inference token>",
  "operatorTokenHash": "<sha256 lowercase hex of existing console token>",
  "authority": {
    "socketPath": "/absolute/authority/api.sock",
    "tokenFile": "/absolute/private/health.token"
  }
}
```

All three gateway paths must be absolute and distinct; hashes must be distinct
64-character lowercase SHA-256 hex values. `authority.tokenFile` is the existing
health-only `health` capability (policy `health.v1`, in an older installation still written `learning.v1`; no actor or stream binding), not admin. Main calls only
`new AuthorityClient({socketPath, tokenFile}).health()` and supplies its `.world`
to the gateway. Health failure fails inference/settings updates closed.

Sockets are 0600; parent directories must be owned by the gateway UID and not
writable by group/other. Provision appropriate same-UID service ownership and
role-specific mounts; do not chmod sockets public. Existing non-socket targets
and live sockets are refused. Dead sockets are recovered only after an inode
check. Deployment runs one controller via systemd and the live Unix socket
ownership check; there is no extra PID/lock-file mechanism. Settings use 0600
exclusive temporary files, fsync, and atomic replacement. SIGINT/SIGTERM abort
active upstream requests and close both servers.

## API

`server.mjs` exports `MODELS` and
`createModelGateway({ settingsFile, inferenceSocket, controlSocket,
inferenceTokenHash, operatorTokenHash, worldStatus, fetchImpl = fetch,
upstream = 'https://api.deepseek.com/chat/completions' })`, returning async
`start()` and `close()`. `worldStatus()` must resolve `{paused: boolean}`.
Only trusted embedding code may override fetch/upstream; main exposes neither.
`main.mjs` also exports `main(args)` for embedding.

Control socket uses `Authorization: Bearer <console token>`:

- `GET /model`: `{ok:true,value:{provider:'deepseek',model,configured,status,lastTest?}}`.
  Status is `unconfigured`, `configured`, `verified`, or `error`. No credential
  fragments or key length are exposed.
- `POST /model {model,apiKey?}`: models are exactly `deepseek-flash` and
  `deepseek-v4-pro`. Blank/omitted key retains the current key; first configuration
  requires a nonblank key. Only while the world is paused, with no active
  inference; otherwise 409. Changes reset test status to `configured`.
- `POST /model/test {}`: explicit, potentially billable fixed 16-output-token
  connectivity probe, with no persona/world/prompt data. Allowed while paused.
  Returns `{ok:true,value:{ok,code?,model}}`; records sanitized `lastTest` using
  Unix milliseconds. HTTP success with invalid JSON/choices fails the probe.
- `POST /cancel {}`: abort every active inference/probe for maintenance. A
  concurrent probe may settle with `CANCELLED`; cancellation is not verification.

Inference socket uses `Authorization: Bearer <opaque inference token>` and only
`POST /v1/chat/completions`. The worker sends model `deepseek`; gateway rewrites
it to the configured real model and clamps/defaults `max_tokens` to 4096. Thinking:
a body with `thinking.type=disabled` is sent with thinking disabled (no
`reasoning_effort`); anything else is sent with `thinking.type=enabled` and
`reasoning_effort=high`. The executor decides per run (everyday chat follows the
world's `chatThinking` switch, off by default; runs she starts herself and runs
with a background event think; a poke follows the switch); nothing else of the body
chooses thinking or its effort. `POST /v1/memory/completions` (consolidation, the
diaries, the nightly reflection) always thinks (enabled, high) with an output cap of 4096
(`MAINTENANCE_MAX_TOKENS`, reasoning included; also the default); the caller cannot
turn it off (the body is closed). Its input is at most 3 system/user messages and
24000 characters (`MEMORY_INPUT_CHARS`: room for a whole persona card); the memory worker keeps each of its
requests (consolidation, the diaries, the night summary, the reflection, the relations)
within it. An answer may then end with
`finish_reason: length`: the memory worker retries it instead of reporting it
invalid. A paused world
returns 409 and unconfigured running world 503, without calling the provider.
The gateway rechecks world state immediately before upstream fetch. The bounded
JSON body otherwise retains messages, `reasoning_content`, tools and tool IDs.
Successful upstream body bytes pass through unchanged (including SSE), without
forwarding upstream headers. Client disconnection aborts upstream. Requests use
redirect rejection and bounded deadlines. Failures expose only fixed safe
codes/messages, never upstream error text or headers. No prompt/response/key logs.
A failed vision/web/maintenance/activity call writes one stderr line, `gateway capability failed: <row>
[<op>] status=<upstream HTTP status or -> code=<code> ms=<ms>`, plus at most a short upstream
`error.code`/`error.type` (`upstream=`) or network cause (`cause=`), each ≤64 of `[A-Za-z0-9_.-]`;
never a URL, query, content, key or request body.

For model changes, pause the world, drain/stop the worker tool loop, call `/cancel`,
then update settings and start a new conversation as appropriate before resuming.
The gateway cannot infer a conversation boundary from individual HTTP requests.
Changing the console setting does not require a gateway/worker restart. The
executor's model metadata must remain valid for both selectable models.

The conversation executor (`capabilities/conversation/model.js`) defines a pi-ai
provider `companion`, model `deepseek`, API `openai-completions` with explicit
DeepSeek compat (`thinkingFormat: deepseek`, replayed `reasoning_content`,
`max_tokens`), and reaches only `inference.sock` through a Unix-socket fetch; it
has no TCP network access.

## Daily spend cap

The gateway meters money per Beijing day (Asia/Shanghai, independent of the host
TZ) in three private files next to the settings file: `spend.json` (state),
`spend-settings.json` (cap, tiers and one person's share) and `model-pricing.json` (price table).

- Prices: written on first start with DeepSeek's official table verified on
  2026-11-08 (api-docs.deepseek.com/zh-cn/quick_start/pricing): flash 0.04/2/8 CNY
  per 1M tokens (cache hit / miss / output) at peak, half off-peak; v4-pro
  0.30/9/27 peak, half off-peak; web search/fetch 0.005 per call; vision is a
  conservative 0.01 per call. Peak is Mon–Fri 09:00–12:00 and 14:00–18:00 Beijing
  time. Chinese statutory holidays are off-peak all day: the 2026 and 2027 dates from
  the State Council notices are built in (`CN_HOLIDAYS` in `spend.mjs`) and are added
  to whatever `peak.offPeakDates` lists, also for a file written before they existed;
  a year without data gets no holiday discount. The file is
  re-read before every reservation; an invalid file falls back to peak prices at
  every hour (`pricing: 'fallback'`).
- Chat requests are forced to `stream_options.include_usage`; usage (cache hit,
  miss, output including reasoning) is read from the SSE stream as a side channel
  while bytes pass through unchanged. Each call reserves an estimate (prompt
  characters at the miss price plus max output) and settles to the reported usage;
  no usage charges the reservation; a provider error releases it; a reservation
  held across a restart is charged.
- One cap (default ¥5), the only limit: below 100% every call runs; at 100% every call is refused with 429
  `BUDGET_EXHAUSTED` before the provider is contacted, whatever its category: a reply, a run she starts herself
  (category `proactive`: a `/v1/chat/completions` request with the header `x-companion-run: initiated`, set only by
  the conversation executor), a turn in a group conversation (category `group`, usage row `group-chat`: the same
  request with `x-companion-run: group`), a completion of the agent working on a piece of work somebody handed over
  (category and row `task`: `x-companion-run: task`, set by the content service; always `deepseek-flash` with thinking on
  and at most 8192 output tokens, whatever the chat's settings), `/v1/memory/completions`, `/v1/activity/completions`, vision and web. A
  vision/web call refused at the cap answers 429 `SPEND_RESTRICTED` (its usage reason stays `spend_tier`); QQ then
  stays silent instead of sending the attachment notice. The cap includes the owner's own chats.
- Spend by person. A caller may name whose a call is with the header `x-companion-person: <tag>`: a 22-character tag
  Authority derives for a friend's private conversation (a keyed hash of the person and the Beijing day; the owner,
  groups and her own conversation have none). It is read for ordinary chat (pokes included),
  `/v1/activity/completions`, vision and web; ignored for maintenance, runs she starts herself and group turns; never
  sent to the provider. `spend.json` adds `byPerson: {tag: micro-yuan}` (spent and held; at most 256 tags; emptied with
  the day). It only counts: no call is ever refused for a person's own spend.
- Control socket: `GET /spend` → `{day,timezone,spentYuan,reservedYuan,capYuan,percent,tier,byTier:{conversation,maintenance,vision,web,generation,proactive,group,activity},calls,unreportedUsage,window,pricing,tokens:{requests,cacheHit,cacheMiss,output,reasoning},tokensBy:{<category>:{same}},history:[{day,tokens,tokensBy}]}` (`tokensBy`: today's by spend category, only categories with reported usage; `history`: the Beijing days before today that had any, 7 days in all with today, oldest first)
  (`tier`: `normal`, or `exhausted` once the cap is used up; `tokens`: the day's reported chat/maintenance usage,
  observation only); `GET /spend/people` → `{day,capYuan,totalYuan,tags:[{tag,yuan}]}`: the day by tag, for Authority
  to match to people (it holds the key; the gateway still knows nobody), only on the control socket, which only
  Authority's operator server calls, with the operator's token; `POST /spend/settings {dailyCapYuan}` validates
  0.01 ≤ cap ≤ 1000 (any other field is 400), persists atomically and applies to the next reservation without restart
  or pause. Fields an older release wrote to `spend-settings.json` (`reducedPercent`, `restrictedPercent`,
  `personPercent`) and a day's `grants` in `spend.json` are kept as they are and not read, so a rollback reads its own.

## 花费：与 Authority、桥和控制台的衔接（中文）

“每日花费上限是唯一的限制”这条契约在 [ARCHITECTURE.md](../ARCHITECTURE.md)“花费”；上面一节是网关自己的计量，这里是其余各方怎么配合
（原在 ARCHITECTURE.md）。

- 每日花费上限按北京时间日，默认 ¥5（控制台可改）：不到 100% 一切照常，到 100% 网关直接拒绝所有模型调用（回复、她先开口、群聊、后台整理、
  看图、联网、视频摘要和静帧），桥对任何人静默。chat 按流式 usage 计价，区分高峰/闲时。看图、联网只计次数，没有每日次数上限，只受每日
  上限约束。
- 到上限的提醒：桥遇到每日花费上限用完（`budget_exhausted`）时经 `POST /v1/limits/hit` 上报（只报自己渠道的会话）；Authority 每北京日给主人
  排一条固定提醒（桥里写死的文字：额度用完、明天恢复、谁用了多少看控制台；不带金额，不调模型；当天记在 metadata `initiations` 的
  `limitNotices` 里，不改表结构；没有安静时段，什么时候都照发）。
- 按人花费：Authority 给非主人的私聊 scope 带一个 `spendTag`（对人和北京日期的带密钥哈希，网关认不出是谁、也连不上两天；密钥在 metadata
  `spend.tagKey`），执行器（只在普通聊天和戳一戳）与内容服务（看图、联网、看视频的摘要和静帧）以请求头 `x-companion-person` 带给网关，
  网关按标签累计（`spend.json` `byPerson`），只计数、从不因此拒绝。金额只在控制台请求时由 Authority 用转发的操作员令牌向网关读
  （`/spend/people`，Authority 不保存金额、不持有网关凭据），控制台花费页“按人花费”按人显示（不透明标签；人员页数据已读过时附渠道和打码
  账号）。她先开口的回合、群聊、后台整理不带标签。标签不进模型上下文、会话文件和日志；后台任务的标签只在内存里，重启后重跑的任务不记到
  任何人头上。
- 旧版本留下的 `ownerDecisions`、设置文件里的档位和份额字段、`usage-limits.json` 原样保留、不再读取（回退时旧版本照常读它们）。
- 同一处按日累计上报的 token（命中/未命中输入、输出、其中推理、请求数），也按花费类别分开累计，前几天的数字连同今天一共留 7 天；控制台概览显示缓存命中率、今天各类别的命中率和前几天的整体命中率；只用于观察，不参与上限。
- 她先开口的回合记在 `proactive` 类别。醒来的回合同样记在 `proactive` 类（开思考）：按 deepseek-flash 的价目估算（推断，未实测），每次醒来
  一到两次模型请求，输入主要是她自己会话的重放窗口（稳定后约 8k–15k token），不命中缓存时高峰约 ¥0.02–0.04、闲时减半，每天 6 次（默认）约
  ¥0.1–0.25；每次都跑满输出上限的最坏情况约 ¥0.7/天，到每日花费上限就停。
- 能力用量账本（控制台“花费”页“能力用量”）：每种声明过的能力一行（聊天、后台整理、看图、表情识别、联网、语音合成、语音识别、主动开口、
  看视频、视频摘要、视频静帧，以及她自己看视频的三行和她自己联网一行；旧版本留下的演示任务行原样保留、不再显示），各行只计数、没有每日次数上限（看视频按每天新看的视频数计，缓存
  命中不占；视频静帧的钱记 `vision` 类）。视频摘要的钱记在 `activity` 类别，到每日花费上限停，停了笔记就不做摘要。账本只观察：钱仍以
  `spend.json` 为准，整合批次仍在 Authority。本地 TTS/ASR 由 content 服务事后上报，账本不可用不影响发语音。

## Activity completions

`POST /v1/activity/completions` (inference socket) is the model work of something she does besides
talking; today the content service's summary of a video's machine transcript
(`capabilities/providers/video`). It has the bounded shape of `/v1/memory/completions` (no tools,
`stream:false`, at most 3 system/user messages) with an input of at most 16000 characters (`ACTIVITY_INPUT_CHARS`), but with thinking disabled and output capped
at 1536 tokens (`ACTIVITY_MAX_TOKENS`) but its own usage row (`video-note`) and spend category (`activity`, refused at
the cap with 429). An older release has no such route (404): the caller then files
its note without a summary. A request marked `x-companion-run: own` (a video she watches on her own) is counted in the
row `video-self-note` instead; any other value of the mark changes nothing here.

## Usage ledger

Next to the spend files the gateway keeps a daily usage ledger (`usage-ledger.mjs`, Beijing
day): one row per declared capability (`capabilities/providers/index.js`: chat, consolidation,
vision, web, speech-tts, speech-asr). It only observes and shows; it never refuses a model call
and a ledger that cannot be written never fails or delays one.

- Files: `usage-ledger.json` (today) and `usage-history.jsonl` (one line per finished day, the
  newest 90); an older release's `usage-limits.json` (its overrides of daily limits) is left as it is
  and not read. No earlier release reads the first two, and an unreadable or invalid one is started afresh instead of stopping the gateway.
- Money stays with the spend meter: `spend.json` is unchanged and each row's cost is what
  `settle` charged. `capability-usage.json` is unchanged too and still holds the vision/web
  daily counts (an older release refuses to start on a file with unknown fields); the ledger
  reads `visionCalls` / `webCalls` from it as the rows' `used`. Consolidation's batch limits stay
  in Authority (`GET /memory/consolidation`). A row of a capability this release does not declare
  (counted by a newer release before a rollback) is kept in today's file, unseen.
- A row: `used` (today's count; no row has a daily limit), `calls`,
  `ok`, `failed`, `denied` by reason (`daily_limit` only from an older release, `spend_tier`, `paused`, `quiet_hours`,
  `cooldown`, `not_configured`, `busy`, `blocked`), `units` (chat and consolidation: reported
  `inputTokens` / `outputTokens`; speech: `chars`, `audioSeconds`), `costYuan`, `busyMs`.
- A search or page read (`/v1/web/search`, `/v1/web/fetch`) marked `purpose: 'self'` is counted in the row `web-self`
  instead of web's (and not in `webCalls`): one she makes on her own, in her own conversation (a wake-up or her work time).
  The money stays in the `web` spend category, so the cap stops them like web. Any other `purpose` is 400 and the mark is
  never sent to the provider. The content service sets it from the scope Authority bound (`personId` `person:self`,
  `capabilities/media/service.js` `webPurpose`), never from the request: `/v1/content` is closed to the declared
  `CONTENT_FIELDS`, which have no `purpose`, and no model tool has a field that reaches it. (Her own videos use the
  `video-self*` rows: `x-companion-run: own` on the summary, `purpose: 'self-frame'` on a still.)
- A picture of `/v1/vision/describe` marked `purpose` is counted in its own row instead of vision's:
  `sticker` (a first look at a sticker), `frame` (a still of a shared video, row `video-frame`), `self-frame` (a still
  of a video she watches on her own, row `video-self-frame`) or `task` (a picture read for a piece of work, row
  `task-look`; answered with up to 4096 tokens and 12000 characters where the others have 512 and 2400, and charged the
  tokens it used, or the flat price of a picture when the provider reported none); the money stays
  in the `vision` spend category, so the cap stops them like vision. Any
  other `purpose` is 400. The mark is set by the content service; the gateway does not tell the holders of the
  inference token apart (they share it). What keeps the model from setting it is the executor's tool layer: no
  model tool has a field that reaches `purpose`, and Authority's `/v1/content` passes none.
  Chat and consolidation rows count model requests, not turns or batches. A malformed request
  is not counted.
- Inference socket (the `inference.token` holders): `POST /v1/usage/record
  {capability,outcome:'ok'|'failed'|'denied',reason?,units?,busyMs?}` for a capability its own
  process runs (today the content service's local TTS/ASR; never a gateway-counted row, never
  money), and `POST /v1/usage/reserve {capability}` to count one use of such a capability before it runs
  (never refused for a count; no declared capability needs it yet).
- Control socket: `GET /usage` → `{day,timezone,rows:[{id,title,kind,unit,used,calls,ok,failed,denied,units,costYuan,busyMs,spendCategory,provider}]}`
  (`provider`: who serves the row now, read when asked, not stored: an adapter's id when one offers an operation of the
  capability (the first with a key, else the first), else `local` for a local capability, else `deepseek`; an open string,
  not a list of two);
  `GET /usage/history?days=7` (1–90) → `{timezone,days:[{day,rows:{id:{…}}}]}` newest first, only
  the capabilities used that day. There is no route to change a daily limit; after a rollback the older
  release enforces its own defaults (and `usage-limits.json`, if it wrote one).

## Provider adapters

Every paid key lives in the gateway. Besides the DeepSeek key (`settings.json`, unchanged) the gateway
keeps one key per provider adapter and reaches each adapter's operations through three actions. This
release ships no adapter (`providers/index.mjs` exports an empty list), so nothing can be submitted;
adding a provider is one module there plus one import line. The shape of an adapter is documented in
that file. It only describes HTTP exchanges; the gateway owns the key, the network, the money and the
ledger.

- Files next to `settings.json`: `providers.json` (`{schema:1,keys:{<provider>:<key>}}`, 0600, written
  atomically like the settings; a key of a provider this release does not know is kept) and
  `provider-jobs.json` (async jobs: ids, operation, provider, state; no key, input or result). No
  earlier release reads either. An unreadable `providers.json` does not stop the gateway: no adapter
  has a key and none can be stored until the file is fixed; it is never overwritten.
- Control socket: `GET /providers` → `{providers:[{id,title,configured,operations:[{name,mode}],managed,capabilities:[{id,title}],available,unavailable?}]}`:
  DeepSeek first (`managed:'model'`, its key is set with `POST /model` as before), then each adapter
  (`managed:'providers'`), then this host (`id:'local'`, `managed:'local'`, `configured:true`: it needs no key) when it
  serves anything. Only whether a key is set; never a key, its length or a fragment. `capabilities`: the metered
  capabilities it serves now (the same rule as `/usage` `provider`; each one exactly once over the list). `available`:
  whether a call to it would be sent now; when false, `unavailable` is a ledger refusal reason (`not_configured`: no
  key; `paused`: the world is paused; `spend_tier`: the day's cap is used up). This host's work is not run by the
  gateway: `available: null` (the speech models' state is the console's runtime card). The id `local` is reserved: no
  adapter may take it.
- Not built yet: a count of fallbacks (a call one provider did not take that another served). When a second provider
  can serve the same capability, it goes into the ledger row as a count next to `denied` (written by the exit that fell
  back, in `usage-ledger.json` and the history line) and from there into `GET /usage` and the provider's `/providers`
  entry; nothing reserves a field for it today.
  `POST /providers/key {provider,apiKey}` stores an adapter's key and `POST /providers/clear {provider}`
  removes it → `{provider,configured}`. Both apply to the next call and need no pause. `deepseek` and
  unknown providers answer 400.
- An operation is named `<capability id>.<action>` (`image.generate`). The capability declaration
  (`capabilities/providers`) gives its ledger row, spend
  category (`generation`, refused at the cap) and units. An adapter whose operation
  names no gateway-counted capability stops the gateway from being built. `mode` is `sync` (the submit
  exchange answers with the result: OpenAI, MiniMax and Seedream pictures) or `async` (it answers with a
  task that is polled: Seedance video, Replicate predictions).
- Inference socket (the `inference.token` holders):
  - `POST /v1/provider/submit {operation,input}` → `{job,operation,state,outputs}`; `state` is `done` for
    a sync operation, `pending` for an async one. `input` is the adapter's own bounded JSON (body ≤ 3 MiB).
    The first adapter that offers the operation and has a key takes it. Refusals, each counted in the
    ledger row: 409 `WORLD_PAUSED` (`paused`), 503 `UNCONFIGURED` (`not_configured`), 429 `SPEND_RESTRICTED`
    (`spend_tier`), 429 `BUDGET_EXHAUSTED` (`daily_limit`), 503 `UNAVAILABLE` with 64 jobs open (`busy`).
  - `POST /v1/provider/status {job}` → the same shape. While the job is pending this asks the provider
    once; the caller sets the pace, the gateway runs no timer. 404 for an unknown job.
  - `POST /v1/provider/fetch {job,output}` → the bytes of result file `output` (0-based) of a finished job,
    with its media type: a URL result is downloaded from one of the adapter's declared hosts at that
    moment and streamed (≤ 64 MiB), a base64 result was kept in memory. Nothing is stored on disk.
- Money: the adapter's estimate is reserved before the submit and a daily slot of the capability is
  taken (it stays taken when the provider fails). A finished job is settled to the cost the adapter
  derived from the provider's answer, or to the estimate; a task that failed or a submit the provider
  refused is released; a request whose outcome is unknown (cut connection, unreadable answer) is charged.
  The ledger line (`ok`/`failed`, cost, units, elapsed time) is written when the job ends.
- Restart: an async job is read back and can still be asked about and fetched. Its reservation was
  charged in full by the spend meter at the restart (as for any reservation), so the later ledger line
  carries no cost. A sync result not fetched before a restart is gone. A job nobody asks about is
  dropped after 72 hours (async; charged if still pending) or one hour (sync).
- Network: an adapter's requests go only to its declared `hosts` (HTTPS, redirects refused). An adapter
  with `proxy:true` goes through the host's outbound HTTP proxy when the gateway process has
  `COMPANION_OUTBOUND_PROXY` (e.g. `http://127.0.0.1:7890`; not a secret, set in the unit when the first
  such adapter ships; `proxy-fetch.mjs`, node:https with an Agent's `proxyEnv`, Node ≥ 24.5). Chat,
  vision and web keep the global fetch and never use the proxy.
- `main.mjs` cannot be given an adapter, a capability list or a fetch: only embedding code can
  (`providers`, `capabilities`, `fetchImpl`, `proxyFetch` of `createModelGateway`). The staging launcher
  and the tests use that for the mock adapter in `deploy/staging/fake-provider.mjs`, which is not part
  of a release.

Tests use injected fetch mocks, not real DeepSeek calls. They exercise token
isolation, paused gates, atomic private settings, SSE/tool/reasoning bytes, model
rewriting/token caps, safe upstream errors, explicit probes and cancellation.
