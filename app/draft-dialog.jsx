import { useEffect, useRef, useState } from 'react';

export function DraftDialog({ report, position, url, onSave, onClose }) {
  const dialog = useRef(null);
  const cover = report.result.covers[position];
  const titles = [...new Set([cover.title, ...(cover.titles || [])])];
  const photos = [null, ...(report.variants[position] || [])];
  const [title, setTitle] = useState('');
  const [body, setBody] = useState(cover.body);
  const [images, setImages] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  function toggle(photo) {
    setImages(previous => previous.includes(photo)
      ? previous.filter(item => item !== photo)
      : [...previous, photo]);
  }

  async function save(event) {
    event.preventDefault();
    if (saving || !images.length || !title.trim()) return;
    setSaving(true);
    setError('');
    try {
      await onSave({ id: report.id, position, version: report.versions[position], title, body, images });
      onClose();
    } catch (problem) {
      setError(problem.message);
      setSaving(false);
    }
  }

  return (
    <dialog ref={dialog} className="draft-dialog" aria-labelledby="draft-heading"
      onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
      <form className="editor" onSubmit={save}>
        <div className="editor-heading">
          <h2 id="draft-heading">保存小红书视频草稿</h2>
          <button type="button" className="icon-button close" aria-label="关闭" disabled={saving} onClick={onClose}>×</button>
        </div>
        <fieldset disabled={saving}>
          <legend>选择标题</legend>
          {titles.map(choice => (
            <label key={choice} className="draft-choice">
              <input type="radio" name="title" checked={choice === title} onChange={() => setTitle(choice)} />
              {choice}
            </label>
          ))}
          <input type="text" aria-label="编辑标题" placeholder="选择上方标题，或直接输入" required
            value={title} onChange={event => setTitle(event.target.value)} />
        </fieldset>
        <fieldset disabled={saving}>
          <legend>选择图片 · {images.length} 张</legend>
          <small>按勾选顺序传入手机相册，使用「一键成片 → 原片卡点」生成视频。</small>
          <div className="draft-photos">
            {photos.map((photo, index) => {
              const order = images.indexOf(photo) + 1;
              return <label key={photo ?? 'original'}>
                <img src={photo === null ? url : url + '&variant=' + photo} alt="" loading="lazy" />
                <input type="checkbox" checked={order > 0} onChange={() => toggle(photo)} />
                {index ? '变体 ' + index : '原图'}
                {order > 0 && <span>{order}</span>}
              </label>;
            })}
          </div>
        </fieldset>
        <label>正文（可选）
          <textarea disabled={saving} rows={4} value={body} onChange={event => setBody(event.target.value)} />
        </label>
        {error && <p role="alert" className="notice error">{error}</p>}
        {saving && <p role="status">正在手机上生成视频并存草稿，请勿切换应用。</p>}
        <div className="editor-footer">
          <button type="button" disabled={saving} onClick={onClose}>取消</button>
          <button className="primary" disabled={saving || !images.length || !title.trim()}>
            {saving ? '保存中…' : '保存到手机草稿箱'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
