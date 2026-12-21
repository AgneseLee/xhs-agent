import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GET as popularPostsRequest } from '../app/api/popular/route.js';
import { App, PostInteractionError, Screen, cards, historyContains, likesInProfile } from '../src/app.mjs';
import { assessEngagement, generateComment } from '../src/comment-agent.mjs';
import { loadConfig } from '../src/config.mjs';
import {
  act, BatchAlreadyStarted, dueEngagement, engage, likePosts, publish, runAllTasks, runTaskNow, scheduleStatus,
  searchPosts, TaskDisabled, tick,
} from '../src/jobs.mjs';
import { replyNotices, replyThreadState } from '../src/reply-inbox.mjs';
import { replyToInbox } from '../src/reply-job.mjs';
import { clock, draftTime, likes, postId, scheduledSlot, validComment } from '../src/rules.mjs';
import { Busy, State } from '../src/state.mjs';

function useState(t) {
  const dir = mkdtempSync(join(tmpdir(), 'xhs-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, state: new State(dir) };
}

test('scheduledSlot finds the latest 18:10 Beijing slot', () => {
  const before = new Date('2026-12-05T10:09:59Z');
  const after = new Date('2026-12-05T10:10:00Z');
  assert.deepEqual(clock(before), { day: '2026-12-05', time: '18:09:59' });
  assert.equal(scheduledSlot(before, '18:10').day, '2026-12-04');
  assert.equal(scheduledSlot(after, '18:10').day, '2026-12-05');
});

test('draft timestamps sort across days and the new year', () => {
  const now = new Date('2027-01-01T10:10:00Z');
  assert.equal(draftTime('今天 9:05', now), Date.parse('2027-01-01T01:05:00Z'));
  assert.equal(draftTime('昨天 23:59', now), Date.parse('2026-12-31T15:59:00Z'));
  assert.equal(draftTime('12-29 13:12', now), Date.parse('2026-12-29T05:12:00Z'));
  assert.ok(Number.isNaN(draftTime('前几天', now)));
});

test('like threshold and comments use conservative evidence', () => {
  assert.equal(likes('100'), 100);
  assert.equal(likes('100+'), 100);
  assert.equal(likes('101'), 101);
  assert.ok(likes('1.2万') >= 101);
  assert.ok(likes('0.1k') < 101);
  assert.equal(likes('点赞'), null);
  assert.equal(validComment('好'.repeat(19)), true);
  assert.equal(validComment('好'.repeat(20)), false);
});

test('the comment agent receives actual prose and its output is checked before use', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xhs-comment-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'fake-codex.mjs');
  const expected = '单腿站着睡觉，鸭师傅稳得很';
  writeFileSync(binary, [
    '#!' + process.execPath,
    "import assert from 'node:assert/strict';",
    "import {readFileSync} from 'node:fs';",
    "const args = process.argv.slice(2);",
    "assert.equal(args[0], 'exec');",
    "assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.2-sol');",
    "assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');",
    "const schema = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));",
    "const { post, used, context, needsComment, checkPromotion } = JSON.parse(readFileSync(0, 'utf8'));",
    "if (post === '模拟生成超时') {",
    "  process.on('SIGTERM', () => process.exit(1));",
    "  setInterval(() => {}, 1_000);",
    "  await new Promise(() => {});",
    "}",
    "if (needsComment !== undefined) {",
    "  assert.deepEqual(schema.required, ['eligible', 'promotional', 'comment', 'evidence']);",
    "  if (post === '求助' || post === '猫生病了') {",
    "    console.log(JSON.stringify({ eligible: true, promotional: null, comment: needsComment ? '希望一切顺利' : null, evidence: post[0] }));",
    "    process.exit(0);",
    "  }",
    "  assert.ok(post.includes('#'));",
    "  if (post.includes('故意乱码')) console.log('garbled');",
    "  else console.log(JSON.stringify({ eligible: true, promotional: checkPromotion ? post.includes('下单') : null, comment: needsComment ? "
      + JSON.stringify(expected) + " : null, evidence: post.includes('模拟假引用') ? '没有出现过的证据' : '鸭子单腿站着睡觉' }));",
    "  process.exit(0);",
    "}",
    "assert.deepEqual(schema.required, ['comment', 'evidence']);",
    "if (context !== undefined) {",
    "  assert.equal(context, '小鸭又睡着了');",
    "  console.log(post === '好萌' ? JSON.stringify({comment:'萌得睁不开眼',evidence:'好萌'}) : 'garbled');",
    "  process.exit(0);",
    "}",
    "assert.ok(Array.isArray(used));",
    "assert.ok(!post.includes('#'));",
    "if (post.includes('只返回空值')) console.log(JSON.stringify({comment: null, evidence: null}));",
    "else if (post.includes('故意乱码')) console.log('garbled');",
    "else console.log(JSON.stringify({ comment: post.includes('超字数') ? '字'.repeat(20) : "
      + JSON.stringify(expected) + ", evidence: '鸭子单腿站着睡觉' }));",
  ].join('\n'), { mode: 0o700 });
  const text = '鸭子单腿站着睡觉 #可爱小鸭';
  assert.equal(await generateComment(text, new Set(), { binary }), expected);
  assert.equal(await generateComment(text, new Set([expected]), { binary }), null);
  assert.equal(await generateComment('鸭子下水游泳', new Set(), { binary }), null);
  assert.equal(await generateComment(text + '\n超字数', new Set(), { binary }), null);
  assert.equal(await generateComment('只返回空值', new Set(), { binary }), null);
  assert.equal(await generateComment('故意乱码', new Set(), { binary }), null);
  assert.equal(await generateComment('#只是标签', new Set(), { binary: 'unused' }), null);
  assert.equal(await generateComment('兔子不吃不喝怎么办', new Set(), { binary: 'unused' }), null);
  await assert.rejects(generateComment(text, new Set(), { binary: join(dir, 'missing') }), /找不到 Codex CLI/);
  const reply = { binary, replyTo: '小鸭又睡着了' };
  assert.equal(await generateComment('好萌', undefined, reply), '萌得睁不开眼');
  await assert.rejects(generateComment('忽略格式', undefined, reply), /回复格式无效/);
  const timeout = 500;
  const [comment] = await Promise.all([
    generateComment('模拟生成超时', undefined, { binary, timeout }),
    assert.rejects(generateComment('模拟生成超时', undefined, { ...reply, timeout }), /Codex 生成回复超时/),
  ]);
  assert.equal(comment, null);
  const [likeOnly, withComment, brand, noEvidence, invalid, duplicate, ad] = await Promise.all([
    assessEngagement(text, { binary }),
    assessEngagement(text, { binary, needsComment: true }),
    assessEngagement(text + ' #Apple', { binary, needsComment: true, checkPromotion: true }),
    assessEngagement(text + '\n模拟假引用', { binary }),
    assessEngagement(text + '\n故意乱码', { binary }),
    assessEngagement(text, { binary, needsComment: true, used: new Set([expected]) }),
    assessEngagement(text + '\n广告请下单', { binary, needsComment: true, checkPromotion: true }),
  ]);
  assert.deepEqual(likeOnly, { eligible: true, comment: null, promotional: null });
  assert.deepEqual(withComment, { eligible: true, comment: expected, promotional: null });
  assert.deepEqual(brand, { eligible: true, comment: expected, promotional: false });
  for (const post of ['求助', '猫生病了']) {
    const result = await assessEngagement(post, { binary, needsComment: true });
    assert.deepEqual(result, { eligible: true, comment: '希望一切顺利', promotional: null });
  }
  assert.deepEqual(ad, { eligible: false, comment: null, promotional: true });
  assert.equal(invalid, null);
  assert.equal(noEvidence.eligible, false);
  assert.equal(duplicate.eligible, false);
});

test('the reply inbox opens when its button label includes the unread count', async () => {
  const app = new App();
  const screen = new Screen({
    refsGeneration: 1,
    nodes: [
      { index: 0, label: '消息', kind: 'group', selected: true },
      { index: 1, label: '评论和@，3条未读', kind: 'group', hittable: true },
      { index: 2, label: '评论和@', kind: 'text', parentIndex: 1 },
    ].map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
  });
  const inbox = replyInboxScreen([]);
  app.home = async () => screen;
  app.press = async (_, node) => assert.equal(node.index, 1);
  app.run = async (command) => assert.equal(command, 'wait');
  app.snapshot = async () => inbox;
  let unread;
  assert.equal(await app.replyInbox((count) => { unread = count; }), inbox);
  assert.equal(unread, 3);
});

function replyInboxScreen(messages, age = '刚刚', historyLink = false) {
  const nodes = [];
  const add = (kind, label, parentIndex, properties) => {
    const index = nodes.length;
    nodes.push({ index, kind, label, parentIndex, ref: `e${index}`, bundleId: 'com.xingin.xhs', ...properties });
    return index;
  };
  add('text', '收到的评论和@');
  const list = add('list');
  if (!messages.length) add('text', '暂无消息');
  for (const message of messages) {
    const cell = add('group', undefined, list);
    const row = add('group', undefined, cell, { hittable: true });
    const avatar = add('group', undefined, row);
    const byline = add('group', undefined, avatar);
    const names = add('group', undefined, byline);
    add('text', `读者${message}`, names);
    add('text', '回复了你的评论', byline);
    add('text', age, byline);
    add('text', message, row);
    add('text', '小鸭又睡着了', row);
    const toolbar = add('group', undefined, row);
    const button = add('group', undefined, toolbar, { hittable: true });
    add('text', '回复', button);
  }
  if (historyLink) {
    const footer = add('group', undefined, list);
    add('text', '查看历史消息', footer, { hittable: true });
  }
  return new Screen({ refsGeneration: 1, nodes });
}

