# 发布、回退与数据库迁移

给发版的 Agent 和执行部署命令的主人。交付命令前必须先过 staging，见 [STAGING.md](STAGING.md)。

## 发布与回退

发布单位是 main 上的一个提交。release 目录名为 authority-<版本>-<提交前12位>，
版本取根 package.json。source-manifest.json（schemaVersion 2）记录完整
sourceRevision、productVersion、每个文件的 sha256 和可执行文件列表；unit 文件
随代码一起位于 release 的 ops/isolation/units/。unit 与 launch.py 只引用
~/src/companion/current，这是指向当前 release 的符号链接。

1. Agent 在 Mac 上暂存（要求工作树干净、HEAD 已包含在 origin/main）：

   ```sh
   node --run stage:release
   ```

   它会 git fetch、构建前端、运行 build-release、生成确定性的
   .build/releases/<release>.tar.gz 与 .sha256，scp 到 <生产主机>:~/releases/，并打印
   部署命令。本地试构建用 `node deploy/authority/stage-release.mjs --no-upload`
   （未推送的提交需再加 `--allow-unpublished`，这样的包会被 companion-deploy 拒绝）。
   目标主机取 `COMPANION_HOST`，默认 home-agent。

2. 用户在有 TTY 的终端上部署：

   ```sh
   ssh -t home-agent 'sudo companion-deploy deploy ~blackmagic/releases/<release>.tar.gz'
   ```

   companion-deploy 把包复制到 root 目录后校验 .sha256、安全解包（拒绝绝对路径、
   `..`、链接、设备文件和 setuid/setgid）、逐文件核对 manifest，再用 root 自己的
   origin 镜像（/var/lib/companion-deploy/mirror.git，URL 写死在脚本里）确认该提交
   在 main 上。显示版本、提交、标题、日期和包的 sha256（对 root 目录里实际解包的那份副本计算）后要求输入 y；sha256 必须与 Agent 给的值一致才输入 y。随后：安装只读
   release（属主 companion）→ 以 companion 身份运行新包预检（失败则删除该包并拒绝，服务不动）→
   停 companion-* 单元 → 快照旧 unit 并安装新 unit →
   daemon-reload → 原子切换 current → 启动 → 健康检查（全部单元无 failed、
   3082 在监听、约 20 秒内无重启）。全新主机（没有任何 release 与 companion 单元）
   首次 deploy 只安装 release、单元与 current，不启动服务；完成下文一次性初始化后由用户执行
   `sudo companion-deploy start` 启动并做同样的健康检查（失败则再次停止服务）。房间单元 `companion-room.service` 和其他
   单元一样在检查之内（须 active 且窗口内无重启）；端口检查仍只有 3082。失败则自动恢复上一个 release 及其 unit
   快照，删除失败的 release 目录（同一个包修好环境后可直接重新 deploy），并以非零退出；
   若恢复后的 release 也不健康，则停止全部 companion 服务和 socket，不留在重启循环里
   （rollback 失败同理），排除原因后用 `sudo companion-deploy start`。
   只重启 companion 服务和 socket，不碰 NapCat，不重启机器。
   开机与 user manager 重启：companion-deploy 只在健康检查通过后对单元执行
   `systemctl --user enable`（`WantedBy=default.target`，socket 为 sockets.target；
   companion 已开 linger），凡是它停掉的单元都先 disable 再 stop（deploy/rollback 切换前、
   健康检查失败、恢复后仍不健康、`start` 失败、`stop`）。因此
   `systemctl restart user@<uid>` 或重启机器后，user manager 会按单元里的
   Requires/After 顺序自动拉起上次 companion-deploy 留下的、健康的那组单元；
   单元文件名固定且只引用 current，不会指向已删除的 release。自动拉起不做
   companion-deploy 的健康检查（start 本身也只是 systemctl start 加检查，没有别的
   启动前步骤），失败的单元按 Restart=on-failure 重试，事后用第 3 步核查。
   有意停服用 `sudo companion-deploy stop`：disable 后 stop，重启机器也保持停止，
   直到 `sudo companion-deploy start`。旧版 companion-deploy 装的单元从未 enable，
   换上新版后第一次 deploy 或 start 健康通过即会 enable。
   保留最近 3 个部署管理的 release 及 current/previous；不符合部署命名的旧目录
   从不删除。日志在 /var/log/companion-deploy.log，摘要在
   /var/log/companion-deploy.status.json（均 root:adm 0640，Agent 可直接 cat）。

   Agent 交给用户的除命令外还要有核对值：提交 sha 与标题、tarball sha256；
   若 companion-deploy 本身有改动，再给出
   `git show <SHA>:deploy/authority/companion-deploy/companion-deploy | shasum -a 256`。
   Agent 不运行 sudo/companion-deploy，也不经手 sudo 密码；用户核对后输入 y。

