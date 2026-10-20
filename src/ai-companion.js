const POSITION_KEY = 'shixu-ai-companion-position-v1';
const MARGIN = 12;
const DRAG_THRESHOLD = 6;

/** Wire a draggable launcher to one native dialog without touching chat state. */
export function createAiCompanion({ button, drawer, closeButton, onOpen = () => {}, onClose = () => {} }) {
  const doc = button.ownerDocument;
  const win = doc.defaultView;
  const listeners = [];
  let disposed = false;
  let opened = drawer.open;
  let gesture = null;
  let position = null;
  let suppressClick = false;
  if (!drawer.id) {
    let suffix = 1;
    while (doc.getElementById(`ai-companion-drawer-${suffix}`)) suffix++;
    drawer.id = `ai-companion-drawer-${suffix}`;
  }
  button.setAttribute('aria-controls', drawer.id);
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', String(opened));
  const originalDescription = button.getAttribute('aria-description');

  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    listeners.push(() => target.removeEventListener(type, handler, options));
  }

  function savePosition() {
    try { win.localStorage.setItem(POSITION_KEY, JSON.stringify(position)); } catch { /* Storage is optional. */ }
  }

  function place(x, y) {
    const rect = button.getBoundingClientRect();
    position = {
      x: Math.max(MARGIN, Math.min(x, Math.max(MARGIN, win.innerWidth - rect.width - MARGIN))),
      y: Math.max(MARGIN, Math.min(y, Math.max(MARGIN, win.innerHeight - rect.height - MARGIN))),
    };
    Object.assign(button.style, {
      left: `${position.x}px`, top: `${position.y}px`, right: 'auto', bottom: 'auto',
    });
  }

  try {
    const saved = JSON.parse(win.localStorage.getItem(POSITION_KEY));
    if (saved && typeof saved === 'object' && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      place(saved.x, saved.y);
    }
  } catch { /* Malformed or unavailable storage must never block the launcher. */ }

  function finishedClose() {
    if (!opened) return;
    opened = false;
    button.setAttribute('aria-expanded', 'false');
    button.focus({ preventScroll: true });
    onClose();
  }

  function open() {
    if (disposed || drawer.open) return;
    drawer.showModal();
    opened = true;
    button.setAttribute('aria-expanded', 'true');
    const focusTarget = drawer.querySelector('#chatInput:not(:disabled):not([hidden])')
      || drawer.querySelector('input:not(:disabled):not([type="hidden"]), textarea:not(:disabled), select:not(:disabled), button:not(:disabled)');
    focusTarget?.focus({ preventScroll: true });
    onOpen();
  }

  function close() {
    if (disposed) return;
    if (drawer.open) drawer.close();
    finishedClose();
  }

  function finishGesture(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    const current = gesture;
    gesture = null;
    button.removeAttribute('data-dragging');
    if (current.dragged) {
      suppressClick = true;
      savePosition();
    }
    try {
      if (button.hasPointerCapture(current.id)) button.releasePointerCapture(current.id);
    } catch { /* Capture may already have been released by the browser. */ }
  }

  listen(button, 'pointerdown', event => {
    if (disposed || gesture || event.isPrimary === false || event.button !== 0) return;
    suppressClick = false;
    const rect = button.getBoundingClientRect();
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, dragged: false };
    try { button.setPointerCapture(event.pointerId); } catch { /* Window listeners still clean up. */ }
  });
  listen(win, 'pointermove', event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    gesture.lastX = event.clientX;
    gesture.lastY = event.clientY;
    if (!gesture.dragged && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    gesture.dragged = true;
    suppressClick = true;
    button.setAttribute('data-dragging', 'true');
    if (event.cancelable) event.preventDefault();
    place(gesture.left + dx, gesture.top + dy);
  }, { passive: false });
  listen(win, 'pointerup', finishGesture);
  listen(win, 'pointercancel', finishGesture);
  listen(button, 'lostpointercapture', finishGesture);
  listen(button, 'click', event => {
    // Keyboard activation has detail=0 and remains available after a drag.
    if ((suppressClick || gesture?.dragged) && event.detail !== 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    open();
  }, true);
  listen(button, 'dragstart', event => event.preventDefault());
  listen(closeButton, 'click', event => { event.preventDefault(); close(); });
  listen(drawer, 'cancel', event => { event.preventDefault(); close(); });
  listen(drawer, 'close', () => { if (!drawer.open) finishedClose(); });
  listen(drawer, 'click', event => {
    if (event.target !== drawer) return;
    const rect = drawer.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
  });
  listen(win, 'resize', () => {
    if (!position) return;
    place(position.x, position.y);
    // Rebase an active gesture after a viewport change to avoid a jump.
    if (gesture) {
      gesture.left = position.x;
      gesture.top = position.y;
      gesture.x = gesture.lastX ?? gesture.x;
      gesture.y = gesture.lastY ?? gesture.y;
    }
    savePosition();
  });

  return {
    open,
    close,
    isOpen: () => drawer.open,
    setBusy(busy) {
      if (disposed) return;
      button.dataset.busy = String(Boolean(busy));
      if (busy) button.setAttribute('aria-description', 'AI 正在处理，请稍候；仍可打开聊天');
      else if (originalDescription === null) button.removeAttribute('aria-description');
      else button.setAttribute('aria-description', originalDescription);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.forEach(remove => remove());
      if (gesture) finishGesture({ pointerId: gesture.id });
    },
  };
}
