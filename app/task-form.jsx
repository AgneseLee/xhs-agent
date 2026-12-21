'use client';

import { useEffect, useRef, useState } from 'react';
import { isEngagementType } from '../src/task-times.mjs';

export const taskTypes = { search: '关键词搜索', home: '首页发现', publish: '草稿发布', reply: '评论回复' };

const engagementFields = [
  ['postCount', '目标篇数', 1, undefined],
  ['minLikes', '最低点赞数', 0, 100],
  ['maxPages', '最多浏览页数', 1, 30],
  ['startWindowMinutes', '启动窗口（分钟）', 1, 10, 1440],
  ['runWindowMinutes', '执行窗口（分钟）', 1, 60, 1440],
];
const actionOptions = [
  ['like', '仅点赞'],
  ['comment', '仅评论'],
  ['like,comment', '先点赞，再评论'],
  ['comment,like', '先评论，再点赞'],
];

function StartTimes({ task, multiple }) {
  const [extras, setExtras] = useState(() => (task.extraTimes ?? []).map((time, id) => ({ time, id })));
  return (
    <div className="start-times">
      <label htmlFor="starttime">开始时间（北京时间）</label>
      <div>
        <input id="starttime" name="starttime" type="time" defaultValue={task.starttime} required />
        {multiple && <button type="button" className="icon-button" aria-label="添加时间" title="添加时间"
          onClick={() => setExtras([...extras, { id: crypto.randomUUID() }])}>＋</button>}
      </div>
      {multiple && extras.map(({ time, id }, index) => (
        <div key={id}>
          <input name="extraTimes" type="time" aria-label={`额外时间 ${index + 1}`} defaultValue={time} required />
          <button type="button" className="icon-button close" aria-label={`删除额外时间 ${index + 1}`} title="删除时间"
            onClick={() => setExtras(extras.filter(entry => entry.id !== id))}>×</button>
        </div>
      ))}
    </div>
  );
}

export function TaskForm({ task, saving, error, onSave, onClose }) {
  const dialog = useRef(null);
  const [type, setType] = useState(task.type ?? 'search');
  const engagement = isEngagementType(type);

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  function submit(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const next = { ...task, type, desc: fields.get('desc').trim() };
    for (const name of ['starttime', 'intervalMinutes', 'keyword', 'actions', 'yieldBeforeSeconds',
      ...engagementFields.map(([key]) => key)]) {
      delete next[name];
      const value = fields.get(name);
      if (value === null || value === '') continue;
      if (name === 'keyword' || name === 'starttime') next[name] = value.trim();
      else if (name === 'actions') next[name] = value.split(',');
      else next[name] = Number(value);
    }
    const extraTimes = fields.getAll('extraTimes');
    if (extraTimes.length) next.extraTimes = extraTimes.sort();
    else delete next.extraTimes;
    onSave(next);
  }

  return (
    <dialog ref={dialog} aria-labelledby="editor-title" onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}>
      <form onSubmit={submit} className="editor">
        <div className="editor-heading">
          <h2 id="editor-title">{task.id === undefined ? '新建任务' : '编辑任务'}</h2>
          <button type="button" className="icon-button close" aria-label="关闭" disabled={saving} onClick={onClose}>×</button>
        </div>
        <fieldset disabled={saving} className="editor-fields">
          <label className="wide">任务名称
            <input name="desc" defaultValue={task.desc} required />
          </label>
          <label>任务类型
            <select value={type} onChange={(event) => setType(event.target.value)}>
              {Object.entries(taskTypes).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            </select>
          </label>
          {type === 'reply' ? <label key="interval">检查间隔（分钟）
            <input name="intervalMinutes" type="number" min="1" defaultValue={task.intervalMinutes ?? 5} required />
          </label> : <StartTimes task={task} multiple={engagement} />}
          {type === 'search' && <label className="wide">搜索关键词
            <input name="keyword" defaultValue={task.keyword} required />
          </label>}
          {type === 'publish' ? (
            <label className="wide">发布前暂停互动（秒）
              <input name="yieldBeforeSeconds" type="number" min="0" max="86399" defaultValue={task.yieldBeforeSeconds ?? 30} required />
            </label>
          ) : engagement && (
            <>
              <label>互动方式
                <select name="actions" defaultValue={task.actions?.join(',') ?? 'like,comment'}>
                  {actionOptions.map(([key, name]) => <option value={key} key={key}>{name}</option>)}
                </select>
              </label>
              {engagementFields.map(([key, label, min, fallback, max]) => (
                <label key={key}>{label}
                  <input name={key} type="number" min={min} max={max}
                    placeholder={fallback?.toString()} defaultValue={task[key]} required={key === 'postCount'} />
                </label>
              ))}
            </>
          )}
        </fieldset>
        {error && <p className="notice error" role="alert">{error}</p>}
        <div className="editor-footer">
          <button type="button" disabled={saving} onClick={onClose}>取消</button>
          <button className="primary" type="submit" disabled={saving}>{saving ? '保存中…' : '保存任务'}</button>
        </div>
      </form>
    </dialog>
  );
}
