# 微信驱动

给构建镜像的 Agent 和上线、维护容器的主人。

## 微信驱动：构建、首次登录、日常、回退

容器定义、隔离和风险见 [deploy/wechat/README.md](../deploy/wechat/README.md)。微信 2026-12-12 起在生产上运行；换镜像和回退的命令
是否在生产上跑过，以部署记录为准。项目名 `companion-world-wechat`、容器名
`companion-wechat-driver`，与 QQ 的 NapCat 完全分开：只按这两个名字操作，不 pull、不在主机上 build、不用任何 prune，不碰 NapCat。

### 首次上线前 Agent 做的（无 sudo，不碰生产）

1. 真机校准在 PoC 上通过（[deploy/wechat/calibration/README.md](../deploy/wechat/calibration/README.md)），带本节的版本已按 [RELEASE.md](RELEASE.md)“发布与回退”部署（含 staging）。
2. 在 home-agent-dev 上按该提交构建镜像：`git archive <SHA> deploy/wechat capabilities/wechat/screen` 解到 agent 的目录，放入微信 deb，
   `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock sh deploy/wechat/build-image.sh <UID> <GID>`（`<UID>`/`<GID>` 是 companion 的，`id -u companion`、`id -g companion` 不需要 sudo）。
3. 交给主人这些值：`<IMAGE>`、`<TAR>`（`/home/agent/wechat-image/…tar`）、`<TAR_SHA256>`、`<IMAGE_ID>`，以及在 Mac 上该提交处算出的
   `<COMPOSE_SHA256>`：`node deploy/wechat/prepare.mjs --expected-sha256 <UID> <GID>`。
4. 停掉 PoC 容器（同一个微信号只能一个桌面端在线，生产登录会把 PoC 踢下线）：home-agent-dev 上 rootless 的 `docker compose -f ~/wechat-poc/src/compose.yaml stop`。PoC 的数据留到主人决定删。

### 主人首次上线（一次给全，按顺序在 Mac 终端执行；每条都会问 sudo 密码）

```sh
# 1. 运行目录（以 companion 身份；不启动任何东西）
ssh -t home-agent "sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/deploy/wechat/prepare.mjs'"
# 2. 桥和第二执行器的配置、wechat 凭据（以 companion 身份）
ssh -t home-agent "sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/prepare-wechat.mjs'"
# 3. 核对 tar 的 sha256 后载入镜像，再看镜像 id
ssh -t home-agent 'echo "<TAR_SHA256>  <TAR>" | sudo sha256sum -c - && sudo docker load -i <TAR> && sudo docker image inspect --format "{{.Id}}" <IMAGE>'
# 4. 核对 compose.yaml 的 sha256 后起容器（不一致就不执行）
ssh -t home-agent 'C=/home/companion/.local/share/companion-world-v1/wechat-runtime/compose.yaml; echo "<COMPOSE_SHA256>  $C" | sudo sha256sum -c - && sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" up -d'
# 5. 容器状态、网络隔离、socket
ssh -t home-agent 'sudo docker ps --filter name=^companion-wechat-driver$ --format "{{.Names}} {{.Status}} {{.Ports}}"; sudo docker exec companion-wechat-driver wx-netcheck; sudo ls -l /home/companion/.local/share/companion-world-v1/wechat-runtime/socket'
# 6. 重启 companion 服务，让 Authority 读到 wechat 凭据、桥读到配置
ssh -t home-agent 'sudo companion-deploy start'
# 7. 扫码登录（Mac 项目根；保持运行，扫完 Ctrl-C）
node deploy/wechat/open-login.mjs
# 8. 控制台：暂停世界 → 渠道页“微信主人备注码”填 Z01 → 恢复世界
node deploy/authority/open-world.mjs
```

