import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { animalLimit } from './animals.mjs';
import { enableAutoVacuum } from './storage.mjs';

// Resolve the selected story on the server. A retry still works after refreshing the choices.
function animationSelection(report, { action, position, variant, batch, choice, retry, kind }) {
  if (variant !== null && !report.variants[position]?.includes(variant)) throw new Error('变体不存在。');
  const stories = report.result.covers[position].stories?.[variant ?? 'original'];
  if (action === 'stories') return { variant, previous: stories?.choices };

  let story;
  if (retry !== undefined) {
    story = report.animations.find(item => item.id === retry && item.position === position &&
      item.version === report.versions[position] && item.variant === variant)?.story;
  } else if (kind === 'drawing') {
    story = { kind, title: '创作过程', steps: ['起稿', '结构与细节', '彩铅铺底', '彩铅叠色', '水彩环境', '完成展示'] };
  } else if (stories && stories.batch === batch && Number.isInteger(choice)) {
    story = stories.choices[choice];
  }
  if (!story) throw new Error('分镜已更新，请重新选择。');
  return { variant, story };
}

export class Studio {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'studio.sqlite'), { timeout: 3000 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notes (post TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY, created INTEGER NOT NULL, posts TEXT NOT NULL,
        result TEXT, token TEXT, updated INTEGER NOT NULL, progress TEXT, error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_report ON reports((1)) WHERE token IS NOT NULL;
      CREATE TABLE IF NOT EXISTS report_animals (
        report TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE, animal TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS covers (
        report TEXT, position INTEGER, version TEXT, png BLOB,
        PRIMARY KEY(report, position)
      );
      CREATE TABLE IF NOT EXISTS variants (
        id INTEGER PRIMARY KEY AUTOINCREMENT, report TEXT NOT NULL, position INTEGER NOT NULL, png BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS variants_by_cover ON variants(report, position);
      CREATE TABLE IF NOT EXISTS animations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, report TEXT NOT NULL, position INTEGER NOT NULL,
        version TEXT NOT NULL, variant INTEGER, story TEXT NOT NULL, created INTEGER NOT NULL, gif BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS animations_by_cover ON animations(report, position);
    `);
    // The worker checkpoints each batch. One model call is limited to six minutes.
    this.db.prepare("UPDATE reports SET token=NULL, error='任务已中断，请重试。' WHERE token IS NOT NULL AND updated < ?")
      .run(Date.now() - 8 * 60_000);
  }

  history() {
    return this.db.prepare(`
      SELECT id, created, json_array_length(posts) AS count, json_extract(result,'$.name') AS name,
             token IS NOT NULL AS active, error FROM reports ORDER BY created DESC
    `).all();
  }

  recentIdeas() {
    const reports = this.db.prepare(`
      SELECT result FROM reports WHERE result IS NOT NULL ORDER BY created DESC LIMIT 5
    `).all();
    return reports.flatMap(({ result }) => JSON.parse(result).covers.filter(Boolean)
      .map(({ title, scene, fusion }) => ({ title, scene: scene || fusion?.slice(0, 120) })));
  }

  note(id) {
    const row = this.db.prepare('SELECT data FROM notes WHERE post=?').get(id);
    return row && JSON.parse(row.data);
  }

  report(id) {
    const row = this.db.prepare('SELECT reports.*, animal FROM reports LEFT JOIN report_animals ON report=id WHERE id=?').get(id);
    if (!row) return null;
    const { posts, token, result, created, progress, error } = row;
    const ids = JSON.parse(posts);
    const covers = this.db.prepare('SELECT position, version FROM covers WHERE report=?').all(id);
    const variants = {};
    for (const row of this.db.prepare('SELECT position, id FROM variants WHERE report=? ORDER BY id').all(id)) {
      (variants[row.position] ??= []).push(row.id);
    }
    const animations = this.db.prepare(`
      SELECT id, position, version, variant, story, created FROM animations WHERE report=? ORDER BY id DESC
    `).all(id).map(row => ({ ...row, story: JSON.parse(row.story) }));
    return {
      id, animal: row.animal, created, progress, error, active: Boolean(token), ids, variants, animations,
      result: JSON.parse(result), notes: result ? ids.map(post => this.note(post)) : [],
      versions: Object.fromEntries(covers.map(cover => [cover.position, cover.version])),
    };
  }

  image(id, position, variant = null) {
    if (variant !== null) {
      return this.db.prepare('SELECT png FROM variants WHERE report=? AND position=? AND id=?')
        .get(id, position, variant)?.png;
    }
    return this.db.prepare('SELECT png FROM covers WHERE report=? AND position=?').get(id, position)?.png;
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  start({ id, posts, animal = null, position, version, variant = null, batch, choice, retry, kind,
    action = position === undefined ? 'analyze' : 'cover' }) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM reports WHERE token IS NOT NULL').get()) {
        throw new Error('已有任务正在运行，请稍后再试。');
      }
      const token = randomUUID();
      const now = Date.now();
      if (posts) {
        id = randomUUID();
        this.db.prepare('INSERT INTO reports (id, created, posts, updated) VALUES (?, ?, ?, ?)')
          .run(id, now, JSON.stringify(posts), now);
        if (animal !== null) {
          if (typeof animal !== 'string' || !animal.trim() || animal.trim().length > animalLimit || /[\r\n]/u.test(animal)) {
            throw new Error(`请输入 1 至 ${animalLimit} 字的动物描述。`);
          }
          this.db.prepare('INSERT INTO report_animals (report, animal) VALUES (?, ?)').run(id, animal.trim());
        }
      }
      const report = this.report(id);
      if (!report) throw new Error('报告不存在。');
      let progress = '正在整理素材';
      const job = { id, token, position, action };
      if (action === 'analyze') {
        if (report.result) throw new Error('这份分析已完成。');
      } else {
        const cover = report.result?.covers[position];
        if (!cover || !Number.isInteger(position)) throw new Error('封面不存在。');
        const label = {
          cover: '正在绘制', titles: '正在生成标题', variants: '正在生成变体', draft: '正在保存到手机草稿箱',
          stories: '正在设计三个分镜', gif: '正在绘制动图',
        };
        if (typeof action !== 'string' || !Object.hasOwn(label, action)) throw new Error('未知封面操作。');
        if (action !== 'cover' && !report.versions[position]) throw new Error('请先生成封面。');
        if (['draft', 'stories', 'gif'].includes(action) && version !== report.versions[position]) {
          throw new Error('封面已更新，请重新选择。');
        }
        if (action === 'stories' || action === 'gif') {
          Object.assign(job, animationSelection(report, { action, position, variant, batch, choice, retry, kind }));
        }
        progress = (job.story?.kind === 'drawing' ? '正在规划创作过程' : label[action]) + ' · ' + cover.direction;
      }
      this.db.prepare('UPDATE reports SET token=?, updated=?, progress=?, error=NULL WHERE id=?')
        .run(token, now, progress, id);
      return job;
    });
  }

  finish(token, error = null) {
    this.db.prepare('UPDATE reports SET token=NULL, error=? WHERE token=?').run(error, token);
  }

  checkpoint(token, progress) {
    const update = this.db.prepare('UPDATE reports SET updated=?, progress=? WHERE token=?');
    if (!update.run(Date.now(), progress, token).changes) throw new Error('任务已过期。');
  }

  saveTitles(token, position, titles) {
    this.db.prepare('UPDATE reports SET result=json_set(result, ?, json(?)) WHERE token=?')
      .run(`$.covers[${position}].titles`, JSON.stringify(titles), token);
  }

  saveStories({ token, position, variant }, choices) {
    this.db.prepare('UPDATE reports SET result=json_set(result, ?, json(?)) WHERE token=?')
      .run(`$.covers[${position}].stories.${variant ?? 'original'}`, JSON.stringify({ batch: token, choices }), token);
  }

  saveAnimation({ token, position, variant, story }, gif) {
    this.db.prepare(`
      INSERT INTO animations (report, position, version, variant, story, created, gif)
      SELECT report, position, version, ?, ?, ?, ? FROM covers
      WHERE report=(SELECT id FROM reports WHERE token=?) AND position=?
    `).run(variant, JSON.stringify(story), Date.now(), gif, token, position);
  }

  animation(id, animation) {
    return this.db.prepare('SELECT gif FROM animations WHERE report=? AND id=?').get(id, animation)?.gif;
  }

  deleteAnimation(id, animation) {
    const deleted = this.db.prepare(`
      DELETE FROM animations WHERE report=? AND id=? AND report IN (SELECT id FROM reports WHERE token IS NULL)
    `).run(id, animation);
    if (!deleted.changes) throw new Error('动图不存在或报告正在生成。');
  }

  markDraftSaved(token, position) {
    const update = this.db.prepare('UPDATE reports SET result=json_set(result, ?, ?) WHERE token=?')
      .run(`$.covers[${position}].draftSavedAt`, Date.now(), token);
    if (!update.changes) throw new Error('手机草稿已保存，报告标记未更新。');
  }

  saveVariant(token, position, png) {
    this.db.prepare('INSERT INTO variants (report, position, png) SELECT id, ?, ? FROM reports WHERE token=?')
      .run(position, png, token);
  }

  saveCover(token, position, png) {
    this.transaction(() => {
      this.db.prepare(`
        INSERT OR REPLACE INTO covers (report, position, version, png)
        SELECT id, ?, ?, ? FROM reports WHERE token=?
      `).run(position, token, png, token);
      this.db.prepare('DELETE FROM variants WHERE report=(SELECT id FROM reports WHERE token=?) AND position=?')
        .run(token, position);
      const path = `$.covers[${position}]`;
      this.db.prepare('UPDATE reports SET result=json_remove(result, ?, ?, ?) WHERE token=?')
        .run(path + '.titles', path + '.draftSavedAt', path + '.stories', token);
    });
  }

  analyzingPost(id) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM reports, json_each(reports.posts)
      WHERE token IS NOT NULL AND result IS NULL AND json_each.value=?
    `).get(id));
  }

