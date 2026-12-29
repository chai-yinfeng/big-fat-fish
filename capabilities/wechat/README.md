# WeChat channel (bridge side)

WeChat is read off the screen of the official Linux client. Two processes:

- the **screen driver** `wxscreen` (`screen/`, runs from an image of its own): reads, OCRs and types; it exposes only the small
  socket interface in [DRIVER-API.md](DRIVER-API.md) and knows nothing of Authority, the persona or memory;
- the **bridge** (this directory): holds the `wechat` capability credential and calls only Authority's observe,
  context, admit, initiations, groups and group members, its content route (a finished background job's result,
  `jobResult`; the person's pictures and stickers, `ingest` and `describe`), and its own conversation executor's
  `/execute`.

| File | What |
|---|---|
| `bridge.js` | `WeChatBridge`: what only WeChat has (driver events, login, send ids, pictures and files, facts, group titles); the turns themselves are shared with QQ: [capabilities/channels/](../channels/README.md) |
| `source.js` | a driver event → an observation and her input line; the fixed channel-fact lines |
| `night.js` | what messages of her night say beyond their observation, kept until her morning turn |
| `group.js` | groups: opaque group and member codes, the default numbers (`group` in the config); when a heartbeat is due: `capabilities/channels/groups.js` |
| `driver-client.js` | the bridge's client of DRIVER-API.md |
| `dispatch-forget.js` | forgetting the bridge's records (in process and offline) |
| `config.js`, `wechat-bridge.example.json` | `operator/wechat-bridge.json`: keys, checks, an example with placeholder values |
| `main.mjs` | the process: event long poll, state and initiation timers, the operator control socket; SIGTERM ends the long poll at once (an event not begun is read again by the next start) and gives a turn that is sending at most 10 s to end |
| `test/fake-driver.mjs` | a fake driver on the same socket interface (tests and staging) |

Channel declaration: `capabilities/channels/wechat/manifest.js`. Credentials: `deploy/authority/prepare-wechat.mjs`.

## Rules the bridge keeps

- An account is the friend's remark code (`^Z\d{2}$`, e.g. `Z01`); its actor is `wechat:user:Z01`, its conversation
  `wechat:private:Z01`. The owner's code is set by the operator (Authority operator `POST /wechat {ownerAccount}`,
  only while paused), which binds it to the owner; everyone else with a code is admitted on their first message.
  On her client the remark may be the code alone or the code, a space and a name for the eye (`Z01 张三`); only the
  code counts, and the name never leaves the screen driver. A code must be unique among her contacts: this is an
  operating rule the code does not check, and two people with the same code are mixed into one account.
- Its lasting records hold no conversation text: per message an opaque hash with a status; per send its id, status,
  time and length. Text is on disk only while it waits: a message not answered yet (`dispatch.pending.json`) and what
  came with the messages of her night (`dispatch.night.json`, below).
- A text is observed with `origin: 'screen-ocr'` and its `confidence`. Below 0.9 (`source.js` `LOW_CONFIDENCE`) her
  input marks it "可能识别错", and it is no memory evidence: Authority (`policies.js` `SCREEN_OCR_MIN_CONFIDENCE`, kept
  equal) takes a screen read as the person's own words only at 0.9 or above; below that, or without a confidence,
  review rejects it (`ocr_confidence_low`).
  Pictures, voice, cards, files and stickers are observed as fixed lines (`origin: 'attachment'`); a voice's line holds
  its transcript when there is one.
