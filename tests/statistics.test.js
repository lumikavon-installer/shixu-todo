import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { completionStats } from '../src/statistics.js';
import { dateKey, offsetDate } from '../src/model.js';

const local = (date, time = '12:00:00') => new Date(`${date}T${time}`);
const done = (date, time) => ({ done: true, completedAt: local(date, time).toISOString() });

test('empty/default statistics contain real zeroes, ordered daily series and zero-base nulls', () => {
  assert.equal(completionStats([]).week.end, dateKey(new Date()));
  const stats = completionStats([], local('2026-10-14'));
  assert.deepEqual(Object.keys(stats), ['week', 'month']);
  for (const [kind, days, start] of [['week', 7, '2026-10-08'], ['month', 30, '2026-09-15']]) {
    const result = stats[kind];
    assert.deepEqual(Object.keys(result).sort(), [
      'current', 'previous', 'yearAgo', 'delta', 'percent', 'yearDelta',
      'yearPercent', 'series', 'start', 'end', 'encouragement',
    ].sort());
    assert.equal(result.start, start);
    assert.equal(result.end, '2026-10-14');
    for (const key of ['current', 'previous', 'yearAgo', 'delta', 'yearDelta']) assert.equal(result[key], 0);
    assert.equal(result.percent, null);
    assert.equal(result.yearPercent, null);
    assert.deepEqual(result.series, Array.from({ length: days }, (_, i) => ({ date: offsetDate(i, start), count: 0 })));
    assert.match(result.encouragement, /休息|自己的节奏/);
  }
});

test('counts only strict current done flags and valid completion timestamps, without mutating inputs', () => {
  const tasks = [
    done('2026-10-14'), done('2026-10-08'),
    { ...done('2026-10-14'), done: false },
    { ...done('2026-10-14'), done: 'true' },
    { done: true, completedAt: null, created: local('2026-10-14').getTime(), date: '2026-10-14' },
    ...['', 'garbage', '2026-10-14', '2026-02-30T12:00:00Z', '2026-10-14T12:00:00', 0].map(completedAt => ({ done: true, completedAt })),
    null, {},
  ];
  const before = structuredClone(tasks);
  const now = local('2026-10-14');
  const instant = now.getTime();
  const { week } = completionStats(tasks, now);
  assert.equal(week.current, 2);
  assert.equal(week.series[0].count, 1);
  assert.equal(week.series[6].count, 1);
  assert.deepEqual(tasks, before);
  assert.equal(now.getTime(), instant);
});

test('midnight boundaries include now exactly and exclude later today and all future dates', () => {
  const now = local('2026-10-14', '00:00:00');
  const tasks = [done('2026-10-08', '00:00:00'), done('2026-10-07', '23:59:59'),
    done('2026-10-14', '00:00:00'), done('2026-10-14', '00:00:01'), done('2026-10-15')];
  const { week } = completionStats(tasks, now);
  assert.equal(week.current, 2);
  assert.equal(week.previous, 1);
  assert.equal(week.series.at(-1).count, 1);
});

test('previous window and year-ago window have independent counts and percentages', () => {
  const tasks = [done('2026-10-08'), done('2026-10-09'), done('2026-10-14'),
    done('2026-10-01'), done('2026-10-07'),
    done('2025-10-08'), done('2025-10-14'), done('2025-10-14'), done('2025-10-10'),
    done('2025-10-07'), done('2025-10-15'),
    done('2026-09-15'), done('2026-09-14'), done('2026-08-16'), done('2026-08-15')];
  const { week, month } = completionStats(tasks, local('2026-10-14'));
  assert.deepEqual([week.current, week.previous, week.yearAgo, week.delta, week.percent, week.yearDelta, week.yearPercent], [3, 2, 4, 1, 50, -1, -25]);
  assert.deepEqual([month.current, month.previous, month.yearAgo], [6, 2, 5]);
  assert.equal(week.series.reduce((n, row) => n + row.count, 0), week.current);
});

test('positive current with zero bases yields null percentages, decline to zero yields -100', () => {
  const positive = completionStats([done('2026-10-14')], local('2026-10-14')).week;
  assert.deepEqual([positive.delta, positive.yearDelta, positive.percent, positive.yearPercent], [1, 1, null, null]);
  const zero = completionStats([done('2026-10-07'), done('2025-10-14')], local('2026-10-14')).week;
  assert.deepEqual([zero.delta, zero.percent, zero.yearDelta, zero.yearPercent], [-1, -100, -1, -100]);
  assert.match(zero.encouragement, /休息|自己的节奏/);
  const decline = completionStats([done('2026-10-14'), done('2026-10-01'), done('2026-10-07')], local('2026-10-14')).week;
  assert.equal(decline.percent, -50);
  assert.match(decline.encouragement, /照顾好自己/);
  assert.doesNotMatch(decline.encouragement, /落后|加油|效率|懒|必须|应该/);
});

