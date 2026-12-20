import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { assembleGif } from '../src/animation.mjs';
import { Studio } from '../src/studio.mjs';
import { DELETE, GET } from '../app/api/studio/route.js';

const stories = ['点头', '招手', '抱紧'].map(title => ({ title, steps: ['起势', '抬头', '闭眼', title] }));

function image(background, size = 64) {
  return sharp({ create: { width: size, height: size, channels: 3, background } });
}

async function poses() {
  const frames = await Promise.all(['red', 'green', 'blue', 'black'].map(color =>
    image(color, 40).extend({ top: 12, bottom: 12, left: 12, right: 12, background: 'white' }).png().toBuffer()));
  return sharp(frames, { join: { across: 2 } }).png().toBuffer();
}

test('GIF plays the untouched source then four grid cells forward and back in three seconds', async () => {
  const original = await image('yellow').png().toBuffer();
  const gif = await assembleGif(original, await poses());
  const metadata = await sharp(gif, { animated: true }).metadata();
  assert.equal(metadata.pages, 8);
  assert.equal(metadata.loop, 0);
  assert.equal(metadata.delay.reduce((a, b) => a + b), 3000);
  const colors = [];
  for (let page = 0; page < metadata.pages; page++) {
    const data = await sharp(gif, { page }).removeAlpha().raw().toBuffer();
    if (page === 0) assert.deepEqual(data, await sharp(original).raw().toBuffer());
    const center = (32 * 64 + 32) * 3;
    colors.push(data.toString('hex', center, center + 3));
  }
  assert.deepEqual(colors, ['ffff00', 'ff0000', '008000', '0000ff', '000000', '0000ff', '008000', 'ff0000']);
  await assert.rejects(assembleGif(original, original), /四格/);
});

test('worker scopes GIFs to a selected image, keeps past runs and rejects stale choices', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xhs-animation-'));
  const studio = new Studio(directory);
  const previous = process.env.XHS_STATE_DIR;
  process.env.XHS_STATE_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.XHS_STATE_DIR;
    else process.env.XHS_STATE_DIR = previous;
    studio.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const original = await image('orange').png().toBuffer();
  const variantPng = await image('yellow').png().toBuffer();
  const { id, token } = studio.start({ posts: ['a'] });
  studio.db.prepare('UPDATE reports SET result=? WHERE id=?').run('{"covers":[{},{}]}', id);
  studio.saveCover(token, 0, original);
  studio.saveVariant(token, 0, variantPng);
  studio.saveCover(token, 1, original);
  studio.finish(token);
  const variant = studio.report(id).variants[0][0];
  const binary = join(directory, 'codex.mjs');
  writeFileSync(join(directory, 'sheet.png'), await poses());
  writeFileSync(binary, `#!${process.execPath}
import { readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const home = process.env.CODEX_HOME;
assert.deepEqual(readFileSync('cover.png'), readFileSync(join(home, 'expected.png')));
const input = JSON.parse(readFileSync(0, 'utf8').trim().split('\\n').at(-1));
if (process.argv.includes('--output-schema')) {
  console.log(JSON.stringify({ choices: ${JSON.stringify(stories)} }));
} else {
  assert.equal(input.title, '招手');
  const thread_id = crypto.randomUUID();
  const folder = join(home, 'generated_images', thread_id);
  mkdirSync(folder, { recursive: true });
  copyFileSync(join(home, 'sheet.png'), join(folder, 'sheet.png'));
  console.log(JSON.stringify({ type: 'thread.started', thread_id }));
}
`, { mode: 0o700 });
  const source = { id, position: 0, version: token, variant };
  function run(options) {
    const job = studio.start({ ...source, ...options });
    writeFileSync(join(directory, 'expected.png'), job.variant === null ? original : variantPng);
    execFileSync(process.execPath, ['src/studio-worker.mjs', directory, JSON.stringify(job)], {
      env: { ...process.env, XHS_CODEX_BIN: binary, CODEX_HOME: directory },
    });
    const report = studio.report(id);
    assert.equal(report.active, false);
    assert.equal(report.error, null);
    return report;
  }

  assert.throws(() => studio.start({ ...source, action: 'stories', position: 1 }), /变体/);
  const first = run({ action: 'stories' }).result.covers[0].stories[variant];
  const next = run({ action: 'stories', variant: null }).result.covers[0].stories;
  assert.deepEqual(next[variant].choices, stories);
  const selection = { action: 'gif', choice: 1, batch: first.batch };
  assert.throws(() => studio.start({ ...source, ...selection, variant: null }), /分镜/);
  const gif = run(selection).animations[0];
  assert.equal(gif.variant, variant);
  assert.equal(gif.story.title, '招手');
  run({ action: 'stories' });
  assert.throws(() => studio.start({ ...source, ...selection }), /分镜/);
  const retry = run({ action: 'gif', retry: gif.id });
  assert.equal(retry.animations.length, 2);
  const all = run({ ...selection, variant: null, batch: next.original.batch });
  assert.equal(all.animations.length, 3);
  assert.equal(all.animations[0].variant, null);

  const headers = { host: 'localhost', origin: 'http://localhost' };
  const url = 'http://localhost/api/studio';
  const get = () => GET(new Request(url + '?id=' + id + '&gif=' + gif.id, { headers }));
  const response = get();
  assert.equal(response.headers.get('Content-Type'), 'image/gif');
  const frame = await sharp(Buffer.from(await response.arrayBuffer())).removeAlpha().raw().toBuffer();
  assert.deepEqual(frame, await sharp(variantPng).raw().toBuffer());
  assert.equal(studio.animation('other', gif.id), undefined);
  const remove = await DELETE(new Request(url, {
    method: 'DELETE', headers, body: JSON.stringify({ id, action: 'gif', animation: gif.id }),
  }));
  assert.equal(remove.status, 200);
  assert.equal(get().status, 404);

  const redraw = studio.start({ id, position: 0 });
  studio.saveCover(redraw.token, 0, original);
  studio.finish(redraw.token);
  assert.equal(studio.report(id).animations.length, 2);
  assert.equal(studio.report(id).result.covers[0].stories, undefined);
  assert.throws(() => studio.start({ ...source, action: 'stories' }), /封面已更新/);
  studio.deleteCover(id, 0);
  assert.equal(studio.report(id).animations.length, 0);
  const last = studio.start({ id, position: 1, action: 'stories', version: token });
  studio.saveAnimation({ ...last, story: stories[0] }, Buffer.from('gif'));
  studio.finish(last.token);
  studio.deleteReport(id);
  assert.equal(studio.db.prepare('SELECT count(*) AS n FROM animations').get().n, 0);
});
