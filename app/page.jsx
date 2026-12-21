'use client';

import { useEffect, useState } from 'react';
import { ActionMenu } from './action-menu.jsx';
import { ConfirmationDialog } from './confirmation-dialog.jsx';
import { ExecutionLog } from './execution-log.jsx';
import { PopularPosts } from './popular-posts.jsx';
import { TaskForm, taskTypes } from './task-form.jsx';
import { sortTasksByStartTime } from './task-order.mjs';
import { taskTimes } from '../src/task-times.mjs';

const statuses = {
  upcoming: '待开始',
  waiting: '等待下次检查',
  pending: '待执行',
  due: '已到期',
  resumable: '可续跑',
  done: '已完成',
  missed: '已错过',
  expired: '已过期',
  disabled: '已关闭',
  'pending-confirmation': '待确认',
};

async function request(path, options) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '请求失败，请重试。');
  return data;
}

function LauncherControls({ requestConfirmation }) {
  const [launcher, setLauncher] = useState(null);
  const [statusError, setStatusError] = useState('');
  const [operation, setOperation] = useState(null);
  const [operationError, setOperationError] = useState('');

  useEffect(() => {
    if (operation) return;
    const controller = new AbortController();
    let timer;
    async function poll() {
      try {
        setLauncher(await request('/api/launcher', { signal: controller.signal }));
        setStatusError('');
      } catch (error) {
        if (!controller.signal.aborted) {
          setLauncher(null);
          setStatusError(error.message);
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 5000);
      }
    }
    poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [operation]);

  function toggle() {
    if (launcher.loaded) {
      updateLauncher('stop');
      return;
    }
    requestConfirmation({
      title: '启动定时服务？',
      message: '启动后会立即检查所有到期任务，包括草稿发布。',
      onConfirm: () => updateLauncher('start'),
    });
  }

  async function updateLauncher(action) {
    setOperation(action);
    setOperationError('');
    try {
      setLauncher(await request('/api/launcher', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      }));
      setStatusError('');
    } catch (error) {
      setOperationError(error.message);
    } finally {
      setOperation(null);
    }
  }

  const loaded = launcher?.loaded;
  const detail = operationError || statusError || launcher?.error;
  let label = '读取中';
  if (operation) label = operation === 'start' ? '正在启动' : '正在停止';
  else if (loaded === true) label = '已启动';
  else if (loaded === false) label = '未启动';
  else if (launcher || statusError) label = '不可用';

  return (
    <>
      <div className="service-bar" role="group" aria-label="定时服务">
        <span className="service-name">定时服务</span>
        <span className={`service-status${!operation && loaded === true ? ' active' : ''}`} role="status">{label}</span>
        <button type="button" className="service-toggle" aria-label={loaded ? '停止定时服务' : '启动定时服务'}
          disabled={Boolean(operation) || typeof loaded !== 'boolean'} onClick={toggle}>
          {loaded ? '停止' : '启动'}
        </button>
      </div>
      {detail && <p className="service-message" role="alert">{detail}</p>}
    </>
  );
}

function Progress({ task, current }) {
  if (!current) return <span className="muted">—</span>;
  if (task.type === 'reply') {
    if (current.status === 'pending-confirmation') return '等待核实发布结果';
    const { lastCheckedAt, pending } = current.progress;
    return <div className="progress-cell">
      <span>{lastCheckedAt ? `最近检查 ${lastCheckedAt}` : '尚未检查'}</span>
      {pending > 0 && <small>待确认回复 {pending} 条</small>}
    </div>;
  }
  if (task.type === 'publish') {
    if (current.status === 'pending-confirmation') return '等待核实发布结果';
    if (current.actionStatus === 'done') return '草稿已发布';
    if (current.phase === 'done') return '没有可发布的草稿';
    return <span className="muted">—</span>;
  }
  const { posts, like, comment } = current.progress;
  return (
    <div className="progress-cell">
      <div className="progress-count"><strong>{posts.done}</strong> / {posts.target} 篇</div>
      <progress max={posts.target} value={posts.done} aria-label={`${task.desc} ${current.slotTime} 完成篇数`} />
      <small>处理中 {posts.pending} · 点赞 {like.done} · 评论 {comment.done}</small>
    </div>
  );
}

