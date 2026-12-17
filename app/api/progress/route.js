import { resolve } from 'node:path';
import { ConfigConflict, loadConfig } from '../../../src/config.mjs';
import { scheduleStatus } from '../../../src/jobs.mjs';
import { clock } from '../../../src/rules.mjs';
import { Busy, State } from '../../../src/state.mjs';
import { checkLocalRequest, configFile, json } from '../local.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function openState(options) {
  const directory = resolve(/* turbopackIgnore: true */ process.env.XHS_STATE_DIR || '.xhs');
  return new State(directory, options);
}

function progress(state, config, now) {
  return json({ ...scheduleStatus(state, config, now), executionLog: state.executionLog() });
}

export function GET(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  try {
    const config = loadConfig(configFile);
    const state = openState({ readOnly: true });
    try {
      state.db.exec('BEGIN');
      return progress(state, config);
    } finally {
      state.close();
    }
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

export async function POST(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const data = await request.json().catch(() => null);
  if (typeof data?.revision !== 'string') return json({ error: '配置版本无效。' }, 400);

  const action = data.action === undefined ? 'reset' : data.action;
  if (action !== 'reset' && action !== 'confirmPublish') return json({ error: '操作无效。' }, 400);

  try {
    const config = loadConfig(configFile, data.revision);
    if (action === 'reset' && !config.schedule.length) return json({ error: '任务列表为空。' }, 400);
    const state = openState();
    try {
      return await state.exclusive(() => {
        const pending = state.pendingPublish();
        if (action === 'confirmPublish') {
          if (!pending || pending.id !== data.id || pending.detail !== data.title) {
            return json({ error: '待确认的发布已变更，请重新核实。' }, 409);
          }
          state.resolvePublish('published');
          return progress(state, config);
        }
        if (pending) return json({ error: '请先核实发布结果，再重置任务。' }, 409);
        const now = new Date();
        state.resetTasks(clock(now).day, now.getTime());
        return progress(state, config, now);
      });
    } finally {
      state.close();
    }
  } catch (error) {
    if (error instanceof Busy) return json({ error: '设备正在执行任务，请稍后重试。' }, 409);
    if (error instanceof ConfigConflict) return json({ error: error.message }, 409);
    return json({ error: error.message }, 500);
  }
}
