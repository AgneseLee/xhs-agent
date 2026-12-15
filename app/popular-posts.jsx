'use client';

import { useEffect, useRef, useState } from 'react';

const capturedTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
});

export function PopularPosts({ request }) {
  const [posts, setPosts] = useState(null);
  const [error, setError] = useState('');
  const [selectedPost, setSelectedPost] = useState(null);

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
      {posts?.length > 0 && <div className="popular-list">
        {posts.map((post) => <PopularPost key={post.id} post={post} onOpen={setSelectedPost} />)}
      </div>}
      {selectedPost && <PopularPostDialog post={selectedPost} onClose={() => setSelectedPost(null)} />}
    </>
  );
}

function postScreenshot(id) {
  return `/api/popular?image=${encodeURIComponent(id)}`;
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
        <h2 id="popular-post-title">{post.title}</h2>
        <button type="button" className="icon-button close" aria-label="关闭" onClick={close}>×</button>
      </div>
      <div className="popular-content">
        <div className="popular-meta">
          <span>{post.author}</span>
          <time dateTime={new Date(post.capturedAt).toISOString()}>{capturedTime.format(post.capturedAt)}</time>
        </div>
        <PopularPostCounts post={post} />
        <p>{post.text}</p>
        <a href={screenshot} aria-label={`打开「${post.title}」原图`} target="_blank" rel="noreferrer">
          查看原图
        </a>
        <img src={screenshot} alt="帖子详情截图" />
      </div>
    </dialog>
  );
}
