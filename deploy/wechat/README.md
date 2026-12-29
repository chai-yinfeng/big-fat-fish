# 生产主机微信驱动容器

和 QQ 的 NapCat 容器同一套做法（[deploy/qq/README.md](../qq/README.md)）：`prepare.mjs` 以 companion 身份生成运行目录，主人用 sudo 起容器，
`open-login.mjs` 在 Mac 上开登录窗口。不同的是镜像：微信驱动镜像由 agent 在开发账号下构建、`docker save` 成文件，主人核对后 `sudo docker load`，
主机上**从不 pull、从不 build**（compose 里 `pull_policy: never`）。主人首次上线的完整命令按顺序在
[docs/WECHAT_DRIVER.md](../../docs/WECHAT_DRIVER.md)“微信驱动：构建、首次登录、日常、回退”。
生产上跑的是 `companion-wechat-driver:0.5.0-wechat4.1.13.29`（2026-12-29T03:32Z 上线）；`prepare.mjs` 的 `IMAGE` 已是 0.6.0（多了点开对方的图片），未构建、未上线。

| 文件 | 作用 |
|---|---|
| `prepare.mjs` | 生成 `wechat-runtime/`；`--upgrade` 换镜像标签；`--expected-sha256 <uid> <gid>` 在任何机器上算出 compose.yaml 应有的 sha256。随发行包 |
| `Dockerfile`、`entrypoint.sh`、`wx-vnc`、`wx-netcheck`、`wxscreen.json` | 驱动镜像：官方 Linux 微信（固定 sha256 的 deb）+ Xvfb/openbox + wxscreen 与本地 OCR（`requirements.lock` 逐个校验）+ 只在需要时启动的 x11vnc/noVNC |
| `build-image.sh` | agent 在 home-agent-dev 的 rootless daemon 下构建并 `docker save`，打印 tar 的 sha256 和镜像 id |
| `open-login.mjs` | 主人在 Mac 上开、关登录窗口（`--print` 只打印命令） |
| `capture.mjs`、`capture.py` | 主人在 Mac 上从正在跑的容器只读地取自己那段聊天的截图，供离线校准（见“真机截图”）；不随发行包 |
| `file-probe.mjs`、`file_probe.py` | 主人在 Mac 上试真微信怎么接收粘贴的文件（见“试发文件”）；会动屏幕；不随发行包 |
| `picture-probe.mjs`、`picture_probe.py` | 主人在 Mac 上试怎么从真微信拿到原图（见“试拿原图”）；会动屏幕，用 `file_probe.py` 的停驱动和恢复；不随发行包 |
| `vendor/SHA256SUMS` | 微信 deb 的固定 sha256；deb 本身（232 MB）不进 Git |
| `calibration/` | 只用于单独的 PoC 容器上的真机校准，见其 README |

## 运行目录（prepare.mjs）

以 companion 身份运行（`~/.local/share/companion-world-v1/wechat-runtime/`，目录 0700、文件 0600）：

- `compose.yaml`：项目名 `companion-world-wechat`、容器名 `companion-wechat-driver`（与 QQ 的 `companion-world-qq` 分开），镜像 `prepare.mjs` 里的 `IMAGE`，
  `user` 为 companion 的 uid:gid，`cap_drop: ALL`、`no-new-privileges`，只发布 `127.0.0.1:6080`（登录窗口），`restart: unless-stopped`。
- `private/wxscreen.hmac`：32 字节随机数，驱动给尾巴和发送记录做 HMAC 用；只读挂进容器，不打印，不轮换（忘记时驱动里的 HMAC 指纹保留，主人已定）。
- `data/home`：微信的登录数据和聊天库（容器里的 `/home/wx`）；`data/state`：驱动的状态（seq、尾巴 HMAC、发送记录的长度和 HMAC）。
- `socket/`：驱动的 socket 目录；容器在里面建 `driver.sock`（0600）。`ops/prepare-wechat.mjs` 把桥指向 `wechat-runtime/socket/driver.sock`。
- `prepared.json`：标记，最后写。

再次运行只确认（不换密钥、不重写 compose）。目录不完整、属主不对、文件是链接或权限放宽、compose.yaml 与本脚本渲染的不一致（有人改过）都会拒绝，
不自动修复或删除。`IMAGE` 换了以后，旧目录会被拒绝，须加 `--upgrade`：只重写 `compose.yaml` 和 `prepared.json`，密钥和数据不动。
两个准备脚本谁先谁后都行（`ops/prepare-wechat.mjs` 可能先建了 `socket/`）。

## 隔离：谁以什么身份能读写什么

