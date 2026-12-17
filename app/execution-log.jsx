import { useRef } from 'react';

export function ExecutionLog({ entries = [] }) {
  const drawer = useRef(null);

  return (
    <>
      <button type="button" className="toolbar-menu" aria-haspopup="dialog"
        onClick={() => drawer.current.showModal()}>执行日志</button>
      <dialog className="execution-log" ref={drawer} aria-labelledby="log-title"
        onClick={(event) => {
          if (event.target === event.currentTarget) drawer.current.close();
        }}>
        <div className="log-content">
          <div className="panel-heading">
            <h2 id="log-title">执行日志</h2>
            <button type="button" className="icon-button close" aria-label="关闭执行日志"
              onClick={() => drawer.current.close()}>×</button>
          </div>
          <ol>
            {!entries.length && <li className="muted">暂无执行记录</li>}
            {entries.map(({ id, time, kind, title, body, comment }) => (
              <li key={id}>
                <time>{time}</time> <strong className={kind}>[{kind}]</strong>
                <p title={[title, body].filter(Boolean).join(' - ')}>{title}{title && body && ' - '}{body}</p>
                {comment && <blockquote>{comment}</blockquote>}
              </li>
            ))}
          </ol>
        </div>
      </dialog>
    </>
  );
}
