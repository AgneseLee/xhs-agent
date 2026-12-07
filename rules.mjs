import { createHash } from 'node:crypto';

const beijing = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
});

export function clock(now = new Date()) {
  const [day, time] = beijing.format(now).split(' ');
  return { day, time };
}

export function latestPublish(now) {
  const { day, time } = clock(now);
  return time >= '18:10:00' ? day : clock(new Date(now.getTime() - 86_400_000)).day;
}

export function normalize(value) {
  return value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
}

export function postId(author, title) {
  return createHash('sha256').update(JSON.stringify([normalize(author), normalize(title)])).digest('hex').slice(0, 20);
}

export function likes(label) {
  const match = /^(\d+(?:\.\d+)?)(万|千|[wk])?(\+)?$/iu.exec(label?.trim() ?? '');
  if (!match || (!match[2] && match[1].includes('.'))) return null;
  const scale = { 万: 10_000, 千: 1_000, w: 10_000, k: 1_000 };
  const multiplier = scale[match[2]?.toLowerCase()] ?? 1;
  const displayed = Number(match[1]) * multiplier;
  if (match[2]) {
    const precision = match[1].split('.')[1]?.length ?? 0;
    return Math.max(0, Math.floor(displayed - multiplier / (2 * 10 ** precision)));
  }
  return displayed;
}

export function topic(text) {
  if (/烤鸭|鸭脖|盐水鸭|周黑鸭|卤鸭|啤酒鸭|鸭肉|鸭血|兔头|兔肉|手撕兔|麻辣兔/u.test(text)) return null;
  if (/兔子|兔兔|小兔|兔叽|兔宝|侏儒兔|垂耳兔|养兔|🐰|🐇/u.test(text)) return 'rabbit';
  if (/鸭子|小鸭|鸭鸭|柯尔鸭|宠物鸭|鸭崽|养鸭|🦆/u.test(text)) return 'duck';
  if (/猫咪|猫猫|小猫|养猫|奶猫|橘猫|喵|🐈|🐱/u.test(text)) return 'cat';
  return null;
}

const commentCues = {
  rabbit: [
    [/给什么丢什么|给啥(?:都)?扔/u, '礼物全退，兔总只接受书面道歉', '兔总把和解礼原路退回了'],
    [/睡姿.*(?:落枕|奇怪|很差)|不会落枕/u, '兔兔睡得香，我替它担心落枕', '这睡姿得给枕头放个假'],
    [/赚(?:自己的?)?兔粮|工资管饭/u, '兔兔上班，工资按颗发吗', '这份工作的薪水是兔粮计件'],
    [/不想起床|赖床|再睡/u, '兔总申请再躺五分钟', '被窝里的兔兔拒绝起床'],
    [/打饱嗝|饱嗝/u, '饱嗝是兔大厨的五星好评'],
    [/吃播/u, '兔兔吃播我能看一下午', '点进来陪兔兔吃饭'],
    [/嚼|啃菜|吃草|吃饭/u, '吃得好认真哈哈哈', '这嚼嚼嚼谁顶得住'],
    [/每天亲|亲一百下|亲亲/u, '亲一百下也不嫌多🥹'],
    [/(?:看到|看见)脸.*脾气/u, '这张小脸一出场就消气了'],
    [/小脸|突脸/u, '镜头前这张脸谁顶得住'],
    [/揣手|收爪/u, '这小手一揣我就走不动了'],
    [/跺脚/u, '好的，兔总说了算'],
    [/耳朵.{0,5}(动|竖|转|抖)/u, '小雷达开机了'],
    [/缩成|兔球|团成/u, '好圆一颗兔球🥹'],
  ],
  duck: [
    [/(?:单腿|一只脚|一条腿).{0,10}(?:睡|打盹)|(?:睡觉|打盹).{0,10}(?:单腿|一只脚|一条腿)/u,
      '单腿站着还能睡这么稳哈哈', '鸭师傅睡觉都在练平衡'],
    [/走路|小碎步|散步/u, '谁懂这个小碎步啊', '这小步子自带节奏'],
    [/扎进水|扎猛子|潜水|入水/u, '鸭师傅这个入水满分', '鸭鸭入水比我还利索'],
    [/澡盆|浴盆|洗澡/u, '鸭师傅的澡盆好可爱'],
    [/嘎嘎|鸭鸭叫/u, '嘎嘎嘎，听懂了鸭！', '鸭语正在努力听译中'],
  ],
  cat: [
    [/雪地靴.{0,15}(?:剃|剪)|(?:剃|剪).{0,20}雪地靴/u, '毛衣脱了，雪地靴是最后的倔强'],
    [/偷吃|被抓包/u, '被抓包还这么理直气壮', '小猫的偷吃计划暴露了'],
    [/伸爪|试探/u, '先用猫爪测一下', '小爪子先探探路'],
    [/暖被窝|暖床/u, '小猫牌暖被窝申请一个'],
    [/猫猫树|猫猫.*结果/u, '这棵猫猫树我也想种🥹'],
    [/呼噜/u, '小猫发动机启动了', '这呼噜声也太催眠了'],
  ],
  general: [
    [/^(?=[\s\S]*速写)(?=[\s\S]*爆单)(?=[\s\S]*零食)/u, '说好接小零食，结果接了桌满汉全席'],
    [/^(?=[\s\S]*臭豆腐)(?=[\s\S]*爆(?:汤汁|汁))(?=[\s\S]*酸萝卜)/u, '豆腐负责爆汁，酸萝卜负责续碗'],
    [/护腮毛/u, '这护腮毛该单独出道了'],
  ],
};

export function commentFor(animal, text, used = new Set()) {
  const prose = text.split(/\r?\n/u).map((line) => line.split(/[#＃]/u, 1)[0]).join('\n');
  if (/正常吗|怎么办|求助|生病|不吃不喝|受伤|宠物医院/u.test(prose)) return null;
  for (const [pattern, ...variants] of [...(commentCues[animal] ?? []), ...commentCues.general]) {
    if (!pattern.test(prose)) continue;
    const comment = variants.find((phrase) => validComment(phrase) && !used.has(phrase));
    if (comment) return comment;
  }
  return null;
}

export function validComment(text) {
  const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  return typeof text === 'string' && text === text.trim() && !/[\r\n]/u.test(text)
    && text.length > 0 && [...graphemes.segment(text)].length < 20;
}

export function draftTime(label, now = new Date()) {
  const { day } = clock(now);
  const relative = /^(今天|昨天|前天)\s*(\d{1,2}:\d{2})$/u.exec(label);
  const absolute = /^(?:(\d{4})[-/.年])?(\d{1,2})[-/.月](\d{1,2})日?\s+(\d{1,2}:\d{2})$/u.exec(label);
  if (relative) {
    const offset = ['今天', '昨天', '前天'].indexOf(relative[1]);
    return Date.parse(clock(new Date(now.getTime() - offset * 86_400_000)).day
      + 'T' + relative[2].padStart(5, '0') + ':00+08:00');
  }
  if (!absolute) return NaN;
  const [, year, month, date, time] = absolute;
  const parse = (y) => Date.parse(`${y}-${month.padStart(2, '0')}-${date.padStart(2, '0')}T${time.padStart(5, '0')}:00+08:00`);
  const currentYear = Number(day.slice(0, 4));
  const timestamp = parse(year ?? currentYear);
  return !year && timestamp > now.getTime() ? parse(currentYear - 1) : timestamp;
}
