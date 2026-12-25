# 日常开发与文档目录

这份只写日常开发；其余按读者分开。别处写“DEV_WORKFLOW 的某一节”时，按下表找：

| 文件 | 给谁、什么时候看 | 章节 |
|---|---|---|
| 本页 | 每次开工 | 开始与交接、依赖与定向检查、测试发送与版本记录、开发只在 Mac |
| [STAGING.md](STAGING.md) | 交付部署命令之前；新增或改场景时 | Staging 与部署预检（含场景清单、场景步骤、回放装置、部署预检） |
| [RELEASE.md](RELEASE.md) | 发版、回退、加迁移、初始化新主机 | 发布与回退、数据库迁移、一次性维护命令与全新主机初始化、companion-deploy 的安装与升级 |
| [OPERATIONS.md](OPERATIONS.md) | 看生产、查问题 | 生产主机访问与远程命令、生产主机布局、控制台操作要点、长期运行的清理、忘记之后的清理、生产问题的按次导出、语气数字、旧数据预览 |
| [WECHAT_DRIVER.md](WECHAT_DRIVER.md) | 微信驱动容器 | 微信驱动：构建、首次登录、日常、回退 |

## 开始与交接

```sh
git status --short
git log -3 --oneline
```

一次只让一个 Agent 写一个工作树。切换前把已完成的修改检查后本地提交，说明未完成项。
公开远端不包含 notes、录音、状态或模型；不要用 push --all/--mirror，推送须经用户授权。

首次 clone 后启用本地检查 `git config --local core.hooksPath .githooks`。pre-commit
只检查暂存文件中的可疑凭据、私有素材和大文件，不跑测试，也不替代推送前的人工确认。

## 依赖与定向检查

Node ≥24；前端使用 console 内的 pnpm 锁文件，对话执行器使用 capabilities/conversation
内的 npm 锁文件（固定 @earendil-works/pi-agent-core、pi-ai 1.5.0 与 esbuild 0.25.11）。
Mac 与 Linux 的原生依赖不能直接互拷。依赖只装在开发 checkout，不修改全局 npm 配置或生产运行时；
release 中执行器是 esbuild 打包的单文件，不含 node_modules：

```sh
pnpm --dir console install --frozen-lockfile --ignore-workspace --ignore-scripts
npm --prefix capabilities/conversation ci --ignore-scripts
npm --prefix deploy/authority/file-reader ci --ignore-scripts --omit=optional   # 读 PDF、Office 文件的测试；没装时这些测试跳过
npm --prefix deploy/authority/workshop-runtime ci --ignore-scripts   # 工坊执行器的测试（假模型）；没装时跳过
node --run test:authority
node --run test:conversation
node --run test:qq
node --run test:speech
node --run test:media
node --run test:memory
node --run test:console
```

仅选择受影响的模块；迁移、发布或跨层改动再跑 node --run test。它按 glob 找到各源码目录下全部 `*.test.js`、`*.test.mjs`
（`scripts/run-tests.mjs`），新测试文件不用登记；`test:deploy` 同样取 `deploy/` 下全部。
UI 可单独 node --run build:console（输出 console/dist；没有 dev/watch/HMR）。
开发服务使用独立配置/数据根，不把复制到正式 release 当热更新。

## 测试发送与版本记录

- 向用户本人已绑定的 QQ 发测试消息/语音：用户在一个会话中批准一次即覆盖该会话后续
  的测试发送，不必逐条授权或另写私有记录。发给其他人或群仍需逐次单独授权。
- 每个版本只在根目录 CHANGELOG.md 写简短条目（改了什么、真实验证了什么、什么未验证），
  不再写长篇实机验收笔记。汇报只说真实运行过的内容，未验证的明确列出。

## 开发只在 Mac

开发、测试和构建只在 Mac 本机 checkout 进行；生产主机只运行正式服务，不在生产主机上
改源码。代码只通过[发布流程](RELEASE.md)到达生产主机，不用 rsync、git pull 或手工复制。开发 QQ
用测试发送口/独立账号，不能和正式桥重复回应。
