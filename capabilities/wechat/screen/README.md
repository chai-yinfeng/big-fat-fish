# wxscreen：微信屏幕驱动

wxscreen 跑在微信容器里，用来读写屏幕：它读 Xvfb 帧缓冲判断状态、发现新消息，用 xdotool 和 xclip 发消息，并在一个 Unix socket 上提供很小的 HTTP 接口。它不认识 Authority、人格或记忆，那些归仓库侧的桥（`capabilities/wechat/bridge.js`）管。

当前状态：生产容器里跑的是 0.5.0（2026-12-29T03:32Z 上线）：除文字外还有图片和表情缩略图、引用、语音转写、卡片和文件信息、文件字节、链接网址、发文件。仓库里是 0.6.0，**镜像未构建、未上线**：多了点开对方的图片（见“点开图片”），步骤由试探脚本在真机上走通过一次，驱动自己还没有在真机上点开过。版面坐标、搜索弹窗、断网横幅、发送标记、语音气泡、转写、卡片、文件、引用和图片占位在真机截图上量过（`calibration.py` 里注明 measured 的），其余阈值是估计值，见下文“还是估计的值”。各模块用合成画面、假 OCR、假 X 测；整个进程用 `main.py --fake` 经 socket 和桥的 `driver-client.js` 跑端到端（`capabilities/wechat/test/screen-e2e.test.mjs`）。OCR 引擎是本地 RapidOCR；代码里 `ocr_engine` 的默认值是 `none`（只做健康分类，不打开任何会话，所有发送一律判 `failed/ocr_unavailable`），生产配置 `deploy/wechat/wxscreen.json` 写的是 `rapidocr`。

## OCR：RapidOCR（本地 CPU）

- 包：`rapidocr==3.10.0`（PyPI 上当前维护的包；旧的 `rapidocr_onnxruntime` 停在 1.4.4、只支持 Python < 3.13，不用）+ `onnxruntime==1.32.0`，钉在 `requirements-ocr.txt`，和 `requirements.txt` 分开装。`rapidocr` 会带上 opencv-python-headless、Pillow、shapely、pyclipper 等依赖。
- 模型：随 `rapidocr` wheel 分发（约 27 MB），运行时不下载：PaddleOCR 的 PP-OCRv6 small 检测和识别模型（`PP-OCRv6_det_small.onnx`、`PP-OCRv6_rec_small.onnx`）加 `ch_ppocr_mobile_v2.0_cls_mobile.onnx` 方向分类模型，由 RapidAI 转成 ONNX。换版本时要重新核对模型文件名和识别效果。
- 启用：config 里 `"ocr_engine": "rapidocr"`。没装依赖时启动直接报错，提示装 `requirements-ocr.txt`。
- `ocr.RapidOcr.read`：裁出框（RGB 转 BGR 交给 RapidOCR），多行按从上到下、行内从左到右拼接；换行处两侧有中日韩字符就直接相连，否则加一个空格（分不出人打的换行和自动折行，所以不保留换行）。置信度取各行**最小值**：整条消息的可信度取决于最差的一行，平均值会把一行乱码藏起来（桥在 0.9 以下标"可能识别错"，见 `source.js` `LOW_CONFIDENCE`）。空框返回 `('', 1.0)`。识别出的文字从不写日志。

## 结构

