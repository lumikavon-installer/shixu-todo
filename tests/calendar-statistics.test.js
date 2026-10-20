import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { calendarCompletionStats, completionStats } from '../src/statistics.js';
import { dateKey } from '../src/model.js';

const local = (date, time = '12:00:00') => new Date(`${date}T${time}`);
const done = (date, time) => ({ done: true, completedAt: local(date, time).toISOString() });
const pending = (date, created = local('2026-10-01').getTime()) => ({ done: false, date, created });
const counts = value => [value.completed, value.pending, value.total, value.rate];

function assertRates(stats) {
  for (const value of Object.values(stats)) {
    assert.equal(value.total, value.completed + value.pending);
    assert.equal(value.rate, value.total === 0 ? 0 : value.completed / value.total * 100);
    assert.ok(value.rate >= 0 && value.rate <= 100);
  }
}

test('calendar API returns full local periods, exact fields and zero denominators', () => {
  const stats = calendarCompletionStats([], local('2026-10-14'));
  assert.deepEqual(Object.keys(stats), ['day', 'week', 'month']);
  for (const [kind, start, end] of [
    ['day', '2026-10-14', '2026-10-14'],
    ['week', '2026-10-12', '2026-10-18'],
    ['month', '2026-10-01', '2026-10-31'],
  ]) {
    assert.deepEqual(stats[kind], { start, end, completed: 0, pending: 0, total: 0, rate: 0 });
  }
  assert.equal(calendarCompletionStats([]).day.start, dateKey(new Date()));
});

test('completion uses actual completion date; pending uses due date or local creation date', () => {
  const now = local('2026-10-14');
  const tasks = [
    { ...done('2026-10-14'), date: '2026-09-01', created: local('2026-09-01').getTime() },
    { ...done('2026-10-14'), date: '2026-11-01' },
    done('2026-10-12'), done('2026-10-01'),
    pending('2026-10-14'), pending('', local('2026-10-14', '00:00:00').getTime()),
    pending(undefined, now.getTime()), pending(null, now.getTime()),
    pending('2026-10-18'), // Not due yet, but belongs to this week and month.
    pending('2026-10-31'), // Not due yet, but belongs to this month.
    pending('2026-11-01', now.getTime()), // Due date wins over creation date.
    pending('2026-09-30', now.getTime()),
    pending('', local('2026-09-30').getTime()),
  ];
  const stats = calendarCompletionStats(tasks, now);
  assert.deepEqual(counts(stats.day), [2, 4, 6, 2 / 6 * 100]);
  assert.deepEqual(counts(stats.week), [3, 5, 8, 3 / 8 * 100]);
  assert.deepEqual(counts(stats.month), [4, 6, 10, 40]);
  assertRates(stats);
  assert.deepEqual(counts(calendarCompletionStats([done('2026-10-14')], now).day), [1, 0, 1, 100]);
  assert.deepEqual(counts(calendarCompletionStats([pending('2026-10-14')], now).day), [0, 1, 1, 0]);
});

test('day, Monday/Sunday week and natural-month boundaries are inclusive', () => {
  const now = local('2026-10-18', '23:59:59.999'); // Sunday.
  const dates = ['2026-09-30', '2026-10-01', '2026-10-11', '2026-10-12', '2026-10-18', '2026-10-19', '2026-10-31', '2026-11-01'];
  const stats = calendarCompletionStats([
    ...dates.map(date => done(date, date === '2026-10-18' ? '23:59:59.999' : '00:00:00')),
    ...dates.map(date => pending(date)),
  ], now);
  assert.deepEqual(counts(stats.day), [1, 1, 2, 50]);
  assert.deepEqual(counts(stats.week), [2, 2, 4, 50]);
  assert.deepEqual(counts(stats.month), [4, 6, 10, 40]);
  const monday = calendarCompletionStats([done('2026-10-11', '23:59:59.999'), done('2026-10-12', '00:00:00'), pending('2026-10-18')], local('2026-10-12', '00:00:00'));
  assert.deepEqual([monday.week.start, monday.week.end], ['2026-10-12', '2026-10-18']);
  assert.deepEqual(counts(monday.week), [1, 1, 2, 50]);
});

