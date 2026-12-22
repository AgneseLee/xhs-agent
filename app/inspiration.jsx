import { useEffect, useState } from 'react';
import { ActionMenu } from './action-menu.jsx';
import { ConfirmationDialog } from './confirmation-dialog.jsx';
import { DraftDialog } from './draft-dialog.jsx';
import { CoverAnimation } from './cover-animation.jsx';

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

  async function submit(job, method) {
    setSending(true);
    setError('');
    try {
      const data = await request('/api/studio', {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(job),
      });
      setHistory(data.history);
      setReport(data.report);
      setId(data.report?.id ?? '');
      if (!job.id) window.scrollTo(0, 0);
    } catch (problem) {
      setError(problem.message);
    } finally {
      setSending(false);
    }
  }

  return {
    history, id, setId, report: report?.id === id ? report : null, error, active, busy: sending || Boolean(active),
    start: job => submit(job, 'POST'),
    deleteReport: () => submit({ id, action: 'report' }, 'DELETE'),
    deleteCover: position => submit({ id, position }, 'DELETE'),
    deleteAnimation: animation => submit({ id, action: 'gif', animation }, 'DELETE'),
    async saveDraft(draft) {
      const data = await request('/api/draft', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft),
      });
      setReport(data.report);
    },
  };
}

const reportTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
});

function navigateReports(event) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const menu = event.currentTarget.querySelector('[popover]');
  const items = [...menu.querySelectorAll('button')];
  const index = items.indexOf(event.target);
  if (!menu.matches(':popover-open')) menu.showPopover({ source: event.target });
  const current = menu.querySelector('[aria-current="true"]');
  if (event.key === 'Home') items[0].focus();
  else if (event.key === 'End') items.at(-1).focus();
  else if (index < 0 && current) current.focus();
  else if (event.key === 'ArrowDown') items[(index + 1) % items.length].focus();
  else items.at(index <= 0 ? -1 : index - 1).focus();
}

export function ReportPicker({ studio }) {
  const { history, id, setId } = studio;
  if (!history.length) return null;
  const icon = <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 11a9 9 0 1 1 2.5 7.3M3 5v6h6M12 7v5l3 2" />
  </svg>;
  return (
    <div className="report-picker" onKeyDown={navigateReports}>
      <ActionMenu id="report-history" label="历史报告" icon={icon}
        text={<>历史报告 <b>{history.length}</b></>}>
        {history.map(entry => (
          <button key={entry.id} type="button" aria-current={entry.id === id} onClick={() => setId(entry.id)}>
            <span className="report-info">
              <strong>{entry.name || '图文分析'}</strong>
              <small>{entry.count} 篇素材 · <time title={new Date(entry.created).toLocaleString('zh-CN')}>
                {reportTime.format(entry.created)}
              </time></small>
            </span>
            {entry.active && <span className="report-status">进行中</span>}
            {entry.error && <span className="report-status error">{entry.name ? '有异常' : '分析中断'}</span>}
            {entry.id === id && <span className="report-check" aria-hidden="true" />}
          </button>
        ))}
        {id && <button type="button" className="report-return" onClick={() => setId('')}>← 返回热门帖子</button>}
      </ActionMenu>
    </div>
  );
}

function TitleChoices({ titles }) {
  const [copied, setCopied] = useState('');

  async function copy(title) {
    try {
      await navigator.clipboard.writeText(title);
      setCopied(title);
    } catch {
      setCopied(null);
    }
  }

  return <div className="title-choices">
    {titles.map(title => (
      <div key={title}>
        <span>{title}</span>
        <button onClick={() => copy(title)}>{copied === title ? '已复制' : '复制'}</button>
      </div>
    ))}
    {copied === null && <small role="alert">复制失败，请手动选择标题复制。</small>}
  </div>;
}

function CoverHeader({ studio, position }) {
  const [confirm, setConfirm] = useState(false);
  const { direction, title } = studio.report.result.covers[position];
  return <div className="cover-heading">
    <strong>{direction}</strong>
    <button type="button" className="icon-button close" title="删除封面" aria-label={`删除封面「${title}」`}
      disabled={studio.busy} onClick={() => setConfirm(true)}>×</button>
    {confirm && <ConfirmationDialog title="删除这张封面？"
      message={`将永久删除「${title}」的原图、文案、候选标题、所有变体和动图历史。不会自动补图。`}
      onClose={() => setConfirm(false)} onConfirm={() => studio.deleteCover(position)} />}
  </div>;
}

