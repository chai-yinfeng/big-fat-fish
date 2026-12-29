# WeChat screen driver API (wxscreen ↔ bridge)

The contract between the screen driver `wxscreen` (capabilities/wechat/screen/, runs next to the official Linux
WeChat client: reads the screen, OCRs it, types) and the WeChat bridge (capabilities/wechat/bridge.js, speaks to
Authority and the conversation executor). Both sides implement exactly this; the bridge's test double is
`test/fake-driver.mjs`.

The driver knows nothing of Authority, the persona or memory. It keeps no conversation text beyond what it needs to
do its job (see "What the driver keeps").

## Transport

- HTTP/1.1 over a Unix domain socket; request and response bodies are JSON (`content-type: application/json`).
- The socket path comes from configuration on both sides (bridge: `wechat-bridge.json` `driverSocket`). Nothing
  listens on TCP. The socket is the only door: whoever can open it can send as the account, so it is mode 0600 and
  owned by the account that runs both processes.
- A successful call answers 200 with the body described below. Anything else (a malformed request, an unknown route,
  the driver failing) answers 4xx/5xx with `{error: <CODE>}`; the bridge treats any non-200 as "no answer".

## `GET /state`

```json
{ "state": "LOGGED_IN", "since": "2026-12-02T08:00:00.000Z", "lastEventSeq": 41, "groups": [] }
```

- `state`: one of `LOGGED_IN` (the chat window is up and usable), `QR_SHOWN` (the login QR code is on screen),
  `CONFIRM_ON_PHONE` (waiting for the owner to confirm on the phone), `BANNER` (a banner covers part of the window),
  `POPUP` (a dialog is open), `NO_WINDOW` (no WeChat window), `UNKNOWN` (the screen is not recognized).
- `since`: ISO 8601 time the driver entered this state.
- `lastEventSeq`: the `seq` of the newest event the driver has produced (0 when none yet).
- `groups`: the group chats the driver has opened and read since it started (see "Addendum: group chats"); `[]`
  when none. A consumer that does not know the field ignores it.
- `media` (optional): the in-memory thumbnails of pictures and stickers, held and counted (see "Pictures, stickers
  and quotes").

The bridge sends only while the state is `LOGGED_IN`. In any other state it holds what it means to send: nothing is
dropped and nothing is sent until the state is `LOGGED_IN` again (or the bridge gives the turn up, see the bridge).

## `GET /events?after=<seq>&wait=<seconds>`

Long poll. Answers as soon as there is at least one event with `seq > after`, or after `wait` seconds with none.
`after` is a non-negative integer (default 0); `wait` an integer in 0..30 (default 0; over 30 is refused).

```json
{
  "events": [
    { "seq": 42, "eventId": "wechat:Z01:42", "account": "Z01", "kind": "text", "text": "晚上吃什么", "ocrConfidence": 0.93, "at": "2026-12-02T08:01:12.000Z" },
    { "seq": 43, "eventId": "wechat:Z01:43", "account": "Z01", "kind": "voice", "voiceSeconds": 8, "at": "2026-12-02T08:01:20.000Z" }
  ],
  "lastEventSeq": 43
}
```

- `seq`: integer, strictly increasing over the driver's whole life. A restarted driver continues from its persisted
  value; it never reuses a seq. Events come in `seq` order, at most 100 per answer.
- `eventId`: exactly `wechat:<account>:<seq>`. It is the message's identity everywhere after (Authority dedupes on it).
- `account`: the remark code of the conversation, `^Z\d{2}$` (the owner gives each friend a remark such as
  `Z01 妈妈` on the phone; only the code counts). A conversation without a code is never read and never produces an
  event (strangers, official accounts, new friends). Groups have accounts of their own: see "Addendum: group chats".
- `kind`:
  - `text`: the person's message, `text` as OCR read it (1..4000 characters) and `ocrConfidence` (a number in
    0..1: how sure the OCR is of the whole message).
  - `image`, `sticker`: the person sent this; may carry `mediaId` (the bubble's thumbnail) and, an `image`, `opened` (see
    "Pictures, stickers and quotes"). `card` (link, contact card, mini-program or file): may carry `card`, what it shows of itself. `voice`: may
    carry `voiceSeconds` (integer 1..60) as shown on the bubble and `transcript` (both: see "Voices, cards and files").
  - A `text` may carry `quote` (the quote block under it, see "Pictures, stickers and quotes").
  - `recall`: the person withdrew a message.
  - `self_sent_elsewhere`: a message went out from this account that the bridge did not send (somebody typed on the
    phone). It is never her words and never the person's. It carries no `text`.
  - `gap`: the driver may have missed messages in this conversation (it scrolled, the window was covered, it was
    restarted). Nothing more is known. After a driver restart with events the bridge had not acknowledged, the driver
    emits one `gap` for the whole channel: `account` is `'*'` and `eventId` is `wechat:*:<seq>`. The bridge takes it as
    a fact of the whole channel (told to the next turn of each conversation within ten minutes), never anyone's words.
    `'*'` appears only on `gap`.
