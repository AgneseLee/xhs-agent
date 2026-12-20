import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Studio } from '../src/studio.mjs';
import { DELETE } from '../app/api/studio/route.js';

function openStudio(t) {
  const directory = mkdtempSync(join(tmpdir(), 'xhs-studio-'));
  const studio = new Studio(directory);
  t.after(() => {
    studio.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { studio, directory };
}

test('studio rejects overlapping work and keeps the last cover if regeneration fails', t => {
  const { studio, directory } = openStudio(t);
  const other = new Studio(directory);
  t.after(() => other.db.close());

  const { id, token } = studio.start({ posts: ['a', 'b'] });
  assert.throws(() => other.start({ posts: ['c'] }), /正在运行/);
  studio.finish(token, '超时');
  const retry = other.start({ id });
  assert.throws(() => studio.checkpoint(token, '旧任务'), /过期/);
  assert.equal(studio.report(id).error, null);
  assert.deepEqual(studio.report(id).ids, ['a', 'b']);

  const data = JSON.stringify({ covers: [{ direction: '情绪共鸣' }] });
  studio.db.prepare('UPDATE reports SET token=NULL, result=? WHERE token=?').run(data, retry.token);
  const first = studio.start({ id, position: 0 });
  studio.saveCover(first.token, 0, Buffer.from('first'));
  studio.finish(first.token);
  const redraw = other.start({ id, position: 0 });
  other.finish(redraw.token, '未生成图片');
  studio.saveCover(redraw.token, 0, Buffer.from('late'));
  assert.equal(studio.report(id).versions[0], first.token);
  assert.equal(studio.report(id).error, '未生成图片');
  assert.equal(studio.history().length, 1);
});

test('a cover batch stays active while each finished image becomes available', t => {
  const { studio } = openStudio(t);
  const { id, token } = studio.start({ posts: ['a'] });
  studio.db.prepare('UPDATE reports SET result=? WHERE token=?').run(JSON.stringify({ covers: [{}, {}, {}] }), token);
  studio.saveCover(token, 0, Buffer.from('first'));
  assert.equal(studio.report(id).active, true);
  assert.equal(Buffer.from(studio.image(id, 0)).toString(), 'first');
  assert.throws(() => studio.start({ id, position: 0 }), /正在运行/);
  studio.saveCover(token, 2, Buffer.from('third'));
  studio.finish(token, '第 2 张生成失败');
  assert.deepEqual(studio.report(id).versions, { 0: token, 2: token });
  assert.throws(() => studio.start({ id, position: 1, action: 'titles' }), /先生成封面/);
  assert.throws(() => studio.start({ id, position: 0, action: 'other' }), /未知/);
});

test('deleting a cover removes its assets without renumbering the others, even after reopening', async t => {
  const { studio, directory } = openStudio(t);
  const previous = process.env.XHS_STATE_DIR;
  process.env.XHS_STATE_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.XHS_STATE_DIR;
    else process.env.XHS_STATE_DIR = previous;
  });
  const { id, token } = studio.start({ posts: ['a'] });
  const topics = ['A', 'B', 'C', 'D', 'E'];
  const covers = [0, 2, 4].map(topicIndex => ({ topicIndex }));
  studio.db.prepare('UPDATE reports SET result=? WHERE token=?').run(JSON.stringify({ topics, covers }), token);
  for (const position of [1, 2]) {
    studio.saveCover(token, position, Buffer.from('original'));
    studio.saveTitles(token, position, ['title']);
    studio.saveVariant(token, position, Buffer.from('variant'));
  }
  const { variants } = studio.report(id);
  const local = 'http://localhost';
  const remove = (position, origin = local) => DELETE(new Request(local + '/api/studio', {
    method: 'DELETE', headers: { host: 'localhost', origin }, body: JSON.stringify({ id, position }),
  }));
  assert.equal((await remove(1)).status, 409);
  studio.finish(token);
  assert.equal((await remove(1, 'https://other.test')).status, 403);
  assert.equal((await remove('1')).status, 400);
  const response = await remove(1);
  assert.equal(response.status, 200);
  const { report } = await response.json();
  assert.deepEqual(report.result.covers, [covers[0], null, { topicIndex: 4, titles: ['title'] }]);
  assert.deepEqual(report.variants, { 2: variants[2] });
  assert.equal(studio.image(id, 1), undefined);
  assert.equal(studio.image(id, 1, variants[1][0]), undefined);
  assert.ok(studio.image(id, 2));
  assert.ok(studio.image(id, 2, variants[2][0]));
  assert.throws(() => studio.start({ id, position: 1 }), /封面不存在/);
  assert.equal((await remove(1)).status, 409);
  assert.equal((await remove(0)).status, 200);
  assert.equal((await remove(2)).status, 200);
  const reopened = new Studio(directory);
  try {
    assert.deepEqual(reopened.report(id).result, { topics, covers: [null, null, null] });
  } finally {
    reopened.db.close();
  }
});