3. 部署后核查（Agent，无需 sudo）：

   ```sh
   ssh home-agent 'cat /var/log/companion-deploy.status.json'   # current/previous、last.ok
   ssh home-agent 'tail -n 20 /var/log/companion-deploy.log'
   ssh home-agent 'journalctl _UID=$(id -u companion) --since -15min --no-pager | tail -n 80'
   ssh home-agent "ss -Hltn | grep -E ':(3001|3082|4173|6099) '"   # 4173 是房间，只应在 127.0.0.1 上
   ```

   last.ok 为 false 表示部署已被拒绝或健康检查失败并自动恢复了 previous：从日志
   诊断，在 Mac 上修复后重新发布，不在生产主机上打补丁。2026-11 教训：release 经
   `current` 符号链接运行，入口判断必须用 realpath（否则进程静默退出 0）；由
   model-gateway/entrypoint.test.mjs 强制检查。

4. 回退与查看：

   ```sh
   ssh -t home-agent 'sudo companion-deploy rollback'   # 用户执行：切回 previous 及其 unit 快照
   ssh -t home-agent 'sudo companion-deploy stop'       # 用户执行：停服并 disable，重启机器也不自动拉起
   ssh home-agent 'cat /var/log/companion-deploy.status.json'   # 无需 sudo
   ssh -t home-agent 'sudo companion-deploy status'     # 用户执行：另含各单元状态
   ssh -t home-agent 'sudo companion-deploy list'       # 用户执行：列出所有 release 目录
   ```

   current、previous 与最近一次结果可不用 sudo 从 status JSON 读取；单元状态与
   release 目录清单在 companion 的 0700 目录下，只能由用户 sudo 查看。

   再次 rollback 会切回刚才的版本。

5. 房间（第一次升级到带 `companion-room.service` 的版本时做一次，命令和核查见 room/README.md“部署”）：部署后以 companion
   身份运行 `ops/prepare-room.mjs` 生成 room 凭据 → `sudo companion-deploy start` 重启让 Authority 读到 →
   `sudo tailscale serve --bg --https=8443 http://127.0.0.1:4173` 只在 tailnet 内开放（不要用 funnel）。没做这一步时
   房间单元照常运行，只是 `/state` 回 503。回退到没有房间的版本不需要任何手工步骤：room 凭据在单独的文件里
   （`operator/room-credential.json`，不在 `authority.json`），旧 Authority 不读它；旧单元快照里没有房间单元，它随回退被删除。

6. 微信（第一阶段只有主人私聊；带 `companion-wechat.service` 和 `companion-conversation-wechat.service` 的版本起）：
   没准备时两个单元照常运行、空转（不退出，健康检查通过）。要用时以 companion 身份运行 `ops/prepare-wechat.mjs`（写
   `operator/wechat-bridge.json`、`operator/conversation-wechat.json`、两个 0600 令牌，并在 `authority.json` 里加 wechat 凭据、
   capability 和 `operator.wechatSocketPath`）→ `sudo companion-deploy start` 重启 → 控制台渠道页填主人的备注码（暂停时）。
   部署预检只在 `wechat-bridge.json` 存在时检查这两份配置；bootstrap 不跑 prepare-wechat。屏幕驱动（微信容器）的镜像不在 release 里，
   release 只带它的运行目录准备脚本 `deploy/wechat/prepare.mjs`；容器的构建、首次登录、日常和回退见 [WECHAT_DRIVER.md](WECHAT_DRIVER.md)“微信驱动：构建、首次登录、日常、回退”。
   回退到没有微信的版本：两个单元随单元快照删除，配置留在数据根。

