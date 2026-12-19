import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Studio } from '../src/studio.mjs';

test('studio rejects overlapping work and keeps the last cover if regeneration fails', t => {
  const directory = mkdtempSync(join(tmpdir(), 'xhs-studio-'));
  const studio = new Studio(directory);
  const other = new Studio(directory);
  t.after(() => {
    other.db.close();
    studio.db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const { id, token } = studio.start({ posts: ['a', 'b'] });
  assert.throws(() => other.start({ posts: ['c'] }), /正在运行/);
  studio.fail(token, '超时');
  const retry = other.start({ id });
  assert.throws(() => studio.checkpoint(token, '旧任务'), /过期/);
  assert.equal(studio.report(id).error, null);
  assert.deepEqual(studio.report(id).ids, ['a', 'b']);

  const data = JSON.stringify({ covers: [{ direction: '情绪共鸣' }] });
  studio.db.prepare('UPDATE reports SET token=NULL, result=? WHERE token=?').run(data, retry.token);
  const first = studio.start({ id, position: 0 });
  studio.saveCover(first.token, 0, Buffer.from('first'));
  const redraw = other.start({ id, position: 0 });
  other.fail(redraw.token, '未生成图片');
  studio.saveCover(redraw.token, 0, Buffer.from('late'));
  assert.equal(studio.report(id).versions[0], first.token);
  assert.equal(studio.report(id).error, '未生成图片');
  assert.equal(studio.history().length, 1);
});
