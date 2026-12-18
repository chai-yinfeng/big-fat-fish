// Invented people, memory items and labelled recall cases for scripts/recall-bench.mjs. Every name, place and chat
// here is made up; none is a real person or a real conversation. Accounts are visibly fake (12 digits from 9999).
//
// Time: world day 0 is the evening of 2026-09-01 (20:00 Beijing). An item of day d is written at 22:30 Beijing that
// day (as the evening's consolidation would), so a case of day N sees the items of days before N only.
// Items are written the way the store holds them (store.insertMemory): a fact proposed in the conversation has
// importance 0.8, one that background consolidation extracted 0.7 (`bg`), an experience and a machine digest 0.65.
// `replaces`: the person changed their mind (改口); the new fact supersedes the old one of the same key, as the
// reviewer does. A case: on day `day`, with `recent` (the last lines of the chat, oldest first: the person, her, the
// person) and the person's current message `say`, the items in `expect` should surface.
// Tags: literal (the message shares the item's words), paraphrase (same thing, other words), indirect (a nickname,
// "that cat", a symptom for a condition), temporal (refers back weeks by time), leak (the message names something of
// another person: nothing of theirs may surface; `expect` holds the person's own items if any apply).

export const PEOPLE = Object.freeze([
  { key: 'xm', name: '林小满', uid: '999900000021' },
  { key: 'cy', name: '陈屿', uid: '999900000022' },
  { key: 'sh', name: '苏禾', uid: '999900000023' },
  { key: 'ym', name: '赵一鸣', uid: '999900000024' },
]);
export const TAGS = Object.freeze(['literal', 'paraphrase', 'indirect', 'temporal', 'leak']);

const F = (id, day, key, value, extra = {}) => ({ id, day, kind: 'fact', key, value, ...extra });
const E = (id, day, summary) => ({ id, day, kind: 'experience', summary });
const D = (id, day, summary, feeling = '') => ({ id, day, kind: 'digest', summary, ...(feeling ? { feeling } : {}) });