test('leap-day endpoint clamps to February 28 instead of overflowing into March', () => {
  const { week, month } = completionStats([
    done('2024-02-29'), done('2023-02-23'), done('2023-02-28'), done('2023-03-01'), done('2023-01-31'), done('2023-01-30'),
  ], local('2024-02-29'));
  assert.deepEqual([week.start, week.end, week.current, week.yearAgo], ['2024-02-23', '2024-02-29', 1, 2]);
  assert.deepEqual([month.start, month.end, month.yearAgo], ['2024-01-31', '2024-02-29', 3]);
});

test('leap-day start clamps too; internal leap day is counted once in shifted whole window', () => {
  const clamped = completionStats([done('2023-02-28'), done('2023-03-06'), done('2023-02-27'), done('2023-03-07')], local('2024-03-06')).week;
  assert.equal(clamped.start, '2024-02-29');
  assert.equal(clamped.yearAgo, 2);
  const spanning = completionStats([done('2024-02-24'), done('2024-02-29'), done('2024-03-02'), done('2024-02-23'), done('2024-03-03')], local('2025-03-02')).week;
  assert.equal(spanning.start, '2025-02-24');
  assert.equal(spanning.yearAgo, 3);
  const crossingYear = completionStats([done('2024-12-28'), done('2025-01-03'), done('2024-12-27')], local('2026-01-03')).week;
  assert.deepEqual([crossingYear.start, crossingYear.yearAgo], ['2025-12-28', 2]);
});

function inTimezone(tz, source) {
  const moduleUrl = new URL('../src/statistics.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { completionStats } from ${JSON.stringify(moduleUrl)};
    ${source}
  `], { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
}

test('Los Angeles spring/fall DST use consecutive calendar days across 23/25-hour days', () => {
  inTimezone('America/Los_Angeles', `
    for (const [end, start, dates] of [
      ['2026-03-11', '2026-03-05', ['2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10', '2026-03-11']],
      ['2026-11-04', '2026-10-29', ['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']],
    ]) {
      const tasks = dates.map(date => ({ done: true, completedAt: new Date(date + 'T00:00:00').toISOString() }));
      tasks.push({ done: true, completedAt: new Date(start + 'T00:00:00').getTime() });
      const { week, month } = completionStats(tasks, new Date(end + 'T23:59:59'));
      assert.equal(week.start, start);
      assert.deepEqual(week.series, dates.map(date => ({ date, count: 1 })));
      assert.equal(week.current, 7);
      assert.equal(month.series.length, 30);
      assert.equal(new Set(month.series.map(row => row.date)).size, 30);
      assert.equal(month.series.at(-1).date, end);
    }
    const repeated = completionStats([
      { done: true, completedAt: '2026-11-01T01:30:00-07:00' },
      { done: true, completedAt: '2026-11-01T01:30:00-08:00' },
    ], new Date('2026-11-01T01:45:00-07:00')).week;
    assert.equal(repeated.current, 1);
  `);
});

test('timestamp timezone is converted to local date, including fractional timezone midnight', () => {
  inTimezone('Asia/Kathmandu', `
    const { week } = completionStats([
      { done: true, completedAt: '2026-10-13T18:14:59Z' },
      { done: true, completedAt: '2026-10-13T18:15:00Z' },
      { done: true, completedAt: '2026-10-13T18:15:01Z' },
    ], new Date('2026-10-14T00:00:00+05:45'));
    assert.equal(week.series.at(-2).count, 1);
    assert.equal(week.series.at(-1).count, 1);
    assert.equal(week.current, 2);
  `);
  inTimezone('America/Los_Angeles', `
    const { week } = completionStats([{ done: true, completedAt: '2026-10-14T06:59:59Z' }], new Date('2026-10-14T00:00:00-07:00'));
    assert.equal(week.series.at(-2).count, 1);
    assert.equal(week.series.at(-1).count, 0);
  `);
});

test('invalid caller inputs fail explicitly instead of generating misleading statistics', () => {
  assert.throws(() => completionStats(null), TypeError);
  assert.throws(() => completionStats([], new Date('invalid')), RangeError);
  assert.throws(() => completionStats([], '2026-10-14'), RangeError);
});
