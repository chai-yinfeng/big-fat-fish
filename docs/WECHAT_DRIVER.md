# 微信驱动

给构建镜像的 Agent 和上线、维护容器的主人。

## 微信驱动：构建、首次登录、日常、回退

容器定义、隔离和风险见 [deploy/wechat/README.md](../deploy/wechat/README.md)。微信 2026-12-12 起在生产上运行，
首次上线和换镜像已做过；镜像回退还没在生产上做过。项目名 `companion-world-wechat`、容器名
`companion-wechat-driver`，与 QQ 的 NapCat 完全分开：只按这两个名字操作，不 pull、不在主机上 build、不用任何 prune，不碰 NapCat。

### 上线或换镜像前 Agent 做的（无 sudo，不碰生产）

1. 带这个镜像标签的版本已按 [RELEASE.md](RELEASE.md)“发布与回退”部署（含 staging）。
2. 在 home-agent-dev 上按该提交构建镜像：`git archive <SHA> deploy/wechat capabilities/wechat/screen` 解到 agent 的目录，放入微信 deb，
   `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock sh deploy/wechat/build-image.sh <UID> <GID>`（`<UID>`/`<GID>` 是 companion 的，`id -u companion`、`id -g companion` 不需要 sudo）。
3. 交给主人这些值：`<IMAGE>`、`<TAR>`（`/home/agent/wechat-image/…tar`）、`<TAR_SHA256>`、`<IMAGE_ID>`，以及在 Mac 上该提交处算出的
   `<COMPOSE_SHA256>`：`node deploy/wechat/prepare.mjs --expected-sha256 <UID> <GID>`。
4. PoC 容器必须停着（同一个微信号只能一个桌面端在线）：home-agent-dev 上 rootless 的 `docker compose -f ~/wechat-poc/src/compose.yaml stop`。PoC 的数据留到主人决定删。

### 主人上线（全新的运行目录；一次给全，按顺序在 Mac 终端执行；每条都会问 sudo 密码）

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
`ssh home-agent "ss -Hltn | grep ':6080 '"`（只应是 127.0.0.1）。测试消息按 AGENTS.md 先获批准。

### 日常

```sh
C=/home/companion/.local/share/companion-world-v1/wechat-runtime/compose.yaml   # 以下都在 ssh -t home-agent '…' 里执行，先核对哈希
echo "<COMPOSE_SHA256>  $C" | sudo sha256sum -c - && sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" restart   # 重启（微信会重启，可能要重扫）
echo "<COMPOSE_SHA256>  $C" | sudo sha256sum -c - && sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" stop      # 停
sudo docker logs --tail 50 companion-wechat-driver                                                                                          # 只有元数据
```

- 掉线（控制台渠道页显示未登录）：`node deploy/wechat/open-login.mjs` 重扫。只在控制台看状态，不推送提醒。
- 微信或驱动崩溃：容器自己退出，`restart: unless-stopped` 拉起；主机重启后 Docker 自动拉起。
- `<COMPOSE_SHA256>` 由主机上那份 `compose.yaml` 用的镜像标签和 companion 的 uid/gid 定，**不随发行包变**：部署了标签更新的版本而没有换镜像时，仍用原来那个值。
  忘了就在 Mac 上 `IMAGE` 还是那个标签的提交处 `node deploy/wechat/prepare.mjs --expected-sha256 <UID> <GID>` 重算；在新标签处算出来的值对不上，命令会在核对哈希时停下，不动容器。
  现在在跑的是 0.5.0（`companion-wechat-driver:0.5.0-wechat4.1.13.29`，提交 80e26f0，compose sha256 `b68a4b772ecb8cc22e3af6f7ccdb6e508db753abf8f13a229211633553a1da9f`，2026-12-29T03:32Z 换上，容器断网检查通过）；
  回退用的上一版是 0.4.1（`companion-wechat-driver:0.4.1-wechat4.1.13.29`，提交 a6b1f9a，compose sha256 `b58918161255b7754435a96aaa68d092f339e4792b4afdf3300f0d3d47c06aa3`）。
  0.6.0（点开对方的图片）代码已写好，`IMAGE` 已是它的标签，但**镜像还没构建、没上线**；换上之前她看到的是缩略图，其他照旧。