| 文件 | 作用 |
|---|---|
| `calibration.py` | 全部阈值、坐标、颜色和时序；注释写明哪些量过 |
| `config.py` | 运行配置（路径、socket、密钥位置），可用 JSON 覆盖；`VERSION`（`/health` 报的版本，每个新镜像都要加） |
| `frame.py` | 把 XWD 帧缓冲转成 numpy；裁剪、dHash 区域指纹、连通域；只能写进 tmpfs 的缩略图 |
| `health.py` | 状态分类（窗口信息加像素特征，不做 OCR）；`HealthTracker` 持久化 since |
| `badges.py` | 会话列表里的红色圆形未读角标；角标数字走 OCR |
| `bubbles.py` | 聊天区分块：左白（对方）、右绿（本号）、居中灰（系统行或时间）；图片、表情、卡片、语音；发送标记（转圈或红色感叹号）；群聊里左侧消息上方的昵称行；对方气泡下方没有头像的东西（文字的引用、语音的转写）；“转文字”按钮（`transcribe_button`）；卡片和文件上的字（`read_card`）；对方图片、表情的气泡框截图（`media_box`） |
| `links.py` | 镜像里 `xdg-open` 写下的网址：取出、再校验、删掉 |
| `files.py` | 对方发来的文件：在微信自己的 `msg/file/` 里按卡片上的名字、大小和时间找到字节，只读 |
| `pictures.py` | 看图窗口里 Ctrl+C 写出的那个文件：核对路径和时间，读出后删掉；PNG、JPEG 的像素 |
| `media.py` | `MediaStore`：图片、表情缩略图（PNG）、点开的图片和文件的字节只放内存，`/media` 取一次就删，10 分钟过期，个数和字节有上限，触顶不收新图并计数 |
| `emoji.py` | 文字气泡里的小表情：找彩色小方块，和 `emoji/*.npy` 模板比，匹配到写 `[名称]`，否则写 `[表情]` |
| `emoji/` | 小表情模板目录，目前为空，见其中 README |
| `attribution.py` | 标题整串匹配 `^Z\d{2}`（后面可以跟空格和称呼，称呼丢弃，不进事件、日志、`/state` 和状态文件）是私聊；形如 `群名(人数)` 是群（账号 `group:群名`）；其余判为 unattributed。`mentions_self` |
| `dedup.py` | 尾巴对齐、翻页缝合、gap；HMAC（密钥文件必须是 0600）；`OwnSends` 识别本桥发出的气泡 |
| `nav.py` | 打开列表行、按备注码搜索、切回停车会话、读输入框 |
| `sender.py` | 发送状态机和 `SendLedger`（sendId 幂等） |
| `outfile.py` | 发出去的文件：扩展名白名单、文件名清洗、临时放在 tmpfs |
| `filelook.py` | 发文件时看画面：输入框里是不是这个文件、它的新卡片是不是已经发完 |
| `events.py` | 事件缓冲；seq 单调递增并持久化 |
| `server.py` | Unix socket 上的 HTTP/1.1 + JSON |
| `loop.py` | 单线程主循环 `Driver`，以及 `main()` |
| `xbackend.py` | `XBackend` 接口，生产实现是 `XdotoolBackend`（单元测试不覆盖） |
| `ocr.py` | `OcrEngine` 接口；`RapidOcr`（`load_engine('rapidocr')`）和 `UnavailableOcr` |
| `fake.py` | **仅供测试**：`main.py --fake` 用 `tests/synth.py` 的假微信和假 OCR 跑真实主循环和 socket，屏幕由 stdin 的 JSON 命令驱动；只能用命令行开启，config 里没有这个键，用生产默认路径时拒绝启动 |
| `log.py` | 日志字段白名单 |
| `store.py` | 原子写 JSON（0600 + fsync） |
| `main.py` | 入口，适配 `python3 -I`；`--fake` 见 `fake.py` |
| `tests/` | unittest；`tests/synth.py` 用 numpy 画假微信，并提供假 OCR 和假时钟 |

## 接口（与桥共用，Unix socket 上的 HTTP/1.1 + JSON）

