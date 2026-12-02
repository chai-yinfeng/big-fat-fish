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
{ "state": "LOGGED_IN", "since": "2026-12-02T08:00:00.000Z", "lastEventSeq": 41 }
```

- `state`: one of `LOGGED_IN` (the chat window is up and usable), `QR_SHOWN` (the login QR code is on screen),
  `CONFIRM_ON_PHONE` (waiting for the owner to confirm on the phone), `BANNER` (a banner covers part of the window),
  `POPUP` (a dialog is open), `NO_WINDOW` (no WeChat window), `UNKNOWN` (the screen is not recognized).
- `since`: ISO 8601 time the driver entered this state.
- `lastEventSeq`: the `seq` of the newest event the driver has produced (0 when none yet).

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
  event (strangers, groups, official accounts, new friends).
- `kind`:
  - `text`: the person's message, `text` as OCR read it (1..4000 characters) and `ocrConfidence` (a number in
    0..1: how sure the OCR is of the whole message).
  - `image`, `card` (link, contact card or mini-program), `sticker`: the person sent this; nothing of it is read and
    the event carries only its kind. `voice` likewise, and may carry `voiceSeconds` (integer 1..60) as shown on the
    bubble.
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
{ "account": "Z01", "text": "七点吧", "sendId": "3f2a…" }
```

→

```json
{ "sendId": "3f2a…", "status": "sent" }
```

- `account`: a remark code as above; `text`: 1..2000 characters, sent as one message; `sendId`: 16..64 characters
  `[A-Za-z0-9_-]`, chosen by the bridge.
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

The bridge writes its own record (`unknown` from the moment it calls) before it calls, counts a message as delivered
only on `sent`, and never sends again what is `unknown`.

## `GET /health`

```json
{ "ok": true, "version": "0.1.0" }
```

Liveness of the driver process only; says nothing about the login (that is `/state`).

## What the driver keeps

Its seq counter, the `sendId`s it has seen with their results, and whatever it needs to tell new bubbles from old ones.
Not the conversation text: event texts are handed to the bridge and not stored beyond what deduplicating the screen
needs; where it keeps a fingerprint of a bubble, it is a hash, not the text.