- Pictures and stickers (private conversations; DRIVER-API.md "Pictures, stickers and quotes"): an `image` or `sticker`
  event with a `mediaId` is observed as `[对方发了一张图片]` / `[对方发了一个表情]` whatever becomes of its picture (so
  the same message observed again after a restart is the same observation). Just before the message joins its
  conversation's burst, the bridge takes the thumbnail once (`GET /media`) and keeps the PNG on the message in memory
  only (never on disk, never in a log). When its turn has filed the observation, the PNG goes to the content service
  through Authority in that conversation's scope: `ingest` under the message's eventId (forgetting the message takes the
  picture and what was made of it, as on QQ) and `describe` (a sticker with `sticker: true, collect: false`: recognised,
  never collected into her library, since a screenshot crop's bytes and so its hash differ each time). The look and
  its lines are QQ's (`capabilities/channels/perception.js`): under the head "以下是附件派生感知，不是用户输入的逐字文字",
  `图片 … 的机器描述（来自聊天窗口缩略图截屏）` / `表情包 …：…（机器描述，来自聊天窗口缩略图截屏）`, never the person's words and
  no memory evidence. A look the daily cap refused says she did not see it; no `mediaId`, a 404 (taken, older than 10
  minutes, a driver restart), no content service or any other failure: the fixed "未读取" line, and the turn goes on.
  When the event carries `opened` (driver 0.6.0 on, not in production yet), that picture is taken instead and its label says
  so, with its pixels: `（来自点开后的图片，4032×3024 像素）`; not got: the thumbnail, labelled as one. Its bytes are filed as
  they are, like a picture on QQ (the content service keeps at most 8 MiB each, 7 days, or until it is forgotten), and
  shrunk for each look (`capabilities/media/normalize.js`). Group pictures stay fixed lines. A turn without the person's words looks her
  memory up by what was seen (as on QQ), else carries no `queryText` (the executor refuses an empty one).
- A voice's transcript (`transcript` on a `voice` event, private conversations; WeChat's own 转文字, read by OCR): the
  one line `[对方发了一条 N 秒语音（微信自动转写，可能听错）：…]` is both what is observed (`origin: 'attachment'`,
  `transcript: true`) and what her input says. It may be a source of memory, and what rests on it stays marked as maybe
  misheard (authority/PROTOCOL.md). Without one: `[对方发了一条 N 秒语音，未转写]`, no evidence.
- What a card or file shows (`card` on a `card` event, private conversations): one bracketed line with title,
  description and source, or a file's name and size, saying that it was not opened and that these are not the
  person's words; a link's address when the driver has it (`card.url`) stands after the line, so that the page or video
  can be read as any address a person sends; without one the line says that only the card was seen, and that she may
  search by its title and source and say so when she finds nothing (nothing is searched for her). Observed only as `[对方发了一张链接卡片]`, `[对方发了一个文件]` and the like. All of it is checked for type and length and made one line without square brackets of its own; anything
  out of shape is the fixed "未读取" / "未转写" line. A turn without typed words looks her memory up by the
  transcript or the title.
- A file whose bytes the driver has (`mediaId` on its `card` event): taken once like a thumbnail, in memory only, then
  filed and read through the content service (`perceiveFile`, capabilities/providers/file/): her input has the card's
  line and the start of its text, or why it could not be read, and the ref for `readfile`. No bytes: the line with the
  name and size; above 8 MiB by the size on the card, the line says so.
- A quote (`quote` on a `text` event, private conversations): a line before the person's words of that message,
  as QQ's quote line, as the screen read it (`[引用：名字：内容]`; whose words is not decided, only the person's own
  remark code reads `对方`; a quoted picture's content is `[图片]`). At an
  `ocrConfidence` of 0.9 or more (the same threshold as a text) it is the platform's text; below,
  `[引用（屏幕识别，可能识别有误）：…]`. It is never observed and never evidence. The log has neither a description
  nor a quote.
