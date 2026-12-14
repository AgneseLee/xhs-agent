import { resolve } from 'node:path';
import { State } from '../../../src/state.mjs';
import { checkLocalRequest, json } from '../local.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const image = new URL(request.url).searchParams.get('image');
  if (image !== null && !/^[a-f0-9]{20}$/u.test(image)) return json({ error: '无效的帖子 ID。' }, 400);

  try {
    const directory = resolve(/* turbopackIgnore: true */ process.env.XHS_STATE_DIR || '.xhs');
    const state = new State(directory, { readOnly: true });
    try {
      if (image === null) return json({ posts: state.popularPosts() });
      const png = state.popularScreenshot(image);
      if (!png) return json({ error: '没有找到截图。' }, 404);
      return new Response(png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
    } finally {
      state.close();
    }
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}