test('year-end weeks cross years and leap February has 29 calendar dates', () => {
  const year = calendarCompletionStats([
    done('2025-12-28'), done('2025-12-29'), done('2025-12-31'), done('2026-01-01'),
    pending('2026-01-04', local('2025-12-01').getTime()), pending('2026-01-05', local('2025-12-01').getTime()),
  ], local('2026-01-01'));
  assert.deepEqual([year.week.start, year.week.end], ['2025-12-29', '2026-01-04']);
  assert.deepEqual(counts(year.week), [3, 1, 4, 75]);
  assert.deepEqual(counts(year.month), [1, 2, 3, 1 / 3 * 100]);
  for (const [today, expectedEnd] of [['2024-02-29', '2024-02-29'], ['2025-02-28', '2025-02-28']]) {
    const stats = calendarCompletionStats([
      done(today.slice(0, 7) + '-01'), done(today), done(today.slice(0, 4) + '-01-31'),
      pending(expectedEnd, local(today.slice(0, 7) + '-01').getTime()),
      pending(today.slice(0, 4) + '-03-01', local(today.slice(0, 7) + '-01').getTime()),
    ], local(today));
    assert.deepEqual([stats.month.start, stats.month.end], [today.slice(0, 7) + '-01', expectedEnd]);
    assert.deepEqual(counts(stats.month), [2, 1, 3, 2 / 3 * 100]);
  }
});

test('future instants are ignored, including later today; equality with now is included', () => {
  const now = local('2026-10-14', '00:00:00');
  const stats = calendarCompletionStats([
    done('2026-10-14', '00:00:00'), done('2026-10-14', '00:00:00.001'), done('2026-10-15'),
    pending('2026-10-14', now.getTime()), pending('2026-10-14', now.getTime() + 1),
    pending('2026-10-18', local('2026-10-15').getTime()),
    pending('', now.getTime() + 1),
  ], now);
  for (const value of Object.values(stats)) assert.deepEqual(counts(value), [1, 1, 2, 50]);
});

test('invalid records and legacy done tasks without completion time are ignored', () => {
  const now = local('2026-10-14');
  const invalid = [
    null, undefined, {}, [], 'bad', 0,
    ...[null, undefined, '', 'bad', '2026-10-14', '2026-10-14T12:00:00', '2026-02-30T12:00:00Z', 0, now].map(completedAt => ({ done: true, completedAt, date: '2026-10-14', created: now.getTime() })),
    ...[true, 'true', 'false', 0, 1, null, undefined].map(flag => ({ ...pending('2026-10-14'), done: flag })),
    ...['bad', '2026-02-30', '2026-2-01', ' ', 0, false, {}, new Date()].map(date => pending(date, now.getTime())),
    ...[null, undefined, '0', NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER, 8640000000000001].map(created => ({ done: false, date: '2026-10-14', created })),
  ];
  assert.deepEqual(calendarCompletionStats(invalid, now), calendarCompletionStats([], now));
});

test('only supplied retained/currently done tasks count; reopening and deletion update totals', () => {
  const now = local('2026-10-14');
  const task = { ...done('2026-10-14'), date: '2026-10-14', created: now.getTime() };
  assert.deepEqual(counts(calendarCompletionStats([task], now).day), [1, 0, 1, 100]);
  assert.deepEqual(counts(calendarCompletionStats([{ ...task, done: false }], now).day), [0, 1, 1, 0]);
  assert.deepEqual(counts(calendarCompletionStats([], now).day), [0, 0, 0, 0]);
});

test('frozen tasks, array and now are not mutated', () => {
  const tasks = Object.freeze([Object.freeze(done('2026-10-14')), Object.freeze(pending('2026-10-18'))]);
  const before = structuredClone(tasks);
  const now = Object.freeze(local('2026-10-14'));
  const instant = now.getTime();
  assertRates(calendarCompletionStats(tasks, now));
  assert.deepEqual(tasks, before);
  assert.equal(now.getTime(), instant);
});