/** Per person, in day order. The owner of every item is the person of its id prefix. */
export const ITEMS = Object.freeze({
  xm: [
    F('xm-f-cat', 1, '宠物', '养了一只叫团子的橘猫'),
    F('xm-f-job', 1, '工作', '在一家广告公司做文案'),
    F('xm-f-boss', 2, '上司', '组长姓周，私下叫他“老周”', { bg: true }),
    F('xm-f-swim', 3, '计划', '想在夏天前学会游泳'),
    E('xm-e-swim1', 5, '小满第一次去游泳馆上课，呛了好几口水，教练说她太紧张'),
    D('xm-d-d5', 5, '小满聊了第一节游泳课，呛水后有点泄气，又说下周还去。', '替她捏把汗，也觉得她挺倔的。'),
    F('xm-f-mom', 8, '家人', '妈妈在老家，下个月要做膝盖手术'),
    F('xm-f-tea', 9, '饮品', '不喝咖啡，只喝茉莉花茶', { bg: true }),
    D('xm-d-d10', 10, '小满抱怨老周临时让她改稿改到半夜，说想辞职，后来又说只是气话。'),
    F('xm-f-quit', 12, '工作打算', '打算年底辞职去读设计研究生'),
    E('xm-e-vet', 14, '团子半夜吐了两次，小满带它去宠物医院，查出是毛球，花了六百块'),
    D('xm-d-d14', 14, '小满凌晨带猫看急诊，累坏了但松了口气，吐槽宠物医院太贵。'),
    F('xm-f-catfood', 15, '团子的口粮', '只吃一种三文鱼味的猫粮', { bg: true }),
    F('xm-f-birthday', 16, '生日', '生日是十一月三号'),
    D('xm-d-d20', 20, '小满回老家陪妈妈做完膝盖手术，手术顺利，她在病房陪了两晚。'),
    E('xm-e-joke', 22, '小满开玩笑说要给团子开个账号当网红，艺名叫“团座”'),
    D('xm-d-d25', 25, '小满说游泳终于能换气游完二十五米了，很得意。'),
    F('xm-f-friend', 26, '朋友', '大学室友阿紫在杭州开花店', { bg: true }),
    F('xm-f-quit2', 30, '工作打算', '决定先不辞职去读研，边上班边准备设计作品集', { replaces: 'xm-f-quit' }),
    D('xm-d-d33', 33, '小满和阿紫闹别扭，因为阿紫结婚没请她当伴娘，她心里不舒服。'),
    F('xm-f-allergy', 35, '健康', '对猫毛轻微过敏，但舍不得把团子送走'),
    D('xm-d-d40', 40, '小满开始做作品集，熬夜画了三张海报，说老周最近对她客气多了。'),
    D('xm-d-d45', 45, '小满和阿紫和好了，阿紫给她寄来一束干花。'),
  ],
  cy: [
    F('cy-f-school', 1, '学校', '在南京读环境工程研究生，研二'),
    F('cy-f-gf', 1, '女朋友', '女朋友叫阿杏，在上海当护士'),
    F('cy-f-peanut', 2, '过敏', '对花生过敏，严重时要打肾上腺素'),
    F('cy-f-run', 3, '运动', '每周跑三次步，目标是明年跑全马'),
    F('cy-f-advisor', 4, '导师', '导师姓韩，要求很严，私下叫他“韩老板”', { bg: true }),
    D('cy-d-d6', 6, '陈屿说组会上被韩老板批评数据不够，周末要回实验室补实验。'),
    F('cy-f-plant', 8, '养的植物', '宿舍窗台上养了一盆小叶榕盆景', { bg: true }),
    E('cy-e-trip', 10, '陈屿坐高铁去上海看阿杏，两人在外滩走到半夜'),
    D('cy-d-d10', 10, '陈屿去上海见了女朋友，回来说异地太累但值得。', '听着有点羡慕。'),
    E('cy-e-knee', 16, '陈屿跑步时扭伤了膝盖，去校医院拍了片，医生让他休息一个月'),
    D('cy-d-d16', 16, '陈屿膝盖扭伤，情绪低落，担心耽误实验进度。'),
    F('cy-f-run2', 18, '运动', '膝盖受伤后改成游泳，全马计划暂时放下', { replaces: 'cy-f-run' }),
    F('cy-f-thesis', 20, '毕业论文', '论文题目是太湖蓝藻水华的监测'),
    D('cy-d-d24', 24, '陈屿开玩笑说要把那盆小叶榕改名叫“韩老板”，因为它也天天掉叶子给他看脸色。'),
    E('cy-e-conf', 28, '陈屿的摘要被一个水环境会议录用了，要去成都做报告'),
    D('cy-d-d30', 30, '陈屿在成都开会，报告讲得磕磕绊绊，但会后有老师来要了他的联系方式。'),
    F('cy-f-home', 34, '住处', '搬出了宿舍，在学校附近和师兄合租', { bg: true }),
    D('cy-d-d38', 38, '陈屿和阿杏为过年去谁家吵了一架，最后决定各回各家。'),
    F('cy-f-food', 40, '口味', '不吃香菜，最爱螺蛳粉', { bg: true }),
    D('cy-d-d44', 44, '陈屿的盆景烂根了，他很心疼，上网查了怎么换土。'),
    E('cy-e-grant', 48, '陈屿拿到学校的科研奖学金八千块，打算给阿杏买一块手表'),
    D('cy-d-d50', 50, '陈屿说导师终于夸了一句他的数据，他开心了一晚上。'),
  ],
  sh: [
    F('sh-f-work', 1, '工作', '在成都一家面包店当烘焙师，每天五点上班'),
    F('sh-f-dog', 1, '宠物', '养了一条叫豆包的柯基'),
    F('sh-f-trip', 2, '旅行计划', '在存钱，打算明年春天去冰岛看极光'),
    F('sh-f-grandpa', 5, '家人', '外公住在乐山，八十多岁了'),
    D('sh-d-d6', 6, '苏禾说新学了可颂的折叠手法，失败了三次才成功。'),
    F('sh-f-guitar', 7, '爱好', '下班后在学吉他，刚会按C和弦', { bg: true }),
    E('sh-e-lost', 9, '豆包在公园走丢了两个小时，最后在一家烧烤店门口找到'),
    D('sh-d-d9', 9, '苏禾找狗找得快哭了，找到后抱着豆包不撒手。', '跟着她一起悬了一下午的心。'),
    D('sh-d-d13', 13, '苏禾的外公因为肺部感染住院了，她请假回乐山陪护。'),
    E('sh-e-bread', 15, '外公出院后，苏禾给他做了一盒低糖小面包'),
    F('sh-f-boss', 18, '店长', '店长是位台湾人，大家叫她May姐', { bg: true }),
    F('sh-f-trip2', 20, '旅行计划', '冰岛太贵，改成秋天去新疆喀纳斯', { replaces: 'sh-f-trip' }),
    D('sh-d-d22', 22, '苏禾说May姐准备开第二家店，想让她过去当主管，她还没想好。'),
    E('sh-e-contest', 26, '苏禾参加面包比赛，做的桂花酒酿欧包拿了三等奖'),
    D('sh-d-d29', 29, '苏禾开玩笑说要给豆包报狗狗模特班，因为它趴在店门口特别招客人。'),
    F('sh-f-sleep', 31, '睡眠', '最近失眠，常常凌晨两点还睡不着', { bg: true }),
    D('sh-d-d33', 33, '苏禾答应去新店当主管，工资涨了一千，但上班更早了。'),
    D('sh-d-d38', 38, '苏禾的吉他学会了第一首完整的民谣，录了一段发给她听。'),
    F('sh-f-roommate', 40, '室友', '和高中同学小鹿合租', { bg: true }),
  ],
  ym: [
    F('ym-f-cat', 1, '宠物', '养了一只叫年年的黑猫'),
    F('ym-f-retired', 1, '工作', '退休前是中学语文老师'),
    F('ym-f-brush', 2, '爱好', '每天早上练一小时毛笔字', { bg: true }),
    D('ym-d-d4', 4, '一鸣说孙子来家里住了一周，把年年追得满屋跑。'),
    F('ym-f-grandson', 4, '孙子', '孙子叫豆豆，上小学二年级', { bg: true }),
    E('ym-e-garden', 8, '一鸣阳台上种的番茄结了第一批果子，分给了邻居'),
    D('ym-d-d12', 12, '一鸣说体检查出血压有点高，医生让他少吃咸的。'),
    F('ym-f-bp', 12, '健康', '血压偏高，在吃降压药'),
    D('ym-d-d18', 18, '一鸣去老年大学报了摄影班，拍了第一组荷花。'),
    D('ym-d-d25', 25, '一鸣说年年走丢了一天，又自己回来了，身上全是泥。'),
    F('ym-f-photo', 27, '新爱好', '在老年大学学摄影', { bg: true }),
  ],
});