- `GET /state` → `{state, since, lastEventSeq, groups}`（`groups`：本次启动以来打开读过的群，`{account, title, lastSeen, memberCount?}`）。`state` 取 `LOGGED_IN | QR_SHOWN | CONFIRM_ON_PHONE | BANNER | POPUP | NO_WINDOW | UNKNOWN`；`since` 是 ISO UTC 时间。
- `GET /events?after=<seq>&wait=<秒, ≤30>` → `{events:[{seq, eventId:'wechat:<account>:<seq>', account, kind, text?, voiceSeconds?, ocrConfidence?, group?, at}], lastEventSeq}`。这是长轮询；`kind` 取 `text | image | voice | card | sticker | recall | self_sent_elsewhere | gap`。群消息的 `account` 是 `group:<群名>`，带 `group: {title, speaker, mentionsSelf, system, memberCount?}`（`system: true` 表示来自群里居中的系统行，如撤回，没有 speaker）（详见 DRIVER-API.md 的群聊增补段）。
- `POST /send {account, text, sendId}` → `{sendId, status:'sent'|'failed'|'unknown', reason?}`；`account` 可以是 `group:<群名>`。
- `POST /send-file {account, name, data（base64）, sendId, checkNewer?}` → 同 `/send`（返回码见 DRIVER-API.md）。
- `GET /health` → `{ok:true, version, files:true}`。
- `GET /media/<mediaId>` → `image/png`（点开的图片可能是 `image/jpeg`），取一次就删；不认识、已取过、过期都是 404。`image`、`sticker` 事件带可选的 `mediaId`，`text` 事件带可选的 `quote: {text, ocrConfidence}`；`/state` 多一个可选的 `media` 计数（详见 DRIVER-API.md 的 "Pictures, stickers and quotes"）。

