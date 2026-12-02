# WeChat channel (bridge side)

WeChat is read off the screen of the official Linux client. Two processes:

- the **screen driver** `wxscreen` (`screen/`, separate work): reads, OCRs and types; it exposes only the small
  socket interface in [DRIVER-API.md](DRIVER-API.md) and knows nothing of Authority, the persona or memory;
- the **bridge** (this directory): holds the `wechat` capability credential and calls only Authority's observe,
  context, admit and initiations, and its own conversation executor's `/execute`.

| File | What |
|---|---|
| `bridge.js` | `WeChatBridge`: driver events → admission, bursts (QQ's pacing), one executor turn, split reply, sends with records |
| `source.js` | a driver event → an observation and her input line; the fixed channel-fact lines |
| `driver-client.js` | the bridge's client of DRIVER-API.md |
| `dispatch-forget.js` | forgetting the bridge's records (in process and offline) |
| `config.js`, `wechat-bridge.example.json` | `operator/wechat-bridge.json`: keys, checks, an example with placeholder values |
| `main.mjs` | the process: event long poll, state and initiation timers, the operator control socket |
| `test/fake-driver.mjs` | a fake driver on the same socket interface (tests now, staging later) |

Channel declaration: `capabilities/channels/wechat/manifest.js`. Credentials: `deploy/authority/prepare-wechat.mjs`.

## Rules the bridge keeps

- An account is the friend's remark code (`^Z\d{2}$`, e.g. `Z01`); its actor is `wechat:user:Z01`, its conversation
  `wechat:private:Z01`. The owner's code is set by the operator (Authority operator `POST /wechat {ownerAccount}`,
  only while paused), which binds it to the owner; everyone else with a code is admitted on their first message.
- It keeps no conversation text: per message an opaque hash with a status; per send its id, status, time and length.
- A text is observed with `origin: 'screen-ocr'` and its `confidence`; below 0.8 her input marks it "可能识别错".
  Pictures, voice, cards and stickers are fixed lines (`origin: 'attachment'`). A recall, a gap and a message sent
  from the phone are channel facts in her next turn: never observed, never anybody's words. A gap of the whole channel
  (account `*`, after a driver restart) goes to the next turn of each conversation within ten minutes.
- Delivery: the send record is written (`sending`) before `/send`; only `sent` is delivered; `failed` means nothing
  went out; anything else is `unknown`; a restart turns `sending` into `unknown`; a sendId is never handed over twice
  as a new attempt (an `unknown` with reason `in_progress` is asked again with the same sendId, at most 3 times: that
  only reads the result).
- While the driver is not `LOGGED_IN` nothing is sent: a ready reply waits up to `sendHoldMs` (15 min), then the turn
  ends `held` and its messages stay unsent for good.

## Not done yet (before it can go live)

- systemd unit `companion-wechat.service` and a second executor unit (`operator/conversation-wechat.json`), the
  Authority unit's mount of `ipc/wechat-control` at `/authority/wechat-control`, the driver container.
- `deploy/authority/build-release.mjs` does not copy `capabilities/wechat` or `prepare-wechat.mjs`; bootstrap does not
  call it; the preflight does not check `wechat-bridge.json`.
- Forgetting: the manifest's `forget` is null until the release carries the bridge and
  `deploy/authority/purge-execution.mjs` stops `companion-wechat.service` and calls `dispatch-forget.js` `forget`; the
  offline purge does not cover the WeChat executor's own sessions directory either.
- The console has no page or form for WeChat (only the operator API above).
- Staging scenarios with `test/fake-driver.mjs`.