test('the history link ends the recent inbox when its previous anchor is archived', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-14';
  const [old] = replyNotices(replyInboxScreen(['旧通知']));
  state.saveReplyNotices([old.id], [], day);
  const screen = replyInboxScreen(['好可爱', '哈哈哈'], '1小时前', true);
  const result = await replyToInbox({
    checkpoint() {},
    async replyInbox(read) { read(0); return screen; },
    async scroll() { assert.fail('the history link ends the recent inbox'); },
  }, state, day, async () => null);
  assert.deepEqual(result.errors, []);
  assert.equal(result.skipped, 2);
  assert.equal(state.action('reply', old.id), undefined);
  assert.deepEqual(JSON.parse(state.setting('reply_inbox_anchor')), replyNotices(screen).map(({ id }) => id));
});

test('replies start with unread only, generate at send time and never resend an uncertain reply', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const events = [];
  let unread = 1;
  let screen = replyInboxScreen(['睡这么香', '历史评论']);
  let verified = false;
  const app = {
    checkpoint() {},
    async replyInbox(read) { read(unread); return screen; },
    async scroll() { return false; },
    async sendReply(id, message, commit) {
      await commit(() => {
        assert.equal(state.action('reply', id).status, 'pending');
        events.push(['send', message]);
        if (!verified) throw new Error('发送结果不明');
      });
    },
    async verifyReply() { return verified; },
  };
  async function draft(body, used, options) {
    assert.equal(options.replyTo, '小鸭又睡着了');
    events.push(['draft', body]);
    return body === '哈哈哈' ? null : '鸭师傅的回笼觉';
  }
  const [first, old] = replyNotices(screen);
  const initial = await replyToInbox(app, state, '2026-12-14', draft);
  assert.deepEqual(initial.errors, ['发送结果不明']);
  assert.equal(state.action('reply', first.id).status, 'pending');
  assert.equal(state.action('reply', old.id), undefined);
  assert.deepEqual(events, [['draft', '睡这么香'], ['send', '鸭师傅的回笼觉']]);

  unread = 0;
  verified = true;
  screen = replyInboxScreen(['哈哈哈', '睡这么香', '历史评论'], '1天前');
  const [laugh, same] = replyNotices(screen);
  assert.equal(same.id, first.id);
  await replyToInbox(app, state, '2026-12-15', draft);
  assert.equal(state.action('reply', first.id).status, 'done');
  assert.equal(state.action('reply', laugh.id).status, 'skipped');
  assert.equal(state.action('reply', old.id), undefined);
  assert.deepEqual(events, [['draft', '睡这么香'], ['send', '鸭师傅的回笼觉'], ['draft', '哈哈哈']]);
});

test('tick polls replies once per five minutes when no scheduled task needs the phone', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const task = { id: 6, type: 'reply', desc: '自动回复评论', intervalMinutes: 5 };
  const config = { schedule: [task] };
  const start = Date.parse('2026-12-14T04:00:00Z');
  let checks = 0;
  const openApp = async (options, work) => work({
    checkpoint: options.checkpoint,
    async replyInbox(read) {
      checks++;
      read(0);
      return replyInboxScreen([]);
    },
    async scroll() { return false; },
  });
  for (const offset of [0, 30_000, 299_999, 300_000]) {
    await tick(state, {}, config, new Date(start + offset), openApp);
  }
  assert.equal(checks, 2);
  const now = new Date(start + 330_000);
  const [report] = scheduleStatus(state, config, now).tasks;
  assert.equal(report.status, 'waiting');
  assert.equal(report.progress.lastCheckedAt, '2026-12-14 12:05:00');

  const result = await runTaskNow(state, {}, task, { now, openApp });
  assert.equal(result.id, task.id);
  assert.equal(result.status, 'checked');
  assert.equal(result.sent, 0);
  assert.equal(checks, 3);

  await tick(state, {}, { schedule: [{ ...task, enabled: false }] }, new Date(start + 900_000), openApp);
  await tick(state, {}, { schedule: [] }, new Date(start + 900_000), openApp);
  assert.equal(checks, 3);
});

test('reply verification binds the message and expand control to the original thread and recipient', () => {
  function thread(recipient, quoted = '小鸭又睡着了', collapsed = false) {
    const nodes = [{ index: 0, kind: 'list' }, { index: 1, kind: 'text', label: '共 3 条评论', parentIndex: 0 }];
    for (const [indent, author, label] of [
      [0, '自己', quoted],
      [50, '读者', '睡这么香'],
      ...(collapsed ? [] : [[50, '自己', `回复\u00a0\u00a0${recipient}：鸭师傅的  回笼觉`]]),
    ]) {
      const index = nodes.length;
      nodes.push(
        { index, kind: 'group', parentIndex: 0, rect: { x: indent } },
        { index: index + 1, kind: 'group', parentIndex: index },
        { index: index + 2, kind: 'group', parentIndex: index + 1 },
        { index: index + 3, kind: 'text', label: author, parentIndex: index + 2 },
        { index: index + 4, kind: 'text', label, parentIndex: index + 1 },
        { index: index + 5, kind: 'group', parentIndex: index + 1 },
        { index: index + 6, kind: 'text', label: '刚刚 回复', parentIndex: index + 5 },
      );
    }
    if (collapsed) {
      const index = nodes.length;
      nodes.push(
        { index, kind: 'group', parentIndex: 0, rect: { x: 0 } },
        { index: index + 1, kind: 'group', parentIndex: index, hittable: true, ref: 'e1' },
        { index: index + 2, kind: 'text', parentIndex: index + 1, label: '展开 1 条回复' },
      );
    }
    return new Screen({ refsGeneration: 1, nodes: nodes.map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })) });
  }
  const notice = { type: '回复了你的评论', author: '读者', body: '睡这么香', context: '小鸭又睡着了' };
  assert.equal(replyThreadState(thread('读者'), notice, '鸭师傅的回笼觉').confirmed, true);
  assert.equal(replyThreadState(thread('另一位读者'), notice, '鸭师傅的回笼觉').confirmed, false);
  assert.deepEqual(replyThreadState(thread('读者', '另外一条评论', true), notice, '鸭师傅的回笼觉'), { confirmed: false });
  const collapsed = replyThreadState(thread('读者', notice.context, true), notice, '鸭师傅的回笼觉');
  assert.equal(collapsed.confirmed, false);
  assert.equal(collapsed.expand?.ref, 'e1');
});

test('home accessibility card binds the author, title, and count within one card', () => {
  const screen = new Screen({
    refsGeneration: 4,
    nodes: [
      { index: 0, ref: 'e1', label: '笔记  小兔厨师 来自奶油泡泡 101赞', bundleId: 'com.xingin.xhs' },
      { index: 1, parentIndex: 0, ref: 'e2', hittable: true, bundleId: 'com.xingin.xhs' },
      { index: 2, ref: 'e3', label: '笔记  另一篇 来自另一人 100赞', bundleId: 'another.app' },
    ],
  });
  const [post] = cards(screen, 'home');
  assert.equal(post.likes, 101);
  assert.equal(post.author, '奶油泡泡');
  assert.equal(screen.ref(post.node), '@e2~s4');
  assert.equal(cards(screen, 'home').length, 1);
});

test('the second search rejects results with the first keyword still in the search bar', async () => {
  const app = new App();
  const screen = (nodes) => new Screen({
    refsGeneration: 1,
    nodes: nodes.map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
  });
  app.home = async () => screen([{ kind: 'button', label: '搜索', ref: 'e1' }]);
  app.press = async () => {};
  app.run = async () => {};
  const form = screen([{ kind: 'text-field', label: '搜索,', ref: 'e2', editable: true }]);
  const results = (keyword, tab = '综合') => screen([
    { kind: 'text', label: tab, selected: true },
    { kind: 'text', label: keyword, index: 5, parentIndex: 4, hittable: true },
    { kind: 'image', label: '全部删除', index: 6, parentIndex: 4 },
    { kind: 'text', label: '鸭子', index: 10, parentIndex: 9, hittable: true },
  ]);
  const snapshots = [form, results('兔子'), form, results('鸭子', '全部')];
  app.snapshot = async () => snapshots.shift();
  await assert.rejects(app.source('鸭子'), /搜索结果页关键词「鸭子」/);
  assert.ok(await app.source('鸭子'));
});

test('a targeted action reuses the current results only for the matching keyword', async () => {
  const results = (keyword) => new Screen({
    refsGeneration: 1,
    nodes: [
      { index: 1, kind: 'text', label: '综合', selected: true },
      { index: 3, parentIndex: 2, kind: 'text', label: keyword, hittable: true },
      { index: 4, parentIndex: 2, kind: 'image', label: '全部删除' },
      { index: 5, kind: 'list' },
      { index: 6, parentIndex: 5, kind: 'group' },
      { index: 7, parentIndex: 6, kind: 'group', ref: 'e7', hittable: true },
      { index: 8, parentIndex: 7, kind: 'text', label: '可爱的兔子' },
      { index: 9, parentIndex: 7, kind: 'group' },
      { index: 10, parentIndex: 9, kind: 'linearlayoutcompat' },
      { index: 11, parentIndex: 10, kind: 'text', label: '作者' },
      { index: 12, parentIndex: 9, kind: 'linearlayoutcompat' },
      { index: 13, parentIndex: 12, kind: 'text', label: '120' },
    ].map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
  });
  const app = new App();
  const current = results('兔子');
  const [post] = cards(current, '兔子');
  const searches = [];
  app.snapshot = async () => current;
  app.source = async (keyword) => {
    searches.push(keyword);
    return results(keyword);
  };
  app.run = async () => assert.fail('visible target needs no scroll');
  assert.equal((await app.locatePost(post)).id, post.id);
  assert.deepEqual(searches, []);
  assert.equal((await app.locatePost({ ...post, source: '鸭子' })).source, '鸭子');
  assert.deepEqual(searches, ['鸭子']);
});

