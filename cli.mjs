#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { generateComment } from './comment-agent.mjs';
import { loadConfig } from './config.mjs';
import { act, likePosts, publish, scheduleStatus, tick, withApp } from './jobs.mjs';
import { clock, validComment } from './rules.mjs';
import { Busy, State } from './state.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const scheduleLabel = 'local.xhs-agent';
const scheduleDomain = process.platform === 'darwin' ? `gui/${process.getuid()}` : null;
const scheduleTarget = `${scheduleDomain}/${scheduleLabel}`;
const directory = resolve(process.env.XHS_STATE_DIR || resolve(root, '.xhs'));
const device = { binary: process.env.XHS_AGENT_DEVICE, serial: process.env.XHS_SERIAL };
const usage = `node cli.mjs search 兔子 鸭子 [--min-likes 101] [--limit 10] [--pages 12]
node cli.mjs search --home [--limit 10]
node cli.mjs like <帖子 ID> [更多帖子 ID…]
node cli.mjs comment <帖子 ID> [--text '好可爱！']
node cli.mjs publish [--apply]
node cli.mjs status
node cli.mjs resolve-publish <published|not-published>
node cli.mjs tick
node cli.mjs schedule-start
node cli.mjs schedule-plist
node cli.mjs schedule-check
node cli.mjs schedule-stop`;
const flags = {
  search: { 'min-likes': { type: 'string' }, limit: { type: 'string' }, pages: { type: 'string' }, home: { type: 'boolean' } },
  like: {},
  comment: { text: { type: 'string' } },
  publish: { apply: { type: 'boolean' } },
  status: {},
  'resolve-publish': {},
  tick: {},
  'schedule-start': {},
  'schedule-plist': {},
  'schedule-check': {},
  'schedule-stop': {},
};

function integer(raw, fallback, name, min, max) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} 必须在 ${min}–${max} 之间`);
  return value;
}

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

function launcherStatus() {
  const label = scheduleLabel;
  if (!scheduleDomain) {
    return { label, loaded: null, state: 'unavailable', error: '定时任务需要 macOS 的 launchd' };
  }
  const result = spawnSync('launchctl', ['print', scheduleTarget], { encoding: 'utf8', timeout: 3_000 });
  if (result.status !== 0) {
    if (/Could not find service|Service not found/iu.test(result.stderr ?? '')) {
      return { label, loaded: false, state: 'not loaded' };
    }
    const error = result.error?.message ?? result.stderr?.trim();
    return { label, loaded: null, state: 'unavailable', error };
  }
  const lines = result.stdout.split('\n');
  const field = (name) => {
    const prefix = `\t${name} = `;
    return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).trim();
  };
  return {
    label, loaded: true, state: field('state'),
    installedPlist: field('path'), runInterval: field('run interval'), runs: field('runs'),
    lastExitCode: field('last exit code'), pid: field('pid'),
    stdoutPath: field('stdout path'), stderrPath: field('stderr path'),
  };
}

function schedulePlist({ checkIntervalSeconds }, codexBinary = process.env.XHS_CODEX_BIN) {
  const xml = (value) => value.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
  const string = (value) => `<string>${xml(value)}</string>`;
  const env = {
    PATH: [process.env.PATH ?? '', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter),
    XHS_STATE_DIR: directory,
  };
  if (device.binary) env.XHS_AGENT_DEVICE = device.binary;
  if (device.serial) env.XHS_SERIAL = device.serial;
  if (codexBinary) env.XHS_CODEX_BIN = codexBinary;
  const environment = Object.entries(env).map(([key, value]) => `    <key>${key}</key>${string(value)}`).join('\n');
  const args = [process.execPath, resolve(root, 'cli.mjs'), 'tick'].map(string).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(scheduleLabel)}
  <key>ProgramArguments</key><array>${args}</array>
  <key>WorkingDirectory</key>${string(root)}
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${checkIntervalSeconds}</integer>
  <key>StandardOutPath</key>${string(resolve(directory, 'schedule.log'))}
  <key>StandardErrorPath</key>${string(resolve(directory, 'schedule.err.log'))}
</dict>
</plist>
`;
}

