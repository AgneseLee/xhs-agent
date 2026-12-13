import { generateComment } from './comment-agent.mjs';
import { clock, scheduledSlot } from './rules.mjs';
import { App, targetStillMoving } from './app.mjs';

// Preserve the SQLite history for the three original jobs.
const jobName = (id) => ({ 1: 'search', 2: 'home', 3: 'drafts' })[id] ?? String(id);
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

export async function publish(app, state, id, now, apply, job = 'drafts') {
  const pending = state.pendingPublish();
  if (apply && pending) throw new Error(`发布 ${pending.id} 结果待确认，请先检查手机并运行 resolve-publish`);
  if (apply && state.attempted('publish', id)) return { slot: id, status: 'already-handled' };
  const draft = await app.oldestDraft(now);
  if (!draft) return { slot: id, status: 'empty' };
  const { title, date } = draft.row;
  if (!apply) return { slot: id, status: 'preview', title, date };
  await app.publish(draft, (send) =>
    state.commit({ kind: 'publish', id, day: id, job, detail: title }, send));
  return { slot: id, status: 'published', title, date };
}

export async function act(app, state, kind, detail, post, { day, job, message }) {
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
      const action = { kind, id: detail.id, day, job, detail: message ?? post.title };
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

async function runEngagementPost(app, state, day, job, selected, maxPages, detail) {
  const { id, card, title, author, source, actions, message } = selected;
  const post = { id: card, title, author, source };
  const hasProgress = () => actions.some((kind) => {
    const action = state.action(kind, id);
    return action?.day === day && action.job === job;
  });

  for (const kind of actions) {
    const previous = state.action(kind, id);
    if (previous?.day === day && previous.job === job) {
      if (previous.status === 'done') continue;
      const verified = kind === 'like'
        ? (await app.verifyLikes([{ ...post, id }])).has(id)
        : await app.verifyComment({ ...post, id }, previous.detail);
      if (!verified) throw new Error(`帖子 ${id} 的${kind === 'like' ? '点赞' : '评论'}仍待确认`);
      state.confirm(kind, id);
      detail = undefined;
      continue;
    }

    if (!detail && !previous) {
      const located = await app.locatePost(post, maxPages);
      if (located) detail = await app.detail(located);
    }
    if (previous || detail?.id !== id || detail.unsupported
      || !await act(app, state, kind, detail, post, { day, job, message })) {
      if (hasProgress()) throw new Error(`无法继续处理已选帖子 ${id}`);
      state.discardEngagementPost(day, job, id);
      return false;
    }
    if (kind === 'like') {
      if (!await app.verifyLike(detail, post)) throw new Error(`帖子 ${id} 的点赞待确认`);
      state.confirm(kind, id);
    } else {
      detail = undefined;
    }
  }
  state.completeEngagementPost(day, job, id);
  return true;
}

async function runEngagement(app, state, day, job, task, draftComment) {
  const source = task.type === 'search' ? task.keyword : 'home';
  const visited = new Set();
  const atLimit = () => state.engagementPostCounts(day, job).done >= task.postCount;
  const selected = state.activeEngagementPost(day, job);
  if (selected) {
    visited.add(selected.card);
    await runEngagementPost(app, state, day, job, selected, task.maxPages);
  }
  const needsLike = task.actions.includes('like');
  const needsComment = task.actions.includes('comment');

  scan: while (!atLimit()) {
    for await (const posts of app.pages(source, task.maxPages)) {
      for (const post of posts) {
        if (atLimit()) return;
        if (visited.has(post.id) || state.usedToday(day, post.id)) continue;
        visited.add(post.id);
        if (task.minLikes && !(post.likes >= task.minLikes)) continue;
        let detail;
        try {
          detail = await app.detail(post);
        } catch (error) {
          if (!targetStillMoving(error)) throw error;
          console.error(`任务 ${job}：帖子入口未稳定，跳过 ${post.id}`);
          continue;
        }
        if (!detail) continue;
        const eligible = !detail.unsupported && !state.usedToday(day, detail.id)
          && !task.actions.some((kind) => state.action(kind, detail.id))
          && (!task.minLikes || (app.likeCount(detail) ?? post.likes) >= task.minLikes)
          && (!needsLike || app.canLike(detail)) && (!needsComment || app.canComment(detail));
        if (eligible) {
          const message = needsComment ? await draftComment(detail.text, state.commentTexts(day)) : undefined;
          if (!needsComment || message) {
            state.selectEngagementPost(day, job, post, detail.id, task.actions, message);
            const selected = { ...post, card: post.id, id: detail.id, actions: task.actions, message };
            const complete = await runEngagementPost(app, state, day, job, selected, task.maxPages, detail);
            if (atLimit()) return;
            // Comment verification leaves the source listing.
            if (complete && needsComment) continue scan;
          }
        }
        await app.backTo(source);
      }
    }
    return;
  }
}

function engagementProgress(state, day, task) {
  const job = jobName(task.id);
  return {
    posts: { ...state.engagementPostCounts(day, job), target: task.postCount },
    like: state.count(day, job, 'like'),
    comment: state.count(day, job, 'comment'),
  };
}

export async function engage(app, state, day, task, draftComment = generateComment) {
  const job = jobName(task.id);
  if (state.phase(day, job) !== 'done') {
    state.phase(day, job, 'engage');
    await runEngagement(app, state, day, job, task, draftComment);
    state.phase(day, job, 'done');
  }
  return { id: task.id, desc: task.desc, job, day, ...engagementProgress(state, day, task) };
}

function engagementWindow(state, task, now, since) {
  const { day, start } = scheduledSlot(now, task.starttime);
  const phase = state.phase(day, jobName(task.id));
  const window = phase ? task.runWindowMinutes : task.startWindowMinutes;
  const due = day >= since && phase !== 'done' && now < start + window * 60_000;
  return { day, phase, due, deadline: start + task.runWindowMinutes * 60_000 };
}

export function dueEngagement(state, schedule, now, since = '') {
  for (const task of schedule) {
    if (task.type === 'publish') continue;
    const { day, due, deadline } = engagementWindow(state, task, now, since);
    if (due) return { task, day, deadline };
  }
}

export function scheduleStatus(state, config, now = new Date()) {
  const { day, time } = clock(now);
  const since = state.setting('schedule_started') ?? day;
  const pending = state.pendingPublish();
  const tasks = config.schedule.map((task) => {
    const job = jobName(task.id);
    if (task.type === 'publish') {
      const slot = scheduledSlot(now, task.starttime);
      const due = slot.day >= since && state.phase(slot.day, job) !== 'done'
        && state.action('publish', slot.day)?.status !== 'done';
      const runDay = pending?.day ?? (due ? slot.day : day);
      const phase = state.phase(runDay, job) ?? null;
      const actionStatus = state.action('publish', runDay)?.status ?? null;
      let status = 'upcoming';
      if (pending) status = 'pending-confirmation';
      else if (phase === 'done' || actionStatus === 'done') status = 'done';
      else if (due) status = 'due';
      return { ...task, day: runDay, status, phase, actionStatus };
    }

    const window = engagementWindow(state, task, now, since);
    const runDay = window.due ? window.day : day;
    const phase = state.phase(runDay, job) ?? null;
    let status = 'upcoming';
    if (phase === 'done') status = 'done';
    else if (window.due) status = phase ? 'resumable' : 'due';
    else if (window.day === day) status = phase ? 'expired' : 'missed';
    return { ...task, day: runDay, status, phase, progress: engagementProgress(state, runDay, task) };
  });
  return {
    checkedAt: `${day} ${time}`,
    timeZone: 'Asia/Shanghai',
    checkIntervalSeconds: config.checkIntervalSeconds,
    pendingPublish: pending ? { day: pending.day, title: pending.detail } : null,
    tasks,
  };
}

export async function tick(state, options, config, now = new Date()) {
  const { day } = clock(now);
  const since = state.setting('schedule_started', day);
  const publication = config.schedule.find((task) => task.type === 'publish');
  const output = [];
  let pauseAt = Infinity;
  if (publication) {
    const slot = scheduledSlot(now, publication.starttime);
    const job = jobName(publication.id);
    const { id, desc } = publication;
    if (slot.day >= since && state.phase(slot.day, job) !== 'done') {
      try {
        const result = await withApp(options, (app) => publish(app, state, slot.day, now, true, job));
        output.push({ id, desc, ...result });
        state.phase(slot.day, job, 'done');
      } catch (error) {
        output.push({ id, desc, job, slot: slot.day, error: error.message });
      }
    }
    if (state.pendingPublish()?.day === day && state.phase(day, job) !== 'done') return output;
    const nextPublicationAt = slot.start + 86_400_000;
    const nextDay = clock(new Date(nextPublicationAt)).day;
    if (publication.yieldBeforeSeconds && state.phase(nextDay, job) !== 'done') {
      pauseAt = nextPublicationAt - publication.yieldBeforeSeconds * 1_000;
    }
  }
  const due = dueEngagement(state, config.schedule, now, since);
  if (!due || now >= pauseAt) return output;
  const { id, desc } = due.task;
  try {
    const checkpoint = () => {
      const current = Date.now();
      if (current >= pauseAt || current >= due.deadline) throw new YieldForPublish();
    };
    output.push(await withApp({ ...options, checkpoint }, (app) => engage(app, state, due.day, due.task)));
  } catch (error) {
    const job = jobName(id);
    output.push(error instanceof YieldForPublish
      ? { id, desc, job, status: 'paused' }
      : { id, desc, job, error: error.message });
  }
  return output;
}
