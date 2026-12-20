'use client';

import { useEffect, useRef, useState } from 'react';
import { animals, animalLimit } from '../src/animals.mjs';
import { ConfirmationDialog } from './confirmation-dialog.jsx';
import { Inspiration, ReportPicker, useStudio } from './inspiration.jsx';

const capturedTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
});

function AnalyzePosts({ studio, checked, deleting }) {
  const [selection, setSelection] = useState('');
  const [custom, setCustom] = useState('');
  const animal = selection === 'custom' ? custom.trim() : selection || null;
  const disabled = !checked.size || studio.busy || deleting;
  return <>
    {checked.size > 0 && <>
      <label>本轮主角
        <select value={selection} disabled={disabled} onChange={event => setSelection(event.target.value)}>
          <option value="">自动选择</option>
          {animals.map(name => <option key={name}>{name}</option>)}
          <option value="custom">自定义</option>
        </select>
      </label>
      {selection === 'custom' && <input type="text" aria-label="自定义动物" placeholder="例如，戴眼镜的水豚"
        disabled={disabled} value={custom} maxLength={animalLimit} onChange={event => setCustom(event.target.value)} />}
    </>}
    <button className="primary" disabled={disabled || animal === ''}
      onClick={() => studio.start({ posts: [...checked], animal })}>分析爆款</button>
  </>;
}

