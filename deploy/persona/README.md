# 人格卡文件与卡包

把人格卡写成 Markdown 文件（一张卡一个文件），在 Mac 上转换成一个卡包 JSON，再在控制台一次导入。
卡库按**卡名称（title）**匹配：同名的卡更新，没有的新建；当前是哪张卡不变，也不删任何卡。

## 使用步骤

1. 改卡文件（例如主检出里的 `notes/plans/persona-cards/*.md`）。
2. 在仓库根目录运行：

   ```sh
   node deploy/persona/build-cards.mjs notes/plans/persona-cards
   ```

   逐张校验，全部通过才写出 `notes/plans/persona-cards/persona-cards.json`（可用 `--out <文件>` 改位置）。
   出错时只报哪张卡、哪个字段、哪条限制，不写文件。每张卡还会打印渲染后的人格块长度和预算（2400 字），超出时提示会被截断。
3. 控制台「人格」页 → 人格卡库 →「导入卡包」，选这个 JSON。
   页面列出每张卡是新建、更新还是无变化，以及更新哪些字段；点「确认导入」才写入。
   编辑区有未保存的修改时不能导入。预览之后卡库如果在别处被改过，确认时会拒绝，请重新选文件预览。
   更新到当前卡时会立即生效（她的提示缓存会重来一次），预览里会标出来。

脚本只读文件、写一个 JSON，不连接任何服务，也不需要令牌。

## 待导入目录（agent 推送，主人一次确认）

不用把文件传给主人再上传：开发者把卡包推到生产机上的**待导入目录**，控制台「人格」页的卡库下面就出现
「有一个待导入卡包」，写着来源、文件时间，和上传时一样的预览（新建 / 更新 / 无变化、会改哪些字段）。
主人点「确认导入」才写入，**从不自动导入**；写入走的是和上传完全相同的检查和卡库接口。

- Authority 只读这个目录里固定名字的 `persona-cards.json`：先 `lstat`，必须是普通文件、不是链接、不超过 1 MB，
  打开时不跟随链接并确认打开的就是 `lstat` 看到的那个文件；JSON 不合法、不是卡包都只显示「无法使用」。
  它不写、不删、不移动目录里的任何东西（沙箱里也是只读挂载）。
- 接口（operator 令牌，和卡库接口相同）：`GET /persona/inbox` 返回文件的 sha256、修改时间和原文（控制台用
  上传导入的同一段代码校验、算预览）；确认时控制台先重读一次，sha256 和预览时不同就不写，提示「卡包被换过」；
  全部写完后 `POST /persona/inbox/confirm {sha256}`，Authority 再读一次文件，sha256 一致才把它记进 metadata
  （`personaInbox.imported`）。之后同一个文件不再显示为待导入，只显示「已导入于 …」；推一个新文件又会出现。
- 没配置时（`authority.json` 里没有 `operator.personaInboxDir`）这个功能完全关闭，页面上不出现。

### 主人一次性准备（生产机，需要 sudo）

目录放在 `/srv/companion-persona-inbox`：Authority 以 `companion` 账号运行，数据根在
`/home/companion/.local/share/companion-world-v1`（companion 私有，开发者的 SSH 账号进不去）；release 目录随
每次部署切换；开发者的家目录 companion 不一定进得去。`/srv` 不属于任何一方，两边都能按组权限访问。
属主是开发者的 SSH 账号（能写），组是 `companion`（只能读），`2750` 让新文件自动归 `companion` 组，其他人进不去。

```sh
# 以 ssh home-agent 登录的那个账号执行（$USER 就是推送用的开发者账号）：
sudo install -d -o "$USER" -g companion -m 2750 /srv/companion-persona-inbox
# 在 authority.json 里打开功能（只加 operator.personaInboxDir，可重复执行）：
sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/prepare-persona-inbox.mjs'
# 重启让 Authority 读到配置、并把目录只读挂进沙箱：
sudo companion-deploy start
```

要求部署的是带这个功能的 release（`ops/prepare-persona-inbox.mjs` 存在）。`isolation/launch.py` 只在
`/srv/companion-persona-inbox` 是真实目录（不是链接）且 companion 读得到时，才把它只读挂到沙箱里的
`/authority/persona-inbox`；配置里写的就是这个沙箱路径。回退到旧 release 不用改配置：旧版本不认识这个键，忽略它。
关掉：从 `authority.json` 删掉 `operator.personaInboxDir` 后重启；目录本身可以留着。

### agent 日常推送（Mac）