接口约定之外的几处行为（桥要知道）：
- **seq** 写进 `state_dir/seq.json`，重启后接着增长。事件正文只放在内存里，不落盘。桥用 `after` 确认过的最大 seq 也一起持久化。重启时如果上次还有没确认的事件，会先补发一条 `kind:'gap'`，`account` 为 `'*'`（eventId 是 `wechat:*:<seq>`），表示这些事件可能已经丢失。
- **gap**（按账号）：对不齐、无法确认中间有没有漏消息时发出。对不齐时，如果知道角标数，会在 gap 之后按角标数补报最后几条；不知道就只报 gap。
- **self_sent_elsewhere**：右侧出现了本桥没发过的气泡，说明有人在手机上用小号发了话。这类事件**不带正文**，只报类型。
- 对方的 `image`、`sticker` 另带 `mediaId`：识别到气泡时裁下气泡框（限聊天区、两侧头像列之间，见 `bubbles.media_box`），编成 PNG 放进 `MediaStore`（内存；`config.py` `media_ttl` 600 s、`media_max_items` 300、`media_max_bytes` 96 MiB）。触顶时不收新图、不挤掉旧图，事件照报但不带 `mediaId`，`/state` `media.refused` 加一，日志记 `evt:"media_full"`（只有计数）。PNG 编码只在报出事件时做，不碰发送状态机。收到的表情包只识别，不收进她的表情库。
- 语音（只限私聊里对方的）：`voice` 带 `voiceSeconds`，另带可选的 `transcript`。屏幕上最靠上的未转写语音旁有“转文字”按钮，点它一次，微信会把它和下面的都转好；按钮要颜色、尺寸、位置和文字都对，点之前再截一帧核对没有移动，其它地方一律不点。转写气泡没有头像，归上面那条语音，不单独报消息；转圈不算结果，连续两次看到同样的内容才算转完。最多等 30 s（`transcript_wait`），等不到就照旧只报秒数。微信写的“语音未能转换”（浅灰字，文字和灰色两个条件都要）不是转写，按没有转写报，不再等；这时按钮还在就再点一次，最多一次。微信开了“自动转文字”时没有按钮，转写自己出现，一样读。
- 卡片（只限私聊里对方的）：宽度固定、有灰字行的浅灰气泡是 `card`，带可选的 `card: {type, title, description, source, size}`；文件也是 `card`，`type` 为 `file`。去重只看“这是一张卡片”和标题那几行的像素，缩略图后加载、文件从上传中到已下载都不算新消息。
- 文件内容（只限私聊里对方的，`files.py`）：在微信自己的 `<files_root>/<账号>/msg/file/YYYY-MM/`（当月和上月）里按卡片上的名字（OCR，允许小误差，认得微信加的 `(1)` 和卡片上的省略号，数字必须一致）、大小（1024 进位，和真机上一个文件核对过）和到这台机器的时间（ctime，不早于看到卡片前 10 分钟；不看 mtime：同一个文件重发时微信给新的一份写第一次的 mtime，真机上见过）找；几个都合适时，字节相同才取，否则当没有。只读普通文件，不跟链接，不读别的目录，不删不写；超过 8 MiB 不找。5 s 还没有就点一次卡片让微信下载，总共最多等 30 s。字节放 `MediaStore`，`card` 事件带 `mediaId`。`files_root` 不存在时不等不点。每张卡定论时记一行日志 `file`：`found`（几份）、`several`（合适但内容不同的几份）、`old`（名字大小都对但早就在的几份）、`size`（名字对、大小不对的几份；大小没读出或超限是 0）、`no_name`（没有名字对得上的，数字是看过的文件总数）。
- 链接网址（只限私聊里对方的 `link` 卡片，`loop.py` `_ask_link`、`links.py`）：左键点卡片一次，等最多 6 s（`link_open`），取镜像里 `xdg-open` 这次写进 `link_dir` 的网址；同一个写了几遍算一个，零个或几个不同的都当没有。真机上（2026-12-26，微信设置“使用系统默认浏览器打开第三方网页”开着）视频站卡片和公众号文章都这样交出网址，不弹窗口。卡片不在原处就下一眼再找，最多三次；真点只有一次。每眼最多做一件这样的事，做完（或满 60 s，`link_wait`）就报出。日志 `link`：`address`、`none`、`several`（数字是网址个数）、`not_found`（数字是找过几次），网址不写日志。`link_dir` 不存在（旧镜像）时不点。
- 点卡片（`loop.py` `_click_card`）：点之前重新截图，标题仍是这个会话、只有主窗口、卡片还认得出才点。
- 点出来的窗口（`_close_opened`）：真机上还没见过，留作别的卡片或那项设置被关掉时的保护。点击前没有的窗口，60 s 内（`opened_watch`）出现的都关掉（激活后按 alt+F4），日志 `window` 记 `closed` 或 `not_closed`。不关的话，小窗口会让状态停在 `POPUP`，和主窗口一样大的会停在 `UNKNOWN`，或者盖住聊天区被当成聊天来读。所以不只每轮开始时查：每次截图读会话、点开会话、停车之后都再查一遍（`_capture`、`_park`），关掉后重新截图。三次关不掉的，把主窗口提到它前面，以后不再算它。点击前的主窗口不在了就什么都不关，显示着二维码的登录窗口也不关。`xbackend.windows()` 除了类名是微信的，还算上当前激活的窗口，因为微信自带浏览器的窗口没见过。
- 图片占位：只有细框的空图是还在加载，不截图，最多等 20 s（`picture_wait`），到时仍没有就不带 `mediaId` 报出。
- 点开图片（只限私聊里对方的 `image`，`loop.py` `_ask_picture`、`pictures.py`）：图片加载好后在新截的一帧里再找到它，左键点一次；等看图窗口（独立窗口，最多 3 s），画面连续 1 s 不变算加载好（从点击起最多 8 s）；先清剪贴板，把窗口提到最前并核对后在里面按 Ctrl+C，等最多 1.5 s；读出文件，按 Esc 关窗，关不掉按下面 `_close_opened` 处理。
  - 文件只认 `<files_root>/<账号>/temp/RWTemp/YYYY-MM/<文件>`：realpath 必须就在那里，逐级不跟链接，ctime 不早于这次 Ctrl+C，只读普通文件，PNG 或 JPEG，≤ 8 MiB、≤ 4000 万像素。读完就删这一个（不是图片或太大的也删，旧文件不碰）：它没有加密，留着“忘记”就不完整。删不掉记日志 `picture_left`。按过 Ctrl+C 而没等到的，关窗后再看一次剪贴板，来了就按同样的规则核对、删掉，日志 `picture_late` 记 `deleted`、`left`、没删的原因，或 `none`（还是没有；再晚写出来的那份会留在盘上，不扫目录去找）。
  - 比聊天里显示的大、长宽比对得上才用（不分横竖，方向可能只写在 EXIF 里；聊天里可能把很长的图裁短，所以更长的也收）。用了就在事件里多带 `opened: {mediaId, width, height}`，原来的 `mediaId` 仍是缩略图。
  - 分不出是不是原图：对方没勾“原图”、或原图还没下载完时拿到的可能是较小的一份，所以只报像素，不叫原图。
  - 一起扣着的图最多点开 3 张（`picture.most`），其余用缩略图；每眼最多一张，发送和别的会话插在中间；60 s 没轮到就不点。看图窗口关不掉时，在它消失之前不再点别的图。
  - 日志 `picture`：`copied`，或没拿到的原因 `no_window`、`not_still`、`not_in_front`、`not_copied`、`elsewhere`、`gone`、`old`、`size`、`format`、`small`、`other`、`error`、`limit`、`not_found`、`not_a_picture`、`window`，另有字节数和毫秒。没拿到就照旧只报缩略图，不重试。
