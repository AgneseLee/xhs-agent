import { assessEngagement } from './comment-agent.mjs';
import { replyToInbox } from './reply-job.mjs';
import { clock, scheduledSlot } from './rules.mjs';
import { isEngagementType, taskTimes } from './task-times.mjs';
import { App, PostInteractionError, targetStillMoving } from './app.mjs';

// Preserve the SQLite history for the three original jobs.
const jobName = (id) => ({ 1: 'search', 2: 'home', 3: 'drafts' })[id] ?? String(id);

function taskJobName(task, day, reset, slotTime = task.starttime) {
  const base = jobName(task.id);
  const name = slotTime === task.starttime ? base : `${base}@${slotTime}`;
  return reset?.day === day ? `reset:${reset.id}:${name}` : name;
}

const startsAfterReset = (slot, reset) => !reset || slot.start > reset.at;
const publicationId = (id, day, job) => job === jobName(id) ? day : job;
const publicationWindowMs = 60_000;
class PublicationExpired extends Error {}
export class YieldForPublish extends Error {}
export class TaskConflict extends Error {}
export class BatchAlreadyStarted extends TaskConflict {}
export class TaskDisabled extends TaskConflict {}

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

export async function readPost(app, state, post) {
  const detail = await app.detail(post);
  if (detail) state.logExecution('read', post, detail);
  return detail;
}

async function examinePost(app, state, post, detail, assessPost, {
  forEngagement = true, needsComment = false, used,
} = {}) {
  if (detail.unsupported || detail.promoted) return null;
  const comments = detail.commentCount;
  const likes = comments > 300 ? (app.likeCount(detail) ?? post.likes) : null;
  const checkPromotion = likes > 1_000 && !state.hasPopularPost(detail.id);
  if (!forEngagement && !checkPromotion) return null;

  const assessment = await assessPost(detail.text, { needsComment, used, checkPromotion });
  if (checkPromotion && assessment?.promotional === false) {
    try {
      const screenshot = await app.capturePostScreenshot(post, detail.id);
      const { title, author } = post;
      state.savePopularPost({ id: detail.id, title, author, text: detail.text, likes, comments, screenshot });
    } catch (error) {
      app.checkpoint();
      console.error(`保存热门帖子 ${detail.id} 失败（${error.message}）`);
    }
  }
  return assessment;
}

export async function* searchPosts(app, state, source, { pageLimit, minLikes }, assessPost = assessEngagement) {
  const visited = new Set();
  for await (const posts of app.pages(source, pageLimit)) {
    for (const post of posts) {
      if (visited.has(post.id) || (post.likes ?? -1) < minLikes) continue;
      visited.add(post.id);
      let detail;
      try {
        detail = await readPost(app, state, post);
      } catch (error) {
        if (!targetStillMoving(error)) throw error;
        continue;
      }
      if (!detail) continue;
      const assessment = await examinePost(app, state, post, detail, assessPost);
      await app.backTo(source);
      if (assessment?.eligible) yield post;
    }
  }
}

function checkPublicationDeadline(deadline) {
  if (Date.now() >= deadline) throw new PublicationExpired();
}