数据库迁移只有一种：`authority/src/migrations.js` 里登记的加法式迁移，由新版本的 Authority
启动时自动备份后应用（见下节「数据库迁移」）。authority SCHEMA_VERSION（SQLite user_version）
保持 2 不变；新 release 的 SCHEMA_VERSION 与当前 release 不同则部署仍被拒绝。配置迁移不在部署
范围内。回退只切换代码与 unit，不覆盖数据库、人设、记忆或登录态，也不撤销已应用的迁移。

配置里的未知键（目前只对 `model-gateway.json`、`qq-bridge.json`、`providers/video.json`、`providers/video-feeds.json` 四个文件）：每个文件一个
模块（`model-gateway/config.mjs`、`capabilities/qq/config.js`、`capabilities/providers/video/config.js`、
`capabilities/providers/video/feeds-config.js`，导出
`KEYS`/`validate`/`load`/`defaults`），服务启动和预检调同一个 `load`。**预检遇到本版本不认识的键就拒绝部署**
（`PREFLIGHT FAIL <文件> CONFIG_UNKNOWN_KEY <键名>`，嵌套键写成 `authority.x`、`pacing.x`、`sites.0.x`、`limits.x`；
`providers/video.json`、`providers/video-feeds.json` 在输出里去掉 `providers/`），**服务运行时只忽略未知键**（stderr 一行列出键名，不打印值），
值越界、缺必填仍拒绝启动（看视频是关掉该能力，关注动态只关掉这个来源）。`qq-bridge.json` 里更早版本留下的 `accessFile`、`inboxFile`、
`workerConfigFile`、`workerAuthoritySocket`、`workerTokenFile`、`workerInboxFile` 运行时静默忽略，预检只给
`IGNORED_LEGACY_FIELD` 警告。回退兼容：新版本读旧文件——旧文件的键新版本都认识，照常启动；旧版本读新文件——
从这一版起，以后新加的键在回退到这一版（或更新）时只被忽略，不会让服务起不来；回退到这一版**之前**的版本，
旧代码仍按原规则拒绝它不认识的键（网关、看视频拒绝任何未知键，QQ 拒绝 `pacing` 里的未知键），所以新加键后
在回退到更早版本前要先删掉那个键。

第 6c 步起 `authority.json`、`memory-worker.json`、`content.json` 也按同一规则（模块 `authority/src/config.js`、
`capabilities/memory/config.js`、`capabilities/media/config.js`）：预检拒绝未知键（`authority.json` 只查顶层键，
`operator` 里的键仍原样交给控制台服务），运行时忽略并记一行，值越界、缺必填仍拒绝启动；`room-credential.json`
仍是 Authority 启动时单独读的旁挂文件，规则不变。`memory-worker.json` 的 `purgeModule` 运行时静默忽略、预检只给
`IGNORED_LEGACY_FIELD` 警告；`entityId`、`stateFile`、`maxCallsPerDay` 本版本不读，但 prepare-memory 仍写（c843d93
之前的版本读后两个），运行时静默忽略，预检也不警告，不要删。回退兼容：回退到 6c **之前**的版本时，旧 Authority
与旧内容服务拒绝任何未知顶层键、旧记忆 worker 不管多余的键，所以给这三个文件新加键后，回退到更早版本前要先删掉
（Authority 的 `operator.*` 与以前一样不受限）。其余配置文件（conversation、speech 等）仍是原来的规则。

