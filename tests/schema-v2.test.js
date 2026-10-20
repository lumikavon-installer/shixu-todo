import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeState, parseState, makeEmpty, makeSeed, STORAGE_KEY, BACKUP_KEY, MIGRATION_BACKUP_KEY, MAX_BYTES } from '../src/model.js';
import { Persistence } from '../src/storage.js';

const original = fs.readFileSync(new URL('./fixtures/reference-seed-v1.json', import.meta.url), 'utf8');
const seed = JSON.parse(original);
const migrated = () => normalizeState(seed);
const schedule = () => ({ id: 'schedule-1', title: '讨论设计', start: '2026-10-14T09:00', end: '2026-10-14T10:00', notes: '保留备注\n第二行', reminderMinutes: 15, done: false, created: 1234 });
const withSchedule = () => ({ ...migrated(), schedules: [schedule()] });

test('v1 migration preserves every original task/project field without mutating input', () => {
  const before = structuredClone(seed);
  const result = migrated();
  assert.equal(result.version, 2);
  assert.deepEqual(result.projects, seed.projects);
  assert.deepEqual(result.tasks, seed.tasks.map(t => ({ ...t, reminderAt: null })));
  assert.deepEqual(result.schedules, []);
  assert.equal(result.sample, seed.sample);
  assert.deepEqual(seed, before);
  assert.deepEqual(parseState(JSON.stringify(result)), result);
  for (const value of [makeEmpty(), makeSeed()]) {
    assert.equal(value.version, 2);
    assert.deepEqual(value.schedules, []);
    assert.ok(value.tasks.every(t => t.reminderAt === null));
  }
});

test('v1 rejects v2 fields instead of dropping metadata', () => {
  assert.throws(() => normalizeState({ ...seed, schedules: [] }));
  const state = structuredClone(seed); state.tasks[0].reminderAt = null;
  assert.throws(() => normalizeState(state));
});

test('v2 optional additions default safely; schedules cannot be null', () => {
  const state = migrated(); delete state.schedules; delete state.tasks[0].reminderAt;
  const result = normalizeState(state);
  assert.deepEqual(result.schedules, []);
  assert.equal(result.tasks[0].reminderAt, null);
  assert.throws(() => normalizeState({ ...result, schedules: null }));
});

test('task reminders accept null or valid zoned RFC3339 without changing task metadata', () => {
  for (const stamp of [null, '2026-10-14T09:00:00Z', '2024-02-29T23:59:59.123+08:00', '2026-10-14t09:00:00z']) {
    const state = migrated(); state.tasks[0].reminderAt = stamp;
    assert.deepEqual(parseState(JSON.stringify(state)), state);
  }
});

for (const stamp of ['', '2026-10-14', '2026-10-14T09:00', '2026-10-14T09:00:00', '2026-02-30T09:00:00Z', '2026-10-14T24:00:00Z', '2026-10-14T09:00:60Z', '2026-10-14T09:00:00+24:00', 0, {}, true]) {
  test(`reject task reminder ${JSON.stringify(stamp)}`, () => {
    const state = migrated(); state.tasks[0].reminderAt = stamp;
    assert.throws(() => normalizeState(state));
    assert.throws(() => parseState(JSON.stringify(state)));
  });
}

test('schedule round trip preserves all fields and accepts reminder bounds', () => {
  for (const minutes of [null, 0, 10080]) {
    const state = withSchedule(); state.schedules[0].reminderMinutes = minutes;
    assert.deepEqual(parseState(JSON.stringify(state)), state);
  }
  const state = withSchedule(); delete state.schedules[0].reminderMinutes;
  assert.equal(normalizeState(state).schedules[0].reminderMinutes, null);
});

const badSchedule = [
  ['equal interval', s => { s.end = s.start; }],
  ['reversed interval', s => { s.end = '2026-10-14T08:00'; }],
  ['impossible date', s => { s.start = '2026-02-30T09:00'; }],
  ['invalid end date', s => { s.end = '2026-13-14T10:00'; }],
  ['invalid clock', s => { s.start = '2026-10-14T24:00'; }],
  ['seconds forbidden', s => { s.start += ':00'; }],
  ['zone forbidden', s => { s.end += 'Z'; }],
  ['empty start', s => { s.start = ''; }],
  ['lowercase separator', s => { s.start = '2026-10-14t09:00'; }],
  ['negative minutes', s => { s.reminderMinutes = -1; }],
  ['too many minutes', s => { s.reminderMinutes = 10081; }],
  ['fractional minutes', s => { s.reminderMinutes = 0.5; }],
  ['string minutes', s => { s.reminderMinutes = '15'; }],
  ['blank ID', s => { s.id = ' '; }],
  ['control ID', s => { s.id = 'a\u0000b'; }],
  ['long ID', s => { s.id = '🙂'.repeat(65); }],
  ['blank title', s => { s.title = '\ufeff '; }],
  ['long title', s => { s.title = '🙂'.repeat(61); }],
  ['long notes', s => { s.notes = '🙂'.repeat(1001); }],
  ['missing notes', s => { delete s.notes; }],
  ['wrong done', s => { s.done = 'false'; }],
  ['negative created', s => { s.created = -1; }],
  ['unsafe created', s => { s.created = Number.MAX_SAFE_INTEGER + 1; }],
  ['fractional created', s => { s.created = 1.5; }],
  ['unknown field', s => { s.project = 'design'; }],
];
for (const [name, mutate] of badSchedule) test(`reject schedule: ${name}`, () => {
  const state = withSchedule(); mutate(state.schedules[0]);
  assert.throws(() => normalizeState(state));
  assert.throws(() => parseState(JSON.stringify(state)));
});

