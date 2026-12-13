import { resolve } from 'node:path';

export const configFile = resolve('config.json');

export function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function checkLocalRequest(request) {
  const host = request.headers.get('host');
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/u.test(host ?? '')) {
    return json({ error: '请从本机打开任务控制台。' }, 403);
  }
  if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('origin') !== `http://${host}`) {
    return json({ error: '请从任务控制台提交修改。' }, 403);
  }
}