function runResultText(result) {
  if (result.error) return result.error;
  if (result.status === 'checked') {
    if (!result.sent && !result.skipped && !result.pending) return '没有需要回复的新消息。';
    return `已确认回复 ${result.sent} 条，跳过 ${result.skipped} 条，待确认 ${result.pending} 条。`;
  }
  if (result.posts) return `累计完成 ${result.posts.done} / ${result.posts.target} 篇。`;
  if (result.status === 'published') return '草稿已发布。';
  if (result.status === 'empty') return '没有可发布的草稿。';
  if (result.status === 'already-handled') return '本次任务已经处理。';
  return '任务已结束。';
}

function taskStatus(current, enabled) {
  if (current?.status === 'pending-confirmation') return current.status;
  if (!enabled) return 'disabled';
  if (current?.status !== 'disabled') return current?.status;
  if (current.phase === 'done' || current.actionStatus === 'done') return 'done';
}

function StatusBadge({ status, running }) {
  return <span className={`badge ${running ? 'due' : status ?? ''}`}>
    {running ? '执行中' : statuses[status] ?? '—'}
  </span>;
}

export default function ConsolePage() {
  const [showPopular, setShowPopular] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  return (
    <>
      <header className="topbar">
        <div className="shell topbar-content">
          <div className="brand"><span className="brand-mark" aria-hidden="true" />小红书任务控制台</div>
          <LauncherControls requestConfirmation={setConfirmation} />
        </div>
      </header>
      <main className="shell">
        <nav className="console-tabs" aria-label="控制台页面">
          <button type="button" aria-pressed={!showPopular} aria-controls="tasks-view" onClick={() => setShowPopular(false)}>定时任务</button>
          <button type="button" aria-pressed={showPopular} aria-controls="popular-view" onClick={() => setShowPopular(true)}>热门帖子</button>
        </nav>
        <div id="tasks-view" hidden={showPopular}><TaskPanel requestConfirmation={setConfirmation} /></div>
        <div id="popular-view" hidden={!showPopular}>{showPopular && <PopularPosts request={request} />}</div>
      </main>
      {confirmation && <ConfirmationDialog {...confirmation} onClose={() => setConfirmation(null)} />}
    </>
  );
}

