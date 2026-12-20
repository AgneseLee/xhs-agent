'use client';

import { useRef } from 'react';

export function ActionMenu({ id, label, icon, text, disabled, children }) {
  const trigger = useRef(null);

  function positionMenu(event) {
    if (event.newState !== 'open' || CSS.supports('position-area', 'block-end span-inline-start')) return;
    const menu = event.currentTarget;
    const anchor = trigger.current.getBoundingClientRect();
    const gap = 8;
    const top = anchor.bottom + gap + menu.offsetHeight <= window.innerHeight
      ? anchor.bottom : anchor.top - menu.offsetHeight - 2 * gap;
    const rightEdge = Math.min(anchor.right, window.innerWidth - gap);
    menu.style.top = `${Math.max(0, top)}px`;
    menu.style.left = `${Math.max(gap, rightEdge - menu.offsetWidth)}px`;
    menu.style.visibility = 'visible';
  }

  return (
    <>
      <button ref={trigger} type="button" className={text ? 'menu-trigger toolbar-menu' : 'menu-trigger icon-button'}
        aria-label={label} popoverTarget={id} disabled={disabled}>
        {icon ?? <span className="ellipsis" aria-hidden="true">···</span>}
        {text && <span>{text}</span>}
      </button>
      <div className="action-menu" id={id} popover="auto" aria-label={label} role="group" onToggle={positionMenu}
        onClickCapture={(event) => {
          if (event.target.closest('button:not(:disabled)')) event.currentTarget.hidePopover();
        }}>
        {children}
      </div>
    </>
  );
}
