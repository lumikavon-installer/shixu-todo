// Shared business boundary for authenticated local automation. No renderer or file access.
const { randomUUID } = require('node:crypto');

class AutomationError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new AutomationError(code, message); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function fields(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) fail('INVALID_PARAMS', '参数包含不支持的字段或不是对象。');
}
function recordId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\u0000-\u001f]/.test(value)) fail('INVALID_PARAMS', '需要有效的记录 id。');
}

function createAutomationService({ model, getState, getRevision, saveState, isWritable = () => true, statistics, now = () => new Date(), version = '0.0.1' }) {
  const taskFields = ['title', 'project', 'priority', 'date', 'time', 'notes', 'reminderAt'];
  const scheduleFields = ['title', 'start', 'end', 'notes', 'reminderMinutes'];
  function snapshot() {
    // The same explicit in-memory migration as the UI; never write merely by reading.
    return model.ensureDefaultProject(getState() || model.makeEmpty());
  }
  function list(items, params, kind) {
    fields(params, ['done', ...(kind === 'tasks' ? ['project'] : []), 'from', 'to', 'query', 'limit', 'offset']);
    if (params.done !== undefined && typeof params.done !== 'boolean') fail('INVALID_PARAMS', 'done 必须为布尔值。');
    if (params.project !== undefined) recordId(params.project);
    for (const key of ['from', 'to']) if (params[key] !== undefined && (!params[key] || !model.validDate(params[key]))) fail('INVALID_PARAMS', '日期必须为有效 YYYY-MM-DD。');
    if (params.from && params.to && params.from > params.to) fail('INVALID_PARAMS', 'from 不能晚于 to。');
    if (params.query !== undefined && (typeof params.query !== 'string' || params.query.length > 200)) fail('INVALID_PARAMS', 'query 不能超过 200 字。');
    const limit = params.limit ?? 100, offset = params.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0 || offset > 10000) fail('INVALID_PARAMS', '分页 limit 为 1—500，offset 为 0—10000。');
    const query = (params.query || '').toLocaleLowerCase();
    const filtered = items.filter(item => {
      const date = kind === 'tasks' ? item.date : item.start.slice(0, 10);
      return (params.done === undefined || item.done === params.done) &&
        (params.project === undefined || item.project === params.project) &&
        (!params.from || (date && date >= params.from)) && (!params.to || (date && date <= params.to)) &&
        (!query || `${item.title}\n${item.notes}`.toLocaleLowerCase().includes(query));
    });
    return { items: filtered.slice(offset, offset + limit), total: filtered.length };
  }
  function handle(method, params = {}) {
    if (typeof method !== 'string' || method.length > 80) fail('INVALID_REQUEST', '需要有效的方法名称。');
    if (!object(params)) fail('INVALID_PARAMS', 'params 必须为对象。');
    if (method === 'system.ping') {
      fields(params, []);
      return { protocolVersion: 1, version, writable: isWritable(), capabilities: ['projects.list', 'tasks', 'schedules', 'stats.get'] };
    }
    if (method === 'stats.get') { fields(params, []); return statistics(snapshot().tasks, now()); }
    if (method === 'projects.list') { fields(params, []); return snapshot().projects; }
    const match = /^(tasks|schedules)\.(list|get|create|update|complete|delete)$/.exec(method);
    if (!match) fail('METHOD_NOT_FOUND', '不支持此本地接口方法。');
    const [, kind, operation] = match;
    const state = snapshot(), items = state[kind];
    if (operation === 'list') return list(items, params, kind);
    if (operation === 'get') {
      fields(params, ['id']); recordId(params.id);
      const item = items.find(item => item.id === params.id);
      if (!item) fail('NOT_FOUND', '记录不存在。');
      return item;
    }
    if (!Number.isSafeInteger(params.expectedRevision) || params.expectedRevision < 0) fail('INVALID_PARAMS', '写操作需要读取后返回的 expectedRevision。');
    if (params.expectedRevision !== getRevision()) fail('CONFLICT', '记录已更新，请重新读取后按原意修改。');
    if (!isWritable()) fail('READ_ONLY', '当前记录不可写，请先在应用中恢复有效备份。');
    const values = kind === 'tasks' ? taskFields : scheduleFields;
    let item, index = -1;
    if (operation === 'create') {
      const payload = kind === 'tasks' ? 'task' : 'schedule';
      fields(params, ['expectedRevision', payload]); fields(params[payload], values);
      item = kind === 'tasks'
        ? { id: randomUUID(), title: '', project: model.getDefaultProjectId(state), priority: 'normal', date: '', time: '', notes: '', done: false, created: now().getTime(), completedAt: null, reminderAt: null, ...params[payload] }
        : { id: randomUUID(), title: '', start: '', end: '', notes: '', reminderMinutes: null, done: false, created: now().getTime(), ...params[payload] };
      items.push(item);
    } else {
      fields(params, ['expectedRevision', 'id', ...(operation === 'update' ? ['changes'] : operation === 'complete' ? ['done'] : [])]);
      recordId(params.id);
      index = items.findIndex(item => item.id === params.id);
      if (index < 0) fail('NOT_FOUND', '记录不存在。');
      item = items[index];
      if (operation === 'update') {
        fields(params.changes, values);
        if (!Object.keys(params.changes).length) fail('INVALID_PARAMS', 'changes 不能为空。');
        Object.assign(item, params.changes);
      } else if (operation === 'complete') {
        if (typeof params.done !== 'boolean') fail('INVALID_PARAMS', 'done 必须为布尔值。');
        if (kind === 'tasks') item.completedAt = params.done ? (item.done ? item.completedAt : now().toISOString()) : null;
        item.done = params.done;
      } else items.splice(index, 1);
    }
    let candidate;
    try { candidate = model.normalizeState(state); }
    catch { fail('INVALID_PARAMS', '任务或日程字段无效，请检查名称、日期、时间和清单。'); }
    // Synchronous commit shares disk guards and the revision counter with UI saves.
    saveState(candidate, params.expectedRevision);
    if (operation === 'delete') return { id: params.id, deleted: true };
    return candidate[kind].find(record => record.id === item.id);
  }
  return { handle };
}
module.exports = { AutomationError, createAutomationService };
