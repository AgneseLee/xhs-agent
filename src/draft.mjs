import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function transferImages(app, images) {
  const album = 'XHS-' + randomUUID().slice(0, 8);
  const folder = '/sdcard/Pictures/' + album;
  const temp = await mkdtemp(join(tmpdir(), 'xhs-draft-'));
  try {
    await app.adb('mkdir', folder);
    // The picker sorts newest first. Import in reverse with distinct modification times.
    const now = Date.now();
    for (let i = images.length - 1; i >= 0; i--) {
      const file = join(temp, 'image.png');
      const path = folder + '/' + (i + 1) + '.png';
      await writeFile(file, images[i]);
      await exec('adb', ['-s', app.serial, 'push', file, path], { timeout: 15000 });
      await app.adb('touch', '-d', new Date(now - i * 1000).toISOString(), path);
      await app.adb('am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file://' + path);
    }
    return album;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const byLabel = text => node => node.label === text;
const field = (screen, placeholder) => screen.one(node => node.editable && node.placeholder === placeholder, placeholder);

async function waitFor(app, text, stable = false) {
  await app.run('wait', 'label=' + JSON.stringify(text), '25000');
  if (stable) await app.run('wait', 'stable', '800', '8000');
  return app.snapshot();
}

// Album and topic lists recycle group refs. Tap the visible label or checkbox bounds.
async function tapCenter(app, node) {
  const { x, y, width, height } = node.rect;
  await app.run('press', String(Math.round(x + width / 2)), String(Math.round(y + height / 2)), '--settle');
}

async function openAlbum(app, album, count) {
  let screen = await app.home();
  // Only the main navigation tab opens the composer. The editor also has a 发布 button.
  const tab = screen.one(node => node.kind === 'group' && node.label === '发布', '新建笔记入口');
  await app.press(screen, tab);
  screen = await waitFor(app, '从相册选择');
  await app.press(screen, screen.one(byLabel('从相册选择'), '从相册选择'));
  screen = await waitFor(app, '草稿箱', true);
  await tapCenter(app, screen.one(node => node.kind === 'text' && node.label === '全部', '相册菜单'));
  screen = await waitFor(app, album, true);
  const name = screen.one(byLabel(album), '本次传入的相册');
  const row = screen.parent(name);
  if (!screen.children(row).some(byLabel(String(count)))) throw new Error('手机相册图片数量不符，请检查手机。');
  await tapCenter(app, name);
  return waitFor(app, '草稿箱', true);
}

function photoChecks(screen) {
  return screen.nodes.filter(node => node.kind === 'group' && node.hittable && screen.parent(node)
    && screen.children(screen.parent(node)).some(child => child.kind === 'image' && child.hittable && !child.label));
}

async function choosePhotos(app, album, count) {
  let screen = await openAlbum(app, album, count);
  for (let number = 1; number <= count; number++) {
    screen.one(byLabel(album), '本次传入的相册');
    let checks = photoChecks(screen);
    if (checks.every(node => node.selected) && await app.scroll()) {
      screen = await app.snapshot();
      screen.one(byLabel(album), '本次传入的相册');
      checks = photoChecks(screen);
    }
    const index = checks.findIndex(node => !node.selected);
    if (index < 0) throw new Error('无法定位下一张图片，请检查手机相册。');
    await tapCenter(app, checks[index]);
    screen = await waitFor(app, `下一步(${number})`);
    const checked = photoChecks(screen)[index];
    if (!checked?.selected || !screen.children(checked).some(byLabel(String(number)))) {
      throw new Error('图片选择顺序无法确认。');
    }
  }
  return screen;
}

function beatTemplate(screen) {
  const tile = screen.parent(screen.one(byLabel('原片卡点'), '原片卡点模板'));
  return { tile, selected: screen.children(tile).some(byLabel('点击编辑')) };
}

async function createVideo(app, picker) {
  await tapCenter(app, picker.one(byLabel('一键成片'), '一键成片'));
  let screen = await waitFor(app, '原片卡点');
  const template = beatTemplate(screen);
  if (!template.selected) {
    await tapCenter(app, template.tile);
    const deadline = Date.now() + 25000;
    do {
      await delay(400);
      screen = await app.snapshot();
      if (screen.nodes.some(byLabel('原片卡点')) && beatTemplate(screen).selected) break;
    } while (Date.now() < deadline);
  }
  if (!beatTemplate(screen).selected) throw new Error('无法确认已选中原片卡点，已停止保存。');
  // The video editor exposes two overlapping copies of the same Next control.
  const next = screen.nodes.filter(node => node.hittable && node.label === '下一步');
  if (new Set(next.map(node => JSON.stringify(node.rect))).size !== 1) {
    throw new Error('无法确认视频编辑页的下一步按钮。');
  }
  await tapCenter(app, next[0]);
  return waitFor(app, '添加标题');
}

async function selectRecommendedTags(app, screen) {
  const selected = new Set();
  // Each tap removes the chip and shifts the remaining recommendations left.
  while (selected.size < 10) {
    const tag = screen.nodes.find(node => {
      if (node.kind !== 'text' || !/^#\S/u.test(node.label) || selected.has(node.label)) return false;
      const chip = screen.parent(node);
      return chip?.hittable && screen.parent(chip)?.kind === 'list';
    });
    if (!tag) break;
    const before = field(screen, '添加作品描述').value;
    try {
      await tapCenter(app, tag);
    } catch {
      // The tap may have reached the phone. Only the description confirms it.
    }
    screen = await app.snapshot();
    const after = field(screen, '添加作品描述').value;
    if (after === before) break;
    if (after.trim() !== [...selected, tag.label].join(' ')) {
      throw new Error('手机中的话题与所选推荐不一致，请检查。');
    }
    selected.add(tag.label);
  }
  return screen;
}

async function fillDraft(app, screen, title) {
  const input = field(screen, '添加标题');
  if (input.value || field(screen, '添加作品描述').value) throw new Error('手机编辑框已有内容，已停止填写。');
  await app.run('fill', screen.ref(input), title, '--settle');
  screen = await app.snapshot();
  if (field(screen, '添加标题').value !== title) throw new Error('手机中的标题不一致，请检查长度及内容。');
  screen = await selectRecommendedTags(app, screen);
  const body = field(screen, '添加作品描述').value;
  const done = node => !node.editable && node.hittable && node.label === '完成';
  if (screen.nodes.some(done)) {
    await app.press(screen, screen.one(done, '完成填写'));
    screen = await waitFor(app, '发布笔记');
  }
  if (field(screen, '添加标题').value !== title || field(screen, '添加作品描述').value !== body) {
    throw new Error('手机中的标题或正文不一致，请检查长度及内容。');
  }
  return screen;
}

export async function saveDraft(app, { title, images }, transfer = transferImages) {
  const before = await app.draftBox() ?? 0;
  const album = await transfer(app, images);
  app.leaveOpen = true;
  const picker = await choosePhotos(app, album, images.length);
  const editor = await createVideo(app, picker);
  const screen = await fillDraft(app, editor, title);
  const save = screen.one(node => !node.editable && node.hittable && node.label === '存草稿', '存草稿');
  try {
    await app.press(screen, save);
    await app.run('wait', 'stable', '800', '8000');
    const prompt = await app.snapshot();
    if (prompt.nodes.some(node => /^确认保存笔记至草稿箱吗[?？]$/u.test(node.label))) {
      await app.press(prompt, prompt.one(node => node.hittable && node.label === '确定', '确认保存草稿'));
    }
    await waitFor(app, '首页');
    if (!await app.verifyNewDraft(title, before)) throw new Error('草稿箱未找到新增笔记。');
  } catch (error) {
    throw new Error('保存结果待确认，请先检查手机草稿箱，避免重复保存。', { cause: error });
  }
  app.leaveOpen = false;
}
