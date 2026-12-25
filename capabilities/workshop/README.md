# 工坊

她在自己的工作区时间里，把一件想做的东西（小程序、网页、整理资料）交给这里；工坊在后台、在沙箱里做，她下次工作区时间开始时由对话执行器收回，
放进她工作区的 `projects/<名字>/`。只做文字和代码，不做图。**尚未部署**：单元、账号、安装步骤还没有定，本文末尾写它需要什么。

## 边界

- 只有她的工作区时间能交活、能收活：动作 `make` 只在那时的工具 `companion_workspace` 里，交之前、收之前都由 Authority 再认一次。没有配置工坊时工具定义与原来逐字节相同。
- 交进来的只有名字、她写的任务说明、她点名的自己工作区里的文件。工坊不知道她是谁，也没有伴侣系统的任何凭据，不能改记忆、不能发消息。
- 做出来的东西和说明都是外部内容：写进工作区时每个文件带 outside 标记，说明里仿冒的中枢标记照现有做法中和；简报里那一段只有名字、位置和固定的话。
- 模型的登录只在沙箱外那个进程手里；模型要读写的文件、要跑的命令都是沙箱里的子进程，看不到登录、环境变量和主机文件。

## 部件

| 文件 | 做什么 |
|---|---|
| `main.mjs`、`config.js` | 服务入口（`--config <绝对路径>`）和两份配置的检查 |
| `server.js`、`client.js` | 私有 Unix 套接字（0600）加自己的 bearer token；`POST /workshop` |
| `service.js`、`harvest.js` | 收活、保险丝、状态落盘、从工作目录取成品 |
| `limits.js` | 全部上限、固定代码、对应的触顶记录名 |
| `executors/` | 执行器：`index.js` 按 `executor.kind` 选；`pi.js` 是第一个，`pi-runner.mjs` 是它每件一个的外层进程 |
| `sandbox.js`、`forward.mjs`、`egress.js` | 沙箱、沙箱里的转发器、出口代理 |

服务动作：`submit {id,name,task,files}`、`list`、`collect {id}`（可重复取；带 `taken:true` 表示已放好，成品随即删除）、`cancel {id}`、`health`。
`cancel` 没有接到她的工具或控制台，供主人在主机上用。重启后“正在做”的一律记 `interrupted`，不自动重跑；没收走的成品留 14 天。日志只有代码和数字。

上限（`limits.js` 的 `WORKSHOP`）：一次一件；单件 30 分钟；每个北京日 10 件；任务 4000 字；输入 10 个文件、共 2 MiB；工作目录 512 MiB、5 万个条目；
成品 100 个文本文件、每个 1 MiB、共 8 MiB。成品里链接、特殊文件、非 UTF-8 的不收并在说明里列名；隐藏名字、`node_modules`、`__pycache__` 不算成品。

## 执行器接口

`run({ task, workDir, signal }) -> { status, note, usage }`。`status` 是 `done` 或固定代码 `quota`（额度用完）、`login`（登录失效）、`timeout`、`unavailable`、`failed`；
`usage` 是 `{ inputTokens, outputTokens }`。`signal` 中止后要尽快停下并收掉自己的子进程。换执行器只加一个文件和 `executors/index.js` 里一行；失败不会自动换别的接口。

`pi` 执行器用 `@earendil-works/pi-coding-agent` 1.12.0 的 SDK，会话只在内存里，不发现扩展、技能、项目设置和上下文文件，不连 MCP，关掉遥测和更新检查。
只有 read、write、edit、bash 四个工具，每次访问都另起一个沙箱子进程。被停止时先给 5 秒，让续期后的登录写回磁盘。

## 沙箱与它做不到的

bubblewrap，与看视频共用 `childCommand`。始终是独立的网络命名空间；系统只读，磁盘上可写的只有这一件的工作目录（`/tmp` 是内存盘，每条命令之后清空），环境变量只有固定几个。

- 每个子进程的上限由 `prlimit` 设：256 个进程或线程（按用户命名空间计，内核 5.14 起才是单个沙箱的数）、每个进程 2 GiB 数据段、单个文件 256 MiB。
- **这些不是总量**：一件东西总共用多少内存、多少进程，只能由服务单元的 `MemoryMax`、`TasksMax` 管（内存盘也算在里面）。没有设就没有总量上限。
- 工作目录的大小每 2 秒看一次，超了才停，瞬间可能略微超过；硬上限要靠单独的文件系统或配额。
- 没有 bubblewrap、`prlimit` 或没装 Pi 的主机上，真执行器拒绝启动；假执行器只在测试里。

出口代理每件一个，只许 CONNECT 443 和 HTTP 80。域名在外层解析，任何一个地址不是公网地址（回环、私网、链路本地、100.64/10、组播、保留、IPv4 映射、隧道等，以及本机所在网段）就拒绝，
并且只连检查过的那个地址。同时 32 个连接，一件总共 1 GiB。不记录网址。`egress.suffixes` 里的域名后缀先做同样的检查，再经 `egress.upstream` 出去；交给上游的是域名，由上游自己解析，
所以这些后缀等于主人信任上游的解析。本机 DNS 若返回 198.18/15 之类的假地址（代理软件的 fake-ip），会被当成保留地址拒绝。

## 配置

服务自己的文件（0600，属于运行它的账号）：

```json
{ "socketPath": "/…/workshop.sock", "tokenFile": "/…/workshop.token", "root": "/…/workshop-data",
  "executor": { "kind": "pi", "modules": "/…/workshop-runtime/node_modules", "agentDir": "/…/agent", "provider": "…", "model": "…", "thinking": "medium", "proxy": { "host": "127.0.0.1", "port": 7890 } },
  "egress": { "upstream": { "host": "127.0.0.1", "port": 7890 }, "suffixes": ["github.com"] } }
```

`executor.proxy` 是外层进程连模型用的，与沙箱的出口无关；`proxy`、`thinking`、`egress` 可以不写。`root` 路径要短：出口套接字在 `root/run/…/` 下，整条路径约 100 字节以内。

对话执行器读自己配置旁边的 `operator/workshop.json`：`{ "socketPath": "…", "tokenFile": "…" }`。没有这个文件就没有工坊。

## 部署需要什么（待定）

- 依赖：Node ≥24、bubblewrap ≥0.8、util-linux 的 `prlimit`、bash；Pi 用发行包 `ops/workshop-runtime/` 里的 `package.json` 和锁文件，`npm ci --ignore-scripts` 单独安装。
- 凭据：一个随机 token（32–256 个 `A-Za-z0-9_-`），服务和对话执行器各能读到；模型的登录放在 `agentDir`，由主人以该账号用 Pi 登录一次，之后自动续期，所以目录要可写。
- 账号：最好用独立账号，这样工坊进程本身也读不到伴侣系统的数据。套接字现在是 0600、所在目录 0700，两个账号之间要能连上得先定目录和组的权限。
- 单元：`KillMode=control-group`，并设 `MemoryMax`、`TasksMax`；要能上网（出口代理和模型请求都在外层）。

## 测试

`node --run test:workshop`。真实沙箱的测试只在有 bubblewrap 的 Linux 上跑，可单独运行：`node --test capabilities/workshop/sandbox.test.js`。
`pi.test.js` 对着本地的假模型跑真的 Pi，要先 `npm --prefix deploy/authority/workshop-runtime ci --ignore-scripts`，没装时跳过；没有 bubblewrap 时用一个不隔离的替身跑同样的命令行。
