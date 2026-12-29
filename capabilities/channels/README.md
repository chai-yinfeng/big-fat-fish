# 渠道：声明与共用的桥

两类东西：每个渠道一份静态声明（`index.js`、`<渠道>/manifest.js`：能收什么、能发什么、写给她看的渠道说明），和 QQ、微信两个桥共用的
流程。只有一个平台才有的东西在 [capabilities/qq](../qq/README.md) 和 [capabilities/wechat](../wechat/README.md)。
**两边都会遇到的问题改这里，一次；只有一边的改那边的 `bridge.js`。**

## 文件

| 文件 | 内容 |
|---|---|
| `bridge.js` | `ChannelBridge`：收一条私聊、一个私聊回合、逐条发送、回执与送达报告、忘记、停止。文件头列出渠道必须给的方法，`HOOKS` 一段是可以不给的 |
| `initiations.js` | Authority 交来的回合：她先开口、后台任务做完、到点、早晨、醒来、给主人的固定通知 |
| `groups.js` | 群：读启用列表、被叫到的回合、心跳 |
| `turns.js` | 每段对话的队列、连发合并、回合租约、重启后接着答 |
| `completion.js`、`timed.js` | 随普通回合带上的结果和早晨；到点回合的输入和固定句子 |
| `group.js`、`pacing.js`、`split.js`、`markers.js`、`perception.js` | 纯函数和默认数值：群、节奏、拆条、回复里的标记、附件的机器描述 |
| `forget.js` | 停机时按清单忘记桥的文件，和运行中的桥用同一套规则 |
| `bridges.test.js`（`bridges.fixture.js`） | 同一组测试对两个桥各跑一遍；`test:qq`、`test:wechat` 都会跑 |

桥只有一层继承（`QQBridge`、`WeChatBridge` 继承 `ChannelBridge`）；`turns.js`、`initiations.js`、`groups.js` 是接收桥对象的模块。

## 不能改坏的规则

- 一条消息只交给平台一次。交出去之前先把记录写成 `sending`、这一条写成 `unknown`；没有确定结果就停在 `unknown`，本回合和重启后都不再发。
- 每条发出前重新核对：没暂停、记忆代次和人没变、账号没换。对方又说了话就停下，留给下一回合。
- 重启时：还没开始发的接着答；已经开始发的不再答，记 `unknown`。
- 只有送达的话才记成她说过的；没发出的在回合结束时另记一条，写明没发出。
- 她睡着时私聊由 Authority 收下，不起回合；群里叫她是静默。每日上限挡住私聊回合时对方得到静默，由 Authority 决定是否告诉主人；到点回合改发
  固定句子（`timed.js`），只试一次。
- 忘记是一步同步写盘，正在跑的回合不能把忘掉的记录写回来。

## 两个渠道有意保留的不同

有名字的差别是构造时给的 `rules`（`bridge.js` 构造函数的注释），其余在各自的方法里。

| | QQ | 微信 |
|---|---|---|
| 回执 | 平台返回消息号；没有就是 `unknown`，被拒绝也算 | 驱动看屏幕：`sent`、`failed`、`unknown`，或发之前看到对方又说了话 |
| 两条之间重启（`betweenMessages`） | 记 `unknown` | 记 `interrupted` |
| 发送前（`ready`） | 不等 | 等驱动登录，最多 15 分钟 |
| 一次合并几件事（`mergesJobs`） | 是 | 否 |
| 回复里没有可发的（`emptyReply`） | `sent` | `failed` |
| 到点回合没有可发的，发固定句子前先报告（`reportsEmptyTimed`） | 否 | 是 |
| 私聊里当作额度用完、静默的错误（`spendCodes`） | `CONTENT_SPEND_RESTRICTED` | 无，记 `failed` |
| 额度用完的私聊回合记日志和原因（`logsBudget`） | 否 | 是 |
| 叫她的那条已被忘记（`forgottenCallStays`） | 离开回合 | 留在回合里，状态随回合 |
| 群每小时条数 | 逐条查，超了记 `partial` | 先裁到剩下的条数，记 `sent` |
| 她先开口、后面某条结果不明 | `unknown` | `partial` |
| 主动去找谁（`reaches`） | 主人和仍是好友的人 | 有备注码的人 |
| 只有一边有 | 戳一戳、日记口令、语音、表情包、引用、成员名单 | 发文件、渠道事实、夜里内容、心跳、群名撞码、停机时等正在发的 |