`prepare-*`/`bootstrap.mjs` 从这些模块取版本号与默认值（`authority.json` 的 `schemaVersion`、`speech.json` 的
`schemaVersion`、`content.json` 的 `store.ttlMs`/`maxBytes`），生成的文件与以前逐字节相同。发行包带
`ops/config-keys.mjs`：`node ops/config-keys.mjs` 打印一行 JSON `{version, files: {<文件>: [键名…]}}`（有配置
模块的 7 个文件，含 `wechat-bridge.json`，嵌套键写成 `pacing.x`；只有键名，无值）。staging agent 写可选键前先问它，没有这个脚本的旧版本
退回搜源码。

回退到有后台整理之前的版本（965c638 及更早）时，库里已有的摘要、后台事实、整合游标都原样留着，旧版本能直接运行，
但它不认识摘要：①摘要会被当成普通“会话经验”检索进**本人**的对话（仍然只有本人，没有“机器整理”的提示）；②忘记一句
原话时不会连带删除覆盖它的摘要；③控制台允许对摘要点“授权公开”。所以回退期间不要执行忘记，不要对摘要授权公开。重新
升级后，“后台”页的“后台整理”卡片会列出仍覆盖已忘记原话的摘要，用正常的忘记流程清掉。

## 数据库迁移

Authority 是唯一写库方。表结构变更一律登记在 `authority/src/migrations.js` 的 `MIGRATIONS`
（当前三条：m1 `group-chat-tables`，群聊的两张空表 `conversation_flags`、`group_members`；m2 `self-records`，她的心情、随笔和读过看过的记录从 metadata `initiative` 搬成 `memory_items` 行并加一个索引；m3 `diary-tokens`，私密日记分词表 `diary_tokens` 并回填）。Store 打开数据库时应用尚未应用的条目：全部待应用条目在一个事务里
执行，记入台账表 `schema_migrations`（第一条迁移时才创建）；任何一条失败则整批回滚、Authority 拒绝
启动（日志带 `MIGRATION_*` 码），companion-deploy 健康检查失败后自动恢复上一版。

规则（代码里的 additive 检查会拒绝违反前四条的迁移）：

- 只追加：id 从 1 连续递增，已发布的条目不改不删。
- 只做加法：新表、新索引、给旧表加可空或带默认值的列。不删、不改名、不重定义已有的表/列/索引，
  不改 user_version 与 application_id，不改写已有行。这样被替换的旧版本仍能打开迁移后的库
  （`inspect()` 在 user_version 2 下只要求必需的表存在，容忍多出的表和列），`rollback` 无需恢复数据。
- 给旧表加列必须声明 `rollbackLevel: 1`。旧版本的 INSERT 具名列之后（`ROLLBACK_LEVEL` 1，即带有
  `authority/src/migrations.js` 的版本）才不受加列影响；生产的 7987e8b 及更早版本按位置插入，表一加列写入就全部失败。
  预检在 `current` 的回退级别不够时以 `MIGRATION_ROLLBACK_UNSAFE` 拒绝部署。所以：**在生产跑过
  一个含具名列的版本之前，只能建新表/新索引，不能给旧表加列。**（2026-12-05 起部署的版本都已含具名列。）
- 迁移只做结构变更，不放耗时的数据回填。例外须主人批准：m2、m3 是主人批准的数据搬迁（量小：各列表原本最多 30 条，私密日记一天一篇），
  只插入新行、不改旧行，metadata 里的旧列表留着但不再更新（写回 metadata 的副本已去掉），所以回退到 m2 之前的版本时，她只读得到旧列表里的记录。
- 加一条迁移：在 `MIGRATIONS` 末尾加 `{ id, name, up(db) { db.exec(...) } }`（name 为小写短横线），
  在 `authority/test/` 补它的测试（测试用 `new Authority({ file, migrations })` 注入列表），
  CHANGELOG 写明。迁移属于数据迁移，按 AGENTS.md **须先经主人批准才能登记和发布**；交付部署命令时
  写明这次会应用哪些迁移（staging 预检输出的 `MIGRATION_PENDING` 行）。

