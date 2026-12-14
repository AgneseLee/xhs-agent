import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
