import { useEffect, useState } from 'react';

export function useStudio(request) {
  const [history, setHistory] = useState([]);
  const [id, setId] = useState('');
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const active = history.find(entry => entry.active);

  useEffect(() => {
    if (sending) return;
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const data = await request('/api/studio?id=' + id, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setHistory(data.history);
        setReport(data.report);
        setError('');
        if (data.history.some(entry => entry.active)) timer = setTimeout(load, 3000);
      } catch (problem) {
        if (controller.signal.aborted) return;
        setError(problem.message);
        timer = setTimeout(load, 5000);
      }
    }
    load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [request, id, sending]);

  async function start(job) {
    setSending(true);
    setError('');
    try {
      const data = await request('/api/studio', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(job),
      });
      setHistory(data.history);
      setReport(data.report);
      setId(data.report.id);
      if (!job.id) window.scrollTo(0, 0);
    } catch (problem) {
      setError(problem.message);
    } finally {
      setSending(false);
    }
  }

  return { history, id, setId, report: report?.id === id ? report : null, start, error, active, busy: sending || Boolean(active) };
}

export function ReportPicker({ studio }) {
  if (!studio.history.length) return null;
  return (
    <select className="report-picker" aria-label="历史报告" value={studio.id}
      onChange={event => studio.setId(event.target.value)}>
      <option value="">历史报告（{studio.history.length}）</option>
      {studio.history.map(({ id, name, active, error, count, created }) => (
        <option key={id} value={id}>
          {active ? '进行中 · ' : ''}{name || (error ? '分析中断' : '图文分析')} · {count} 篇 · {new Date(created).toLocaleString('zh-CN')}
        </option>
      ))}
    </select>
  );
}

export function Inspiration({ studio, posts, onOpen }) {
  const { report, start, busy } = studio;
  if (!report) return <p role="status">正在读取报告…</p>;
  const { id, ids, result, active, progress, error, notes, versions } = report;
  const byId = new Map(posts.map(post => [post.id, post]));
  const sources = ids.map(key => byId.get(key));

  function references(numbers) {
    return <div className="report-sources">
      {numbers.map(number => {
        const post = sources[number - 1];
        return post && <button key={number} type="button" title={post.title}
          onClick={() => onOpen(post)}>素材 {number}</button>;
      })}
    </div>;
  }

  return (
    <article className="inspiration">
      {active && <p className="notice" role="status">{progress}，可离开页面，稍后从历史报告查看。</p>}
      {error && <div className="notice error" role="alert">
        {error} {!result && <button disabled={busy} onClick={() => start({ id })}>重试分析</button>}
      </div>}
      {result && <>
        <section>
          <h2>爆款拆解</h2>
          <div className="report-grid">
            {result.insights.map(({ finding, sources }, index) => (
              <div className="panel insight" key={index}>
                <h3>{['画面焦点', '情绪共鸣', '文案互动'][index]}</h3>
                <p>{finding}</p>
                {references(sources)}
              </div>
            ))}
          </div>
        </section>
        <section>
          <h2>原创宠物封面</h2>
          <div className="report-grid">
            {result.covers.map((cover, position) => {
              const url = versions[position] && `/api/studio?id=${id}&cover=${position}&v=${versions[position]}`;
              return (
                <div key={position} className="panel concept">
                  <strong>{cover.direction}</strong>
                  <h3>{cover.title}</h3>
                  {url && <a href={url} target="_blank" rel="noreferrer">
                    <img src={url} alt={cover.title} />
                  </a>}
                  <div className="cover-actions">
                    <button className={url ? '' : 'primary'} disabled={busy} onClick={() => start({ id, position })}>
                      {url ? '重新生成' : '生成封面'}
                    </button>
                    {url && <a href={url} download={cover.title + '.png'}>下载 PNG</a>}
                  </div>
                  <p className="post-copy">{cover.body}</p>
                  <p><b>融合思路</b> {cover.fusion}</p>
                  {references(cover.sources)}
                  <p><b>构图与配色</b> {cover.composition}</p>
                  <details><summary>生图提示词</summary><p>{cover.prompt}</p></details>
                </div>
              );
            })}
          </div>
        </section>
        <section>
          <h2>选题方向</h2>
          <ol className="panel report-topics">
            {result.topics.map((topic, index) => (
              <li key={index}>
                <h3>{topic.title}</h3>
                <p>{topic.hook}</p>
                <p className="muted">{topic.composition}</p>
                {references(topic.sources)}
              </li>
            ))}
          </ol>
        </section>
        <details className="panel source-notes">
          <summary>逐篇分析 · {notes.length} 篇</summary>
          <p className="muted">依据详情截图和可读正文分析。视频帧可能与发布封面不同。</p>
          {notes.map((note, index) => (
            <section key={note.id}>
              {references([index + 1])}
              <h3>{sources[index]?.title}</h3>
              <p><b>画面</b> {note.visual}</p>
              <p><b>情绪</b> {note.emotion}</p>
              <p><b>文案</b> {note.copy}</p>
              <p><b>可借鉴</b> {note.material}</p>
              {note.limitation && <p className="muted">{note.limitation}</p>}
            </section>
          ))}
        </details>
      </>}
    </article>
  );
}
