import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './dom-harness.js';
import { makeEmpty } from '../src/model.js';

async function uiFor(t) {
  const ui = await app({ state: makeEmpty() });
  t.after(() => ui.close());
  return ui;
}

test('Ctrl+N creates a task in every sidebar view, including schedule and statistics', async t => {
  const ui = await uiFor(t);
  for (const view of ['all', 'today', 'upcoming', 'completed', 'project:work', 'schedule', 'statistics']) {
    await ui.click(`[data-view="${view}"]`);
    await ui.key('n', { ctrlKey: true });
    assert.equal(ui.open('#taskDialog'), true, view);
    assert.equal(ui.open('#scheduleDialog'), false, view);
    assert.equal(ui.document.activeElement.id, 'taskTitle');
    assert.equal(ui.get('#taskProject').value, 'default');
    assert.equal(ui.get('#taskDate').value, '');
    await ui.cancel('#taskDialog');
  }
  await ui.key('n', { ctrlKey: true });
  await ui.fill('#taskTitle', '快捷键创建的任务');
  await ui.key('Enter', { ctrlKey: true });
  assert.equal(ui.open('#taskDialog'), false);
  assert.equal(ui.state().tasks[0].title, '快捷键创建的任务');
  assert.deepEqual(ui.errors, []);
});

test('Ctrl+I focuses the companion without toggling it or losing the draft when creating a task', async t => {
  const ui = await uiFor(t);
  await ui.key('i', { ctrlKey: true });
  assert.equal(ui.open('#aiDrawer'), true);
  assert.equal(ui.document.activeElement.id, 'chatInput');
  assert.equal(ui.get('#aiSprite').getAttribute('aria-expanded'), 'true');
  await ui.fill('#chatInput', '保留这份聊天草稿');
  ui.get('#closeAiDrawer').focus();
  await ui.key('I', { ctrlKey: true });
  assert.equal(ui.open('#aiDrawer'), true);
  assert.equal(ui.document.activeElement.id, 'chatInput');
  assert.equal(ui.get('#chatInput').value, '保留这份聊天草稿');
  await ui.key('n', { ctrlKey: true });
  assert.equal(ui.open('#aiDrawer'), false);
  assert.equal(ui.open('#taskDialog'), true);
  await ui.cancel('#taskDialog');
  await ui.key('i', { ctrlKey: true });
  assert.equal(ui.get('#chatInput').value, '保留这份聊天草稿');
  assert.equal(ui.all('#chatMessages .chat-message').length, 0);
  assert.deepEqual(ui.errors, []);
});

test('shortcuts leave task drafts, confirmation dialogs and settings undisturbed', async t => {
  const ui = await uiFor(t);
  await ui.key('n', { ctrlKey: true });
  await ui.fill('#taskTitle', '未保存的标题');
  for (const key of ['n', 'i']) await ui.key(key, { ctrlKey: true });
  assert.equal(ui.get('#taskTitle').value, '未保存的标题');
  assert.equal(ui.open('#aiDrawer'), false);
  await ui.cancel('#taskDialog');
  assert.equal(ui.open('#confirmDialog'), true);
  for (const key of ['n', 'i']) await ui.key(key, { ctrlKey: true });
  assert.equal(ui.open('#confirmDialog'), true);
  assert.equal(ui.open('#aiDrawer'), false);
  assert.equal(ui.get('#taskTitle').value, '未保存的标题');
  await ui.click('#confirmAccept');
  await ui.click('#settingsButton');
  for (const key of ['n', 'i']) await ui.key(key, { ctrlKey: true });
  assert.equal(ui.open('#settingsDialog'), true);
  assert.equal(ui.open('#taskDialog'), false);
  assert.equal(ui.open('#aiDrawer'), false);
  assert.deepEqual(ui.errors, []);
});

test('app shortcuts precede editor handlers and prevent native defaults', async t => {
  const ui = await uiFor(t);
  const editor = ui.document.createElement('div');
  editor.className = 'monaco-editor';
  const input = ui.document.createElement('textarea');
  editor.append(input);
  ui.get('#app').append(editor);
  let editorKeys = 0;
  input.addEventListener('keydown', () => editorKeys++);
  for (const key of ['n', 'i']) {
    const event = new ui.window.KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(editorKeys, 0);
    assert.equal(ui.open(key === 'n' ? '#taskDialog' : '#aiDrawer'), true);
    await ui.cancel(key === 'n' ? '#taskDialog' : '#aiDrawer');
  }
  assert.deepEqual(ui.errors, []);
});

test('shortcuts ignore extra modifiers, IME and key repeats; existing N and macOS equivalents work', async t => {
  const ui = await uiFor(t);
  for (const key of ['n', 'i']) {
    for (const options of [{ altKey: true }, { shiftKey: true }, { isComposing: true }, { repeat: true }]) {
      await ui.key(key, { ctrlKey: true, ...options });
      assert.equal(ui.open('#taskDialog'), false);
      assert.equal(ui.open('#aiDrawer'), false);
    }
  }
  await ui.key('i');
  assert.equal(ui.open('#aiDrawer'), false);
  await ui.key('n');
  assert.equal(ui.open('#taskDialog'), true);
  await ui.cancel('#taskDialog');
  await ui.key('n', { metaKey: true });
  assert.equal(ui.open('#taskDialog'), true);
  await ui.cancel('#taskDialog');
  await ui.key('i', { metaKey: true });
  assert.equal(ui.open('#aiDrawer'), true);
  assert.deepEqual(ui.errors, []);
});
