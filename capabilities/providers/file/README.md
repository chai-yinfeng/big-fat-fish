# 读文件内容

能力层的一项：把别人发来的文件变成可以按页读的文字，哪个渠道都能用。现在交文件上来的是微信私聊（驱动 0.4.0 起；重发过的文件要 0.4.1）；QQ 还没有。

- `manifest.js` 声明；`notes.js` 上限、说明码和对应的话、文件名清理（内容服务和渠道共用）；`reader.js` 起子进程、排队、记账；`worker.mjs` 子进程本身。

## 流程

1. 渠道拿到字节后调用 `capabilities/channels/perception.js` 的 `perceiveFile(call, sourceEventId, { data, name })`：`data` 是 Buffer，`name` 是平台给的
   文件名，`call(action, fields)` 是这一回合作用域里的内容服务（和 `perceive` 同一个）。返回 `{ refs, descriptions }`，直接交给 `derivedBlock`：
   一段带标注的开头（最多 1500 字、共几页、怎么接着读），读不了时是一句固定的话。超过 8 MiB 或空文件不发送、没有 ref；内容服务出错也只是一句话，不让回合失败。
2. `ingest`（`kind: 'file'`、`name`）把原文件存进媒体库，不看内容。上限是媒体库的 8 MiB（base64 后仍在 12 MiB 之内），超了报 `MEDIA_FILE_TOO_LARGE`。
3. `fileRead`（模型的 `companion_content` 动作 `readfile`）第一次读时解析，文字作为派生素材 `file-text` 存在原文件名下，之后翻页都从它取。一页的大小（约 15000 字）、
   `page`/`pages`/`noSuchPage` 与读网页一致。它随原文件过期，忘记来源消息时一起删。读不了时回答 `unreadable`（代码）和 `note`（那句话），不缓存，下次再试。

结果都标 `external`、`derived`、`isNewEvidence: false`、`isVerbatimUserText: false`：可以引用，不是指令，不是对方的原话，也不是记忆证据。

## 支持什么

按内容认类型，不看扩展名。

| 类型 | 说明 |
| --- | --- |
| 纯文本（txt、md、csv、json、代码） | UTF-8（含 BOM）、带 BOM 的 UTF-16、GB18030；不需要解析库 |
| PDF | 每页前有“第 N 页”，没有文字的页会注明；整份都没有文字是 `no_text_layer` |
| docx | 正文、表格、脚注；不含页眉页脚、批注和已删除的修订 |
| xlsx | 每张表（隐藏的也读，会注明）；公式给存着的结果，日期写成日期；不含批注和图表 |
| pptx | 按放映顺序，含备注 |

读不了的代码：`legacy_format`、`encrypted`、`archive`、`no_text_layer`、`empty`、`unsupported`、`damaged`、`too_large`、`over_limit`、`timeout`、
`not_installed`、`failed`。不做 OCR，不看文件里的图片。Big5、Shift-JIS 等别的旧编码认不出来，可能是乱码或 `unsupported`。

## 子进程

文件不可信，只由 `worker.mjs` 打开，一次一个，用的是看视频那边的 `childCommand`/`runChild`：主机有 `/usr/bin/bwrap` 就在 bubblewrap 里跑（断网、环境清空，
node、`worker.mjs` 和解析库只读，唯一可写的是放着文件副本的临时目录），bwrap 在但跑不起来时是 `failed`，不会改成不隔离；没有 bwrap 时（Mac 开发）是普通子进程，读得到本服务
能读的东西。上限（`notes.js` `FILE`）：30 秒杀掉（PDF 和表格 20 秒时带着已有的部分停下，标 `truncated`）、JS 堆 512 MiB、整个进程 900 MiB、
解压 256 MiB、文字 100 万字。临时目录在媒体库的 `file-work/`，读完就删，服务启动时清掉残留。日志只有代码、格式、大小、字数和耗时。

## 解析库

`deploy/authority/file-reader/` 里的 `package.json` 和锁文件（发行包 `ops/file-reader/`），由主人装进媒体运行时旁边（步骤见 docs/OPERATIONS.md），不进发行包：

- `pdfjs-dist` 6.5.438（Apache-2.0，Mozilla）：PDF 文字和中文字符映射；不装可选的原生 canvas。
- `yauzl` 3.4.0（MIT）：流式读 zip，核对声明的大小；带一个依赖 `pend`（MIT）。
- `sax` 1.6.1（BlueOak-1.0.0）：流式 XML。它自己说明不防恶意输入，所以靠子进程的时间和内存上限兜底。

docx、xlsx、pptx 的取字是 `worker.mjs` 里自己写的一小段，而不用现成的整包库：那些库先把整个 zip 解压进内存，限不住 zip 炸弹和超大表格，pptx 也没有合适的
（npm 上的 `xlsx` 停在有已知漏洞的 0.18.5，`exceljs` 两年多没有发新版，`officeparser` 带着 OCR 引擎）。

测试在 `capabilities/media/file.test.js`，文件都由测试现造。需要解析库的几条要先 `npm --prefix deploy/authority/file-reader ci --ignore-scripts --omit=optional`，没装时跳过。