function startSchedule() {
  const status = launcherStatus();
  if (status.loaded === null) throw new Error(status.error || '无法检查 launchd 服务状态');
  if (status.loaded) return console.log(`${scheduleLabel} 已加载。`);

  const config = loadConfig();
  const codexBinary = process.env.XHS_CODEX_BIN
    || spawnSync('/usr/bin/which', ['codex'], { encoding: 'utf8' }).stdout?.trim();
  const plist = schedulePlist(config, codexBinary);
  const launchAgents = join(homedir(), 'Library', 'LaunchAgents');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  mkdirSync(launchAgents, { recursive: true });
  const temporaryDirectory = mkdtempSync(join(launchAgents, `.${scheduleLabel}-`));
  const temporary = join(temporaryDirectory, `${scheduleLabel}.plist`);
  const destination = join(launchAgents, `${scheduleLabel}.plist`);
  try {
    writeFileSync(temporary, plist, { mode: 0o600 });
    execFileSync('plutil', ['-lint', temporary], { stdio: 'inherit' });
    renameSync(temporary, destination);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
  execFileSync('launchctl', ['bootstrap', scheduleDomain, destination], { stdio: 'inherit' });
  console.log(`${scheduleLabel} 已加载。`);
}

function stopSchedule() {
  const status = launcherStatus();
  if (status.loaded === null) throw new Error(status.error || '无法检查 launchd 服务状态');
  if (status.loaded) execFileSync('launchctl', ['bootout', scheduleTarget], { stdio: 'inherit' });
  console.log(`${scheduleLabel} 已停止。`);
}

async function search(state, keywords, values) {
  const limit = integer(values.limit, 10, '--limit', 1, 200);
  const minimum = integer(values['min-likes'], values.home ? 0 : 101, '--min-likes', 0, Number.MAX_SAFE_INTEGER);
  const pages = integer(values.pages, 12, '--pages', 1, 100);
  const sources = values.home ? ['home'] : [...new Set(keywords.map((word) => word.trim()).filter(Boolean))];
  if (sources.length === 0 || (values.home && keywords.length)) throw new Error('传入关键词或 --home');
  return withApp(device, async (app) => {
    const results = [];
    for (const source of sources) {
      const seen = new Set();
      if (sources.length > 1) console.error(`正在搜索「${source}」`);
      try {
        for await (const posts of app.pages(source, pages)) {
          for (const post of posts) {
            if (seen.has(post.id) || (post.likes ?? -1) < minimum) continue;
            state.remember(post);
            const { id, title, author, likes: countLabel } = post;
            seen.add(id);
            results.push({ id, title, author, minConfirmedLikes: countLabel, source });
            if (seen.size >= limit) break;
          }
          if (seen.size >= limit) break;
        }
        if (sources.length > 1) console.error(`「${source}」找到 ${seen.size} 篇`);
      } catch (error) {
        if (sources.length === 1) throw error;
        console.error(`「${source}」搜索中断，已找到 ${seen.size} 篇。 ${error.message}`);
        process.exitCode = 1;
      }
    }
    if (results.length) app.leaveOpen = true;
    return results;
  });
}

async function like(state, ids, day) {
  const targets = [...new Set(ids)].map((id) => {
    const post = state.target(id);
    if (!post) throw new Error(`找不到帖子 ID ${id}，请先运行 search`);
    return post;
  });
  return withApp({ ...device, resume: true }, async (app) => {
    const result = await likePosts(app, state, targets, day);
    app.leaveOpen = true;
    if (result.confirmed < result.requested) process.exitCode = 1;
    return targets.length === 1 ? { ...result.actions[0], confirmed: result.confirmed } : result;
  });
}

async function comment(state, id, message) {
  const target = state.target(id);
  if (!target) throw new Error('找不到帖子 ID，请先运行 search');
  return withApp({ ...device, resume: true }, async (app) => {
    const post = await app.locatePost(target);
    if (!post) throw new Error('帖子已不在可扫描的结果中，请重新 search');
    const detail = await app.detail(post);
    if (!detail || detail.unsupported) throw new Error('无法核对帖子详情或操作控件');
    const day = clock().day;
    if (!message && !state.action('comment', detail.id)) {
      message = await generateComment(detail.text, state.commentTexts(day));
      if (!message) return { id, action: 'comment', status: 'skipped', reason: '没有合适的短评，可用 --text 指定' };
    }
    const done = await act(app, state, 'comment', detail, post, { day, job: 'manual', message });
    return { id, action: 'comment', status: done ? 'done' : 'skipped' };
  });
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['help', '--help', '-h'].includes(command)) return console.log(usage);
  if (!Object.hasOwn(flags, command)) throw new Error(`未知命令 ${command}\n${usage}`);
  const { values, positionals } = parseArgs({ args, options: flags[command], allowPositionals: true });
  const required = ['comment', 'resolve-publish'].includes(command) ? 1 : 0;
  if (command === 'like' ? positionals.length === 0 : command !== 'search' && positionals.length !== required) {
    throw new Error(usage);
  }
  if (command === 'comment' && values.text !== undefined && !validComment(values.text)) {
    throw new Error('评论须为一行，少于 20 字');
  }
  if (command === 'resolve-publish' && !['published', 'not-published'].includes(positionals[0])) throw new Error(usage);
  if (command === 'schedule-start') return startSchedule();
  if (command === 'schedule-stop') return stopSchedule();
  const config = ['schedule-plist', 'schedule-check', 'tick'].includes(command) ? loadConfig() : undefined;
  const state = new State(directory, { readOnly: command === 'schedule-check' });
  try {
    if (command === 'schedule-plist') return process.stdout.write(schedulePlist(config));
    const now = new Date();
    const { day } = clock(now);
    if (command === 'status') return output(state.status(day));
    if (command === 'schedule-check') {
      const launcher = launcherStatus();
      state.db.exec('BEGIN');
      return output({ launcher, ...scheduleStatus(state, config, now) });
    }
    const result = await state.exclusive(() => {
      switch (command) {
        case 'search': return search(state, positionals, values);
        case 'like': return like(state, positionals, day);
        case 'comment': return comment(state, positionals[0], values.text);
        case 'publish': return withApp(device, (app) => publish(app, state, day, now, values.apply));
        case 'resolve-publish': return { slot: state.resolvePublish(positionals[0]), status: positionals[0] };
        case 'tick': return tick(state, device, config, now);
      }
    });
    if (command !== 'tick' || result.length) output(result);
    if (command === 'tick' && result.some((job) => job.error)) process.exitCode = 1;
  } catch (error) {
    if (command !== 'tick' || !(error instanceof Busy)) throw error;
  } finally {
    state.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
