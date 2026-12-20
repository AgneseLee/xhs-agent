import { resolve } from 'node:path';
import { Studio } from '../../../src/studio.mjs';
import { State } from '../../../src/state.mjs';
import { checkLocalRequest, json } from '../local.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const postId = /^[a-f0-9]{20}$/u;

function stateDirectory() {
  return resolve(/* turbopackIgnore: true */ process.env.XHS_STATE_DIR || '.xhs');
}

export async function DELETE(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const data = await request.json().catch(() => null);
  if (typeof data?.id !== 'string' || !postId.test(data.id)) return json({ error: '无效的帖子 ID。' }, 400);

  const directory = stateDirectory();
  const studio = new Studio(directory);
  try {
    if (studio.analyzingPost(data.id)) return json({ error: '帖子正在分析，请稍后再试。' }, 409);
    const state = new State(directory);
    try {
      if (!state.deletePopularPost(data.id)) return json({ error: '帖子不存在。' }, 404);
      return json({ id: data.id });
    } finally {
      state.close();
    }
  } catch (error) {
    return json({ error: error.message }, 500);
  } finally {
    studio.db.close();
  }
}

export function GET(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const image = new URL(request.url).searchParams.get('image');
  if (image !== null && !postId.test(image)) return json({ error: '无效的帖子 ID。' }, 400);

  try {
    const state = new State(stateDirectory(), { readOnly: true });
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