function CoverImages({ studio, position }) {
  const { report, busy, start } = studio;
  const { id, versions, variants, result, active } = report;
  const { title, titles, draftSavedAt } = result.covers[position];
  const [confirm, setConfirm] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [animation, setAnimation] = useState(null);
  const generate = action => start({ id, position, action });
  if (!versions[position]) {
    return active ? <p className="muted">等待封面生成…</p> :
      <button disabled={busy} onClick={() => generate('cover')}>生成封面</button>;
  }

  const images = variants[position] || [];
  const url = `/api/studio?id=${id}&cover=${position}&v=${versions[position]}`;
  const stories = result.covers[position].stories;
  // Redrawing removes the old variants. Keep their GIFs in the original's history.
  function historyFor(variant, drawing) {
    return report.animations.filter(item => item.position === position && (item.story.kind === 'drawing') === drawing &&
      (item.version === versions[position] ? item.variant === variant : variant === null));
  }
  function animationButtons(variant, src, name) {
    const job = { id, position, variant, version: versions[position] };
    const count = historyFor(variant, false).length;
    const drawings = historyFor(variant, true).length;
    const suggest = !count && !stories?.[variant ?? 'original'];
    return <>
      <button disabled={busy && suggest} aria-label={`${name} · 生成动图，已有 ${count} 张`} onClick={() => {
        setAnimation({ variant, url: src, drawing: false });
        if (suggest) start({ ...job, action: 'stories' });
      }}>{count ? `动图 · ${count}` : '生成动图'}</button>
      <button disabled={busy && !drawings} aria-label={`${name} · 生成创作过程 GIF，已有 ${drawings} 张`} onClick={() => {
        setAnimation({ variant, url: src, drawing: true });
        if (!drawings) start({ ...job, action: 'gif', kind: 'drawing' });
      }}>{drawings ? `创作过程 · ${drawings}` : variant === null ? '生成创作过程 GIF' : '创作过程 GIF'}</button>
    </>;
  }
  return <>
    <a href={url} target="_blank" rel="noreferrer"><img src={url} alt={title} /></a>
    <div className="cover-actions">
      <button disabled={busy} onClick={() => generate('titles')}>生成 5 个标题</button>
      <button disabled={busy} onClick={() => generate('variants')}>生成 3 张变体</button>
    </div>
    <div className="cover-actions">
      {animationButtons(null, url, title)}
    </div>
    <div className="cover-actions">
      <button disabled={busy} onClick={() => titles || images.length || stories ? setConfirm(true) : generate('cover')}>
        重新生成
      </button>
      <a href={url} download={title + '.png'}>下载 PNG</a>
      <button disabled={busy} onClick={() => setDrafting(true)}>存草稿</button>
    </div>
    {draftSavedAt && <small role="status">已存草稿 · {new Date(draftSavedAt).toLocaleString('zh-CN')}</small>}
    {drafting && <DraftDialog report={report} position={position} url={url}
      onSave={studio.saveDraft} onClose={() => setDrafting(false)} />}
    {animation && <CoverAnimation studio={studio} position={position} {...animation}
      history={historyFor(animation.variant, animation.drawing)} onClose={() => setAnimation(null)} />}
    {confirm && <ConfirmationDialog title="重新生成封面？"
      message="重画成功后将清空候选标题、分镜选项和变体。已生成的 GIF 保留在原图的动图历史中。"
      onClose={() => setConfirm(false)} onConfirm={() => generate('cover')} />}
    {titles && <TitleChoices titles={titles} />}
    {images.length > 0 && <div className="cover-variants">
      {images.map((variant, index) => {
        const src = url + '&variant=' + variant;
        const name = `${title}-变体${index + 1}`;
        return <div key={variant}>
          <a href={src} target="_blank" rel="noreferrer"><img src={src} loading="lazy" alt={name} /></a>
          <a href={src} download={name + '.png'} aria-label={'下载' + name}>下载</a>
          {animationButtons(variant, src, name)}
        </div>;
      })}
    </div>}
  </>;
}

export function Inspiration({ studio, posts, onOpen }) {
  const { report, start, busy } = studio;
  if (!report) return <p role="status">正在读取报告…</p>;
  const { id, ids, result, active, progress, error, notes } = report;
  const byId = new Map(posts.map(post => [post.id, post]));
  const sources = ids.map(key => byId.get(key));

  function references(numbers) {
    return <div className="report-sources">
      {numbers.map(number => {
        const post = sources[number - 1];
        if (!post) return <small key={number} className="muted">素材 {number} 已删除</small>;
        return <button key={number} type="button" title={post.title}
          onClick={() => onOpen(post)}>素材 {number}</button>;
      })}
    </div>;
  }

  return (
    <article className="inspiration">
      {active && <p className="notice" role="status">{progress}，可离开页面，稍后从历史报告查看。</p>}
      {error && <div className="notice error" role="alert">
        {error} {!result && (sources.every(Boolean)
          ? <button disabled={busy} onClick={() => start({ id })}>重试分析</button>
          : '部分素材已删除，请返回热门帖子重新选择。')}
      </div>}
      {result && <>
        <section>
          <h2>爆款拆解</h2>
          <div className="report-grid">
            {result.insights.map(({ finding, sources }, index) => (
              <div className="panel insight" key={index}>
                <h3>{['画面焦点', '情绪共鸣', '文案拆解'][index]}</h3>
                <p>{finding}</p>
                {references(sources)}
              </div>
            ))}
          </div>
        </section>
        {result.covers.some(Boolean) && <section>
          <h2>原创宠物封面</h2>
          <div className="report-grid">
            {result.covers.map((cover, position) => cover && (
              <div key={position} className="panel concept">
                <CoverHeader studio={studio} position={position} />
                <h3>{cover.title}</h3>
                <CoverImages studio={studio} position={position} />
                <p className="post-copy">{cover.body}</p>
                <p><b>融合思路</b> {cover.fusion}</p>
                {references(cover.sources)}
                <p><b>构图与配色</b> {cover.composition}</p>
                <details><summary>生图提示词</summary><p>{cover.prompt}</p></details>
              </div>
            ))}
          </div>
        </section>}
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
