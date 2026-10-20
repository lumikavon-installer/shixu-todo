import { dateKey, offsetDate, parseDate, validTimestamp, validDate } from './model.js';

// Shift both window boundaries, rather than shifting every completion date:
// Feb 29 clamps to Feb 28; a window spanning leap day can change length.
function previousYear(date) {
  const shifted = parseDate(date);
  const month = shifted.getMonth();
  shifted.setFullYear(shifted.getFullYear() - 1);
  if (shifted.getMonth() !== month) shifted.setDate(0);
  return dateKey(shifted);
}

function encouragement(current, delta) {
  if (current === 0) return '这段时间还没有完成记录，休息和调整也值得被照顾，按自己的节奏来。';
  if (delta < 0) return `这段时间完成了 ${current} 件事。每段时间的安排不同，照顾好自己，按自己的节奏来。`;
  return `这段时间完成了 ${current} 件事，每一件都值得被看见，也记得给自己留些休息的空间。`;
}

/**
 * Count currently done tasks by their valid completedAt local calendar date.
 * Windows include both endpoints and today (7/30 days, not calendar weeks/months).
 * YoY shifts each endpoint one calendar year, clamping leap-day endpoints.
 * Percentages are percentage points of the base: 1 -> 2 is 100, base 0 is null.
 * No task or date input is changed; future completion instants are ignored.
 */
export function completionStats(tasks, now = new Date()) {
  if (!Array.isArray(tasks)) throw new TypeError('tasks 必须是数组。');
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RangeError('now 必须是有效日期。');
  }
  const counts = new Map();
  for (const task of tasks) {
    if (task?.done !== true || !validTimestamp(task.completedAt)) continue;
    const completed = new Date(task.completedAt);
    if (completed.getTime() > now.getTime()) continue;
    const date = dateKey(completed);
    counts.set(date, (counts.get(date) ?? 0) + 1);
  }
  const end = dateKey(now);
  // Comparison windows need a full prior year and the previous thirty days.
  if (!validDate(end) || end < '1001-01-30') throw new RangeError('日期超出完成统计支持的范围。');
  const countWindow = (start, end) => {
    let count = 0;
    for (const [date, value] of counts) {
      if (date >= start && date <= end) count += value;
    }
    return count;
  };
  const windowStats = (days) => {
    const start = offsetDate(1 - days, end);
    const series = Array.from({ length: days }, (_, i) => {
      const date = offsetDate(i, start);
      return { date, count: counts.get(date) ?? 0 };
    });
    const current = series.reduce((total, entry) => total + entry.count, 0);
    const previous = countWindow(offsetDate(-days, start), offsetDate(-1, start));
    const yearAgo = countWindow(previousYear(start), previousYear(end));
    const delta = current - previous;
    const yearDelta = current - yearAgo;
    return {
      current,
      previous,
      yearAgo,
      delta,
      percent: previous === 0 ? null : (delta / previous) * 100,
      yearDelta,
      yearPercent: yearAgo === 0 ? null : (yearDelta / yearAgo) * 100,
      series,
      start,
      end,
      encouragement: encouragement(current, delta),
    };
  };
  return { week: windowStats(7), month: windowStats(30) };
}

/**
 * Local calendar day, Monday–Sunday week and calendar month (inclusive endpoints).
 * completed: retained tasks with done === true and a valid completedAt <= now,
 * grouped by the completion's local date, regardless of due/creation date.
 * pending: done === false, valid nonnegative integer created <= now, grouped by
 * nonempty valid task.date, or the local created date when date is absent/empty.
 * Future due dates within this week/month count, even if they are after today.
 * Invalid records and old done tasks without completedAt are ignored.
 * total = completed + pending; rate = total ? completed / total * 100 : 0.
 * This denominator includes every counted completion, keeping rate in [0, 100].
 * Inputs are not mutated; now has the same supported range as completionStats.
 */
export function calendarCompletionStats(tasks, now = new Date()) {
  if (!Array.isArray(tasks)) throw new TypeError('tasks 必须是数组。');
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RangeError('now 必须是有效日期。');
  }
  const today = dateKey(now);
  if (!validDate(today) || today < '1001-01-30') throw new RangeError('日期超出完成统计支持的范围。');
  const monday = offsetDate(-((now.getDay() + 6) % 7), today);
  const monthStart = parseDate(today);
  monthStart.setDate(1);
  const monthEnd = new Date(monthStart);
  monthEnd.setMonth(monthEnd.getMonth() + 1, 0);
  const weekStart = parseDate(monday);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 6);
  const windows = [];
  const period = (start, end) => {
    const value = { start: dateKey(start), end: dateKey(end), completed: 0, pending: 0, total: 0, rate: 0 };
    windows.push({ value, start: start.getTime(), end: end.getTime() });
    return value;
  };
  // Compare local calendar noons, including a week ending in year 10000.
  // setDate/setMonth follow the local calendar across 23/25-hour days.
  const result = {
    day: period(parseDate(today), parseDate(today)),
    week: period(weekStart, weekEnd),
    month: period(monthStart, monthEnd),
  };
  for (const task of tasks) {
    let date, kind;
    if (task?.done === true) {
      if (!validTimestamp(task.completedAt)) continue;
      const completed = new Date(task.completedAt);
      if (completed.getTime() > now.getTime()) continue;
      date = dateKey(completed);
      kind = 'completed';
    } else if (task?.done === false) {
      if (!Number.isSafeInteger(task.created) || task.created < 0 || task.created > now.getTime()) continue;
      const created = new Date(task.created);
      if (!Number.isFinite(created.getTime())) continue;
      date = task.date == null || task.date === '' ? dateKey(created) : task.date;
      kind = 'pending';
    } else continue;
    if (!date || !validDate(date)) continue;
    const instant = parseDate(date).getTime();
    for (const { value, start, end } of windows) {
      if (instant >= start && instant <= end) value[kind]++;
    }
  }
  for (const value of Object.values(result)) {
    value.total = value.completed + value.pending;
    value.rate = value.total === 0 ? 0 : value.completed / value.total * 100;
  }
  return result;
}