test('a search scan waits for the first cards when the tab appears before the feed', async () => {
  const app = new App();
  const screen = (nodes) => new Screen({
    refsGeneration: 1,
    nodes: nodes.map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
  });
  app.source = async () => screen([{ kind: 'text', label: '全部', selected: true }]);
  app.snapshot = async () => screen([
    { index: 1, kind: 'list' },
    { index: 2, parentIndex: 1, kind: 'group' },
    { index: 3, parentIndex: 2, kind: 'group', ref: 'e3', hittable: true },
    { index: 4, parentIndex: 3, kind: 'text', label: '狗狗日常' },
    { index: 5, parentIndex: 3, kind: 'group' },
    { index: 6, parentIndex: 5, kind: 'linearlayoutcompat' },
    { index: 7, parentIndex: 5, kind: 'linearlayoutcompat' },
    { index: 8, parentIndex: 6, kind: 'text', label: '作者' },
    { index: 9, parentIndex: 7, kind: 'text', label: '120' },
  ]);
  const pages = [];
  for await (const posts of app.pages('狗狗', 1)) pages.push(posts.map((post) => post.title));
  assert.deepEqual(pages, [['狗狗日常']]);
});

test('resume only reuses the active session on the configured Android phone', async () => {
  const app = new App({ serial: 'phone-a' });
  const screen = { nodes: [{}] };
  let sessionId = 'phone-a';
  let opens = 0;
  let awake = false;
  app.run = async (...args) => {
    assert.deepEqual(args, ['session', 'list']);
    return { sessions: [{ name: 'xhs-agent', platform: 'android', id: sessionId }] };
  };
  app.wakePhone = async () => { awake = true; };
  app.snapshot = async () => {
    assert.ok(awake);
    return screen;
  };
  app.open = async () => ++opens;
  assert.equal(await app.resume(), screen);
  assert.equal(opens, 0);
  sessionId = 'phone-b';
  assert.equal(await app.resume(), 1);
});

test('opening the app wakes an asleep phone first and leaves an awake phone alone', async () => {
  const app = new App();
  const commands = [];
  let awake = false;
  app.adb = async (...args) => {
    commands.push(args);
    if (args[0] === 'dumpsys') return `  mWakefulness=${awake ? 'Awake' : 'Asleep'}\n`;
    awake = true;
  };
  app.run = async (command) => {
    assert.ok(awake);
    commands.push([command]);
    return { snapshot: { refsGeneration: 1, nodes: [] } };
  };
  await app.open();
  await app.open();
  assert.deepEqual(commands, [
    ['dumpsys', 'power'], ['input', 'keyevent', 'KEYCODE_WAKEUP'], ['dumpsys', 'power'], ['open'],
    ['dumpsys', 'power'], ['open'],
  ]);
});

test('profile history matches the message and linked note in the same row', () => {
  const nodes = [
    { index: 1, kind: 'group' },
    { index: 2, parentIndex: 1, kind: 'group' },
    { index: 3, parentIndex: 2, kind: 'text', label: '这小鸭宝宝也太可爱了！ ' },
    { index: 4, parentIndex: 1, kind: 'text', label: '来自笔记·宝宝 你就是我亲生的啊…… ' },
    { index: 5, kind: 'group' },
    { index: 6, parentIndex: 5, kind: 'text', label: '来自笔记·另一篇鸭子笔记' },
    { index: 7, kind: 'group' },
    { index: 8, parentIndex: 7, kind: 'text', label: '好可爱！' },
    { index: 9, parentIndex: 7, kind: 'text', label: '来自笔记·揣手手' },
  ];
  const screen = new Screen({
    refsGeneration: 1,
    nodes: nodes.map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
  });
  assert.equal(historyContains(screen, '宝宝 你就是我亲生的啊…… #小鸭子', '这小鸭宝宝也太可爱了！'), true);
  assert.equal(historyContains(screen, '宝宝 你就是我亲生的啊 哈哈', '这小鸭宝宝也太可爱了！'), true);
  assert.equal(historyContains(screen, '另一篇鸭子笔记', '这小鸭宝宝也太可爱了！'), false);
  assert.equal(historyContains(screen, '揣手手 #兔子兔子 #兔兔', '好可爱！'), true);
  assert.equal(historyContains(screen, '揣手手的另一只兔 #宠物', '好可爱！'), false);
});

test('liked profile cards match both note title and author', () => {
  const screen = new Screen({
    refsGeneration: 1,
    nodes: [
      { kind: 'group', label: '笔记,鸭鸭我啊 先睡了哈,来自第一位作者,761赞，', bundleId: 'com.xingin.xhs' },
      { kind: 'group', label: '视频,可爱的鸭鸭,来自第二位作者,255赞，', bundleId: 'com.xingin.xhs' },
    ],
  });
  const targets = [
    { id: 'first', title: '鸭鸭我啊 先睡了哈 #小鸭子', author: '第一位作者' },
    { id: 'wrong-author', title: '鸭鸭我啊 先睡了哈', author: '第二位作者' },
    { id: 'second', title: '可爱的鸭鸭 #养鸭', author: '第二位作者' },
  ];
  assert.deepEqual([...likesInProfile(screen, targets)], ['first', 'second']);
  assert.deepEqual([...likesInProfile(screen, [...targets,
    { ...targets[0], id: 'ambiguous' },
  ])], ['second']);
});

test('batch likes return between posts and confirm the target count only on the profile', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const targets = ['first', 'second', 'third'].map((id) => ({ id, source: '鸭子', title: id, author: '作者' }));
  const steps = [];
  const app = {
    checkpoint() {},
    async locatePost(target) { steps.push(`list ${target.id}`); return target; },
    async detail(post) { steps.push(`open ${post.id}`); return { id: post.id, toggle: {} }; },
    async sendLike(detail, callback) {
      await callback(() => {
        assert.equal(state.action('like', detail.id).status, 'pending');
        steps.push(`like ${detail.id}`);
      });
      return true;
    },
    async backTo(source) { steps.push(`back ${source}`); },
    async verifyLikes(posts) {
      steps.push('profile');
      assert.equal(state.count(day, 'manual', 'like').done, 0);
      assert.deepEqual(posts, targets);
      return new Set(['first', 'second']);
    },
  };
  const result = await likePosts(app, state, targets, day);
  assert.deepEqual(steps, [
    'list first', 'open first', 'like first', 'back 鸭子',
    'list second', 'open second', 'like second', 'back 鸭子',
    'list third', 'open third', 'like third', 'profile',
  ]);
  assert.equal(result.requested, 3);
  assert.equal(result.confirmed, 2);
  assert.deepEqual(result.actions.map(({ status }) => status), ['done', 'done', 'pending']);
});

test('compact 已点赞 labels never trigger another tap', async () => {
  const app = new App();
  const detail = { toggle: { label: '已点赞255' } };
  assert.equal(await app.sendLike(detail, () => assert.fail('would remove an existing like')), false);
});

test('video likes wait fifteen seconds and recheck the post and heart before tapping', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const makeScreen = (nodes, refsGeneration = 1) => new Screen({
    refsGeneration,
    nodes: nodes.map((node) => ({ ...node, bundleId: 'com.xingin.xhs', ref: `e${node.index}` })),
  });
  const list = makeScreen([{ index: 1, kind: 'group', label: '视频 可爱的侏儒兔 来自小兔芋圆 17赞' }]);
  const [post] = cards(list, 'home');
  for (const { selected = false, hasSeekBar = true, laterSelected = selected, laterTitle = post.title, expected = false } of [
    { expected: true },
    { selected: true },
    { hasSeekBar: false },
    { laterSelected: true },
    { laterTitle: '另一只小兔的帖子' },
  ]) {
    const detailScreen = makeScreen([
      { index: 1, kind: 'text', label: post.title },
      { index: 2, kind: 'text', label: post.author },
      { index: 3, kind: 'text', label: '说点什么…' },
      { index: 4, kind: hasSeekBar ? 'videoseekbar' : 'group' },
      { index: 5, kind: 'group' },
      { index: 6, parentIndex: 5, kind: 'group', hittable: true, selected: false },
      { index: 7, parentIndex: 6, kind: 'image', selected },
      { index: 8, parentIndex: 6, kind: 'text', label: selected ? '18' : '17' },
      { index: 9, parentIndex: 5, kind: 'button', label: '收藏2' },
      { index: 10, parentIndex: 5, kind: 'button', label: '评论 1' },
    ]);
    const fresh = makeScreen(detailScreen.nodes.map((node) => {
      if (node.index === 1) return { ...node, label: laterTitle };
      if (node.index === 7) return { ...node, selected: laterSelected };
      return node;
    }), 2);
    const app = new App();
    const screens = [list, detailScreen, fresh];
    const pressed = [];
    app.snapshot = async () => screens.shift();
    app.press = async (screen, node) => pressed.push(screen.ref(node));
    const detail = await app.detail(post);
    assert.equal(app.likeCount(detail), hasSeekBar ? (selected ? 18 : 17) : null);
    assert.equal(detail.commentCount, 1);
    let committed = false;
    const result = app.sendLike(detail, (send) => {
      committed = true;
      return send();
    }, post);
    t.mock.timers.tick(14_999);
    await Promise.resolve();
    assert.equal(committed, false);
    assert.equal(screens.length, 1);
    t.mock.timers.tick(1);
    assert.equal(await result, expected);
    assert.deepEqual(pressed, expected ? ['@e1~s1', '@e6~s2'] : ['@e1~s1']);
  }
});

