import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  CURRENT_VERSION, DEFAULT_PROJECT_ID, ensureDefaultProject, getDefaultProjectId,
  makeEmpty, makeSeed, normalizeState, parseState,
} from '../src/model.js';
import { createTaskTextDocument, createTaskTextController } from '../src/task-text.js';
import { prepareAiActions } from '../src/ai-actions.js';

const legacy = () => JSON.parse(fs.readFileSync(new URL('./fixtures/reference-seed-v1.json', import.meta.url)));
const project = (id, name = id, color = 'blue') => ({ id, name, color });
const task = (id, projectId) => ({
  id, title: id, project: projectId, priority: 'high', date: '', time: '',
  done: false, notes: '保留备注', created: 1, completedAt: null, reminderAt: null,
});
const stateWith = (projects, tasks = []) => ({ ...makeEmpty(), projects, tasks });
const now = new Date('2026-10-14T12:00:00Z');

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test('empty state contains the neutral fixed list and preserves all starter lists', () => {
  const state = makeEmpty();
  assert.equal(state.version, CURRENT_VERSION);
  assert.equal(getDefaultProjectId(state), DEFAULT_PROJECT_ID);
  assert.deepEqual(state.projects, [
    project(DEFAULT_PROJECT_ID, '默认清单', 'gray'),
    project('design', '产品设计', 'blue'),
    project('work', '工作计划', 'green'),
    project('life', '日常生活', 'ochre'),
  ]);
  assert.deepEqual(state.tasks, []);
  assert.equal(state.sample, false);
  assert.deepEqual(ensureDefaultProject(state), state);
  assert.equal(getDefaultProjectId(makeSeed()), DEFAULT_PROJECT_ID);
});

test('explicit migration supplements v1 without moving tasks or renaming projects', () => {
  const source = freeze(legacy());
  const normalized = normalizeState(source);
  const result = ensureDefaultProject(source);
  assert.equal(result.version, CURRENT_VERSION);
  assert.equal(result.projects.length, normalized.projects.length + 1);
  assert.deepEqual(result.projects.filter(p => p.id !== getDefaultProjectId(result)), normalized.projects);
  assert.deepEqual(result.tasks, normalized.tasks);
  assert.deepEqual(result.schedules, normalized.schedules);
  assert.equal(result.sample, normalized.sample);
  assert.notEqual(result.tasks[0], source.tasks[0]);
  assert.equal(source.version, 1);
});

test('v2 migration preserves schedule and task metadata and is deeply independent', () => {
  const source = stateWith([project('old')], [task('old-task', 'old')]);
  source.schedules.push({ id: 'schedule', title: '会议', start: '2026-10-15T14:00',
    end: '2026-10-15T15:00', notes: '笔记', reminderMinutes: 0, done: false, created: 2 });
  const result = ensureDefaultProject(freeze(source));
  assert.deepEqual(result.tasks, source.tasks);
  assert.deepEqual(result.schedules, source.schedules);
  result.tasks[0].notes = 'changed';
  result.projects.find(p => p.id === 'old').name = 'changed';
  result.schedules[0].notes = 'changed';
  assert.equal(source.tasks[0].notes, '保留备注');
  assert.equal(source.projects[0].name, 'old');
  assert.equal(source.schedules[0].notes, '笔记');
});

test('strict parse and normalize never insert defaults or accept empty-project input', () => {
  const source = legacy();
  assert.equal(normalizeState(source).projects.length, source.projects.length);
  assert.equal(parseState(JSON.stringify(source)).projects.length, source.projects.length);
  assert.throws(() => getDefaultProjectId(normalizeState(source)), /默认清单/);
  assert.throws(() => ensureDefaultProject({ ...source, projects: [] }));
  assert.throws(() => ensureDefaultProject({ ...source, version: 999 }));
});

test('migration is idempotent across serialized reloads and returns a clone', () => {
  const first = ensureDefaultProject(legacy());
  const second = ensureDefaultProject(parseState(JSON.stringify(first)));
  assert.deepEqual(second, first);
  assert.notEqual(second, first);
  assert.notEqual(second.projects[0], first.projects[0]);
  assert.equal(second.projects.filter(p => p.id === getDefaultProjectId(second)).length, 1);
});

test('ID collisions allocate a stable free suffix without harming any existing record', () => {
  const projects = [project('default', '我的清单'), project('default-1', '其他清单'),
    project('custom', '默认清单', 'gray')];
  const tasks = projects.map((p, i) => task(`t${i}`, p.id));
  const source = freeze(stateWith(projects, tasks));
  const result = ensureDefaultProject(source);
  assert.equal(getDefaultProjectId(result), 'default-2');
  assert.deepEqual(result.projects.slice(1), projects);
  assert.deepEqual(result.tasks, tasks);
  assert.deepEqual(ensureDefaultProject(result), result);
  // Lookup must not depend on presentation order or accidentally use projects[0].
  result.projects.reverse();
  assert.equal(getDefaultProjectId(result), 'default-2');
  assert.deepEqual(ensureDefaultProject(result), result);
});

