import { generateComment } from './comment-agent.mjs';
import { hasReplyHistoryLink, inboxPageLimit, replyNotices } from './reply-inbox.mjs';

async function collectReplies(app, state, day) {
  const savedAnchor = state.setting('reply_inbox_anchor');
  const previous = savedAnchor === undefined ? null : JSON.parse(savedAnchor);
  let unreadCount = 0;
  let screen = await app.replyInbox((count) => {
    if (previous !== null) return;
    // Opening the inbox may clear its badge before we can save the visible rows.
    unreadCount = Math.max(count, Number(state.setting('reply_first_unread_count', String(count))));
  });
  let anchor;
  const seen = new Map();
  const ambiguous = new Set();
  let reachedBoundary = false;
  for (let page = 0; page < inboxPageLimit; page++) {
    const rows = replyNotices(screen);
    anchor ??= rows.map((row) => row.id);
    const onPage = new Set();
    for (const row of rows) {
      if (previous?.includes(row.id)) {
        reachedBoundary = true;
        break;
      }
      if (onPage.has(row.id)) ambiguous.add(row.id);
      onPage.add(row.id);
      if (!seen.has(row.id)) seen.set(row.id, row);
    }
    // The archive link ends the recent inbox even when its old anchor was moved into history.
    if (reachedBoundary || (previous === null ? seen.size >= unreadCount : hasReplyHistoryLink(screen))) {
      reachedBoundary = true;
      break;
    }
    if (!await app.scroll()) {
      reachedBoundary = previous?.length === 0 || (previous === null && seen.size >= unreadCount);
      break;
    }
    screen = await app.snapshot();
  }
  if (!reachedBoundary) throw new Error('无法确认新评论与历史通知的分界');
  const rows = [...seen.values()];
  const unread = rows.some((row) => row.unread);
  const candidates = previous === null ? rows.filter((row, index) => unread ? row.unread : index < unreadCount) : rows;
  const eligible = candidates.filter((row) => row.reply && row.body && !ambiguous.has(row.id));
  state.saveReplyNotices(anchor, eligible.reverse(), day);
}

export async function replyToInbox(app, state, day, draftReply = generateComment) {
  const result = { job: 'replies', sent: 0, skipped: 0, errors: [] };
  try {
    await collectReplies(app, state, day);
  } catch (error) {
    app.checkpoint();
    result.errors.push(error.message);
  }
  for (const entry of state.replyWork()) {
    app.checkpoint();
    const { id, topic, detail, status } = entry;
    try {
      if (status === 'pending') {
        if (await app.verifyReply(id, detail)) {
          state.confirm('reply', id);
          result.sent++;
        }
        continue;
      }
      const { body, context } = JSON.parse(topic);
      const message = detail ?? await draftReply(body, undefined, { replyTo: context });
      if (!message) {
        state.setReplyStatus(id, 'skipped');
        result.skipped++;
        continue;
      }
      await app.sendReply(id, message, async (send) => {
        app.checkpoint();
        state.setReplyStatus(id, 'pending', message);
        try {
          await send();
        } catch (error) {
          if (error.dispatched === 'no') state.setReplyStatus(id, 'queued', message);
          throw error;
        }
      });
      if (await app.verifyReply(id, message)) {
        state.confirm('reply', id);
        result.sent++;
      }
    } catch (error) {
      app.checkpoint();
      result.errors.push(error.message);
      if (app.leaveOpen) break;
    }
  }
  return result;
}