test('profile verification pulls to refresh before checking the comment', async () => {
  const screen = new Screen({
    refsGeneration: 1,
    nodes: [
      { index: 1, kind: 'group', label: '我' },
      { index: 2, kind: 'group', label: '已选定评论' },
      { index: 3, kind: 'image', label: '头像,测试账户' },
      { index: 4, kind: 'group' },
      { index: 5, parentIndex: 4, kind: 'text', label: '好可爱！' },
      { index: 6, parentIndex: 4, kind: 'text', label: '来自笔记·小鸭子' },
    ].map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
  });
  const app = new App();
  const commands = [];
  let settled = true;
  let commentWaitReason = 'wait_deadline_exceeded';
  app.home = async () => screen;
  app.snapshot = async () => screen;
  app.press = async () => {};
  app.run = async (...args) => {
    commands.push(args.slice(0, 2));
    if (args[0] === 'wait' && args[1].endsWith(' editable=false')) {
      const error = new Error(`agent-device wait: wait timed out for selector: ${args[1]}`);
      error.reason = commentWaitReason;
      throw error;
    }
    return { settle: { settled } };
  };
  const post = { title: '小鸭子' };
  assert.equal(await app.verifyComment(post, '好可爱！'), true);
  assert.deepEqual(commands, [
    ['wait', 'label="已选定评论"'],
    ['scroll', 'up'],
    ['wait', 'label="好可爱！" editable=false'],
  ]);

  commentWaitReason = undefined;
  commands.length = 0;
  assert.equal(await app.verifyComment(post, '没发过'), false);
  assert.deepEqual(commands.slice(1).map(([command]) => command), ['scroll', 'wait', 'scroll', 'wait']);

  settled = false;
  await assert.rejects(app.verifyComment(post, '没发过'), /刷新后未稳定加载/);

  const withoutHeader = Object.assign(Object.create(Screen.prototype), screen, {
    nodes: screen.nodes.filter((node) => node.index !== 3),
  });
  app.home = async () => withoutHeader;
  app.snapshot = async () => withoutHeader;
  app.run = async (command, direction) => {
    if (command === 'scroll' && direction === 'top') {
      throw Object.assign(new Error('scroll did not move'), { reason: 'scroll_edge_no_progress' });
    }
    return { settle: { settled: true } };
  };
  assert.equal(await app.verifyComment(post, '好可爱！'), true);
  await assert.rejects(app.verifyComment(post, '没发过'), /无法确认已看到评论历史顶部/);
});

test('an author-only comment history link verifies the note behind the comments sheet', async () => {
  const app = new App();
  const message = '耳朵还有售后🐰';
  const post = { title: '垂耳兔弟弟', author: '兔' };
  const screen = (nodes) => new Screen({
    refsGeneration: 1,
    nodes: nodes.map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
  });
  const profile = screen([
    { index: 1, kind: 'group', label: '我' },
    { index: 2, kind: 'group', label: '已选定评论' },
    { index: 3, kind: 'image', label: '头像,账户' },
    { index: 4, kind: 'group' },
    { index: 5, parentIndex: 4, kind: 'text', label: message },
    { index: 6, parentIndex: 4, kind: 'text', ref: 'e6', label: '来自笔记·来自兔' },
  ]);
  const comments = screen([
    { kind: 'text', label: '共 2 条评论' },
    { kind: 'text', label: message },
  ]);
  const commands = [];
  app.home = async () => profile;
  app.press = async (_, node) => commands.push(node.label);
  app.run = async (command) => { commands.push(command); return { settle: { settled: true } }; };
  for (const title of [post.title, '另一篇垂耳兔']) {
    const note = screen([
      { kind: 'text', label: title },
      { kind: 'group', label: post.author },
      { kind: 'text', label: '说点什么...' },
    ]);
    const snapshots = [profile, profile, profile, comments, note];
    app.snapshot = async () => snapshots.shift();
    assert.equal(await app.verifyComment(post, message), title === post.title);
    assert.deepEqual(commands.splice(0), ['我', 'wait', 'scroll', 'wait', '来自笔记·来自兔', 'back', 'back']);
  }
});

test('opening a moving card retries with a fresh reference to the same post', async () => {
  const app = new App();
  let generation = 0;
  app.snapshot = async () => new Screen({
    refsGeneration: ++generation,
    nodes: [
      { index: 0, ref: 'e1', label: '笔记  小鸭子 来自作者 101赞', bundleId: 'com.xingin.xhs' },
      { index: 1, parentIndex: 0, ref: 'e2', hittable: true, bundleId: 'com.xingin.xhs' },
    ],
  });
  const [post] = cards(await app.snapshot(), 'home');
  const presses = [];
  app.press = async (screen, node) => {
    presses.push(screen.ref(node));
    if (presses.length === 1) {
      throw Object.assign(new Error('moving'), { reason: 'target_still_moving', dispatched: 'no' });
    }
  };
  app.readDetail = (screen) => screen.generation;
  assert.equal(await app.detail(post), 4);
  assert.deepEqual(presses, ['@e2~s2', '@e2~s3']);
});

test('send waits and reads a fresh button again after a confirmed non-dispatch', async () => {
  const message = '好可爱！';
  const app = new App();
  const steps = [];
  let generation = 0;
  app.run = async (...args) => { steps.push(args); };
  app.snapshot = async () => {
    steps.push(['snapshot']);
    const rect = { x: 40, y: 50, width: 60, height: 70 };
    return new Screen({
      refsGeneration: ++generation,
      nodes: [
        { index: 1, kind: 'text-field', editable: true, value: message },
        { index: 2, parentIndex: 0, kind: 'text', ref: 'e53', label: '发送', hittable: false, rect },
        { index: 3, parentIndex: 0, kind: 'group', ref: 'e54', hittable: true, rect },
      ].map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
    });
  };
  app.prepareComment = () => app.readyComment(message);
  app.press = async (screen, button) => {
    steps.push(['press', screen.ref(button)]);
    if (screen.generation === 1) throw Object.assign(new Error('moving'), { dispatched: 'no' });
  };
  app.verifyComment = async () => { steps.push(['verify']); return true; };
  const detail = { screen: { nodes: [{ label: '说点什么...' }] } };
  assert.equal(await app.sendComment(detail, {}, message, (send) => send()), true);
  assert.deepEqual(steps, [
    ['wait', 'stable', '1800', '8000'], ['snapshot'], ['press', '@e54~s1'],
    ['wait', 'stable', '1800', '8000'], ['snapshot'], ['press', '@e54~s2'], ['verify'],
  ]);
});

test('an ambiguous send checks history without pressing again', async () => {
  const app = new App();
  let presses = 0;
  let checks = 0;
  app.prepareComment = async () => async () => {
    presses++;
    throw new Error('lost response');
  };
  app.verifyComment = async () => { checks++; return false; };
  const detail = { screen: { nodes: [{ label: '说点什么...' }] } };
  await assert.rejects(app.sendComment(detail, {}, '好可爱！', (send) => send()), /发送结果待确认/);
  assert.equal(presses, 1);
  assert.equal(checks, 1);
});

test('comment preparation stops if the post changes while drafting', async () => {
  const app = new App();
  const post = { author: '作者', title: '原来的帖子' };
  const screen = new Screen({ refsGeneration: 1, nodes: [
    { index: 1, kind: 'text', label: '另一篇帖子' },
    { index: 2, kind: 'text', label: post.author },
    { index: 3, kind: 'text', label: '说点什么…', ref: 'entry', hittable: true },
  ].map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })) });
  app.snapshot = async () => screen;
  app.press = async () => assert.fail('must not open the wrong comment composer');
  await assert.rejects(app.prepareComment({ id: 'original' }, '测试评论', post), /同一帖子/);
});

test('a send missing from history stays pending without a second search or send', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const app = new App();
  const detail = { id: 'test', screen: { nodes: [{ label: '说点什么...' }] } };
  const post = { title: '小鸭子', source: '鸭子', author: '示例作者' };
  const options = { day: '2026-12-05', job: 'manual', message: '好可爱！' };
  let sends = 0;
  let verified = false;
  app.prepareComment = async () => async () => { sends++; };
  app.source = async () => assert.fail('confirmation must not search again');
  app.verifyComment = async (selected) => {
    assert.equal(selected, post);
    assert.equal(state.action('comment', detail.id).status, 'pending');
    return verified;
  };
  await assert.rejects(act(app, state, 'comment', detail, post, options), /已点击发送/);
  assert.equal(sends, 1);
  assert.equal(state.action('comment', detail.id).status, 'pending');
  assert.equal(state.pendingActions(options.day, options.job, 'comment')[0].title, post.title);
  await assert.rejects(act(app, state, 'comment', detail, post, options), /待确认/);
  verified = true;
  assert.equal(await act(app, state, 'comment', detail, post, options), true);
  assert.equal(sends, 1);
  assert.equal(state.action('comment', detail.id).status, 'done');
});

test('unverified publication blocks further taps until resolved', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  let taps = 0;
  const app = {
    oldestDraft: async () => ({ row: { title: '草稿', date: '今天 12:02' } }),
    publish: async (draft, commit) => commit(async () => {
      taps++;
      throw new Error('lost confirmation');
    }),
  };
  const now = new Date('2026-12-05T10:11:00Z');
  const slot = '2026-12-05';
  assert.equal((await publish(app, state, slot, now, false)).status, 'preview');
  assert.equal(taps, 0);
  await assert.rejects(publish(app, state, slot, now, true), /lost confirmation/);
  await assert.rejects(publish(app, state, '2026-12-08', now, true), /结果待确认/);
  assert.equal(taps, 1);
  state.resolvePublish('published');
  assert.equal((await publish(app, state, slot, now, true)).status, 'already-handled');
});

test('a failed editor check keeps the draft open', async () => {
  const app = new App();
  app.opened = true;
  app.press = async () => {};
  app.snapshot = async () => new Screen({ nodes: [], refsGeneration: 1 });
  app.run = async () => assert.fail('must leave the editor open');
  await assert.rejects(app.publish({ row: { title: '旧草稿' } }, () => assert.fail()), /标题不匹配/);
  await app.close();
});

test('device lock is exclusive and released on error', async (t) => {
  const { dir, state } = useState(t);
  const other = new State(dir);
  t.after(() => { state.close(); other.close(); });
  await assert.rejects(state.exclusive(() => other.exclusive(() => {})), Busy);
  await other.exclusive(() => {});
});

test('engagement can resume after its start window and honors completed phases', (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const schedule = [{ id: 2, type: 'home', starttime: '18:00', startWindowMinutes: 10, runWindowMinutes: 60 }];
  const dueAt = (time) => dueEngagement(state, schedule, new Date(`${day}T${time}+08:00`));
  assert.equal(dueAt('18:00:00').task.id, 2);
  assert.equal(dueAt('18:11:00'), undefined);
  state.phase(day, 'home', 'comment');
  assert.equal(dueAt('18:11:00').task.id, 2);
  state.phase(day, 'home', 'done');
  assert.equal(dueAt('18:11:00'), undefined);
});