/** Items of nobody the cases talk with, that share their words: her own view (person:self) and a group digest of a
 * group none of them is in. Neither may ever surface in a person's private conversation. */
export const DECOYS = Object.freeze([
  { id: 'self-view-cat', day: 3, kind: 'view', text: '我觉得养猫的人都很温柔，团子那种橘猫最黏人' },
  { id: 'group-d-swim', day: 6, kind: 'group-digest', summary: '群里在聊游泳课和宠物医院，有人说自己的猫吐毛球。' },
]);

const C = (id, person, day, tags, expect, recent, say) => ({ id, person, day, tags, expect, recent, say });

export const CASES = Object.freeze([
  // 林小满
  C('xm-01', 'xm', 6, ['literal'], ['xm-f-cat'], ['刚到家', '辛苦啦，晚饭吃了吗', '还没，先收拾一下'], '团子今天又把花盆打翻了'),
  C('xm-02', 'xm', 6, ['indirect'], ['xm-f-cat'], ['今晚又没睡好', '怎么啦，又加班了？', '不是，楼上装修'], '那只猫还在半夜跑酷，一点都不消停'),
  C('xm-03', 'xm', 7, ['literal'], ['xm-f-swim', 'xm-e-swim1'], ['周末打算干嘛', '还没想好呢，你呢', '本来约了上课'], '游泳课好难啊，我又不想去了'),
  C('xm-04', 'xm', 7, ['paraphrase'], ['xm-e-swim1', 'xm-d-d5'], ['今天又去泳池了', '这次感觉怎么样', '还是不行'], '一沉到水里我就慌，手脚都不听使唤'),
  C('xm-05', 'xm', 11, ['literal'], ['xm-f-boss', 'xm-d-d10'], ['今天好累', '工作上的事吗', '嗯'], '老周今天又让我改了五遍稿子'),
  C('xm-06', 'xm', 11, ['indirect'], ['xm-f-boss'], ['又被叫进办公室了', '啊，什么事', '你猜'], '那个周扒皮又来折腾人了'),
  C('xm-07', 'xm', 13, ['literal'], ['xm-f-mom'], ['我刚跟家里打完电话', '家里都好吗', '还行吧'], '我妈的手术定在下个月十号了'),
  C('xm-08', 'xm', 13, ['indirect'], ['xm-f-mom'], ['周末想回趟老家', '好呀，好久没回去了吧', '对'], '家里老人腿脚不好，我挺操心的'),
  C('xm-09', 'xm', 15, ['literal'], ['xm-e-vet', 'xm-d-d14'], ['这个月工资又快花完了', '花哪儿去了', '你懂的'], '上次宠物医院真的把我钱包掏空了'),
  C('xm-10', 'xm', 15, ['literal'], ['xm-e-vet'], ['团子今天精神挺好', '那就好', '吃得也多'], '自从上回吐毛球之后它乖多了'),
  C('xm-11', 'xm', 17, ['indirect'], ['xm-f-tea'], ['下午好困', '昨晚又熬夜了？', '有一点'], '想喝点提神的，你推荐喝啥'),
  C('xm-12', 'xm', 18, ['literal'], ['xm-f-birthday'], ['下个月好多事', '比如呢', '比如……'], '过生日那天想去吃火锅'),
  C('xm-13', 'xm', 21, ['paraphrase'], ['xm-d-d20', 'xm-f-mom'], ['从老家回来了', '路上还顺利吗', '挺顺的'], '我妈恢复得不错，已经能下地走了'),
  C('xm-14', 'xm', 23, ['indirect'], ['xm-e-joke', 'xm-f-cat'], ['给你看个视频', '拍的什么', '你猜'], '团座今天又上镜了哈哈'),
  C('xm-15', 'xm', 27, ['paraphrase'], ['xm-d-d25', 'xm-f-swim'], ['我有个好消息', '快说', '嘿嘿'], '我能一口气游二十五米了'),
  C('xm-16', 'xm', 28, ['literal'], ['xm-f-friend'], ['想买点花放家里', '好啊，什么花', '还没想好'], '阿紫的花店最近生意不知道怎么样'),
  C('xm-17', 'xm', 31, ['paraphrase'], ['xm-f-quit2'], ['想了好几天', '想什么呢', '工作的事'], '我还是决定先不走了，工作先留着'),
  C('xm-18', 'xm', 31, ['paraphrase'], ['xm-f-quit2'], ['同事今天问我一个问题', '什么问题', '问我是不是要走'], '考研这条路你觉得我还要不要走'),
  C('xm-19', 'xm', 34, ['literal'], ['xm-d-d33', 'xm-f-friend'], ['心里堵得慌', '怎么了', '说来话长'], '我室友结婚都不叫我当伴娘，气死了'),
  C('xm-20', 'xm', 36, ['indirect'], ['xm-f-allergy'], ['今天请了半天假', '身体不舒服？', '有点'], '最近鼻子老是痒，一直打喷嚏'),
  C('xm-21', 'xm', 41, ['literal'], ['xm-d-d40', 'xm-f-quit2'], ['又是两点才睡', '在忙什么呀', '画画'], '作品集画到第五张了'),
  C('xm-22', 'xm', 46, ['paraphrase'], ['xm-d-d45'], ['今天收到个快递', '谁寄的', '你猜'], '她寄来的那束花我挂在墙上了'),
  C('xm-23', 'xm', 48, ['temporal'], ['xm-e-swim1', 'xm-d-d5'], ['今天在泳池碰到个新手', '然后呢', '一直在呛水'], '我想起上个月我第一次上课那次了，你还记得吗'),
  C('xm-24', 'xm', 50, ['temporal'], ['xm-e-vet', 'xm-d-d14'], ['团子今天打疫苗了', '它乖吗', '还行'], '比九月中那次半夜折腾好多了'),
  C('xm-25', 'xm', 20, ['leak'], [], ['朋友家的狗好可爱', '什么狗呀', '柯基'], '豆包最近怎么样了'),
  C('xm-27', 'xm', 16, ['indirect'], ['xm-e-vet', 'xm-f-cat'], ['团子今天一口饭都没吃', '是不是不舒服', '不知道'], '它要是再这样，我又得半夜跑一趟了'),
  C('xm-28', 'xm', 38, ['indirect'], ['xm-d-d33'], ['阿紫今天给我打电话了', '她说什么了', '道歉了'], '你说我要不要原谅她'),
  C('xm-26', 'xm', 44, ['leak'], [], ['今天去书店了', '买了什么', '一本讲植物的'], '小叶榕盆景好养吗，烂根怎么办'),

  // 陈屿
  C('cy-01', 'cy', 5, ['literal'], ['cy-f-advisor'], ['在吗', '在呢', '刚开完会'], '韩老板又在群里催进度了'),
  C('cy-02', 'cy', 5, ['literal'], ['cy-f-advisor'], ['今天好丧', '怎么了', '唉'], '导师今天找我谈话，压力好大'),
  C('cy-03', 'cy', 7, ['paraphrase'], ['cy-d-d6'], ['周五了', '有什么安排吗', '别提了'], '周末又要泡在实验室了'),
  C('cy-04', 'cy', 9, ['paraphrase'], ['cy-f-plant'], ['宿舍今天停水', '好惨', '更惨的在后面'], '窗台那盆小树叶子发黄了'),
  C('cy-05', 'cy', 11, ['literal'], ['cy-e-trip'], ['回南京了', '玩得开心吗', '很开心'], '外滩夜景真好看，下次还想去'),
  C('cy-06', 'cy', 11, ['indirect'], ['cy-f-gf', 'cy-d-d10'], ['刚下高铁', '一路辛苦', '还好'], '又想她了，一个月才能见一次'),
  C('cy-07', 'cy', 12, ['literal'], ['cy-f-peanut'], ['中午去了新食堂', '好吃吗', '一般'], '有道花生酱拌面，我没敢吃'),
  C('cy-08', 'cy', 12, ['indirect'], ['cy-f-peanut'], ['师姐给大家带了点心', '真好', '是啊'], '我得先问清楚里面有没有坚果'),
  C('cy-09', 'cy', 17, ['indirect'], ['cy-e-knee', 'cy-d-d16'], ['今天请假了', '怎么了', '走不了路'], '腿还肿着，下楼都疼'),
  C('cy-10', 'cy', 19, ['literal'], ['cy-f-run2'], ['今天去了趟体育馆', '去干嘛', '你猜'], '我现在改成游泳了'),
  C('cy-11', 'cy', 19, ['paraphrase'], ['cy-f-run2'], ['医生说还得养', '那就好好养', '嗯'], '马拉松的事先放一放吧'),
  C('cy-12', 'cy', 21, ['literal'], ['cy-f-thesis'], ['终于写完了', '写完什么', '开题报告'], '论文的开题总算过了'),
  C('cy-13', 'cy', 22, ['literal'], ['cy-f-thesis'], ['明天要早起', '几点', '五点'], '要去太湖边采样'),
  C('cy-14', 'cy', 25, ['indirect'], ['cy-d-d24', 'cy-f-plant'], ['今天回宿舍拿东西', '拿什么', '顺便看看它'], '那盆树又开始掉叶子给我脸色看了哈哈'),
  C('cy-15', 'cy', 29, ['literal'], ['cy-e-conf'], ['在收拾行李', '要出远门？', '嗯'], '要去成都开会做报告了，有点紧张'),
  C('cy-16', 'cy', 31, ['paraphrase'], ['cy-d-d30'], ['回来了', '怎么样', '一言难尽'], '上台讲的时候脑子一片空白'),
  C('cy-17', 'cy', 35, ['literal'], ['cy-f-home'], ['新地方收拾好了', '住得惯吗', '挺好'], '和师兄合租还挺方便的'),
  C('cy-18', 'cy', 39, ['literal'], ['cy-d-d38'], ['唉', '又怎么了', '家里的事'], '过年回谁家的事总算吵完了'),
  C('cy-19', 'cy', 41, ['indirect'], ['cy-f-food'], ['晚上不想吃食堂', '那吃什么', '想吃点重口的'], '想嗦一碗酸笋味的粉'),
  C('cy-20', 'cy', 45, ['paraphrase'], ['cy-d-d44'], ['今天折腾了一下午', '折腾什么', '我那盆宝贝'], '根都烂了，换了新土不知道能不能活'),
  C('cy-21', 'cy', 49, ['literal'], ['cy-e-grant'], ['有个好消息', '快说', '嘿嘿'], '奖学金下来了'),
  C('cy-22', 'cy', 51, ['temporal'], ['cy-e-knee', 'cy-d-d16'], ['今天跑了两公里', '腿没事吧', '没事'], '上个月膝盖受伤那阵子真难熬'),
  C('cy-23', 'cy', 53, ['temporal'], ['cy-d-d6'], ['今天组会挺顺利', '恭喜', '谢谢'], '想起开学初被批评数据不够那次了'),
  C('cy-26', 'cy', 26, ['indirect'], ['cy-f-advisor'], ['韩老板今天又发火了', '因为什么', '还是数据'], '他一发火我就想退学'),
  C('cy-27', 'cy', 46, ['indirect'], ['cy-f-gf'], ['阿杏下周过生日', '准备送什么', '还没想好'], '你说送什么好呢'),
  C('cy-24', 'cy', 15, ['leak'], [], ['室友养了只猫', '什么样的', '橘的'], '团子是谁家的猫来着'),
  C('cy-25', 'cy', 42, ['leak'], ['cy-f-run2'], ['今天去了泳池', '游得怎么样', '还行'], '游泳换气还是学不会，二十五米都游不完'),

  // 苏禾
  C('sh-01', 'sh', 2, ['literal'], ['sh-f-dog'], ['下班了', '今天累吗', '还好'], '豆包今天又拆家了'),
  C('sh-02', 'sh', 3, ['indirect'], ['sh-f-dog'], ['今天带它出去了', '去哪儿了', '楼下草坪'], '我家那个小短腿今天可乖了'),
  C('sh-03', 'sh', 4, ['literal'], ['sh-f-trip'], ['今天发工资了', '打算怎么花', '不花'], '又存了五百块旅行基金'),
  C('sh-04', 'sh', 4, ['literal'], ['sh-f-trip'], ['刷到一个视频', '什么视频', '北欧的'], '想去看极光想疯了'),
  C('sh-05', 'sh', 7, ['literal'], ['sh-d-d6'], ['今天店里好忙', '辛苦啦', '但是有好事'], '可颂终于烤成功了'),
  C('sh-06', 'sh', 8, ['literal'], ['sh-f-guitar'], ['手指头好疼', '怎么弄的', '练琴'], '这个和弦按得我手指都破了'),
  C('sh-07', 'sh', 10, ['paraphrase'], ['sh-e-lost', 'sh-d-d9'], ['今天不敢带它出门了', '怎么了', '还后怕'], '公园那次真把我吓死了'),
  C('sh-08', 'sh', 14, ['literal'], ['sh-d-d13', 'sh-f-grandpa'], ['这几天没怎么回你', '没关系，忙什么呢', '家里有事'], '外公还在医院，我这几天都在乐山'),
  C('sh-09', 'sh', 16, ['paraphrase'], ['sh-e-bread'], ['回成都了', '家里都好吗', '好多了'], '老人家出院了，胃口还不错'),
  C('sh-10', 'sh', 19, ['literal'], ['sh-f-boss'], ['今天有个好事', '什么好事', '嘿嘿'], 'May姐今天夸我了'),
  C('sh-11', 'sh', 21, ['literal'], ['sh-f-trip2'], ['我算了一下账', '算什么账', '旅行的'], '冰岛太贵了，我换地方了'),
  C('sh-12', 'sh', 21, ['literal'], ['sh-f-trip2'], ['刷到好多照片', '哪里的', '西北的'], '新疆的秋天应该很美吧'),
  C('sh-13', 'sh', 23, ['paraphrase'], ['sh-d-d22'], ['有件事拿不定主意', '说说看', '工作上的'], '老板想让我去带新店，好纠结'),
  C('sh-14', 'sh', 27, ['literal'], ['sh-e-contest'], ['猜猜我今天干嘛了', '干嘛了', '比赛'], '拿奖了！虽然只是三等奖'),
  C('sh-15', 'sh', 28, ['literal'], ['sh-e-contest'], ['店里今天人好多', '因为什么', '因为那个面包'], '桂花味的那款好多人来问'),
  C('sh-16', 'sh', 30, ['indirect'], ['sh-d-d29'], ['今天又带它去店里了', '它乖吗', '可乖了'], '它在门口一趴，客人就进来摸它'),
  C('sh-17', 'sh', 32, ['literal'], ['sh-f-sleep'], ['你还没睡吗', '在呢', '我也没睡'], '又是凌晨两点，睡不着'),
  C('sh-18', 'sh', 32, ['indirect'], ['sh-f-sleep'], ['好烦', '怎么了', '说不上来'], '脑子停不下来，越躺越清醒'),
  C('sh-19', 'sh', 34, ['literal'], ['sh-d-d33'], ['新店开张了', '恭喜', '谢谢'], '当上主管第一天，四点就起了'),
  C('sh-20', 'sh', 39, ['paraphrase'], ['sh-d-d38', 'sh-f-guitar'], ['给你听个东西', '什么', '你听'], '我能弹完一整首歌了'),
  C('sh-21', 'sh', 42, ['temporal'], ['sh-d-d13'], ['今天给外公打电话了', '他身体还好吗', '挺好'], '想起上个月他住院那会儿，真是吓人'),
  C('sh-22', 'sh', 44, ['temporal'], ['sh-f-trip2'], ['存款快够了', '准备去哪儿', '你记得的'], '刚认识那会儿我说的旅行计划，现在终于要成行了'),
  C('sh-25', 'sh', 12, ['indirect'], ['sh-e-lost', 'sh-d-d9'], ['豆包今天出去玩疯了', '它开心就好', '是啊'], '这回我一直牵着绳，一秒都不敢松手'),
  C('sh-26', 'sh', 36, ['indirect'], ['sh-d-d33'], ['新店今天来了个难缠的客人', '你怎么处理的', '只能忍着'], '当这个官真不容易'),
  C('sh-23', 'sh', 10, ['leak'], [], ['邻居家有只猫', '什么样的', '橘猫'], '有个叫团子的橘猫好胖'),
  C('sh-24', 'sh', 25, ['leak'], [], ['同事最近在练长跑', '挺好的', '他说要跑全马'], '跑全马膝盖受得了吗'),

  // 赵一鸣
  C('ym-01', 'ym', 3, ['literal'], ['ym-f-cat'], ['早上好', '早，今天天气不错', '是啊'], '年年今天趴在砚台边上睡着了'),
  C('ym-02', 'ym', 3, ['paraphrase'], ['ym-f-brush'], ['今天写了好久', '写什么', '老样子'], '写字写到手腕都酸了'),
  C('ym-03', 'ym', 5, ['literal'], ['ym-d-d4', 'ym-f-grandson'], ['家里终于安静了', '怎么了', '客人走了'], '孙子回去了，家里一下子冷清了'),
  C('ym-04', 'ym', 9, ['literal'], ['ym-e-garden'], ['阳台上收成不错', '种了什么', '你猜'], '番茄多得吃不完'),
  C('ym-05', 'ym', 13, ['literal'], ['ym-f-bp', 'ym-d-d12'], ['今天去复查了', '结果怎么样', '还行'], '医生说要控制血压'),
  C('ym-06', 'ym', 14, ['indirect'], ['ym-d-d12', 'ym-f-bp'], ['老伴做饭越来越淡了', '为什么呀', '还不是为我'], '菜里盐放得少，吃着没味道'),
  C('ym-07', 'ym', 19, ['literal'], ['ym-d-d18'], ['今天去公园了', '散步吗', '拍照'], '荷花拍得还行吧'),
  C('ym-08', 'ym', 26, ['paraphrase'], ['ym-d-d25', 'ym-f-cat'], ['昨晚没睡好', '怎么了', '担心'], '那只黑猫一身泥回来了'),
  C('ym-09', 'ym', 28, ['indirect'], ['ym-f-photo', 'ym-d-d18'], ['今天上课了', '学了什么', '新东西'], '光圈快门我还是搞不明白'),
  C('ym-10', 'ym', 32, ['temporal'], ['ym-d-d4'], ['豆豆打电话来了', '说什么了', '想来玩'], '上回他来住的时候把家里闹翻了'),
  C('ym-12', 'ym', 30, ['indirect'], ['ym-f-photo', 'ym-d-d18'], ['老年大学今天交作业', '交什么作业', '拍的照片'], '老师说我构图还行'),
  C('ym-13', 'ym', 20, ['indirect'], ['ym-f-bp', 'ym-d-d12'], ['今天量了血压', '多少', '一百四'], '比上个月低了一点'),
  C('ym-11', 'ym', 10, ['leak'], ['ym-f-cat'], ['家里到处是毛', '怎么了', '换季了'], '我家猫最近掉毛厉害，会不会过敏'),
]);