| 步 | 期望输出 | 失败时 |
|---|---|---|
| 1 | 一行 JSON：`"prepared":true`、`"image":"<IMAGE>"`，`"composeSha256"` 等于 `<COMPOSE_SHA256>` | `WeChat driver preparation refused (<码>)`：什么都没启动，不要删目录，把码发给 Agent。哈希不等：停，告诉 Agent（uid/gid 或版本不对） |
| 2 | `{"prepared":true,"existingWorldPreserved":true,"wechatConfigured":false}` | `WeChat infrastructure preparation failed; no world reset.`：停，告诉 Agent |
| 3 | `<TAR>: OK`、`Loaded image: <IMAGE>`、一行 `sha256:…` 等于 `<IMAGE_ID>` | `FAILED`：不会载入，停，Agent 重新构建。只有 id 不同：rootful 的镜像存储可能另算 id（deploy/wechat/README.md），tar 已 OK 可继续，并告诉 Agent |
| 4 | `…/compose.yaml: OK`，然后 `Container companion-wechat-driver Started` | `FAILED`：compose.yaml 被改过，**不要起容器**，告诉 Agent。compose 报错：把报错发给 Agent（里面没有密钥） |
| 5 | `companion-wechat-driver Up … 127.0.0.1:6080->6080/tcp`；10 行 `closed` 和 `NETCHECK PASSED`；`srw------- 1 companion companion … driver.sock` | 状态 `Restarting`：`ssh -t home-agent 'sudo docker logs --tail 30 companion-wechat-driver'`（只有入口和驱动的元数据行），发给 Agent。`NETCHECK FAILED`：先停容器（见下文“日常”），告诉 Agent |
| 6 | 健康检查通过（同“发布与回退”第 2 步） | 自动回退时按“发布与回退”第 3 步诊断 |
| 7 | 终端打印一次性密码（8 位）、浏览器打开登录页；在 noVNC 输入密码，用小号手机扫码并确认；然后在客户端里：关闭全部消息通知、发送键设为 Enter、浅色主题、主窗口最大化、关闭自动更新提示；Ctrl-C 后打印 `Login window closed; the password is void.` | `LOGIN_WINDOW_NOT_OPENED`：容器没在跑，回第 5 步。`PORT_6080_OCCUPIED`：本机 6080 被占（常见是 PoC 的隧道），关掉再试。Ctrl-C 后关闭失败：照提示手动执行 `wx-vnc stop` |
| 8 | 渠道页显示已配置、已连接、已登录 | 恢复被拒：按页面提示；绑定被拒：世界没暂停 |

之后 Agent 只读核对（无 sudo）：`ssh home-agent 'journalctl _UID=$(id -u companion) --since -15min --no-pager | grep -i wechat | tail -n 20'`，
`ssh home-agent "ss -Hltn | grep ':6080 '"`（只应是 127.0.0.1）。第一轮真机实测（主人在微信和 QQ 各发一句、连发 5 条、断网 1 分钟）按上线计划进行，测试消息按 AGENTS.md 先获批准。

### 日常

```sh
C=/home/companion/.local/share/companion-world-v1/wechat-runtime/compose.yaml   # 以下都在 ssh -t home-agent '…' 里执行，先核对哈希
echo "<COMPOSE_SHA256>  $C" | sudo sha256sum -c - && sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" restart   # 重启（微信会重启，可能要重扫）
echo "<COMPOSE_SHA256>  $C" | sudo sha256sum -c - && sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" stop      # 停
sudo docker logs --tail 50 companion-wechat-driver                                                                                          # 只有元数据
```

- 掉线（控制台渠道页显示未登录）：`node deploy/wechat/open-login.mjs` 重扫。只在控制台看状态，不推送提醒。
- 微信或驱动崩溃：容器自己退出，`restart: unless-stopped` 拉起；主机重启后 Docker 自动拉起。
- `<COMPOSE_SHA256>` 随版本和 companion 的 uid/gid 定，不变就一直用同一个；忘了可在 Mac 上该版本处 `node deploy/wechat/prepare.mjs --expected-sha256 <UID> <GID>` 重算。

### 换镜像（驱动或 Dockerfile 有改动的版本）

新版本的 `deploy/wechat/prepare.mjs` 里 `IMAGE` 换了标签。版本按“发布与回退”部署后：Agent 照首次上线前第 2、3 步给出新值；主人做第 3 步（载入新镜像），然后
以 companion 身份 `…/deploy/wechat/prepare.mjs --upgrade`（期望 `"upgraded":true`，`composeSha256` 等于新的期望值；只改 compose.yaml 和标记，不动密钥和数据），
再做第 4 步（容器按新镜像重建，微信会重启，可能要重扫，扫码用第 7 步）。

### 回退

- 只回退 release（`sudo companion-deploy rollback`）不动容器：驱动接口没变，旧桥照常用它。回退到没有微信单元的版本时，桥随单元快照删除，驱动空转；要停就用上面的 `stop`。
- 镜像也要回到旧的：回退 release 后以 companion 身份运行回退后版本的 `deploy/wechat/prepare.mjs --upgrade`（写回旧 `IMAGE`；旧镜像还在，因为从不 prune），
  Agent 按旧版本算出 `<COMPOSE_SHA256>`，主人做第 4 步。
- 整个撤掉：核对哈希后 `sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" down`（删容器和项目网络；`wechat-runtime/` 里的登录数据、密钥都留着）。
  删除登录数据或密钥要主人另外决定；PoC 的数据同理。
