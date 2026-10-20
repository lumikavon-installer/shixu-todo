import test from 'node:test';
import assert from 'node:assert/strict';
import { app, flush } from './dom-harness.js';
import { makeEmpty } from '../src/model.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

async function chatUi(t, respond) {
  const requests = [];
  const ui = await app({ state: makeEmpty(), native: async (command, args) => {
    if (command === 'load_state') return { state: makeEmpty(), settings: {}, runtime: { storageWritable: true, warnings: [] } };
    if (command === 'window_is_maximized') return false;
    if (command === 'ai_get_config') return { configured: true, hasApiKey: true, model: 'mock', baseUrl: 'https://example.invalid/v1' };
    if (command === 'ai_chat') {
      // Snapshot the wire payload: later history mutations must not affect assertions.
      requests.push(JSON.parse(JSON.stringify(args)));
      return respond(requests.length);
    }
  } });
  t.after(() => ui.close());
  await ui.click('#aiSprite');
  return { ui, requests };
}

function assertPending(ui) {
  assert.equal(ui.all('#chatPending').length, 1);
  const pending = ui.get('#chatMessages > #chatPending.chat-message.assistant.chat-pending');
  const dots = pending.querySelector('.chat-thinking-dots');
  assert.ok(dots);
  assert.equal(dots.children.length, 3);
  assert.ok([...dots.children].every(child => child.tagName === 'SPAN'));
  assert.equal(pending.querySelector('.chat-pending-label').textContent, '正在等待回复');
  assert.equal(pending.querySelector('.chat-pending-elapsed').textContent, '已等待 0 秒');
  assert.equal(ui.get('#sendChat').disabled, true);
  assert.match(ui.text('#sendChat'), /等待回复/);
  assert.equal(ui.get('#chatForm').getAttribute('aria-busy'), 'true');
  return pending;
}

function assertSettled(ui) {
  assert.equal(ui.all('#chatPending').length, 0);
  assert.equal(ui.all('.chat-pending').length, 0);
  assert.equal(ui.get('#sendChat').disabled, false);
  assert.match(ui.text('#sendChat'), /发送/);
  assert.doesNotMatch(ui.text('#sendChat'), /等待回复/);
  assert.equal(ui.get('#chatForm').getAttribute('aria-busy'), 'false');
  assert.deepEqual(ui.errors, []);
}

function assertMessages(request, expected) {
  assert.deepEqual(request.messages, expected);
  assert.doesNotMatch(JSON.stringify(request.messages), /正在等待回复|已等待|chatPending|chat-pending/);
}

test('chat feedback DOM: pending is immediate and success restores controls without polluting history', async t => {
  const first = deferred(), second = deferred();
  const { ui, requests } = await chatUi(t, number => number === 1 ? first.promise : second.promise);
  await ui.fill('#chatInput', '整理今天的安排');
  // Do not flush first: the bubble and busy state must exist in the submit turn.
  ui.get('#chatForm').requestSubmit();
  assertPending(ui);
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(ui.get('#chatInput').value, '');
  assertMessages(requests[0], [{ role: 'user', content: '整理今天的安排' }]);
  first.resolve({ reply: '先完成今天的重点任务。', actions: [] });
  await flush();
  assertSettled(ui);
  assert.equal(ui.all('#chatMessages .chat-message.assistant').length, 1);
  assert.match(ui.text('#chatMessages .chat-message.assistant'), /先完成今天的重点任务。/);
  assert.doesNotMatch(ui.text('#chatMessages'), /正在等待回复|已等待/);

  await ui.fill('#chatInput', '继续整理');
  await ui.click('#sendChat');
  assertPending(ui);
  assertMessages(requests[1], [
    { role: 'user', content: '整理今天的安排' },
    { role: 'assistant', content: '先完成今天的重点任务。' },
    { role: 'user', content: '继续整理' },
  ]);
  second.resolve({ reply: '已经整理完成。', actions: [] });
  await flush();
  assertSettled(ui);
});