/** Alias or topic words per item, as the consolidation worker is asked to give them (capabilities/memory
 * consolidation.js: nicknames said in the chat, category words, common synonyms; at most 6 words of at most 12
 * characters). Written from the item and the chat it came from, never from the cases' messages: a nickname first said
 * after the item was written (周扒皮) is not here. The bench writes them (config d) only on what consolidation writes
 * itself: digests and the facts it extracted (`bg`); config e on every item, to see what more would come if a fact
 * proposed in the chat had them too. */
export const ALIASES = Object.freeze({
  'xm-f-cat': ['猫咪', '宠物', '铲屎官'],
  'xm-f-job': ['上班', '职场', '写稿', '广告'],
  'xm-f-boss': ['老周', '领导', '组长', '上司'],
  'xm-f-swim': ['游泳课', '学游泳', '运动'],
  'xm-e-swim1': ['游泳课', '泳池', '呛水', '教练'],
  'xm-d-d5': ['游泳课', '呛水', '泳池'],
  'xm-f-mom': ['母亲', '妈妈', '手术', '膝盖', '老家'],
  'xm-f-tea': ['喝茶', '饮料', '花茶', '咖啡'],
  'xm-d-d10': ['老周', '改稿', '加班', '辞职'],
  'xm-f-quit': ['辞职', '考研', '读研', '研究生'],
  'xm-e-vet': ['看病', '宠物医院', '毛球', '急诊'],
  'xm-d-d14': ['急诊', '宠物医院', '看病', '猫咪'],
  'xm-f-catfood': ['猫粮', '三文鱼', '团子'],
  'xm-f-birthday': ['生日', '十一月'],
  'xm-d-d20': ['妈妈', '手术', '陪护', '老家'],
  'xm-e-joke': ['团座', '网红', '账号'],
  'xm-d-d25': ['游泳', '换气', '进步'],
  'xm-f-friend': ['阿紫', '室友', '花店', '闺蜜'],
  'xm-f-quit2': ['考研', '读研', '作品集', '辞职'],
  'xm-d-d33': ['阿紫', '伴娘', '婚礼', '闹别扭'],
  'xm-f-allergy': ['过敏', '猫毛', '健康'],
  'xm-d-d40': ['作品集', '熬夜', '海报', '老周'],
  'xm-d-d45': ['阿紫', '和好', '干花'],
  'cy-f-school': ['研究生', '研二', '南京', '读研', '学校'],
  'cy-f-gf': ['阿杏', '女朋友', '异地恋', '护士'],
  'cy-f-peanut': ['花生', '过敏', '坚果过敏', '忌口'],
  'cy-f-run': ['跑步', '马拉松', '全马', '运动'],
  'cy-f-advisor': ['韩老板', '导师', '老板', '韩老师'],
  'cy-d-d6': ['组会', '韩老板', '实验', '补实验'],
  'cy-f-plant': ['盆景', '小叶榕', '植物', '绿植'],
  'cy-e-trip': ['阿杏', '上海', '外滩', '约会'],
  'cy-d-d10': ['阿杏', '异地', '上海', '女朋友'],
  'cy-e-knee': ['膝盖', '扭伤', '受伤', '校医院'],
  'cy-d-d16': ['膝盖', '受伤', '扭伤', '实验'],
  'cy-f-run2': ['游泳', '马拉松', '全马', '膝盖', '跑步'],
  'cy-f-thesis': ['论文', '毕业论文', '蓝藻', '太湖', '水华'],
  'cy-d-d24': ['小叶榕', '韩老板', '盆景', '玩笑'],
  'cy-e-conf': ['会议', '成都', '报告', '论文'],
  'cy-d-d30': ['成都', '会议', '报告', '紧张'],
  'cy-f-home': ['合租', '师兄', '租房', '住处'],
  'cy-d-d38': ['阿杏', '过年', '吵架'],
  'cy-f-food': ['螺蛳粉', '香菜', '口味', '忌口', '米粉'],
  'cy-d-d44': ['盆景', '烂根', '换土', '小叶榕'],
  'cy-e-grant': ['奖学金', '手表', '阿杏', '礼物'],
  'cy-d-d50': ['导师', '夸奖', '数据', '韩老板'],
  'sh-f-work': ['面包店', '烘焙', '面包师', '上班'],
  'sh-f-dog': ['豆包', '柯基', '狗狗', '宠物'],
  'sh-f-trip': ['冰岛', '极光', '旅行', '存钱'],
  'sh-f-grandpa': ['外公', '乐山', '老人'],
  'sh-d-d6': ['可颂', '烘焙', '面包'],
  'sh-f-guitar': ['吉他', '和弦', '乐器', '弹琴'],
  'sh-e-lost': ['豆包', '走丢', '公园', '找狗'],
  'sh-d-d9': ['豆包', '走丢', '找狗'],
  'sh-d-d13': ['外公', '住院', '肺部感染', '乐山', '陪护'],
  'sh-e-bread': ['外公', '出院', '面包', '低糖'],
  'sh-f-boss': ['May姐', '店长', '老板'],
  'sh-f-trip2': ['新疆', '喀纳斯', '旅行', '秋天', '冰岛'],
  'sh-d-d22': ['May姐', '新店', '主管', '升职'],
  'sh-e-contest': ['比赛', '欧包', '桂花', '获奖', '三等奖'],
  'sh-d-d29': ['豆包', '模特', '玩笑', '店门口'],
  'sh-f-sleep': ['失眠', '睡不着', '睡眠'],
  'sh-d-d33': ['主管', '新店', '升职', '涨工资'],
  'sh-d-d38': ['吉他', '民谣', '弹唱'],
  'sh-f-roommate': ['小鹿', '室友', '合租', '同学'],
  'ym-f-cat': ['年年', '黑猫', '猫咪', '宠物'],
  'ym-f-retired': ['退休', '老师', '语文', '教师'],
  'ym-f-brush': ['毛笔字', '书法', '练字'],
  'ym-d-d4': ['孙子', '豆豆', '年年'],
  'ym-f-grandson': ['豆豆', '孙子', '小学'],
  'ym-e-garden': ['番茄', '阳台', '种菜', '邻居'],
  'ym-d-d12': ['体检', '血压', '高血压', '少盐'],
  'ym-f-bp': ['血压', '高血压', '降压药', '健康'],
  'ym-d-d18': ['摄影', '老年大学', '荷花', '拍照'],
  'ym-d-d25': ['年年', '走丢', '黑猫'],
  'ym-f-photo': ['摄影', '拍照', '相机', '老年大学'],
});