迁移前备份：只要有待应用的迁移且数据库不是本次新建的，先用 `VACUUM INTO`（由持有写锁的同一连接
执行，一致）备份到数据库旁的 `migration-backups/`，生产为
`~companion/.local/share/companion-world-v1/authority-data/migration-backups/authority-m<迁移前>-m<迁移后>-<UTC时间>.sqlite`，
目录 0700、文件 0600，校验（quick_check）通过后才迁移；备份失败则不迁移并拒绝启动
（`MIGRATION_BACKUP_FAILED`）。只保留最近 3 份。没有登记迁移或没有待应用迁移时不读不写、不备份。

预检（`ops/preflight.mjs`，只读；Authority 运行时持有写锁，预检用 `immutable=1` 无锁读取）：
新包打不开现有库 → `SCHEMA_ERROR` / `DATABASE_UNREADABLE`；库里有新包不认识的已应用迁移（库比包新，
回旧版本应当用 `rollback` 而不是 deploy 旧包）→ `MIGRATION_UNKNOWN`；有待应用迁移时逐条给出
`PREFLIGHT WARN authority-db MIGRATION_PENDING m<id>-<name>`，并检查备份目录可写
（`MIGRATION_BACKUP_UNWRITABLE`）、剩余空间不少于两倍库大小加 16 MiB（`MIGRATION_DISK_SPACE`）
和上面的回退级别。注意 companion-deploy 是先询问 y 再跑预检，待应用迁移要在交付时事先告知。

staging 验证（`migration-drill (copy)` 步骤，工具 `deploy/staging/migration-drill.mjs`，不进 release）：
停掉 staging 单元复制一份数据库再启动，然后只对这份副本操作：用 to 包的 Store 注入一条建
`staging_drill_*` 表的测试迁移，断言先有备份（0600、文件名带版本、不含新表）、迁移已应用并记入台账、
重开不重复应用；再用 from 包的代码打开迁移后的副本并完成一次 observe → submit → 审核写入。
from 包的回退级别 ≥ 1 时再演练一轮「给旧表加列」，否则跳过并在摘要里注明。随后的
`rollback (to from)` / `smoke-from` 在真实 staging 数据根上验证旧版本可用。本机：
`node --test authority/test/migrations.test.js deploy/staging/migration-drill.test.mjs`。m2/m3 的逐条一致、只跑一次、备份和回退期间新记录的收回在
`authority/test/self-records.test.js`。

用备份手工恢复（**需主人批准并由主人执行**；会丢失备份之后的全部写入，只在迁移确实损坏了数据时用——
单纯回退版本不需要恢复）：

```sh
# 1. 停服
ssh -t home-agent 'sudo companion-deploy stop'
# 2. 以 companion 身份换回备份；现库（以及若存在的 -journal）改名保留，不删除
sudo -u companion -H bash -c 'cd ~/.local/share/companion-world-v1/authority-data && ls -l migration-backups && T=$(date +%Y%m%dT%H%M%S) && mv authority.sqlite authority.sqlite.before-restore-$T && { [ ! -e authority.sqlite-journal ] || mv authority.sqlite-journal authority.sqlite-journal.before-restore-$T; } && cp -p migration-backups/<备份文件名> authority.sqlite && chmod 600 authority.sqlite'
# 3. 回到迁移前的版本（留在新版本上启动会再迁移一次）：
ssh -t home-agent 'sudo companion-deploy rollback'   # current 仍是新版本时；它会启动旧版本
ssh -t home-agent 'sudo companion-deploy start'      # 健康检查失败已自动恢复到旧版本时
```

## 一次性维护命令与全新主机初始化

一次性维护命令须以 companion 身份运行（需要人类 sudo，并按 AGENTS.md 先获批准）。
全新主机上用户在自己的账号下执行：

