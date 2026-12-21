import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { enableAutoVacuum } from './storage.mjs';
import { clock } from './rules.mjs';

export class Busy extends Error {}

const tableExists = (db, name) => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
).get(name));

export class State {
  constructor(directory, { readOnly = false } = {}) {
    const filename = resolve(directory, 'state.sqlite');
    if (readOnly && existsSync(filename)) {
      this.db = new DatabaseSync(filename, { readOnly: true });
      this.hasEngagementPosts = tableExists(this.db, 'engagement_post');
      this.hasPopularPosts = tableExists(this.db, 'popular_post');
      return;
    }
    if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(readOnly ? ':memory:' : filename);
    if (!readOnly) {
      this.lock = new DatabaseSync(resolve(directory, 'device-lock.sqlite'), { timeout: 0 });
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS setting (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS target (id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS job (
        day TEXT NOT NULL, name TEXT NOT NULL, phase TEXT NOT NULL, PRIMARY KEY (day, name)
      );
      CREATE TABLE IF NOT EXISTS action (
        kind TEXT NOT NULL, id TEXT NOT NULL, day TEXT NOT NULL, job TEXT NOT NULL,
        topic TEXT, detail TEXT, status TEXT NOT NULL, PRIMARY KEY (kind, id)
      );
      CREATE TABLE IF NOT EXISTS execution_log (
        id INTEGER PRIMARY KEY, time TEXT NOT NULL, kind TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, comment TEXT
      );
      CREATE TRIGGER IF NOT EXISTS trim_execution_log AFTER INSERT ON execution_log BEGIN
        DELETE FROM execution_log WHERE id <= NEW.id - 100;
      END;
      CREATE TABLE IF NOT EXISTS engagement_post (
        day TEXT NOT NULL, job TEXT NOT NULL, id TEXT NOT NULL, card TEXT NOT NULL,
        source TEXT NOT NULL, actions TEXT NOT NULL, message TEXT, done INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, job, id)
      );
      CREATE TABLE IF NOT EXISTS popular_post (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL,
        likes INTEGER NOT NULL, comments INTEGER NOT NULL, captured_at INTEGER NOT NULL, screenshot BLOB NOT NULL
      );
    `);
    this.hasEngagementPosts = true;
    this.hasPopularPosts = true;
  }

  close() {
    this.db.close();
    this.lock?.close();
  }

  async exclusive(work) {
    try {
      this.lock.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      if (error.errcode === 5) throw new Busy('设备正在执行另一条命令');
      throw error;
    }
    try {
      return await work();
    } finally {
      this.lock.exec('ROLLBACK');
    }
  }

  setting(name, fallback) {
    if (fallback !== undefined) this.db.prepare('INSERT OR IGNORE INTO setting VALUES (?, ?)').run(name, fallback);
    return this.db.prepare('SELECT value FROM setting WHERE name = ?').get(name)?.value;
  }

  logExecution(kind, post, detail, comment = null) {
    const title = post.title ?? '';
    const text = detail.text ?? '';
    const body = (text.startsWith(title + '\n') ? text.slice(title.length + 1) : text).trim();
    this.db.prepare('INSERT INTO execution_log (time, kind, title, body, comment) VALUES (?, ?, ?, ?, ?)')
      .run(clock().time, kind, title, body === title ? '' : body, comment);
  }

  executionLog() {
    if (!tableExists(this.db, 'execution_log')) return [];
    return this.db.prepare('SELECT * FROM execution_log ORDER BY id DESC LIMIT 100').all();
  }

  lastReplyCheck() {
    const value = this.setting('reply_last_check');
    return value === undefined ? undefined : Number(value);
  }

  recordReplyCheck(now) {
    this.db.prepare("INSERT OR REPLACE INTO setting VALUES ('reply_last_check', ?)").run(String(now));
  }

  saveReplyNotices(anchor, notices, day) {
    this.db.exec('BEGIN');
    try {
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO action (kind, id, day, job, topic, status)
        VALUES ('reply', ?, ?, 'replies', ?, 'queued')
      `);
      for (const { id, body, context } of notices) insert.run(id, day, JSON.stringify({ body, context }));
      this.db.prepare("INSERT OR REPLACE INTO setting VALUES ('reply_inbox_anchor', ?)").run(JSON.stringify(anchor));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  replyWork() {
    return this.db.prepare(`
      SELECT id, topic, detail, status FROM action
      WHERE kind = 'reply' AND status IN ('queued', 'pending') ORDER BY status = 'pending', rowid
    `).all();
  }

  pendingReplyCount() {
    return this.db.prepare("SELECT count(*) AS n FROM action WHERE kind = 'reply' AND status = 'pending'").get().n;
  }

  setReplyStatus(id, status, message = null) {
    this.db.prepare("UPDATE action SET status = ?, detail = ? WHERE kind = 'reply' AND id = ?")
      .run(status, message, id);
  }

  latestTaskReset() {
    const value = this.setting('task_reset');
    return value && JSON.parse(value);
  }

  resetTasks(day, at) {
    this.db.prepare('INSERT OR REPLACE INTO setting VALUES (?, ?)')
      .run('task_reset', JSON.stringify({ id: randomUUID(), day, at }));
  }

  claimTaskBatch(id) {
    return this.db.prepare('INSERT OR IGNORE INTO setting VALUES (?, ?)').run(`task_batch:${id}`, 'started').changes === 1;
  }

  remember({ id, source, title, author }) {
    this.db.prepare('INSERT OR IGNORE INTO target VALUES (?, ?, ?, ?)').run(id, source, title, author);
  }

  target(id) {
    return this.db.prepare('SELECT * FROM target WHERE id = ?').get(id);
  }

  hasPopularPost(id) {
    return this.hasPopularPosts && Boolean(this.db.prepare('SELECT 1 FROM popular_post WHERE id = ?').get(id));
  }

  savePopularPost({ id, title, author, text, likes, comments, screenshot }) {
    this.db.prepare(`
      INSERT OR IGNORE INTO popular_post (id, title, author, text, likes, comments, captured_at, screenshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, title, author, text, likes, comments, Date.now(), screenshot);
  }

  deletePopularPost(id) {
    if (!this.hasPopularPost(id)) return false;
    enableAutoVacuum(this.db);
    const { changes } = this.db.prepare('DELETE FROM popular_post WHERE id=?').run(id);
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return changes > 0;
  }

  popularText(id) {
    return this.db.prepare('SELECT text FROM popular_post WHERE id=?').get(id)?.text ?? '';
  }

  popularPosts() {
    if (!this.hasPopularPosts) return [];
    return this.db.prepare(`
      SELECT id, title, author, text, likes, comments, captured_at AS capturedAt
      FROM popular_post ORDER BY captured_at DESC, rowid DESC
    `).all();
  }

  popularScreenshot(id) {
    if (!this.hasPopularPosts) return undefined;
    return this.db.prepare('SELECT screenshot FROM popular_post WHERE id = ?').get(id)?.screenshot;
  }

  phase(day, name, phase) {
    if (phase) this.db.prepare('INSERT OR REPLACE INTO job VALUES (?, ?, ?)').run(day, name, phase);
    return this.db.prepare('SELECT phase FROM job WHERE day = ? AND name = ?').get(day, name)?.phase;
  }

  latestManualRun(day, job) {
    return this.db.prepare(`
      SELECT name, phase FROM job WHERE day = ? AND name GLOB ? ORDER BY rowid DESC LIMIT 1
    `).get(day, `manual:${job}:*`);
  }

  manualRun(name) {
    return this.db.prepare('SELECT day, phase FROM job WHERE name = ?').get(name);
  }

  attempted(kind, ...ids) {
    return ids.some((id) => this.action(kind, id));
  }

  action(kind, id) {
    return this.db.prepare('SELECT * FROM action WHERE kind = ? AND id = ?').get(kind, id);
  }

  usedToday(day, ...ids) {
    return ids.some((id) => this.db.prepare(`
      SELECT 1 FROM action WHERE id = ? AND day = ? AND kind IN ('like', 'comment')
    `).get(id, day));
  }

  commentTexts(day) {
    return new Set(this.db.prepare("SELECT detail FROM action WHERE day = ? AND kind = 'comment'").all(day)
      .map((row) => row.detail));
  }

  count(day, job, kind) {
    const rows = this.db.prepare(`
      SELECT status, count(*) AS n FROM action
      WHERE day = ? AND job = ? AND kind = ?
      GROUP BY status
    `).all(day, job, kind);
    const done = rows.find((row) => row.status === 'done')?.n ?? 0;
    const pending = rows.find((row) => row.status === 'pending')?.n ?? 0;
    return { done, pending, total: done + pending };
  }

  pendingActions(day, job, kind) {
    return this.db.prepare(`
      SELECT action.id, action.detail, target.title, target.author
      FROM action LEFT JOIN target ON target.id = action.id
      WHERE action.day = ? AND action.job = ? AND action.kind = ? AND action.status = 'pending'
    `).all(day, job, kind);
  }

  selectEngagementPost(day, job, post, id, actions, message) {
    this.remember(post);
    this.db.prepare(`
      INSERT INTO engagement_post (day, job, id, card, source, actions, message) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(day, job, id, post.id, post.source, JSON.stringify(actions), message ?? null);
  }

  activeEngagementPost(day, job) {
    const row = this.db.prepare(`
      SELECT p.*, t.title, t.author FROM engagement_post p JOIN target t ON t.id = p.card
      WHERE p.day = ? AND p.job = ? AND p.done = 0
    `).get(day, job);
    return row && { ...row, actions: JSON.parse(row.actions) };
  }

  engagementPostCounts(day, job) {
    if (!this.hasEngagementPosts) return { done: 0, pending: 0, total: 0 };
    return this.db.prepare(`
      SELECT count(*) FILTER (WHERE done = 1) AS done,
        count(*) FILTER (WHERE done = 0) AS pending, count(*) AS total
      FROM engagement_post WHERE day = ? AND job = ?
    `).get(day, job);
  }

  completeEngagementPost(day, job, id) {
    this.db.prepare('UPDATE engagement_post SET done = 1 WHERE day = ? AND job = ? AND id = ?').run(day, job, id);
  }

  discardEngagementPost(day, job, id) {
    this.db.prepare('DELETE FROM engagement_post WHERE day = ? AND job = ? AND id = ? AND done = 0').run(day, job, id);
  }

  recordPending({ kind, id, day, job, topic: animal = null, detail = null }) {
    this.db.prepare('INSERT INTO action VALUES (?, ?, ?, ?, ?, ?, ?)').run(kind, id, day, job, animal, detail, 'pending');
  }

  discardPending(kind, id) {
    this.db.prepare("DELETE FROM action WHERE kind = ? AND id = ? AND status = 'pending'").run(kind, id);
  }

  async commit(action, send) {
    this.recordPending(action);
    await send();
    this.confirm(action.kind, action.id);
  }

  confirm(kind, id) {
    this.db.prepare("UPDATE action SET status = 'done' WHERE kind = ? AND id = ?").run(kind, id);
  }

  pendingPublish() {
    return this.db.prepare("SELECT * FROM action WHERE kind = 'publish' AND status = 'pending'").get();
  }

  publishedOn(day) {
    return Boolean(this.db.prepare("SELECT 1 FROM action WHERE kind = 'publish' AND day = ? AND status = 'done' LIMIT 1")
      .get(day));
  }

  resolvePublish(result) {
    const pending = this.pendingPublish();
    if (!pending) throw new Error('没有待确认的发布');
    if (result === 'published') this.confirm('publish', pending.id);
    else this.db.prepare("DELETE FROM action WHERE kind = 'publish' AND id = ?").run(pending.id);
    return pending.id;
  }

  status(day) {
    return {
      jobs: this.db.prepare('SELECT * FROM job WHERE day = ? ORDER BY name').all(day),
      actions: this.db.prepare("SELECT * FROM action WHERE day = ? OR status = 'pending' ORDER BY day, rowid").all(day),
    };
  }
}
