import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { createAiService } = createRequire(import.meta.url)('../electron/ai.js');
const SECRET = 'synthetic-test-secret';
const form = { baseUrl: 'https://example.test/unsaved/v1', model: 'unsaved-model', apiKey: SECRET };
const completion = (content = 'OK') => new Response(JSON.stringify({ choices: [{ message: { content } }] }));

function setup(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shixu-ai-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '.config', 'ai.yml');
  return { home, file, service: createAiService({ home, ...options }) };
}

function writeSaved(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = `# preserve this exactly\nother: keep\nai:\n  openai:\n    base_url: https://example.test/saved\n    model: saved-model\n    api_key: ${SECRET}\n`;
  fs.writeFileSync(file, original);
  return original;
}

test('manager-encrypted keys are never sent as credentials or rewritten', async t => {
  let requests = 0;
  const { service, file } = setup(t, { fetchImpl: async () => { requests++; return completion(); } });
  const original = writeSaved(file).replace(SECRET, 'ENC(v1:synthetic-ciphertext)');
  fs.writeFileSync(file, original);
  assert.throws(() => service.getConfig());
  assert.throws(() => service.saveConfig({ ...form, apiKey: '' }));
  await assert.rejects(service.testConfig({ ...form, apiKey: '' }));
  assert.equal(requests, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('AI sync preserves unrelated YAML, supports clearing a key and rejects stale or extra fields', t => {
  const { service, file } = setup(t);
  writeSaved(file);
  fs.appendFileSync(file, '    extra: preserve\n');
  const { digest } = createRequire(import.meta.url)('../electron/config-sync.js');
  const current = service.syncRead();
  const expected = digest(current);
  const next = { baseUrl: 'https://example.test/new', model: 'new-model', apiKey: '' };
  service.syncApply(next, expected);
  assert.deepEqual(service.syncRead(), next);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /other: keep/);
  assert.match(text, /extra: preserve/);
  assert.throws(() => service.syncApply(current, expected), /SYNC_LOCAL_CHANGED/);
  assert.throws(() => service.syncApply({ ...next, extra: SECRET }, digest(next)), error => !error.message.includes(SECRET));
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('testConfig sends only a minimal completion using unsaved form and never saves', async t => {
  const calls = [];
  const { service, file, home } = setup(t, { fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return completion(`provider-private-detail ${SECRET}`);
  } });
  const original = writeSaved(file);
  fs.writeFileSync(path.join(home, 'tasks.json'), 'private-task-schedule-history');
  const result = await service.testConfig({ baseUrl: `  ${form.baseUrl}/  `, model: ` ${form.model} `, apiKey: ' unsaved-secret ' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${form.baseUrl}/chat/completions`);
  const options = calls[0].options;
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Authorization, 'Bearer unsaved-secret');
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), { model: form.model, stream: false, max_tokens: 1,
    messages: [{ role: 'user', content: 'Reply OK.' }] });
  assert.deepEqual(Object.keys(result).sort(), ['elapsedMs', 'model']);
  assert.equal(result.model, form.model);
  assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0);
  assert.doesNotMatch(JSON.stringify(result), /secret|provider-private-detail/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['ai.yml']);
  assert.equal(fs.readFileSync(path.join(home, 'tasks.json'), 'utf8'), 'private-task-schedule-history');
});

test('blank or omitted API key retains saved key without persisting URL/model', async t => {
  const { service, file } = setup(t, { fetchImpl: async (url, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(url, 'http://127.0.0.1:1234/v1/chat/completions');
    return completion();
  } });
  const original = writeSaved(file);
  for (const apiKey of ['', '  ', undefined]) {
    const result = await service.testConfig({ ...form, baseUrl: 'http://127.0.0.1:1234/v1/chat/completions/', apiKey });
    assert.equal(result.model, form.model);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['ai.yml']);
});

test('explicit current key works without any saved config and does not create files', async t => {
  const { service, home, file } = setup(t, { fetchImpl: async () => completion() });
  assert.equal((await service.testConfig(form)).model, form.model);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(home), []);
  // A fully specified form does not depend on a broken on-disk configuration.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'ai: [broken');
  assert.equal((await service.testConfig(form)).model, form.model);
  assert.equal(fs.readFileSync(file, 'utf8'), 'ai: [broken');
  await assert.rejects(service.testConfig({ ...form, apiKey: '' }), /配置/);
});

test('invalid, unsafe or incomplete forms never issue a request', async t => {
  let calls = 0;
  const { service } = setup(t, { fetchImpl: async () => { calls++; return completion(); } });
  for (const input of [null, [], {}, { ...form, apiKey: null }, { ...form, model: 4 },
    { ...form, context: 'private' }, { ...form, messages: [] },
    { ...form, model: 'bad\nmodel' }, { ...form, apiKey: 'bad\nsecret' },
    { ...form, model: SECRET }, { ...form, model: '' }, { ...form, baseUrl: '' },
    { ...form, apiKey: '' }, { ...form, model: 'x'.repeat(257) },
    { ...form, apiKey: 'x'.repeat(8193) },
    ...['http://example.test/v1', 'file:///tmp/secret', 'https://key@example.test/v1',
      'https://example.test/v1?key=secret', 'https://example.test/v1#secret',
      'https://example.test/' + 'x'.repeat(2048)].map(baseUrl => ({ ...form, baseUrl }))]) {
    await assert.rejects(service.testConfig(input), error => !error.message.includes(SECRET));
  }
  assert.equal(calls, 0);
});

test('HTTP errors, redirects, network errors and malformed envelopes never expose provider details', async t => {
  const failure = `provider-private-detail ${SECRET}`;
  const providers = [
    () => new Response(failure, { status: 401 }),
    () => new Response(failure, { status: 429 }),
    () => new Response(failure, { status: 302, headers: { location: 'https://steal.test' } }),
    () => ({ ok: true, redirected: true, body: { cancel: async () => {} } }),
    () => { throw new Error(failure); },
    () => new Response(failure),
    () => new Response('{"choices":[]}'),
    () => new Response('{"choices":[{"message":{"content":null}}]}'),
  ];
  for (const provider of providers) {
    const { service, file } = setup(t, { fetchImpl: async () => provider() });
    const original = writeSaved(file);
    await assert.rejects(service.testConfig(form), error => {
      assert.doesNotMatch(error.message, /synthetic-test-secret|provider-private-detail|steal/);
      return true;
    });
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['ai.yml']);
  }
});

test('declared and streaming test response limits are bounded', async t => {
  for (const declared of [true, false]) {
    let cancelled = false;
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(16 * 1024 + 1))); },
      cancel() { cancelled = true; },
    }), { headers: declared ? { 'content-length': String(16 * 1024 + 1) } : {} });
    const { service } = setup(t, { fetchImpl: async () => response });
    await assert.rejects(service.testConfig(form), /响应/);
    if (!declared) assert.equal(cancelled, true);
  }
});

test('timeout covers fetch and response body and releases the busy flag', async t => {
  for (const bodyStalls of [false, true]) {
    let signal;
    let first = true;
    const { service } = setup(t, { timeoutMs: 20, fetchImpl: async (_url, options) => {
      signal = options.signal;
      if (!first) return completion();
      first = false;
      if (!bodyStalls) return new Promise(() => {});
      return new Response(new ReadableStream({ start() {} }));
    } });
    await assert.rejects(service.testConfig(form), /超时/);
    assert.equal(signal.aborted, true);
    assert.equal((await service.testConfig(form)).model, form.model);
  }
});

test('testConfig shares the existing request busy guard and releases it on failure', async t => {
  let finish;
  const { service } = setup(t, { fetchImpl: () => new Promise(resolve => { finish = resolve; }) });
  const first = service.testConfig(form);
  await assert.rejects(service.testConfig(form), /已有 AI 请求/);
  await assert.rejects(service.chat({ messages: [{ role: 'user', content: 'private' }], context: '{}' }), /已有 AI 请求/);
  finish(new Response('private failure', { status: 401 }));
  await assert.rejects(first, /拒绝/);
  const retry = service.testConfig(form);
  finish(completion());
  assert.equal((await retry).model, form.model);
});
