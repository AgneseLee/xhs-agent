import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { Studio } from '../../../src/studio.mjs';
import { State } from '../../../src/state.mjs';
import { checkLocalRequest, json } from '../local.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function directory() {
  return resolve(/* turbopackIgnore: true */ process.env.XHS_STATE_DIR || '.xhs');
}

export function GET(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const params = new URL(request.url).searchParams;
  const id = params.get('id');
  const studio = new Studio(directory());
  try {
    if (params.has('gif')) {
      const gif = studio.animation(id, params.get('gif'));
      if (!gif) return json({ error: '找不到动图。' }, 404);
      return new Response(gif, { headers: { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' } });
    }
    if (params.has('cover')) {
      const png = studio.image(id, params.get('cover'), params.get('variant'));
      if (!png) return json({ error: '找不到封面。' }, 404);
      return new Response(png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
    }
    return json({ history: studio.history(), report: id ? studio.report(id) : null });
  } finally {
    studio.db.close();
  }
}

export async function DELETE(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const data = await request.json().catch(() => null);
  const report = data?.action === 'report' && data.position === undefined;
  const cover = data?.action === undefined && Number.isInteger(data?.position);
  const gif = data?.action === 'gif' && Number.isInteger(data.animation);
  if (typeof data?.id !== 'string' || (!report && !cover && !gif)) {
    return json({ error: '请选择要删除的报告、封面或动图。' }, 400);
  }
  const studio = new Studio(directory());
  try {
    if (report) studio.deleteReport(data.id);
    else if (gif) studio.deleteAnimation(data.id, data.animation);
    else studio.deleteCover(data.id, data.position);
    return json({ history: studio.history(), report: studio.report(data.id) });
  } catch (error) {
    return json({ error: error.message }, 409);
  } finally {
    studio.db.close();
  }
}

export async function POST(request) {
  const forbidden = checkLocalRequest(request);
  if (forbidden) return forbidden;
  const data = await request.json().catch(() => null);
  if (data?.action === 'draft') return json({ error: '请使用存草稿入口。' }, 400);
  const folder = directory();
  if (Array.isArray(data?.posts)) {
    const archive = new State(folder, { readOnly: true });
    try {
      const available = new Set(archive.popularPosts().map(post => post.id));
      if (!data.posts.length || data.posts.some(id => !available.has(id))) {
        return json({ error: '请选择有效的热门帖子。' }, 400);
      }
      data.posts = [...new Set(data.posts)];
    } finally {
      archive.close();
    }
  } else if (typeof data?.id !== 'string' || data.posts !== undefined) {
    return json({ error: '请选择帖子或报告。' }, 400);
  }

  const studio = new Studio(folder);
  try {
    const job = studio.start(data);
    const worker = resolve(/* turbopackIgnore: true */ 'src/studio-worker.mjs');
    try {
      const child = spawn(process.execPath, [worker, folder, JSON.stringify(job)], {
        detached: true, stdio: 'ignore',
      });
      await new Promise((accept, reject) => {
        child.once('spawn', accept);
        child.once('error', reject);
      });
      child.unref();
    } catch {
      studio.finish(job.token, '后台任务启动失败，请重试。');
    }
    return json({ history: studio.history(), report: studio.report(job.id) }, 202);
  } catch (error) {
    return json({ error: error.message }, 409);
  } finally {
    studio.db.close();
  }
}