function TaskPanel({ requestConfirmation }) {
  const [snapshot, setSnapshot] = useState(null);
  const [sortByStartTime, setSortByStartTime] = useState(true);
  const [progress, setProgress] = useState(null);
  const [progressError, setProgressError] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pendingToggle, setPendingToggle] = useState(null);
  const [toggleError, setToggleError] = useState(null);
  const [progressAction, setProgressAction] = useState(null);
  const [editor, setEditor] = useState(null);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [running, setRunning] = useState(null);
  const [runNotice, setRunNotice] = useState(null);
  const pauseProgress = saving || progressAction !== null;

  async function loadTasks(signal) {
    setLoading(true);
    setError('');
    setFeedback('');
    setToggleError(null);
    try {
      setSnapshot(await request('/api/config', { signal }));
    } catch (problem) {
      if (!signal?.aborted) setError(problem.message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    loadTasks(controller.signal);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (pauseProgress) return;
    const controller = new AbortController();
    let timer;
    async function poll() {
      try {
        const latest = await request('/api/progress', { signal: controller.signal });
        if (controller.signal.aborted) return;
        setProgress(latest);
        setProgressError('');
      } catch (problem) {
        if (!controller.signal.aborted) setProgressError(problem.message);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 5000);
      }
    }
    poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pauseProgress]);

  const tasks = snapshot?.config.schedule ?? [];
  const visibleTasks = sortByStartTime ? sortTasksByStartTime(tasks) : tasks;
  const enabledTasks = tasks.filter((task) => task.enabled !== false);
  const progressById = new Map(progress?.tasks.map((task) => [task.id, task]));
  const completed = enabledTasks.filter((task) => taskStatus(progressById.get(task.id), true) === 'done').length;
  const busy = loading || pauseProgress;
  const configBusy = busy || pendingToggle !== null;

  function writeSchedule(schedule) {
    return request('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schedule, revision: snapshot.revision }),
    });
  }

  async function save(schedule, message) {
    setSaving(true);
    setError('');
    setFeedback('');
    try {
      setSnapshot(await writeSchedule(schedule));
      setFeedback(message);
      setEditor(null);
    } catch (problem) {
      setError(problem.message);
    } finally {
      setSaving(false);
    }
  }

  function saveTask(task) {
    if (task.id !== undefined) {
      return save(tasks.map((entry) => entry.id === task.id ? task : entry), '任务已更新。');
    }
    let id = Date.now();
    while (tasks.some((entry) => entry.id === id)) id += 1;
    return save([...tasks, { ...task, id }], '任务已创建。');
  }

  async function toggleTask(task, enabled) {
    if (configBusy) return;
    const schedule = tasks.map((entry) => entry.id === task.id ? { ...entry, enabled } : entry);
    setPendingToggle({ id: task.id, enabled });
    setToggleError(null);
    try {
      setSnapshot(await writeSchedule(schedule));
    } catch (problem) {
      setToggleError({ id: task.id, message: problem.message });
    } finally {
      setPendingToggle(null);
    }
  }

  function openEditor(task) {
    setError('');
    setFeedback('');
    setEditor(task);
  }

  function deleteTask(task) {
    requestConfirmation({
      title: `删除「${task.desc}」？`,
      message: '任务执行历史将保留。',
      onConfirm: () => save(tasks.filter((entry) => entry.id !== task.id), '任务已删除。'),
    });
  }

  function moveTask(index, offset) {
    const schedule = [...tasks];
    const destination = index + offset;
    [schedule[index], schedule[destination]] = [schedule[destination], schedule[index]];
    save(schedule, '执行顺序已更新。');
  }

  function confirmReset() {
    requestConfirmation({
      title: '重置今天的所有任务？',
      message: '本轮进度归零，执行历史会保留。\n已过开始时间的任务可手动执行。',
      onConfirm: () => updateProgress({ action: 'reset' }, '已重置全部任务。'),
    });
  }

  function confirmPublish({ id, title, day }) {
    requestConfirmation({
      title: '确认已发布？',
      message: `请先核实「${title || day}」已在小红书发布。确认后将解除发布暂停。`,
      onConfirm: () => updateProgress({ action: 'confirmPublish', id, title }, '已确认发布。'),
    });
  }

  async function updateProgress(change, feedbackMessage) {
    setProgressAction(change.action);
    setError('');
    setFeedback('');
    setRunNotice(null);
    try {
      const latest = await request('/api/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: snapshot.revision, ...change }),
      });
      setProgress(latest);
      setProgressError('');
      setFeedback(feedbackMessage);
    } catch (problem) {
      setError(problem.message);
    } finally {
      setProgressAction(null);
    }
  }

  function runNow(task, status, current) {
    const rerun = status === 'done';
    let actions;
    if (task.type === 'publish') actions = '发布最老的一条草稿';
    else if (task.type === 'reply') actions = '检查「评论和@」并回复新消息';
    else actions = task.actions.map((action) => action === 'like' ? '点赞' : '评论').join(' → ');
    const confirmDetail = rerun ? '\n本次会开启新一轮。'
      : task.actions ? '\n已选中的帖子会沿用选中时保存的动作。' : '';
    const expectedSlot = current?.slots && { day: current.day, time: current.slotTime };
    const slot = expectedSlot ? `仅执行 ${expectedSlot.time} 这一轮。` : '';
    requestConfirmation({
      title: `立即执行「${task.desc}」？`,
      message: `本次操作为${actions}。${slot}${confirmDetail}`,
      onConfirm: () => submitRun({ id: task.id, expectedSlot, rerunId: rerun ? crypto.randomUUID() : undefined }, task.id),
    });
  }

  function runAll() {
    const publication = enabledTasks.some((task) => task.type === 'publish') ? '\n本次包含草稿发布。' : '';
    requestConfirmation({
      title: `按列表顺序执行 ${enabledTasks.length} 项已启用任务？`,
      message: `已完成的开启新一轮，未完成的接续进度。${publication}`,
      onConfirm: () => submitRun({ all: true, sortByStartTime, rerunId: crypto.randomUUID() }, 'all'),
    });
  }

  async function submitRun(selection, runningTask) {
    setRunning(runningTask);
    setRunNotice(null);
    try {
      const result = await request('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...selection, revision: snapshot.revision }),
      });
      if (result.results) {
        const exceptions = result.results.filter((item) => item.error).length;
        setRunNotice({
          text: `批量执行结束，${result.results.length - exceptions} 项已处理${exceptions ? `，${exceptions} 项失败或跳过` : ''}。`,
          error: exceptions > 0,
          results: result.results,
        });
      } else {
        setRunNotice({ text: runResultText(result), error: Boolean(result.error) });
      }
      await request('/api/progress').then(setProgress, () => {});
    } catch (issue) {
      setRunNotice({ text: issue.message, error: true });
    } finally {
      setRunning(null);
    }
  }

  return (
    <>
        <div className="page-heading">
          <div>
            <h1>定时任务</h1>
            <p className="muted">{tasks.length} 项任务 · {completed} 项已完成</p>
          </div>
          <button className="primary create-task" disabled={configBusy || !snapshot} onClick={() => openEditor({})}>
            <span aria-hidden="true">+</span>新建任务
          </button>
        </div>
        {!editor && error && <p className="notice error" role="alert">{error}</p>}
        {progressError && <p className="notice error" role="alert">进度暂不可用。{progressError}</p>}
        {progress?.pendingPublish && <div className="notice warning editor-heading">
          <span role="status">发布待确认 · {progress.pendingPublish.title || progress.pendingPublish.day}</span>
          <button type="button" disabled={configBusy || !snapshot || running !== null || !progress.pendingPublish.id}
            onClick={() => confirmPublish(progress.pendingPublish)}>
            {progressAction === 'confirmPublish' ? '确认中…' : '确认已发布'}
          </button>
        </div>}
        <section className="panel" aria-labelledby="task-list-title">
          <div className="panel-heading">
            <h2 id="task-list-title">任务列表</h2>
            <div className="panel-actions">
              <div className="sort-control">
                <select aria-label="任务排序" value={sortByStartTime ? 'starttime' : 'config'}
                  onChange={(event) => setSortByStartTime(event.target.value === 'starttime')}>
                  <option value="starttime">按开始时间</option>
                  <option value="config">按配置顺序</option>
                </select>
              </div>
              <ExecutionLog entries={progress?.executionLog} />
              <ActionMenu id="list-actions" label="更多列表操作" text="更多" disabled={configBusy}>
                <button type="button" disabled={running !== null || !enabledTasks.length} onClick={runAll}>运行已启用任务</button>
                <button type="button" onClick={() => loadTasks()}>重新读取配置</button>
                <button type="button" className="danger" disabled={running !== null || !tasks.length || Boolean(progress?.pendingPublish)}
                  onClick={confirmReset}>重置全部任务</button>
              </ActionMenu>
            </div>
          </div>
          {feedback && <p className="panel-feedback" role="status">{feedback}</p>}
          {(running === 'all' || progressAction === 'reset') && <p className="panel-feedback" role="status">
            {progressAction === 'reset' ? '正在重置任务…' : '正在批量执行任务…'}
          </p>}
          {runNotice && <div className={`panel-feedback run-feedback${runNotice.error ? ' error' : ''}`}>
            <div>
              <p role={runNotice.error ? 'alert' : 'status'}>{runNotice.text}</p>
              {runNotice.results && <details>
                <summary>查看各项结果</summary>
                <ol className="batch-results">
                  {runNotice.results.map((item) => <li key={item.id}><strong>{item.desc}</strong> · {runResultText(item)}</li>)}
                </ol>
              </details>}
            </div>
            <button type="button" className="icon-button close" aria-label="关闭执行结果" onClick={() => setRunNotice(null)}>×</button>
          </div>}
          <div className="table-scroll">
            <table role="table" aria-labelledby="task-list-title">
              <thead role="rowgroup"><tr role="row">
                <th role="columnheader" scope="col">任务</th>
                <th role="columnheader" scope="col" aria-sort={sortByStartTime ? 'ascending' : undefined}>执行时间</th>
                <th role="columnheader" scope="col">启用</th>
                <th role="columnheader" scope="col">状态</th>
                <th role="columnheader" scope="col">进度</th>
                <th role="columnheader" scope="col" className="actions-heading">操作</th>
              </tr></thead>
              <tbody role="rowgroup">
                {visibleTasks.map((task, index) => {
                  const latest = progressById.get(task.id);
                  const current = latest?.type === task.type ? latest : undefined;
                  const isToggling = pendingToggle?.id === task.id;
                  const enabled = isToggling ? pendingToggle.enabled : task.enabled !== false;
                  const status = taskStatus(current, enabled);
                  const isRunning = running === task.id;
                  const times = task.type === 'reply' ? [`每 ${task.intervalMinutes} 分钟`] : taskTimes(task);
                  const multiple = times.length > 1;
                  const slots = times.map((time, index) => {
                    const slot = current?.slots?.[index];
                    const report = !multiple ? current : slot?.slotTime === time ? slot : undefined;
                    return { time, report, running: isRunning && (!multiple || time === current?.slotTime) };
                  });
                  return (
                    <tr role="row" key={task.id} className={multiple ? 'multi-time' : undefined}>
                      <td role="cell" className="task-name">
                        <strong className="task-title">{task.desc}</strong>
                        <small>{taskTypes[task.type]}{task.keyword ? ` · ${task.keyword}` : ''}</small>
                        {toggleError?.id === task.id && <small className="task-toggle-error" role="alert">{toggleError.message}</small>}
                      </td>
                      <td role="cell" className="time">
                        {times.map(time => <div key={time}>{time}</div>)}
                      </td>
                      <td role="cell" className="task-enabled"><button type="button" className="task-switch" role="switch" aria-checked={enabled}
                        aria-label={`启用 ${task.desc}`} disabled={busy || running !== null}
                        aria-disabled={pendingToggle !== null || undefined} aria-busy={isToggling}
                        onClick={() => toggleTask(task, !enabled)} /></td>
                      <td role="cell" className="task-status">
                        {slots.map(({ time, report, running }) => <div key={time}>
                          <StatusBadge status={taskStatus(report, enabled)} running={running} />
                        </div>)}
                      </td>
                      <td role="cell" className="task-progress">
                        {slots.map(({ time, report }) => <div key={time}><Progress task={task} current={report} /></div>)}
                      </td>
                      <td role="cell" className="task-actions">
                        <div className="row-actions">
                          <button type="button" className="run-task" aria-label={`立即执行 ${task.desc}`}
                            disabled={!enabled || configBusy || running !== null || status === 'pending-confirmation'}
                            onClick={() => runNow(task, status, current)}>
                            <span className="play-icon" aria-hidden="true" />{isRunning ? '执行中…' : '立即执行'}
                          </button>
                          <ActionMenu id={`task-actions-${task.id}`} label={`${task.desc}的更多操作`} disabled={configBusy}>
                            <button type="button" onClick={() => openEditor(task)}>编辑任务</button>
                            {!sortByStartTime && <>
                              <button type="button" disabled={index === 0} onClick={() => moveTask(index, -1)}>上移任务</button>
                              <button type="button" disabled={index === tasks.length - 1} onClick={() => moveTask(index, 1)}>下移任务</button>
                            </>}
                            <button type="button" className="danger" onClick={() => deleteTask(task)}>删除任务</button>
                          </ActionMenu>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {tasks.length === 0 && <tr role="row"><td role="cell" className="empty" colSpan="6">
                  {loading ? '正在读取任务…' : snapshot ? '暂无任务' : '任务配置暂不可用'}
                </td></tr>}
              </tbody>
            </table>
          </div>
          <footer className="panel-footer">
            {progress ? <>进度更新于 <time dateTime={`${progress.checkedAt.replace(' ', 'T')}+08:00`}>{progress.checkedAt}</time>（北京时间）</>
              : '正在读取进度…'}
          </footer>
        </section>
        {editor && <TaskForm task={editor} saving={saving} error={error} onSave={saveTask}
          onClose={() => { setEditor(null); setError(''); }} />}
    </>
  );
}
