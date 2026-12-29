# 聊天里交办的活

对方在自己的私聊里要一件花时间的事（读扫描件、处理表格、对照几份文件、计算整理）时，她把它交给后台的一个 agent，当场说一声会去弄，做完再来说。
任何已准入的人都一样，执行前不询问。2026-12-28 已上线；交回文件的部分 2026-12-29 上线（要 0.5.0 起的微信驱动），真机上发文件还没验收。

- `manifest.js` 声明；`limits.js` 全部上限；`prompt.js` 对 agent 说的话；`provider.js` 准备工作目录、起 agent、存结果；`deliver.js` 收成品文件；连模型的路由在
  `capabilities/conversation/gateway-route.mjs`（和对话执行器用同一个 pi-agent-core，打成单文件）。看图的用量单独一行，声明在 `../task-look/`。
- agent 的循环、工具和沙箱与工坊是同一份（[capabilities/workshop/README.md](../../workshop/README.md)“同一个 agent，两条路由”），但不经过工坊的服务，也不用主人的订阅。
  环境固定是断网的 `files`，代码不许换成有网络的。

## 流程

1. `companion_activity` 的 `task` / `start {task, refs?}`。`refs` 是空格分隔的本会话文件或图片 ref，最多 8 个，由内容服务按 Authority 给的作用域核对。
   群聊、她自己开口的回合都不行；定时的回合可以，来源是当初定下这件事的那条消息，任务记下那件打算的 ID（问了再接着做也还是它的）。她应先用 `readfile`，读不了或要计算比对才交。
2. 后台任务（`capabilities/media/jobs.js`）里 `task` 自己一条队，一次一件；别的任务是另一条队，互不等待。每条队最多 8 件、每人 2 件。
3. 文件放进 `media-data/task-work/` 下这一件的临时目录，agent 开始做：先把所有文件和页各过一遍，边过边写进 `result.md`（完整结果），读不清的记下，最后再回头试几次，最后回一段短文字，或者停下来问（见下）。
4. 完整结果存成媒体库的 `task-result`，绑定作用域和来源消息，父项是用到的文件；短文字（最多 1200 字）走后台任务现成的告知。之后用 `page {result_page?}` 翻看，
   `status` 看进展。她先开口告知的那个回合不能用这个工具，对方接着问时才能翻；为一件还开着的定时打算做的活，告知的那个回合就能用 `page` 和 `status`（不能 `start`/`continue`）。
   `page` 给的总是这个会话最近做完的那一件：一回合里告知几件、或这件没做成时，不一定是正在说的那件，告知里写明了。

结果标 `derived`、`isNewEvidence: false`、`isVerbatimUserText: false`：是机器生成的外部内容。

## 交回文件

- agent 把要交给对方的文件放进 `/work/deliver`。这件**做完**时（停下来问、碰到上限中断的都不算）由程序收取（`deliver.js`）：最多 3 个，只收 txt、md、csv、
  pdf、docx、xlsx、pptx，每个不超过 8 MiB，内容要和扩展名相符（文字是 UTF-8，pdf 和 Office 看文件头）。链接、文件夹、管道都不收，`deliver` 本身是链接也不收；
  文件名去掉路径、控制字符、方括号，太长截短，重名编号。没收的写进结果（名字和原因），她要如实说。
- 能写出哪些格式按沙箱里实际有的库告诉 agent：文字类总可以；xlsx 用 openpyxl；pdf 只能由图片（Pillow）或已有 PDF 的页（pypdfium2）拼成，不能排文字；
  docx、pptx 没有库，只能改对方给的那份。
- 存成媒体库的 `task-file`，父项是这件的结果：同样的期限，忘记任何一条来源（交办、文件、回答）就跟着删。只有这段会话能列出、附上、取到。
- 她看到的是“这件（任务开头 40 字）做好的文件：名字（大小）：ref”，在做完的告知、`status` 的 `made`（按件分）和 `page` 的 `files` 里；看不到路径。
  发就用 `companion_content` 的 `attach {ref}`，附到这一回合的回复上，桥发完文字再发文件（[微信桥](../../wechat/README.md)）。
- 能不能发是渠道逐回合说的（执行器输入 `files: true`，只有微信私聊、驱动说得出 `files: true` 时才有）。发不了时告知和工具结果里写明“现在发不了文件”，
  `attach` 也会拒绝；文件留着，以后能发了还可以发。
- 收下的文件不能再当另一件活的 `refs`（`bad_ref`）。

## 缺对方才能给的东西时

agent 有一个 `ask {question}`：看不清的页、缺的文件、只有对方能定的选择。同一处最多看 5 次图还不行就问（写在提示词里，不是硬限制），一次只问最关键的一个；能自己定的小事不问。
`result.md` 里还什么都没有时不让问。问了这一段就结束，照常告知：做好的部分加这个问题，她用自己的话问对方。

- 留下的东西在 `media-data/task-work/task-xxxxxx/`：`work/` 是工作目录，`kept.json` 记作用域、所有来源消息、已用的量和到期时间，`talk.json` 是 agent 的对话（`kept.js`）。
  agent 看不到后两个文件。
- 对方答了，她用 `continue {answer, refs?}` 接着做**这个会话**里最近在等的那件：同一个目录、同一段对话，加上回答和新补的文件（一次最多 7 个）。
  权限和 `start` 相同。对方说不用了就什么都不做，到期自己清掉。