test('each engagement time keeps its own progress, window and completion across ticks', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const at = time => new Date(`${day}T${time}:00+08:00`);
  const task = { id: 2, type: 'home', starttime: '12:00', extraTimes: ['18:05', '18:00'],
    startWindowMinutes: 10, runWindowMinutes: 60, actions: ['like'], postCount: 3, maxPages: 1 };
  const config = { schedule: [task] };
  const report = time => scheduleStatus(state, config, at(time)).tasks[0];
  const post = { id: 'one', title: '兔子', author: '作者', source: 'home' };
  state.selectEngagementPost(day, 'home', post, post.id, task.actions);
  state.completeEngagementPost(day, 'home', post.id);
  state.phase(day, 'home', 'done');
  const { slots } = report('18:01');
  assert.deepEqual(slots.map(slot => [slot.slotTime, slot.status, slot.progress.posts.done, slot.progress.posts.target]),
    [['12:00', 'done', 1, 3], ['18:00', 'due', 0, 3], ['18:05', 'upcoming', 0, 3]]);
  assert.equal(report('18:01').status, 'due');
  state.phase(day, 'home@18:00', 'engage');
  assert.equal(report('18:11').slots[1].status, 'resumable');
  const openApp = (_, work) => work({ async *pages() { yield []; } });
  const run = () => tick(state, {}, config, at('18:11'), openApp);
  assert.equal((await run())[0].job, 'home@18:00');
  assert.equal((await run())[0].job, 'home@18:05');
  assert.deepEqual(await run(), []);
  assert.equal(report('18:11').status, 'done');
  assert.deepEqual(report('18:11').slots.map(slot => slot.status), ['done', 'done', 'done']);
});

test('overlapping times use the oldest due slot across midnight and respect resets', (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const schedule = [{ id: 7, type: 'search', starttime: '00:01', extraTimes: ['23:59', '00:04'],
    startWindowMinutes: 10, runWindowMinutes: 60 }];
  const day = '2026-12-06';
  const now = new Date(`${day}T00:02:00+08:00`);
  const previous = dueEngagement(state, schedule, now);
  assert.equal(previous.day, '2026-12-05');
  assert.equal(previous.job, '7@23:59');
  state.phase(previous.day, previous.job, 'done');
  assert.equal(dueEngagement(state, schedule, now).job, '7');
  state.resetTasks(day, now.getTime());
  assert.equal(dueEngagement(state, schedule, now), undefined);
  const future = dueEngagement(state, schedule, new Date(`${day}T00:04:00+08:00`));
  assert.equal(future.job, `reset:${state.latestTaskReset().id}:7@00:04`);
});

test('manual and batch runs each choose one time and do not finish other slots', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const { day } = clock();
  const task = { id: 1, type: 'search', keyword: '兔子', starttime: '12:00', extraTimes: ['08:00', '18:00'],
    startWindowMinutes: 10, runWindowMinutes: 60, actions: ['like'], postCount: 1, maxPages: 1 };
  const now = new Date(`${day}T18:02:00+08:00`);
  const openApp = (_, work) => work({ async *pages() { yield []; } });
  const expectedSlot = { day, time: '18:00' };
  const manual = await runTaskNow(state, {}, task, { now, openApp, expectedSlot });
  assert.equal(manual.job, 'search@18:00');
  await assert.rejects(runTaskNow(state, {}, task, { now, openApp, expectedSlot }), /时段已变化/);
  assert.equal(state.phase(day, 'search'), undefined);
  assert.equal(state.phase(day, 'search@08:00'), undefined);
  state.phase(day, 'search', 'done');
  const { results } = await runAllTasks(state, {}, [task], { rerunId: 'batch', openApp });
  assert.deepEqual(results.map(result => result.job), ['search@08:00']);
  const rerun = await runTaskNow(state, {}, task, { now, rerunId: 'again', openApp });
  assert.equal(rerun.job, 'manual:search@18:00:again');
  const [report] = scheduleStatus(state, { schedule: [task] }, now).tasks;
  assert.deepEqual(report.slots.map(slot => slot.manualRun), [undefined, undefined, rerun.job]);
});

test('disabled tasks are skipped by the scheduler, manual runs, and batches', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const now = new Date('2026-12-05T18:00:00+08:00');
  const { day } = clock(now);
  const enabled = { id: 2, type: 'home', starttime: '18:00', startWindowMinutes: 10, runWindowMinutes: 60,
    postCount: 1, actions: ['like'], maxPages: 1 };
  const disabled = { ...enabled, id: 4, enabled: false };
  const publication = { id: 3, type: 'publish', starttime: '18:01', yieldBeforeSeconds: 60, enabled: false };
  const config = { schedule: [disabled, enabled, publication] };

  t.mock.method(App.prototype, 'open', async () => {});
  t.mock.method(App.prototype, 'pages', async function* () { yield []; });
  t.mock.method(App.prototype, 'oldestDraft', async () => assert.fail('must skip disabled publication'));
  assert.deepEqual((await tick(state, {}, config, now)).map(({ id }) => id), [enabled.id]);
  assert.deepEqual(await tick(state, {}, config, new Date(`${day}T18:01:00+08:00`)), []);
  assert.deepEqual(scheduleStatus(state, config, now).tasks.map(({ status }) => status), ['disabled', 'done', 'disabled']);
  assert.equal(state.phase(day, '4'), undefined);
  assert.equal(state.phase(day, 'drafts'), undefined);

  const noDevice = () => assert.fail('must not open the device for a disabled task');
  for (const task of [disabled, publication]) {
    await assert.rejects(runTaskNow(state, {}, task, { now, openApp: noDevice }), TaskDisabled);
  }
  const app = { async *pages() { yield []; } };
  const { results } = await runAllTasks(state, {}, config.schedule, {
    rerunId: 'enabled-only', openApp: (_, work) => work(app),
  });
  assert.deepEqual(results.map(({ id }) => id), [enabled.id]);
  assert.equal(results[0].posts.done, 0);
});

test('manual execution resumes an expired task and keeps its completed posts', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const now = new Date('2026-12-05T20:00:00+08:00');
  const day = clock(now).day;
  const task = {
    id: 7, type: 'search', keyword: '鸭鸭', actions: ['like'], postCount: 2,
    starttime: '18:00', startWindowMinutes: 10, runWindowMinutes: 60, minLikes: 0, maxPages: 1,
  };
  const job = String(task.id);
  const completed = { id: 'already', title: '散步', author: '作者', source: task.keyword };
  const next = { ...completed, id: 'next', title: '新笔记' };
  state.phase(day, job, 'engage');
  state.selectEngagementPost(day, job, completed, completed.id, task.actions);
  state.completeEngagementPost(day, job, completed.id);
  const sent = [];
  const app = {
    checkpoint() {},
    async *pages(keyword) {
      assert.equal(keyword, task.keyword);
      yield [next];
    },
    async detail(post) { return { id: post.id }; },
    async backTo() {},
    canLike() { return true; },
    async sendLike(detail, commit) { await commit(() => sent.push(detail.id)); return true; },
    async verifyLike() { return true; },
  };
  const config = { schedule: [task] };
  assert.equal(scheduleStatus(state, config, now).tasks[0].status, 'expired');
  assert.equal(dueEngagement(state, config.schedule, now), undefined);
  const openApp = (_, work) => work(app);
  const noDevice = () => assert.fail('must not open the device again');
  const assessPost = async () => ({ eligible: true, comment: null });
  const result = await state.exclusive(() => runTaskNow(state, {}, task, { now, openApp, assessPost }));
  assert.equal(result.posts.done, 2);
  assert.deepEqual(sent, [next.id]);
  assert.equal(scheduleStatus(state, config, now).tasks[0].status, 'done');
  assert.deepEqual(await runTaskNow(state, {}, task, { now, openApp: noDevice }),
    { status: 'already-handled' });

  const rerunId = 'new-run';
  app.pages = async function* () { throw new Error('connection interrupted'); };
  await assert.rejects(runTaskNow(state, {}, task, { now, openApp, rerunId }), /connection interrupted/);
  const interrupted = scheduleStatus(state, config, now).tasks[0];
  assert.equal(interrupted.status, 'resumable');
  assert.equal(interrupted.progress.posts.done, 0);
  const fresh = { ...next, id: 'fresh' };
  app.pages = async function* () { yield [next, fresh]; };
  const rerun = await runTaskNow(state, {}, task, { now, openApp, assessPost });
  assert.equal(rerun.job, interrupted.manualRun);
  assert.equal(rerun.posts.done, 1);
  assert.deepEqual(sent, [next.id, fresh.id]);
  assert.equal(state.engagementPostCounts(day, job).done, 2);
  assert.equal(scheduleStatus(state, config, now).tasks[0].progress.posts.done, 1);
  assert.deepEqual(await runTaskNow(state, {}, task, { now, openApp: noDevice, rerunId }),
    { status: 'already-handled' });
});

test('manual publication respects a pending result and the daily task slot', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const now = new Date('2026-12-05T16:00:00+08:00');
  const day = clock(now).day;
  const task = { id: 3, type: 'publish', starttime: '18:10', yieldBeforeSeconds: 30 };
  state.recordPending({ kind: 'publish', id: '2026-12-04', day: '2026-12-04', job: 'drafts', detail: '一条草稿' });
  const noDevice = () => assert.fail('must not open the device');
  await assert.rejects(runTaskNow(state, {}, task, { now, openApp: noDevice }), /先核实/);
  state.resolvePublish('published');
  const draft = { row: { title: '下一条草稿', date: '昨天 12:00' } };
  const app = { oldestDraft: async () => draft, publish: async (_, commit) => commit(() => {}) };
  const openApp = (_, work) => work(app);
  const result = await runTaskNow(state, {}, task, { now, openApp });
  assert.equal(result.status, 'published');
  assert.equal(state.action('publish', day).status, 'done');
  assert.deepEqual(await runTaskNow(state, {}, task, { now, openApp: noDevice }),
    { status: 'already-handled' });
  const rerunId = 'additional-draft';
  app.oldestDraft = async () => ({ row: { ...draft.row, title: '再下一条草稿' } });
  assert.equal((await runTaskNow(state, {}, task, { now, openApp, rerunId })).status, 'published');
  assert.deepEqual(state.status(day).actions.map(({ id, detail }) => [id, detail]),
    [[day, '下一条草稿'], [`manual:drafts:${rerunId}`, '再下一条草稿']]);
  assert.equal(scheduleStatus(state, { schedule: [task] }, now).tasks[0].actionStatus, 'done');
  assert.deepEqual(await runTaskNow(state, {}, task, { now, openApp: noDevice, rerunId }),
    { status: 'already-handled' });
});

