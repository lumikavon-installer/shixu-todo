import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeState, parseState, makeEmpty, makeSeed, validDate, offsetDate, MAX_BYTES, STORAGE_KEY, BACKUP_KEY, SETTINGS_KEY } from '../src/model.js';
import { Persistence, DEFAULT_SETTINGS } from '../src/storage.js';

const seed = JSON.parse(fs.readFileSync(new URL('./fixtures/reference-seed-v1.json', import.meta.url)));
const copy = () => structuredClone(seed);
const migratedSeed = { ...seed, version: 2, tasks: seed.tasks.map(t => ({ ...t, reminderAt: null })), schedules: [] };

test('original v1 seed round trips without losing tasks, notes or metadata', () => {
  assert.deepEqual(normalizeState(seed), migratedSeed);
  assert.deepEqual(parseState(JSON.stringify(seed)), migratedSeed);
  assert.equal(seed.tasks.length, 12);
  assert.equal(seed.projects.length, 3);
  assert.equal(seed.tasks.filter(t => t.done).length, 2);
});
test('first run is empty and demo is explicit', () => {
  assert.equal(makeEmpty().tasks.length, 0);
  assert.equal(makeEmpty().sample, false);
  const demo = makeSeed();
  assert.equal(demo.tasks.length, 12);
  assert.equal(demo.sample, true);
  assert.doesNotThrow(() => normalizeState(demo));
});
test('missing optional legacy metadata is safely normalized', () => {
  const s = copy(); delete s.sample; delete s.tasks[0].completedAt;
  const result = normalizeState(s);
  assert.equal(result.sample, false);
  assert.equal(result.tasks[0].completedAt, null);
});
test('calendar date validation handles leap years and impossible dates', () => {
  for (const d of ['', '2024-02-29', '2026-10-13', '9999-12-31', '1000-01-01']) assert.equal(validDate(d), true, d);
  for (const d of ['2026-02-29', '2024-02-30', '2026-13-01', '2026-00-01', '2026-04-31', '2026-1-1', 'invalid', null, undefined]) assert.equal(validDate(d), false, String(d));
  assert.equal(offsetDate(1, '2024-02-28'), '2024-02-29');
  assert.equal(offsetDate(1, '2026-12-31'), '2027-01-01');
});
const invalid = [
  ['future version', s => { s.version = 3; }],
  ['no lists', s => { s.projects = []; }],
  ['duplicate list ID', s => { s.projects.push({ ...s.projects[0] }); }],
  ['duplicate task ID', s => { s.tasks.push({ ...s.tasks[0] }); }],
  ['unknown list reference', s => { s.tasks[0].project = 'missing'; }],
  ['blank list name', s => { s.projects[0].name = ' '; }],
  ['blank task title', s => { s.tasks[0].title = ' '; }],
  ['empty task ID', s => { s.tasks[0].id = ''; }],
  ['unknown color', s => { s.projects[0].color = 'pink'; }],
  ['unknown priority', s => { s.tasks[0].priority = 'urgent'; }],
  ['non-boolean completion', s => { s.tasks[0].done = 'true'; }],
  ['impossible date', s => { s.tasks[0].date = '2026-02-30'; }],
  ['bad time', s => { s.tasks[0].time = '24:00'; }],
  ['time without date', s => { s.tasks[0].date = ''; s.tasks[0].time = '12:00'; }],
  ['too long title', s => { s.tasks[0].title = '中'.repeat(121); }],
  ['too long list name', s => { s.projects[0].name = '中'.repeat(25); }],
  ['too long notes', s => { s.tasks[0].notes = '中'.repeat(2001); }],
  ['negative creation timestamp', s => { s.tasks[0].created = -1; }],
  ['non-finite creation timestamp', s => { s.tasks[0].created = Infinity; }],
  ['invalid completion timestamp', s => { s.tasks[0].completedAt = 'definitely invalid'; }],
  ['bad sample flag', s => { s.sample = 'yes'; }],
  ['too many lists', s => { s.projects = Array.from({ length: 101 }, (_, i) => ({ id: String(i), name: String(i), color: 'blue' })); }],
  ['too many tasks', s => { s.tasks = Array.from({ length: 10001 }, (_, i) => ({ ...s.tasks[0], id: String(i) })); }],
];
for (const [name, mutate] of invalid) test(`reject import: ${name}`, () => { const s = copy(); mutate(s); assert.throws(() => normalizeState(s)); });
test('reject malformed JSON and byte-oversize input before parsing', () => {
  assert.throws(() => parseState('{"version":'), /JSON/);
  assert.throws(() => parseState('x'.repeat(MAX_BYTES + 1)), /5 MiB/);
  assert.throws(() => parseState('中'.repeat(Math.ceil(MAX_BYTES / 3) + 1)), /5 MiB/);
  for (const value of [null, [], true, 0, 'text']) assert.throws(() => normalizeState(value));
});
test('unknown fields are rejected instead of silently dropped', () => {
  const s = copy(); s.injected = 'remove'; s.tasks[0].extra = '<script>alert(1)</script>';
  assert.throws(() => normalizeState(s));
});

