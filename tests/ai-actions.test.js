import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEmpty, normalizeState } from '../src/model.js';
import { prepareAiActions, aiContext } from '../src/ai-actions.js';

const now = new Date('2026-10-14T12:00:00Z');
const task = { id: 'a', title: '保留备注', project: 'design', priority: 'high', date: '2026-10-15', time: '09:00', notes: '不要丢失', done: false, created: 1, completedAt: null, reminderAt: '2026-10-15T08:00:00Z' };
const state = () => ({ ...makeEmpty(), tasks: [structuredClone(task)] });
test('AI batch validates task/schedule operations without mutating source', () => {
  const source = state();
  const result = prepareAiActions(source, [
    { type: 'update_task', id: 'a', changes: { title: '修改标题' } },
    { type: 'complete_task', id: 'a', done: true },
    { type: 'create_schedule', title: '评审', start: '2026-10-15T14:00', end: '2026-10-15T15:00', reminderMinutes: 15 },
  ], now);
  assert.equal(source.tasks[0].title, '保留备注');
  assert.equal(result.state.tasks[0].notes, task.notes);
  assert.equal(result.state.tasks[0].reminderAt, task.reminderAt);
  assert.equal(result.state.tasks[0].completedAt, now.toISOString());
  assert.equal(result.state.schedules[0].reminderMinutes, 15);
  assert.equal(result.preview.length, 3);
});
test('AI invalid final action prevents the whole batch from becoming a candidate', () => {
  const source = state(), before = JSON.stringify(source);
  assert.throws(() => prepareAiActions(source, [{ type:'delete_task', id:'a' }, { type:'create_schedule', title:'坏日程', start:'2026-10-14T15:00', end:'2026-10-14T14:00' }], now));
  assert.equal(JSON.stringify(source), before);
});
for (const action of [
  { type: 'shell', command: 'whoami' }, { type: 'delete_task', id: 'a', path: '/tmp' },
  { type: 'update_task', id: 'a', changes: { id: 'other' } },
  { type: 'update_task', id: 'a', changes: {} },
  { type: 'complete_task', id: 'a', done: 'yes' },
  { type: 'delete_task', id: 'missing' },
  { type: 'create_task', title: 'x', reminderAt: '2026-10-14T10:00' },
  { type: 'create_project', name: '产品设计' },
]) test(`AI rejects invalid action ${JSON.stringify(action)}`, () => assert.throws(() => prepareAiActions(state(), [action], now)));
test('AI has a bounded batch and supports explicit zero-minute reminders', () => {
  assert.throws(() => prepareAiActions(state(), Array(21).fill({ type:'create_task', title:'x' }), now));
  const result = prepareAiActions(state(), [{ type:'create_schedule', title:'开始提醒', start:'2026-10-14T13:00', end:'2026-10-14T14:00', reminderMinutes:0 }], now);
  assert.equal(result.state.schedules[0].reminderMinutes, 0);
});
test('AI context contains records and local date, not credentials/settings', () => {
  const source = normalizeState(state());
  const context = JSON.parse(aiContext(source, now));
  assert.equal(context.tasks[0].id, 'a'); assert.deepEqual(context.schedules, []);
  assert.equal(context.apiKey, undefined); assert.equal(context.settings, undefined);
});
