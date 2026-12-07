import { generateComment } from './comment-agent.mjs';
import { clock, latestPublish, topic } from './rules.mjs';
import { App } from './app.mjs';

const QUOTA = 10;
const SEARCH_TOPICS = [['兔子', 'rabbit'], ['鸭子', 'duck']];
export class YieldForPublish extends Error {}

export async function withApp(options, work) {
  const app = new App(options);
  let failed = false;
  try {
    if (options.resume) await app.resume();
    else await app.open();
    return await work(app);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    app.checkpoint = () => {};
    try {
      await app.close();
    } catch (error) {
      if (!failed) throw error;
      console.error(error.message);
    }
  }
}

export async function publish(app, state, id, now, apply) {
  const pending = state.pendingPublish();
  if (apply && pending) throw new Error(`发布 ${pending.id} 结果待确认，请先检查手机并运行 resolve-publish`);
  if (apply && state.attempted('publish', id)) return { slot: id, status: 'already-handled' };
  const draft = await app.oldestDraft(now);
  if (!draft) return { slot: id, status: 'empty' };
  const { title, date } = draft.row;
  if (!apply) return { slot: id, status: 'preview', title, date };
  await app.publish(draft, (send) =>
    state.commit({ kind: 'publish', id, day: id, job: 'drafts', detail: title }, send));
  return { slot: id, status: 'published', title, date };
}

export async function act(app, state, kind, detail, post, { day, job, animal, message }) {
  const previous = state.action(kind, detail.id);
  if (previous) {
    if (kind !== 'comment' || previous.status !== 'pending') return false;
    if (!(await app.verifyComment(post, previous.detail))) throw new Error('评论仍待确认');
    state.confirm(kind, detail.id);
    return true;
  }
  state.remember({ ...post, id: detail.id });
  const commit = async (send) => {
    // Record the in-flight tap before yielding the device to another job.
    app.checkpoint();
    const checkpoint = app.checkpoint;
    app.checkpoint = () => {};
    try {
      const action = { kind, id: detail.id, day, job, topic: animal, detail: message ?? post.title };
      if (kind === 'like') {
        state.recordPending(action);
        try {
          await send();
        } catch (error) {
          if (error.dispatched === 'no') state.discardPending(kind, detail.id);
          throw error;
        }
      } else {
        await state.commit(action, send);
      }
    } finally {
      app.checkpoint = checkpoint;
    }
  };
  return kind === 'like' ? app.sendLike(detail, commit, post) : app.sendComment(detail, post, message, commit);
}

export async function likePosts(app, state, targets, day) {
  const results = [];
  for (const [index, target] of targets.entries()) {
    const result = { id: target.id, status: 'not-found', actionId: target.id };
    results.push(result);
    const post = await app.locatePost(target);
    if (!post) continue;
    const detail = await app.detail(post);
    if (!detail) continue;
    if (!detail.unsupported) {
      result.actionId = detail.id;
      result.status = detail.toggle ? 'skipped' : 'unavailable';
      try {
        await act(app, state, 'like', detail, post, { day, job: 'manual' });
      } catch (error) {
        result.error = error.message;
      }
    } else {
      result.status = 'unavailable';
    }
    if (index + 1 < targets.length) await app.backTo(post.source);
  }
  const verified = await app.verifyLikes(targets);
  const actions = results.map(({ actionId, ...result }) => {
    const pending = state.action('like', actionId)?.status === 'pending';
    if (verified.has(result.id)) {
      if (pending) state.confirm('like', actionId);
      return { id: result.id, action: 'like', status: pending ? 'done' : 'already-liked' };
    }
    return { ...result, action: 'like', status: pending ? 'pending' : result.status };
  });
  return { requested: targets.length, confirmed: verified.size, actions };
}

