'use client';

import { useEffect, useState } from 'react';
import { TaskForm, taskTypes } from './task-form.jsx';
import { sortTasksByStartTime } from './task-order.mjs';

const statuses = {
  upcoming: '待开始',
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

function LauncherControls() {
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

  async function toggle() {
    const action = launcher.loaded ? 'stop' : 'start';
    if (action === 'start' && !window.confirm('启动后会立即检查所有到期任务，包括草稿发布。启动定时服务？')) return;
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
  const detail = statusError || launcher?.error;
  let label = '正在读取';
  if (operation) label = operation === 'start' ? '正在启动' : '正在停止';
  else if (loaded === true) label = '已启动';
  else if (loaded === false) label = '未启动';
  else if (launcher || statusError) label = '状态不可用';

  return (
    <section className="panel launcher" aria-labelledby="launcher-title">
      <div className="panel-heading">
        <div>
          <h2 id="launcher-title">定时服务</h2>
          <span className={`badge ${!operation && loaded === true ? 'done' : ''}`} role="status">{label}</span>
          {!operation && loaded === false && <p className="muted">启动服务后，任务才会自动执行。</p>}
        </div>
        <button type="button" className={loaded === false ? 'primary' : undefined}
          disabled={Boolean(operation) || typeof loaded !== 'boolean'} onClick={toggle}>
          {loaded ? '停止服务' : '启动服务'}
        </button>
      </div>
      {detail && <p className="launcher-message muted">{detail}</p>}
      {operationError && <p className="launcher-message error" role="alert">{operationError}</p>}
    </section>
  );
}

function Progress({ task, current }) {
  if (!current) return <span className="muted">—</span>;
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
      <progress max={posts.target} value={posts.done} aria-label={`${task.desc}完成篇数`} />
      <small>处理中 {posts.pending} · 点赞 {like.done} · 评论 {comment.done}</small>
    </div>
  );
}

function runResultText(result) {
  if (result.error) return result.error;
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

export default function ConsolePage() {
  const [snapshot, setSnapshot] = useState(null);
  const [sortByStartTime, setSortByStartTime] = useState(true);
  const [progress, setProgress] = useState(null);
  const [progressError, setProgressError] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pendingToggle, setPendingToggle] = useState(null);
  const [toggleError, setToggleError] = useState(null);
  const [resetting, setResetting] = useState(false);
  const [editor, setEditor] = useState(null);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [running, setRunning] = useState(null);
  const [runNotice, setRunNotice] = useState(null);
  const pauseProgress = saving || resetting;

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
  const busy = loading || saving || resetting;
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
    if (window.confirm(`删除「${task.desc}」？任务执行历史将保留。`)) {
      save(tasks.filter((entry) => entry.id !== task.id), '任务已删除。');
    }
  }

  function moveTask(index, offset) {
    const schedule = [...tasks];
    const destination = index + offset;
    [schedule[index], schedule[destination]] = [schedule[destination], schedule[index]];
    save(schedule, '执行顺序已更新。');
  }

  async function resetTasks() {
    if (!window.confirm('重置今天的所有任务？本轮进度归零，执行历史会保留。\n已过开始时间的任务可手动执行。')) return;
    setResetting(true);
    setError('');
    setFeedback('');
    setRunNotice(null);
    try {
      const latest = await request('/api/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: snapshot.revision }),
      });
      setProgress(latest);
      setProgressError('');
      setFeedback('已重置全部任务。');
    } catch (problem) {
      setError(problem.message);
    } finally {
      setResetting(false);
    }
  }

  async function runNow(task, status) {
    const rerun = status === 'done';
    const actions = task.type === 'publish'
      ? '发布最老的一条草稿'
      : task.actions.map((action) => action === 'like' ? '点赞' : '评论').join(' → ');
    const confirmDetail = rerun ? '\n本次会开启新一轮。'
      : task.type === 'publish' ? '' : '\n已选中的帖子会沿用选中时保存的动作。';
    if (!window.confirm(`立即执行「${task.desc}」？\n本次操作为${actions}。${confirmDetail}`)) return;

    await submitRun({ id: task.id, rerunId: rerun ? crypto.randomUUID() : undefined }, task.id);
  }

  async function runAll() {
    const publication = enabledTasks.some((task) => task.type === 'publish') ? '\n本次包含草稿发布。' : '';
    if (!window.confirm(`按列表顺序执行 ${enabledTasks.length} 项已启用任务？\n已完成的开启新一轮，未完成的接续进度。${publication}`)) return;

    await submitRun({ all: true, sortByStartTime, rerunId: crypto.randomUUID() }, 'all');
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
        setRunNotice({ text: runResultText(result) });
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
      <header className="topbar">
        <div className="shell brand"><span className="brand-dot" />小红书任务控制台</div>
      </header>
      <main className="shell">
        <div className="page-heading">
          <div>
            <h1>定时任务</h1>
            <p className="muted">{tasks.length} 项任务 · {completed} 项已完成</p>
          </div>
          <button className="primary" disabled={configBusy || !snapshot} onClick={() => openEditor({})}>＋ 新建任务</button>
        </div>
        <LauncherControls />
        {!editor && error && <p className="notice error" role="alert">{error}</p>}
        {feedback && <p className="notice" role="status">{feedback}</p>}
        {runNotice && <div className={`notice ${runNotice.error ? 'error' : ''}`} role={runNotice.error ? 'alert' : 'status'}>
          <p>{runNotice.text}</p>
          {runNotice.results && <ol className="batch-results">
            {runNotice.results.map((item) => <li key={item.id}><strong>{item.desc}</strong> · {runResultText(item)}</li>)}
          </ol>}
        </div>}
        {progressError && <p className="notice error" role="alert">进度暂不可用。{progressError}</p>}
        {progress?.pendingPublish && <p className="notice warning" role="status">
          发布待确认 · {progress.pendingPublish.title || progress.pendingPublish.day}
        </p>}
        <section className="panel" aria-label="任务列表">
          <div className="panel-heading">
            <span className="muted">{progress
              ? `进度更新于 ${progress.checkedAt}（北京时间）`
              : '等待进度数据'}</span>
            <div className="panel-actions">
              <select aria-label="任务排序" value={sortByStartTime ? 'starttime' : 'config'}
                onChange={(event) => setSortByStartTime(event.target.value === 'starttime')}>
                <option value="starttime">按开始时间（从早到晚）</option>
                <option value="config">按配置顺序（可手动调整）</option>
              </select>
              <button className="refresh" disabled={configBusy} onClick={() => loadTasks()}>重新读取配置</button>
              <button disabled={configBusy || running !== null || !tasks.length || Boolean(progress?.pendingPublish)} onClick={resetTasks}>
                {resetting ? '重置中…' : '重置全部任务'}
              </button>
              <button className="primary" disabled={configBusy || running !== null || !enabledTasks.length} onClick={runAll}>
                {running === 'all' ? '批量执行中…' : '重新执行全部已启用任务'}
              </button>
            </div>
          </div>
          <div className="table-scroll">
            <table>
              <thead><tr><th>任务</th><th aria-sort={sortByStartTime ? 'ascending' : undefined}>开始时间</th><th>启用</th><th className="task-status">状态</th><th>进度</th><th>操作</th></tr></thead>
              <tbody>
                {visibleTasks.map((task, index) => {
                  const latest = progressById.get(task.id);
                  const current = latest?.type === task.type ? latest : undefined;
                  const isToggling = pendingToggle?.id === task.id;
                  const enabled = isToggling ? pendingToggle.enabled : task.enabled !== false;
                  const status = taskStatus(current, enabled);
                  const isRunning = running === task.id;
                  return (
                    <tr key={task.id}>
                      <td>
                        <strong className="task-title">{task.desc}</strong>
                        <small>{taskTypes[task.type]}{task.keyword ? ` · ${task.keyword}` : ''}</small>
                        {toggleError?.id === task.id && <small className="task-toggle-error" role="alert">{toggleError.message}</small>}
                      </td>
                      <td className="time">{task.starttime}</td>
                      <td><button type="button" className="task-switch" role="switch" aria-checked={enabled}
                        aria-label={`启用 ${task.desc}`} disabled={busy || running !== null}
                        aria-disabled={pendingToggle !== null || undefined} aria-busy={isToggling}
                        onClick={() => toggleTask(task, !enabled)} /></td>
                      <td><span className={`badge ${isRunning ? 'due' : status ?? ''}`}>
                        {isRunning ? '执行中' : statuses[status] ?? '—'}
                      </span></td>
                      <td><Progress task={task} current={current} /></td>
                      <td>
                        <div className="row-actions">
                          {!sortByStartTime && <>
                            <button className="icon-button" aria-label={`上移 ${task.desc}`} title="上移" disabled={configBusy || index === 0} onClick={() => moveTask(index, -1)}>↑</button>
                            <button className="icon-button" aria-label={`下移 ${task.desc}`} title="下移" disabled={configBusy || index === tasks.length - 1} onClick={() => moveTask(index, 1)}>↓</button>
                          </>}
                          <button className="text-button run-task" aria-label={`立即执行 ${task.desc}`}
                            disabled={!enabled || configBusy || running !== null || status === 'pending-confirmation'}
                            onClick={() => runNow(task, status)}>{isRunning ? '执行中…' : '立即执行'}</button>
                          <button className="text-button" disabled={configBusy} onClick={() => openEditor(task)}>编辑</button>
                          <button className="text-button danger" disabled={configBusy} onClick={() => deleteTask(task)}>删除</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {tasks.length === 0 && <tr><td className="empty" colSpan="6">
                  {loading ? '正在读取任务…' : snapshot ? '暂无任务' : '任务配置暂不可用'}
                </td></tr>}
              </tbody>
            </table>
          </div>
        </section>
        {editor && <TaskForm task={editor} saving={saving} error={error} onSave={saveTask}
          onClose={() => { setEditor(null); setError(''); }} />}
      </main>
    </>
  );
}