```sh
# 已在 home-agent 验证：
sudo -u companion -H bash -c 'cd ~ && N=~/.local/opt/companion/bin/node R=~/src/companion/current/ops && $N $R/bootstrap.mjs && $N $R/prepare-memory.mjs && $N $R/prepare-content.mjs'
# 她的工作区（已有世界重跑 prepare-conversation：建 <数据根>/workspace 0700、写 operator/workspace.json 0600，
# 保留 caller token、会话、已有文件和运维调低的 maxBytes；之后须 sudo companion-deploy start 重启两个执行器才读到。
# 不跑则工作区时间照常给，但工具回“你的工作区现在用不了”。忘记不删除工作区里的文件；要删用控制台的清空（下次醒来时执行））：
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/prepare-conversation.mjs'
# 房间凭据（未在 home-agent 上运行过；staging 每次都跑）。已有世界补这一步后须 sudo companion-deploy start 重启：
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/prepare-room.mjs'
# NapCat prepare：只写配置/token（含 qq-runtime/private/onebot.token），不启动容器；首次 start 前必须运行
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/deploy/qq/prepare.mjs'
```

单独运行时的各命令：

```sh
# 仅全新数据根不存在时；已有世界禁止重跑 bootstrap：
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/bootstrap.mjs
# 已有世界只补对应基础设施，保留 Key/人格/绑定（bootstrap 已含 conversation 配置）：
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-memory.mjs
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-content.mjs
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-conversation.mjs
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-room.mjs
# 微信（可选，见「发布与回退」第 6 步；之后须重启）：
/home/companion/.local/opt/companion/bin/node /home/companion/src/companion/current/ops/prepare-wechat.mjs
```

全新主机顺序：用户安装私有 Node（deploy/vm/install-runtime.sh）→
首次 `companion-deploy deploy`（不启动服务）→ 以 companion 身份运行 bootstrap、prepare-memory、
prepare-content、prepare-room（可选，不跑则房间没有数据）和 NapCat prepare（`deploy/qq/prepare.mjs`，否则 companion-qq 因缺 onebot.token
反复退出）→ `sudo companion-deploy start`。

## companion-deploy 的安装与升级

首次安装（用户在生产主机上执行一次）：

```sh
sudo install -d -o root -g root -m 0700 /var/lib/companion-deploy
# 二选一。可直连 GitHub 的主机：
sudo git clone --mirror https://github.com/chai-yinfeng/big-fat-fish.git /var/lib/companion-deploy/mirror.git
# home-agent 需经本机代理访问 GitHub，写入镜像自身的配置：
sudo git clone -c http.https://github.com/.proxy=http://127.0.0.1:7890 --mirror https://github.com/chai-yinfeng/big-fat-fish.git /var/lib/companion-deploy/mirror.git
```

companion-deploy 运行 git 时设置 GIT_CONFIG_NOSYSTEM 并使用自己的 HOME，只有镜像仓库本地
配置生效，所以代理必须用 `clone -c` 写进镜像，不能放在 /etc/gitconfig 或 ~/.gitconfig。

之后以及每次 companion-deploy 有改动时，按顺序升级（用户执行；<SHA> 是 main 上
已审阅的提交，Agent 给出该提交的期望 sha256）：

```sh
# 1. 更新镜像
sudo git --git-dir=/var/lib/companion-deploy/mirror.git fetch --prune
# 2. 可选：先读一遍脚本
sudo git --git-dir=/var/lib/companion-deploy/mirror.git show <SHA>:deploy/authority/companion-deploy/companion-deploy | less
# 3. 从 <SHA> 安装
sudo sh -c 'git --git-dir=/var/lib/companion-deploy/mirror.git show <SHA>:deploy/authority/companion-deploy/companion-deploy > /usr/local/sbin/.companion-deploy.new && chmod 0755 /usr/local/sbin/.companion-deploy.new && mv /usr/local/sbin/.companion-deploy.new /usr/local/sbin/companion-deploy'
# 4. 与 Agent 给出的期望值比对
sha256sum /usr/local/sbin/companion-deploy
```

## 代码撤销

代码撤销优先用 git revert <commit> 并检查后提交；不要擅自重写已公开历史。
Git 管理代码版本，不替代数据库迁移策略，也不备份平台登录态与用户录音。
