import { State } from './state.mjs';
import { Studio } from './studio.mjs';
import { analyzeBatch, synthesize, generateCover, generateTitles } from './inspiration.mjs';
import { assembleGif, drawFrames, suggestStories } from './animation.mjs';
import { planDrawing, renderDrawing } from './drawing.mjs';

const [directory, payload] = process.argv.slice(2);
const job = JSON.parse(payload);
const { id, token, position, action } = job;
const studio = new Studio(directory);

async function analyze({ ids, animal }) {
  const archive = new State(directory, { readOnly: true });
  const input = [];
  try {
    const posts = new Map(archive.popularPosts().map(post => [post.id, post]));
    if (ids.some(key => !posts.has(key))) throw new Error('部分素材已删除，请重新选择帖子分析。');
    const pending = ids.filter(post => !studio.note(post));
    const save = studio.db.prepare('INSERT OR IGNORE INTO notes VALUES (?, ?)');
    while (pending.length) {
      studio.checkpoint(token, `图文拆解 · ${ids.length - pending.length} / ${ids.length} 篇`);
      const batch = pending.splice(0, 5).map(key => posts.get(key));
      const notes = await analyzeBatch(batch, key => archive.popularScreenshot(key));
      for (const note of notes) save.run(note.id, JSON.stringify(note));
    }
    ids.forEach((key, index) => {
      const { title, likes, comments } = posts.get(key);
      const { visual, emotion, copy, material, limitation } = studio.note(key);
      const body = archive.popularText(key).slice(0, 800);
      input.push({ number: index + 1, title, body, likes, comments, visual, emotion, copy, material, limitation });
    });
  } finally {
    archive.close();
  }
  studio.checkpoint(token, `已拆解 ${ids.length} 篇 · 正在融合选题与封面`);
  const result = await synthesize(input, animal, studio.recentIdeas(), () => {
    studio.checkpoint(token, '发现重复选题或素材覆盖不足，正在重新融合');
  });
  studio.db.prepare('UPDATE reports SET result=? WHERE token=?').run(JSON.stringify(result), token);
  return result;
}

async function drawBatch(label, items, draw) {
  const errors = [];
  for (const [index, item] of items.entries()) {
    studio.checkpoint(token, `${label} · ${index + 1}/${items.length}`);
    try {
      await draw(item, index);
    } catch (error) {
      errors.push(`第 ${index + 1} 张：${error.message}`);
    }
  }
  if (errors.length) throw new Error(errors.join(' '));
}

async function run() {
  if (action === 'analyze') {
    const result = await analyze(studio.report(id));
    return drawBatch('正在绘制封面', result.covers, async (cover, index) => {
      studio.saveCover(token, index, await generateCover(cover));
    });
  }
  if (action === 'cover') {
    const cover = studio.report(id).result.covers[position];
    studio.saveCover(token, position, await generateCover(cover));
    return;
  }
  const original = studio.image(id, position, job.variant);
  if (action === 'stories') {
    studio.saveStories(job, await suggestStories(original, job.previous));
    return;
  }
  if (action === 'gif') {
    if (job.story.kind === 'drawing') {
      const plan = await planDrawing(original);
      studio.checkpoint(token, '正在绘制创作过程 GIF');
      studio.saveAnimation(job, await renderDrawing(original, plan));
      return;
    }
    const sheet = await drawFrames(original, job.story);
    studio.checkpoint(token, '正在合成 GIF · ' + job.story.title);
    studio.saveAnimation(job, await assembleGif(original, sheet));
    return;
  }
  if (action === 'titles') {
    const copyInsight = studio.report(id).result.insights?.[2]?.finding?.trim();
    studio.saveTitles(token, position, await generateTitles(original, copyInsight));
    return;
  }
  const { animal } = studio.report(id).result.covers[position];
  const changes = ['改变面部表情和情绪', '改变肢体动作和姿势', '改变镜头视角和构图'];
  return drawBatch('正在生成变体', changes, async change => {
    studio.saveVariant(token, position, await generateCover({ animal, prompt: change }, original));
  });
}

try {
  await run();
  studio.finish(token);
} catch (error) {
  studio.finish(token, error.message);
} finally {
  studio.db.close();
}