export async function publish(app, state, day, now, apply, job = 'drafts', id = day, deadline = Infinity) {
  checkPublicationDeadline(deadline);
  const pending = state.pendingPublish();
  if (apply && pending) throw new Error(`发布 ${pending.id} 结果待确认，请先检查手机并运行 resolve-publish`);
  if (apply && state.attempted('publish', id)) return { slot: day, status: 'already-handled' };
  const draft = await app.oldestDraft(now);
  checkPublicationDeadline(deadline);
  if (!draft) return { slot: day, status: 'empty' };
  const { title, date } = draft.row;
  if (!apply) return { slot: day, status: 'preview', title, date };
  await app.publish(draft, (send) => {
    checkPublicationDeadline(deadline);
    return state.commit({ kind: 'publish', id, day, job, detail: title }, send);
  });
  return { slot: day, status: 'published', title, date };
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
      state.logExecution(kind, post, detail, kind === 'comment' ? message : null);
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
    const detail = await readPost(app, state, post);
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

async function runEngagementPost(app, state, day, job, selected, maxPages, assessPost, detail) {
  const { id, card, title, author, source, actions, message } = selected;
  const post = { id: card, title, author, source };
  // Fresh selections already passed the filter. On resume, check before the first new action.
  let needsScreening = !detail;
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
      if (!verified) throw new PostInteractionError(`${kind === 'like' ? '点赞' : '评论'}仍待确认`);
      state.confirm(kind, id);
      detail = undefined;
      continue;
    }

    if (!detail && !previous) {
      const located = await app.locatePost(post, maxPages);
      if (located) detail = await readPost(app, state, located);
    }
    const ready = !previous && detail?.id === id && !detail.unsupported;
    if (ready && needsScreening) {
      const assessment = await examinePost(app, state, post, detail, assessPost);
      if (!assessment?.eligible) {
        state.discardEngagementPost(day, job, id);
        return 'skipped';
      }
      needsScreening = false;
    }
    if (!ready || !await act(app, state, kind, detail, post, { day, job, message })) {
      if (hasProgress()) throw new PostInteractionError('无法继续处理已选帖子');
      state.discardEngagementPost(day, job, id);
      return 'unavailable';
    }
    if (kind === 'like') {
      if (!await app.verifyLike(detail, post)) throw new PostInteractionError('点赞待确认');
      state.confirm(kind, id);
    } else {
      detail = undefined;
    }
  }
  state.completeEngagementPost(day, job, id);
  return 'done';
}

async function tryEngagementPost(app, state, day, job, selected, maxPages, assessPost, detail) {
  try {
    return await runEngagementPost(app, state, day, job, selected, maxPages, assessPost, detail);
  } catch (error) {
    if (!(error instanceof PostInteractionError) && !targetStillMoving(error)) throw error;
    state.discardEngagementPost(day, job, selected.id);
    console.error(`任务 ${job}：跳过异常帖子 ${selected.id}（${error.message}）`);
    return 'skipped';
  }
}

async function runEngagement(app, state, day, job, task, assessPost) {
  const source = task.type === 'search' ? task.keyword : 'home';
  const visited = new Set();
  const atLimit = () => state.engagementPostCounts(day, job).done >= task.postCount;
  const selected = state.activeEngagementPost(day, job);
  if (selected) {
    visited.add(selected.card);
    await tryEngagementPost(app, state, day, job, selected, task.maxPages, assessPost);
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
          detail = await readPost(app, state, post);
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
        const assessment = await examinePost(app, state, post, detail, assessPost, {
          forEngagement: eligible,
          needsComment: eligible && needsComment,
          used: eligible && needsComment ? state.commentTexts(day) : undefined,
        });
        if (eligible && assessment?.eligible) {
          const { comment: message } = assessment;
          state.selectEngagementPost(day, job, post, detail.id, task.actions, message);
          const selected = { ...post, card: post.id, id: detail.id, actions: task.actions, message };
          const result = await tryEngagementPost(app, state, day, job, selected, task.maxPages, assessPost, detail);
          if (atLimit()) return;
          // Verification may leave the listing open on the profile instead.
          if (result === 'skipped' || (result === 'done' && needsComment)) continue scan;
        }
        await app.backTo(source);
      }
    }
    return;
  }
}

function engagementProgress(state, day, task, job) {
  return {
    posts: { ...state.engagementPostCounts(day, job), target: task.postCount },
    like: state.count(day, job, 'like'),
    comment: state.count(day, job, 'comment'),
  };
}

async function engageJob(app, state, day, task, job, assessPost = assessEngagement) {
  if (state.phase(day, job) !== 'done') {
    state.phase(day, job, 'engage');
    await runEngagement(app, state, day, job, task, assessPost);
    state.phase(day, job, 'done');
  }
  return { id: task.id, desc: task.desc, job, day, ...engagementProgress(state, day, task, job) };
}

