# Independent Companion world console

The standalone page is the product management entry for the real world/persona/model/QQ/memory view, not a decoration or a second world database. The former DSH settings entry and its legacy `client.js` build were removed with the DSH runtime.

## Build and parent integration

```sh
# From console/; install only local pinned frontend dependencies:
node <bundled-pnpm-script> install --ignore-workspace --ignore-scripts
# Standalone production assets (dist/):
node build.mjs --standalone
node --test *.test.mjs
```

React19.2.0/react-dom19.2.0 are bundled into the standalone page. esbuild0.25.11 bundles and minifies the production browser runtime. The lockfile is local, lifecycle scripts were disabled, and only these necessary frontend dependencies were installed. No global package/profile/VM installation is involved. The pnpm-managed download cache may use the workspace-level store; it is not shipped.

Copy **only** the four flat static outputs from dist/ into the parent release's console-web/ directory:

```text
index.html
console.js
console.css
icon.svg
```

No CDN, source maps, dynamic chunks or extra dev server is needed by the standalone bundle. Parent serves `/` and these fixed assets from its existing operator HTTP listener on3082. API paths remain `/world` etc on the same origin; this also works through a different local SSH-forwarded port. HTTP loopback validation remains mandatory, not an arbitrary-origin bearer client.

Parent should serve static assets without secret-bearing URL logging and with script/connect `self`, style `self` plus inline styles (the view sets a few inline style attributes, e.g. progress widths), media `blob:`, and no framing. No service worker is registered. The production host gets compiled assets only, never frontend node_modules.

## Look and interaction

Linear-style dark/light design (tokens in `standalone.css`, after the approved mockup). No webfont or icon font is shipped: Inter is used only if installed, otherwise system fonts; icons are inline SVG in `view.js`; the logo is `icon.svg` (credits and license in `ASSETS.md`). Theme follows the system by default; the sidebar toggle or command palette stores a `light`/`dark` override in localStorage (`companion-world:theme`, display preference only). Navigation is the data-driven `NAV` list in `view.js` (id, area, icon, G+letter shortcut); a new page adds one entry and one renderer. The sidebar groups the pages under three areas (`AREAS`), each a `role="group"` labelled by its heading, and the breadcrumb reads area › page. Cmd/Ctrl-K opens a command palette, `G` then a letter switches pages, Escape closes palette/dialogs/drawer. Notices are toasts, errors stay inline, existing confirmations (memory forget, voice removal/cleanup retry) are modal dialogs, a skeleton shows while a page's data (QQ status, runtime) is loading, and `prefers-reduced-motion` disables animation. Below 860px the sidebar becomes a drawer.

UI tests evaluate the shared view through `test-harness.mjs` with an injected fake React; it is not shipped. The fake React (`fakeReact`) keeps WorldConsole's states and refs by name, read from view.js (`const [x, setX] = useState(` / `const x = useRef(`), so a test presets and reads `state.tab`, `refs.apiKeyInput` and never a hook's position: adding, removing or moving a hook changes no test. A name the component does not have throws, as does a hook written in another form. Tests otherwise find what they press and check by its visible label (with `t = key => key`, the dictionary key).

## Areas and pages

Only display and navigation; every card reads and writes the same operator routes as before.

