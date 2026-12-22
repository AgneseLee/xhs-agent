import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DELETE as deletePost } from '../app/api/popular/route.js';
import { generateCover, synthesize } from '../src/inspiration.mjs';
import { State } from '../src/state.mjs';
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

function useDirectory(t, directory) {
  const previous = process.env.XHS_STATE_DIR;
  process.env.XHS_STATE_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.XHS_STATE_DIR;
    else process.env.XHS_STATE_DIR = previous;
  });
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
  useDirectory(t, directory);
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

test('deleting a post frees screenshot storage and keeps existing report analysis', async t => {
  const { studio, directory } = openStudio(t);
  useDirectory(t, directory);
  const state = new State(directory);
  t.after(() => state.close());
  const post = 'a'.repeat(20);
  state.savePopularPost({ id: post, title: '猫', author: 'A', text: '猫', likes: 2000, comments: 400,
    screenshot: Buffer.alloc(1024 * 1024) });
  state.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const size = () => statSync(join(directory, 'state.sqlite')).size;
  const before = size();
  const remove = (id, origin = 'http://localhost') => deletePost(new Request('http://localhost/api/popular', {
    method: 'DELETE', headers: { host: 'localhost', origin }, body: JSON.stringify({ id }),
  }));
  const { id, token } = studio.start({ posts: [post] });
  assert.equal((await remove(post, 'https://other.test')).status, 403);
  assert.equal((await remove('bad')).status, 400);
  assert.equal((await remove(post)).status, 409);
  studio.db.prepare('INSERT INTO notes VALUES (?, ?)').run(post, JSON.stringify({ id: post }));
  studio.db.prepare('UPDATE reports SET result=? WHERE id=?').run('{"covers":[]}', id);
  studio.finish(token);
  assert.equal((await remove(post)).status, 200);
  assert.equal(state.hasPopularPost(post), false);
  assert.equal(state.popularScreenshot(post), undefined);
  assert.ok(size() < before);
  assert.deepEqual(studio.report(id).notes, [{ id: post }]);
  assert.equal((await remove(post)).status, 404);
});

test('report deletion requires an explicit action and only deletes the selected report and its images', async t => {
  const { studio, directory } = openStudio(t);
  useDirectory(t, directory);
  const first = studio.start({ posts: ['a'] });
  studio.finish(first.token);
  const { id, token } = studio.start({ posts: ['a'] });
  studio.db.prepare('INSERT INTO notes VALUES (?, ?)').run('a', '{"id":"a"}');
  studio.db.prepare('UPDATE reports SET result=? WHERE id=?').run('{"covers":[{}]}', id);
  studio.saveCover(token, 0, Buffer.from('cover'));
  studio.saveVariant(token, 0, Buffer.from('variant'));
  const variant = studio.report(id).variants[0][0];
  const remove = action => DELETE(new Request('http://localhost/api/studio', {
    method: 'DELETE', headers: { host: 'localhost', origin: 'http://localhost' }, body: JSON.stringify({ id, action }),
  }));
  assert.equal((await remove('report')).status, 409);
  studio.finish(token);
  assert.equal((await remove()).status, 400);
  assert.ok(studio.image(id, 0));
  const response = await remove('report');
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.report, null);
  assert.deepEqual(data.history.map(entry => entry.id), [first.id]);
  assert.equal(studio.image(id, 0), undefined);
  assert.equal(studio.image(id, 0, variant), undefined);
  assert.deepEqual(studio.note('a'), { id: 'a' });
});

