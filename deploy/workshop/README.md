# 工坊的部署

给主人照着做。工坊是什么、边界和上限见 [capabilities/workshop/README.md](../../capabilities/workshop/README.md)。
2026-12-27 已上线；真 systemd 下的加固还没有核对过（见“核对加固”）。

工坊是一个系统服务 `companion-workshop.service`，用自己的系统账号 `companion-workshop`，与 companion-deploy 管的那些服务分开：
没装、停了、坏了，她的其他服务照常，只是交不成活（工具回一句“现在用不了”）。companion-deploy 不装它、不查它、也不更新它。

| 文件 | 用途 |
|---|---|
| `companion-workshop` | 安装和日常用的脚本，由主人以 root 运行；`--help` 有全部命令 |
| `companion-workshop.service` | 单元：总量上限和加固，哪些没加、为什么，写在注释里 |
| `companion-workshop.conf` | `systemd-tmpfiles`：开机重建套接字目录 |

| 主机上 | 属主、权限 | 内容 |
|---|---|---|
| `/opt/companion-workshop/` | root，只读给所有人 | `releases/<发行包>/`、`current`、固定版本的 Node、`pi-<锁文件哈希>/`；旧版本不自动删 |
| `/etc/companion-workshop/` | root:companion-workshop 0750 | `service.json`、`token`，各 0600，属于工坊账号，服务运行时不可写 |
| `/var/lib/companion-workshop/` | companion-workshop 0700 | `agent/`（登录）、`data/`（在做的和没收走的） |
| `/run/companion-workshop/` | companion-workshop:companion 2750 | 套接字 0660。setgid 让套接字属于 companion 组，所以两个账号谁也不用进对方的组；进得去还要 token |
| `~companion/…/companion-world-v1/operator/` | companion 0600 | `workshop.json`、`workshop.token`，`connect` 之后才有 |

## 安装

前提：带工坊的发行包已经用 companion-deploy 部署；7890 已放行 `openai.com`（`deploy/home-agent-proxy`）；主机有 `bubblewrap`、`util-linux`、`python3`。

1. Mac 项目根目录。Agent 给出 `<SHA>`、`<RELEASE>` 和两个核对值；它们这样算出来：

   ```sh
   git show <SHA>:deploy/workshop/companion-workshop | shasum -a 256          # 核对值一：脚本
   d=$(mktemp -d) && tar -xzf .build/releases/<RELEASE>.tar.gz -C "$d" \
     && python3 deploy/workshop/companion-workshop digest "$d/<RELEASE>"      # 核对值二：内容（digest）
   ```

2. 装上脚本，比对核对值一：

   ```sh
   git show <SHA>:deploy/workshop/companion-workshop | ssh home-agent 'cat > companion-workshop.new'
   ssh -t home-agent 'sudo install -o root -g root -m 0755 ~/companion-workshop.new /usr/local/sbin/companion-workshop && sha256sum /usr/local/sbin/companion-workshop'
   ```

3. 下载官方 Node（脚本自己不下载，只认写死的 sha256，来自 nodejs.org 的 `SHASUMS256.txt`）：

   ```sh
   ssh home-agent 'curl -fL -x http://127.0.0.1:7890 -o node-v24.22.2-linux-x64.tar.xz https://nodejs.org/dist/v24.22.2/node-v24.22.2-linux-x64.tar.xz'
   ```

4. 先看，再装。`--check` 什么都不改，第一次会列出一串 `absent`，退出码 1，正常：

   ```sh
   ssh -t home-agent 'sudo companion-workshop install --check'
   ssh -t home-agent 'sudo companion-workshop install --node-archive ~/node-v24.22.2-linux-x64.tar.xz'
   ```

   它显示 `Digest`，与核对值二一致才输入 `y`。期望最后有 `sandbox ok, /home hidden` 和 `The workshop runs.`。
   默认 `--provider openai --model gpt-6-luna --thinking high --proxy 127.0.0.1:7890`，要改就加在这条命令上，以后也可以单独再跑一次来改。

## 登录、试做、交给她

```sh
ssh -t home-agent 'sudo companion-workshop login'     # 以工坊账号运行 pi auth login openai --no-browser
ssh -t home-agent 'sudo companion-workshop try'       # 用真模型做一件小东西，做完就丢，不会到她那里；期望 done: files=1 …
ssh -t home-agent 'sudo companion-workshop connect'   # 写好 companion 那一侧；先确认 companion 账号连得上，才写
ssh -t home-agent 'sudo systemctl --user -M companion@ restart companion-conversation.service companion-conversation-wechat.service'
```

