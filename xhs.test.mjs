import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { App, Screen, cards, historyContains } from './app.mjs';
import { act, dueEngagement, engage, publish } from './jobs.mjs';
import { clock, commentFor, draftTime, latestPublish, likes, topic, validComment } from './rules.mjs';
import { Busy, State } from './state.mjs';

function useState(t) {
  const dir = mkdtempSync(join(tmpdir(), 'xhs-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, state: new State(dir) };
}

test('18:10 Beijing cutoff selects a single most recent publish slot after downtime', () => {
  const before = new Date('2026-12-05T10:09:59Z');
  const after = new Date('2026-12-05T10:10:00Z');
  assert.deepEqual(clock(before), { day: '2026-12-05', time: '18:09:59' });
  assert.equal(latestPublish(before), '2026-12-04');
  assert.equal(latestPublish(after), '2026-12-05');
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
  assert.equal(topic('兔兔缩成一团'), 'rabbit');
  assert.equal(topic('今天的麻辣兔头'), null);
  assert.equal(commentFor('rabbit', '兔兔缩成一团'), '好圆一颗兔球🥹');
  assert.equal(commentFor('duck', '小鸭排队'), '好可爱！');
  assert.equal(validComment('好'.repeat(19)), true);
  assert.equal(validComment('好'.repeat(20)), false);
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
  const results = (keyword) => screen([
    { kind: 'text', label: '综合', selected: true },
    { kind: 'text', label: keyword, index: 5, parentIndex: 4, hittable: true },
    { kind: 'image', label: '全部删除', index: 6, parentIndex: 4 },
    { kind: 'text', label: '鸭子', index: 10, parentIndex: 9, hittable: true },
  ]);
  const snapshots = [form, results('兔子'), form, results('鸭子')];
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

test('resume only reuses the active session on the configured Android phone', async () => {
  const app = new App({ serial: 'phone-a' });
  const screen = { nodes: [{}] };
  let sessionId = 'phone-a';
  let opens = 0;
  app.run = async (...args) => {
    assert.deepEqual(args, ['session', 'list']);
    return { sessions: [{ name: 'xhs-agent', platform: 'android', id: sessionId }] };
  };
  app.snapshot = async () => screen;
  app.open = async () => ++opens;
  assert.equal(await app.resume(), screen);
  assert.equal(opens, 0);
  sessionId = 'phone-b';
  assert.equal(await app.resume(), 1);
});

test('profile history matches the message and linked note in the same row', () => {
  const nodes = [
    { index: 1, kind: 'group' },
    { index: 2, parentIndex: 1, kind: 'group' },
    { index: 3, parentIndex: 2, kind: 'text', label: '这小鸭宝宝也太可爱了！ ' },
    { index: 4, parentIndex: 1, kind: 'text', label: '来自笔记·宝宝 你就是我亲生的啊…… ' },
    { index: 5, kind: 'group' },
    { index: 6, parentIndex: 5, kind: 'text', label: '来自笔记·另一篇鸭子笔记' },
  ];
  const screen = new Screen({
    refsGeneration: 1,
    nodes: nodes.map((node) => ({ ...node, bundleId: 'com.xingin.xhs' })),
  });
  assert.equal(historyContains(screen, '宝宝 你就是我亲生的啊…… #小鸭子', '这小鸭宝宝也太可爱了！'), true);
  assert.equal(historyContains(screen, '另一篇鸭子笔记', '这小鸭宝宝也太可爱了！'), false);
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
  app.home = async () => screen;
  app.snapshot = async () => screen;
  app.press = async () => {};
  app.run = async (...args) => {
    commands.push(args.slice(0, 2));
    return { settle: { settled } };
  };
  const post = { title: '小鸭子' };
  assert.equal(await app.verifyComment(post, '好可爱！'), true);
  assert.deepEqual(commands, [
    ['wait', 'label="已选定评论"'],
    ['scroll', 'up'],
    ['wait', 'label="好可爱！" editable=false'],
  ]);

  commands.length = 0;
  assert.equal(await app.verifyComment(post, '没发过'), false);
  assert.deepEqual(commands.slice(1).map(([command]) => command), ['scroll', 'wait', 'scroll', 'wait']);

  settled = false;
  await assert.rejects(app.verifyComment(post, '没发过'), /刷新后未稳定加载/);
});

test('comment completion requires profile evidence and only one resend', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const app = new App();
  const detail = { id: 'test', screen: { nodes: [{ label: '说点什么...' }] } };
  const post = { title: '小鸭子', source: '鸭子', author: '示例作者' };
  const options = { day: '2026-12-05', job: 'manual', message: '好可爱！' };
  let sends = 0;
  let verified = false;
  app.prepareComment = async () => async () => { sends++; };
  app.findCommentPost = async (selected, id) => {
    assert.deepEqual(selected, post);
    assert.equal(id, detail.id);
    return detail;
  };
  app.verifyComment = async () => {
    assert.equal(state.action('comment', detail.id).status, 'pending');
    return verified;
  };
  await assert.rejects(act(app, state, 'comment', detail, post, options), /重试后/);
  assert.equal(sends, 2);
  assert.equal(state.action('comment', detail.id).status, 'pending');
  assert.equal(state.pendingComments(options.day, options.job)[0].title, post.title);
  await assert.rejects(act(app, state, 'comment', detail, post, options), /待确认/);
  verified = true;
  assert.equal(await act(app, state, 'comment', detail, post, options), true);
  assert.equal(sends, 2);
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
  const slot = latestPublish(now);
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
  assert.equal(dueEngagement(state, day, '18:00:00').job, 'home');
  assert.equal(dueEngagement(state, day, '18:11:00'), undefined);
  state.phase(day, 'home', 'comment');
  assert.equal(dueEngagement(state, day, '18:11:00').job, 'home');
  state.phase(day, 'home', 'done');
  assert.equal(dueEngagement(state, day, '18:11:00'), undefined);
});

test('noon likes and comments have separate five-post budgets for each keyword', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const sent = [];
  const app = {
    checkpoint() {},
    async *pages(word) {
      yield Array.from({ length: word === '兔子' ? 8 : 12 }, (_, index) => ({
        id: `${word}${index}`, title: word, author: '示例作者', source: word, likes: 101,
      }));
    },
    async detail(post) { return { id: post.id, text: post.title }; },
    async backTo() {},
    likeCount() { return 101; },
    sendLike(detail, commit) { return commit(() => sent.push(['like', detail.id])); },
    async sendComment(detail, post, message, commit) {
      await commit(() => sent.push(['comment', detail.id]));
      return true;
    },
  };
  const result = await engage(app, state, '2026-12-05', 'search');
  assert.equal(result.keywords.兔子.like.done, 5);
  assert.equal(result.keywords.鸭子.like.done, 5);
  assert.equal(result.keywords.兔子.comment.done, 3);
  assert.equal(result.keywords.鸭子.comment.done, 5);
  assert.ok(sent.slice(0, 10).every(([kind]) => kind === 'like'));
  assert.equal(new Set(sent.map(([, id]) => id)).size, sent.length);
});
