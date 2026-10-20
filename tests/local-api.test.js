import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import * as model from '../src/model.js';
const require = createRequire(import.meta.url);
const { startLocalApi, REQUEST_LIMIT } = require('../electron/local-api.js');
const { createAutomationService } = require('../electron/automation.js');

async function setup(t, options = {}) {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-api-'));
  let state = model.makeEmpty(), revision = 0, writable = true;
  const service = createAutomationService({ model, getState: () => state, getRevision: () => revision,
    isWritable: () => writable, now: () => new Date('2026-10-20T10:00:00Z'),
    statistics: () => ({ day: { completed: 0, pending: state.tasks.length } }),
    saveState: (candidate, expected) => { assert.equal(expected, revision); state = candidate; revision++; }, ...options });
  const server = await startLocalApi({ runtimeDir, handle: service.handle, getRevision: () => revision });
  t.after(async () => { await server.close(); fs.rmSync(runtimeDir, { recursive: true, force: true }); });
  async function raw(chunks) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(server.descriptor.endpoint);
      let response = '';
      socket.setTimeout(2000, () => { socket.destroy(); reject(new Error('test request timeout')); });
      socket.on('error', reject);
      socket.on('data', chunk => response += chunk.toString('utf8'));
      socket.on('end', () => { try { resolve(JSON.parse(response)); } catch (error) { reject(error); } });
      socket.on('connect', async () => {
        for (const chunk of chunks) { socket.write(chunk); await new Promise(resolve => setImmediate(resolve)); }
      });
    });
  }
  const request = (method, params = {}, token = server.descriptor.token) => raw([JSON.stringify({ id: randomUUID(), method, params, token }) + '\n']);
  return { server, request, raw, runtimeDir, state: () => state, revision: () => revision, setWritable(value) { writable = value; } };
}