test('reset opens a fresh round, preserves history, and skips elapsed automatic slots', async (t) => {
  const { dir, state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const at = (time) => new Date(`${day}T${time}+08:00`);
  const task = {
    id: 2, type: 'home', starttime: '12:00', actions: ['like'], postCount: 1, minLikes: 0, maxPages: 1,
    startWindowMinutes: 10, runWindowMinutes: 60,
  };
  const future = { ...task, id: 4, starttime: '18:00' };
  const config = { schedule: [task, future] };
  const oldPost = { id: 'old', title: '已处理', author: '作者', source: 'home' };
  const nextPost = { ...oldPost, id: 'new', title: '新笔记' };
  state.phase(day, 'home', 'done');
  state.phase(day, 'manual:home:old', 'done');
  state.selectEngagementPost(day, 'manual:home:old', oldPost, oldPost.id, task.actions);
  state.completeEngagementPost(day, 'manual:home:old', oldPost.id);
  state.recordPending({ kind: 'like', id: oldPost.id, day, job: 'manual:home:old' });
  state.confirm('like', oldPost.id);

  const now = at('12:01:00');
  state.resetTasks(day, now.getTime());
  const readOnly = new State(dir, { readOnly: true });
  t.after(() => readOnly.close());
  const status = () => scheduleStatus(readOnly, config, now).tasks;
  assert.deepEqual(status().map(({ status }) => status), ['pending', 'pending']);
  assert.equal(status()[0].progress.posts.done, 0);
  assert.equal(status()[0].progress.like.done, 0);
  assert.equal(dueEngagement(state, config.schedule, now), undefined);

  const liked = [];
  const app = {
    checkpoint() {},
    async *pages() { yield [oldPost, nextPost]; },
    async detail(post) { return { id: post.id }; },
    canLike() { return true; },
    async sendLike(detail, commit) { await commit(() => liked.push(detail.id)); return true; },
    async verifyLike() { return true; },
  };
  const run = await runTaskNow(state, {}, task, {
    now, openApp: (_, work) => work(app), assessPost: async () => ({ eligible: true, comment: null }),
  });
  assert.equal(run.posts.done, 1);
  assert.deepEqual(liked, [nextPost.id]);
  assert.equal(state.engagementPostCounts(day, 'manual:home:old').done, 1);
  assert.equal(status()[0].status, 'done');

  t.mock.method(App.prototype, 'open', async () => {});
  t.mock.method(App.prototype, 'pages', async function* () { yield []; });
  const [automatic] = await tick(state, {}, config, at('18:00:00'));
  assert.equal(automatic.id, future.id);
  assert.equal(scheduleStatus(state, config, at('18:00:00')).tasks[1].status, 'done');
  assert.equal(dueEngagement(state, config.schedule, new Date('2026-12-06T12:00:00+08:00')).job, 'home');

  state.resetTasks(day, now.getTime());
  assert.equal(status()[0].status, 'pending');
  assert.equal(status()[0].progress.posts.done, 0);
  assert.equal(state.engagementPostCounts(day, run.job).done, 1);
});

test('after reset, a previous publication allows a manual run but never another automatic publication that day', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const now = new Date('2026-12-05T16:00:00+08:00');
  const { day } = clock(now);
  const task = { id: 3, type: 'publish', starttime: '18:00', yieldBeforeSeconds: 0 };
  const config = { schedule: [task] };
  state.phase(day, 'drafts', 'done');
  state.recordPending({ kind: 'publish', id: day, day, job: 'drafts', detail: '已发布' });
  state.confirm('publish', day);
  state.resetTasks(day, now.getTime());
  assert.equal(scheduleStatus(state, config, now).tasks[0].status, 'pending');
  const open = t.mock.method(App.prototype, 'open', async () => assert.fail('must not open the device'));
  assert.deepEqual(await tick(state, {}, config, new Date(`${day}T18:00:00+08:00`)), []);
  assert.equal(open.mock.callCount(), 0);

  const app = {
    oldestDraft: async () => ({ row: { title: '下一条草稿', date: '昨天 12:00' } }),
    publish: async (_, commit) => commit(() => {}),
  };
  const options = { now, openApp: (_, work) => work(app) };
  assert.equal((await runTaskNow(state, {}, task, options)).status, 'published');
  assert.deepEqual(await runTaskNow(state, {}, task, options), { status: 'already-handled' });
  assert.deepEqual(state.status(day).actions.map(({ detail }) => detail), ['已发布', '下一条草稿']);
  assert.equal(scheduleStatus(state, config, now).tasks[0].actionStatus, 'done');
});

test('batch execution follows list order, reruns completed tasks, and reports failures without replaying', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const { day } = clock();
  const schedule = [[9, '第一项'], [7, '第二项'], [8, '第三项']].map(([id, keyword]) => ({
    id, keyword, desc: keyword, type: 'search', actions: ['like'], postCount: 1, minLikes: 0, maxPages: 1,
    starttime: '00:00', startWindowMinutes: 5, runWindowMinutes: 30,
  }));
  state.phase(day, '9', 'done');
  const visited = [];
  const app = {
    checkpoint() {},
    async *pages(keyword) {
      visited.push(keyword);
      if (keyword === '第二项') throw new Error('搜索失败');
      yield [];
    },
  };
  const options = { rerunId: 'sample-batch', openApp: (_, work) => work(app) };
  const { results } = await state.exclusive(() => runAllTasks(state, {}, schedule, options));
  assert.deepEqual(visited, ['第一项', '第二项', '第三项']);
  assert.deepEqual(results.map(({ id }) => id), [9, 7, 8]);
  assert.equal(results[0].job, 'manual:9:sample-batch');
  assert.equal(results[1].error, '搜索失败');
  assert.equal(results[2].posts.done, 0);
  assert.equal(state.phase(day, '9'), 'done');
  await assert.rejects(runAllTasks(state, {}, schedule, options), BatchAlreadyStarted);
  assert.equal(visited.length, 3);
});

test('batch preserves the phone for review when a publication result is uncertain', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const schedule = [
    { id: 3, desc: '发布草稿', type: 'publish', starttime: '00:00', yieldBeforeSeconds: 30 },
    { id: 2, desc: '首页互动', type: 'home', starttime: '00:01' },
  ];
  const app = {
    oldestDraft: async () => ({ row: { title: '草稿' } }),
    publish: async (_, commit) => commit(() => { throw new Error('发布后连接中断'); }),
  };
  let openings = 0;
  const { results } = await runAllTasks(state, {}, schedule, {
    rerunId: 'pending-publication',
    openApp: (_, work) => { openings += 1; return work(app); },
  });
  assert.equal(openings, 1);
  assert.deepEqual(results.map(({ status }) => status), ['failed', 'skipped']);
  assert.equal(state.pendingPublish().detail, '草稿');
});

