import { useEffect, useRef, useState } from 'react';
import { ConfirmationDialog } from './confirmation-dialog.jsx';

function StoryChoices({ stories, busy, start }) {
  const [choice, setChoice] = useState(0);
  return <>
    <fieldset disabled={busy}>
      <legend>选择分镜</legend>
      {stories.choices.map(({ title, steps }, index) => (
        <label className="story-choice" key={index}>
          <input type="radio" name="story" checked={choice === index} onChange={() => setChoice(index)} />
          <span><b>{title}</b><small>{steps.join(' → ')}</small></span>
        </label>
      ))}
    </fieldset>
    <div className="editor-footer">
      <button disabled={busy} onClick={() => start('stories')}>换一批</button>
      <button disabled={busy} className="primary" onClick={() => start('gif', { choice, batch: stories.batch })}>
        生成所选动图
      </button>
    </div>
  </>;
}

export function CoverAnimation({ studio, position, variant, url, drawing, history, onClose }) {
  const dialog = useRef(null);
  const [removing, setRemoving] = useState(null);
  const { report, busy } = studio;
  const { id, versions, variants, result } = report;
  const version = versions[position];
  const source = variant === null ? '原图' : '变体 ' + (variants[position].indexOf(variant) + 1);
  const cover = result.covers[position];
  const stories = cover.stories?.[variant ?? 'original'];
  const start = (action, options) => studio.start({ id, position, version, variant, action, ...options });

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  return <dialog ref={dialog} className="draft-dialog animation-dialog" aria-labelledby="gif-title" onCancel={onClose}>
    <div className="editor">
      <div className="editor-heading">
        <h2 id="gif-title">{drawing ? '创作过程 GIF' : '生成动图'} · {source}</h2>
        <button className="icon-button close" aria-label="关闭" onClick={onClose}>×</button>
      </div>
      <div className="gif-source">
        <img src={url} alt={source} />
        <div><b>{cover.title}</b><small>{drawing
          ? '从白纸起稿，逐步叠加彩铅和透明水彩。绘制 16 秒，成图停留 2.4 秒后循环。'
          : '从这张图开始，动作原路返回，每 3 秒循环一次。'}</small></div>
      </div>
      {drawing && !busy && !history.some(item => item.version === version) &&
        <button onClick={() => start('gif', { kind: 'drawing' })}>生成创作过程 GIF</button>}
      {!drawing && (stories ? <StoryChoices key={stories.batch} stories={stories} busy={busy} start={start} /> :
        !busy && <button onClick={() => start('stories')}>生成 3 个分镜</button>)}
      {report.active && <p role="status" className="notice">{report.progress}，可关闭后再查看。</p>}
      {(studio.error || report.error) && <p role="alert" className="notice error">{studio.error || report.error}</p>}
      {history.length > 0 && <h2>动图历史 · {history.length}</h2>}
      {history.map(item => {
        const src = `/api/studio?id=${id}&gif=${item.id}`;
        const archived = item.version !== version;
        return <div className="gif-entry" key={item.id}>
          <a href={src} target="_blank" rel="noreferrer"><img loading="lazy" src={src} alt={item.story.title} /></a>
          <div>
            <b>{item.story.title}</b>
            <small>{archived && (item.variant === null ? '旧版原图 · ' : '旧版变体 · ')}
              {new Date(item.created).toLocaleString('zh-CN')}</small>
            <small>{item.story.steps.join(' → ')}</small>
            <div className="cover-actions">
              <a href={src} download={`${cover.title}-${item.story.title}-${item.id}.gif`}>下载 GIF</a>
              {!archived && <button disabled={busy} onClick={() => start('gif', { retry: item.id })}>重新生成</button>}
              <button className="danger" disabled={busy} onClick={() => setRemoving(item)}>删除</button>
            </div>
          </div>
        </div>;
      })}
    </div>
    {removing && <ConfirmationDialog title="删除这张动图？" message={`将永久删除「${removing.story.title}」的这次生成结果。`}
      onClose={() => setRemoving(null)} onConfirm={() => studio.deleteAnimation(removing.id)} />}
  </dialog>;
}