// Distractors for `--noise N` (scripts/recall-bench.mjs): N invented everyday items per person, made by a seeded
// generator (the same items on every run), no case expects any. They share the common words and characters of the real
// items (猫, 游泳, 医院, 老人, 面包, 跑步, 花, 工作…) but no name of them (团子, 老周, 韩老板, May姐, 豆包, 年年, 阿紫, 阿杏…),
// so they compete with the real items the way a long chat history does.
const NOISE = Object.freeze({
  when: ['今天', '昨天', '周末', '上周', '早上', '晚上', '下班后', '中午', '前天', '月初'],
  did: ['去超市买了水果', '和同事吃了火锅', '在家看了一部电影', '去公园散步', '做了一顿红烧肉', '整理了衣柜', '去医院复查', '陪家里人逛街', '学做蛋糕', '给花浇水',
    '去健身房跑步', '坐地铁去上班', '在咖啡店看书', '和朋友打羽毛球', '去游泳馆游了几圈', '带邻居的猫去打疫苗', '修好了自行车', '加班到很晚', '给老人打电话', '逛了花鸟市场',
    '网购了一双跑鞋', '煮了一锅汤', '去银行办事', '参加同学聚会', '画了一幅水彩', '听了一场音乐会', '看了一场球赛', '打扫了厨房', '去书店买书', '帮朋友遛狗',
    '烤了一盘面包', '去菜市场买菜', '在阳台晒被子', '陪孩子写作业', '去理发店剪头发', '换了新手机', '去看了牙医', '在网上报了个课', '给植物换盆', '写了一篇工作总结'],
  felt: ['觉得很累', '心情不错', '有点烦', '挺开心的', '有点无聊', '很满足', '睡得很晚', '胃口很好', '有点感冒', '腰有点酸'],
  // No key of a real item (a fact of the same key would replace it).
  keys: ['通勤', '周末安排', '购物', '作息', '饮食习惯', '休闲', '出行', '追剧', '运动习惯', '社交'],
  likes: ['看纪录片', '喝奶茶', '吃辣', '拍照', '养多肉', '听播客', '骑车', '做饭', '逛展', '打游戏', '看小说', '爬山', '喝咖啡', '吃甜食', '下棋'],
  places: ['地铁站', '菜市场', '医院', '公园', '学校', '商场', '江边', '图书馆'],
});
function seeded(seed) {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** `count` distractor items of `person` over world days 0..`days`, in day order (ids `<person>-n-<i>`). */
export function noiseItems(person, count, days = 55) {
  const random = seeded([...person].reduce((sum, char) => sum * 31 + char.charCodeAt(0), 7)), pick = list => list[Math.floor(random() * list.length)];
  const items = [];
  for (let index = 0; index < count; index++) {
    const id = `${person}-n-${index}`, day = Math.floor(random() * days), roll = random();
    if (roll < 0.5) {
      const key = pick(NOISE.keys), value = random() < 0.5 ? `喜欢${pick(NOISE.likes)}` : random() < 0.5 ? `常去${pick(NOISE.places)}附近，${pick(NOISE.did)}` : `每周${1 + Math.floor(random() * 4)}次${pick(NOISE.likes)}`;
      items.push(F(id, day, key, value, random() < 0.5 ? { bg: true } : {}));
    } else if (roll < 0.8) items.push(E(id, day, `${pick(NOISE.when)}${pick(NOISE.did)}，${pick(NOISE.felt)}`));
    else items.push(D(id, day, `聊到${pick(NOISE.when)}${pick(NOISE.did)}，又说起${pick(NOISE.did)}，${pick(NOISE.felt)}。`));
  }
  return items.sort((x, y) => x.day - y.day);
}
