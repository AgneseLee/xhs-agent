import { ConfigConflict, ConfigError, configSnapshot, saveSchedule } from '../../../src/config.mjs';
import { checkLocalRequest, configFile, json } from '../local.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  try {
    return json(configSnapshot(configFile));
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

export async function PUT(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const data = await request.json().catch(() => null);
  if (!Array.isArray(data?.schedule) || typeof data.revision !== 'string') {
    return json({ error: '任务列表或配置版本无效。' }, 400);
  }
  try {
    return json(saveSchedule(configFile, data));
  } catch (error) {
    if (error instanceof ConfigConflict) return json({ error: error.message }, 409);
    if (error instanceof ConfigError) return json({ error: error.message }, 400);
    return json({ error: error.message }, 500);
  }
}
