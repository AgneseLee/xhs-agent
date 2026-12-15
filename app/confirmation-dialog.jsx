'use client';

import { useEffect, useRef } from 'react';

export function ConfirmationDialog({ title, message, onConfirm, onClose }) {
  const dialog = useRef(null);
  const cancelButton = useRef(null);

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    cancelButton.current.focus();
    return () => element.close();
  }, []);

  function close() {
    dialog.current.close();
    onClose();
  }

  return (
    <dialog ref={dialog} aria-labelledby="confirmation-title" aria-describedby="confirmation-message"
      onCancel={(event) => { event.preventDefault(); close(); }}>
      <div className="editor">
        <div className="editor-heading">
          <h2 id="confirmation-title">{title}</h2>
          <button type="button" className="icon-button close" aria-label="关闭" onClick={close}>×</button>
        </div>
        <p id="confirmation-message" className="confirmation-message">{message}</p>
        <div className="editor-footer">
          <button ref={cancelButton} type="button" onClick={close}>取消</button>
          <button type="button" className="primary" onClick={() => { close(); onConfirm(); }}>确定</button>
        </div>
      </div>
    </dialog>
  );
}
