import { resolve } from 'node:path';
import { saveDraft } from '../../../src/draft.mjs';
import { withApp } from '../../../src/jobs.mjs';
import { State } from '../../../src/state.mjs';
import { Studio } from '../../../src/studio.mjs';
import { checkLocalRequest, json } from '../local.js';

export const runtime = 'nodejs';

export async function POST(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const { id, position, version, images, title, body } = await request.json().catch(() => null) ?? {};
  if (typeof id !== 'string' || !Number.isInteger(position) || typeof version !== 'string'
    || typeof title !== 'string' || !title.trim() || /[\r\n]/u.test(title) || typeof body !== 'string'
    || !Array.isArray(images) || !images.length || new Set(images).size !== images.length
    || images.some(value => value !== null && !Number.isSafeInteger(value))) {
    return json({ error: '请填写标题并选择图片。' }, 400);
  }

  const directory = resolve(/* turbopackIgnore: true */ process.env.XHS_STATE_DIR || '.xhs');
  const state = new State(directory);
  const studio = new Studio(directory);
  try {
    await state.exclusive(async () => {
      if (state.pendingPublish()) throw new Error('请先核实上一次草稿发布的结果。');
      const { token } = studio.start({ id, position, version, action: 'draft' });
      try {
        const files = images.map(variant => studio.image(id, position, variant));
        if (files.some(file => !file)) throw new Error('图片已失效，请重新选择。');
        const options = { binary: process.env.XHS_AGENT_DEVICE, serial: process.env.XHS_SERIAL, resume: true };
        await withApp(options, app => saveDraft(app, { title: title.trim(), body, images: files }));
        studio.markDraftSaved(token, position);
      } finally {
        studio.finish(token);
      }
    });
    return json({ report: studio.report(id) });
  } catch (error) {
    return json({ error: error.message }, 409);
  } finally {
    studio.db.close();
    state.close();
  }
}