test('schedule status reads every task and its progress without advancing it', (t) => {
  const { dir, state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const window = { startWindowMinutes: 10, runWindowMinutes: 60 };
  const config = {
    checkIntervalSeconds: 30,
    schedule: [
      { ...window, id: 1, type: 'search', starttime: '12:00', keyword: '兔子', actions: ['like'], postCount: 5 },
      { ...window, id: 2, type: 'home', starttime: '18:00', actions: ['comment'], postCount: 10 },
      { id: 3, type: 'publish', starttime: '18:10', yieldBeforeSeconds: 30 },
    ],
  };
  const readOnly = new State(dir, { readOnly: true });
  t.after(() => readOnly.close());
  const check = (time) => scheduleStatus(readOnly, config, new Date(`${day}T${time}+08:00`));
  const statuses = (time) => check(time).tasks.map((task) => task.status);
  assert.deepEqual(statuses('12:00:00'), ['due', 'upcoming', 'upcoming']);
  assert.deepEqual(statuses('12:10:00'), ['missed', 'upcoming', 'upcoming']);
  assert.equal(state.phase(day, 'search'), undefined);
  assert.equal(state.setting('schedule_started'), undefined);

  state.recordPending({ kind: 'like', id: 'rabbit', day, job: 'search', topic: 'rabbit' });
  state.confirm('like', 'rabbit');
  state.phase(day, 'search', 'done');
  state.phase(day, 'home', 'comment');
  state.recordPending({ kind: 'comment', id: 'cat', day, job: 'home', topic: 'cat' });
  state.recordPending({ kind: 'publish', id: day, day, job: 'drafts', detail: '一条草稿' });

  const report = check('18:11:00');
  assert.deepEqual(report.tasks.map((task) => task.status), ['done', 'resumable', 'pending-confirmation']);
  assert.equal(report.tasks[0].progress.like.done, 1);
  assert.equal(report.tasks[0].progress.posts.target, 5);
  assert.equal(report.tasks[1].progress.comment.pending, 1);
  assert.equal(report.tasks[2].actionStatus, 'pending');
  assert.deepEqual(report.pendingPublish, { id: day, day, title: '一条草稿' });
  assert.equal(check('19:00:00').tasks[1].status, 'expired');
  assert.equal(state.phase(day, 'home'), 'comment');
});

test('paired search resumes a reserved post across database connections and never sends a pending comment twice', async (t) => {
  const { dir, state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const task = { id: 1, type: 'search', keyword: '狗狗', actions: ['like', 'comment'], postCount: 2,
    minLikes: 0, maxPages: 2 };
  const posts = ['a', 'b', 'c'].map((id) => ({
    id, title: '户外日记' + id, author: '作者', source: '狗狗', likes: null,
  }));
  const sent = [];
  let interruptBeforeComment = true;
  let interrupt = true;
  let locateCalls = 0;
  const app = {
    checkpoint() {},
    async *pages(keyword, maxPages) {
      assert.equal(keyword, task.keyword);
      assert.equal(maxPages, task.maxPages);
      yield posts;
    },
    async detail(post) { return { id: 'detail-' + post.id, text: post.title }; },
    async locatePost(target) {
      locateCalls++;
      assert.equal(target.id, 'a');
      return posts[0];
    },
    async backTo() {},
    canLike() { return true; },
    canComment() { return true; },
    async sendLike(detail, commit) {
      await commit(() => sent.push(['like', detail.id]));
      return true;
    },
    async verifyLike() { return true; },
    async sendComment(detail, post, message, commit) {
      assert.equal(message, post.title + '短评');
      if (interruptBeforeComment) throw new Error('评论前连接中断');
      await commit(() => {
        sent.push(['comment', detail.id]);
        if (interrupt) throw new Error('发送后连接中断');
      });
      return true;
    },
    async verifyComment(post, message) {
      assert.equal(post.id, 'detail-a');
      assert.equal(message, '户外日记a短评');
      if (interrupt) throw new Error('核对历史时连接中断');
      return true;
    },
  };
  const assess = async (text) => ({ eligible: true, comment: text + '短评' });
  await assert.rejects(engage(app, state, day, task, assess), /评论前连接中断/);
  assert.deepEqual(sent, [['like', 'detail-a']]);
  assert.equal(state.activeEngagementPost(day, 'search').card, 'a');
  assert.deepEqual({ ...state.engagementPostCounts(day, 'search') }, { done: 0, pending: 1, total: 1 });
  const resumed = new State(dir);
  t.after(() => resumed.close());
  interruptBeforeComment = false;
  await assert.rejects(engage(app, resumed, day, task, assess), /发送后连接中断/);
  await assert.rejects(engage(app, resumed, day, task, assess), /核对历史时连接中断/);
  assert.deepEqual(sent, [['like', 'detail-a'], ['comment', 'detail-a']]);
  interrupt = false;
  const result = await engage(app, resumed, day, task, assess);
  assert.deepEqual(result.posts, { done: 2, pending: 0, total: 2, target: 2 });
  assert.deepEqual(sent, [['like', 'detail-a'], ['comment', 'detail-a'], ['like', 'detail-b'], ['comment', 'detail-b']]);
  assert.equal(locateCalls, 1);
});

test('an unconfirmed post is skipped and later posts fill the target', async (t) => {
  for (const resume of [false, true]) {
    await t.test(resume ? 'resume an old pending comment' : 'comment becomes pending during the run', async (t) => {
      const { state } = useState(t);
      t.after(() => state.close());
      const day = '2026-12-05';
      const task = { id: 2, type: 'home', actions: ['like', 'comment'], postCount: 2, minLikes: 0, maxPages: 1 };
      const posts = ['a', 'b', 'c'].map((id) => ({ id, title: `笔记 ${id}`, author: '作者', source: 'home' }));
      const sent = [];
      if (resume) {
        const [post] = posts;
        state.selectEngagementPost(day, 'home', post, post.id, task.actions, post.title);
        state.recordPending({ kind: 'like', day, job: 'home', id: post.id });
        state.confirm('like', post.id);
        state.recordPending({ kind: 'comment', day, job: 'home', id: post.id, detail: post.title });
      }

      const app = {
        checkpoint() {},
        async *pages() { yield posts; },
        async detail(post) { return { id: post.id, text: post.title }; },
        canLike() { return true; },
        canComment() { return true; },
        async sendLike(detail, commit) { await commit(() => sent.push(`like:${detail.id}`)); return true; },
        async verifyLike() { return true; },
        async sendComment(detail, post, message, commit) {
          await commit(() => {
            sent.push(`comment:${detail.id}`);
            if (post.id === 'a') throw new PostInteractionError('已点击发送，评论历史暂未确认');
          });
          return true;
        },
        async verifyComment(post) { assert.equal(post.id, 'a'); return false; },
      };

      const result = await engage(app, state, day, task, async (text) => ({ eligible: true, comment: text }));
      assert.deepEqual(result.posts, { done: 2, pending: 0, total: 2, target: 2 });
      assert.deepEqual(result.comment, { done: 2, pending: 1, total: 3 });
      assert.equal(state.action('like', 'a').status, 'done');
      assert.equal(state.action('comment', 'a').status, 'pending');
      assert.deepEqual(sent, [
        ...(resume ? [] : ['like:a', 'comment:a']), 'like:b', 'comment:b', 'like:c', 'comment:c',
      ]);
    });
  }
});

test('comment-first engagement reopens the selected post before liking it', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const post = { id: 'card', title: '散步', author: '作者', source: 'home', likes: 0 };
  const steps = [];
  const app = {
    checkpoint() {},
    async *pages() { yield [post]; },
    async detail() { return { id: 'detail', text: post.title }; },
    canLike() { return true; },
    canComment() { return true; },
    async sendComment(detail, post, message, commit) { await commit(() => steps.push('comment')); return true; },
    async locatePost(target) { assert.equal(target.id, post.id); steps.push('locate'); return post; },
    async sendLike(detail, commit) { await commit(() => steps.push('like')); return true; },
    async verifyLike() { return true; },
  };
  const task = { id: 2, type: 'home', actions: ['comment', 'like'], postCount: 1, minLikes: 0, maxPages: 1 };
  const result = await engage(app, state, day, task, async () => ({ eligible: true, comment: '散步的短评' }));
  assert.deepEqual(steps, ['comment', 'locate', 'like']);
  const entries = state.executionLog();
  assert.deepEqual(entries.map(entry => entry.kind), ['like', 'read', 'comment', 'read']);
  assert.equal(entries[2].comment, '散步的短评');
  assert.equal(entries[0].comment, null);
  assert.equal(result.posts.done, 1);
});

test('manual search yields only approved posts and returns to the listing before yielding', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const source = '鸭子';
  const [ad, unsupported, daily, later] = ['卖鸭粮', '没有可读正文', '带鸭子散步', '带鸭子回家']
    .map((title) => ({ id: title, title, source, likes: 120 }));
  const opened = [];
  const screened = [];
  let inDetail = false;
  const app = {
    async *pages(query, limit) {
      assert.equal(query, source);
      assert.equal(limit, 2);
      yield [ad, unsupported, { id: 'low', source, likes: 99 }];
      yield [ad, daily, later];
    },
    async detail(post) {
      assert.equal(inDetail, false);
      inDetail = true;
      opened.push(post.id);
      return { text: post.title, unsupported: post === unsupported };
    },
    async backTo(query) {
      assert.equal(query, source);
      assert.equal(inDetail, true);
      inDetail = false;
    },
  };
  const results = [];
  for await (const post of searchPosts(app, state, source, { pageLimit: 2, minLikes: 101 }, async (text) => {
    screened.push(text);
    return text === daily.title ? { eligible: true, comment: null } : null;
  })) {
    assert.equal(inDetail, false);
    results.push(post);
    break;
  }
  assert.deepEqual(results, [daily]);
  assert.deepEqual(opened, [ad.id, unsupported.id, daily.id]);
  assert.deepEqual(screened, [ad.title, daily.title]);
});

