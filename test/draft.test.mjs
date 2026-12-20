import test from 'node:test';
import assert from 'node:assert/strict';
import { App, Screen } from '../src/app.mjs';
import { saveDraft } from '../src/draft.mjs';
import { POST } from '../app/api/draft/route.js';

const album = 'XHS-test';
const draft = { title: '帽子', body: '第一行\n第二行', images: ['variant', 'original'] };
const transfer = async (_, images) => {
  assert.deepEqual(images, draft.images);
  return album;
};

function view(...nodes) {
  return new Screen({ refsGeneration: 1, nodes: nodes.map((node, index) => ({
    index, ref: 'e' + index, bundleId: 'com.xingin.xhs', kind: 'text', hittable: true,
    rect: { x: index * 10, y: 0, width: 8, height: 8 }, ...node,
  })) });
}

function phone({ folder = album, clipped = false, verified = true, template = '原片卡点', confirm = true } = {}) {
  const actions = [];
  function picker(count) {
    const nodes = [{ label: folder }];
    for (let i = 0; i < 2; i++) {
      const parentIndex = nodes.length;
      nodes.push({ kind: 'group', hittable: false }, { kind: 'image', parentIndex },
        { kind: 'group', selected: i < count, parentIndex });
      if (i < count) nodes.push({ label: String(i + 1), parentIndex: parentIndex + 2 });
    }
    if (count) nodes.push({ label: '一键成片' }, { label: '下一步(' + count + ')' });
    return view(...nodes);
  }
  const next = { label: '下一步', rect: { x: 100, y: 100, width: 80, height: 25 } };
  const video = selected => view({ kind: 'group' }, { label: template, parentIndex: 0 },
    { label: '点击编辑', parentIndex: selected ? 0 : 5 }, next, next, { kind: 'group' });
  const editor = view(
    { editable: true, placeholder: '添加标题', value: '' },
    { editable: true, placeholder: '添加作品描述', value: '' },
    { label: '存草稿' }, { kind: 'button', label: '发布笔记' },
  );
  const home = view({ label: '首页' });
  const screens = [
    view({ label: '从相册选择' }), view({ label: '全部' }),
    view({ kind: 'group' }, { label: album, parentIndex: 0 }, { label: '2', parentIndex: 0 }),
    picker(0), picker(1), picker(2), video(false), video(true), editor, editor, editor,
    confirm ? view({ label: '确认保存笔记至草稿箱吗?' }, { label: '取消' }, { label: '确定' }) : home,
    home,
  ];
  let current;
  return {
    actions,
    async draftBox() { return 3; },
    async home() { return view({ kind: 'group', label: '发布' }); },
    async snapshot() { current = screens.shift(); return current; },
    async run(command, target, value) {
      if (command === 'fill') {
        const input = editor.nodes.find(node => editor.ref(node) === target);
        input.value = clipped ? value.slice(0, 1) : value;
      }
      if (command === 'press') {
        const node = current.nodes.find(({ rect }) => rect.x + rect.width / 2 === Number(target));
        actions.push(node.label || current.children(node)[0]?.label || '勾选图片');
      }
    },
    async press(_, node) { actions.push(node.label); },
    async verifyNewDraft(title, count) {
      assert.equal(title, draft.title);
      assert.equal(count, 3);
      return verified;
    },
  };
}

test('draft selects the original beat template, opens the video editor and saves without publishing', async () => {
  const app = phone();
  await saveDraft(app, draft, transfer);
  assert.deepEqual(app.actions, ['发布', '从相册选择', '全部', album, '勾选图片', '勾选图片',
    '一键成片', '原片卡点', '下一步', '存草稿', '确定']);
  assert.equal(app.leaveOpen, false);
});

test('a different album, missing beat template or truncated text stops before saving', async () => {
  for (const options of [{ folder: 'other' }, { template: '其他模板' }, { clipped: true }]) {
    const app = phone(options);
    await assert.rejects(saveDraft(app, draft, transfer), /本次传入的相册|原片卡点模板|正文不一致/);
    assert.equal(app.actions.includes('存草稿'), false);
    assert.equal(app.leaveOpen, true);
  }
});

test('uncertain results leave the phone open and never retry the save', async () => {
  const app = phone({ verified: false, confirm: false });
  await assert.rejects(saveDraft(app, draft, transfer), /待确认/);
  assert.equal(app.actions.filter(label => label === '存草稿').length, 1);
  assert.equal(app.actions.includes('确定'), false);
  assert.equal(app.leaveOpen, true);
});

test('confirmation needs both the new count and matching title', async () => {
  const app = new App();
  app.draftBox = async () => 4;
  app.snapshot = async () => view({ kind: 'list' }, { kind: 'group', parentIndex: 0 },
    { label: draft.title, parentIndex: 1 }, { label: '刚刚', parentIndex: 1 });
  assert.equal(await app.verifyNewDraft(draft.title, 3), true);
  assert.equal(await app.verifyNewDraft('其他标题', 3), false);
  assert.equal(await app.verifyNewDraft(draft.title, 4), false);
});

test('draft API rejects cross-origin calls and invalid selections before using the phone', async () => {
  const origin = 'http://localhost';
  const send = (images, from = origin) => POST(new Request(origin + '/api/draft', {
    method: 'POST', headers: { host: 'localhost', origin: from },
    body: JSON.stringify({ ...draft, id: 'r', version: 'v', position: 0, images }),
  }));
  assert.equal((await send([null], 'https://other.test')).status, 403);
  for (const images of [[], [null, null], [1, 1], ['external.png']]) assert.equal((await send(images)).status, 400);
});