- 登录：终端给出一个网址，在自己电脑的浏览器里打开并同意；浏览器最后跳到 `http://127.0.0.1:1455/auth/callback?…`，打不开是正常的，把地址栏里的**完整网址**贴回终端。
  这个版本的 `openai` 只有这一种方式，没有设备码；`openai-codex` 有设备码，但它要连 `chatgpt.com`，7890 没有放行。那个网址含一次性代码，不要发给别人或 Agent。
- 登录只在 `/var/lib/companion-workshop/agent/`，之后自动续期。换账号：再跑一次 `login`。
- `try` 算当天 10 件里的一件；她正好有一件在做时会回 `refused: busy`，等一会儿再试。

## 核对

```sh
ssh -t home-agent 'sudo companion-workshop install --check'     # 全部 ok，退出码 0
ssh home-agent 'systemctl status companion-workshop --no-pager; journalctl -u companion-workshop --since -1h --no-pager | tail -n 30'
ssh home-agent 'id companion-workshop; id companion'            # 工坊账号只有自己的组；companion 不在工坊组里
```

更新工坊后必须跑一次 `sudo companion-workshop try`：请求现在自报 `companion-workshop`，真订阅接不接受这个标识还没验证过。

## 停用、更新、卸载

```sh
# 不再给她用（服务还在）；再加上面那条 restart
ssh -t home-agent 'sudo companion-workshop disconnect'
# 停掉服务，重启机器也不起；重新跑 install 就恢复
ssh -t home-agent 'sudo systemctl disable --now companion-workshop'
# 卸载：默认保留登录、没收走的成品、配置和账号
ssh -t home-agent 'sudo companion-workshop uninstall'
# 连这些一起删，不能恢复，要输入 delete
ssh -t home-agent 'sudo companion-workshop uninstall --delete-data'
```

更新：companion-deploy 部署新发行包之后工坊仍跑旧代码。需要更新时，脚本有改动就重做安装第 2 步，再跑 `sudo companion-workshop install`，核对 digest。
正在做的那一件会中断。新版本不健康时自动换回上一版（代码、单元、配置）；没有上一版时服务停着。要主动退回旧版：
`sudo companion-workshop install --release /home/companion/src/companion/<旧发行包>`。登录和 token 不变。

换 token：`sudo mv /etc/companion-workshop/token /root/`，再依次 `install`、`connect`、restart。

## 出错怎么看

日志只有代码和数字，没有任务、名字、网址或登录。每件一行：`workshop: <代码> ms=… files=… in=… out=…`。

| 看到 | 是什么 |
|---|---|
| `not the official archive` | Node 下载不完整或不对，重下 |
| `npm`／`systemd-run` failed | 包没取全：看 7890 是否通，再跑一次 `install` |
| `the sandbox does not work` | 单元的限制下 bubblewrap 起不来。单独跑 `sudo companion-workshop probe`；`journalctl -k --since -5min` 里找 `apparmor`、`bwrap` |
| `could not start (WORKSHOP_…)` | `CONFIG` 配置或权限；`SANDBOX_REQUIRED` 缺 bubblewrap／prlimit；`RUNTIME_MISSING` 缺 Pi；`SOCKET_DIRECTORY` `/run` 目录权限不对，跑 `install` |
| `quota` | 订阅额度用完，等 |
| `login` | 登录失效或模型名不对，重新 `login` |
| `unavailable` | 连不上模型，看 7890 |
| `timeout`、`too_big` | 到了 30 分钟（含模型思考的时间；常碰到就把 `--thinking` 调低），或工作目录超过 1 GiB |
| `the local proxy does not lead to …` | 7890 没放行 `openai.com` |

## 核对加固

单元的内容、权限、重复执行、`--check`、换回和卸载有离线测试（`node --run test:deploy`）。真 systemd 上要核对的：

```sh
# 不需要 root，在 Linux 开发账号的 checkout 里：只套用 seccomp、内存、进程数等用户级能生效的几项，期望 sandbox ok（/home 会是 visible，正常）
python3 deploy/workshop/companion-workshop probe --user --node "$(command -v node)"
# 静态检查。没安装的主机上 verify 会说找不到 ExecStart 的程序，别的提示才要看
systemd-analyze verify deploy/workshop/companion-workshop.service
systemd-analyze security --offline=true deploy/workshop/companion-workshop.service
```

其余几项（`ProtectSystem`、`ProtectHome`、`InaccessiblePaths`、`PrivateTmp`、`PrivateDevices`、`ProtectControlGroups`、`ProtectKernelModules`、`CapabilityBoundingSet`）
用户级管理器不生效或会悄悄跳过，要 root：`sudo companion-workshop probe` 用单元里的全部限制跑一次沙箱，`install` 在切换之前也会自动跑它，不通过就不切换。