- 等转写、图片、文件或链接网址时（`loop.py` `Wait`）：那条和它后面的消息先扣住，保持顺序；会话留着开，每秒看一眼，发送和别的会话的角标优先。扣住的条数写在 `state_dir/waits.json`（只有账号和条数），重启后接着读。`checkNewer` 遇到扣住的消息也算有新消息。
- 引用：对方文字气泡正下方、左边有一条浅灰细线、没有头像、字是灰色的块，归为这条消息的引用，不单独报消息；OCR 读出的“名字：内容”放进 `quote`，不判断是谁（备注名只留码，称呼不出驱动）。引用的是图片时内容写 `[图片]`。读数低于 `quote.min_conf`、不是“名字 + 冒号 + 内容”或超过 `quote.max_chars` 时不带 `quote`，消息照报。形状不符的块照旧按普通气泡处理。
- `text` 是机器 OCR 的结果，属于派生内容，要附带 `ocrConfidence`；桥必须把它标注为屏幕识别，不能当成原话。
- 对方气泡读出的置信度低于 `bubbles.text_min_conf`（0.85）时不报 `text`，改报 `gap`（日志 `low_conf`）：拿不准的字不当成对方的话。起头处有声波图标的才可能是语音：右边另有红点或“转文字”按钮，或后面读出 `N″`，就按语音报。所以打出来的 `27"`、旁边停着鼠标指针的文字仍是文字。
- 对方的图片只是接近气泡的浅灰色、不是用那个颜色平涂的，不当成文字气泡（`bubbles.fill_*`）。
- 对方撤回尾巴里的一条时，屏幕上那条换成撤回行；只有一种对法时报 `recall`，否则报 `gap`。回停车会话前再看一眼聊天区，有变化就补读一次。
- `/send` 的 `reason` 取值：`not_logged_in`、`ocr_unavailable`、`attribution`、`input_not_empty`、`readback_mismatch`、`exclamation`、`rejected`、`timeout`、`state_lost`、`interrupted_before_enter`、`in_progress`（等待超过 90 s 时返回 unknown，之后再用同一个 sendId 调用，会得到最终结果）、`error_<类型>`。
- 参数校验：`account` 必须匹配 `^Z\d{2}$`，或是 `group:` 加 1..64 个非控制字符（NFKC 后、首尾不能是空白）；`text` 去掉首尾空白后不能为空，长度 ≤ 2000；`sendId` 必须匹配 `^[A-Za-z0-9:_.-]{1,128}$`。不合格返回 400。

## 发送语义

1. 同一个 sendId 只尝试一次。`sends.json` 只记录 status、reason、时间、长度和 HMAC，不存正文。
2. 前置检查：状态必须是 `LOGGED_IN`；按备注码搜索并打开会话后，标题必须正好归属到这个账号；输入框必须为空，不为空就清空一次再确认。
3. 剪贴板粘贴，然后 OCR 回读输入框，相似度低于 0.9 就清空，判 `failed`。
4. 落盘 `unknown`（fsync）之后再按 Enter。
5. 最多观察 15 s。出现红色感叹号或"拒收"系统行，判 `failed`；新的右侧气泡文字相似度 ≥ 0.9 且连续 3 s 没有标记，判 `sent`；其余情况一律判 `unknown`。
6. 重启时，还处于 `attempting` 的记录（没按过 Enter）改成 `failed/interrupted_before_enter`；`unknown` 保持不变。永不重发。