- 最多留 7 天，用到的文件先过期就跟着提前；过期后 `continue` 返回 `expired` 和一句说明，做好的部分按结果自己的期限还能翻。
- 每人留 1 件（QQ、微信合起来算）。又交一件新的不影响它，`start` 的返回里会提醒；只有新的那件也停下来问，旧的才清掉，并在告知里写明；
  在旧的那个会话里 `continue` 返回 `replaced` 和说明，`status` 也带这句说明，不说成过期。
- 她去告知时才看那件还在不在等（`runner.over`，QQ、微信同一处）：在等就照上面问；被顶掉或过期的不带问题，只给做好的部分和原因，
  要继续得重新交办；对方已经答过的也不再问。
  已经答了、在排队的那件不清。单件大小仍受临时目录上限。
- 保险按整件累计，不因 `continue` 清零；但接着做的那段至少有 8 分钟、40 次调用、未命中 10 万、总输入 150 万、输出 2 万（`TASK.resume`）。
- 接着做时没做出结果就停了（暂停、重启、沙箱没起来、被取消），留着的那份还在，可以再接；做出了结果，哪怕没做完，就不再留。

## 边界

- agent 只看到任务说明、文件名和文件，没有聊天记录、人名、小卡、人格。
- 循环和网关的 token 在内容服务进程里。`read`、`write`、`edit`、`bash` 都是 bubblewrap 里的子进程：系统目录和 Python 库只读，能写的只有这件的目录，
  没有网络、环境变量、数据根。没有可用的 bubblewrap 就不提供这项能力，不会改成不隔离。
- `look {path, question}`：在沙箱里读出图片字节，由外层核对类型（JPEG、PNG、GIF、WebP）和大小（2 MiB）后经网关发出。
- 模型固定是 deepseek-flash、开思考（由网关定），花费类别 `task`，看图在 `vision`，都记在交办的人名下，计入每日上限。
  看图按上游报的 token 用量计价，没报用量才按每张的底价。

## 保险

都在 `limits.js`。碰到就停，如实告诉没做完；`result.md` 里已有的带上并标明不完整。前六项记进保险记录（`task.*`）。
时间、调用次数和三项 token 里用得最多的一项到 75% 时，给 agent 插一句收尾提醒，只有一次：把已有的写进结果、写明没做到的，然后结束。
收到过提醒的结果标 `hurried`：可能没做完，也可能做完了，所以不算失败，也不说成做完
（告知里有一句，`page` 和 `status` 带 `hurried: true` 和说明，这时 `page` 不给 `complete: true`；日志是 `hurried=1`）。旧结果没有这个标记，照常可读。

| 项 | 数值 | 代码 |
| --- | --- | --- |
| 时间 | 20 分钟 | `run_time` |
| 模型调用（看图也算） | 120 次 | `model_calls` |
| 未命中缓存的输入 | 30 万 token | `input_uncached` |
| 总输入 | 400 万 token | `input_total` |
| 输出 | 6 万 token | `output` |
| 临时目录 | 512 MiB、2 万个条目 | `work_size` |
| 每日花费上限 | 网关拒绝 | `spend_tier` |

token 在一次调用结束后才知道，所以最后一次调用可能越过一点；输出例外，每次按剩下的量限制。沙箱里每个进程 1 GiB 内存、64 个进程、单个文件 256 MiB。

其他代码：`not_configured`（没有沙箱或 agent）、`sandbox_failed`、`bad_ref`、`too_many_files`、`busy`、`empty`、`no_result`、`no_such_page`、`not_allowed`、`nothing_waiting`、`expired`、`replaced`、`already_continued`、`failed`。
日志每件一行，只有代码和数字。

## 停下、忘记、回退

- 暂停世界：命令停下，任务回到队里，恢复后**从头再做**（花费会再来一次）；接着做的那段从对方的回答起再做，目录是上次停下时的样子，会告诉 agent。
  服务重启后同样重排一次；残留的临时目录在启动时和每小时清掉，在等回答的不动。
- 忘记来源消息：任务、结果一起删；忘记用到的文件的消息：结果删掉。正在跑的要先停下（与别的后台任务相同）。在等回答的那件，忘记交办、
  给文件或回答的任何一条消息，工作目录、agent 对话、由它来的结果都删；在线和离线一样。离线清理也会清掉残留的临时目录。
- 退回没有这项能力的版本：`jobs.json` 照常读入，做完未告知的照常告知，还没做完的记为失败；媒体库里的结果和成品文件旧版读不了，留到过期。在等回答的那份旧版不认识，不读也不清：
  再升级时，记录已不在的自动清掉；退回后不打算再升级，就手工删 `media-data/task-work`（见 OPERATIONS）。

## 安装

Python 库（pypdfium2、openpyxl、Pillow）由主人另装，步骤见 [docs/OPERATIONS.md](../../../docs/OPERATIONS.md)，版本在 `deploy/authority/task-tools/requirements.lock`。
没装时照常能用，agent 会被告知缺哪些。

测试：`capabilities/media/task.test.js`（`node --run test:media`），用假模型；真沙箱的一项只在装了 bubblewrap 的 Linux 上跑。