- While she sleeps Authority keeps a message's observation (a fixed line, a voice's line with its transcript, or the
  typed words); what else it says is kept
  by the bridge (`night.js`, `dispatch.night.json` beside the state file, 0600, written whole, by the message's opaque
  request id): a card's or file's line, a quote, what was seen in a picture or sticker or read of a file, and that
  a text was read with low confidence (the mark, as by day). No typed text, no picture or file bytes, no evidence. A picture or file is
  fetched and looked at when it comes (the driver holds it for 10 minutes), under the same cap, with no turn or lease, and nothing waits for it; one that cannot be looked at keeps its
  observation's line, and one a restart interrupts is not looked at again. Her morning turn, or the turn it rides on,
  reads every message as it would read by day, in its place (Authority says where each stands: `night` of the
  hand-out); the content of the earlier ones Authority only sums up stands before the first shown one. Without typed
  words among the shown ones her memory is looked up by transcripts, titles and what was seen. Over the turn's 24000
  characters the newest content is kept and `wechat.night_content` counts the rest. It goes when that turn has ended,
  however it ended (Authority hands a night out once), when the message is forgotten (online and offline, a look under
  way included), and after 36 hours in any case (`NIGHT_KEEP_MS`). A restart only reads it back: no turn comes of it.
- A recall, a gap and a message sent
  from the phone are channel facts in her next turn: never observed, never anybody's words. A gap of the whole channel
  (account `*`, after a driver restart) goes to the next turn of each conversation within ten minutes.
- Delivery: the send record is written (`sending`) before `/send`; only `sent` is delivered; `failed` means nothing
  went out; anything else is `unknown`; a restart turns `sending` into `unknown`; a sendId is never handed over twice
  as a new attempt (an `unknown` with reason `in_progress` is asked again with the same sendId, at most 3 times: that
  only reads the result).
- A stop (SIGTERM) hands nothing more to the driver. A turn that has sent something ends at once, or as soon as the
  driver answers for the message in flight: the rest is unsent (`partial`), reported and observed as usual. A turn that
  has sent nothing yet is taken up again by the next start. Known limit: when the driver does not answer within those
  10 s, or the process crashes, no delivery report is made, so her replayed history shows the whole reply as sent. A
  reply with a file is the exception: the next start reports it from what the record holds (kinds, statuses and lengths,
  no text and no file name), what was in flight as unknown and what came after it as unsent.
- Files a task made for the person (private conversations; `capabilities/providers/task/`, "交回文件"; needs a driver
  from 0.5.0 on, in production since 2026-12-29): when the driver's `GET /health` says `files: true` (asked once per connection) as a turn begins, the executor is told so (`files`), and
  only then can she attach one. After her reply the bridge asks the content service once what is attached (`pending`;
  references only, kept in the record), sends the text, then each file by `POST /send-file` with the bytes read just
  before (`asset`, in this conversation's scope). The same rules as for a text: a record before the call, one sendId per
  file, `sent` alone is delivered, `unknown` is never sent again, the first one that did not go out ends the reply, and
  what the person said meanwhile holds it back. A large file is watched by the driver for minutes: `in_progress` is asked
  after by the same id, at most 360 s in all; the lease was renewed just before, other sends and turns wait, and
  what the person says is answered next. A 404 (an older driver) is `failed`. She and her memory are told by name
  which file went out and which did not.
- While the driver is not `LOGGED_IN` nothing is sent: a ready reply waits up to `sendHoldMs` (15 min), then the turn
  ends `held` and its messages stay unsent for good.
- Pacing is QQ's (`capabilities/channels/pacing.js`) except the wait for a burst: quiet 5 s, at most 15 s after its first
  message (`config.js` `WECHAT_PACING`; `pacing` in `wechat-bridge.json` overrides it). The screen driver reads a burst
  in batches a few seconds apart, and QQ's 2.5 s / 8 s answered the first batch alone.
- Before each message of a private reply (a split reply: before each piece) the bridge takes the driver's events (no
  wait) and looks whether the person said more that no turn has taken (`channels/turns.js` `newerWaiting`); the
  driver looks again as it opens the chat (`/send` `checkNewer`, `newer_messages`). If so, this piece and the rest are
  not sent: the turn ends `dropped:newer` (or `partial:newer` when pieces went out; those stay delivered), the parts
  are reported unsent with reason `newer` (her next turn shows "……没有发出，因为发之前对方又发来了新消息" after that
  reply), and the waiting burst becomes the next turn as usual, with only the new messages as input: the earlier ones
  and her held reply are in the conversation already. After two such turns in a row (`NEWER_RETRIES`) the next reply
  goes all the same and the ceiling record `wechat.newer_retries` says so. The model call of a held turn is spent as
  any other. Groups and runs she starts herself are not held.
