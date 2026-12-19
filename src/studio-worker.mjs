import { State } from './state.mjs';
import { Studio } from './studio.mjs';
import { analyzeBatch, synthesize, generateCover } from './inspiration.mjs';

const [directory, payload] = process.argv.slice(2);
const { id, token, position } = JSON.parse(payload);
const studio = new Studio(directory);

async function analyze(ids) {
  const archive = new State(directory, { readOnly: true });
  const input = [];
  try {
    const posts = new Map(archive.popularPosts().map(post => [post.id, post]));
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
      input.push({ number: index + 1, title, likes, comments, visual, emotion, copy, material, limitation });
    });
  } finally {
    archive.close();
  }
  studio.checkpoint(token, `已拆解 ${ids.length} 篇 · 正在融合选题与封面`);
  const result = await synthesize(input);
  studio.db.prepare('UPDATE reports SET result=?, token=NULL WHERE token=?').run(JSON.stringify(result), token);
}

try {
  const report = studio.report(id);
  if (position === undefined) {
    await analyze(report.ids);
  } else {
    const png = await generateCover(report.result.covers[position].prompt, directory);
    studio.saveCover(token, position, png);
  }
} catch (error) {
  studio.fail(token, error.message);
} finally {
  studio.db.close();
}