for (const failure of ['rejection', 'invalid response']) {
  test(`chat feedback DOM: ${failure} clears pending and permits a clean retry`, async t => {
    const first = deferred(), retry = deferred();
    const { ui, requests } = await chatUi(t, number => number === 1 ? first.promise : retry.promise);
    await ui.fill('#chatInput', '第一次请求');
    await ui.click('#sendChat');
    assertPending(ui);
    if (failure === 'rejection') first.reject(new Error('模拟服务暂时不可用'));
    else first.resolve({ reply: 42, actions: [] });
    await flush();
    assertSettled(ui);
    assert.equal(ui.all('#chatMessages .chat-message.assistant.error').length, 1);
    assert.match(ui.text('#chatMessages .assistant.error'), failure === 'rejection' ? /模拟服务暂时不可用/ : /格式无效/);

    await ui.fill('#chatInput', '重试请求');
    await ui.click('#sendChat');
    assertPending(ui);
    assert.equal(requests.length, 2);
    assertMessages(requests[1], [
      { role: 'user', content: '第一次请求' },
      { role: 'user', content: '重试请求' },
    ]);
    retry.resolve({ reply: '重试成功', actions: [] });
    await flush();
    assertSettled(ui);
    assert.match(ui.text('#chatMessages .assistant:not(.error)'), /重试成功/);
  });
}

test('chat feedback DOM: repeated Ctrl+Enter and drawer reopen preserve one request, bubble and draft', async t => {
  const response = deferred();
  const { ui, requests } = await chatUi(t, () => response.promise);
  await ui.fill('#chatInput', '快捷键发送');
  ui.get('#chatInput').focus();
  await ui.key('Enter', { ctrlKey: true });
  const pending = assertPending(ui);
  await ui.fill('#chatInput', '尚未发送的下一条草稿');
  await ui.key('Enter', { ctrlKey: true });
  await ui.key('Enter', { ctrlKey: true });
  await ui.click('#sendChat');
  assert.equal(requests.length, 1);
  assert.equal(ui.all('#chatMessages .chat-message.user').length, 1);
  assert.equal(ui.get('#chatInput').value, '尚未发送的下一条草稿');

  await ui.click('#closeAiDrawer');
  assert.equal(ui.open('#aiDrawer'), false);
  assert.equal(ui.get('#chatPending'), pending);
  await ui.click('#aiSprite');
  assert.equal(ui.open('#aiDrawer'), true);
  assert.equal(assertPending(ui), pending);
  assert.equal(ui.get('#chatInput').value, '尚未发送的下一条草稿');
  assert.equal(requests.length, 1);
  assertMessages(requests[0], [{ role: 'user', content: '快捷键发送' }]);

  response.resolve({ reply: '抽屉重开后正常收到回复', actions: [] });
  await flush();
  assertSettled(ui);
  assert.equal(ui.get('#chatInput').value, '尚未发送的下一条草稿');
  assert.match(ui.text('#chatMessages .assistant'), /抽屉重开后正常收到回复/);
});

test('chat feedback DOM: immediately resolved replies leave no stale pending UI and allow the next send', async t => {
  const { ui, requests } = await chatUi(t, number => ({ reply: `即时回复 ${number}`, actions: [] }));
  await ui.fill('#chatInput', '即时请求一');
  ui.get('#chatForm').requestSubmit();
  assertPending(ui);
  await flush();
  assertSettled(ui);
  assert.match(ui.text('#chatMessages'), /即时回复 1/);
  await ui.fill('#chatInput', '即时请求二');
  await ui.click('#sendChat');
  assertSettled(ui);
  assert.equal(requests.length, 2);
  assert.equal(ui.all('#chatMessages .assistant').length, 2);
  assertMessages(requests[1], [
    { role: 'user', content: '即时请求一' },
    { role: 'assistant', content: '即时回复 1' },
    { role: 'user', content: '即时请求二' },
  ]);
});
