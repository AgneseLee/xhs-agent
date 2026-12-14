import { createHash } from 'node:crypto';

export const inboxTitle = '收到的评论和@';
export const inboxPageLimit = 30;
const text = (node) => node?.label?.trim() ?? '';
const textNode = (node) => node.kind === 'text' && text(node);
const noticeType = /^(?:回复了你的评论|评论了你的(?:笔记|视频)|回复了你|.*[@＠]了你)$/u;
const noticeTime = /^(?:刚刚|\d+\s*(?:秒|分钟|小时|天|周|个月|年)前|今天|昨天|前天|(?:\d{4}[-/.年])?\d{1,2}[-/.月]\d{1,2}日?)(?:\s+\d{1,2}:\d{2})?$/u;
const threadText = (value) => value.replace(/(?:\[表情\]\s*)+$/u, '').trim();
const sameThreadText = (first, second) =>
  threadText(first).replace(/\s+/gu, '') === threadText(second).replace(/\s+/gu, '');
const replyText = /^回复\s*[@＠]?\s*(.+?)\s*[:：]\s*([\s\S]+)$/u;

export function unreadReplyCount(screen, tile) {
  for (const node of [tile, ...screen.descendants(tile)]) {
    const count = /^(\d+)(?:条(?:未读)?)?$/u.exec(text(node))
      ?? /(?:^|[，,\s])(\d+)\s*条未读(?:$|[，,\s])/u.exec(text(node))
      ?? /(?:^|[，,\s])未读\s*(\d+)\s*条?(?:$|[，,\s])/u.exec(text(node));
    if (count) return Number(count[1]);
  }
  return 0;
}

export function hasReplyHistoryLink(screen) {
  return screen.nodes.some((node) => {
    if (node.kind !== 'text' || !node.hittable || text(node) !== '查看历史消息') return false;
    const footer = screen.parent(node);
    return footer?.kind === 'group' && screen.parent(footer)?.kind === 'list';
  });
}

export function replyNotices(screen) {
  if (!screen.nodes.some((node) => text(node) === inboxTitle) || screen.truncated) {
    throw new Error('无法读取完整的评论和@界面');
  }
  const contents = screen.nodes.filter((node) => node.kind === 'list').flatMap((node) => screen.descendants(node));
  const empty = screen.nodes.some((node) => /^(?:暂无|还没有|没有).*(?:评论|消息|@)/u.test(text(node))
    && !contents.includes(node));
  if (empty) return [];
  const inbox = screen.one((node) => node.kind === 'list', '评论和@列表');
  const notices = screen.children(inbox).filter((node) => node.kind === 'group').flatMap((cell) => {
    const header = screen.descendants(cell).find((node) => textNode(node) && noticeType.test(text(node))
      && screen.children(screen.parent(node)).some((sibling) => noticeTime.test(text(sibling))));
    if (!header) return [];
    const metadata = screen.parent(header);
    const names = screen.children(metadata).find((node) => node.kind === 'group');
    const author = names && text(screen.children(names).find(textNode));
    const row = screen.parent(screen.parent(metadata));
    if (!author || !row) return [];
    const [body, context] = screen.children(row).filter(textNode).map(text);
    const controls = screen.children(row).filter((node) => node.kind === 'group');
    const reply = controls.flatMap((node) => screen.children(node)).find((node) =>
      node.hittable && screen.children(node).some((child) => text(child) === '回复'));
    const notice = { author, type: text(header), body: body ?? '', context: context ?? '' };
    // Android exposes recycled view references, but no comment ID in these rows.
    const id = createHash('sha256').update(JSON.stringify(notice)).digest('hex');
    const unread = [cell, ...screen.descendants(cell)].some((node) =>
      /^(?:未读|新消息|未读消息)$|[，,]\s*未读(?:$|[，,])/u.test(text(node)));
    return [{ ...notice, id, unread, row, reply }];
  });
  if (!notices.length) throw new Error('评论和@列表还未加载，或无法识别通知');
  return notices;
}

export function replyThreadState(screen, notice, message) {
  const pending = { confirmed: false };
  const list = screen.nodes.find((node) => node.kind === 'list' && screen.descendants(node)
    .some((child) => /^共\s*\d+\s*条评论$/u.test(text(child))));
  if (!list || screen.truncated) return pending;
  const rows = screen.children(list);
  const entries = rows.flatMap((row) => {
    const footer = screen.descendants(row).find((node) => /\s回复$/u.test(text(node)));
    const content = footer && screen.parent(screen.parent(footer));
    if (!content || !row.rect) return [];
    const children = screen.children(content);
    const header = children.find((node) => node.kind === 'group');
    const author = header && text(screen.children(header).find(textNode));
    const bodyLabel = text(children.find(textNode));
    const body = threadText(replyText.exec(bodyLabel)?.[2] ?? bodyLabel);
    const labels = screen.descendants(content).filter(textNode).map(text);
    const authorBadge = Boolean(header && screen.descendants(header).some((node) => text(node) === '作者'));
    return author && body ? [{ author, authorBadge, body, labels, row }] : [];
  });
  const targets = entries.filter((entry) => entry.author === notice.author && sameThreadText(entry.body, notice.body));
  if (targets.length !== 1) return pending;
  const [target] = targets;
  const targetIndex = entries.indexOf(target);
  const root = entries.slice(0, targetIndex).findLast((entry) => entry.row.rect.x < target.row.rect.x) ?? target;
  const context = entries.slice(entries.indexOf(root), targetIndex)
    .findLast((entry) => sameThreadText(entry.body, notice.context));
  if (notice.type === '回复了你的评论' && root !== target && !context) return pending;
  for (const entry of entries.slice(targetIndex + 1)) {
    if (entry.row.rect.x <= root.row.rect.x) break;
    if (entry.author === notice.author) continue;
    if (target === root && notice.type.startsWith('评论了你的') && entry.authorBadge
      && sameThreadText(entry.body, message)) return { confirmed: true };
    if (context && entry.author !== context.author) continue;
    if (entry.labels.some((label) => {
      const reply = replyText.exec(label);
      return reply?.[1] === notice.author && sameThreadText(reply[2], message);
    })) return { confirmed: true };
    const recipient = entry.labels.indexOf('回复');
    if (recipient >= 0 && entry.labels[recipient + 1]?.replace(/[:：]$/u, '') === notice.author
      && entry.labels.slice(recipient + 2).some((label) => sameThreadText(label, message))) return { confirmed: true };
  }
  for (const row of rows.slice(rows.indexOf(target.row) + 1)) {
    const control = screen.descendants(row).find((node) => /^展开\s*\d+\s*条回复$/u.test(text(node)));
    if (control) {
      const expand = control.hittable ? control : screen.parent(control);
      if (expand?.hittable && expand.ref) return { ...pending, expand, expandLabel: text(control) };
    }
    if (row.rect?.x === undefined || row.rect.x <= root.row.rect.x) break;
  }
  return pending;
}
