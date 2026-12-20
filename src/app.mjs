import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inboxPageLimit, inboxTitle, replyNotices, replyThreadState, unreadReplyCount } from './reply-inbox.mjs';
import { draftTime, likes, normalize, postId } from './rules.mjs';

const exec = promisify(execFile);
const APP = 'com.xingin.xhs';
const LIKE_VIEW_MS = 15_000;
const label = (node) => node.label?.trim() ?? '';
const exact = (value) => (node) => label(node) === value;
const isTab = (value) => (node) => node.kind === 'group' && exact(value)(node);
const isText = (node) => node.kind === 'text' && label(node);
const isCardTitle = (node) => isText(node) && !/^\d{1,2}:\d{2}(?::\d{2})?$/u.test(label(node));
const canPress = (node) => node.ref && node.enabled !== false;
const feedCard = /^(?:笔记|视频)\s+(.+?)\s+来自(.+?)\s+(\S+)赞$/u;
const cardCount = /^草稿箱\s*[·・]\s*(\d+)$/u;
const likeControl = (node) => node.kind === 'button' && /^(?:点赞|已点赞|取消点赞)(?=\s|\d|$)/u.test(label(node));
const commentCountLabel = /^评论[，,\s]*(\S+?)(?:\s*条)?$/u;
const liked = (node) => node?.selected || /^(?:已点赞|取消点赞)/u.test(label(node ?? {}));
const composer = (node) => exact('说点什么...')(node) || exact('说点什么…')(node);
const historySource = /^来自(?:笔记|视频)\s*[·・]\s*(.+)$/u;
const likedCard = /^(?:笔记|视频)[,，](.+?)[,，]来自(.+?)[,，][^,，]*赞(?:[,，]|$)/u;
const profileHeader = (node) => /^头像[,，]/u.test(label(node));

export function targetStillMoving(error) {
  return error.reason === 'target_still_moving' && error.dispatched === 'no';
}

export class PostInteractionError extends Error {}

function scrollNoProgress(error) {
  return ['scroll_edge_no_progress', 'scroll_no_progress'].includes(error.reason);
}

function noteTitleMatches(first, second) {
  const a = normalize(first);
  const b = normalize(second);
  return a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));
}

export class Screen {
  constructor(data) {
    if (!Array.isArray(data?.nodes) || !Number.isInteger(data.refsGeneration)) {
      throw new Error('agent-device did not return a usable Android snapshot');
    }
    this.generation = data.refsGeneration;
    this.nodes = data.nodes.filter((node) => node.bundleId === APP && node.visibleToUser !== false);
    this.truncated = data.truncated;
  }

  one(predicate, description) {
    const matches = this.nodes.filter(predicate);
    if (matches.length !== 1) throw new Error(`${description}: expected one control, found ${matches.length}`);
    return matches[0];
  }

  children(node) {
    return this.nodes.filter((child) => child.parentIndex === node.index);
  }

  parent(node) {
    return this.nodes.find((parent) => parent.index === node.parentIndex);
  }

  descendants(node) {
    return this.children(node).flatMap((child) => [child, ...this.descendants(child)]);
  }

  ref(node) {
    if (!canPress(node)) throw new Error('Control is disabled or missing its reference');
    return `@${node.ref.split('~')[0]}~s${this.generation}`;
  }
}