export function engage(app, state, day, task, assessPost) {
  return engageJob(app, state, day, task, taskJobName(task, day, state.latestTaskReset()), assessPost);
}

function engagementWindow(state, task, slotTime, now, since, reset) {
  const slot = scheduledSlot(now, slotTime);
  const { day, start } = slot;
  const job = taskJobName(task, day, reset, slotTime);
  const phase = state.phase(day, job);
  const window = phase ? task.runWindowMinutes : task.startWindowMinutes;
  const due = task.enabled !== false && day >= since && startsAfterReset(slot, reset)
    && phase !== 'done' && now < start + window * 60_000;
  return { day, start, job, due, deadline: start + task.runWindowMinutes * 60_000 };
}

export function dueEngagement(state, schedule, now, since = '', reset = state.latestTaskReset()) {
  for (const task of schedule) {
    if (!isEngagementType(task.type)) continue;
    let earliest;
    for (const time of taskTimes(task)) {
      const window = engagementWindow(state, task, time, now, since, reset);
      if (window.due && (!earliest || window.start < earliest.start)) earliest = window;
    }
    if (earliest) {
      const { day, job, deadline } = earliest;
      return { task, day, job, deadline };
    }
  }
}

function publicationEligible(state, task, slot, since, reset) {
  const { day } = slot;
  if (task.enabled === false || day < since || !startsAfterReset(slot, reset)
    || state.phase(day, taskJobName(task, day, reset)) === 'done') {
    return false;
  }
  // Extra drafts after a successful publication require a manual run.
  return reset?.day !== day || !state.publishedOn(day);
}

function replyDue(task, now, lastCheck, reset) {
  return lastCheck === undefined || (reset && lastCheck < reset.at)
    || now.getTime() - lastCheck >= task.intervalMinutes * 60_000;
}

function engagementStatus(state, task, slotTime, { now, day, since, reset }) {
  const window = engagementWindow(state, task, slotTime, now, since, reset);
  const runDay = window.due ? window.day : day;
  const job = taskJobName(task, runDay, reset, slotTime);
  const manual = state.latestManualRun(runDay, job);
  const phase = manual?.phase ?? state.phase(runDay, job) ?? null;
  let status = reset?.day === runDay ? 'pending' : 'upcoming';
  if (task.enabled === false) status = 'disabled';
  else if (phase === 'done') status = 'done';
  else if (manual) status = 'resumable';
  else if (window.due) status = phase ? 'resumable' : 'due';
  else if (window.day === day && startsAfterReset(window, reset)) status = phase ? 'expired' : 'missed';
  else if (reset?.day === runDay && phase) status = 'resumable';
  return { slotTime, day: runDay, status, phase, manualRun: manual?.name,
    progress: engagementProgress(state, runDay, task, manual?.name ?? job) };
}