- 没换镜像时不带 `--upgrade` 运行新版本的 `prepare.mjs` 会报 `EXISTING_RUNTIME_VERSION_MISMATCH`，什么都不改，属正常。
- 渠道页显示正在跑的驱动版本和本版本期望的版本，不一致就是镜像还没换。
- 校准用的真机截图：`node deploy/wechat/capture.mjs <备注码>`（只读，见 [deploy/wechat/README.md](../deploy/wechat/README.md)“真机截图”）。

### 换镜像（驱动或 Dockerfile 有改动的版本）

**小号的手机要在手边才能做**：容器会重建、微信会重启，PoC 上两次启动都停在扫码页；没有手机就登录不回去。手机不在就先不换，旧驱动和新桥照常配合，只是新驱动的功能不生效。
取链接网址还要求微信设置里“使用系统默认浏览器打开第三方网页”是打开的（2026-12-25 主人已打开）；0.4.0 在真机上（2026-12-26）重发过的 PDF 读不到（只看了 mtime），链接网址从来拿不到（右键菜单的字读不准，一次也没点过）。0.4.1 改了这两处，换上后主人在真机上确认语音、PDF、视频站卡片、公众号文章都通。以后换完镜像先各发一个：以前发过的 PDF、视频站链接、公众号文章，再发一句文字，看后面的消息还读得到。
0.5.0 起再加一项：请她做一个小文件发过来，看文件到了、她没有重发，之后的文字照常（0.5.0 换上后主人还没验收，接近 8 MiB 的文件和重发的文件也没有）。渠道页的版本是 0.5.0 起她才会说能发文件（桥在驱动断开重连时重新问一次）。
换上 0.6.0 后再加一项：从手机发一张勾了“原图”的大图，看她说得出细节，再发一句文字看照常收到；日志里那张图应是 `"evt":"picture","status":"copied"`，没有 `picture_left`。

新版本的 `deploy/wechat/prepare.mjs` 里 `IMAGE` 换了标签。版本按“发布与回退”部署后：Agent 照“上线或换镜像前 Agent 做的”第 2、3 步给出新值；主人做第 3 步（载入新镜像），然后
以 companion 身份 `…/deploy/wechat/prepare.mjs --upgrade`（期望 `"upgraded":true`，`composeSha256` 等于新的期望值；只改 compose.yaml 和标记，不动密钥和数据），
再做第 4 步（容器按新镜像重建），用第 7 步扫码登录，最后看渠道页的驱动版本是否一致。

### 回退

- 只回退 release（`sudo companion-deploy rollback`）不动容器：驱动接口只增不改，旧桥照常用它。回退到没有微信单元的版本时，桥随单元快照删除，驱动空转；要停就用上面的 `stop`。
- 回退到不认识 `wechat-data/dispatch.night.json`（夜里消息的附带内容）的版本后，旧桥不读、不清理它，忘记也够不着它；再升级时，过了 36 小时的在桥启动时删掉。
- 镜像也要回到旧的（同样重启微信，要小号手机在手边）：回退 release 后以 companion 身份运行回退后版本的 `deploy/wechat/prepare.mjs --upgrade`（写回旧 `IMAGE`；旧镜像还在，因为从不 prune），
  Agent 按旧版本算出 `<COMPOSE_SHA256>`，主人做第 4 步。
- 整个撤掉：核对哈希后 `sudo docker compose --env-file /dev/null -p companion-world-wechat -f "$C" down`（删容器和项目网络；`wechat-runtime/` 里的登录数据、密钥都留着）。
  删除登录数据或密钥要主人另外决定；PoC 的数据同理。