- Runs she starts herself come from Authority's `next`, one at a time (this bridge does not ask to merge: one thing,
  one turn). A finished background job (`completion`: a video the person asked her to watch, its stills) goes to the
  private conversation it was registered in, whoever's it is: the bridge reads the result through Authority's content
  route (`jobResult`) in that conversation's scope (Authority hands out only the job reference), then runs and sends it
  like her reach-out: target and memory epoch checked, dropped (`dropped:person_spoke`) when the person is speaking in
  it or busy on another channel (the person's turn lease), split messages, receipts, never resent. Before each turn
  that answers the person (not one taken up again after a restart) the bridge asks Authority what rides on it
  (`/v1/initiations/carry` with `night:true`; `capabilities/channels/completion.js`, shared with QQ): her morning of
  this conversation goes before the new messages as her morning turn, a finished job's result after them as an event
  block, reported `carried` once she has it. So a result she did not get to tell on her own (the person spoke first,
  the send failed, or it finished over two hours ago) is told with the person's next message.

## Groups

The driver reports a member's message in a group with `account: 'group:<title>'` and
`group: { title, speaker, mentionsSelf, system, memberCount? }`; `POST /send` to `group:<title>` sends to that group. The
screen shows no ids, only the title and nicknames, so:

- A group's conversation is `wechat:group:<code>`, `<code>` = the first 16 hex digits of sha256 over the normalized
  title (NFKC, control characters out, spaces collapsed). The title never becomes an identifier; the operator's list
  shows it from the bridge's memory (Authority keeps no title). If the bridge ever sees one code with two different
  titles, it takes nothing from that code (logged once per message, no text). The title is never written to disk:
  after a bridge restart an enabled group's title and send account come back from the driver's `/state` `groups`
  (read at start and on every state poll; same normalization, code and collision check); only when the bridge and
  the driver both restart is a group unknown (no listing, no send, no heartbeat) until somebody in it writes again.
- A member is `wechat:member:<code>:<16 hex of sha256(code, normalized nickname)>`; Authority gives it its `m-` label.
  **Limits:** a member who changes their nickname is a new member (new actor, new label); two groups with the same
  title are one group here, and a renamed group is a new one (enable it again); whether the owner is in a group cannot
  be read from the screen (the operator answers for it when enabling).
- Enabling and disabling are the operator's (`POST /groups/enable|disable {capabilityId:'wechat', groupId:<code>}`;
  the code comes from `GET /groups`, which lists the groups the driver showed lately). A message of a group that is not
  enabled is dropped at once (only its title is remembered, in memory, for that list). There are no proposals in a
  group, only group digests, as on QQ.
- A system line of an enabled group (`group.system: true`: today a recall; a text, gap or message from the phone
  would be taken the same way) is kept in memory as context only, under a fixed "群系统提示" head (a text one with what the screen
  read): never a call, never counted for a heartbeat, never recorded or cited, not attributed to any member. A line with `speaker: null` and no `system`
  is a member's message whose nickname was not read: it is dropped.
