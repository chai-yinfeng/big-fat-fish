# 聊天里交办的活

对方在自己的私聊里要一件花时间的事（读扫描件、处理表格、对照几份文件、计算整理）时，她把它交给后台的一个 agent，当场说一声会去弄，做完再来说。
任何已准入的人都一样，执行前不询问。**尚未部署**。

- `manifest.js` 声明；`limits.js` 全部上限；`prompt.js` 对 agent 说的话；`provider.js` 准备工作目录、起 agent、存结果；连模型的路由在
  `capabilities/conversation/gateway-route.mjs`（和对话执行器用同一个 pi-agent-core，打成单文件）。看图的用量单独一行，声明在 `../task-look/`。
- agent 的循环、工具和沙箱与工坊是同一份（[capabilities/workshop/README.md](../../workshop/README.md)“同一个 agent，两条路由”），但不经过工坊的服务，也不用主人的订阅。
  环境固定是断网的 `files`，代码不许换成有网络的。

## 流程

1. `companion_activity` 的 `task` / `start {task, refs?}`。`refs` 是空格分隔的本会话文件或图片 ref，最多 8 个，由内容服务按 Authority 给的作用域核对。
   群聊、她自己开口的回合都不行。她应先用 `readfile`，读不了或要计算比对才交。
2. 后台任务（`capabilities/media/jobs.js`）里 `task` 自己一条队，一次一件；别的任务是另一条队，互不等待。每条队最多 8 件、每人 2 件。
3. 文件放进 `media-data/task-work/` 下这一件的临时目录，agent 开始做：先把所有文件和页各过一遍，边过边写进 `result.md`（完整结果），读不清的记下，最后再回头试，最后回一段短文字。
4. 完整结果存成媒体库的 `task-result`，绑定作用域和来源消息，父项是用到的文件；短文字（最多 1200 字）走后台任务现成的告知。之后用 `page {result_page?}` 翻看，
   `status` 看进展。她先开口告知的那个回合不能用这个工具，对方接着问时才能翻。

没有成品文件可以发给对方，工具说明和告知里都写明了。结果标 `derived`、`isNewEvidence: false`、`isVerbatimUserText: false`：是机器生成的外部内容。

## 边界

- agent 只看到任务说明、文件名和文件，没有聊天记录、人名、小卡、人格。
- 循环和网关的 token 在内容服务进程里。`read`、`write`、`edit`、`bash` 都是 bubblewrap 里的子进程：系统目录和 Python 库只读，能写的只有这件的目录，
  没有网络、环境变量、数据根。没有可用的 bubblewrap 就不提供这项能力，不会改成不隔离。
- `look {path, question}`：在沙箱里读出图片字节，由外层核对类型（JPEG、PNG、GIF、WebP）和大小（2 MiB）后经网关发出。
- 模型固定是 deepseek-flash、开思考（由网关定），花费类别 `task`，看图在 `vision`，都记在交办的人名下，计入每日上限。
  看图按上游报的 token 用量计价，没报用量才按每张的底价。

## 保险

都在 `limits.js`。碰到就停，如实告诉没做完；`result.md` 里已有的带上并标明不完整。前六项记进保险记录（`task.*`）。
时间、调用次数和三项 token 里用得最多的一项到 25%、50% 时，各给 agent 插一句：卡在一处就先跳过，把其余的做完；到 75% 时插一句收尾提醒：把已有的写进结果、
写明没做到的，然后结束。每个点一次，一次跨过几个点只说最后那条。收到过收尾提醒的结果标 `hurried`：可能没做完，也可能做完了，所以不算失败，也不说成做完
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

其他代码：`not_configured`（没有沙箱或 agent）、`sandbox_failed`、`bad_ref`、`too_many_files`、`busy`、`empty`、`no_result`、`no_such_page`、`not_allowed`、`failed`。
日志每件一行，只有代码和数字。

## 停下、忘记、回退

- 暂停世界：命令停下，临时目录删掉，任务回到队里，恢复后**从头再做**（花费会再来一次）。服务重启后同样重排一次；残留的临时目录在启动时清掉。
- 忘记来源消息：任务、结果一起删；忘记用到的文件的消息：结果删掉。正在跑的要先停下（与别的后台任务相同）；离线清理也会清掉残留的临时目录。
- 退回没有这项能力的版本：`jobs.json` 照常读入，做完未告知的照常告知，还没做完的记为失败；媒体库里的结果旧版读不了，留到过期。

## 安装

Python 库（pypdfium2、openpyxl、Pillow）由主人另装，步骤见 [docs/OPERATIONS.md](../../../docs/OPERATIONS.md)，版本在 `deploy/authority/task-tools/requirements.lock`。
没装时照常能用，agent 会被告知缺哪些。

测试：`capabilities/media/task.test.js`（`node --run test:media`），用假模型；真沙箱的一项只在装了 bubblewrap 的 Linux 上跑。
