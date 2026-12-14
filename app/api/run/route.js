import { resolve } from 'node:path';
import { ConfigConflict, loadConfig } from '../../../src/config.mjs';
import { BatchAlreadyStarted, TaskDisabled, runAllTasks, runTaskNow } from '../../../src/jobs.mjs';
import { Busy, State } from '../../../src/state.mjs';
import { sortTasksByStartTime } from '../../task-order.mjs';
import { checkLocalRequest, configFile, json } from '../local.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const rerunIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export async function POST(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const data = await request.json().catch(() => null);
  const all = data?.all === true;
  if (typeof data?.revision !== 'string' || (all ? data.id !== undefined : !Number.isSafeInteger(data.id) || data.id < 1)) {
    return json({ error: '任务 ID 或配置版本无效。' }, 400);
  }
  if ((all || data.rerunId !== undefined) && (typeof data.rerunId !== 'string' || !rerunIdPattern.test(data.rerunId))) {
    return json({ error: '再次执行的请求标识无效。' }, 400);
  }

  try {
    const { schedule } = loadConfig(configFile, data.revision);
    const task = all ? undefined : schedule.find(({ id }) => id === data.id);
    if (all && !schedule.some((entry) => entry.enabled !== false)) return json({ error: '没有已启用的任务。' }, 400);
    if (!all && !task) return json({ error: '找不到这条任务。' }, 404);
    const directory = resolve(/* turbopackIgnore: true */ process.env.XHS_STATE_DIR || '.xhs');
    const state = new State(directory);
    try {
      const device = { binary: process.env.XHS_AGENT_DEVICE, serial: process.env.XHS_SERIAL };
      const runOptions = { rerunId: data.rerunId };
      return json(await state.exclusive(() => all
        ? runAllTasks(state, device, data.sortByStartTime === true ? sortTasksByStartTime(schedule) : schedule, runOptions)
        : runTaskNow(state, device, task, runOptions)));
    } finally {
      state.close();
    }
  } catch (error) {
    if (error instanceof Busy) return json({ error: '设备正在执行其他任务，请稍后重试。' }, 409);
    if (error instanceof ConfigConflict || error instanceof BatchAlreadyStarted || error instanceof TaskDisabled) {
      return json({ error: error.message }, 409);
    }
    return json({ error: error.message }, 500);
  }
}
