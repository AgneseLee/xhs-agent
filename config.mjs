import { readFileSync } from 'node:fs';

const configFile = new URL('./config.json', import.meta.url);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && Boolean(value.trim());
const isInteger = (value, min, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= min && value <= max;

function requireConfig(condition, field, expected) {
  if (!condition) throw new Error(`config.json 的 ${field} ${expected}`);
}

export function loadConfig(file = configFile) {
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取 config.json（${error.message}）`, { cause: error });
  }
  requireConfig(isObject(config), '根节点', '必须是对象');
  requireConfig(isInteger(config.checkIntervalSeconds, 1), 'checkIntervalSeconds', '必须为正整数');
  requireConfig(Array.isArray(config.schedule), 'schedule', '必须是数组');

  const ids = new Set();
  let hasPublish = false;
  for (const [index, task] of config.schedule.entries()) {
    const field = `schedule[${index}]`;
    requireConfig(isObject(task), field, '必须是对象');
    requireConfig(isInteger(task.id, 1) && !ids.has(task.id), `${field}.id`, '必须是唯一的正整数');
    ids.add(task.id);
    requireConfig(typeof task.starttime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(task.starttime),
      `${field}.starttime`, '必须是 HH:MM 格式的北京时间');
    requireConfig(isText(task.desc), `${field}.desc`, '必须是非空文本');
    requireConfig(['search', 'home', 'publish'].includes(task.type), `${field}.type`, '必须是 search、home 或 publish');
    if (task.type === 'publish') {
      requireConfig(!hasPublish, 'schedule', '每天最多配置一个 publish 任务');
      requireConfig(isInteger(task.yieldBeforeSeconds, 0, 86_399), `${field}.yieldBeforeSeconds`, '必须是当天范围内的非负秒数');
      hasPublish = true;
      continue;
    }

    const {
      actions, keyword, postCount,
      minLikes = 100, maxPages = 30, startWindowMinutes = 10, runWindowMinutes = 60,
    } = task;
    requireConfig(Array.isArray(actions) && actions.length > 0
      && actions.every((kind) => ['like', 'comment'].includes(kind))
      && new Set(actions).size === actions.length, `${field}.actions`, '必须是由 like、comment 组成的非空数组，动作不能重复');
    requireConfig(isInteger(postCount, 1), `${field}.postCount`, '必须是正整数');
    requireConfig(isInteger(minLikes, 0), `${field}.minLikes`, '必须是非负整数');
    requireConfig(isInteger(maxPages, 1), `${field}.maxPages`, '必须是正整数');
    requireConfig(isInteger(startWindowMinutes, 1, 1_440), `${field}.startWindowMinutes`, '必须在 1–1440 分钟之间');
    requireConfig(isInteger(runWindowMinutes, startWindowMinutes, 1_440),
      `${field}.runWindowMinutes`, '必须大于等于启动窗口且小于等于 1440 分钟');
    requireConfig(!Object.hasOwn(task, 'keywords'), `${field}.keywords`, '已改为单个 keyword');
    if (task.type === 'search') {
      requireConfig(isText(keyword) && keyword.trim() === keyword && keyword !== 'home',
        `${field}.keyword`, '必须是单个非空搜索词，不能是保留值 home');
    } else {
      requireConfig(keyword === undefined, `${field}.keyword`, '只适用于 search');
    }
    Object.assign(task, { minLikes, maxPages, startWindowMinutes, runWindowMinutes });
  }
  return config;
}
