import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { launcherStatus } from '../../../src/launcher.mjs';
import { checkLocalRequest, json } from '../local.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const exec = promisify(execFile);
const cli = resolve('cli.mjs');
const commands = { start: 'schedule-start', stop: 'schedule-stop' };
let changing = false;

export function GET(request) {
  return checkLocalRequest(request) ?? json(launcherStatus());
}

export async function POST(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const data = await request.json().catch(() => null);
  const action = data?.action;
  if (typeof action !== 'string' || !Object.hasOwn(commands, action)) {
    return json({ error: '请选择启动或停止定时服务。' }, 400);
  }
  if (changing) return json({ error: '定时服务正在切换，请稍后重试。' }, 409);

  changing = true;
  try {
    await exec(process.execPath, [cli, commands[action]], { timeout: 15_000 });
    const status = launcherStatus();
    if (status.loaded !== (action === 'start')) {
      return json({ error: status.error || 'launchd 返回的服务状态与请求不符。' }, 503);
    }
    return json(status);
  } catch (error) {
    return json({ error: error.stderr?.trim() || error.message }, 500);
  } finally {
    changing = false;
  }
}