test('same-name nonreserved lists and nonneutral reserved IDs remain untouched', () => {
  const source = stateWith([project('custom', '默认清单', 'gray'), project('default', '默认清单', 'blue')]);
  const result = ensureDefaultProject(source);
  assert.equal(getDefaultProjectId(result), 'default-1');
  assert.deepEqual(result.projects.slice(1), source.projects);
});

test('an existing canonical reserved list is adopted without changing its position', () => {
  const source = stateWith([project('old'), project('default-3', '默认清单', 'gray')]);
  assert.equal(getDefaultProjectId(source), 'default-3');
  assert.deepEqual(ensureDefaultProject(source), source);
});

test('100-project cap is a safe error, never an implicit deletion or reassignment', () => {
  const projects = Array.from({ length: 100 }, (_, i) => project(`p${i}`));
  const source = freeze(stateWith(projects, [task('t', 'p99')]));
  assert.throws(() => ensureDefaultProject(source), /100.*默认清单/);
  assert.equal(source.projects.length, 100);
  assert.equal(source.tasks[0].project, 'p99');
  const at99 = ensureDefaultProject(stateWith(projects.slice(0, 99)));
  assert.equal(at99.projects.length, 100);
  assert.deepEqual(ensureDefaultProject(at99), at99);
});

test('text additions without explicit project selection use the resolved default', () => {
  const state = ensureDefaultProject(stateWith([project('default', '旧清单')]));
  const document = createTaskTextDocument({ makeId: () => 'new', now: () => now.getTime() });
  document.reset([], { defaultProjectId: getDefaultProjectId(state), date: '' });
  const result = document.updateText('- [ ] 新任务');
  assert.equal(result.valid, true);
  assert.equal(result.tasks[0].project, 'default-1');
});

test('text explicit project scope and existing tasks preserve user project intent', () => {
  const document = createTaskTextDocument({ makeId: () => 'new' });
  const existing = task('old', 'life');
  document.reset([existing], { projectId: 'work', defaultProjectId: 'default-1' });
  const result = document.updateText('- [ ] renamed\n- [ ] added');
  assert.equal(result.valid, true);
  assert.equal(result.tasks[0].project, 'life');
  assert.equal(result.tasks[1].project, 'work');
});

test('text controller saves default-targeted new rows without selecting a project', async () => {
  let saved;
  const controller = createTaskTextController({ debounceMs: 100000,
    onSave: async payload => { saved = payload; return true; } });
  controller.reset([], { defaultProjectId: DEFAULT_PROJECT_ID, revision: 1 });
  controller.updateText('- [ ] 收件任务');
  try {
    assert.equal(await controller.flush(), true);
    assert.equal(saved.tasks[0].project, DEFAULT_PROJECT_ID);
  } finally { controller.dispose(); }
});

test('AI missing project targets the reserved list, including colliding legacy states', () => {
  const source = freeze(stateWith([project('default', '旧清单')], [task('old', 'default')]));
  const result = prepareAiActions(source, [{ type: 'create_task', title: '新增' }], now);
  assert.equal(result.state.tasks[1].project, 'default-1');
  assert.deepEqual(result.state.tasks[0], source.tasks[0]);
  assert.deepEqual(source.projects, [project('default', '旧清单')]);
});

test('AI explicit project selections and updates override the default only when requested', () => {
  const source = stateWith([project('work'), project('life')], [task('old', 'life')]);
  const result = prepareAiActions(source, [
    { type: 'create_task', title: '明确选择', project: 'work' },
    { type: 'update_task', id: 'old', changes: { title: '只改标题' } },
  ], now);
  assert.equal(result.state.tasks[0].project, 'life');
  assert.equal(result.state.tasks[1].project, 'work');
  const moved = prepareAiActions(result.state, [{ type: 'update_task', id: 'old', changes: { project: 'work' } }], now);
  assert.equal(moved.state.tasks[0].project, 'work');
  assert.throws(() => prepareAiActions(source, [{ type: 'create_task', title: '无效清单', project: 'missing' }], now));
});

test('AI whitelist blocks project rename/delete and duplicate default creation atomically', () => {
  const source = freeze(makeEmpty());
  for (const action of [
    { type: 'rename_project', id: DEFAULT_PROJECT_ID, name: '改名' },
    { type: 'update_project', id: DEFAULT_PROJECT_ID, changes: { name: '改名' } },
    { type: 'delete_project', id: DEFAULT_PROJECT_ID },
    { type: 'create_project', name: '默认清单', color: 'blue' },
  ]) {
    assert.throws(() => prepareAiActions(source, [{ type: 'create_task', title: '不应保存' }, action], now));
    assert.equal(getDefaultProjectId(source), DEFAULT_PROJECT_ID);
    assert.equal(source.tasks.length, 0);
    assert.equal(source.projects[0].name, '默认清单');
  }
});