const parity = JSON.parse(fs.readFileSync(new URL('./fixtures/validator-parity.json', import.meta.url)));
for (const fixture of parity.cases) test(`browser/native validator contract: ${fixture.name}`, () => {
  if (fixture.valid) assert.doesNotThrow(() => normalizeState(fixture.state));
  else assert.throws(() => normalizeState(fixture.state));
});
const rawParity = JSON.parse(fs.readFileSync(new URL('./fixtures/validator-raw-parity.json', import.meta.url)));
for (const fixture of rawParity.cases) test(`browser/native raw JSON contract: ${fixture.name}`, () => {
  if (fixture.valid) assert.doesNotThrow(() => parseState(fixture.text));
  else assert.throws(() => parseState(fixture.text));
});

class StorageStub {
  constructor(values = {}) { this.map = new Map(Object.entries(values)); this.failRead = false; this.failWriteKey = null; }
  getItem(key) { if (this.failRead) throw new Error('read denied'); return this.map.get(key) ?? null; }
  setItem(key, value) { if (this.failWriteKey === '*' || this.failWriteKey === key) throw new Error('quota exceeded'); this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}
function environment(values) { globalThis.window = {}; globalThis.localStorage = new StorageStub(values); return globalThis.localStorage; }

test('persistence writes round trip into a new session and settings survive', async () => {
  const storage = environment();
  const first = new Persistence();
  assert.equal((await first.load()).state, null);
  await first.save(seed);
  await first.saveSettings({ ...DEFAULT_SETTINGS, globalShortcut: 'Ctrl+Shift+Space', closeToTray: false });
  const second = new Persistence();
  const loaded = await second.load();
  assert.deepEqual(loaded.state, migratedSeed);
  assert.equal(loaded.settings.globalShortcut, 'Ctrl+Shift+Space');
  assert.equal(loaded.settings.closeToTray, false);
  assert.ok(storage.getItem(SETTINGS_KEY));
});
test('corrupt stored data is preserved and ordinary writes are blocked', async () => {
  const raw = '{broken'; const storage = environment({ [STORAGE_KEY]: raw }); const persistence = new Persistence();
  const loaded = await persistence.load();
  assert.equal(loaded.runtime.storageWritable, false);
  assert.ok(loaded.runtime.warnings.length);
  await assert.rejects(persistence.save(seed), /暂停/);
  assert.equal(storage.getItem(STORAGE_KEY), raw);
});
test('valid import repairs corrupt state and preserves exact original backup', async () => {
  const raw = '{broken'; const storage = environment({ [STORAGE_KEY]: raw }); const persistence = new Persistence();
  await persistence.load(); await persistence.save(seed, { imported: true });
  assert.equal(storage.getItem(BACKUP_KEY), raw);
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), migratedSeed);
  assert.equal(persistence.writable, true);
});
test('failed backup write never replaces current records', async () => {
  const raw = JSON.stringify(seed); const storage = environment({ [STORAGE_KEY]: raw }); const persistence = new Persistence();
  await persistence.load(); storage.failWriteKey = BACKUP_KEY;
  await assert.rejects(persistence.save(makeEmpty(), { imported: true }), /quota/);
  assert.equal(storage.getItem(STORAGE_KEY), raw);
});
test('failed state write does not claim success or advance expected revision', async () => {
  const raw = JSON.stringify(seed); const storage = environment({ [STORAGE_KEY]: raw }); const persistence = new Persistence();
  await persistence.load(); storage.failWriteKey = STORAGE_KEY;
  await assert.rejects(persistence.save(makeEmpty()), /quota/);
  assert.equal(persistence.expectedRaw, raw);
  assert.equal(storage.getItem(STORAGE_KEY), raw);
});
test('stale window cannot overwrite newer records', async () => {
  const storage = environment({ [STORAGE_KEY]: JSON.stringify(seed) }); const first = new Persistence(); const second = new Persistence();
  await first.load(); await second.load(); await first.save(makeEmpty());
  await assert.rejects(second.save(seed), /另一个窗口/);
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), makeEmpty());
  second.acceptExternal(storage.getItem(STORAGE_KEY));
  await second.save(seed);
  assert.deepEqual(JSON.parse(storage.getItem(STORAGE_KEY)), migratedSeed);
});
test('malformed external updates are rejected without accepting the revision', async () => {
  environment({ [STORAGE_KEY]: JSON.stringify(seed) }); const persistence = new Persistence(); await persistence.load(); const before = persistence.expectedRaw;
  assert.throws(() => persistence.acceptExternal('{broken'), /JSON/);
  assert.equal(persistence.expectedRaw, before);
});
test('storage read denial becomes read-only with a clear warning', async () => {
  const storage = environment(); storage.failRead = true; const persistence = new Persistence();
  const loaded = await persistence.load();
  assert.equal(loaded.runtime.storageWritable, false);
  assert.ok(loaded.runtime.warnings.some(w => w.includes('无法读取')));
});