  deleteReport(id) {
    enableAutoVacuum(this.db);
    this.transaction(() => {
      const row = this.db.prepare('SELECT token FROM reports WHERE id=?').get(id);
      if (!row) throw new Error('报告不存在。');
      if (row.token) throw new Error('报告正在生成，请稍后再试。');
      this.db.prepare('DELETE FROM animations WHERE report=?').run(id);
      this.db.prepare('DELETE FROM variants WHERE report=?').run(id);
      this.db.prepare('DELETE FROM covers WHERE report=?').run(id);
      this.db.prepare('DELETE FROM reports WHERE id=?').run(id);
    });
  }

  deleteCover(id, position) {
    this.transaction(() => {
      const report = this.report(id);
      if (report?.active) throw new Error('报告正在生成，请稍后再试。');
      if (!Number.isInteger(position) || !report?.result?.covers[position]) throw new Error('封面不存在。');

      // Keep the positions used by the remaining images and their variants.
      this.db.prepare('UPDATE reports SET result=json_set(result, ?, NULL) WHERE id=?')
        .run(`$.covers[${position}]`, id);
      this.db.prepare('DELETE FROM covers WHERE report=? AND position=?').run(id, position);
      this.db.prepare('DELETE FROM variants WHERE report=? AND position=?').run(id, position);
      this.db.prepare('DELETE FROM animations WHERE report=? AND position=?').run(id, position);
    });
  }
}
