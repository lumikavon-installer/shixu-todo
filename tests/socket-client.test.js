import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const CLIENT = fileURLToPath(new URL('../.agents/skills/shixu-socket/scripts/shixu.mjs', import.meta.url));
const MAX_BYTES = 6 * 1024 * 1024;
const ok = (request, result = {}, revision = 7) => ({ id: request.id, ok: true, result, revision });
const send = (socket, response) => socket.end(`${JSON.stringify(response)}\n`);

async function fixture(t, handler = (request, socket) => send(socket, ok(request))) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sx-'));
  if (process.platform !== 'win32') await chmod(directory, 0o700);
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\sx-${randomUUID()}` : path.join(directory, 's.sock');
  const token = `private-${randomUUID()}`;
  const discovery = path.join(directory, 'automation.json');
  const tokenFile = path.join(directory, 'auth.txt');
  const config = { protocolVersion: 1, transport: process.platform === 'win32' ? 'pipe' : 'unix', endpoint, pid: process.pid, token, version: '0.0.2' };
  await writeFile(discovery, JSON.stringify(config), { mode: 0o600 });
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const requests = [];
  const connections = new Set();
  const failures = [];
  const server = net.createServer(socket => {
    connections.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => connections.delete(socket));
    let buffered = '';
    let handled = false;
    socket.on('data', chunk => {
      buffered += chunk.toString('utf8');
      if (handled || !buffered.includes('\n')) return;
      handled = true;
      try {
        const request = JSON.parse(buffered.slice(0, buffered.indexOf('\n')));
        requests.push(request);
        if (request.token !== token) {
          return send(socket, { id: request.id, ok: false, error: { code: 'UNAUTHORIZED', message: '认证失败' }, revision: 7 });
        }
        handler(request, socket);
      } catch (error) { failures.push(error); socket.destroy(); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  t.after(async () => {
    for (const socket of connections) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  return { directory, endpoint, discovery, tokenFile, token, requests, config };
}

function run(args, { input, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const executable = process.env.SHIXU_CLI_EXECUTABLE || process.execPath;
    const child = spawn(executable, process.env.SHIXU_CLI_EXECUTABLE ? args : [CLIENT, ...args], {
      cwd: os.tmpdir(), env: { ...process.env, SHIXU_RUNTIME_DIR: path.join(os.tmpdir(), 'sx-no-discovery'), ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.stdin.on('error', () => {});
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    child.stdin.end(input);
  });
}
const call = (f, method, params = {}) => run([method, '--discovery', f.discovery, '--params', JSON.stringify(params)]);
const body = result => JSON.parse(result.code === 0 ? result.stdout : result.stderr);
function noCredentials(result, token) {
  assert.ok(!`${result.stdout}${result.stderr}`.includes(token), 'CLI output must not contain the credential');
}

test('help is Chinese, needs no discovery, and documents exit codes and uncertain writes', async () => {
  const result = await run(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /TODO清单/);
  assert.match(result.stdout, /expectedRevision/);
  assert.match(result.stdout, /outcomeUnknown/);
  assert.equal(result.stderr, '');
});

test('real discovery via SHIXU_RUNTIME_DIR authenticates, frames UTF-8 JSON and retains revision', async t => {
  const f = await fixture(t, (request, socket) => send(socket, ok(request, { app: '拾序' }, 19)));
  const result = await run(['system.ping'], { env: { SHIXU_RUNTIME_DIR: f.directory } });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(body(result).result, { app: '拾序' });
  assert.equal(body(result).revision, 19);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(Object.keys(f.requests[0]).sort(), ['id', 'method', 'params', 'token']);
  assert.match(f.requests[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(f.requests[0].token, f.token);
  assert.deepEqual(f.requests[0].params, {});
  noCredentials(result, f.token);
});

test('explicit discovery and socket plus token-file override defaults; wrong token is a remote failure', async t => {
  const f = await fixture(t);
  assert.equal((await call(f, 'system.ping')).code, 0);
  const direct = await run(['system.ping', '--socket', f.endpoint, '--token-file', f.tokenFile]);
  assert.equal(direct.code, 0);
  noCredentials(direct, f.token);
  await writeFile(f.tokenFile, 'wrong-credential\n');
  const denied = await run(['system.ping', '--socket', f.endpoint, '--token-file', f.tokenFile]);
  assert.equal(denied.code, 1);
  assert.equal(body(denied).error.code, 'UNAUTHORIZED');
  assert.equal(body(denied).revision, 7);
  assert.equal(denied.stdout, '');
  noCredentials(denied, 'wrong-credential');
});

test('params-file and stdin preserve Chinese notes, newlines and exact parameters', async t => {
  const f = await fixture(t, (request, socket) => send(socket, ok(request, request.params)));
  const params = { task: { title: '整理合同', date: '2026-05-04', notes: '第一行\n第二行「保留」' }, expectedRevision: 7 };
  const file = path.join(f.directory, 'params.json');
  await writeFile(file, `\uFEFF${JSON.stringify(params)}`);
  const fromFile = await run(['tasks.create', '--discovery', f.discovery, '--params-file', file]);
  const fromStdin = await run(['tasks.create', '--discovery', f.discovery, '--stdin'], { input: JSON.stringify(params) });
  assert.equal(fromFile.code, 0);
  assert.equal(fromStdin.code, 0);
  assert.deepEqual(f.requests.map(request => request.params), [params, params]);
  assert.notEqual(f.requests[0].id, f.requests[1].id);
});

test('task and schedule CRUD send frozen fields and expectedRevision; completion does not delete', async t => {
  let revision = 0;
  const records = new Map();
  const f = await fixture(t, (request, socket) => {
    const [kind, operation] = request.method.split('.');
    const p = request.params;
    if (request.method === 'system.ping') return send(socket, ok(request, { version: '0.0.2' }, revision));
    if (operation === 'list') return send(socket, ok(request, { items: [...records.values()], total: records.size }, revision));
    if (operation === 'get') return send(socket, ok(request, records.get(p.id), revision));
    if (p.expectedRevision !== revision) return send(socket, { id: request.id, ok: false, error: { code: 'CONFLICT', message: '版本冲突' }, revision });
    const id = p.id || `${kind}-1`;
    if (operation === 'create') records.set(id, { id, done: false, ...p[kind === 'tasks' ? 'task' : 'schedule'] });
    if (operation === 'update') records.set(id, { ...records.get(id), ...p.changes });
    if (operation === 'complete') records.set(id, { ...records.get(id), done: p.done });
    if (operation === 'delete') records.delete(id);
    revision++;
    send(socket, ok(request, operation === 'delete' ? { id, deleted: true } : records.get(id), revision));
  });
  assert.equal(body(await call(f, 'system.ping')).revision, 0);
  for (const kind of ['tasks', 'schedules']) {
    const record = kind === 'tasks'
      ? { title: '周报', project: '工作', priority: 'high', date: '2026-05-04', time: '09:00', notes: '带上数据\n核对', reminderAt: '2026-05-04T08:50:00+08:00' }
      : { title: '例会', start: '2026-05-04T09:00', end: '2026-05-04T10:00', notes: '线上', reminderMinutes: 10 };
    const createParams = { [kind === 'tasks' ? 'task' : 'schedule']: record, expectedRevision: revision };
    const created = body(await call(f, `${kind}.create`, createParams));
    assert.equal(created.ok, true);
    assert.deepEqual(f.requests.at(-1).params, createParams);
    const id = created.result.id;
    assert.equal(body(await call(f, `${kind}.get`, { id })).result.title, record.title);
    const filter = { done: false, from: '2026-05-04', to: '2026-05-10', query: record.title, limit: 500, offset: 0, ...(kind === 'tasks' ? { project: '工作' } : {}) };
    const listed = body(await call(f, `${kind}.list`, filter));
    assert.deepEqual(f.requests.at(-1).params, filter);
    assert.equal(listed.result.total, 1);
    const changes = kind === 'tasks' ? { notes: '已核对', date: '2026-05-05' } : { start: '2026-05-04T11:00', end: '2026-05-04T12:00', reminderMinutes: null };
    const changed = body(await call(f, `${kind}.update`, { id, changes, expectedRevision: revision }));
    assert.equal(changed.ok, true);
    assert.deepEqual(f.requests.at(-1).params.changes, changes);
    assert.equal(changed.result.title, record.title);
    const completed = body(await call(f, `${kind}.complete`, { id, done: true, expectedRevision: revision }));
    assert.equal(completed.result.done, true);
    assert.equal(body(await call(f, `${kind}.get`, { id })).result.id, id);
    const reopened = body(await call(f, `${kind}.complete`, { id, done: false, expectedRevision: revision }));
    assert.equal(reopened.result.done, false);
    const deleted = body(await call(f, `${kind}.delete`, { id, expectedRevision: revision }));
    assert.deepEqual(deleted.result, { id, deleted: true });
  }
  const ids = f.requests.map(request => request.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('conflict retains new revision, sends exactly once, then permits a deliberate fresh patch', async t => {
  let updated = false;
  const f = await fixture(t, (request, socket) => {
    if (request.method === 'schedules.get') return send(socket, ok(request, { id: 'meeting-7', title: '他人已改名', start: '2026-05-04T09:00', end: '2026-05-04T10:00' }, 9));
    if (request.params.expectedRevision === 8) return send(socket, { id: request.id, ok: false, error: { code: 'CONFLICT', message: '请重新读取' }, revision: 9 });
    updated = true;
    send(socket, ok(request, { id: 'meeting-7', title: '他人已改名', ...request.params.changes }, 10));
  });
  const changes = { start: '2026-05-04T14:00', end: '2026-05-04T15:00' };
  const conflict = await call(f, 'schedules.update', { id: 'meeting-7', changes, expectedRevision: 8 });
  assert.equal(conflict.code, 1);
  assert.equal(body(conflict).revision, 9);
  assert.equal(f.requests.length, 1);
  assert.equal(updated, false);
  const fresh = body(await call(f, 'schedules.get', { id: 'meeting-7' }));
  const retried = body(await call(f, 'schedules.update', { id: 'meeting-7', changes, expectedRevision: fresh.revision }));
  assert.equal(retried.result.title, '他人已改名');
  assert.equal(retried.revision, 10);
  assert.deepEqual(f.requests.at(-1).params.changes, changes);
});

test('projects and server day/week/month statistics pass through with revision', async t => {
  const period = { start: '2026-05-04', end: '2026-05-10', completed: 3, pending: 2, total: 5, rate: 60 };
  const stats = { day: { ...period, end: '2026-05-04' }, week: period, month: { ...period, start: '2026-05-01', end: '2026-05-31' } };
  const f = await fixture(t, (request, socket) => send(socket, ok(request, request.method === 'stats.get' ? stats : ['工作', '生活'])));
  assert.deepEqual(body(await call(f, 'projects.list')).result, ['工作', '生活']);
  assert.deepEqual(body(await call(f, 'stats.get')).result, stats);
  assert.ok(f.requests.every(request => Object.keys(request.params).length === 0));
});

test('invalid CLI and missing or invalid expectedRevision fail before connecting', async t => {
  const f = await fixture(t);
  const invalid = [
    [], ['bogus.method'], ['system.ping', '--token', 'do-not-echo-this'],
    ['system.ping', '--params', '{}', '--stdin'], ['system.ping', '--params', '{}', '--params', '{}'],
    ['system.ping', '--params', '[1]'], ['system.ping', '--params', '{bad'],
    ['system.ping', '--socket', f.endpoint], ['system.ping', '--token-file', f.tokenFile],
    ['system.ping', '--discovery', f.discovery, '--socket', f.endpoint, '--token-file', f.tokenFile],
  ];
  for (const expectedRevision of [undefined, -1, 1.2, '7', null, Number.MAX_SAFE_INTEGER + 1]) {
    invalid.push(['tasks.delete', '--params', JSON.stringify({ id: 't-1', expectedRevision })]);
  }
  for (const args of invalid) {
    const result = await run(args);
    assert.equal(result.code, 2, `invalid argument set ${invalid.indexOf(args)} must fail locally`);
    assert.equal(result.stdout, '');
    assert.equal(body(result).ok, false);
    assert.ok(!result.stderr.includes('do-not-echo-this'));
  }
  assert.equal(f.requests.length, 0);
});

test('invalid discovery versions and endpoints fail closed without echoing token', async t => {
  const f = await fixture(t);
  for (const changes of [{ protocolVersion: 2 }, { version: '9' }, { pid: 0 }, { transport: 'http' }, { endpoint: 'http://localhost' }, { token: '' }]) {
    await writeFile(f.discovery, JSON.stringify({ ...f.config, ...changes }));
    const result = await call(f, 'system.ping');
    assert.equal(result.code, 2);
    assert.equal(body(result).error.code, 'INVALID_DISCOVERY');
    noCredentials(result, f.token);
  }
  await writeFile(f.discovery, `{not-json ${f.token}`);
  const malformed = await call(f, 'system.ping');
  assert.equal(malformed.code, 2);
  noCredentials(malformed, f.token);
  assert.equal(f.requests.length, 0);
});

test('Unix discovery directory 0700 and credentials 0600 are enforced', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await chmod(f.discovery, 0o644);
  assert.equal(body(await call(f, 'system.ping')).error.code, 'INSECURE_PERMISSIONS');
  await chmod(f.discovery, 0o600);
  await chmod(f.directory, 0o755);
  assert.equal(body(await call(f, 'system.ping')).error.code, 'INSECURE_PERMISSIONS');
  await chmod(f.directory, 0o700);
  await chmod(f.tokenFile, 0o644);
  const result = await run(['system.ping', '--socket', f.endpoint, '--token-file', f.tokenFile]);
  assert.equal(body(result).error.code, 'INSECURE_PERMISSIONS');
  assert.equal(f.requests.length, 0);
});

test('mismatched id, ok, revision and malformed success/error shapes are protocol failures', async t => {
  let mutate;
  const f = await fixture(t, (request, socket) => send(socket, mutate(ok(request))));
  for (mutate of [
    value => ({ ...value, id: 'another-request' }), value => ({ ...value, ok: 'true' }),
    value => ({ ...value, revision: -1 }), value => ({ ...value, revision: 1.5 }),
    ({ revision, ...value }) => value, ({ result, ...value }) => value,
    value => ({ ...value, error: { code: 'INVALID', message: 'mixed' } }),
    value => ({ id: value.id, ok: false, revision: 7 }),
    value => ({ id: value.id, ok: false, revision: 7, error: { code: 4, message: 'bad' } }),
    value => ({ id: value.id, ok: false, revision: 7, error: { code: 'BAD', message: null } }),
  ]) {
    const result = await call(f, 'system.ping');
    assert.equal(result.code, 3);
    assert.equal(body(result).error.code, 'INVALID_RESPONSE');
    assert.equal(body(result).outcomeUnknown, false);
    noCredentials(result, f.token);
  }
});

test('fragmented UTF-8 is decoded only after the full line arrives', async t => {
  const f = await fixture(t, (request, socket) => {
    const data = Buffer.from(`${JSON.stringify(ok(request, { title: '中文待办' }))}\n`);
    const split = data.indexOf(Buffer.from('中')) + 1;
    socket.write(data.subarray(0, split));
    setImmediate(() => socket.end(data.subarray(split)));
  });
  const result = await call(f, 'system.ping');
  assert.equal(result.code, 0);
  assert.equal(body(result).result.title, '中文待办');
});

test('invalid UTF-8, invalid JSON, extra lines and early EOF are rejected', async t => {
  let response;
  const f = await fixture(t, (_request, socket) => socket.end(response));
  for (response of [Buffer.from([0xff, 10]), 'not-json\n', '{}\n{}\n', '{"ok":true}']) {
    const result = await call(f, 'system.ping');
    assert.equal(result.code, 3);
    assert.ok(['INVALID_RESPONSE', 'INCOMPLETE_RESPONSE'].includes(body(result).error.code));
  }
});

test('credentials are removed from nested success fields, object keys, and remote error messages', async t => {
  let rejectRequest = false;
  const f = await fixture(t, (request, socket) => {
    if (rejectRequest) return send(socket, { id: request.id, ok: false, error: { code: `DENIED-${f.token}`, message: `secret ${f.token}`, token: f.token }, revision: 7, token: f.token });
    send(socket, { ...ok(request, { token: f.token, nested: [{ title: `secret=${f.token}`, apiKey: f.token, [f.token]: 'value' }] }), token: f.token });
  });
  const success = await call(f, 'system.ping');
  assert.equal(success.code, 0);
  noCredentials(success, f.token);
  assert.ok(!Object.hasOwn(body(success).result, 'token'));
  assert.match(body(success).result.nested[0].title, /REDACTED/);
  rejectRequest = true;
  const failure = await call(f, 'system.ping');
  assert.equal(failure.code, 1);
  noCredentials(failure, f.token);
  assert.equal(body(failure).revision, 7);
});

test('6 MiB response boundary is accepted; a larger response fails without dumping payload', async t => {
  let oversized = false;
  const f = await fixture(t, (request, socket) => {
    const envelope = ok(request, { notes: '' });
    const overhead = Buffer.byteLength(`${JSON.stringify(envelope)}\n`);
    envelope.result.notes = 'x'.repeat(MAX_BYTES - overhead + (oversized ? 1 : 0));
    socket.end(`${JSON.stringify(envelope)}\n`);
  });
  const boundary = await call(f, 'system.ping');
  assert.equal(boundary.code, 0);
  assert.ok(body(boundary).result.notes.length > 6_000_000);
  oversized = true;
  const large = await call(f, 'system.ping');
  assert.equal(large.code, 3);
  assert.equal(body(large).error.code, 'RESPONSE_TOO_LARGE');
  assert.ok(large.stderr.length < 500);
});

test('a sent write with a disconnected or invalid response is uncertain and is never retried', async t => {
  let validJSON = false;
  const f = await fixture(t, (_request, socket) => socket.end(validJSON ? '{}\n' : ''));
  for (validJSON of [false, true]) {
    const before = f.requests.length;
    const result = await call(f, 'tasks.create', { task: { title: '不要重复创建' }, expectedRevision: 7 });
    assert.equal(result.code, 3);
    assert.equal(body(result).outcomeUnknown, true);
    assert.match(body(result).error.message, /结果不确定.*不要盲目重试/);
    assert.equal(f.requests.length, before + 1);
    noCredentials(result, f.token);
  }
});

test('a real 5 second timeout marks a sent write uncertain and does not retry', { timeout: 12000 }, async t => {
  const f = await fixture(t, () => {});
  const started = Date.now();
  const result = await call(f, 'schedules.update', { id: 's-1', changes: { notes: '已发送' }, expectedRevision: 7 });
  assert.ok(Date.now() - started >= 4900);
  assert.equal(result.code, 3);
  assert.equal(body(result).error.code, 'TIMEOUT');
  assert.equal(body(result).outcomeUnknown, true);
  assert.equal(f.requests.length, 1);
  noCredentials(result, f.token);
});

test('connection failure before sending has a distinct exit and no uncertain-write claim', async t => {
  const f = await fixture(t);
  const absent = process.platform === 'win32' ? `\\\\.\\pipe\\sx-absent-${randomUUID()}` : path.join(f.directory, 'absent.sock');
  const result = await run(['tasks.delete', '--socket', absent, '--token-file', f.tokenFile, '--params', '{"id":"t-1","expectedRevision":7}']);
  assert.equal(result.code, 3);
  assert.equal(body(result).error.code, 'CONNECTION_FAILED');
  assert.equal(body(result).outcomeUnknown, false);
  assert.equal(f.requests.length, 0);
});

test('requests beyond the server 64 KiB bound fail before sending and never dump parameters', async t => {
  const f = await fixture(t);
  const result = await run(['tasks.create', '--discovery', f.discovery, '--stdin'], {
    input: JSON.stringify({ task: { title: '请求上限', notes: `${f.token}${'x'.repeat(64 * 1024)}` }, expectedRevision: 7 }),
  });
  assert.equal(result.code, 2);
  assert.equal(body(result).error.code, 'REQUEST_TOO_LARGE');
  assert.equal(f.requests.length, 0);
  assert.ok(result.stderr.length < 500);
  noCredentials(result, f.token);
});