export function scheduleStatus(state, config, now = new Date()) {
  const { day, time } = clock(now);
  const since = state.setting('schedule_started') ?? day;
  const reset = state.latestTaskReset();
  const pending = state.pendingPublish();
  const tasks = config.schedule.map((task) => {
    if (task.type === 'reply') {
      const lastCheck = state.lastReplyCheck();
      const checked = lastCheck === undefined ? undefined : clock(new Date(lastCheck));
      let status = 'waiting';
      if (task.enabled === false) status = 'disabled';
      else if (pending) status = 'pending-confirmation';
      else if (replyDue(task, now, lastCheck, reset)) status = 'due';
      return { ...task, day, status, progress: {
        lastCheckedAt: checked ? `${checked.day} ${checked.time}` : null, pending: state.pendingReplyCount(),
      } };
    }
    if (task.type === 'publish') {
      const slot = scheduledSlot(now, task.starttime);
      const expired = slot.day === day && now >= slot.start + publicationWindowMs;
      const due = slot.day === day && !expired && publicationEligible(state, task, slot, since, reset);
      const runDay = pending?.day ?? day;
      const job = taskJobName(task, runDay, reset);
      const manual = state.latestManualRun(runDay, job);
      const phase = manual?.phase ?? state.phase(runDay, job) ?? null;
      const actionId = pending?.id ?? publicationId(task.id, runDay, manual?.name ?? job);
      const actionStatus = state.action('publish', actionId)?.status ?? null;
      let status = reset?.day === runDay ? 'pending' : 'upcoming';
      if (pending) status = 'pending-confirmation';
      else if (task.enabled === false) status = 'disabled';
      else if (phase === 'done' || actionStatus === 'done') status = 'done';
      else if (manual) status = 'resumable';
      else if (expired && startsAfterReset(slot, reset)) status = phase ? 'expired' : 'missed';
      else if (reset?.day === runDay && phase) status = 'resumable';
      else if (due) status = 'due';
      return { ...task, day: runDay, status, phase, actionStatus, manualRun: manual?.name };
    }

    const slots = taskTimes(task).map(time => engagementStatus(state, task, time, { now, day, since, reset }));
    if (slots.length === 1) return { ...task, ...slots[0] };
    // Manual and batch runs handle just one slot, even when several are due.
    const current = slots.find(slot => slot.status === 'resumable')
      ?? slots.find(slot => slot.status === 'due')
      ?? slots.find(slot => slot.status !== 'done')
      ?? slots.at(-1);
    return { ...task, ...current, slots };
  });
  return {
    checkedAt: `${day} ${time}`,
    timeZone: 'Asia/Shanghai',
    checkIntervalSeconds: config.checkIntervalSeconds,
    pendingPublish: pending ? { id: pending.id, day: pending.day, title: pending.detail } : null,
    tasks,
  };
}

async function publishTask(state, options, task, day, now, job, openApp, deadline = Infinity) {
  checkPublicationDeadline(deadline);
  const actionId = publicationId(task.id, day, job);
  if (actionId !== day) state.phase(day, job, 'publish');
  const result = await openApp(options, (app) => publish(app, state, day, now, true, job, actionId, deadline));
  state.phase(day, job, 'done');
  return { id: task.id, desc: task.desc, ...result };
}

async function runReplyTask(state, options, task, now, openApp) {
  if (state.pendingPublish()) throw new Error('请先核实上一次草稿发布的结果。');
  state.recordReplyCheck(now.getTime());
  const result = await openApp(options, (app) => replyToInbox(app, state, clock(now).day));
  return {
    id: task.id, desc: task.desc, status: 'checked', ...result, pending: state.pendingReplyCount(),
    ...(result.errors.length ? { error: result.errors.join('；') } : {}),
  };
}

export async function runTaskNow(state, options, task, {
  now = new Date(), openApp = withApp, rerunId, assessPost, expectedSlot,
} = {}) {
  if (task.enabled === false) throw new TaskDisabled('该任务已关闭。');
  if (task.type === 'reply') return runReplyTask(state, options, task, now, openApp);
  const [current] = scheduleStatus(state, { schedule: [task] }, now).tasks;
  if (expectedSlot && (expectedSlot.day !== current.day || expectedSlot.time !== current.slotTime)) {
    throw new TaskConflict('待执行的时段已变化，请查看最新进度后再执行。');
  }
  const reset = state.latestTaskReset();
  const baseJob = taskJobName(task, current.day, reset, current.slotTime);
  const requestedJob = rerunId && `manual:${baseJob}:${rerunId}`;
  const previous = requestedJob && state.manualRun(requestedJob);
  if (previous?.phase === 'done' || (requestedJob && state.action('publish', requestedJob)?.status === 'done')) {
    return { status: 'already-handled' };
  }
  if (current.status === 'pending-confirmation') throw new Error('请先核实上一次草稿发布的结果。');
  if (current.status === 'done' && !requestedJob) return { status: 'already-handled' };

  const manualJob = current.status === 'done' ? requestedJob : current.manualRun;
  const job = manualJob ?? baseJob;
  if (task.type === 'publish') return publishTask(state, options, task, current.day, now, job, openApp);
  return openApp(options, (app) => engageJob(app, state, current.day, task, job, assessPost));
}