- `at`: ISO 8601 time the driver saw the event.
- `lastEventSeq`: as in `/state`.

The bridge remembers the last `seq` it took (in its own state file) and asks with `after=` that value; it moves past an
event only once it has taken it (written its own record). The driver persists the largest `after` the bridge has asked
with as its acknowledgement: events up to it were taken. Should the driver answer a `lastEventSeq` below the bridge's
value (its persisted seq was lost), the bridge starts again from the driver's value.

## `POST /send`

```json
{ "account": "Z01", "text": "七点吧", "sendId": "3f2a…", "checkNewer": true }
```

→

```json
{ "sendId": "3f2a…", "status": "sent" }
```

- `account`: a remark code as above (or a group, see the addendum); `text`: 1..2000 characters, sent as one message; `sendId`: 1..128 characters
  `[A-Za-z0-9:_.-]` (screen/server.py `SEND_ID`), chosen by the bridge.
- `status`:
  - `sent`: a new bubble of hers with this text appeared and stayed without a spinner or a red mark for the settle
    time. This is "the server took it", not "read".
  - `failed`: nothing went out (the text in the input box did not match and was cleared, or a red mark / a
    refusal line appeared). `reason` may say which (`[a-z_]{1,32}`).
  - `unknown`: the driver cannot tell (still spinning when it stopped watching, the window went away, it was
    interrupted). The message may or may not have gone out. With `reason: "in_progress"` (answered after about 90 s)
    the driver is still watching that send: calling `/send` again with the **same** `sendId` returns its final result
    (or `in_progress` again) and sends nothing. The bridge asks that way at most 3 more times and never makes a new
    `sendId` for the same message; any other `unknown` stays unknown. A call takes up to about 90 s, so the bridge's
    timeout for one call is 120 s.
- **One attempt per `sendId`, ever.** The driver records the `sendId` before it presses Enter. A second call with a
  `sendId` it has seen returns the first call's result (or `unknown` if that call never finished) and sends nothing.
  The driver never retries on its own and never clicks a red mark to resend.
- The driver sends only while `LOGGED_IN`; otherwise it answers `failed` with `reason: "not_logged_in"` without
  touching the screen.