test('synthesis requests five covers and passes each creative direction to the image generator', async t => {
  const { directory } = openStudio(t);
  const binary = join(directory, 'fake-codex.mjs');
  writeFileSync(binary, `#!${process.execPath}
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const { properties } = JSON.parse(readFileSync('schema.json', 'utf8'));
assert.equal(properties.topics, undefined);
assert.equal(properties.covers.minItems, 5);
assert.equal(properties.covers.maxItems, 5);
assert.deepEqual(properties.covers.items.properties.animal.enum, ['猫咪', '兔子', '小鸭', '狗狗']);
assert.equal(properties.covers.items.properties.direction.type, 'string');
const prompt = readFileSync(0, 'utf8');
assert.doesNotMatch(prompt, /情绪共鸣|脑洞反差|极致可爱/);
const { posts, recent } = JSON.parse(prompt.split('\\n').at(-1));
assert.equal(posts[0].body, '雨后去踩水');
assert.equal(recent[0].scene, '领结歪了');
const covers = ['猫咪', '兔子', '小鸭', '狗狗', '猫咪'].map((animal, i) => ({
  animal, sources: [1, i % 4 + 2], direction: '雨天创意' + i, title: '雨天' + i,
  scene: recent.length === 1 ? '领结歪了' : '踩水花' + i, prompt: ['金眼黑猫', '垂耳兔', '灰色小鸭', '斑点狗', '绿眼白猫'][i],
}));
console.log(JSON.stringify({ insights: [], covers }));
`, { mode: 0o700 });
  const previous = process.env.XHS_CODEX_BIN;
  process.env.XHS_CODEX_BIN = binary;
  t.after(() => {
    if (previous === undefined) delete process.env.XHS_CODEX_BIN;
    else process.env.XHS_CODEX_BIN = previous;
  });
  let retries = 0;
  const notes = [{ body: '雨后去踩水' }, {}, {}, {}, {}];
  const { covers } = await synthesize(notes, null, [{ scene: '领结歪了' }], () => retries++);
  assert.equal(retries, 1);
  assert.deepEqual(covers.map(c => c.direction), notes.map((_, i) => '雨天创意' + i));
  assert.match(covers[0].prompt, /核心情节：踩水花0/);
  assert.match(covers[0].prompt, /虹膜.*瞳孔/s);
  assert.match(covers[0].prompt, /金眼黑猫/);
  assert.match(covers[1].prompt, /兔唇/);
  assert.match(covers[2].prompt, /扁嘴.*灰色小鸭/s);
  assert.match(covers[2].prompt, /椭圆.*高光.*睫毛.*场景.*可画可省/);
  assert.match(covers[3].prompt, /犬眼/);
  assert.match(covers[4].prompt, /绿眼白猫/);
  for (const cover of covers) {
    assert.ok(cover.prompt.includes(cover.direction));
    assert.ok(cover.prompt.includes(`主角：${cover.animal}`));
    assert.match(cover.prompt, /彩铅颗粒.*纸白.*成束概括/s);
    assert.match(cover.prompt, /60%～75%.*核心道具全用彩铅.*所有环境元素用透明水彩/s);
    assert.doesNotMatch(cover.prompt, /小贴纸式|无渐变、底纹|70%–80%/);
    assert.doesNotMatch(cover.prompt, /深棕点眼|奶油黄的软团子|小豆眼|细密/);
  }
});

test('duck covers use the approved sample first, while variants use only the original', async t => {
  const { directory } = openStudio(t);
  const binary = join(directory, 'fake-codex.mjs');
  writeFileSync(binary, `#!${process.execPath}
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const images = process.argv.filter((_, i, args) => args[i - 1] === '--image');
const prompt = readFileSync(0, 'utf8');
const variant = prompt.includes('改变姿势');
assert.deepEqual(images.map(file => basename(file)), variant ? ['cover.png'] : ['duck-strawberry.png', 'duck.png']);
assert.equal(prompt.includes('以图一为主'), !variant);
assert.match(prompt, /核心道具全用彩铅.*透明水彩.*水痕/s);
assert.doesNotMatch(prompt, /小豆眼/);
for (const file of images) assert.ok(readFileSync(file).length);
const thread_id = crypto.randomUUID();
const folder = join(process.env.CODEX_HOME, 'generated_images', thread_id);
mkdirSync(folder, { recursive: true });
copyFileSync(images[0], join(folder, 'output.png'));
console.log(JSON.stringify({ type: 'thread.started', thread_id }));
`, { mode: 0o700 });
  const previous = process.env;
  process.env = { ...previous, CODEX_HOME: directory, XHS_CODEX_BIN: binary };
  t.after(() => { process.env = previous; });
  const png = await generateCover({ animal: '小鸭', prompt: '画面中的动物只允许小豆眼\n主角：小鸭\n雨天散步' });
  await generateCover({ animal: '小鸭', prompt: '改变姿势' }, png);
});

