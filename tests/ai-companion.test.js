import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createAiCompanion } from '../src/ai-companion.js';

const KEY = 'shixu-ai-companion-position-v1';

function setup(t, { saved, unavailable = false, captureFails = false } = {}) {
  const dom = new JSDOM('<button id="launcher">AI</button><dialog id="chat"><button id="dismiss">关闭</button><textarea id="chatInput">保留聊天</textarea></dialog>', { url: 'https://local.test' });
  const { window: win } = dom;
  const doc = win.document;
  const button = doc.querySelector('#launcher');
  const drawer = doc.querySelector('dialog');
  const closeButton = doc.querySelector('#dismiss');
  Object.assign(win, { innerWidth: 800, innerHeight: 600 });
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  button.getBoundingClientRect = () => rect(parseFloat(button.style.left) || 720, parseFloat(button.style.top) || 468, 56, 56);
  drawer.getBoundingClientRect = () => rect(400, 0, 400, 600);
  drawer.showModal = () => drawer.setAttribute('open', '');
  drawer.close = () => {
    drawer.removeAttribute('open');
    drawer.dispatchEvent(new win.Event('close'));
  };
  const captured = new Set();
  button.setPointerCapture = id => { if (captureFails) throw new Error('capture unavailable'); captured.add(id); };
  button.hasPointerCapture = id => captured.has(id);
  button.releasePointerCapture = id => {
    captured.delete(id);
    pointer('lostpointercapture', {}, button);
  };
  if (saved !== undefined) win.localStorage.setItem(KEY, saved);
  if (unavailable) Object.defineProperty(win, 'localStorage', { get() { throw new Error('storage denied'); } });
  let opens = 0, closes = 0;
  const api = createAiCompanion({ button, drawer, closeButton, onOpen: () => opens++, onClose: () => closes++ });
  function pointer(type, values = {}, target = type === 'pointerdown' ? button : win) {
    const event = new win.Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { pointerId: 1, button: 0, isPrimary: true, clientX: 740, clientY: 490 }, values);
    target.dispatchEvent(event);
    return event;
  }
  function click(target = button, values = {}) {
    const event = new win.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...values });
    target.dispatchEvent(event);
    return event;
  }
  t.after(() => { api.dispose(); win.close(); });
  return { win, doc, button, drawer, closeButton, api, captured, pointer, click, counts: () => [opens, closes] };
}

test('native click opens once, focuses chat, and close preserves content and restores focus', t => {
  const u = setup(t);
  assert.equal(u.button.getAttribute('aria-controls'), 'chat');
  assert.equal(u.button.style.left, '');
  u.click(); u.api.open();
  assert.equal(u.api.isOpen(), true);
  assert.equal(u.button.getAttribute('aria-expanded'), 'true');
  assert.equal(u.doc.activeElement.id, 'chatInput');
  u.click(u.closeButton); u.api.close();
  assert.equal(u.button.getAttribute('aria-expanded'), 'false');
  assert.equal(u.doc.activeElement, u.button);
  assert.equal(u.doc.querySelector('#chatInput').value, '保留聊天');
  assert.deepEqual(u.counts(), [1, 1]);
});

test('motion below 6px stays a native click and retains default CSS position', t => {
  const u = setup(t);
  u.pointer('pointerdown');
  u.pointer('pointermove', { clientX: 745 });
  u.pointer('pointerup'); u.click();
  assert.equal(u.api.isOpen(), true);
  assert.equal(u.button.style.left, '');
  assert.equal(u.win.localStorage.getItem(KEY), null);
  assert.equal(u.captured.size, 0);
});

test('6px drag captures pointer, persists position and suppresses its trailing click', t => {
  const u = setup(t);
  u.pointer('pointerdown');
  assert.equal(u.captured.has(1), true);
  u.pointer('pointermove', { clientX: 734 });
  assert.equal(u.button.dataset.dragging, 'true');
  u.pointer('pointerup');
  assert.equal(u.button.style.left, '714px');
  assert.equal(u.button.style.right, 'auto');
  assert.equal(u.button.style.bottom, 'auto');
  assert.equal(u.button.hasAttribute('data-dragging'), false);
  assert.equal(u.click().defaultPrevented, true);
  assert.equal(u.api.isOpen(), false);
  assert.deepEqual(JSON.parse(u.win.localStorage.getItem(KEY)), { x: 714, y: 468 });
  u.pointer('pointerdown'); u.pointer('pointerup'); u.click();
  assert.equal(u.api.isOpen(), true);
});

for (const type of ['pointercancel', 'lostpointercapture']) {
  test(`${type} releases drag state and allows the next activation`, t => {
    const u = setup(t);
    u.pointer('pointerdown'); u.pointer('pointermove', { clientX: 690 });
    u.pointer(type, {}, type === 'lostpointercapture' ? u.button : u.win);
    assert.equal(u.captured.size, 0);
    assert.equal(u.button.hasAttribute('data-dragging'), false);
    const left = u.button.style.left;
    u.pointer('pointermove', { clientX: 30 });
    assert.equal(u.button.style.left, left);
    u.click(); assert.equal(u.api.isOpen(), false);
    u.click(u.button, { detail: 0 });
    assert.equal(u.api.isOpen(), true);
  });
}

test('ignores non-primary, right-button and unrelated pointer events', t => {
  const u = setup(t);
  u.pointer('pointerdown', { isPrimary: false });
  u.pointer('pointermove', { clientX: 10 });
  u.pointer('pointerdown', { button: 2 });
  u.pointer('pointermove', { clientX: 10 });
  assert.equal(u.button.style.left, '');
  u.pointer('pointerdown');
  u.pointer('pointermove', { pointerId: 2, clientX: 10 });
  u.pointer('pointerup', { pointerId: 2 });
  assert.equal(u.captured.has(1), true);
  assert.equal(u.button.style.left, '');
  u.pointer('pointercancel');
});

