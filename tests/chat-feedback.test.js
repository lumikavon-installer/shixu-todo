import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createChatFeedback } from '../src/chat-feedback.js';

function setup(t) {
  const dom = new JSDOM('<section><div id="messages"></div></section><p id="status"></p>');
  const { window: win } = dom;
  const doc = win.document;
  const messages = doc.querySelector('#messages');
  const surface = messages.parentElement;
  const status = doc.querySelector('#status');
  let time = 1000, nextId = 0;
  const timers = new Map();
  win.setInterval = callback => { const id = nextId++; timers.set(id, callback); return id; };
  win.clearInterval = id => timers.delete(id);
  Object.defineProperty(surface, 'scrollHeight', { value: 320 });
  const feedback = createChatFeedback({ messages, surface, status, now: () => time });
  t.after(() => { feedback.stop(); win.close(); });
  return {
    feedback, messages, surface, status, timers,
    text: selector => messages.querySelector(selector).textContent,
    advance(ms) { time += ms; [...timers.values()].forEach(callback => callback()); },
  };
}

test('waiting bubble appears immediately, scrolls into view and hides decorative updates from assistive tech', t => {
  const u = setup(t); u.feedback.start();
  assert.equal(u.messages.querySelectorAll('#chatPending').length, 1);
  assert.equal(u.messages.querySelectorAll('.chat-thinking-dots > span').length, 3);
  assert.equal(u.messages.querySelector('.chat-thinking-dots').getAttribute('aria-hidden'), 'true');
  assert.equal(u.messages.querySelector('.chat-pending-elapsed').getAttribute('aria-hidden'), 'true');
  assert.equal(u.messages.querySelector('.chat-pending-label').getAttribute('role'), 'status');
  assert.equal(u.text('.chat-pending-label'), '正在等待回复');
  assert.equal(u.text('.chat-pending-elapsed'), '已等待 0 秒');
  assert.equal(u.surface.scrollTop, 320);
  assert.equal(u.timers.size, 1);
});

test('elapsed time uses the clock, with honest slow-response hints at 10 and 20 seconds', t => {
  const u = setup(t); u.feedback.start();
  u.advance(9999);
  assert.equal(u.text('.chat-pending-elapsed'), '已等待 9 秒');
  assert.equal(u.text('.chat-pending-label'), '正在等待回复');
  u.advance(1);
  assert.equal(u.text('.chat-pending-label'), '仍在等待服务回复');
  assert.equal(u.status.textContent, '仍在等待服务回复');
  u.advance(10000);
  assert.equal(u.text('.chat-pending-label'), '服务响应较慢，请稍候');
  assert.match(u.text('.chat-pending-hint'), /请求超时/);
  // Throttled/background timers do not under-report duration by counting ticks.
  u.advance(45000);
  assert.equal(u.text('.chat-pending-elapsed'), '已等待 65 秒');
  assert.equal(u.text('.chat-pending-label'), '服务响应较慢，请稍候');
});

test('only elapsed text updates each second and scrolling does not fight reading older messages', t => {
  const u = setup(t); u.feedback.start();
  const label = u.messages.querySelector('.chat-pending-label');
  const labelText = label.firstChild;
  const statusText = u.status.firstChild;
  u.surface.scrollTop = 12;
  u.advance(1000);
  assert.equal(label.firstChild, labelText);
  assert.equal(u.status.firstChild, statusText);
  assert.equal(u.text('.chat-pending-elapsed'), '已等待 1 秒');
  assert.equal(u.surface.scrollTop, 12);
});

test('stop clears even timer id zero, removes placeholder only, and cannot overwrite terminal status', t => {
  const u = setup(t);
  const reply = u.messages.ownerDocument.createElement('div'); reply.textContent = '真实消息';
  u.messages.append(reply); u.feedback.start(); u.feedback.stop(); u.feedback.stop();
  assert.equal(u.timers.size, 0);
  assert.equal(u.messages.querySelector('#chatPending'), null);
  assert.equal(u.messages.textContent, '真实消息');
  u.status.textContent = '请求失败，请重试'; u.advance(30000);
  assert.equal(u.status.textContent, '请求失败，请重试');
});

test('restarting replaces an old placeholder and resets its clock without leaking timers', t => {
  const u = setup(t); u.feedback.start(); u.advance(24000); u.feedback.start();
  assert.equal(u.messages.querySelectorAll('#chatPending').length, 1);
  assert.equal(u.text('.chat-pending-elapsed'), '已等待 0 秒');
  assert.equal(u.text('.chat-pending-label'), '正在等待回复');
  assert.equal(u.timers.size, 1);
});
