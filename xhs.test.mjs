import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { App, Screen, cards, historyContains, likesInProfile } from './app.mjs';
import { generateComment } from './comment-agent.mjs';
import { loadConfig } from './config.mjs';
import { act, dueEngagement, engage, likePosts, publish, scheduleStatus, tick } from './jobs.mjs';
import { clock, draftTime, likes, scheduledSlot, validComment } from './rules.mjs';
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
    "assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.1-sol');",
    "assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');",
    "const schema = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));",
    "assert.deepEqual(schema.required, ['comment', 'evidence']);",
    "const { post, used } = JSON.parse(readFileSync(0, 'utf8'));",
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
  assert.deepEqual(report.pendingPublish, { day, title: '一条草稿' });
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
      return !interrupt;
    },
  };
  const draft = async (text) => text + '短评';
  await assert.rejects(engage(app, state, day, task, draft), /评论前连接中断/);
  assert.deepEqual(sent, [['like', 'detail-a']]);
  assert.equal(state.activeEngagementPost(day, 'search').card, 'a');
  assert.deepEqual({ ...state.engagementPostCounts(day, 'search') }, { done: 0, pending: 1, total: 1 });
  const resumed = new State(dir);
  t.after(() => resumed.close());
  interruptBeforeComment = false;
  await assert.rejects(engage(app, resumed, day, task, draft), /发送后连接中断/);
  await assert.rejects(engage(app, resumed, day, task, draft), /评论仍待确认/);
  assert.deepEqual(sent, [['like', 'detail-a'], ['comment', 'detail-a']]);
  interrupt = false;
  const result = await engage(app, resumed, day, task, draft);
  assert.deepEqual(result.posts, { done: 2, pending: 0, total: 2, target: 2 });
  assert.deepEqual(sent, [['like', 'detail-a'], ['comment', 'detail-a'], ['like', 'detail-b'], ['comment', 'detail-b']]);
  assert.equal(locateCalls, 1);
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
  const result = await engage(app, state, day, task, async () => '散步的短评');
  assert.deepEqual(steps, ['comment', 'locate', 'like']);
  assert.equal(result.posts.done, 1);
});

test('home likes eligible posts regardless of topic', async (t) => {
  const { state } = useState(t);
  t.after(() => state.close());
  const day = '2026-12-05';
  const posts = Array.from({ length: 4 }, (_, index) => ({
    id: String(index), title: '旅行日常' + index, author: '作者', source: 'home', likes: 0,
  }));
  const app = {
    checkpoint() {},
    async *pages() { yield posts; },
    async detail(post) { return { id: post.id, text: post.title }; },
    async backTo() {},
    canLike() { return true; },
    async sendLike(detail, commit) { await commit(() => {}); return true; },
    async verifyLike() { return true; },
  };
  const task = { id: 2, type: 'home', actions: ['like'], postCount: 3, minLikes: 0, maxPages: 1 };
  const result = await engage(app, state, day, task);
  assert.equal(result.like.done, 3);
  assert.equal(result.posts.done, 3);
  assert.equal(state.action('like', posts[3].id), undefined);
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
  const result = await engage(app, state, due.day, due.task, async (text) => text);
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
  assert.deepEqual(read({}), { ...base, minLikes: 100, maxPages: 30, startWindowMinutes: 10, runWindowMinutes: 60 });
  assert.deepEqual(read({ minLikes: 0, maxPages: 12, runWindowMinutes: 45 }),
    { ...base, minLikes: 0, maxPages: 12, startWindowMinutes: 10, runWindowMinutes: 45 });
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
  const published = await tick(state, {}, config, new Date(`${day}T18:17:00+08:00`));
  assert.deepEqual(published, [{ id: 3, desc: '发布草稿', slot: day, status: 'empty' }]);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(state.phase(day, 'drafts'), 'done');
});