test('clamps both drag extremes using button dimensions and 12px margin', t => {
  const u = setup(t);
  u.pointer('pointerdown'); u.pointer('pointermove', { clientX: -1000, clientY: -1000 });
  assert.equal(u.button.style.left, '12px'); assert.equal(u.button.style.top, '12px');
  u.pointer('pointermove', { clientX: 3000, clientY: 3000 }); u.pointer('pointerup');
  assert.equal(u.button.style.left, '732px'); assert.equal(u.button.style.top, '532px');
});

test('restored position is clamped again on resize', t => {
  const u = setup(t, { saved: JSON.stringify({ x: 900, y: -10 }) });
  assert.equal(u.button.style.left, '732px'); assert.equal(u.button.style.top, '12px');
  u.win.innerWidth = 300; u.win.innerHeight = 200;
  u.win.dispatchEvent(new u.win.Event('resize'));
  assert.equal(u.button.style.left, '232px');
  assert.deepEqual(JSON.parse(u.win.localStorage.getItem(KEY)), { x: 232, y: 12 });
});

test('resize without a saved position retains default CSS coordinates', t => {
  const u = setup(t);
  u.win.dispatchEvent(new u.win.Event('resize'));
  assert.equal(u.button.style.left, '');
  assert.equal(u.win.localStorage.getItem(KEY), null);
});

test('resize during dragging rebases subsequent movement to the clamped position', t => {
  const u = setup(t);
  u.pointer('pointerdown');
  u.pointer('pointermove', { clientX: 700, clientY: 450 });
  u.win.innerWidth = 300; u.win.innerHeight = 200;
  u.win.dispatchEvent(new u.win.Event('resize'));
  assert.equal(u.button.style.left, '232px');
  assert.equal(u.button.style.top, '132px');
  u.pointer('pointermove', { clientX: 690, clientY: 440 });
  u.pointer('pointerup');
  assert.equal(u.button.style.left, '222px');
  assert.equal(u.button.style.top, '122px');
  assert.equal(u.click().defaultPrevented, true);
});

test('storage write failure cannot interrupt drag cleanup or opening', t => {
  const u = setup(t);
  Object.defineProperty(u.win, 'localStorage', {
    value: { setItem() { throw new Error('quota exceeded'); } },
  });
  u.pointer('pointerdown');
  u.pointer('pointermove', { clientX: 700 });
  u.pointer('pointerup');
  assert.equal(u.captured.size, 0);
  assert.equal(u.button.hasAttribute('data-dragging'), false);
  u.click(u.button, { detail: 0 });
  assert.equal(u.api.isOpen(), true);
});

for (const saved of ['{bad', 'null', '[]', '{"x":"20","y":3}', '{"x":1e999,"y":2}', '{"x":2}']) {
  test(`corrupt position ${saved} cannot block chat`, t => {
    const u = setup(t, { saved });
    assert.equal(u.button.style.left, '');
    u.click(); assert.equal(u.api.isOpen(), true);
  });
}

test('unavailable storage and failed capture still permit dragging, cleanup and chat', t => {
  const u = setup(t, { unavailable: true, captureFails: true });
  u.pointer('pointerdown'); u.pointer('pointermove', { clientX: 700 }); u.pointer('pointerup');
  assert.equal(u.button.style.left, '680px');
  u.click(u.button, { detail: 0 });
  assert.equal(u.api.isOpen(), true);
});

test('Escape cancel, external native close, and backdrop restore launcher focus once', t => {
  const u = setup(t);
  u.api.open();
  const cancel = new u.win.Event('cancel', { cancelable: true });
  u.drawer.dispatchEvent(cancel);
  assert.equal(cancel.defaultPrevented, true);
  assert.equal(u.api.isOpen(), false);
  assert.equal(u.doc.activeElement, u.button);
  u.api.open(); u.drawer.close();
  assert.equal(u.doc.activeElement, u.button);
  u.api.open();
  u.click(u.drawer, { clientX: 450, clientY: 100 });
  u.click(u.doc.querySelector('#chatInput'), { clientX: 100, clientY: 100 });
  assert.equal(u.api.isOpen(), true);
  u.click(u.drawer, { clientX: 100, clientY: 100 });
  assert.equal(u.api.isOpen(), false);
  assert.equal(u.doc.activeElement, u.button);
  assert.deepEqual(u.counts(), [3, 3]);
});

test('busy animation attributes do not disable activation', t => {
  const u = setup(t);
  u.api.setBusy(true);
  assert.equal(u.button.dataset.busy, 'true');
  assert.match(u.button.getAttribute('aria-description'), /AI/);
  assert.equal(u.button.disabled, false);
  u.click(); assert.equal(u.api.isOpen(), true);
  u.click(u.closeButton); assert.equal(u.api.isOpen(), false);
  u.api.setBusy(false);
  assert.equal(u.button.dataset.busy, 'false');
  assert.equal(u.button.hasAttribute('aria-description'), false);
});

test('dispose releases capture and removes all interaction listeners', t => {
  const u = setup(t);
  u.pointer('pointerdown'); u.pointer('pointermove', { clientX: 700 });
  u.api.dispose(); u.api.dispose();
  assert.equal(u.captured.size, 0);
  assert.equal(u.button.hasAttribute('data-dragging'), false);
  const left = u.button.style.left;
  u.pointer('pointermove', { clientX: 10 }); u.click(); u.api.open();
  u.win.innerWidth = 200; u.win.dispatchEvent(new u.win.Event('resize'));
  assert.equal(u.button.style.left, left);
  assert.equal(u.api.isOpen(), false);
  assert.deepEqual(u.counts(), [0, 0]);
});