function historyTitleMatches(title, displayed) {
  // Search cards can append tags that the profile history omits from the note title.
  const titleWithoutTags = title.split(/[#＃]/u, 1)[0];
  const visibleTitle = displayed.replace(/(?:\.{3,}|…+)$/u, '').trimEnd();
  return normalize(titleWithoutTags) === normalize(displayed) || noteTitleMatches(title, visibleTitle);
}

function videoLike(screen) {
  if (!screen.nodes.some((node) => node.kind === 'videoseekbar') || !screen.nodes.some(composer)) return null;
  const saves = screen.nodes.filter((node) => node.kind === 'button' && /^收藏(?=\s|\d|$)/u.test(label(node)));
  if (saves.length !== 1) return null;
  const parent = screen.parent(saves[0]);
  if (!parent) return null;
  const buttons = screen.children(parent);
  const [heart, save, comment] = buttons;
  if (buttons.length !== 3 || save !== saves[0] || comment.kind !== 'button'
    || !/^评论(?=\s|\d|$)/u.test(label(comment))
    || heart.kind !== 'group' || label(heart) || !heart.hittable || !canPress(heart)) return null;
  const children = screen.children(heart);
  const [icon, counter] = children;
  if (children.length !== 2 || icon.kind !== 'image' || typeof icon.selected !== 'boolean' || counter.kind !== 'text') {
    return null;
  }
  const count = likes(label(counter));
  return count === null ? null : { toggle: { ...heart, selected: icon.selected }, count };
}

function historyNotes(screen, message) {
  return screen.nodes.filter((note) => {
    const row = historySource.test(label(note)) && screen.parent(note);
    return row && screen.descendants(row).some((node) => isText(node) && exact(message)(node));
  });
}

export function historyContains(screen, title, message) {
  return historyNotes(screen, message)
    .some((note) => historyTitleMatches(title, historySource.exec(label(note))[1]));
}

export function likesInProfile(screen, targets) {
  const found = new Set();
  for (const node of screen.nodes) {
    if (node.kind !== 'group') continue;
    const match = likedCard.exec(label(node));
    if (!match) continue;
    const [, title, author] = match;
    const candidates = targets.filter((post) => normalize(post.author) === normalize(author)
      && historyTitleMatches(post.title, title));
    if (candidates.length === 1) found.add(candidates[0].id);
  }
  return found;
}

function commentButton(screen, message) {
  const field = screen.one((node) => node.editable, '评论输入框');
  if (field.value !== message && label(field) !== message) throw new Error('无法确认评论输入内容');
  const text = screen.one((node) => exact('发送')(node) && canPress(node), '发送评论');
  if (text.hittable !== false) return text;
  // On Android videos, an unlabeled clickable sibling covers the text with the same bounds.
  const bounds = text.rect;
  return screen.one((node) => node.parentIndex === text.parentIndex && node.hittable && canPress(node)
    && bounds && node.rect && ['x', 'y', 'width', 'height'].every((key) =>
      Math.abs(node.rect[key] - bounds[key]) <= 2), '发送评论按钮');
}

const searchResultsTab = (node) => node.selected && ['综合', '全部'].includes(label(node));

function showsSearchResults(screen, keyword) {
  if (!screen.nodes.some(searchResultsTab)) return false;
  const clear = screen.nodes.find((node) => node.kind === 'image' && exact('全部删除')(node));
  return Boolean(clear && screen.nodes.some((node) => node.parentIndex === clear.parentIndex
    && node.index < clear.index && node.kind === 'text' && node.hittable && exact(keyword)(node)));
}

function showsSource(screen, source) {
  return source === 'home'
    ? screen.nodes.some((node) => node.selected && isTab('首页')(node))
      && screen.nodes.some((node) => node.selected && node.kind === 'actionbar$tab' && exact('发现')(node))
    : showsSearchResults(screen, source);
}

export function cards(screen, source) {
  const found = [];
  if (source === 'home') {
    for (const node of screen.nodes) {
      const match = feedCard.exec(label(node));
      if (!match) continue;
      const [, title, author, count] = match;
      const tappable = screen.children(node).find((child) => child.hittable) ?? node;
      found.push({ title, author, likes: likes(count), node: tappable });
    }
  } else {
    for (const list of screen.nodes.filter((node) => node.kind === 'list')) {
      for (const cell of screen.children(list)) {
        const card = screen.children(cell).find((node) => node.kind === 'group' && node.hittable);
        if (!card) continue;
        const title = screen.children(card).find(isCardTitle);
        const footer = screen.children(card).find((node) =>
          screen.children(node).filter((child) => child.kind === 'linearlayoutcompat').length === 2);
        if (!title || !footer) continue;
        const [byline, counter] = screen.children(footer).filter((node) => node.kind === 'linearlayoutcompat');
        const author = screen.children(byline).find(isText);
        const count = screen.children(counter).find(isText);
        if (!author || !count) continue;
        found.push({ title: label(title), author: label(author), likes: likes(label(count)), node: card });
      }
    }
  }
  return found.filter((post) => post.title && post.author && canPress(post.node))
    .map((post) => ({ ...post, id: postId(post.author, post.title), source }));
}

function draftRows(screen, now) {
  const list = screen.one((node) => node.kind === 'list' && node.hittable, '本地草稿列表');
  const rows = screen.children(list).filter((node) => node.kind === 'group' && node.hittable);
  return rows.map((node) => {
    const texts = screen.descendants(node).filter(isText).map(label);
    const dates = texts.filter((text) => Number.isFinite(draftTime(text, now)));
    if (dates.length !== 1) throw new Error('无法确认一条草稿的时间');
    const date = dates[0];
    const title = texts.find((text) => text !== date) ?? '';
    return { node, title, date, time: draftTime(date, now), key: JSON.stringify([title, date]) };
  });
}

export class App {
  constructor({ binary = 'agent-device', serial = '5811d7f7', checkpoint = () => {} } = {}) {
    this.binary = binary;
    this.serial = serial;
    this.checkpoint = checkpoint;
  }

  async run(command, ...args) {
    this.checkpoint();
    let stdout;
    try {
      ({ stdout } = await exec(this.binary, [command, ...args, '--session', 'xhs-agent', '--json'], {
        timeout: 35_000, maxBuffer: 12 * 1024 * 1024,
      }));
    } catch (error) {
      stdout = error.stdout;
      if (!stdout) throw new Error(`agent-device ${command} failed (${error.code ?? error.signal ?? 'unknown'})`);
    }
    let result;
    try {
      result = JSON.parse(stdout.slice(stdout.indexOf('{')));
    } catch {
      throw new Error(`agent-device ${command} returned invalid JSON`);
    }
    if (result.success !== true) {
      const error = new Error(`agent-device ${command}: ${result.error?.message ?? 'command failed'}`);
      error.reason = result.error?.details?.reason;
      error.dispatched = result.error?.details?.dispatched;
      throw error;
    }
    return result.data;
  }

  async adb(...args) {
    this.checkpoint();
    const { stdout } = await exec('adb', ['-s', this.serial, 'shell', ...args], { timeout: 5_000 });
    return stdout;
  }

  async wakePhone() {
    const isAwake = async () => {
      const power = await this.adb('dumpsys', 'power');
      const wakefulness = /^\s*mWakefulness=(\w+)/mu.exec(power)?.[1];
      if (!wakefulness) throw new Error('无法读取手机的唤醒状态');
      return wakefulness === 'Awake';
    };
    if (await isAwake()) return;
    await this.adb('input', 'keyevent', 'KEYCODE_WAKEUP');
    for (let attempt = 0; attempt < 5; attempt++) {
      if (await isAwake()) return;
      await delay(200);
    }
    throw new Error('手机未能唤醒');
  }

  async open() {
    await this.wakePhone();
    const result = await this.run('open', APP, '--foreground', '--platform', 'android', '--serial', this.serial);
    this.opened = true;
    return result.snapshot ? new Screen(result.snapshot) : this.snapshot();
  }

  async resume() {
    const { sessions } = await this.run('session', 'list');
    if (sessions.some((session) => session.name === 'xhs-agent'
      && session.platform === 'android' && session.id === this.serial)) {
      await this.wakePhone();
      try {
        const screen = await this.snapshot();
        if (screen.nodes.length) {
          this.opened = true;
          return screen;
        }
      } catch (error) {
        if (error.reason !== 'named_session_not_found') throw error;
      }
    }
    return this.open();
  }

  async close() {
    if (this.opened && !this.leaveOpen) await this.run('close');
  }

  async snapshot() {
    return new Screen(await this.run('snapshot'));
  }

  async press(screen, node) {
    return this.run('press', screen.ref(node), '--settle');
  }

  async scroll() {
    try {
      const result = await this.run('scroll', 'down', '0.55', '--settle');
      return !['at-edge', 'unchanged'].includes(result.movement);
    } catch (error) {
      if (error.reason === 'scroll_no_progress') return false;
      throw error;
    }
  }

  async home(screen = undefined, allowIdleComment = false) {
    screen ??= await this.snapshot();
    for (let i = 0; i < 6; i++) {
      if (screen.nodes.some(isTab('首页')) && screen.nodes.some(isTab('我'))) {
        if (!screen.nodes.some((node) => node.kind === 'button' && exact('搜索')(node))) {
          await this.press(screen, screen.one(isTab('首页'), '首页'));
          screen = await this.snapshot();
        }
        return screen;
      }
      const idleComment = (node) => allowIdleComment && /^(?:有话要说，快来评论|说点什么[.…]+|回复\s*[@＠].+[:：])$/u.test(label(node))
        && (!node.value?.trim() || node.hintShowing);
      if (screen.nodes.some((node) => node.editable && !label(node).startsWith('搜索') && !idleComment(node))
          || screen.nodes.some((node) => exact('存草稿')(node) || exact('放弃编辑')(node))) {
        this.leaveOpen = true;
        throw new Error('手机上有编辑中的内容，请返回首页后重试');
      }
      await this.run('back', '--settle');
      screen = await this.snapshot();
    }
    throw new Error('无法回到小红书首页');
  }

  async source(source) {
    let screen = await this.home(undefined, true);
    const search = (node) => node.kind === 'button' && exact('搜索')(node);
    if (source === 'home') {
      const discovery = (node) => node.kind === 'actionbar$tab' && exact('发现')(node);
      const tab = screen.one(discovery, '发现');
      if (!tab.selected) await this.press(screen, tab);
      return this.snapshot();
    }
    await this.press(screen, screen.one(search, '首页搜索'));
    screen = await this.snapshot();
    const input = screen.one((node) => node.editable && label(node).startsWith('搜索'), '搜索输入框');
    await this.run('fill', screen.ref(input), source, '--settle');
    await this.run('press', 'role=button label="搜索"', '--settle');
    screen = await this.snapshot();
    const deadline = Date.now() + 8_000;
    while (!screen.nodes.some(searchResultsTab) && Date.now() < deadline) {
      await delay(250);
      screen = await this.snapshot();
    }
    if (!showsSearchResults(screen, source)) throw new Error(`无法确认搜索结果页关键词「${source}」`);
    return screen;
  }

  async *pages(source, limit, screen = undefined) {
    screen ??= await this.source(source);
    if (source !== 'home') {
      // Search can show its selected tab before the first cards are loaded.
      const deadline = Date.now() + 4_000;
      while (!cards(screen, source).length && Date.now() < deadline) {
        await delay(250);
        screen = await this.snapshot();
      }
    }
    const visited = new Set();
    for (let i = 0; i < limit; i++) {
      const posts = cards(screen, source);
      const signature = posts.map((post) => post.id).join(',');
      if (signature && visited.has(signature)) return;
      visited.add(signature);
      yield posts;
      if (i + 1 === limit) return;
      if (!(await this.scroll())) return;
      screen = await this.snapshot();
    }
  }

  async locatePost({ source, id }, pageLimit = 25) {
    let screen = await this.snapshot();
    if (showsSource(screen, source)) {
      const visible = cards(screen, source).find((post) => post.id === id);
      if (visible) return visible;
      // Search may have left the list several pages down. Rewind the same results.
      try {
        await this.run('scroll', 'top', '--settle');
      } catch (error) {
        if (!scrollNoProgress(error)) throw error;
      }
      screen = await this.snapshot();
      if (!showsSource(screen, source)) screen = undefined;
    } else {
      screen = undefined;
    }
    for await (const posts of this.pages(source, pageLimit, screen)) {
      const match = posts.find((post) => post.id === id);
      if (match) return match;
    }
    return null;
  }

  async detail(post) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const screen = await this.snapshot();
      const matches = cards(screen, post.source).filter((candidate) => candidate.id === post.id);
      if (matches.length !== 1) return null;
      const titles = screen.nodes.filter((node) => isText(node) && exact(post.title)(node));
      try {
        if (post.source !== 'home' && titles.length === 1) {
          await this.run('press', `label=${JSON.stringify(post.title)}`, '--settle');
        } else {
          await this.press(screen, matches[0].node);
        }
      } catch (error) {
        if (attempt || !targetStillMoving(error)) throw error;
        await delay(350);
        continue;
      }
      return this.readDetail(await this.snapshot(), post);
    }
  }

  readDetail(detail, post) {
    const labeledToggle = detail.nodes.find(likeControl);
    const video = labeledToggle ? null : videoLike(detail);
    const toggle = labeledToggle ?? video?.toggle;
    const commentEntry = detail.nodes.find(composer);
    const texts = detail.nodes.filter((node) => isText(node)
      || (node.kind === 'group' && label(node).endsWith('展开'))).map(label);
    const body = texts.find((text) => {
      const visible = text.replace(/(?:\.\.\.|…)\s*展开$/u, '');
      return noteTitleMatches(post.title, visible);
    });
    if ((!toggle && !commentEntry) || !body || !texts.includes(post.author)) return { screen: detail, unsupported: true };
    // The detail title is shared across search and home, where card snippets may differ.
    const heading = detail.nodes.find((node) => isText(node) && exact(body)(node));
    const description = heading && detail.nodes.find((node) => node.index === heading.index + 1
      && node.parentIndex === heading.parentIndex && node.hittable && isText(node));
    const text = [post.title, body, description && label(description)].filter(Boolean).join('\n');
    const commentCounts = detail.nodes.filter((node) => node.kind === 'button')
      .map((node) => likes(commentCountLabel.exec(label(node))?.[1])).filter((count) => count !== null);
    const commentCount = commentCounts.length === 1 ? commentCounts[0] : null;
    const promoted = detail.nodes.some((node) => /^(?:广告|广告推广|商业合作|品牌合作|赞助)$/u.test(label(node)));
    return { screen: detail, toggle, videoLikeCount: video?.count, commentCount, promoted, id: postId(post.author, body), text };
  }

  async capturePostScreenshot(post, id) {
    const verifyPost = async () => {
      if (this.readDetail(await this.snapshot(), post).id !== id) throw new Error('截屏时无法确认仍在同一帖子');
    };
    await verifyPost();
    const { stdout } = await exec('adb', ['-s', this.serial, 'exec-out', 'screencap', '-p'], {
      encoding: 'buffer', timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
    });
    if (stdout.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('截屏格式无效');
    await verifyPost();
    return stdout;
  }

  async sendLike(detail, commit, post) {
    if (!this.canLike(detail)) return false;
    await new Promise((resolve) => setTimeout(resolve, LIKE_VIEW_MS));
    const current = this.readDetail(await this.snapshot(), post);
    if (current.id !== detail.id || !this.canLike(current)) return false;
    await commit(() => this.press(current.screen, current.toggle));
    return true;
  }

  canLike(detail) {
    return Boolean(detail.toggle && !liked(detail.toggle));
  }

  canComment(detail) {
    return detail.screen.nodes.some(composer);
  }

  async verifyLike(detail, post) {
    const current = this.readDetail(await this.snapshot(), post);
    return current.id === detail.id && Boolean(liked(current.toggle));
  }

  async verifyLikes(targets) {
    const found = new Set();
    if (!targets.length) return found;
    let screen = await this.home();
    await this.press(screen, screen.one(isTab('我'), '个人主页'));
    screen = await this.snapshot();
    const selected = isTab('已选定赞过');
    if (!screen.nodes.some(selected)) await this.press(screen, screen.one(isTab('赞过'), '赞过'));
    await this.run('wait', 'label="已选定赞过"', '6000');
    screen = await this.snapshot();
    if (!screen.nodes.some(profileHeader)) {
      await this.run('scroll', 'top', '--settle');
      screen = await this.snapshot();
      if (!screen.nodes.some(profileHeader)) throw new Error('无法确认已看到赞过列表顶部');
    }
    await this.run('scroll', 'up', '0.55', '--settle', '--settle-quiet', '1000');
    for (let page = 0; page < 12; page++) {
      screen = await this.snapshot();
      screen.one(selected, '已选定赞过');
      for (const id of likesInProfile(screen, targets)) found.add(id);
      if (found.size === targets.length || page === 11 || !(await this.scroll())) break;
    }
    return found;
  }

  likeCount(detail) {
    if (!detail.toggle) return null;
    return detail.videoLikeCount ?? likes(label(detail.toggle).replace(/^(?:点赞|已点赞|取消点赞)\s*/u, ''));
  }

  async prepareComment(detail, message, post) {
    const current = this.readDetail(await this.snapshot(), post);
    if (current.id !== detail.id) throw new Error('评论前无法确认仍在同一帖子');
    const entry = current.screen.nodes.find(composer);
    if (!entry) throw new Error('找不到评论入口');
    if (entry.hittable) await this.press(current.screen, entry);
    else await this.run('press', `label=${JSON.stringify(label(entry))}`, '--settle');
    const screen = await this.snapshot();
    const field = screen.one((node) => node.editable, '评论输入框');
    if (!field.hintShowing && field.value?.trim() && field.value !== message) {
      this.leaveOpen = true;
      throw new Error('评论框已有其他内容');
    }
    await this.run('fill', screen.ref(field), message, '--settle');
    return this.readyComment(message);
  }

  async readyComment(message) {
    await this.run('wait', 'stable', '1800', '8000');
    const screen = await this.snapshot();
    const send = commentButton(screen, message);
    return () => this.press(screen, send);
  }

  async verifyComment(post, message) {
    let screen = await this.home(undefined, true);
    await this.press(screen, screen.one(isTab('我'), '个人主页'));
    screen = await this.snapshot();
    const selected = isTab('已选定评论');
    if (!screen.nodes.some(selected)) {
      await this.press(screen, screen.one(isTab('评论'), '评论历史'));
    }
    await this.run('wait', 'label="已选定评论"', '6000');
    const commentSelector = `label=${JSON.stringify(message)} editable=false`;
    for (let check = 0; check < 2; check++) {
      screen = await this.snapshot();
      screen.one(selected, '已选定评论');
      if (!screen.nodes.some(profileHeader)) {
        try {
          await this.run('scroll', 'top', '--settle');
        } catch (error) {
          if (!scrollNoProgress(error)) throw error;
        }
        screen = await this.snapshot();
        screen.one(selected, '已选定评论');
      }
      const atTop = screen.nodes.some(profileHeader);
      let refresh;
      try {
        refresh = await this.run('scroll', 'up', '0.55', '--settle', '--settle-quiet', '1000');
      } catch (error) {
        if (!scrollNoProgress(error)) throw error;
      }
      try {
        await this.run('wait', commentSelector, '4000');
      } catch (error) {
        // A selector timeout can still be followed by a readable history snapshot.
        if (error.reason !== 'wait_target_absent'
          && error.message !== `agent-device wait: wait timed out for selector: ${commentSelector}`) throw error;
      }
      screen = await this.snapshot();
      screen.one(selected, '已选定评论');
      if (historyContains(screen, post.title, message)) return true;
      if (post.author) {
        const links = historyNotes(screen, message).filter((note) =>
          normalize(historySource.exec(label(note))[1]) === normalize(`来自${post.author}`));
        if (links.length === 1 && canPress(links[0])) {
          await this.press(screen, links[0]);
          let linked = await this.snapshot();
          if (!linked.nodes.some(selected)) {
            const matchesNote = (view) => view.nodes.some(composer)
              && view.nodes.some(exact(post.author))
              && view.nodes.some((node) => label(node) && (historyTitleMatches(post.title, label(node))
                || postId(post.author, label(node)) === post.id));
            let confirmed = matchesNote(linked);
            // Some layouts expose only the comments sheet until Back is pressed.
            if (!confirmed && linked.nodes.some((node) => /^共\s*\d+\s*条评论$/u.test(label(node)))
              && linked.nodes.some((node) => isText(node) && exact(message)(node))) {
              await this.run('back', '--settle');
              linked = await this.snapshot();
              if (linked.nodes.some(selected)) return false;
              confirmed = matchesNote(linked);
            }
            await this.run('back', '--settle');
            return confirmed;
          }
        }
      }
      const readable = screen.nodes.some((node) => historySource.test(label(node))
        || /^(?:暂无评论|还没有评论|暂无评论记录)$/u.test(label(node)));
      if (refresh?.settle?.settled !== true || !readable) {
        throw new PostInteractionError('评论历史刷新后未稳定加载，无法确认');
      }
      if (!atTop && !screen.nodes.some(profileHeader)) {
        throw new PostInteractionError('无法确认已看到评论历史顶部');
      }
    }
    return false;
  }

  async sendComment(detail, post, message, commit) {
    if (!this.canComment(detail)) return false;
    let send = await this.prepareComment(detail, message, post);
    await commit(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await send();
        } catch (error) {
          if (error.dispatched === 'no') {
            if (attempt > 0) {
              this.leaveOpen = true;
              throw error;
            }
            send = await this.readyComment(message);
            continue;
          }
          if (await this.verifyComment(post, message)) return;
          throw new PostInteractionError('发送结果待确认', { cause: error });
        }
        if (await this.verifyComment(post, message)) return;
        throw new PostInteractionError('已点击发送，评论历史暂未确认');
      }
    });
    return true;
  }

  async replyInbox(onUnread = () => {}) {
    let screen = await this.home(undefined, true);
    const tab = screen.one((node) => node.kind === 'group' && /^消息(?:$|[，,])/u.test(label(node)), '消息');
    if (!tab.selected) {
      await this.press(screen, tab);
      screen = await this.snapshot();
    }
    const tile = screen.one((node) => node.hittable && /^评论和@(?:按钮)?(?:$|[，,])/u.test(label(node)), '评论和@');
    onUnread(unreadReplyCount(screen, tile));
    await this.press(screen, tile);
    await this.run('wait', `label=${JSON.stringify(inboxTitle)}`, '8000');
    await this.run('wait', 'stable', '700', '8000');
    return this.snapshot();
  }

  async findReplyNotice(id) {
    let screen = await this.replyInbox();
    for (let page = 0; page < inboxPageLimit; page++) {
      const matches = replyNotices(screen).filter((notice) => notice.id === id);
      if (matches.length > 1) throw new PostInteractionError('有重复的评论通知，无法唯一定位回复对象');
      if (matches.length === 1) return { screen, notice: matches[0] };
      if (!await this.scroll()) break;
      screen = await this.snapshot();
    }
    return undefined;
  }

  async openReplyNotice(id, control) {
    const found = await this.findReplyNotice(id);
    if (!found?.notice[control]) return undefined;
    try {
      await this.press(found.screen, found.notice[control]);
      return found.notice;
    } catch (error) {
      if (!targetStillMoving(error)) throw error;
      await delay(350);
      const screen = await this.snapshot();
      const matches = replyNotices(screen).filter((notice) => notice.id === id);
      if (matches.length !== 1 || !matches[0][control]) throw error;
      await this.press(screen, matches[0][control]);
      return matches[0];
    }
  }

  async sendReply(id, message, commit) {
    const checkpoint = this.checkpoint;
    let ownEditor = false;
    try {
      const notice = await this.openReplyNotice(id, 'reply');
      if (!notice) throw new PostInteractionError('找不到该评论的回复入口');
      // Finish the composer before yielding the phone to a scheduled task.
      this.checkpoint = () => {};
      const editor = await this.snapshot();
      const field = editor.one((node) => node.editable, '回复输入框');
      const recipient = /^回复\s*[@＠]\s*(.+?)\s*[:：]$/u.exec(label(field))?.[1];
      if (recipient !== notice.author || field.value?.trim()) {
        this.leaveOpen = true;
        throw new PostInteractionError('无法确认空白回复框及其回复对象');
      }
      ownEditor = true;
      await this.run('fill', editor.ref(field), message, '--settle');
      await commit(await this.readyComment(message));
    } catch (error) {
      if (ownEditor) {
        try {
          const editor = await this.snapshot();
          const field = editor.nodes.find((node) => node.editable);
          if (field?.value === message) await this.run('fill', editor.ref(field), '', '--settle');
          if (field) await this.run('back', '--settle');
        } catch {
          this.leaveOpen = true;
        }
      }
      throw error;
    } finally {
      this.checkpoint = checkpoint;
    }
  }

  async verifyReply(id, message) {
    const notice = await this.openReplyNotice(id, 'row');
    if (!notice) return false;
    await this.run('wait', 'text', '条评论', '8000');
    await this.run('wait', 'stable', '700', '8000');
    let screen = await this.snapshot();
    let result = replyThreadState(screen, notice, message);
    for (let attempt = 0; attempt < 2 && result.expand; attempt++) {
      const selector = screen.nodes.filter(exact(result.expandLabel)).length === 1
        ? `label=${JSON.stringify(result.expandLabel)}` : screen.ref(result.expand);
      try {
        await this.run('press', selector, '--settle');
      } catch (error) {
        if (!targetStillMoving(error) || attempt > 0) throw error;
        await delay(350);
      }
      await this.run('wait', 'stable', '700', '8000');
      screen = await this.snapshot();
      result = replyThreadState(screen, notice, message);
    }
    return result.confirmed;
  }

  async backTo(source) {
    let screen = await this.snapshot();
    for (let i = 0; i < 4; i++) {
      if (showsSource(screen, source)) return;
      await this.run('back', '--settle');
      screen = await this.snapshot();
    }
    throw new Error('无法返回帖子列表');
  }

  async draftBox() {
    let screen = await this.home();
    await this.press(screen, screen.one(isTab('我'), '个人主页'));
    screen = await this.snapshot();
    if (!screen.nodes.some(exact('已选定笔记'))) {
      const notes = screen.one((node) => node.kind === 'group' && exact('笔记')(node), '个人主页笔记');
      await this.press(screen, notes);
      screen = await this.snapshot();
    }
    let entry = screen.nodes.find((node) => cardCount.test(label(node)));
    if (!entry) {
      await this.run('scroll', 'top', '--settle');
      screen = await this.snapshot();
      entry = screen.nodes.find((node) => cardCount.test(label(node)));
      if (!entry) {
        if (screen.truncated || !screen.nodes.some(exact('已选定笔记'))) throw new Error('无法确认草稿箱是否为空');
        return null;
      }
    }
    const count = Number(cardCount.exec(label(entry))[1]);
    if (!count) return null;
    await this.press(screen, entry);
    await this.run('wait', 'label="本地草稿"', '8000');
    return count;
  }

  async verifyNewDraft(title, previousCount) {
    const count = await this.draftBox();
    if (count !== previousCount + 1) return false;
    // A newly saved draft shows 刚刚 instead of a sortable timestamp.
    const screen = await this.snapshot();
    const list = screen.one(node => node.kind === 'list' && node.hittable, '本地草稿列表');
    return screen.children(list).some(row => row.kind === 'group' && row.hittable
      && screen.descendants(row).some(node => isText(node) && label(node) === title));
  }

  async oldestDraft(now) {
    const count = await this.draftBox();
    if (!count) return null;
    let screen;
    const found = new Map();
    for (let i = 0; i < 100; i++) {
      screen = await this.snapshot();
      const rows = draftRows(screen, now);
      if (new Set(rows.map((row) => row.key)).size !== rows.length) throw new Error('草稿标题和时间重复');
      for (const row of rows) found.set(row.key, row);
      if (found.size >= count || !(await this.scroll())) break;
    }
    if (found.size !== count) throw new Error(`只能确认 ${found.size}/${count} 条草稿`);
    const ordered = [...found.values()].sort((a, b) => a.time - b.time);
    const oldest = ordered[0];
    if (ordered[1]?.time === oldest.time) throw new Error('两条最老草稿的时间相同');
    if (!draftRows(screen, now).some((row) => row.key === oldest.key)) {
      if (!oldest.title) throw new Error('最老草稿无标题，无法重新定位');
      await this.run('scroll', 'top', '--settle');
      screen = await this.snapshot();
      const target = draftRows(screen, now).find((row) => row.key === oldest.key);
      if (!target) {
        await this.run('scroll', 'down', '--until', `label=${JSON.stringify(oldest.title)}`, '--max-passes', '100', '--settle');
        screen = await this.snapshot();
      }
    }
    const row = draftRows(screen, now).find((candidate) => candidate.key === oldest.key);
    if (!row) throw new Error('无法重新定位最老草稿');
    return { row, screen };
  }

  async publish(draft, commit) {
    // Android may take the draft out of the box while the editor owns it.
    this.leaveOpen = true;
    await this.press(draft.screen, draft.row.node);
    const screen = await this.snapshot();
    if (draft.row.title && !screen.nodes.some((node) =>
      node.editable && (label(node) === draft.row.title || node.value === draft.row.title))) {
      throw new Error('编辑页与草稿箱标题不匹配');
    }
    const button = screen.one((node) => node.kind === 'button' && exact('发布笔记')(node), '发布笔记');
    await commit(async () => {
      const result = await this.run('press', screen.ref(button), '--settle', '--settle-quiet', '100');
      const confirmed = result.settle?.diff?.lines?.some((line) => line.kind === 'added' && /"[^"]*发布成功/u.test(line.text));
      if (!confirmed) await this.run('wait', 'text', '发布成功', '25000');
      this.leaveOpen = false;
    });
  }
}