- Called (as on QQ, capabilities/channels/group.js `addressed`): the driver's `mentionsSelf`, or her name or another of her
  names typed (one character never; not when the message mentions somebody else with `@`, `@所有人` included). There
  is no "quotes her" on this screen. A call takes the lines since her last turn as context (QQ's numbers) and records
  them with the call.
- Heartbeat: every 30 s the bridge looks at each enabled group. When at least `heartbeatMinNew` (3) lines nobody called
  her with have come since her last turn and since the last heartbeat, the last heartbeat is `heartbeatIntervalMs`
  (3 min) ago, fewer than `heartbeatPerHour` (6) ran in the last hour and `heartbeatPerDay` (40) this Beijing day, no
  call of hers is waiting or running there, the driver is logged in, the world is not paused and the daily cap has
  not stopped one in the last hour, she gets one group turn with those lines and no call (`input.heartbeat`, thinking
  off, counted as `group` spend). If she answers `<不说>`, nothing is sent and nothing is recorded anywhere (Authority,
  the executor's session): the lines stay in memory for her next turn. If she speaks, the lines are recorded as a
  call's are and her reply is sent; if recording them fails, nothing is sent and the lines go back to memory for
  her next turn (each recorded once). All numbers can be overridden under `group` in `wechat-bridge.json` (checked; a bad
  value refuses the start); a production file does not write that key.

## In the release

- The release carries `capabilities/wechat` (with `screen/`) and `ops/prepare-wechat.mjs`, and two units:
  `companion-wechat.service` (this bridge) and `companion-conversation-wechat.service` (a second executor with
  `operator/conversation-wechat.json`). Until `ops/prepare-wechat.mjs` has run both stay up idle; run it by hand
  (bootstrap does not), then restart. The preflight checks both configuration files only once `wechat-bridge.json`
  exists.
- Forgetting: the manifest's `forget.owner` is `companion-wechat`. Online, the bridge confirms its part (the forgotten
  message's dedupe record becomes a tombstone, its kept event and night content go); offline, `deploy/authority/purge-execution.mjs` stops both units, calls
  `dispatch-forget.js` `forget` and clears the WeChat executor's retired sessions.
- The console's channels page has a card for the owner's remark code and the driver's version (`GET/POST /wechat`).
- Staging replays WX1–WX9 with `test/fake-driver.mjs` as the driver.

- The Authority sandbox mounts `ipc/wechat-control` read-only at `/authority/wechat-control` once that directory exists
  (`ops/isolation/launch.py`), so the operator reaches the bridge's control socket.

## The driver container

Defined in [deploy/wechat/](../../deploy/wechat/README.md), the same way as QQ's NapCat container: `deploy/wechat/prepare.mjs`
(shipped in the release) writes `wechat-runtime/` (compose file, the driver's HMAC key, the login data and state
directories, `socket/`); the bridge reaches the driver at `wechat-runtime/socket/driver.sock` (`ops/prepare-wechat.mjs`),
a socket the container (running as companion's uid) creates 0600. The image is built by the agent on the dev account and
loaded by the owner; the login window (noVNC) is closed unless the owner opens it with `deploy/wechat/open-login.mjs`.
The owner's first go-live commands: docs/WECHAT_DRIVER.md, "微信驱动：构建、首次登录、日常、回退".

The image is released apart from the bridge, so the running driver may be older than the release: `GET /wechat` and the
console's channels page show its version beside the one this release expects (`driver-client.js` `DRIVER_VERSION`).

## What runs now

The bridge and the container run in production since 2026-12-12, now on driver 0.5.0 (since 2026-12-29):
thumbnails, quotes, transcripts, what cards and files show, a file's content, a link's address, and sending files (the
owner has not yet accepted that on the real client). 0.6.0 (the opened picture) is neither built nor live. Seen there on 2026-12-26 under 0.4.0: a
file sent a second time was not found, and no link's address was ever got; 0.4.1 mends both, and on the real client
the owner saw a voice, a PDF, a video site's card and an article's card come through. Replacing the image (docs/WECHAT_DRIVER.md "换镜像") needs the phone of her
account at hand. Mini-programs and a group's pictures, voices and cards are not read
at all.