test('local API authenticates, discovers a local endpoint and never echoes credentials', async t => {
  const api = await setup(t);
  const descriptor = JSON.parse(fs.readFileSync(api.server.discoveryPath, 'utf8'));
  assert.equal(descriptor.protocolVersion, 1);
  assert.equal(descriptor.transport, process.platform === 'win32' ? 'pipe' : 'unix');
  assert.equal(descriptor.version, '0.0.1');
  const pong = await api.request('system.ping');
  assert.equal(pong.ok, true); assert.equal(pong.revision, 0);
  assert.equal(pong.result.writable, true);
  for (const token of ['', 'wrong', '密钥', 'x'.repeat(1000)]) {
    const denied = await api.request('tasks.list', {}, token);
    assert.equal(denied.ok, false); assert.equal(denied.error.code, 'UNAUTHORIZED');
    assert.ok(!JSON.stringify(denied).includes(descriptor.token));
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(api.runtimeDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(api.server.discoveryPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(descriptor.endpoint).mode & 0o777, 0o600);
  }
});

test('tasks CRUD uses canonical validation, explicit revisions and completion timestamps', async t => {
  const api = await setup(t);
  const created = await api.request('tasks.create', { expectedRevision: 0, task: { title: '第三方待办', date: '2026-10-20', notes: '保留备注' } });
  assert.equal(created.ok, true); assert.equal(created.revision, 1);
  const id = created.result.id;
  assert.equal(created.result.project, 'default');
  const updated = await api.request('tasks.update', { id, expectedRevision: 1, changes: { title: '已修改', priority: 'high' } });
  assert.equal(updated.result.notes, '保留备注'); assert.equal(updated.result.title, '已修改');
  const stale = await api.request('tasks.delete', { id, expectedRevision: 1 });
  assert.equal(stale.error.code, 'CONFLICT'); assert.equal(api.state().tasks.length, 1);
  const done = await api.request('tasks.complete', { id, expectedRevision: 2, done: true });
  assert.equal(done.result.completedAt, '2026-10-20T10:00:00.000Z');
  const queried = await api.request('tasks.list', { done: true, from: '2026-10-20', to: '2026-10-20', query: '修改' });
  assert.equal(queried.result.total, 1);
  const restored = await api.request('tasks.complete', { id, expectedRevision: 3, done: false });
  assert.equal(restored.result.completedAt, null);
  const invalid = await api.request('tasks.update', { id, expectedRevision: 4, changes: { date: '2026-02-30' } });
  assert.equal(invalid.error.code, 'INVALID_PARAMS'); assert.equal(api.revision(), 4);
  const deleted = await api.request('tasks.delete', { id, expectedRevision: 4 });
  assert.deepEqual(deleted.result, { id, deleted: true }); assert.equal(api.state().tasks.length, 0);
  assert.equal((await api.request('tasks.get', { id })).error.code, 'NOT_FOUND');
});

test('schedules CRUD rejects invalid intervals and preserves untouched fields', async t => {
  const api = await setup(t);
  const created = await api.request('schedules.create', { expectedRevision: 0, schedule: { title: '项目会议', start: '2026-10-20T14:00', end: '2026-10-20T15:00', notes: '会议资料', reminderMinutes: 0 } });
  assert.equal(created.ok, true);
  const id = created.result.id;
  const invalid = await api.request('schedules.update', { id, expectedRevision: 1, changes: { end: '2026-10-20T13:00' } });
  assert.equal(invalid.error.code, 'INVALID_PARAMS'); assert.equal(api.revision(), 1);
  const updated = await api.request('schedules.update', { id, expectedRevision: 1, changes: { start: '2026-10-20T16:00', end: '2026-10-20T17:00' } });
  assert.equal(updated.result.notes, '会议资料'); assert.equal(updated.result.reminderMinutes, 0);
  assert.equal((await api.request('schedules.complete', { id, expectedRevision: 2, done: true })).result.done, true);
  assert.equal((await api.request('schedules.list', { done: true, from: '2026-10-20' })).result.total, 1);
  assert.equal((await api.request('schedules.get', { id })).result.start, '2026-10-20T16:00');
  assert.equal((await api.request('schedules.delete', { id, expectedRevision: 3 })).result.deleted, true);
});

test('two writers cannot commit the same revision and read-only state cannot be mutated', async t => {
  const api = await setup(t);
  const responses = await Promise.all(['A', 'B'].map(title => api.request('tasks.create', { expectedRevision: 0, task: { title } })));
  assert.equal(responses.filter(response => response.ok).length, 1);
  assert.equal(responses.filter(response => response.error?.code === 'CONFLICT').length, 1);
  assert.equal(api.state().tasks.length, 1);
  api.setWritable(false);
  assert.equal((await api.request('tasks.create', { expectedRevision: 1, task: { title: '拒绝' } })).error.code, 'READ_ONLY');
  assert.equal((await api.request('tasks.list')).ok, true);
});

test('malformed and oversized frames, unsupported fields and pagination never reach storage', async t => {
  const api = await setup(t);
  assert.equal((await api.raw(['{bad}\n'])).error.code, 'INVALID_REQUEST');
  assert.equal((await api.raw([Buffer.from([0xff, 10])])).error.code, 'INVALID_REQUEST');
  assert.equal((await api.raw(['x'.repeat(REQUEST_LIMIT + 1)])).error.code, 'REQUEST_TOO_LARGE');
  assert.equal((await api.request('shell.exec', { command: 'whoami' })).error.code, 'METHOD_NOT_FOUND');
  for (const params of [{ limit: 501 }, { offset: -1 }, { done: 'true' }, { from: 'bad' }, { from: '2026-12-01', to: '2026-01-01' }, { token: 'unexpected' }]) {
    assert.equal((await api.request('tasks.list', params)).error.code, 'INVALID_PARAMS');
  }
  assert.equal((await api.request('tasks.create', { task: { title: 'missing revision' } })).error.code, 'INVALID_PARAMS');
  assert.equal((await api.request('tasks.create', { expectedRevision: 0, task: { title: 'bad', id: 'supplied' } })).error.code, 'INVALID_PARAMS');
  const frame = Buffer.from(JSON.stringify({ id: 'fragment', method: 'tasks.create', params: { expectedRevision: 0, task: { title: '跨字节中文' } }, token: api.server.descriptor.token }) + '\n');
  const cut = frame.indexOf(Buffer.from('中')) + 1;
  const response = await api.raw([frame.subarray(0, cut), frame.subarray(cut)]);
  assert.equal(response.result.title, '跨字节中文');
  assert.equal(api.revision(), 1);
});

test('cleanup removes only owned discovery and socket files', async t => {
  const api = await setup(t);
  const discovery = api.server.discoveryPath;
  await api.server.close();
  assert.equal(fs.existsSync(discovery), false);
  if (process.platform !== 'win32') assert.equal(fs.existsSync(api.server.descriptor.endpoint), false);
  fs.writeFileSync(discovery, '{"token":"replacement"}');
  await api.server.close();
  assert.equal(fs.existsSync(discovery), true);
});

test('Unix socket startup rejects an occupied regular file and an active endpoint', { skip: process.platform === 'win32' }, async t => {
  const api = await setup(t);
  await assert.rejects(startLocalApi({ runtimeDir: api.runtimeDir, handle: () => ({}), getRevision: () => 0 }), /另一个实例/);
  await api.server.close();
  const endpoint = path.join(api.runtimeDir, 'api.sock');
  fs.writeFileSync(endpoint, 'do not replace');
  await assert.rejects(startLocalApi({ runtimeDir: api.runtimeDir, handle: () => ({}), getRevision: () => 0 }), /其他文件/);
  assert.equal(fs.readFileSync(endpoint, 'utf8'), 'do not replace');
});


test('Unix close preserves a replacement regular file and a replacement active socket', { skip: process.platform === 'win32' }, async t => {
  for (const kind of ['file', 'socket']) {
    const api = await setup(t);
    const endpoint = api.server.descriptor.endpoint;
    fs.renameSync(endpoint, endpoint + '.old');
    let replacement;
    if (kind === 'file') fs.writeFileSync(endpoint, 'must remain');
    else {
      replacement = net.createServer(socket => socket.end());
      await new Promise((resolve, reject) => { replacement.once('error', reject); replacement.listen(endpoint, resolve); });
    }
    try {
      await api.server.close();
      assert.equal(fs.existsSync(endpoint), true, kind);
      if (kind === 'file') assert.equal(fs.readFileSync(endpoint, 'utf8'), 'must remain');
      else assert.equal(replacement.listening, true);
    } finally { if (replacement) await new Promise(resolve => replacement.close(resolve)); }
  }
});

test('unexpected validator failures cannot leak raw diagnostic messages', async t => {
  const secret = 'synthetic-private-value-that-must-never-appear';
  const api = await setup(t, { model: { ...model, normalizeState() { throw new Error(secret); } } });
  const response = await api.request('tasks.create', { expectedRevision: 0, task: { title: 'valid input' } });
  assert.equal(response.ok, false);
  assert.ok(!JSON.stringify(response).includes(secret));
  assert.equal(api.revision(), 0);
});