- 系统状态: 概览 (world, 连接 = model/QQ login/WeChat state from what the page already reads, today's 花费 with the single cap, the room card, the folded 参数 panel), 花费 (spend per capability, 按人花费), 后台 (background jobs, 后台整理 status).
- 核心: 人格, 人, 记忆 (six categories, below), 她写的东西 (below), 主动行为 (醒来: switch, 每天醒来次数, 醒来时间窗, wake log; 收件箱: read-only, one box per person; 主动找人: switch, 每天找人次数, each person's switch, and the "try it on me" list).
- 能力与渠道: 能力 (runtime, models, provider keys, chat thinking, stickers), 渠道 (one card "渠道与绑定" with the channels and the conversation bindings, the QQ settings, groups).

## Parameter panel (overview)

A `<details>` card, folded by default, of behaviour settings that already have a route; each row shows the setting, its current value and one sentence on what changing it does, and saves alone through the same route and checks as its card: 每日花费上限 (`POST /spend/settings {dailyCapYuan}`), 日常聊天思考 (`POST /conversation/settings {chatThinking}`), 定时醒来, 每天醒来次数, 其中自己的时间 (0 up to the wake-ups a day) and 醒来时间窗 (`POST /initiative/settings {wake:{enabled|count|ownCount|from,to}}`), 主动找人, 最近聊过的间隔 and 每天找人次数 (`{reach:{enabled|recentMinutes|fuses:{per_day}}}`), 兴头消息数 (`POST /conversation/settings {zestMessages}`, 1–200, read with the world; how many messages of the other person within the recent-chat gap make a private chat lively). The panel also shows, read-only and without input boxes: the most people a wake-up may reach (1), the fault guard on pages read a day (`GET /initiative`), the fault guard on consolidation batches a day and the batches per conversation a day (`GET /memory/consolidation`). A value the route would refuse is refused in the page first. The original cards stay where they are.

## Group chat (channels page)

The card "群" is the last card of the channels page, below the QQ settings. It lists every group her account is in (GET `/groups`: the bridge's list joined with Authority's switch and counts), one row each: not enabled / enabled / disabled (has history). "Enable" first opens a confirmation that says what it means (anyone there may call her; the lines before her reply are recorded and digested; digests reach members' private chats, nothing private reaches the group) and only then posts `/groups/enable`; a refusal says which condition failed. "Disable" posts at once. The input at the bottom is her other names in a group, checked in the page before it is sent (at most 8, 2–12 characters each). There is no "leave group". Group numbers appear only here, on the owner's port. Tests: `groups-ui.test.mjs`.

## Merging two people (people page)

The card "合并到……" below "认成同一个人": pick the person who goes and the person kept (the owner is never offered as the one who goes), then "预览" reads GET `/people/merge/preview` by the two opaque labels and shows both sides (masked accounts, active facts, experiences, digests, notes, intents, appraisals, open diaries, relationship score), how her reach-out switch and the open diary list come out, and the facts of one key with different values, marked "待确认" (a hint only: both stay in use and nothing waits on it). Nothing is sent until the preview is there and the confirmation is ticked; while either of them is in a turn the merge button stays off. The newest merge, while it can be undone, is a card at the top of the page ("最近一次合并": time, who into whom) with a confirmed "撤销最近一次合并" (POST `/people/merge/undo {id}`); after a forget (which deletes the merge backups) the card only says the merge can no longer be undone. On the memory page a fact marked by a merge shows the same "待确认" badge next to its source line (which names the channel). Labels only; no account or person ID is rendered. Tests: `people-ui.test.mjs`, `memory-ui.test.mjs`.

## A person's portrait (people page)

The card "画像" below the people table, read-only: pick a person (the owner by the word, others by their opaque label), then "读取画像" reads GET `/people/portrait?person=<label>` and shows the current portrait sentence by sentence, each with what it rests on (a fact `key: value`, a digest with its day, or "依据已不可用"); a sentence whose material is gone is marked "不给她看" (Authority does not show it to her). Below: the day it was written, the versions it replaced, whether it is locked, and how the last night went (written / same / empty / locked, the number of sentences, the reason codes of dropped ones). The portrait enters only that person's own private conversation. The card sends nothing; the lock exists in the operator API (POST `/people/portrait/lock`) but has no control here yet.

## Authorization and sensitive data

- Before mounting, consume `#companion-operator=<32–256 base64url chars>` once into this tab's sessionStorage and immediately remove the fragment, including malformed matching fragments/storage failures. Unrelated hashes are untouched.
- Only operator access (and the room's local port beside it, see Room) uses sessionStorage; localStorage holds only the theme choice. No API key, reference recording, transcript, memory or diary is persisted in browser storage.
- Bearer goes only to the allowlisted operator paths with `credentials:omit`, `redirect:error`, `cache:no-store`; standalone explicitly selects same-origin mode. Unknown response error messages never render reflected private input.
- DeepSeek uses an uncontrolled password field; it is cleared before sending save/refresh, including request-failure cases. Saved key/suffix is never rendered. Empty preserves the server key. Testing is an explicit possibly-billed action.
- Reference audio, transcript and rights consent are uncontrolled inputs read only on explicit submit. File bytes are locally checked for mono PCM16 WAV,3–20seconds,≤2MiB, then base64 is sent as content—not a pathname or filename. Inputs clear before the request and in finally; bytes/transcript never enter persistent React state/storage. The server remains the format/permission authority.
- Test audio is a bounded WAV response turned into a Blob URL. Controls do not autoplay; replacement, leaving the runtime tab, clearing authorization or unmount revoke the URL. No user media is sent to QQ by these controls.

## Room

`deploy/authority/open-world.mjs` also forwards the room page (`127.0.0.1:4173` on the host) to the first free local port of 4173–4182 in the same SSH tunnel and appends `&room=<port>` to the access fragment (`#companion-operator=<code>&room=<port>`). The fragment is consumed the same way as the access code: the port goes to sessionStorage (`companion-world:room-port:v1`, not a secret), and a fragment without it removes a stale one. With a port, the overview shows a "Room" card whose button opens `http://127.0.0.1:<port>/` in a new tab (`noopener,noreferrer`), with a note that it needs the console opened with open-world and that the room service may not be running when it does not open. Without one (no free port, `--open-only`, a console opened by hand) there is no card. The console never talks to the room: no request, no token, no room data. This entry is for the owner only (it rides the owner's SSH tunnel); family see the room through the tailnet's `tailscale serve` on 8443 (room/README.md, "两种入口").

## Persona cards

The persona page starts with the card library (`GET /persona/cards`, read when the page opens, after each card operation and on refresh): one row per card with its title, tags, one-line summary, the persona's name and when it was last edited; the current card and the card in the editor are marked. Title, tags and summary only help picking a card here: Authority never renders them into a context. A row has "edit" (loads that card into the editor below and scrolls to it), and for a card that is not current "make current" and "delete", each behind a confirmation dialog that says what it costs (make current: a new persona revision, one prompt-cache miss, the replay window shrinks by the persona-change rule, feelings written under other cards are not read to this one; delete: not restorable). The current card has neither button. The form under the list makes a new card from a name, optional tags and summary, and a source: the built-in default persona or a copy of an existing card (`POST /persona/cards`); the new card lands in the editor and is not current.

The editor is the same form as before (all persona fields, examples, server-side preview, JSON import/export) plus the card's name, tags (typed on one line, separated by commas or 、) and summary. Saving posts `POST /persona/cards/update`; for the current card it carries `expectedRevision` and is a persona revision, for another card it changes only that card. While the editor has unsaved changes the library's buttons are disabled, because picking another card replaces the editor's content. If the library cannot be read the page falls back to editing the persona in force through `POST /persona`.

## Memory page layout

Six categories (segmented buttons, `MEMORY_TABS`), above them one count per category, named as its tab (`GET /world` `counts.memory`, every state counted): 事实与档案 (items other than digests and her own, filterable by kind and owner), 摘要 (consolidation digests; the detail shows her feeling with the persona card it belongs to: the digest text is shared by every card, the feeling is read only under that card), 随笔 (her wake-time moods and notes shown as one list, newest first, each with its card; stored apart as before), 日记 (by day), 自我认识 (per card one document: the self document, then the items nightly reflection left, in their stored order, with the existing actions kept; versions folded) and 对话里的自省 (items she noted for herself in conversations). Legacy labels stay. Facts, digests, her notes and diaries are a compact list (one row an item, or one row a day; the list scrolls on its own, "load older" at its foot) beside a fixed-height detail pane that holds the picked entry whole with all its actions; below 860px the pane sits under the list and is scrolled into view on a pick. Items and diaries page back on their own cursors (each list's oldest revision): Authority's `more` covers the items only, so a full page of diaries (its default 50) offers older diaries. Entries carry short marks only; a folded "how to read this page" card at the top explains every mark, state and term once (`MEMORY_GUIDE` in `view.js`, text under `memoryGuide` in the locales). The consolidation table (background page), her items and the self documents' versions scroll within a bounded height, as do the essays and the wake log on the initiative page. Tests: `memory-pane-ui.test.mjs`.

## Diaries

On the memory page's Diary tab (read only on the explicit "read" click, like the rest of the page). Her private diaries of the current format are grouped by Beijing day, newest first, one row (and one pane) a day; each shows the persona card it was written under (its name, or its id once the card is deleted). No open diary is written yet, so none is shown. Diaries of the old format follow one by one, the private ones marked "old automatic diary". The forget preview says how many diaries will be removed and how many of them also hold other content, and lists the diaries that stay but may still speak of what is forgotten, each with a button that asks for a new preview with that diary added.

## Provider keys (供应商与密钥)

A card under the model form on the settings page: one row per provider the gateway really has (`GET /providers`): DeepSeek, then each provider adapter, then 本地 (this host); no placeholder rows. A row shows configured / not configured (本地: 不需要密钥), whether a call to it would be sent now (现在可调用, or 现在不可调用 with the reason in the spend page's words: world paused, daily spend cap reached; not configured is the badge before it; 本地 shows neither, the gateway does not run it), and on its own line what it serves now (负责: the capability rows by the names the spend page gives them). DeepSeek's key is entered in the model form above (paused world); an adapter's row has an uncontrolled password field (emptied before the request is sent, never state) and a clear button that takes a second click (`POST /providers/key`, `POST /providers/clear`); 本地 has no input or button. No saved key or fragment is ever rendered. A release has no adapter, so the card shows DeepSeek and 本地. A gateway of an older release sends neither the capabilities nor the availability; the rows then show only the key state.

## Inbox (收件箱)

A card of the 主动行为 page, between the wake log and 主动找人, from the `inbox` of `GET /initiative` (no route of its own; an Authority without it shows "unavailable"). One row per item: the person's opaque label (the owner marked), what it is (她醒来时点名想找, 后台任务做完了, 对我试一次, 给主人的固定提醒; an item merged into another one's turn says so), its status (等着交给桥, 正在进行, 做完了、还没告诉) and the scheduler rule it waits on, in words (`INBOX_RULES` of `authority/src/initiations.js`: the ones that will drop it, such as 对方先说话了, and the ones that only hold it, such as 等桥下一次来取). Read-only: reading it changes nothing, and it holds no reason, no text and no account.

## She speaks first (try once)

The last card of the 主动行为 page: one button, "try it on me" (`POST /initiative/poke` with an empty body: the page cannot name a target; Authority resolves the owner's own private conversation on the channel where the owner last spoke), and a table of the ten newest attempts from `GET /initiative/log` with time, result and reason (waiting, in progress, delivered, partly delivered, unknown, failed, declined, void or deferred with why). The list is read when the page opens, after a poke and on the card's refresh button; it holds opaque labels only. The 后台 page has the card listing the background jobs (`GET /jobs`, `POST /jobs/cancel`; nothing is registered from the console; see `authority/PROTOCOL.md` "Completions").

## Stickers (QQ)

A card on the 能力 page, after chat thinking (`authority/PROTOCOL.md` "Sticker library"; the layout is a first plain version). It is read when the page opens, after each operation and on its refresh button (`GET /stickers`); a content service that cannot answer leaves the card saying so. Three parts:

- Pending queue: stickers collected from other people that have not reached the public threshold. Each row shows the picture, its machine description, how many different people sent it (a number: who sent it never reaches the console) and two buttons, "let everyone get it" (`POST /stickers/approve {hash}`) and "refuse" (`POST /stickers/reject {hash}`: the picture is deleted and its hash remembered). Under the queue, the threshold (`POST /stickers/settings {publicThreshold}`, 2–20).
- Library: owner and public stickers, twenty rows at a time ("show more"), with picture, name, tags, description, level, number of senders and uses. A row has "rename and retag" (two fields; `POST /stickers/update {hash,name,tags}`), "turn off" / "turn on" (`{hash,status}`), and for a public one "refuse".
- Upload: a file input (PNG/JPEG/GIF/WebP, at most 2 MiB, checked in the page by its first bytes before anything is sent), a name and tags. "Describe" (`POST /stickers/describe {imageBase64}`) asks for one machine look, which takes one of the day's sticker recognition looks (the same picture is looked at once); it fills only the fields the owner left empty, and a day without looks left says so. "Upload" (`POST /stickers/upload {imageBase64,name,tags}`) sends the bytes as base64, never a file name or path.

Pictures are read one at a time after the list (`GET /stickers/image?hash=`), only for the rows on screen, and kept as `data:` URLs in page state (never in browser storage; the page's `img-src` already allows `data:`). No request of this card names a person.

## What she watches on her own (video card)

The last line of the video card on the 能力 page, shown when `operator/providers/video-feeds.json` exists: how the last request for what the accounts she follows posted ended (`video.feed` of `GET /runtime`: a fixed code in words, when it was last tried and last succeeded, entries read and skipped). Read-only, no button. What she watched is listed with the pages she read on the self-knowledge card, in the wake log, and as a read-only row of the parameter panel.

## Spend page (花费)

Read-only. It shows the day's spend (`GET /spend`: amount, whether the cap is reached, price window, cache hit rate) and one row per declared capability from the gateway's usage ledger (`GET /usage`): today's count (no daily limit), cost, time, refusals and failures, status (every paid row is stopped once the cap is reached). Under a paid row's type is the provider that serves it now (the row's `provider`, named as on the provider card, which this page also reads; its id when that list cannot be read), and above the table today's money by provider ("按供应商": the rows each one serves now, added up; 本地 costs nothing). Her own web searches and page reads (a wake-up, her work time) are the row 自己联网, apart from 联网; the money of both is the web line of the spend card. The consolidation row adds today's batches from `GET /memory/consolidation`. A row opens to its refusals by reason and its last 7 days (`GET /usage/history`, read once on first open). Rows come from the ledger, so a capability declared later appears without a page change; none is shown before it exists.

## Spend by person

The only limit is the day's spend cap (changed only in the parameter panel on the overview); nothing waits for the owner to decide. The 花费 page adds "按人花费" (`GET /spend/people`): each person's spend today and percentage of the cap (counted only, nobody is stopped for their own spend), by the opaque label (with the channel and the masked account once the People page has been read), plus what matches nobody and the rest (the owner's own chats, groups, her own runs, background work). Amounts are read from the gateway only for these requests, with the operator's token; Authority keeps none.

## Real operations retained

GET/world, world pause/resume, persona edits, model configuration/test, QQ paused/logged-in private-sender binding, and explicit memory/diary operations are retained. Memory is not auto-read with overview; forgetting still previews, requires pause, sends `expectedMemoryEpoch`/`expectedRevision` from the preview and leaves cleanup pending until canonical API state says otherwise. The memory page also reads, without any new write: an owner filter (`GET /memory?person=<opaque label|none>`), older pages (`beforeRevision`, while the response says `more`), and on each item its owner (opaque label as on the People page, never an account number), a Public badge and its source (whose words, which kind of proposal, which channel). What background consolidation wrote is marked as such: a digest carries a "machine digest" badge, her feeling, the time range and number of messages it covers, and has no "authorize public"; an extracted fact is marked as extracted. Deleting one of her intents (`POST /memory/intent/delete`) first opens a confirmation dialog naming the intent, like deleting a persona card; cancel sends nothing. "Show source messages" reads the observations behind one such item (`GET /memory/sources?id=`) on click, kept only in page state. A status card reads `GET /memory/consolidation` on click: batches today, the spend or daily pause, extracted facts and extracted intents each accepted and refused by review (no intents line when an older Authority sends no `extractedIntents`), per conversation (opaque label) what is not consolidated yet, what waits, digests written and batches skipped. The overview's spend card shows the day's token totals and cache hit rate when the gateway reports `tokens`, today's hit rate by spend category (`tokensBy`) and the overall hit rate of each earlier day it kept (`history`, newest first), numbers only; `POST /spend/settings` saves only the cap (`dailyCapYuan`). Pause/resume sends only `{paused}` and persona edits only `{patch}` (every persona field, including examples); `POST /persona/preview` renders an unsaved patch exactly as the context persona block and returns its length against the 2400-character persona budget, without writing. Persona JSON export/import and "load default persona" only fill the editor; saving stays explicit; Authority accepts an optional `expectedRevision` on both and rejects it with 409 only when it is stale. No fake zero counts or status switches substitute for unavailable APIs.

## New controlled runtime contract

All responses use `{ok:true,value}` / safe error envelopes. Standalone loads GET/runtime only on entering Runtime or explicit refresh, not by reading private recordings.

```js
{
  speech: {
    configurationRevision: 'opaque revision', numThreads: 8, maxTextChars: 100,
    models: { 'asr:default': {model,componentsPresent,enabled,verified}, 'tts:llama-tts': {...} }
  },
  voices: {
    defaultVoice: 'actress' /* or null */,
    profiles: [{ id, label, engine, referenceLanguage, usageScope /* private|public */, useReferenceText:false, auditioned, hasReference }],
    cleanupPending:false,
    referenceConditioning:'speaker-file-only', transcriptUsedForSynthesis:false
  },
  imageGeneration:{configured:false,status:'not_configured'}
}
```

- POST/speech `{expectedRevision,numThreads,maxTextChars}`; UI 1–16 threads/1–120 chars, save only paused. Server independently enforces limits and revision. Re-read/runtime after success, never invent a state from the draft.
- POST/voice/reference `{expectedRevision,voiceId,label,language,usageScope,audioBase64,transcript,authorized:true}` registers a new voice; transcript required (≤1000 chars, provenance only), rights checkbox explicitly authorizes local long-term reference storage. Paused only. An existing voice id is rejected; no silent replacement. The first voice becomes the default.
- POST/voice/default `{expectedRevision,voiceId}` sets the default voice.
- POST/voice/test `{voiceId}`; paused only, fixed public sentence, local only, no QQ send/resume/cloud. UI timeout 240 seconds. Result `{audioBase64,mime:'audio/wav',durationMs,model,voiceId}`; optional backend limitation fields do not become quality certification.
- POST/voice/reference/remove `{expectedRevision,voiceId,confirmed:true}` after a separate UI confirmation. Only that voice and its operator-entered reference are removed, not other user media/history/weights; removing the default leaves no default. If `cleanupPending:true`, physical cleanup is unfinished: allow explicit retry (`voiceId` omitted) and prevent new uploads.
- The pinned CPU runner is speaker-file-only. Qwen Base supports cloning, but this adapter does not feed the transcript into full ICL continuation. UI explicitly does not promise exact cloning or naturalness from a successful test.
- Image generation is explicitly not configured. Understanding/sending images is not image generation; no fake enable/generate button exists.

## Test coverage / current limits

- `node --run test:console` covers the retained console behaviors plus standalone asset independence, same-origin/fragment handling, payload shapes, no secret/storage leakage, paused controls, confirmed cleanup and Blob URL revocation.
- Not covered: live browser visual acceptance, real recording upload or deletion, paid model calls and audio playback.

## Her writing (core area)

The page "她写的东西" reads GET `/self/written` (Authority `written.js`, owner only, read-only) when it opens and on each query: everything she wrote herself (diaries, chat digests, moods, notes, her own items, what she read or watched, wake-ups with the reasons she gave, portraits), newest first, 50 a page. Filters: kinds, Beijing dates (inclusive), a keyword (substring), a person (opaque label), marked only. Each entry shows its kind, time, person label and the anomaly marks it hits (rule name and what matched; the rules are Authority's `anomalies.js`, deterministic, explained in the folded "异常规则说明"); "展开全文" shows the full text, its ID and source IDs. "导出 JSON / Markdown" reads every page of the list as last queried and saves a file made in the browser (`writtenExport`); nothing is sent anywhere and nothing is stored. Tests: `written-ui.test.mjs`.

The memory page's forget preview also lists, below the counts, each category of what the forget removes or changes (`groups` of POST `/memory/forget-preview`): date, the first ~40 characters and why it is caught (selected, or through which item); the first 10 rows a category, 20 more on "展开更多".
