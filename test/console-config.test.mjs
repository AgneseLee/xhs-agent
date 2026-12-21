import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sortTasksByStartTime } from '../app/task-order.mjs';
import { ConfigConflict, ConfigError, configSnapshot, loadConfig, saveSchedule } from '../src/config.mjs';

test('console saves task changes without replacing other settings or losing external edits', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'xhs-console-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'config.json');
  const original = { checkIntervalSeconds: 45, schedule: [] };
  writeFileSync(file, JSON.stringify(original));

  const task = { id: 7, starttime: '12:00', type: 'home', desc: '首页', actions: ['like'], postCount: 3 };
  const initial = configSnapshot(file);
  const created = saveSchedule(file, { revision: initial.revision, schedule: [task] });
  assert.deepEqual(configSnapshot(file), created);
  assert.equal(loadConfig(file).schedule[0].minLikes, 100);
  assert.equal(loadConfig(file).schedule[0].enabled, true);
  assert.equal(Object.hasOwn(created.config.schedule[0], 'minLikes'), false);

  const updated = saveSchedule(file, { revision: created.revision, schedule: [{ ...task, desc: '每日首页', enabled: false }] });
  assert.equal(updated.config.schedule[0].id, task.id);
  assert.equal(updated.config.schedule[0].desc, '每日首页');
  assert.equal(loadConfig(file).schedule[0].enabled, false);
  assert.throws(() => saveSchedule(file, { revision: updated.revision, schedule: [{ ...task, enabled: 'false' }] }), ConfigError);
  assert.throws(() => saveSchedule(file, { revision: updated.revision, schedule: [task, task] }), ConfigError);
  assert.deepEqual(configSnapshot(file), updated);

  const manualEdit = JSON.stringify({ ...updated.config, checkIntervalSeconds: 60 });
  writeFileSync(file, manualEdit);
  assert.throws(() => saveSchedule(file, { revision: updated.revision, schedule: [] }), ConfigConflict);
  assert.equal(readFileSync(file, 'utf8'), manualEdit);
  const deleted = saveSchedule(file, { revision: configSnapshot(file).revision, schedule: [] });
  assert.deepEqual(deleted.config, { checkIntervalSeconds: 60, schedule: [] });
  assert.deepEqual(configSnapshot(file), deleted);
});

test('extra times are unique within each engagement task and the earliest time determines list order', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'xhs-console-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'config.json');
  writeFileSync(file, JSON.stringify({ checkIntervalSeconds: 30, schedule: [] }));
  const home = { id: 2, type: 'home', desc: '首页', starttime: '12:00', actions: ['like'], postCount: 3 };
  const search = { ...home, id: 1, type: 'search', keyword: '兔子', starttime: '18:00', extraTimes: ['20:00', '08:00'] };
  const schedule = [home, search];
  const { revision } = saveSchedule(file, { revision: configSnapshot(file).revision, schedule });
  assert.deepEqual(sortTasksByStartTime(configSnapshot(file).config.schedule), [search, home]);
  assert.deepEqual(loadConfig(file).schedule[1].extraTimes, ['20:00', '08:00']);
  for (const extraTimes of ['08:00', null, ['8:00'], ['24:00'], ['12:00'], ['08:00', '08:00']]) {
    assert.throws(() => saveSchedule(file, { revision, schedule: [{ ...home, extraTimes }] }), /extraTimes/);
  }
  for (const type of ['publish', 'reply']) {
    const task = { ...search, type, yieldBeforeSeconds: 30, intervalMinutes: 20 };
    assert.throws(() => saveSchedule(file, { revision, schedule: [task] }), /extraTimes/);
  }
  assert.deepEqual(saveSchedule(file, { revision, schedule: [home] }).config.schedule, [home]);
});

test('console stores the recurring reply task in the schedule and sorts it after fixed-time tasks', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'xhs-console-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'config.json');
  const fixed = { id: 1, starttime: '12:00', type: 'home', desc: '首页', actions: ['like'], postCount: 3 };
  const reply = { id: 6, type: 'reply', desc: '自动回复评论', intervalMinutes: 5 };
  writeFileSync(file, JSON.stringify({ checkIntervalSeconds: 30, schedule: [fixed] }));

  const created = saveSchedule(file, { revision: configSnapshot(file).revision, schedule: [reply, fixed] });
  assert.deepEqual(sortTasksByStartTime(created.config.schedule), [fixed, reply]);
  assert.throws(() => saveSchedule(file, {
    revision: created.revision, schedule: [reply, { ...reply, id: 7 }],
  }), /最多配置一个 reply 任务/);
  assert.throws(() => saveSchedule(file, {
    revision: created.revision, schedule: [{ ...reply, intervalMinutes: 0 }],
  }), ConfigError);
  const disabled = { ...reply, intervalMinutes: 10, enabled: false };
  const edited = saveSchedule(file, { revision: created.revision, schedule: [disabled, fixed] });
  assert.deepEqual(loadConfig(file).schedule[0], disabled);
  assert.deepEqual(saveSchedule(file, { revision: edited.revision, schedule: [fixed] }).config.schedule, [fixed]);
});