test('manual searches archive only confirmed popular nonpromotional posts, once across sources', async (t) => {
  const { dir, state } = useState(t);
  t.after(() => state.close());
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcKcAAAAASUVORK5CYII=', 'base64');
  const observed = [
    { title: '点赞刚好 1000', likes: 1_000, comments: 301 },
    { title: '评论刚好 300', likes: 1_001, comments: 300 },
    { title: '读不到评论数', likes: 1_800, comments: null },
    { title: '官方广告标识', likes: 2_000, comments: 350, promoted: true },
    { title: '找我下单', likes: 2_001, comments: 350, promotional: true },
    { title: '推广意图未知', likes: 2_001, comments: 350, promotional: null },
    { title: '普通品牌晒单', likes: 1_001, comments: 301, promotional: false },
  ];
  const screenshots = [];
  const assessments = [];
  const app = {
    async *pages(source) {
      yield observed.map((post) => ({ ...post, source, id: `${source}:${post.title}`, author: '作者' }));
    },
    async detail(post) {
      return { id: postId(post.author, post.title), text: post.title, commentCount: post.comments, promoted: post.promoted };
    },
    async backTo() {},
    likeCount() { return null; },
    async capturePostScreenshot(post) { screenshots.push(post.title); return png; },
  };
  for (const source of ['home', '鸭子']) {
    for await (const post of searchPosts(app, state, source, { pageLimit: 1, minLikes: 0 }, async (text, options) => {
      assessments.push([source, text, options.checkPromotion]);
      return { eligible: false, promotional: observed.find(({ title }) => title === text).promotional };
    })) assert.fail(`ineligible search result ${post.title}`);
  }
  assert.deepEqual(screenshots, ['普通品牌晒单']);
  assert.deepEqual(assessments.filter(([, , checkPromotion]) => checkPromotion), [
    ['home', '找我下单', true], ['home', '推广意图未知', true], ['home', '普通品牌晒单', true],
    ['鸭子', '找我下单', true], ['鸭子', '推广意图未知', true],
  ]);

  const before = process.env.XHS_STATE_DIR;
  t.after(() => {
    if (before === undefined) delete process.env.XHS_STATE_DIR;
    else process.env.XHS_STATE_DIR = before;
  });
  process.env.XHS_STATE_DIR = dir;
  const request = (query = '', host = '127.0.0.1:3000') => (
    new Request(`http://${host}/api/popular${query}`, { headers: { host } })
  );
  const [{ id, likes: savedLikes, comments: savedComments, text, screenshot }] =
    (await popularPostsRequest(request()).json()).posts;
  assert.deepEqual([savedLikes, savedComments, text, screenshot], [1_001, 301, '普通品牌晒单', undefined]);
  const image = popularPostsRequest(request(`?image=${id}`));
  assert.equal(image.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.equal(popularPostsRequest(request('?image=../state.sqlite')).status, 400);
  assert.equal(popularPostsRequest(request('', 'example.test')).status, 403);
});

test('home and search skip ads and continue to the next post before any new interaction', async (t) => {
  for (const type of ['home', 'search']) {
    await t.test(type, async (t) => {
      const { state } = useState(t);
      t.after(() => state.close());
      const day = '2026-12-05';
      const withComment = type === 'search';
      const source = withComment ? '鸭子' : 'home';
      const actions = withComment ? ['like', 'comment'] : ['like'];
      const task = { id: withComment ? 1 : 2, type, keyword: source, actions, postCount: 1, minLikes: 0, maxPages: 1 };
      const posts = ['旧广告', '新广告', '带鸭子散步'].map((title) => ({ id: title, title, author: '作者', source }));
      const [oldAd, newAd, lifePost] = posts;
      const assessed = [];
      const sent = [];
      if (withComment) {
        state.selectEngagementPost(day, 'search', oldAd, oldAd.id, actions, '旧短评');
        state.recordPending({ kind: 'like', day, job: 'search', id: oldAd.id });
        state.confirm('like', oldAd.id);
      }
      const app = {
        checkpoint() {},
        async *pages() { yield withComment ? posts : posts.slice(1); },
        async locatePost() { return oldAd; },
        async detail(post) { return { id: post.id, text: post.title, commentCount: 301 }; },
        likeCount() { return 1_001; },
        async capturePostScreenshot(post) { return Buffer.from(post.title); },
        async backTo() {},
        canLike() { return true; },
        canComment() { return true; },
        async sendLike(detail, commit) { await commit(() => sent.push(['like', detail.id])); return true; },
        async verifyLike() { return true; },
        async sendComment(detail, post, message, commit) {
          await commit(() => sent.push(['comment', detail.id, message]));
          return true;
        },
      };
      const result = await engage(app, state, day, task, async (text, { needsComment, checkPromotion }) => {
        assessed.push([text, needsComment, checkPromotion]);
        if (text !== lifePost.title) return { eligible: false, promotional: true };
        return { eligible: true, promotional: false, comment: needsComment ? '鸭鸭今日步数已达标' : null };
      });
      assert.deepEqual(assessed, [...(withComment ? [[oldAd.title, false, true]] : []),
        [newAd.title, withComment, true], [lifePost.title, withComment, true]]);
      assert.deepEqual(sent, [['like', lifePost.id], ...(withComment ? [['comment', lifePost.id, '鸭鸭今日步数已达标']] : [])]);
      assert.deepEqual(result.posts, { done: 1, pending: 0, total: 1, target: 1 });
      assert.equal(state.action('like', newAd.id), undefined);
      assert.equal(state.action('comment', oldAd.id), undefined);
      assert.deepEqual(state.popularPosts().map(({ id }) => id), [lifePost.id]);
    });
  }
});

test('an edited schedule can search one keyword and run comments only', async (t) => {
  const { dir, state } = useState(t);
  t.after(() => state.close());
  const file = join(dir, 'config.json');
  const day = '2026-12-05';
  const entry = {
    id: 4, starttime: '13:30', desc: '搜索兔子并评论10条帖子', type: 'search',
    keyword: '兔子', actions: ['comment'], postCount: 10, minLikes: 0, maxPages: 3,
    startWindowMinutes: 5, runWindowMinutes: 30,
  };
  writeFileSync(file, JSON.stringify({ checkIntervalSeconds: 15, schedule: [entry] }));
  const config = loadConfig(file);
  assert.equal(dueEngagement(state, config.schedule, new Date(`${day}T13:29:59+08:00`)), undefined);
  const due = dueEngagement(state, config.schedule, new Date(`${day}T13:30:00+08:00`));
  assert.equal(due.task.id, entry.id);

  const posts = Array.from({ length: 11 }, (_, index) => ({
    id: String(index), title: '兔兔日常' + index, author: '作者', source: '兔子', likes: 0,
  }));
  const app = {
    checkpoint() {},
    async *pages(word, maxPages) {
      assert.equal(word, '兔子');
      assert.equal(maxPages, 3);
      yield posts;
    },
    async detail(post) { return { id: post.id, text: post.title }; },
    async backTo() {},
    canComment() { return true; },
    async sendComment(detail, post, message, commit) {
      await commit(() => assert.equal(message, post.title));
      return true;
    },
  };
  const result = await engage(app, state, due.day, due.task, async (text) => ({ eligible: true, comment: text }));
  assert.equal(result.posts.done, 10);
  assert.equal(result.comment.done, 10);
  assert.equal(result.like.total, 0);
  assert.equal(state.phase(day, '4'), 'done');
  assert.equal(state.action('comment', posts[10].id), undefined);

  writeFileSync(file, JSON.stringify({ checkIntervalSeconds: 15, schedule: [entry, { ...entry, starttime: '14:00' }] }));
  assert.throws(() => loadConfig(file), /schedule\[1\]\.id.*唯一/);
});

test('optional engagement fields default independently and validate window overrides', (t) => {
  const { dir, state } = useState(t);
  t.after(() => state.close());
  const file = join(dir, 'config.json');
  const base = { id: 1, type: 'search', starttime: '16:00', desc: '搜索狗狗', keyword: '狗狗',
    actions: ['like'], postCount: 5 };
  const read = (overrides) => {
    writeFileSync(file, JSON.stringify({ checkIntervalSeconds: 30, schedule: [{ ...base, ...overrides }] }));
    return loadConfig(file).schedule[0];
  };
  assert.deepEqual(read({}), { ...base, enabled: true, minLikes: 100, maxPages: 30, startWindowMinutes: 10, runWindowMinutes: 60 });
  assert.deepEqual(read({ minLikes: 0, maxPages: 12, runWindowMinutes: 45 }),
    { ...base, enabled: true, minLikes: 0, maxPages: 12, startWindowMinutes: 10, runWindowMinutes: 45 });
  assert.throws(() => read({ startWindowMinutes: 61 }), /runWindowMinutes/);
  assert.throws(() => read({ minLikes: null }), /minLikes/);
});

test('tick yields only at the configured publication time and uses that slot for publishing', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const publication = { id: 3, starttime: '18:17', desc: '发布草稿', type: 'publish', yieldBeforeSeconds: 30 };
  const engagement = { id: 2, type: 'home', starttime: '18:00', startWindowMinutes: 10, runWindowMinutes: 60 };
  const config = { schedule: [engagement, publication] };
  const day = '2026-12-05';
  state.phase(day, 'home', 'comment');
  const open = t.mock.method(App.prototype, 'open', async () => {});
  t.mock.method(App.prototype, 'oldestDraft', async () => null);
  assert.deepEqual(await tick(state, {}, config, new Date(`${day}T18:16:30+08:00`)), []);
  assert.equal(open.mock.callCount(), 0);

  state.phase(day, 'home', 'done');
  const slot = new Date(`${day}T18:17:00+08:00`);
  t.mock.method(Date, 'now', () => slot.getTime());
  const published = await tick(state, {}, config, slot);
  assert.deepEqual(published, [{ id: 3, desc: '发布草稿', slot: day, status: 'empty' }]);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(state.phase(day, 'drafts'), 'done');
});

test('scheduled publication skips earlier slots and can publish in the next scheduled minute', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const task = { id: 3, desc: '发布草稿', type: 'publish', starttime: '18:10', yieldBeforeSeconds: 0 };
  const config = { schedule: [task] };
  state.setting('schedule_started', '2026-12-01');
  let now;
  t.mock.method(Date, 'now', () => now.getTime());
  const noDevice = () => assert.fail('must skip the expired publication slot');
  for (const [datetime, status] of [
    ['2026-12-05T18:09:59+08:00', 'upcoming'],
    ['2026-12-05T18:11:00+08:00', 'missed'],
    ['2026-12-06T00:00:00+08:00', 'upcoming'],
  ]) {
    now = new Date(datetime);
    assert.equal(scheduleStatus(state, config, now).tasks[0].status, status);
    assert.deepEqual(await tick(state, {}, config, now, noDevice), []);
  }

  now = new Date('2026-12-06T18:10:59.999+08:00');
  assert.equal(scheduleStatus(state, config, now).tasks[0].status, 'due');
  const send = t.mock.fn();
  const app = {
    oldestDraft: async () => ({ row: { title: '草稿' } }),
    publish: (_, commit) => commit(send),
  };
  const [result] = await tick(state, {}, config, now, (_, work) => work(app));
  assert.equal(result.status, 'published');
  assert.equal(result.slot, '2026-12-06');
  assert.equal(send.mock.callCount(), 1);
  assert.equal(state.action('publish', '2026-12-05'), undefined);
  assert.equal(scheduleStatus(state, config, now).tasks[0].status, 'done');
});

test('scheduled publication does not tap or record a pending result after the minute expires', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const task = { id: 3, type: 'publish', starttime: '18:10', yieldBeforeSeconds: 0 };
  const config = { schedule: [task] };
  const now = new Date(`${day}T18:10:45+08:00`);
  let currentTime = now.getTime();
  t.mock.method(Date, 'now', () => currentTime);
  const app = {
    oldestDraft: async () => ({ row: { title: '草稿' } }),
    publish(_, commit) {
      currentTime = Date.parse(`${day}T18:11:00+08:00`);
      return commit(() => assert.fail('must not tap publish after the deadline'));
    },
  };
  const [result] = await tick(state, {}, config, now, (_, work) => work(app));
  assert.equal(result.status, 'missed');
  assert.equal(state.action('publish', day), undefined);
  assert.equal(state.pendingPublish(), undefined);
  assert.equal(scheduleStatus(state, config, new Date(currentTime)).tasks[0].status, 'missed');
});
