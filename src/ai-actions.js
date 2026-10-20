import { ensureDefaultProject, getDefaultProjectId, normalizeState, uid } from './model.js';

const taskFields = ['title', 'project', 'priority', 'date', 'time', 'notes', 'reminderAt'];
const scheduleFields = ['title', 'start', 'end', 'notes', 'reminderMinutes', 'done'];
// Project rename/delete are intentionally absent, including for the fixed list.
const schemas = {
  create_task: ['type', ...taskFields], update_task: ['type', 'id', 'changes'],
  delete_task: ['type', 'id'], complete_task: ['type', 'id', 'done'],
  create_schedule: ['type', ...scheduleFields], update_schedule: ['type', 'id', 'changes'],
  delete_schedule: ['type', 'id'], create_project: ['type', 'name', 'color'],
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function checkKeys(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key)))
    throw new Error('AI 操作包含无法识别的字段，未修改任何记录。');
}
function entity(items, id) {
  if (typeof id !== 'string') throw new Error('AI 操作缺少有效编号。');
  const item = items.find(item => item.id === id);
  if (!item) throw new Error('AI 引用的记录已经不存在，请重新描述你的安排。');
  return item;
}
function fields(action, names) {
  return Object.fromEntries(names.filter(key => Object.hasOwn(action, key)).map(key => [key, action[key]]));
}

/** Model output is a proposal: validate the whole batch before any persistence. */
export function prepareAiActions(source, actions, now = new Date()) {
  if (!Array.isArray(actions) || actions.length > 20) throw new Error('一次最多应用 20 项 AI 操作。');
  const state = ensureDefaultProject(source), preview = [];
  for (const action of actions) {
    if (!object(action) || !Object.hasOwn(schemas, action.type)) throw new Error('AI 返回了不支持的操作。');
    checkKeys(action, schemas[action.type]);
    switch (action.type) {
      case 'create_task': {
        const task = { id: uid(), title: '', project: getDefaultProjectId(state), priority: 'normal', date: '', time: '', notes: '', reminderAt: null, created: now.getTime(), done: false, completedAt: null, ...fields(action, taskFields) };
        state.tasks.push(task); preview.push(`新增待办：${task.title}`); break;
      }
      case 'update_task': {
        checkKeys(action.changes, taskFields);
        if (!Object.keys(action.changes).length) throw new Error('AI 没有给出需要修改的内容。');
        const task = entity(state.tasks, action.id); Object.assign(task, action.changes);
        preview.push(`修改待办：${task.title}`); break;
      }
      case 'delete_task': {
        const task = entity(state.tasks, action.id); preview.push(`删除待办：${task.title}`);
        state.tasks = state.tasks.filter(item => item.id !== action.id); break;
      }
      case 'complete_task': {
        if (typeof action.done !== 'boolean') throw new Error('AI 返回的完成状态无效。');
        const task = entity(state.tasks, action.id);
        if (task.done !== action.done) task.completedAt = action.done ? now.toISOString() : null;
        task.done = action.done; preview.push(`${action.done ? '完成' : '恢复'}待办：${task.title}`); break;
      }
      case 'create_schedule': {
        const schedule = { id: uid(), title: '', start: '', end: '', notes: '', reminderMinutes: null, done: false, created: now.getTime(), ...fields(action, scheduleFields) };
        state.schedules.push(schedule); preview.push(`新增日程：${schedule.title} · ${schedule.start.replace('T', ' ')}`); break;
      }
      case 'update_schedule': {
        checkKeys(action.changes, scheduleFields);
        if (!Object.keys(action.changes).length) throw new Error('AI 没有给出需要修改的内容。');
        const schedule = entity(state.schedules, action.id); Object.assign(schedule, action.changes);
        preview.push(`修改日程：${schedule.title} · ${schedule.start.replace('T', ' ')}`); break;
      }
      case 'delete_schedule': {
        const schedule = entity(state.schedules, action.id); preview.push(`删除日程：${schedule.title}`);
        state.schedules = state.schedules.filter(item => item.id !== action.id); break;
      }
      case 'create_project': {
        if (state.projects.some(p => p.name === action.name?.trim())) throw new Error('AI 提议的清单名称已经存在。');
        state.projects.push({ id: uid(), name: action.name, color: action.color ?? 'green' });
        preview.push(`新增清单：${action.name}`); break;
      }
    }
  }
  return { state: normalizeState(state), preview };
}

export function aiContext(state, now = new Date()) {
  // Explicit user chat uses current saved data; no secrets or application settings.
  const context = JSON.stringify({ today: `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`, localTime: now.toString(), projects: state.projects, tasks: state.tasks, schedules: state.schedules ?? [] });
  if (new TextEncoder().encode(context).length > 256 * 1024) throw new Error('当前记录较多，超过 AI 上下文限制。请先导出备份并整理清单后重试。');
  return context;
}