| 谁 | 身份 | 能读写 | 读不到 |
|---|---|---|---|
| 驱动容器（微信客户端 + wxscreen） | companion 的 uid/gid，无 capability，非 privileged | 只有四个挂载：`data/home`、`data/state`、`socket/`（读写），`private/wxscreen.hmac`（只读）；容器里的 tmpfs | `compose.yaml`、`prepared.json`、世界数据、各种令牌、Authority 和其他服务的 socket；主机回环上的端口（`wx-netcheck` 实测） |
| 桥 `companion-wechat.service` | companion | 经 `socket/driver.sock` 调驱动的接口（DRIVER-API.md） | 微信数据卷（不挂、不读） |
| agent 账号 | agent | 自己在 home-agent-dev 上构建的镜像和 tar | companion 的 0700 家目录（socket、密钥、compose、数据都在里面）；rootful daemon（不在 docker 组） |
| 主人 | blackmagic + sudo | 载入镜像、起停容器、开关登录窗口 | — |
| 模型 | — | 只有本回合输入里的 OCR 文字（带“可能识别错”标注） | socket、HMAC、VNC 密码、微信数据 |

驱动看得到它的屏幕，包括会话列表里所有人的预览：这是读屏方案固有的；它只读带 `Z\d{2}` 备注码的会话，其他人不读、不报。
0.4.0 起驱动还只读地打开 `data/home` 里微信存收到文件的 `msg/file/` 目录（取对方发来的文件），不读同在那里的聊天库（`db_storage`）。
镜像里没有浏览器；`/usr/bin/xdg-open` 是 `deploy/wechat/xdg-open`：微信要打开网页时只把那一个 http/https 网址写进 tmpfs 里的 `/run/wx/links`（0700），
别的（文件、其他协议）丢弃，不联网、不启动任何程序，网址由驱动取走即删。
容器只出公网（微信要联网），走 Docker 默认的项目网络；首次启动后用 `wx-netcheck` 确认连不到主机的 3001/3082/4173/6099/7890。

## 登录窗口

平时 x11vnc/noVNC 不运行，`127.0.0.1:6080` 上 docker-proxy 在听但连上即断。`node deploy/wechat/open-login.mjs` 做四件事：
`ssh -t <主机> 'sudo docker exec companion-wechat-driver wx-vnc start'`（容器生成一次性 VNC 密码，**8 位**：VNC 协议只用前 8 个字符，所以就生成 8 位；
密码只打印在主人这个终端，x11vnc 读完即删文件，只留在它的内存里）→ SSH 隧道 `127.0.0.1:6080` → 浏览器打开 `http://127.0.0.1:6080/vnc.html`
（URL 不带密码，在 noVNC 里输入）→ Ctrl-C 时关隧道并 `wx-vnc stop`（杀掉 x11vnc 和 websockify，密码作废）。微信不重启。
`--print` 只打印这四条命令。开着的这段时间，主机上任何本地账号都能连到 127.0.0.1:6080，挡住它们的只有这个一次性密码；所以扫完立刻关。

## 真机截图（主人，只读）

校准语音、链接、小程序、文件、图片、引用这些气泡要用真机画面。主人在 Mac 的项目根运行：

```sh
node deploy/wechat/capture.mjs Z01        # 主人在她微信里的备注码；后面可加秒数 20–900，默认 600
```

问完 sudo 密码、出现 `Send now` 后，用自己的微信给小号一条一条地发。每存下一张打印一行 `N kept at 时:分:秒`（只有序号和时间），看到新的一行就可以发下一条（驱动打开会话读消息时才有画面）；
同一画面只存一次，10 分钟里最后发的也存得下。发完按 Ctrl-C 提前结束，照样打印存了几张、丢了几张和原因、删除命令，已收到的都保留。中途出错（容器里报错、断线、Mac 上写不进文件）时，只要存过一张也照样打印这些，并注明错误，退出码为 1。它只有一个远程动作：
`ssh -t` 里的 `sudo docker exec -i companion-wechat-driver`，把 `capture.py` 作为参数交给容器里的 Python。密码只经终端给 sudo，脚本碰不到。

- **只读**：读帧缓冲、问 X 有哪些窗口，此外什么都不做：不点击、不按键、不写文件、不碰驱动和微信进程。多占一份 OCR 的内存和 CPU，优先级调低；
  标准输入只用来发现这边已经断开：Ctrl-C 或断线后容器里的进程在下一次看屏幕时自己退出，万一没发现，最晚也在设定秒数加 60 秒时退出。
- **只有主人那段聊天离开容器**：标题按原尺寸和放大一倍各读一次，两次都以 0.9 以上的置信度读出这个备注码、不是群；标题没变时同一幅聊天画面连续停了 0.8 秒，或标题在这一帧前后各 0.8 秒没变（刚打开或正要离开时，标题和聊天内容可能不同步，这样的画面停不了这么久）；整屏只有一个微信窗口、已登录、没有弹窗；
  聊天区左边缘是干净的底色。任何一条不满足，这一帧就在容器里丢掉，宁可漏采。离开的只有聊天区：会话列表、标题、输入框都裁掉，Mac 这边再核对一次尺寸。
