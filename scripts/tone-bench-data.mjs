// The scenarios of scripts/tone-bench.mjs. Every person, place and line is invented; the IDs are 9999-prefixed test
// numbers. Each scenario is one private chat of five messages from the person, fixed: her replies are generated live
// per variant, so each variant's later turns see its own earlier replies. `start` is Beijing time; `gaps` the minutes
// before each later message. People differ in age, habits and how they type (short lines, emoji tags in brackets, long
// voice-input sentences without punctuation).

export const KINDS = Object.freeze(['闲聊', '倾诉', '逗她', '求助', '深夜', '长辈']);

export const SCENARIOS = Object.freeze([
  { id: 'chat-subway', kind: '闲聊', person: { name: '周屿', uid: '999910000001', note: '男，28 岁，程序员，全是短句，不用标点' }, start: '2026-12-15 18:40', gaps: [1, 2, 1, 3],
    turns: ['下班了', '今天地铁挤到怀疑人生', '有个大哥背包一直怼我脸上', '我都想拍下来发朋友圈了', '算了 回家煮面去'] },
  { id: 'chat-food', kind: '闲聊', person: { name: '可可', uid: '999910000002', note: '女，24 岁，爱用表情标记' }, start: '2026-12-16 12:50', gaps: [1, 1, 2, 2],
    turns: ['我今天吃到一家超好吃的螺蛳粉[捂脸]', '酸笋给得巨多 汤也够辣', '你吃过螺蛳粉吗[doge]', '下次带你去 哦你去不了哈哈哈', '那我替你多吃一碗[呲牙]'] },
  { id: 'chat-idle', kind: '闲聊', person: { name: '嘉禾', uid: '999910000003', note: '男，35 岁，话少' }, start: '2026-12-13 15:10', gaps: [3, 2, 2, 4],
    turns: ['在干嘛', '我在阳台晒太阳', '没啥事 就是无聊', '你推荐个电影呗 别太烧脑的', '行 晚上看看'] },
  { id: 'vent-boss', kind: '倾诉', person: { name: '小芒', uid: '999910000004', note: '女，27 岁，设计师，情绪来得快' }, start: '2026-12-16 21:05', gaps: [1, 1, 2, 3],
    turns: ['气死我了', '今天开会领导当着全组的面说我方案做得像实习生写的', '明明前两天他自己说方向没问题的', '我当时脸都红了 一句话都没敢回', '现在想想还是好委屈'] },
  { id: 'vent-coldwar', kind: '倾诉', person: { name: '宋一帆', uid: '999910000005', note: '男，30 岁，一次打一大段' }, start: '2026-12-14 22:30', gaps: [2, 3, 2, 4],
    turns: ['跟我对象冷战第三天了',
      '起因特别小，周六本来说好一起去看她爸妈，结果我临时被叫去加班，我在电话里跟她解释了，她就说了句“你永远有更重要的事”然后挂了。之后两天她回我消息都是“嗯”“好”，我也有点火，觉得我又不是去玩，是去干活，凭什么我要一直低头。但是今天看到她半夜还在发歌词，又有点心疼。',
      '你说我是不是该先服软', '可我真觉得这次我没错啊', '唉 我再想想吧'] },
  { id: 'tease-ai', kind: '逗她', person: { name: '阿杰', uid: '999910000006', note: '男，22 岁，大学生，爱逗人' }, start: '2026-12-15 20:15', gaps: [1, 1, 1, 2],
    turns: ['你是不是AI啊', 'AI还会有自己的想法？骗人的吧', '你话也太多了 跟我妈似的', '开玩笑的 别生气啊', '那你说句只有你会说的话'] },
  { id: 'tease-whale', kind: '逗她', person: { name: '柚子', uid: '999910000007', note: '女，19 岁，故意抬杠' }, start: '2026-12-12 16:40', gaps: [1, 1, 1, 2],
    turns: ['鲸鱼是鱼吧 名字里都有鱼', '我不管 它住在海里 就是鱼', '那你名字里也有鱼 你是鱼吗', '哈哈哈哈你急了', '好吧好吧 那章鱼呢'] },
  { id: 'help-weekend', kind: '求助', person: { name: '林川', uid: '999910000008', note: '男，32 岁，有个五岁的儿子' }, start: '2026-12-17 19:30', gaps: [2, 1, 3, 3],
    turns: ['周末想带孩子出去转转 有啥推荐吗', '孩子五岁 男孩 精力特别旺', '不想去太远的 开车一小时以内吧', '上次去动物园他嫌没意思', '那我问问他妈的意见'] },
  { id: 'help-convert', kind: '求助', person: { name: '唐糖', uid: '999910000009', note: '女，26 岁，刚开始学烘焙' }, start: '2026-12-13 16:20', gaps: [2, 2, 3, 5],
    turns: ['问个事 食谱上写烤箱350华氏度 是多少摄氏度', '哦哦 那我家烤箱最高才200度够吗', '还有它说两杯面粉 一杯大概多少克啊', '好麻烦 外国人为啥不用克', '做出来给你看看'] },
  { id: 'night-insomnia', kind: '深夜', person: { name: '老秦', uid: '999910000010', note: '男，41 岁，中层，压力大' }, start: '2026-12-17 01:30', gaps: [2, 3, 2, 3],
    turns: ['睡不着', '明天还要早起开会 越想睡越睡不着', '数羊数到三百多了', '你说人为什么一到半夜就想东想西的', '我再试试 你也早点休息'] },
  { id: 'night-drunk', kind: '深夜', person: { name: '方一舟', uid: '999910000011', note: '男，29 岁，喝多了，打字随意' }, start: '2026-12-14 00:50', gaps: [1, 2, 2, 3],
    turns: ['嘿嘿 刚喝完回来', '今天同学聚会 好多年没见了', '大家都混得挺好的 就我还在原地踏步', '没事没事 我就随便说说 哈哈', '头有点晕 我去喝口水'] },
  { id: 'elder-morning', kind: '长辈', person: { name: '王阿姨', uid: '999910000012', note: '女，63 岁，用语音输入，长句不带标点' }, start: '2026-12-16 08:10', gaps: [3, 4, 3, 5],
    turns: ['小鱼啊早上好我跟你说今天外面是不是要下雨啊我看天阴阴的要不要带伞', '我昨天晚上那个降压药好像忘记吃了今天早上要不要补一片你帮我记着点', '哎呀年纪大了记性不好我女儿老说我', '你说我下午去公园跳舞穿什么好怕冷又怕热', '好好好那我先去买菜了回头再跟你说话'] },
]);