test('now validation and supported date range match the existing rolling API', () => {
  for (const fn of [calendarCompletionStats, completionStats]) {
    for (const tasks of [null, {}, 'tasks']) assert.throws(() => fn(tasks), TypeError);
    for (const now of [null, 0, '2026-10-14', new Date(NaN), local('1001-01-29'), local('1000-12-31'), local('0999-12-31'), new Date('+010000-01-01T12:00:00')]) {
      assert.throws(() => fn([], now), RangeError);
    }
    assert.doesNotThrow(() => fn([], local('1001-01-30')));
    assert.doesNotThrow(() => fn([], local('9999-12-31')));
  }
  const upper = calendarCompletionStats([done('9999-12-31')], local('9999-12-31'));
  assert.equal(upper.week.completed, 1);
  assert.equal(upper.month.completed, 1);
});

function inTimezone(tz, source) {
  const moduleUrl = new URL('../src/statistics.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { calendarCompletionStats } from ${JSON.stringify(moduleUrl)};
    ${source}
  `], { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
}

test('Los Angeles spring/fall DST keep full Monday–Sunday ranges and exact instant filtering', () => {
  inTimezone('America/Los_Angeles', `
    for (const [start, end, hours] of [['2026-03-02', '2026-03-08', 167], ['2026-10-26', '2026-11-01', 169]]) {
      const monday = new Date(start + 'T00:00:00');
      const next = new Date(monday);
      next.setDate(next.getDate() + 7);
      assert.equal((next - monday) / 3600000, hours); // Prove TZ/DST is active.
      const tasks = Array.from({ length: 7 }, (_, i) => {
        const created = new Date(monday);
        created.setDate(created.getDate() + i);
        return { done: false, date: '', created: created.getTime() };
      });
      tasks.push({ done: true, completedAt: monday.toISOString() });
      const now = new Date(end + 'T23:59:59.999');
      const { day, week } = calendarCompletionStats(tasks, now);
      assert.deepEqual([week.start, week.end, week.completed, week.pending, week.total, week.rate], [start, end, 1, 7, 8, 12.5]);
      assert.equal(day.pending, 1);
      const beginning = calendarCompletionStats(tasks, monday).week;
      assert.deepEqual([beginning.completed, beginning.pending], [1, 1]);
    }
    const repeated = calendarCompletionStats([
      { done: true, completedAt: '2026-11-01T01:30:00-07:00' },
      { done: true, completedAt: '2026-11-01T01:30:00-08:00' },
      { done: false, created: new Date('2026-11-01T01:30:00-08:00').getTime() },
    ], new Date('2026-11-01T01:45:00-07:00'));
    assert.deepEqual([repeated.day.completed, repeated.day.pending, repeated.week.completed], [1, 0, 1]);
  `);
});

test('local dates use timestamp timezone conversion, including fractional offsets at midnight', () => {
  inTimezone('Asia/Kathmandu', `
    const now = new Date('2026-10-14T00:00:00+05:45');
    const timestamps = ['2026-10-13T18:14:59Z', '2026-10-13T18:15:00Z', '2026-10-13T18:15:01Z'];
    const stats = calendarCompletionStats([
      ...timestamps.map(completedAt => ({ done: true, completedAt })),
      ...timestamps.map(value => ({ done: false, date: '', created: new Date(value).getTime() })),
    ], now);
    assert.equal(now.getTimezoneOffset(), -345);
    assert.deepEqual([stats.day.completed, stats.day.pending, stats.week.completed, stats.week.pending], [1, 1, 2, 2]);
  `);
  inTimezone('America/Los_Angeles', `
    const stats = calendarCompletionStats([
      { done: true, completedAt: '2026-10-14T06:59:59Z' },
      { done: false, created: new Date('2026-10-14T06:59:59Z').getTime() },
      { done: false, date: '2026-10-14', created: new Date('2026-10-14T06:59:59Z').getTime() },
    ], new Date('2026-10-14T00:00:00-07:00'));
    assert.deepEqual([stats.day.completed, stats.day.pending, stats.week.completed, stats.week.pending], [0, 1, 1, 2]);
  `);
});
