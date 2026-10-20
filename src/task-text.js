/** Task text parsing and editing state. No DOM, Monaco, storage or network. */
export const TASK_TEXT_LIMITS = Object.freeze({ title: 120, tasks: 10000, bytes: 5 * 1024 * 1024 });
export const TASK_TEXT_HISTORY_LIMITS = Object.freeze({ count: 100, bytes: 16 * 1024 * 1024 });

const normalizeText = (text) => String(text).replace(/\r\n?/g, "\n");
const copyTasks = (tasks) => tasks.map((task) => ({ ...task }));
const taskKey = (task) => {
  const normalized = { ...task, completedAt: task.completedAt ?? null, reminderAt: task.reminderAt ?? null };
  return JSON.stringify(normalized, Object.keys(normalized).sort());
};
const tasksKey = (tasks) => JSON.stringify(tasks.map(taskKey));
const newId = () => globalThis.crypto?.randomUUID?.() || `text-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function errorAt(line, code, message, startColumn = 1) {
  return { line: line.number, startColumn, endColumn: Math.max(startColumn + 1, line.raw.length + 1), code, message };
}

/** Strict canonical checkbox syntax; blank lines are harmless. Errors block ALL saves. */
export function parseTaskText(text) {
  text = normalizeText(text);
  let offset = 0;
  const errors = [];
  const lines = text.split("\n").map((raw, index) => {
    const line = { raw, number: index + 1, offset, blank: !raw.trim(), title: null, done: false };
    offset += raw.length + 1;
    if (line.blank) return line;
    const match = /^- \[([ x])\] (.*)$/.exec(raw);
    if (!match) errors.push(errorAt(line, "syntax", "请使用 - [ ] 标题 或 - [x] 标题。"));
    else {
      line.title = match[2].trim();
      line.done = match[1] === "x";
      if (!line.title) errors.push(errorAt(line, "empty-title", "任务标题不能为空。", 7));
      else if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(match[2]))
        errors.push(errorAt(line, "control", "标题不能包含控制字符。", 7));
      else if (line.title.length > TASK_TEXT_LIMITS.title)
        errors.push(errorAt(line, "title-limit", "任务标题不能超过 120 字。", 7));
    }
    return line;
  });
  if (lines.filter((line) => !line.blank).length > TASK_TEXT_LIMITS.tasks)
    errors.push(errorAt(lines[0], "task-limit", "任务不能超过 10000 项。"));
  if (new TextEncoder().encode(text).length > TASK_TEXT_LIMITS.bytes)
    errors.push(errorAt(lines[0], "byte-limit", "文本不能超过 5 MiB。"));
  return { text, lines, errors, valid: errors.length === 0 };
}

export function serializeTaskText(tasks) {
  return tasks.map((task) => `- [${task.done ? "x" : " "}] ${task.title}`).join("\n");
}

/** Normalize only recognizable list prefixes. Unknown content stays byte-for-byte. */
export function repairTaskText(text) {
  return normalizeText(text).split("\n").map((line) => {
    if (!line.trim() || /^- \[([ x])\] /.test(line)) return line;
    const checkbox = /^\s*(?:(?:[-+*•]|\d+[.)])\s*)?\[([ xX✓])\]\s*(.*)$/.exec(line);
    if (checkbox) return `- [${checkbox[1] === " " ? " " : "x"}] ${checkbox[2]}`;
    const bullet = /^\s*(?:[-+*•]|\d+[.)])\s+(.*)$/.exec(line);
    // Do not hide an unrecognized checkbox in the title of a new unchecked task.
    if (bullet && !bullet[1].startsWith("[")) return `- [ ] ${bullet[1]}`;
    return line;
  }).join("\n");
}

function inferChange(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < before.length - start && tail < after.length - start &&
    before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
  return [{ rangeOffset: start, rangeLength: before.length - start - tail, text: after.slice(start, after.length - tail) }];
}

function normalizedChanges(before, after, changes) {
  if (!Array.isArray(changes) || !changes.length) return inferChange(before, after);
  const sorted = changes.map((change) => ({ ...change, text: normalizeText(change.text) }))
    .sort((a, b) => a.rangeOffset - b.rangeOffset);
  let end = 0, result = "";
  for (const change of sorted) {
    if (!Number.isInteger(change.rangeOffset) || !Number.isInteger(change.rangeLength) ||
      change.rangeOffset < end || change.rangeLength < 0 || change.rangeOffset + change.rangeLength > before.length)
      return inferChange(before, after);
    result += before.slice(end, change.rangeOffset) + change.text;
    end = change.rangeOffset + change.rangeLength;
  }
  return result + before.slice(end) === after ? sorted : inferChange(before, after);
}

// All offsets in a multi-edit event refer to the OLD buffer, never to earlier edits.
function mapOffset(offset, changes) {
  let delta = 0;
  for (const change of changes) {
    const start = change.rangeOffset, end = start + change.rangeLength;
    if (offset < start) break;
    if (offset < end) return { offset: start + delta, survives: false, replacement: change.text.length > 0 };
    delta += change.text.length - change.rangeLength;
  }
  return { offset: offset + delta, survives: true };
}

function lineAt(lines, offset) {
  let lo = 0, hi = lines.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (lines[mid].offset <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function reconcileRecords(previous, parsed, changes, retained = []) {
  previous = [...previous, ...retained.map((record) => ({ ...record, detached: true }))];
  const assigned = new Map(), used = new Set(), targets = new Map(), anchored = new Set();
  const assign = (oldIndex, newIndex) => {
    if (newIndex === undefined || used.has(oldIndex) || assigned.has(newIndex) || parsed.lines[newIndex].blank) return false;
    assigned.set(newIndex, previous[oldIndex]);
    used.add(oldIndex);
    return true;
  };
  // Reserve surviving rows BEFORE matching content: an edited title/checkbox can
  // become identical to another row that was deleted or edited in this event.
  previous.forEach((record, index) => {
    if (record.blank || record.detached) return;
    // Fragments at the edges of a multiline replacement are not reliable row
    // anchors (e.g. the common checkbox prefix when replacing a reordered list).
    const disrupted = changes.some((change) => change.rangeLength &&
      change.rangeOffset < record.offset + record.raw.length && change.rangeOffset + change.rangeLength > record.offset &&
      (change.rangeOffset < record.offset || change.rangeOffset + change.rangeLength > record.offset + record.raw.length ||
        change.text.includes("\n")));
    const anchors = [record.offset + Math.min(6, record.raw.length - 1), record.offset, record.offset + record.raw.length - 1];
    const mapped = anchors.map((offset) => mapOffset(offset, changes));
    const point = mapped.find((item) => item.survives) || mapped.find((item) => item.replacement);
    if (!point) return;
    const target = lineAt(parsed.lines, point.offset);
    targets.set(index, target);
    if (!disrupted) {
      anchored.add(index);
      assign(index, target);
    }
  });
  const matchBy = (key) => {
    const buckets = new Map();
    previous.forEach((record, index) => {
      if (used.has(index) || anchored.has(index) || record.blank) return;
      const value = key(record);
      if (value === null) return;
      if (!buckets.has(value)) buckets.set(value, { indices: [], next: 0 });
      buckets.get(value).indices.push(index);
    });
    parsed.lines.forEach((line, index) => {
      if (line.blank || assigned.has(index)) return;
      const bucket = buckets.get(key(line));
      if (bucket && bucket.next < bucket.indices.length) assign(bucket.indices[bucket.next++], index);
    });
  };
  // Only unanchored cut/moved or detached rows can now supply a content match.
  matchBy((line) => line.raw);
  matchBy((line) => line.title || null);
  previous.forEach((record, index) => assign(index, targets.get(index)));
  // Whole-range replacements may remove every anchor; pair remaining rows in that
  // replacement only. A pure deletion NEVER supplies an identity to a new row.
  let delta = 0;
  for (const change of changes) {
    if (change.rangeLength && change.text) {
      const oldRows = previous.map((record, index) => ({ record, index })).filter(({ record, index }) =>
        !record.blank && !record.detached && !used.has(index) && !anchored.has(index) && record.offset < change.rangeOffset + change.rangeLength &&
        record.offset + record.raw.length > change.rangeOffset);
      const start = change.rangeOffset + delta, end = start + change.text.length;
      const newRows = parsed.lines.map((line, index) => ({ line, index })).filter(({ line, index }) =>
        !line.blank && !assigned.has(index) && line.offset < end && line.offset + line.raw.length > start);
      for (let i = 0; i < Math.min(oldRows.length, newRows.length); i++) assign(oldRows[i].index, newRows[i].index);
    }
    delta += change.text.length - change.rangeLength;
  }
  return parsed.lines.map((line, index) => ({ ...line, task: assigned.get(index)?.task || null }));
}

function mergeMetadata(task, incoming, history = false) {
  if (!incoming) return task;
  return { ...incoming, title: task.title, done: task.done,
    completedAt: history || task.done !== incoming.done ? task.completedAt : incoming.completedAt };
}

/** Internal immutable line identities, with Monaco alternative-version undo snapshots. */
export function createTaskTextDocument({ now = () => Date.now(), makeId = newId,
  historyLimits = TASK_TEXT_HISTORY_LIMITS } = {}) {
  let text = "", records = [], retained = [], lastValid = [], errors = [], meta = {};
  const limits = { ...TASK_TEXT_HISTORY_LIMITS, ...historyLimits };
  if (!Number.isInteger(limits.count) || limits.count < 1 || !Number.isInteger(limits.bytes) || limits.bytes < 1)
    throw new TypeError("历史预算必须是正整数。");
  let history = [], historyBytes = 0, historyEpoch = 0, currentFrame = null;
  const frameBytes = (frame) => new TextEncoder().encode(JSON.stringify({ text: frame.text,
    records: frame.records, retained: frame.retained, lastValid: frame.lastValid, errors: frame.errors })).length;
  function clearHistory() {
    history = [];
    historyBytes = 0;
    currentFrame = null;
    historyEpoch++;
  }
  function rememberVersion(versionId) {
    if (currentFrame && currentFrame.text === text && currentFrame.records === records && currentFrame.retained === retained &&
      currentFrame.lastValid === lastValid && currentFrame.errors === errors) {
      if (versionId !== undefined) currentFrame.versionId = versionId;
      return;
    }
    const frame = { text, records, retained, lastValid, errors, versionId };
    frame.bytes = frameBytes(frame);
    if (history.length >= limits.count || historyBytes + frame.bytes > limits.bytes) clearHistory();
    currentFrame = frame;
    if (frame.bytes <= limits.bytes) { history.push(frame); historyBytes += frame.bytes; }
  }
  function invalidateHistory() {
    clearHistory();
    rememberVersion();
  }
  function snapshot() {
    return { text, tasks: copyTasks(lastValid), errors: errors.map((error) => ({ ...error })), valid: errors.length === 0,
      historyEpoch, history: { count: history.length, bytes: historyBytes } };
  }
  function reset(tasks, nextMeta = {}) {
    meta = { ...nextMeta };
    text = serializeTaskText(tasks);
    const parsed = parseTaskText(text);
    const starts = new Map();
    let lineNumber = 1;
    for (const task of tasks) {
      starts.set(lineNumber, { ...task });
      lineNumber += normalizeText(task.title).split("\n").length;
    }
    records = parsed.lines.map((line) => ({ ...line, task: starts.get(line.number) || null }));
    retained = [];
    lastValid = copyTasks(tasks);
    errors = parsed.errors;
    clearHistory();
    rememberVersion(nextMeta.versionId);
    return snapshot();
  }
  function updateText(nextText, event = {}) {
    nextText = normalizeText(nextText);
    const restoring = event.isUndoing || event.isRedoing;
    const restored = restoring && [...history].reverse().find((frame) => frame.text === nextText &&
      (event.versionId === undefined || frame.versionId === event.versionId));
    if (restored) {
      ({ text, records, retained, lastValid, errors } = restored);
      currentFrame = restored;
      rememberVersion(event.versionId);
      return snapshot();
    }
    // An undo without its identity snapshot has no deletion authority. The
    // adapter restores this buffer and clears Monaco's now unsafe undo stack.
    if (restoring) { invalidateHistory(); return snapshot(); }
    const parsed = parseTaskText(nextText);
    const previous = [...records, ...retained];
    const reconciled = reconcileRecords(records, parsed, normalizedChanges(text, nextText, event.changes), retained);
    const timestamp = now();
    const ids = new Set(previous.filter((record) => record.task).map((record) => record.task.id));
    errors = [...parsed.errors];
    const invalidLines = new Set(errors.map((error) => error.line));
    records = reconciled.map((record) => {
      if (record.blank || record.title === null || !record.title || invalidLines.has(record.number)) return record;
      let task = record.task;
      if (!task) {
        // Explicit project scopes win. The adapter supplies defaultProjectId for
        // migrated states where a legacy project already owned "default".
        const projectId = meta.projectId ?? meta.defaultProjectId;
        if (typeof projectId !== "string" || !projectId.trim()) {
          errors.push(errorAt(record, "project", "请先选择新任务所属清单。"));
          return record;
        }
        const id = makeId();
        if (ids.has(id)) throw new Error("新任务编号重复。");
        ids.add(id);
        task = { id, title: record.title, project: projectId, priority: "normal", date: meta.date || "",
          time: "", notes: "", created: timestamp, done: false, completedAt: null, reminderAt: null };
      }
      return { ...record, task: { ...task, title: record.title, done: record.done,
        completedAt: task.done === record.done ? task.completedAt : record.done ? new Date(timestamp).toISOString() : null } };
    });
    text = parsed.text;
    const candidate = records.filter((record) => !record.blank && record.task).map((record) => record.task);
    if (!errors.length && new TextEncoder().encode(JSON.stringify(candidate, null, 2)).length > TASK_TEXT_LIMITS.bytes)
      errors.push(errorAt(parsed.lines[0], "byte-limit", "任务数据不能超过 5 MiB。"));
    // Never expose a partial replacement/deletion snapshot for an invalid buffer.
    if (!errors.length) { lastValid = candidate; retained = []; }
    else {
      // An invalid intermediate edit has no deletion authority. Keep detached
      // identities until a valid buffer settles the scope, or undo restores it.
      const liveIds = new Set(records.filter((record) => record.task).map((record) => record.task.id));
      const missing = new Map();
      for (const record of previous) if (record.task && !liveIds.has(record.task.id)) missing.set(record.task.id, record);
      retained = [...missing.values()];
    }
    rememberVersion(event.versionId);
    return snapshot();
  }
  function rebase(tasks) {
    const incoming = new Map(tasks.map((task) => [task.id, task]));
    records = records.map((record) => record.task ? { ...record, task: mergeMetadata(record.task, incoming.get(record.task.id)) } : record);
    retained = retained.map((record) => ({ ...record, task: mergeMetadata(record.task, incoming.get(record.task.id)) }));
    lastValid = lastValid.map((task) => mergeMetadata(task, incoming.get(task.id)));
    const mergeFrame = (frame) => ({ ...frame,
      records: frame.records.map((record) => record.task ? { ...record, task: mergeMetadata(record.task, incoming.get(record.task.id), true) } : record),
      retained: frame.retained.map((record) => ({ ...record, task: mergeMetadata(record.task, incoming.get(record.task.id), true) })),
      lastValid: frame.lastValid.map((task) => mergeMetadata(task, incoming.get(task.id), true)) });
    const oldCurrent = currentFrame;
    history = history.map((frame) => {
      // The live frame gets current completion metadata; older frames keep
      // their historical completion times for undo/redo.
      const next = frame === oldCurrent ? { text, records, retained, lastValid, errors, versionId: frame.versionId } : mergeFrame(frame);
      next.bytes = frameBytes(next);
      return next;
    });
    currentFrame = history.find((frame) => frame.versionId === oldCurrent?.versionId && frame.text === text && frame.records === records) || null;
    historyBytes = history.reduce((sum, frame) => sum + frame.bytes, 0);
    if (historyBytes > limits.bytes) invalidateHistory();
    else rememberVersion(oldCurrent?.versionId);
    return snapshot();
  }
  return { reset, updateText, snapshot, rebase, rememberVersion, invalidateHistory };
}

/** Pure controller used by the Monaco adapter; injectable clock/debounce for tests. */
export function createTaskTextController({ onSave, onDirty = () => {}, onError = () => {}, onState = () => {},
  debounceMs = 700, now, makeId, historyLimits } = {}) {
  if (typeof onSave !== "function") throw new TypeError("onSave 必须是函数。");
  const document = createTaskTextDocument({ now, makeId, historyLimits });
  let meta = {}, baseline = [], savedText = "", scopeIds = [], dirty = false, forcedDirty = false;
  let conflict = false, failed = false, readOnly = false, disposed = false, generation = 0;
  let timer = null, pending = null, activeFlush = null, recentSave = null;
  const clearTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
  function state() {
    const snapshot = document.snapshot();
    return { ...snapshot, dirty, conflict, failed, readOnly, saving: !!pending, revision: meta.revision,
      scopeId: meta.scopeId, scopeIds: [...scopeIds], disposed };
  }
  function notify() {
    const snapshot = document.snapshot();
    const nextDirty = forcedDirty || snapshot.text !== savedText || tasksKey(snapshot.tasks) !== tasksKey(baseline);
    if (nextDirty !== dirty) { dirty = nextDirty; onDirty(dirty); }
    onState(state());
  }
  function schedule() {
    clearTimer();
    if (!disposed && dirty && !readOnly && !conflict && !failed && document.snapshot().valid)
      timer = setTimeout(() => { timer = null; void flush(); }, debounceMs);
  }
  function reset(tasks, nextMeta = {}) {
    if (disposed) return false;
    clearTimer();
    generation++;
    meta = { ...nextMeta };
    baseline = copyTasks(tasks);
    scopeIds = tasks.map((task) => task.id);
    const snapshot = document.reset(tasks, meta);
    savedText = snapshot.text;
    conflict = failed = forcedDirty = false;
    recentSave = null;
    notify();
    return true;
  }
  function updateText(text, event) {
    if (disposed || readOnly) return false;
    const snapshot = document.updateText(text, event);
    failed = false;
    notify();
    schedule();
    return snapshot.text === normalizeText(text);
  }
  function sameScope(nextMeta) {
    return (nextMeta.scopeId ?? meta.scopeId) === meta.scopeId &&
      (nextMeta.projectId ?? meta.projectId) === meta.projectId &&
      (nextMeta.defaultProjectId ?? meta.defaultProjectId) === meta.defaultProjectId &&
      (nextMeta.date ?? meta.date) === meta.date;
  }
  function markConflict() {
    if (!conflict) document.invalidateHistory();
    conflict = forcedDirty = true;
    clearTimer();
    notify();
    return false;
  }
  function refresh(tasks, nextMeta = {}) {
    if (disposed) return false;
    const echo = pending || recentSave;
    if (sameScope(nextMeta) && echo && tasksKey(tasks) === echo.key && !conflict) {
      if (pending) {
        // Only one revision can be the acknowledgement of this save. Another
        // revision, even with identical scoped tasks, is an external change.
        if (pending.echo && (nextMeta.revision ?? pending.echo.meta.revision) !== pending.echo.meta.revision) {
          return markConflict();
        }
        pending.echo = { tasks: copyTasks(tasks), meta: { ...meta, ...nextMeta } };
      }
      else {
        meta = { ...meta, ...nextMeta };
        baseline = copyTasks(tasks);
        scopeIds = baseline.map((task) => task.id);
        document.rebase(tasks);
        recentSave = null;
        notify();
        schedule();
      }
      return true;
    }
    if (sameScope(nextMeta) && (nextMeta.revision ?? meta.revision) === meta.revision && tasksKey(tasks) === tasksKey(baseline)) return true;
    if (dirty || pending) {
      return markConflict();
    }
    meta = { ...meta, ...nextMeta };
    baseline = copyTasks(tasks);
    scopeIds = tasks.map((task) => task.id);
    savedText = document.reset(tasks, meta).text;
    recentSave = null;
    notify();
    return true;
  }
  async function saveAll() {
    while (!disposed) {
      const snapshot = document.snapshot();
      if (!snapshot.valid || conflict || (readOnly && dirty)) return false;
      if (!dirty) return true;
      const attempt = { tasks: snapshot.tasks, text: snapshot.text, key: tasksKey(snapshot.tasks), generation,
        scopeIds: [...scopeIds], baseRevision: meta.revision, echo: null };
      pending = attempt;
      notify();
      let success = false, acknowledgement = null;
      try {
        const result = await onSave({ tasks: copyTasks(attempt.tasks), scopeIds: [...attempt.scopeIds], baseRevision: attempt.baseRevision });
        success = result === true;
        // Explicit acknowledgement contains the FULL submitted scope, before
        // any completed/date display filter. Never reserialize that buffer.
        if (result?.success === true && result.revision !== undefined && Array.isArray(result.tasks) &&
          result.tasks.length === attempt.tasks.length && result.tasks.every((task, index) =>
            task?.id === attempt.tasks[index].id && task.title === attempt.tasks[index].title && task.done === attempt.tasks[index].done)) {
          success = true;
          acknowledgement = { tasks: copyTasks(result.tasks), meta: { ...meta, revision: result.revision } };
        }
      } catch (error) {
        if (!disposed && generation === attempt.generation) onError(error);
      }
      if (pending === attempt) pending = null;
      if (disposed || generation !== attempt.generation) { if (!disposed) notify(); return false; }
      if (acknowledgement && attempt.echo && acknowledgement.meta.revision !== attempt.echo.meta.revision) return markConflict();
      if (!success || conflict) {
        failed = !conflict;
        forcedDirty = true;
        notify();
        return false;
      }
      const saved = acknowledgement || attempt.echo;
      recentSave = saved ? null : attempt;
      baseline = copyTasks(saved?.tasks || attempt.tasks);
      savedText = attempt.text;
      scopeIds = baseline.map((task) => task.id);
      if (saved) meta = saved.meta;
      document.rebase(baseline);
      forcedDirty = failed = false;
      notify();
      // Edits during an async save must also finish before a navigation flush succeeds.
    }
    return false;
  }
  function flush() {
    clearTimer();
    if (disposed) return Promise.resolve(false);
    if (activeFlush) return activeFlush;
    // Deferring starts the callback only after activeFlush is installed (reentrancy).
    activeFlush = Promise.resolve().then(saveAll).finally(() => { activeFlush = null; });
    return activeFlush;
  }
  function setReadOnly(value) {
    readOnly = !!value;
    notify();
    schedule();
  }
  function dispose() {
    disposed = true;
    clearTimer();
  }
  return { reset, refresh, updateText, flush, isDirty: () => dirty, setReadOnly, dispose, state,
    rememberVersion: document.rememberVersion };
}