test('variants accumulate and only a successful redraw clears that cover’s titles and variants', t => {
  const { studio } = openStudio(t);
  const { id, token } = studio.start({ posts: ['a'] });
  studio.db.prepare('UPDATE reports SET result=? WHERE token=?').run(JSON.stringify({ covers: [{}, {}] }), token);
  for (const position of [0, 1]) studio.saveCover(token, position, Buffer.from('original'));
  studio.finish(token);

  const titles = ['一', '二', '三', '四', '五'];
  for (const position of [0, 1]) {
    const job = studio.start({ id, position, action: 'titles' });
    studio.saveTitles(job.token, position, titles);
    studio.finish(job.token);
  }
  for (const position of [0, 1, 0]) {
    const job = studio.start({ id, position, action: 'variants' });
    for (let i = 0; i < 3; i++) studio.saveVariant(job.token, position, Buffer.from('variant'));
    studio.finish(job.token);
  }
  const failed = studio.start({ id, position: 0 });
  studio.finish(failed.token, '失败');
  studio.saveCover(failed.token, 0, Buffer.from('late'));
  const report = studio.report(id);
  assert.deepEqual(report.result.covers[0].titles, titles);
  assert.equal(report.variants[0].length, 6);
  const first = report.variants[0][0];
  assert.equal(Buffer.from(studio.image(id, 0, first)).toString(), 'variant');
  assert.equal(studio.image(id, 1, first), undefined);

  const redraw = studio.start({ id, position: 0 });
  studio.saveCover(redraw.token, 0, Buffer.from('new'));
  studio.finish(redraw.token);
  const updated = studio.report(id);
  assert.equal(updated.variants[0], undefined);
  assert.equal(studio.image(id, 0, first), undefined);
  assert.equal(updated.result.covers[0].titles, undefined);
  assert.equal(updated.variants[1].length, 3);
  assert.deepEqual(updated.result.covers[1].titles, titles);
});

test('saved status follows the cover version, permits resaving and clears on redraw', t => {
  const { studio } = openStudio(t);
  const { id, token } = studio.start({ posts: ['a'] });
  studio.db.prepare('UPDATE reports SET result=? WHERE token=?').run(JSON.stringify({ covers: [{}] }), token);
  studio.saveCover(token, 0, Buffer.from('original'));
  studio.finish(token);
  const selection = { id, position: 0, action: 'draft', version: token };
  assert.throws(() => studio.start({ ...selection, version: 'old' }), /已更新/);
  const first = studio.start(selection);
  assert.throws(() => studio.deleteCover(id, 0), /正在生成/);
  studio.markDraftSaved(first.token, 0);
  studio.finish(first.token);
  const saved = studio.report(id).result.covers[0].draftSavedAt;
  assert.ok(saved);
  const second = studio.start(selection);
  studio.finish(second.token);
  assert.equal(studio.report(id).result.covers[0].draftSavedAt, saved);
  const redraw = studio.start({ id, position: 0 });
  studio.saveCover(redraw.token, 0, Buffer.from('new'));
  studio.finish(redraw.token);
  assert.equal(studio.report(id).result.covers[0].draftSavedAt, undefined);
});
