import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
      CREATE TABLE IF NOT EXISTS covers (
        report TEXT, position INTEGER, version TEXT, png BLOB,
        PRIMARY KEY(report, position)
      );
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

  note(id) {
    const row = this.db.prepare('SELECT data FROM notes WHERE post=?').get(id);
    return row && JSON.parse(row.data);
  }

  report(id) {
    const row = this.db.prepare('SELECT * FROM reports WHERE id=?').get(id);
    if (!row) return null;
    const { posts, token, result, created, progress, error } = row;
    const ids = JSON.parse(posts);
    const covers = this.db.prepare('SELECT position, version FROM covers WHERE report=?').all(id);
    return {
      id, created, progress, error, active: Boolean(token), ids,
      result: JSON.parse(result), notes: result ? ids.map(post => this.note(post)) : [],
      versions: Object.fromEntries(covers.map(cover => [cover.position, cover.version])),
    };
  }

  start({ id, posts, position }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM reports WHERE token IS NOT NULL').get()) {
        throw new Error('已有任务正在运行，请稍后再试。');
      }
      const token = randomUUID();
      const now = Date.now();
      if (posts) {
        id = randomUUID();
        this.db.prepare('INSERT INTO reports (id, created, posts, updated) VALUES (?, ?, ?, ?)')
          .run(id, now, JSON.stringify(posts), now);
      }
      const report = this.report(id);
      if (!report) throw new Error('报告不存在。');
      let progress = '正在整理素材';
      if (position !== undefined) {
        const cover = report.result?.covers[position];
        if (!cover || !Number.isInteger(position)) throw new Error('封面不存在。');
        progress = '正在绘制 · ' + cover.direction;
      } else if (report.result) {
        throw new Error('这份分析已完成。');
      }
      this.db.prepare('UPDATE reports SET token=?, updated=?, progress=?, error=NULL WHERE id=?')
        .run(token, now, progress, id);
      this.db.exec('COMMIT');
      return { id, token, position };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  fail(token, message) {
    this.db.prepare('UPDATE reports SET token=NULL, error=? WHERE token=?').run(message, token);
  }

  checkpoint(token, progress) {
    const update = this.db.prepare('UPDATE reports SET updated=?, progress=? WHERE token=?');
    if (!update.run(Date.now(), progress, token).changes) throw new Error('任务已过期。');
  }

  saveCover(token, position, png) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT OR REPLACE INTO covers (report, position, version, png)
        SELECT id, ?, ?, ? FROM reports WHERE token=?
      `).run(position, token, png, token);
      this.db.prepare('UPDATE reports SET token=NULL WHERE token=?').run(token);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