export function PopularPosts({ request }) {
  const studio = useStudio(request);
  const [checked, setChecked] = useState(new Set());
  const [posts, setPosts] = useState(null);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [selectedPost, setSelectedPost] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    request('/api/popular', { signal: controller.signal })
      .then(({ posts }) => { if (!controller.signal.aborted) setPosts(posts); })
      .catch((error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [request]);

  function toggle(id) {
    const next = new Set(checked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setChecked(next);
  }

  async function deletePost(id) {
    setDeleting(true);
    setError('');
    try {
      await request('/api/popular', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
      });
      setPosts(current => current.filter(post => post.id !== id));
      setChecked(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    } catch (problem) {
      setError(problem.message);
    } finally {
      setDeleting(false);
    }
  }

  const all = checked.size === posts?.length;
  return (
    <>
      <div className="page-heading popular-heading">
        <div>
          {studio.id && <button className="back-posts" onClick={() => studio.setId('')}>← 热门帖子</button>}
          <h1>{studio.id ? studio.report?.result?.name || '爆款分析' : '热门帖子'}</h1>
          <p className="muted">{studio.id ? '宠物插画创作报告' : '点赞超过 1,000 · 评论超过 300'}
            {studio.report?.animal && ` · 本轮主角 ${studio.report.animal}`}</p>
        </div>
        <div className="panel-actions">
          {studio.report && <button className="danger" disabled={studio.report.active}
            onClick={() => setConfirmation({
              title: '删除这份报告？',
              message: '将永久删除报告、封面、所有变体和动图历史。保留热门帖子和已保存的手机草稿。',
              onConfirm: studio.deleteReport,
            })}>删除报告</button>}
          <ReportPicker studio={studio} />
        </div>
      </div>
      {(error || studio.error) && <p className="notice error" role="alert">{error || studio.error}</p>}
      {!error && !posts && <p className="panel popular-empty" role="status">正在读取热门帖子…</p>}
      {studio.active && studio.active.id !== studio.id && <button className="notice"
        onClick={() => studio.setId(studio.active.id)}>查看进行中的任务 →</button>}
      {studio.id && posts && <Inspiration key={studio.id} studio={studio} posts={posts} onOpen={setSelectedPost} />}
      {!studio.id && posts?.length === 0 && <p className="panel popular-empty">暂无热门帖子</p>}
      {!studio.id && posts?.length > 0 && <>
        <div className="panel analysis-bar">
          <label><input type="checkbox" checked={all}
            onChange={() => setChecked(all ? new Set() : new Set(posts.map(post => post.id)))} /> 全选</label>
          <span className="muted">已选 {checked.size} / {posts.length} 篇</span>
          {checked.size > 0 && !all && <button className="clear-posts" onClick={() => setChecked(new Set())}>清空</button>}
          <AnalyzePosts studio={studio} checked={checked} deleting={deleting} />
        </div>
        <div className="popular-list">
          {posts.map(post => (
            <div className="post-choice" key={post.id}>
              <input type="checkbox" aria-label={`选择「${post.title}」`} checked={checked.has(post.id)}
                onChange={() => toggle(post.id)} />
              <PopularPost post={post} onOpen={setSelectedPost} />
              <button type="button" className="icon-button close danger" disabled={deleting}
                title="删除帖子" aria-label={`删除帖子「${post.title}」`}
                onClick={() => setConfirmation({
                  title: '删除这篇热门帖子？',
                  message: `将永久删除本地收藏「${post.title}」及截图。历史报告保留分析，但无法再查看原帖。`,
                  onConfirm: () => deletePost(post.id),
                })}>×</button>
            </div>
          ))}
        </div>
      </>}
      {confirmation && <ConfirmationDialog {...confirmation} onClose={() => setConfirmation(null)} />}
      {selectedPost && <PopularPostDialog post={selectedPost} onClose={() => setSelectedPost(null)} />}
    </>
  );
}

function postScreenshot(id) {
  return `/api/popular?image=${encodeURIComponent(id)}`;
}

function postDialogContent({ title, text }) {
  // The archive joins the feed label with the detail text.
  const prefix = `${title}\n`;
  if (!text.startsWith(prefix)) return { title, body: text === title ? '' : text };

  const detail = text.slice(prefix.length);
  const [heading, ...lines] = detail.split(/\r?\n/u);
  if (heading && (title === heading || title.startsWith(`${heading} `) || title.startsWith(`${heading}…#`))) {
    const bodyStart = lines.findIndex((line) => line !== heading);
    if (bodyStart === -1) return { title, body: '' };
    return { title: heading, body: lines.slice(bodyStart).join('\n') };
  }

  const excerpt = detail.replace(/(?:\.\.\.|…)\s*展开$/u, '');
  if (excerpt && excerpt !== detail && title.startsWith(excerpt)) return { title, body: '' };

  return { title, body: detail.startsWith(`${title} `) ? detail.slice(title.length + 1) : detail };
}

function PopularPostCounts({ post }) {
  return (
    <span className="popular-meta">
      <span>点赞 ≥ {post.likes.toLocaleString('zh-CN')}</span>
      <span>评论 ≥ {post.comments.toLocaleString('zh-CN')}</span>
    </span>
  );
}

function PopularPost({ post, onOpen }) {
  return (
    <button type="button" className="panel popular-post" aria-haspopup="dialog" onClick={() => onOpen(post)}>
      <img className="popular-cover" src={postScreenshot(post.id)} alt="" loading="lazy" />
      <span className="popular-caption">
        <strong>{post.title}</strong>
        <PopularPostCounts post={post} />
      </span>
    </button>
  );
}

function PopularPostDialog({ post, onClose }) {
  const dialog = useRef(null);
  const screenshot = postScreenshot(post.id);
  const { title, body } = postDialogContent(post);

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  function close() {
    dialog.current.close();
    onClose();
  }

  return (
    <dialog ref={dialog} className="popular-dialog" aria-labelledby="popular-post-title"
      onCancel={(event) => { event.preventDefault(); close(); }}>
      <div className="editor-heading popular-dialog-heading">
        <h2 id="popular-post-title">{title}</h2>
        <button type="button" className="icon-button close" aria-label="关闭" onClick={close}>×</button>
      </div>
      <div className="popular-content">
        <div className="popular-meta">
          <span>{post.author}</span>
          <time dateTime={new Date(post.capturedAt).toISOString()}>{capturedTime.format(post.capturedAt)}</time>
        </div>
        <PopularPostCounts post={post} />
        {body && <p>{body}</p>}
        <a href={screenshot} aria-label={`打开「${title}」原图`} target="_blank" rel="noreferrer">
          查看原图
        </a>
        <img src={screenshot} alt="帖子详情截图" />
      </div>
    </dialog>
  );
}