- **存在哪**：`.data/wechat-capture/<时间>/frame-NNN.png`（Git 忽略；目录 0700、文件 0600）。画面里会带上测试之前的几条聊天。结束时打印存了几张、丢了几张和原因、删除命令；校准完就删，
  不进 `notes/`、提交或任何外部服务；agent 只在主人说可以看时看。
- 用的是容器里已有的 wxscreen 模块，2026-12-12 的镜像就够。

## 试发文件（主人，会动屏幕）

驱动按 2026-12-28 用它取回的画面发文件（[screen/README.md](../../capabilities/wechat/screen/README.md)“发文件”）。微信换版本或要看别的情况时，用它在主人自己的私聊里再试，把画面取回来。在 Mac 的项目根运行：

```sh
node deploy/wechat/file-probe.mjs Z01                     # 两个小文件，只粘贴，不发送
node deploy/wechat/file-probe.mjs Z01 --send --file txt   # 只这一个文件，按一次回车；要写明文件
node deploy/wechat/file-probe.mjs Z01 --clean             # 上次中断后收拾：关弹窗、清输入框、回停车会话
```

文件是 `file-test.txt`（一行英文）和 `文件测试.xlsx`（两个格子），以 `text/uri-list` 放上剪贴板：真机只认这种，`x-special/gnome-copied-files` 试过无效。
每一步打印一行；画面存在 `.data/wechat-capture/<时间>-file/`（权限、删除和“真机截图”一样）。

- **和驱动互斥**：驱动没有暂停的开关，所以每一轮先等它空闲，再用 SIGSTOP 停住它的进程，做完用 SIGCONT 放行。空闲的条件停住之后再核对一遍：
  停车会话开着、没有正在发的、没有扣住的消息、没有未读角标、它启动的 xdotool 都已结束；登录窗口（x11vnc）开着也不做。等 90 秒还不空闲就什么都不碰。
  一轮的步骤最多 45 秒，加收拾最多 80 秒；另有一个看守进程，脚本死了就立刻放行驱动，超过 80 秒就先杀脚本再放行，两边不会同时动鼠标。
  桥等驱动 120 秒，所以这期间她要发的话只是晚到。同时只能跑一个（锁 `/run/wx` 目录，不建文件）。
- **只在那一个私聊里**：按备注码搜索打开（驱动自己的做法），标题原尺寸和放大一倍各读一次都以 0.9 以上读出这个码、不是群，才粘贴；按回车前再核对一次。输入框里原来有东西就停。
- **每轮结束都恢复**，不管成败：关掉粘贴后冒出来的窗口，清空输入框并和粘贴前逐像素比，回停车会话，删掉测试文件（在 tmpfs `/run/wx` 下自己的目录里），清剪贴板。
  没恢复成会明说 `SCREEN NOT RESTORED`，不再做下一轮；这时跑 `--clean`，还不行就开登录窗口看。
- **离开容器的画面**只有会话列表右边那一块（聊天区和输入框，不含标题），以及粘贴后新冒出来的窗口。
- 真的发送之后，驱动会把那个文件气泡当成有人在手机上发的（`self_sent_elsewhere`），她会知道有一条不是她发的消息。没有角标时停住的那几十秒里对方来的消息，要等下一条来才会被读到，所以测试时别给她发消息。

## 试拿原图（主人，会动屏幕）

2026-12-29 在真机上跑过：第 1 条路走通（驱动 0.6.0 照它做），右键没认出菜单，不再走。驱动 0.6.0 上线之前她看到的图是聊天窗口里缩略图的截屏。这个脚本在主人自己的私聊里，对主人最近发的那张图试三条路。先从手机发一张图（勾“原图”，记下它的像素尺寸），等她回完、再过一分钟，在 Mac 的项目根运行：

```sh
node deploy/wechat/picture-probe.mjs Z01                               # 第一轮左键点开，第二轮只看右键菜单
node deploy/wechat/picture-probe.mjs Z01 --click-copy 3:0123456789ab   # 只右键，点菜单里这一行；行号和代码照上一次的输出
node deploy/wechat/picture-probe.mjs Z01 --clean                       # 上次中断后收拾：关看图窗口、回停车会话
```

1. **看图窗口**：左键点图一次；是不是独立窗口、标题、尺寸、多久稳定；在里面按 Ctrl+C，看剪贴板有哪些 target、图片的格式和像素；再依次试 Esc、Ctrl+W、Alt+F4 哪个关得掉。
2. **新文件**：点开前后，`/home/wx` 和 `/tmp` 里多了哪些普通图片格式的文件，只说目录形状、大小、格式、像素，不说文件名。不进 `db_storage`，不打开 `.dat`。
3. **右键菜单**：只把菜单截下来，每行字给一个行号和代码（字的墨迹的哈希），按 Esc 关掉。看过菜单图、确定“复制”是第几行，才用 `--click-copy` 点它；代码对不上就不点。