- `checkNewer` (optional, default `false`; the bridge sets it for a private reply to the person's messages): once the
  chat is open and before anything is pasted, the driver reads it and aligns it as it would after a badge. If that
  reported a message of the peer's (`text`, `image`, `voice`, `card`, `sticker`), those events are in `/events` first
  (or follow within about half a minute, when the driver still waits for a transcript or a picture)
  and the answer is `failed` with `reason: "newer_messages"`: nothing was typed, nothing went out. It is a sure "not
  sent": the bridge may answer again later with a **new** `sendId` (this one is spent like any other). A `gap`
  (a low-confidence text included: it is reported as a gap), a `recall` or a `self_sent_elsewhere` does not count:
  none of them starts a turn, so the reply goes, and the gap is in her next turn as usual. A message that arrives after
  this look (while the text is pasted and Enter pressed) is read right after the send, as before.

The bridge writes its own record (`unknown` from the moment it calls) before it calls, counts a message as delivered
only on `sent`, and never sends again what is `unknown`.

## `POST /send-file`

One file, sent as a file card. Since 0.5.0 (in production since 2026-12-29T03:32Z). Ask first: only a driver whose
`GET /health` says `files: true` can do it; one that does not say so (0.4.1 and older) cannot and answers 404, which
`driver-client.js` `sendFile` turns into `failed` with reason `unsupported`.

```json
{ "account": "Z01", "name": "报告.pdf", "data": "<base64>", "sendId": "3f2a…", "checkNewer": true }
```

→ 200 `{ "sendId": "3f2a…", "status": "sent" }`, or with a `reason`:

- `account`, `sendId`, `checkNewer` and every rule of `/send` are the same: one attempt per `sendId`, ever (texts and
  files share one ledger, so a file and a text never share a `sendId`); `unknown` is on disk before Enter.
- `data`: 1 byte to 8 MiB, the limit of the files taken in (`screen/files.py` `MAX_BYTES`).
- `name`: its extension must be one of `txt md csv pdf docx xlsx pptx` (`screen/outfile.py` `EXTENSIONS`). The file is
  sent under a cleaned name: any directory cut off; control and text-direction characters made spaces, `<>:"|?*` made
  `_`; at most 80 characters and 200 bytes, the extension kept.

| `status` | `reason` | What it means |
|---|---|---|
| `sent` | – | its own new card appeared at the bottom right, name and size fit, and for 3 s it showed no 上传中, no ring, no other mark, with the input box empty |
| `failed` | `newer_messages` | only with `checkNewer`, as for `/send` |
| `failed` | `not_logged_in`, `ocr_unavailable`, `attribution`, `input_not_empty` | as for `/send`; `attribution` also when the title is another one after the paste |
| `failed` | `readback_mismatch` | the input box did not surely show exactly this file; it was cleared |
| `failed` | `interrupted_before_enter` | the driver was restarted before Enter |
| `failed` | `unsupported` (from `driver-client.js`) | the driver has no such call |
| `unknown` | `in_progress` | after 90 s: still being sent, or waiting its turn. Ask again with the **same** `sendId`; the answer is that send's result |
| `unknown` | `timeout` | Enter was pressed and no card said surely, in time, that the file has gone out. A failure WeChat shows ends here too: nobody has seen what it looks like |
| `unknown` | `state_lost`, `pending`, `ocr_unavailable` | Enter was pressed, then the window or the reading was lost, or the driver was restarted |

Every `failed` is a sure "not sent": Enter was not pressed. A `failed` or `unknown` without a `reason` in the client's
answer is an internal error of the driver before or after Enter. An `unknown` other than `in_progress` is final and never
sent again, not under a new `sendId` either.

**How long it takes.** After Enter the driver watches the card for at most 20 s + 1 s per 64 KiB (`calibration.py`
`file_observe`, `file_rate`): 21 s for a small file, 148 s for 8 MiB. With opening the chat, pasting and the closing 3 s a
call for 8 MiB can need about 170 s, so it answers `in_progress` once, seldom twice. One call lasts at most 90 s, below
the client's 120 s; with the 3 repeats of `/send` a bridge follows a send for 360 s. The driver does one thing at a
time: while it watches a file, other sends wait their turn (they answer `in_progress` too) and new messages are read
afterwards.

A bad request is recorded nowhere and nothing is sent: 400 `bad_account`, `bad_name` (extension or name), `bad_data`
(not base64, empty, above 8 MiB), `bad_send_id`, `bad_check_newer`, `bad_json`; 411 without and 413 with a wrong
`content-length`. `driver-client.js` checks extension and size itself (`DRIVER_REQUEST_INVALID`) and throws
`DRIVER_UNAVAILABLE` for these answers.

The card of a file sent this way is known as ours and gives no `self_sent_elsewhere`, whatever the status was.

## `GET /health`

```json
{ "ok": true, "version": "0.6.0", "files": true }
```

Liveness of the driver process only; says nothing about the login (that is `/state`). `files`: `true` when this driver
has `/send-file`; without the field it has not (0.4.1 and older), and `driver-client.js` `health()` gives `files: false`. `version` is `screen/config.py`
`VERSION`; the bridge shows it beside the version its release was made with (`driver-client.js` `DRIVER_VERSION`), since
the driver's image is released apart. A bridge or driver that is older or newer than the other works: every field
added since is optional. `0.1.0` has no `mediaId`, `/media`, `/state` `media` or `quote`;
`0.2.0` no `transcript` and no `card`; `0.3.0` has the same fields and takes some messages for another kind (a typed
line ending in `27"` for a voice, a light gray picture for a text), no `mediaId` on a file and no
`url` on a link; `0.4.0` never has a `url`, and no `mediaId` on a file that was sent before; `0.4.1` has no `/send-file` and no `files`.

## Small emoji in a text

WeChat draws the small emoji inside a text ([微笑] and the like) as pictures. In a `text` event an emoji the driver
recognised (by template) is written `[名称]` and one it did not is written `[表情]`, at its place in the text. Both are
the driver's reading, like the rest of the OCR text.

## Pictures, stickers and quotes

All of it is optional: a bridge that does not know these fields ignores them and works as before. But for `opened`, nothing
here clicks or opens anything; it is read from the frame the driver reads the chat from anyway.

- A picture that is still loading (4.1 shows an empty frame first) is waited for, at most 20 s (`picture_wait`); it is
  then reported without `mediaId`. See "Held messages" below.

- **`mediaId`** on an `image` or `sticker` event (left side only): when the driver recognised the bubble it cut out
  the bubble's box (the chat area between the two avatar columns, nothing of the list, the title or another bubble),
  encoded it as PNG and holds it **in memory only** under this id (32 lowercase hex characters, random). It is the
  thumbnail as shown in the chat, not the original picture. A sticker is
  only recognised, never added to her own sticker collection.
- **`opened`** on an `image` event of a private chat (driver 0.6.0 on; not in production yet): `{ "mediaId", "width", "height" }`,
  the picture as WeChat's viewer copies it, as PNG or JPEG bytes under an id of its own, with the pixels its header says
  (before any EXIF turn). It comes beside the event's own `mediaId`, which stays the thumbnail's, so a bridge that does not
  know it works as before. It is **not promised to be the original**: that depends on what the person sent and on what
  WeChat had downloaded; `width` and `height` say what came. How: one click on the picture, Ctrl+C in the viewer's
  window, the one new file that names (`temp/RWTemp/<YYYY-MM>/` of WeChat's data) read and deleted, Escape. At most 3 of the
  pictures held together (`picture.most`). No `opened`: anything on the way failed, above 8 MiB or 40 megapixels, no
  larger than the thumbnail, not the shape of the one clicked, or a cap; the event goes out as before, a few seconds later.
- **`GET /media/<mediaId>`** → 200, `content-type: image/png`, the PNG bytes (an `opened` one: `image/png` or `image/jpeg`). **Each id is answered once**: the
  driver drops the picture as it answers, and a second call answers 404 `{error: 'not_found'}`. So does an id it
  never had, one older than **10 minutes** (`media_ttl`, counted from when the event was produced; dropped whether or
  not it was taken) and one from before a driver restart. A malformed id is 404 too. Fetch it while taking the event
  and keep it only as long as the bridge needs to.
- **Caps** (`config.py`: `media_max_items` 300, `media_max_bytes` 96 MiB, set high on purpose): when holding a new
  picture would pass either cap the driver does not keep it, and older pictures are never pushed out for it. The event
  is still produced, only **without `mediaId`**; the refusal is counted in `/state` `media.refused` and logged as
  `evt:"media_full"`. An event without `mediaId` (cap reached, a crop that came out empty, an older driver) is the same
  as before: "a picture/sticker, nothing read".
- **`/state` `media`** (optional): `{held, bytes, maxItems, maxBytes, stored, taken, expired, refused}`: pictures held
  now and their size, the caps, and counters since start-up.
- **`quote`** on a `text` event: `{ "text": "名字：内容", "ocrConfidence": 0.93 }`. 4.1 shows a reply's quoted message
  in gray behind a thin bar right under the person's bubble; the driver passes the OCR reading through as it is, except
  that of a remark name (`Z01 张三`) only the code is kept. A quoted picture's content is `[图片]` (alone, without a
  name, when the name was not read surely). It does not decide who is quoted (the name may be the person, her, or a third person, as WeChat
  shows it) and the quote is never the person's own words of this message: it is derived content like any OCR. When
  the driver is not sure (reading below 0.85, not of the form name + colon + text, longer than 300 characters) the
  event carries no `quote` and the message is reported as usual. A block it did not recognise as a quote at all is
  read as it was before (see screen/README.md, calibration of `quote`).

```json
{ "seq": 44, "eventId": "wechat:Z01:44", "account": "Z01", "kind": "image", "mediaId": "3f9c0a…",
  "opened": { "mediaId": "81d2e7…", "width": 4032, "height": 3024 }, "at": "…" }
{ "seq": 45, "eventId": "wechat:Z01:45", "account": "Z01", "kind": "text", "text": "好啊", "ocrConfidence": 0.95,
  "quote": { "text": "小鱼：周六去公园吗", "ocrConfidence": 0.92 }, "at": "…" }
```

## Voices, cards and files

Optional fields too, only on the peer's messages in a private chat (never in a group). An older bridge ignores them.

- **`transcript`** on a `voice` event: `{ "text": "周六去公园吗", "ocrConfidence": 0.97 }`: WeChat's own 转文字, as OCR
  read it. A machine's hearing read by a machine: never the person's words. The driver clicks the 转文字 button beside the
  topmost voice on screen that has none (found by colour, size, place and its text, and found unchanged again right
  before the click; nothing else is clicked), and WeChat does the voices below by itself. Missing when none came in 30 s
  (`transcript_wait`), when there was no button, when it read below 0.85, or when WeChat wrote under the voice that it
  could not transcribe it (gray, 语音未能转换: not waited for; asked for once more when the button is back). With
  WeChat's own automatic transcription on there is no button and nothing is clicked.
- **`card`** on a `card` event: `{ type?, title?, description?, source?, size?, url?, ocrConfidence }`, every text at most
  200 characters. `type`: `link` (an article, a video), `miniprogram` or `file`; left out when the driver cannot tell. `source`
  is the account or app name; of a file `title` is its name and `size` as shown (`12.5K`). `ocrConfidence` is the lowest
  of the parts. `url`, of a `link` only: the address WeChat itself gave to the system's browser (not OCR; http or https,
  printable ASCII, at most 2048 characters). The image has no browser, only an `xdg-open` that writes the address down.
  The driver clicks the card once, and one address must come of it within 6 s (the same one twice is one). No
  `url`: none or different ones came, or the card was not found again. An official account's article gives its address
  as a video site's card does (real client, 2026-12-26, with WeChat's setting to open pages in the system's browser
  on). A window the click opened is closed, also when it comes late. A mini-program and a group's card are never clicked. What changes
  on a card later (its thumbnail, a file's download state) is not a new message.
- **`mediaId`** on a `card` event of type `file`: the driver has the file's bytes, and `GET /media/<mediaId>` answers them
  once, as for a picture (same caps, same 10 minutes; `content-type: application/octet-stream`, or `image/png` or `image/jpeg`
  when they are one's). They come from where WeChat saves received files (`msg/file/<YYYY-MM>`, this month and last; read only,
  nothing else is read, no link followed), found by name (OCR's, small mistakes allowed), size and the
  time it came to that machine. When it is not
  there after 5 s the card is clicked once, so that WeChat downloads it, and it is waited for 30 s in all
  (`file_click`, `file_wait`). Without `mediaId`: not found, more than one that fits, above 8 MiB, or a cap.
- **Held messages**: while the driver waits for a transcript, a picture (to load, or to be opened), a file or a link's address, that
  message and those after it in the chat are held and reported in order once it is there or its time is up. Sends and other chats go on meanwhile.

```json
{ "seq": 46, "eventId": "wechat:Z01:46", "account": "Z01", "kind": "voice", "voiceSeconds": 3,
  "transcript": { "text": "周六去公园吗", "ocrConfidence": 0.97 }, "at": "…" }
{ "seq": 47, "eventId": "wechat:Z01:47", "account": "Z01", "kind": "card",
  "card": { "type": "file", "title": "行程.pdf", "size": "12.5K", "ocrConfidence": 0.95 }, "at": "…" }
```

## Addendum: group chats

Groups are read and sent to as well. A group has no remark code and its members have no stable id on screen: the
driver knows the group only by its title and a member only by the nickname shown above each message.

- **Which chat is a group**: its window title has the form `群名(人数)` (full-width brackets too; the exact pattern is
  in `calibration.py` `group.title`, to be checked on the real client). A title with a remark code (`Z01 …`) is always
  the private chat of that code.
- **Account**: `'group:' + title`, the title without the count suffix, NFKC-normalised and trimmed (1..64 characters,
  no control characters). Example: title `家人群(5)` → account `group:家人群`, eventId `wechat:group:家人群:<seq>`.
  A renamed group is a new account.
- **Events** from a group carry, besides the usual fields, `group: { title, speaker, mentionsSelf, system, memberCount? }`:
  - `title`: the group name (the account without `group:`); `memberCount`: the count in the title, when it was read.
  - `speaker`: the nickname read above the message (OCR, NFKC, trimmed), or `null` when there was none to read (no
    nickname line; the group's "显示群成员昵称" must stay on). Only a person's message (`text`, `image`, `voice`,
    `card`, `sticker`) has a speaker; `recall`, `gap` and `self_sent_elsewhere` in a group have `speaker: null`.
  - `system`: `true` when the event comes from a centred system line of the group rather than a member's bubble
    (today only `recall`: "X撤回了一条消息"); such an event never has a speaker, and any name in the line stays
    unread. `false` on every other group event. Other system lines ("X加入了群聊", renames) produce no event.
  - `mentionsSelf`: the text contains `@<one of our group nicknames>` (driver config `self_nicknames`; compared
    ignoring whitespace and full/half width). `@所有人` never counts. Only a `text` can be `true`.
  - **A nickname is not an identity.** It is whatever the member chose (or the owner's remark for them), it is read
    by OCR, two members can share it, and it changes when they rename. The bridge derives a member label from the
    nickname alone, so a renamed member becomes a new person to it, and a misread nickname is a different person.
- Private chat events are unchanged (no `group` field).
- **`POST /send`** takes `account: 'group:<title>'` (normalised the same way). The driver opens the group by its name,
  checks that the window title is exactly that group (`failed` with reason `attribution` otherwise) and then does
  what it does for a private chat: paste, read back, Enter, and `sent` only once its own (right) bubble with that
  text has appeared and settled. Idempotence by `sendId` is the same.
- **`/state` `groups`**: one entry per group the driver has opened and read since it started (in memory only; a
  restart starts the list empty), sorted by title:
  `{ "account": "group:家人群", "title": "家人群", "lastSeen": "2026-12-02T08:01:12Z", "memberCount": 5 }`.
  `lastSeen` is when the driver last read that chat (after a badge or after a send to it); `memberCount` is the count
  its title showed then, left out when it was not read. A group is listed only once seen: nothing here says a group
  exists that the driver has not opened.

## What the driver keeps

Its seq counter, the `sendId`s it has seen with their results, how many messages it holds back per chat, and whatever it needs to tell new bubbles from old ones.
Not the conversation text: event texts are handed to the bridge and not stored beyond what deduplicating the screen
needs; where it keeps a fingerprint of a bubble, it is a hash, not the text. Pictures and stickers are held in
memory only, each until it is fetched once or for at most 10 minutes, and never written to disk or the log.