## 发文件

0.5.0 起有，2026-12-29T03:32Z 上线。规则和文字一样，由 `Sender._attempt_file` 执行：同一本 `sends.json`（长度是字节数，HMAC 是内容哈希的），同一个 sendId 只试一次，按回车前先落盘 `unknown`，之后不重发。
文件写进 `out_dir`（tmpfs）下一个新建的 0700 目录，以 `text/uri-list` 放上剪贴板，这次发送结束就删。画面怎么看在 `filelook.py`，数字是 2026-12-28 在真机画面上量的（一个 txt、一个 xlsx 只粘贴，其中 xlsx 真发了一次）：

1. **按回车前**：输入框里除了光标只有一张卡片，名字和大小都对得上，标题在同一帧上再核对一次；否则清空输入框，判 `failed`。
2. **按回车后**只有这些同时成立、并连续 3 s，才判 `sent`：和按回车前那一帧比，原有的气泡整体上移之后，下面新出现了唯一一张右侧卡片；名字和大小对得上，大小旁边没有别的字（“上传中”）；
   图标和输入框里那张的一样（上传时是带暂停符的进度圈）；卡片左右、下面没有任何标记或系统行；输入框空了。
3. 其余一律等，等到时限还不成立就是 `unknown`：发送失败在真机上没见过，任何不认得的样子都算在里面。按过回车后不会判 `failed`。
4. 时限是 20 s 加每 64 KiB 1 s（`file_observe`、`file_rate`）：8 MiB 是 148 s。真机只量过 1.5K 的文件约 1 s；64 KiB/s（0.5 Mbit/s）是往慢里估的上行速度。这期间主循环不做别的事。

会判 `unknown`（其实可能发出去了）的几种情况：满屏都是同一张卡片时，多一张和没多分不出；按回车前屏幕上只有图片、语音、表情，没有文字或卡片可以对照；上传比时限还慢。
长文件名在卡片上怎么省略没有见过：有省略号的按两头比，多行的拼起来比，比不准就在按回车前判 `failed`。

自己发出的文件卡片：按回车前在 `OwnSends` 记一个记号，之后读到的一张右侧文件卡片用掉一个，不报 `self_sent_elsewhere`。记号不分文件名：一次 `unknown` 而卡片一直没出现时，24 小时内在手机上发的下一个文件会被当成它，不报。

## calibration 中还是估计的值

`calibration.py` 里没有注明 measured 的都是估计值，最关键的是：
- `nav.tolerance`、`nav.min_match_fraction`：左侧导航栏颜色特征的容差（颜色本身量过）。
- `badge.*` 里的红色阈值、面积、宽高比、填充率（查找位置量过）。
- `bubbles.band_gap`、`min_block_h`、`center_*`、`gray_*`：气泡分块和居中灰字的参数。
- `bubbles.image_min_fill`、`sticker_*`：图片、表情的形状特征（表情量过一张，137×137、直角）。
- `bubbles.fill_min_share`：平涂底色的占比下限（真机气泡最低 0.89；没有真机的浅灰图片可比）。
- `login.*`：二维码方阵特征、"进入微信"按钮的绿色和面积。
- `windows.*`：主窗口和登录窗的尺寸阈值。
- `timing.*`：节奏、观察时长、翻页参数（`scroll_clicks` 表示滚轮一次翻过多少）。
- `ocr.*`：标题置信度下限、回读相似度、送达匹配相似度。
- `emoji.*`：小表情的尺寸、宽高比、彩色占比、模板距离上限和领先幅度。
- `group.*`：群标题的正则、昵称行的最大高度、和消息之间的间距。
- `file_rate`、`file_paste`、`chip.h`、`chip.icon_diff`、`icon_max_px`：上传速度、等文件进输入框的时间、卡片高度范围、图标比对的界线（只见过两种图标）。
- `picture_*`（点开图片的几个时限）：只见过一张 3.5 MB 的图。
- `transcript_wait`、`picture_wait`：只见过一次转写和两张图片的加载时间（最长 11 s）。
- `quote.min_conf`、`max_chars`，`card.min_conf`、`max_chars`：OCR 置信度下限和长度上限。