驱动互斥、只在那一个私聊、每轮恢复、看守进程，都和“试发文件”一样；两轮各最多停驱动 80 秒，中间隔 10 秒。从不粘贴、打字、按回车。标题、图片、菜单、最前面的窗口有一样认不准就停下恢复；剪贴板原来的文字放回去。
画面和 `report.txt`（终端上那些行）在 `.data/wechat-capture/<时间>-picture-*/`，权限和删除同“真机截图”；画面里有聊天和那张图。

## 镜像：构建、核对、载入

`IMAGE` 的标签是驱动版本加微信版本。进镜像的内容（`Dockerfile` 和它复制的文件、`capabilities/wechat/screen`，不算测试和说明）变了，`prepare.test.mjs` 就会失败，直到三处版本
（`screen/config.py` `VERSION`、`driver-client.js` `DRIVER_VERSION`、`IMAGE`）和 `IMAGE_CONTENT_SHA256` 一起更新。标签变了只影响下一次 `--upgrade`：部署这样的发行包不动运行中的容器和它的 `compose.yaml`。

agent 在 home-agent-dev 的 rootless daemon 下，从要发布的那个提交的 `git archive` 构建（`build-image.sh <companion uid> <companion gid>`），
得到 `~/wechat-image/<镜像名>.tar`（agent 家目录，0600）、tar 的 sha256 和镜像 id。主人 `echo "<sha256>  <tar>" | sudo sha256sum -c - && sudo docker load -i <tar>`。

这个 sha256 **证明**：主人载入的文件就是 agent 报出 sha256 时的那个文件，中间没被换过或改过。它**不证明**：这个镜像是从 main 上那个提交原样构建的
（构建不可复现：apt 包、基础镜像会变；agent 可以构建任何东西再报它的哈希）。对镜像内容的信任与对 agent 交给 companion-deploy 的发布包一样，靠的是
agent 只按仓库里的 Dockerfile 构建、主人可审 diff。载入后再比对镜像 id 可以多一层核对；rootful daemon 若用 containerd 镜像存储，id 可能与
rootless 下不同【未验证】，不同时以 tar 的 sha256 为准并记下。

构建时的网络：apt 走 tuna（镜像里写死的源），pip 走 tuna PyPI 镜像，home-agent 上通常直连即可。需要代理时按 PoC 的做法临时给 rootless daemon
配（[deploy/home-agent-proxy/README.md](../home-agent-proxy/README.md)，代理 `http://127.0.0.1:7890`），构建完撤掉；代理地址不写进 Dockerfile、compose 或镜像。
微信 deb：从 PoC 目录拷（`~/wechat-poc/src/vendor/`）或按 PoC README 从腾讯 CDN 直连下载，`vendor/SHA256SUMS` 校验不过就停（腾讯换版时 URL 不变、内容会变）。

## 风险（如实）

- **companion 的进程能改之后由 root 执行的文件**：`compose.yaml` 在 companion 的目录里、属 companion，执行器（以 companion 运行、无文件系统隔离）
  理论上能改它，主人下次 `sudo docker compose up` 就会按改过的内容（比如加 `privileged`）起容器。QQ 的 `qq-runtime/compose.yaml` 一样存在这个问题。
  防护（不改结构）：主人每次 `up` 之前先 `sha256sum -c` 核对 compose.yaml 与仓库确定性渲染出的值（`prepare.mjs --expected-sha256 <uid> <gid>`），不一致就不执行；
  命令里固定 `--env-file /dev/null -p companion-world-wechat -f <绝对路径>`，同目录下的 `.env`、`compose.override.yaml` 都不会被读。
- 镜像出自 agent 构建（见上）。
- 登录窗口开着时，本机其他账号能连 6080，只有一次性密码挡着。
- 容器日志（`json-file`，3×1 MB，只有 root 能 `docker logs`）只有入口脚本的行和 wxscreen 白名单日志（状态、类型、长度、HMAC、置信度），没有正文；微信自己的输出只在容器 tmpfs。
- 微信数据卷里是平台侧的聊天库（同 QQ，`outside-control`），忘记覆盖不到。

## 不要做

- 不 `pull`、不在主机上 `build`、不用任何 `prune`，只按项目名 `companion-world-wechat` 和容器名 `companion-wechat-driver` 操作；不碰 NapCat 的容器和镜像。
- 不给容器挂 Docker socket、整个 `wechat-runtime/`、HOME 或世界数据。
- 不把 VNC 密码、HMAC 密钥、登录页截图贴进会话或写进文件。