test('schedule IDs, item count, UTF16 limits and total bytes remain bounded', () => {
  const state = withSchedule(); state.schedules.push({ ...state.schedules[0] });
  assert.throws(() => normalizeState(state));
  state.schedules = Array.from({ length: 10001 }, (_, i) => ({ ...schedule(), id: String(i) }));
  assert.throws(() => normalizeState(state));
  state.schedules = [{ ...schedule(), title: '🙂'.repeat(60), notes: '🙂'.repeat(1000) }];
  assert.doesNotThrow(() => normalizeState(state));
  state.schedules = Array.from({ length: 1000 }, (_, i) => ({ ...schedule(), id: String(i), notes: '中'.repeat(2000) }));
  assert.ok(Buffer.byteLength(JSON.stringify(state)) > MAX_BYTES);
  assert.throws(() => normalizeState(state), /5 MiB/);
});

test('v2 raw duplicate reminder and schedule keys are rejected, including escaped spellings', () => {
  const state = withSchedule(); state.tasks[0].reminderAt = null;
  const raw = JSON.stringify(state);
  assert.throws(() => parseState(raw.replace('"reminderAt":null', '"reminderAt":null,"reminderAt":null')), /重复/);
  assert.throws(() => parseState(raw.replace('"reminderMinutes":15', '"reminderMinutes":15,"reminder\\u004dinutes":15')), /重复/);
  assert.throws(() => parseState(raw.replace('"schedules":', '"schedules":[],"schedules":')), /重复/);
});

class StorageStub {
  constructor(values = {}) { this.map = new Map(Object.entries(values)); this.failWriteKey = null; this.writes = []; }
  getItem(key) { return this.map.get(key) ?? null; }
  setItem(key, value) {
    if (this.failWriteKey === key) throw new Error('quota exceeded');
    this.writes.push(key); this.map.set(key, String(value));
  }
}
function environment(values = {}) {
  globalThis.window = {}; globalThis.localStorage = new StorageStub(values); return globalThis.localStorage;
}

test('browser loads v1 without writing, preserves raw migration backup on first save and later imports', async () => {
  const storage = environment({ [STORAGE_KEY]: original }); const persistence = new Persistence();
  assert.deepEqual((await persistence.load()).state, migrated());
  assert.deepEqual(storage.writes, []);
  assert.equal(storage.getItem(STORAGE_KEY), original);
  await persistence.save(withSchedule());
  assert.equal(storage.getItem(MIGRATION_BACKUP_KEY), original);
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), withSchedule());
  await persistence.save(makeEmpty(), { imported: true });
  assert.equal(storage.getItem(MIGRATION_BACKUP_KEY), original);
  assert.deepEqual(JSON.parse(storage.getItem(BACKUP_KEY)), withSchedule());
});

test('browser failed migration backup and state writes preserve original and allow retry', async () => {
  for (const key of [MIGRATION_BACKUP_KEY, STORAGE_KEY]) {
    const storage = environment({ [STORAGE_KEY]: original }); const persistence = new Persistence();
    await persistence.load(); storage.failWriteKey = key;
    await assert.rejects(persistence.save(makeEmpty()), /quota/);
    assert.equal(storage.getItem(STORAGE_KEY), original);
    assert.equal(persistence.expectedRaw, original);
    storage.failWriteKey = null; await persistence.save(makeEmpty());
    assert.equal(storage.getItem(MIGRATION_BACKUP_KEY), original);
  }
});

test('browser cannot clobber a different existing migration backup', async () => {
  const storage = environment({ [STORAGE_KEY]: original, [MIGRATION_BACKUP_KEY]: 'older original' });
  const persistence = new Persistence(); await persistence.load();
  await assert.rejects(persistence.save(makeEmpty()), /迁移备份/);
  assert.equal(storage.getItem(STORAGE_KEY), original);
  assert.equal(storage.getItem(MIGRATION_BACKUP_KEY), 'older original');
});

test('browser accepting external v1 defers migration backup until save', async () => {
  const storage = environment(); const persistence = new Persistence(); await persistence.load();
  storage.map.set(STORAGE_KEY, original);
  assert.deepEqual(persistence.acceptExternal(original), migrated());
  assert.deepEqual(storage.writes, []);
  await persistence.save(makeEmpty());
  assert.equal(storage.getItem(MIGRATION_BACKUP_KEY), original);
});

test('browser future version is read-only and explicit import cannot overwrite it', async () => {
  const raw = '{"version":3,"newStructure":{"keep":true}}';
  const storage = environment({ [STORAGE_KEY]: raw }); const persistence = new Persistence();
  const loaded = await persistence.load();
  assert.equal(loaded.runtime.storageWritable, false);
  await assert.rejects(persistence.save(makeEmpty()));
  await assert.rejects(persistence.save(makeEmpty(), { imported: true }), /未来版本/);
  assert.deepEqual(storage.writes, []);
  assert.equal(storage.getItem(STORAGE_KEY), raw);
});

test('browser explicit import preserves a future backup before creating migration archives', async () => {
  const future = '{"version":3,"newStructure":{"keep":true}}';
  const storage = environment({ [STORAGE_KEY]: original, [BACKUP_KEY]: future });
  const persistence = new Persistence(); await persistence.load();
  await assert.rejects(persistence.save(makeEmpty(), { imported: true }), /未来版本备份/);
  assert.deepEqual(storage.writes, []);
  assert.equal(storage.getItem(BACKUP_KEY), future);
  assert.equal(storage.getItem(STORAGE_KEY), original);
});