## 备注码

她的号给联系人设的备注可以是码（`Z01`），或码 + 空格 + 称呼（`Z01 张三`），只有码算账号。码在她的联系人里必须唯一：这是运营约束，代码不检测；同一个码给了两个人，两人的消息会混进同一个账号；按码发送时搜索弹窗里有两行命中，哪个都不打开，判 `failed/attribution`（`tests/test_remark_name.py` 把这一现状钉住）。

## 还没有真机结论的行为

- 未读角标是否只统计对方的消息（不含本号消息、撤回和系统行）。`dedup.align` 是按这个假设写的。
- 停车在「文件传输助手」时，其它会话来消息是否一定出角标。
- 时间分隔线的文字格式（`bubbles._TIME`）和撤回提示的文字。
- 同一气泡两次 OCR 的结果是否稳定。结果不稳定时，HMAC 对不上，会被报成 gap。
- 鼠标滚轮每次翻多少；翻页缝合在重复句很多时可能有歧义（目前取最长重叠，并用角标数核对）。
- RapidOCR 在真截图上的置信度分布：气泡、标题、输入框、角标数字各自的典型值和最低值（只记数字，不存截图和文字），据此核对阈值：标题置信度下限 0.8（`calibration.py` `ocr.title_min_confidence`），回读和送达的相似度 0.9，桥“可能识别错”的界线 0.9；字太小时是否需要放大再识别。驱动日志为此记 `evt:"ocr"` 行（`kind` 为 `title`、`input`、`badge`，只有 `conf` 数字），消息气泡的置信度在 `evt:"event"` 行。
- 群标题的样式：是不是 `群名(人数)`，括号全角还是半角；未命名的群（标题是成员名拼起来的）是什么样；没有人数的私聊标题会不会被误判成群。
- 群里昵称行的位置：在气泡上方多高、和气泡隔多少像素（决定 `group.speaker_gap` 和 `speaker_max_gap`）；图片、表情、语音上方是否同样有昵称；"显示群成员昵称"关掉时的样子。
- 群里的未读角标：免打扰群只有红点没有数字时怎么处理；@ 我时列表里的"[有人@我]"提示。
- 引用：折成两行的引用、引用语音、卡片、文件时的样子；本号回复带引用时（右侧，目前只认左侧）；群里的引用。
- 语音转写：多行的转写、转写失败那行字的灰度和失败后按钮在不在、微信开着“自动转文字”时的先后、一分钟的长语音要多久、文字是不是一段段出来；很多条语音连在一起、转写后超过一屏时翻页是否对得上。
- 卡片：名片、视频号、合并转发、位置、红包转账的样子（认不出类型时不带 `type`，形状不符时仍按原来的规则）；小程序封面加载完的样子；没有缩略图的链接；群里的卡片和文件。
- 文件：是否总会自动下载；点还没下载的卡片（一个 PDF 左键点了界面没有反应）能不能触发下载、会不会弹窗、新窗口关不关得掉；重名时加的后缀；长文件名在卡片上怎么省略。
- 发出去的文件：发送失败的样子；大文件上传时的进度圈、上传中微信还要不要原来的文件（发完就删，超时也删）；长文件名、别的图标（pdf、docx、pptx）；群里。
- 链接：驱动自己点一次，微信会不会把同一个网址交两遍（手点时见过两条只隔 0.1 s，可能是连点）；别的卡片（视频号、其他应用）点开是什么样；真弹出窗口时关不关得掉、能不能放到主窗口后面。
- 点开图片：驱动自己走一遍；原图没下载完时看图窗口的样子、Ctrl+C 给什么；没勾“原图”的、很长的、很小的图，动图，视频（可能被认成图片，点开会播放）；连着几张时每张要多久；alt+F4 关不关得掉看图窗口；Ctrl+C 会不会超过 1.5 s 才写出文件（日志 `picture_late`）。
- 图片、表情：图片气泡 PNG 的大小（只记数字），据此核对 `media_max_bytes`；动图表情在帧缓冲里是不是某一帧的静止画面；图片加载失败时的样子。
- 小表情模板采集：按 `emoji/README.md` 采常用表情；核对 `find_emoji` 会不会把蓝色链接文字、彩色 emoji 字符当成小表情；发出去的文字里含 `[微笑]` 时微信会把它变成表情，发送回读和送达比对要另外处理（目前没做）。