```sh
node deploy/persona/build-cards.mjs notes/plans/persona-cards
scp notes/plans/persona-cards/persona-cards.json home-agent:/srv/companion-persona-inbox/.persona-cards.json.part
ssh home-agent 'chmod 0640 /srv/companion-persona-inbox/.persona-cards.json.part && mv -f /srv/companion-persona-inbox/.persona-cards.json.part /srv/companion-persona-inbox/persona-cards.json'
```

先传到临时名再 `mv`，Authority 不会读到写了一半的文件；`chmod 0640` 保证只有属主和 `companion` 组能读。
推送只是放进目录，不导入；然后告诉主人去控制台「人格」页确认。

## 卡文件格式

目录里每个 `*.md` 是一张卡；`README.md`、以 `_` 或 `.` 开头的文件不读。

~~~markdown
---
title: 久美子式·嘴懒心热
tags: 表面淡淡、嘴嫌麻烦手先做、在意就追问
summary: 表面懒懒淡淡、爱吐槽，吐槽后总跟一句真心和一个行动。
name: 大肥鱼
userCallName: 你
---

# 随便写的标题和说明（不进卡）

## identity

```text
你是住在家里一台小主机上的 AI……
```

## traits

留空。

## speechStyle

```text
像和熟人聊天：短句、口语……
```

## principles

```text
每行一条
```

## boundaries

```text
每行一条
```

## examples

```text
【难过】标题行以【开头，不进卡
对方：今天好累。
她：辛苦了。是事情多，还是遇到烦心的了？

对方：我去睡了。
她：嗯，晚安。
```

## 备注

其他任何 `##` 小节（调研、取舍、上线观察……）都不进卡。
~~~

规则：

- **卡片信息**：文件第一行是 `---`，到下一个 `---` 为止，每行 `字段: 值`。
  `title`、`name`、`userCallName` 必填；`tags`、`summary` 可省略（为空）。
  `tags` 用 `、` `,` `，` `;` `；` 或空格分隔，重复的只算一个。
- **人格小节**：标题必须正好是 `## identity`、`## traits`、`## speechStyle`、`## principles`、`## boundaries`、`## examples`（大小写一致）。
  除 `traits` 外都必须有；每节只取唯一的一个 ``` 代码块，代码块外的文字是给人看的说明。没有代码块就是留空。
  - `identity`、`speechStyle`：代码块原文（去掉首尾空白，段内换行保留）。
  - `traits`、`principles`、`boundaries`：每个非空行一条。
  - `examples`：每组以 `对方：` 开头、`她：` 接着（中英文冒号都行）；下一行不以这两个开头时接在上一句后面换行；空行分组；`【` 开头的行是标题，不进卡。
- 卡里没有的字段（`relationshipStage`）不在卡包里：更新时保持卡原来的值，新建时取默认值。卡包里的其他人格字段会把卡的对应字段整个换掉，所以 `traits` 留空会把卡的特质清空。

## 限制（与 Authority 一致，见 `authority/src/cards.js`、`authority/src/persona.js`）

| 字段 | 限制 |
|---|---|
| title | 必填，≤40 字，目录内不能重名 |
| tags | ≤6 个，每个 ≤12 字 |
| summary | ≤60 字 |
| 卡数 | 一个卡包 ≤24 张；导入后卡库总数也不能超过 24 |
| name、userCallName | 必填 |
| 文本字段 | 每个 ≤4000 字 |
| traits/principles/boundaries | 每项 ≤40 条 |
| examples | ≤20 组 |
| 整个人格 | JSON ≤24000 字 |

## 卡包 JSON

```json
{ "kind": "big-fat-fish/persona-cards", "version": 1,
  "cards": [ { "title": "…", "tags": ["…"], "summary": "…",
               "persona": { "name": "大肥鱼", "userCallName": "你", "identity": "…", "speechStyle": "…",
                            "traits": [], "principles": ["…"], "boundaries": ["…"],
                            "examples": [{ "user": "…", "assistant": "…" }] } } ] }
```

控制台写入时只用已有的卡库接口：新建 `POST /persona/cards`（title、tags、summary），再 `POST /persona/cards/update` 写人格；
已有的卡只发变了的字段，当前卡带 `expectedRevision`。写入是逐张进行的，中途失败时已写的保留，修好后再导入一次即可（没变的卡显示「无变化」，不会重复写）。

编辑区里原有的「导出 JSON / 导入 JSON」仍然是单张卡的人格字段，只载入编辑区，和卡包不是一种文件。