export async function runAllTasks(state, options, schedule, { rerunId, openApp = withApp }) {
  if (!state.claimTaskBatch(rerunId)) throw new BatchAlreadyStarted('这一批任务已经提交，请查看任务进度。');
  const results = [];
  let publicationNeedsReview = false;

  for (const task of schedule) {
    if (task.enabled === false) continue;
    const identity = { id: task.id, desc: task.desc };
    if (publicationNeedsReview) {
      results.push({ ...identity, status: 'skipped', error: '上一项发布待确认，批量执行已停止。' });
      continue;
    }
    const canPublish = task.type === 'publish' && !state.pendingPublish();
    try {
      const result = await runTaskNow(state, options, task, { rerunId, openApp });
      results.push({ ...identity, ...result });
    } catch (error) {
      results.push({ ...identity, status: 'failed', error: error.message });
    }
    publicationNeedsReview = canPublish && Boolean(state.pendingPublish());
  }
  return { results };
}

export async function tick(state, options, config, now = new Date(), openApp = withApp) {
  const { day } = clock(now);
  const since = state.setting('schedule_started', day);
  const reset = state.latestTaskReset();
  const publication = config.schedule.find((task) => task.type === 'publish');
  const output = [];
  let pauseAt = Infinity;
  if (publication) {
    const slot = scheduledSlot(now, publication.starttime);
    const deadline = slot.start + publicationWindowMs;
    const job = taskJobName(publication, slot.day, reset);
    const { id, desc } = publication;
    if (slot.day === day && now < deadline && !state.pendingPublish()
      && publicationEligible(state, publication, slot, since, reset)) {
      try {
        output.push(await publishTask(state, options, publication, slot.day, now, job, openApp, deadline));
      } catch (error) {
        output.push(error instanceof PublicationExpired
          ? { id, desc, job, slot: slot.day, status: 'missed' }
          : { id, desc, job, slot: slot.day, error: error.message });
      }
    }
    if (state.pendingPublish()?.day === day) return output;
    const nextPublicationAt = slot.start + 86_400_000;
    const nextDay = clock(new Date(nextPublicationAt)).day;
    if (publication.yieldBeforeSeconds
      && publicationEligible(state, publication, { day: nextDay, start: nextPublicationAt }, since, reset)) {
      pauseAt = nextPublicationAt - publication.yieldBeforeSeconds * 1_000;
    }
  }
  const due = dueEngagement(state, config.schedule, now, since, reset);
  if (now >= pauseAt) return output;
  if (!due) {
    const reply = config.schedule.find((task) => task.type === 'reply' && task.enabled !== false);
    if (!reply || state.pendingPublish() || !replyDue(reply, now, state.lastReplyCheck(), reset)) return output;
    const { id, desc } = reply;
    try {
      const checkpoint = () => {
        if (Date.now() >= pauseAt) throw new YieldForPublish();
      };
      const result = await runReplyTask(state, { ...options, checkpoint }, reply, now, openApp);
      if (result.error || result.sent || result.skipped) output.push(result);
    } catch (error) {
      output.push(error instanceof YieldForPublish
        ? { id, desc, status: 'paused' }
        : { id, desc, error: error.message });
    }
    return output;
  }
  const { id, desc } = due.task;
  const { job } = due;
  try {
    const checkpoint = () => {
      const current = Date.now();
      if (current >= pauseAt || current >= due.deadline) throw new YieldForPublish();
    };
    output.push(await openApp({ ...options, checkpoint }, (app) => engageJob(app, state, due.day, due.task, job)));
  } catch (error) {
    output.push(error instanceof YieldForPublish
      ? { id, desc, job, status: 'paused' }
      : { id, desc, job, error: error.message });
  }
  return output;
}