test('animal choice survives a failed analysis and stays scoped to its report', t => {
  const { studio } = openStudio(t);
  const posts = ['a'];
  for (const animal of ['  ', 3, '猫\n狗', '鸭'.repeat(61)]) {
    assert.throws(() => studio.start({ posts, animal }), /动物描述/);
  }
  assert.deepEqual(studio.history(), []);
  const { id, token } = studio.start({ posts, animal: ' 戴眼镜的水豚 ' });
  studio.finish(token, '中断');
  const retry = studio.start({ id });
  assert.equal(studio.report(id).animal, '戴眼镜的水豚');
  studio.finish(retry.token);
  studio.deleteReport(id);
  assert.equal(studio.db.prepare('SELECT count(*) AS n FROM report_animals').get().n, 0);
  const next = studio.start({ posts });
  assert.equal(studio.report(next.id).animal, null);
});

test('all five covers honour a fixed animal, including custom animals without reference images', async t => {
  const { directory } = openStudio(t);
  const binary = join(directory, 'fake-animal.mjs');
  writeFileSync(binary, `#!${process.execPath}
import { readFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const prompt = readFileSync(0, 'utf8');
assert.doesNotMatch(prompt, /猫咪、兔子、/);
if (process.argv.includes('--output-schema')) {
  const { properties } = JSON.parse(readFileSync('schema.json', 'utf8'));
  const allowed = properties.covers.items.properties.animal.enum;
  assert.equal(allowed.length, 1);
  assert.ok(prompt.includes(allowed[0]));
  const covers = Array.from({ length: 5 }, (_, i) => ({
    animal: allowed[0], sources: [1], title: '日记' + i, direction: '散步' + i, scene: '遇见' + i, prompt: '散步',
  }));
  console.log(JSON.stringify({ insights: [], covers }));
} else {
  assert.match(prompt, /戴眼镜的水豚/);
  assert.doesNotMatch(prompt, /小鸭|猫眼|兔眼|犬眼/);
  assert.equal(process.argv.includes('--image'), prompt.includes('改变姿势'));
  const thread_id = crypto.randomUUID();
  const directory = join(process.env.CODEX_HOME, 'generated_images', thread_id);
  mkdirSync(directory, { recursive: true });
  copyFileSync(process.env.TEST_IMAGE, join(directory, 'result.png'));
  console.log(JSON.stringify({ type: 'thread.started', thread_id }));
}
`, { mode: 0o700 });
  const previous = process.env;
  process.env = { ...previous, XHS_CODEX_BIN: binary, CODEX_HOME: directory,
    TEST_IMAGE: join(import.meta.dirname, '../assets/pet-style/duck.png') };
  t.after(() => { process.env = previous; });
  for (const animal of ['小鸭', '戴眼镜的水豚']) {
    const { covers } = await synthesize([{}], animal);
    assert.equal(covers.length, 5);
    for (const cover of covers) {
      assert.equal(cover.animal, animal);
      assert.ok(cover.prompt.includes('主角：' + animal));
      assert.match(cover.prompt, /彩铅颗粒.*成束概括/s);
    }
    if (animal === '小鸭') assert.match(covers[0].prompt, /扁嘴/);
    else {
      const png = await generateCover(covers[0]);
      await generateCover({ animal, prompt: '改变姿势' }, png);
    }
  }
});
