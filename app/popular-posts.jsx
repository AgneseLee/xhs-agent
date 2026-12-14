'use client';

import { useEffect, useState } from 'react';

const capturedTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
});

export function PopularPosts({ request }) {
  const [posts, setPosts] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    request('/api/popular', { signal: controller.signal })
      .then(({ posts }) => { if (!controller.signal.aborted) setPosts(posts); })
      .catch((error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [request]);

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>热门帖子</h1>
          <p className="muted">点赞超过 1,000 · 评论超过 300</p>
        </div>
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
      {!error && !posts && <p className="panel popular-empty" role="status">正在读取热门帖子…</p>}
      {posts?.length === 0 && <p className="panel popular-empty">暂无热门帖子</p>}
      {posts?.length > 0 && <div className="panel popular-list">
        {posts.map((post) => <PopularPost key={post.id} post={post} />)}
      </div>}
    </>
  );
}

function PopularPost({ post }) {
  const [expanded, setExpanded] = useState(false);
  const screenshot = `/api/popular?image=${encodeURIComponent(post.id)}`;
  return (
    <details className="popular-post" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>
        <strong>{post.title}</strong>
        <span className="popular-meta">
          <span>{post.author}</span>
          <span>点赞 ≥ {post.likes.toLocaleString('zh-CN')}</span>
          <span>评论 ≥ {post.comments.toLocaleString('zh-CN')}</span>
          <time dateTime={new Date(post.capturedAt).toISOString()}>{capturedTime.format(post.capturedAt)}</time>
        </span>
      </summary>
      {expanded && <div className="popular-content">
        <p>{post.text}</p>
        <a href={screenshot} aria-label={`打开「${post.title}」原图`} target="_blank" rel="noreferrer">
          <img src={screenshot} alt="帖子详情截图" loading="lazy" />
        </a>
      </div>}
    </details>
  );
}
