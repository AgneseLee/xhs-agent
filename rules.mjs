import { createHash } from 'node:crypto';

const beijing = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
});

export function clock(now = new Date()) {
  const [day, time] = beijing.format(now).split(' ');
  return { day, time };
}

export function scheduledSlot(now, starttime) {
  const { day } = clock(now);
  const today = Date.parse(`${day}T${starttime}:00+08:00`);
  const start = now >= today ? today : today - 86_400_000;
  return { day: start === today ? day : clock(new Date(start)).day, start };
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