## 隐私

- 日志只有一行 JSON，字段限于白名单：时间、状态、类型、长度、HMAC、耗时、置信度，外加固定的事件名、reason/status 代码、计数和 seq。其它字段，以及看起来不像标识符的字符串，都会被丢弃。
- 落盘的只有 `state_dir` 下的计数器、状态、尾巴（HMAC）、发送记录（长度 + HMAC）和心跳，文件权限都是 0600。
- 对方图片、表情的气泡截图和文件的字节只放内存（`MediaStore`），只交给桥一次（`/media` 取后即删），10 分钟过期即删，不落盘，日志里只有计数，没有图片内容、`mediaId` 或引用的 OCR 原文。
- 落盘的截图只在状态变为 `QR_SHOWN` 或 `CONFIRM_ON_PHONE` 时保存一张降分辨率的 PNG，而且只写进 `shot_dir`：写之前读 `/proc/mounts`，确认 `shot_dir` 在 tmpfs 上，否则拒绝写入。超过 `shot_ttl`（24 h）的截图在心跳时删除。
- HMAC 密钥文件必须是 0600，长度 ≥ 16 字节；不满足就拒绝启动。
- 仓库里没有截图，也没有真实的聊天文字；测试画面全部由 numpy 生成（OCR 测试用 Pillow 现画中文短句）。

## 运行测试

```sh
cd capabilities/wechat/screen
python3 -I -m unittest discover          # 需要 Python ≥ 3.12 + numpy
# 或者
PYTHON=/path/to/venv/bin/python ./run_tests.sh
```

venv 建在仓库外面，比如 `python3 -m venv /tmp/wxscreen-venv && /tmp/wxscreen-venv/bin/pip install -r requirements.txt`。再装 `requirements-ocr.txt`，`tests/test_ocr.py` 会用 Pillow 把中文短句画成图，交给真模型识别（没装 rapidocr 或找不到中文字体时 SKIP）。

端到端：`PYTHON=/path/to/venv/bin/python node --run test:wechat` 会跑 `capabilities/wechat/test/screen-e2e.test.mjs`：node 起 `main.py --fake`，用 `driver-client.js` 走真实 socket。不设 `PYTHON` 且 `python3` 没有 numpy 时打印 SKIP、不算失败。

## 在容器里运行

生产的容器定义在 [deploy/wechat/](../../../deploy/wechat/README.md)：镜像（`Dockerfile`，依赖按 `deploy/wechat/requirements.lock` 逐个校验 sha256，本目录复制到 `/opt/wxscreen/`）、配置（`deploy/wechat/wxscreen.json`）、运行目录（`deploy/wechat/prepare.mjs`）。整个容器以 companion 的 uid/gid 运行：
socket 在 `/run/wxscreen-sock/driver.sock`（0600，主机上是 `wechat-runtime/socket/driver.sock`，桥以 companion 身份连接），`state_dir` 是持久卷 `/state/wxscreen`，截图目录 `/run/wx/shots` 在 tmpfs，HMAC 密钥只读挂在 `/run/secrets/wxscreen.hmac`。

校准用的真机截图由主人用 `deploy/wechat/capture.mjs` 从正在跑的容器只读地取（[deploy/wechat/README.md](../../../deploy/wechat/README.md)“真机截图”）；在单独的 PoC 容器上校准的清单和只出数字的探针见 [deploy/wechat/calibration/README.md](../../../deploy/wechat/calibration/README.md)。