async function pass(app, state, { day, job, kind, source, quotaTopic, limit, pages, draftComment }) {
  const visited = new Set();
  const home = source === 'home';
  const atLimit = () => state.count(day, job, kind, quotaTopic).total >= limit;
  scan: while (!atLimit()) {
    for await (const posts of app.pages(source, pages)) {
      for (const post of posts) {
        if (atLimit()) return;
        if (visited.has(post.id)) continue;
        visited.add(post.id);
        const cardTopic = topic(post.title);
        if (home && !cardTopic) continue;
        if (!home && !(post.likes >= 101)) continue;
        if (cardTopic === 'cat' && state.catCount(day) >= 2) continue;
        const detail = await app.detail(post);
        if (!detail) continue;
        if (!detail.unsupported && !state.usedToday(day, detail.id)) {
          const animal = topic(detail.text);
          const popular = home || (app.likeCount(detail) ?? post.likes) >= 101;
          const allowed = home ? animal && (animal !== 'cat' || state.catCount(day) < 2) : animal === quotaTopic;
          const message = kind === 'comment' && popular && allowed
            ? await draftComment(detail.text, state.commentTexts(day)) : undefined;
          if (popular && allowed && (kind === 'like' || message)) {
            const done = await act(app, state, kind, detail, post, {
              day, job, animal, message,
            });
            // Verification leaves the app on the profile, so rebuild the source listing.
            if (kind === 'comment' && done) continue scan;
          }
        }
        await app.backTo(source);
      }
    }
    return;
  }
}

export async function engage(app, state, day, job, draftComment = generateComment) {
  let phase = state.phase(day, job) ?? state.phase(day, job, 'like');
  const searching = job === 'search';
  const sources = searching ? SEARCH_TOPICS : [['home', null]];
  for (const kind of ['like', 'comment']) {
    if (phase !== kind) continue;
    if (kind === 'comment') {
      for (const pending of state.pendingActions(day, job, 'comment')) {
        if (pending.title && await app.verifyComment(pending, pending.detail)) state.confirm('comment', pending.id);
      }
    }
    for (const [source, quotaTopic] of sources) {
      await pass(app, state, {
        day, job, kind, source, quotaTopic, limit: searching ? 5 : QUOTA,
        pages: searching ? 12 : 30, draftComment,
      });
    }
    if (kind === 'like') {
      const pending = state.pendingActions(day, job, 'like');
      const verified = await app.verifyLikes(pending.filter((post) => post.title && post.author));
      for (const id of verified) state.confirm('like', id);
      if (!state.count(day, job, 'like').pending) phase = state.phase(day, job, 'comment');
    } else if (!state.count(day, job, 'comment').pending) phase = state.phase(day, job, 'done');
  }
  const summary = (animal) => ({
    like: state.count(day, job, 'like', animal), comment: state.count(day, job, 'comment', animal),
  });
  const result = { job, day, ...summary() };
  if (searching) result.keywords = Object.fromEntries(SEARCH_TOPICS.map(([word, animal]) => [word, summary(animal)]));
  return result;
}

export function dueEngagement(state, day, time) {
  return [
    { start: '12:00:00', end: '12:10:00', resumeUntil: '13:00:00', job: 'search' },
    { start: '18:00:00', end: '18:10:00', resumeUntil: '19:00:00', job: 'home' },
  ].find(({ start, end, resumeUntil, job }) => {
    const phase = state.phase(day, job);
    return phase !== 'done' && time >= start && time < (phase ? resumeUntil : end);
  });
}

export async function tick(state, options, now = new Date()) {
  const { day, time } = clock(now);
  const since = state.setting('schedule_started', day);
  const slot = latestPublish(now);
  const output = [];
  if (slot >= since && state.phase(slot, 'drafts') !== 'done') {
    try {
      output.push(await withApp(options, (app) => publish(app, state, slot, now, true)));
      state.phase(slot, 'drafts', 'done');
    } catch (error) {
      // Dial or App errors before the tap leave the latest slot eligible for retry.
      output.push({ job: 'drafts', slot, error: error.message });
    }
  }
  const due = dueEngagement(state, day, time);
  if (!due) return output;
  if (state.pendingPublish()?.day === day && state.phase(day, 'drafts') !== 'done') return output;
  try {
    const checkpoint = () => {
      const current = clock();
      if (due.job === 'home' && time < '18:09:30' && current.time >= '18:09:30'
          && state.phase(day, 'drafts') !== 'done') throw new YieldForPublish();
      if (current.day !== day || current.time >= due.resumeUntil) throw new YieldForPublish();
    };
    if (due.job === 'home' && time >= '18:09:30' && time < '18:10:00') return output;
    output.push(await withApp({ ...options, checkpoint }, (app) => engage(app, state, day, due.job)));
  } catch (error) {
    output.push(error instanceof YieldForPublish
      ? { job: due.job, status: 'paused' }
      : { job: due.job, error: error.message });
  }
  return output;
}
