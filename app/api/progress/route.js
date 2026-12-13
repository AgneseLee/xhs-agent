import { resolve } from 'node:path';
import { loadConfig } from '../../../src/config.mjs';
import { scheduleStatus } from '../../../src/jobs.mjs';
import { State } from '../../../src/state.mjs';
import { checkLocalRequest, configFile, json } from '../local.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  try {
    const config = loadConfig(configFile);
    const directory = resolve(/* turbopackIgnore: true */ process.env.XHS_STATE_DIR || '.xhs');
    const state = new State(directory, { readOnly: true });
    try {
      state.db.exec('BEGIN');
      return json(scheduleStatus(state, config));
    } finally {
      state.close();
    }
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}
