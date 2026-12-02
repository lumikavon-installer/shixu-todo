#!/usr/bin/env node
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const MAX_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 5000;
const READS = new Set(['system.ping', 'projects.list', 'tasks.list', 'tasks.get', 'schedules.list', 'schedules.get', 'stats.get']);
const WRITES = new Set(['tasks.create', 'tasks.update', 'tasks.complete', 'tasks.delete', 'schedules.create', 'schedules.update', 'schedules.complete', 'schedules.delete']);
const HELP = `TODO清单本地自动化客户端（Node.js >=22，无外部依赖）
用法：node scripts/shixu.mjs <method> [--params <JSON>|--params-file <path>|--stdin]
       [--discovery <path> | --socket <endpoint> --token-file <path>]
       node scripts/shixu.mjs --help
默认参数 {}。默认发现文件：SHIXU_RUNTIME_DIR/automation.json，或 ~/.config/shixu-todo/automation.json。
方法：system.ping、projects.list、tasks/schedules 的 list/get/create/update/complete/delete、stats.get。
所有写请求必须在 params 中明确提供 expectedRevision（先 ping/read 获取的非负整数）。
--token-file 读取仅包含 token 的 UTF-8 文件（允许末尾换行），没有 --token 参数。
成功 JSON 写 stdout；失败 JSON 写 stderr。0=成功，1=服务端拒绝，2=参数/配置错误，3=连接/超时/协议错误。
响应上限 6 MiB，连接至完整响应总超时 5 秒；写入后失败会标记 outcomeUnknown，不会自动重试。
`;

class ClientError extends Error {
  constructor(code, message, exitCode = 2, extra = {}) {
    super(message);
    Object.assign(this, { code, exitCode, ...extra });
  }
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRevision = value => Number.isSafeInteger(value) && value >= 0;
const usageError = () => new ClientError('INVALID_ARGUMENT', '参数无效；运行 --help 查看用法。');

function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true };
  const [method, ...args] = argv;
  if (!READS.has(method) && !WRITES.has(method)) throw usageError();
  const options = { method };
  const flags = new Map([['--params', 'params'], ['--params-file', 'paramsFile'], ['--discovery', 'discovery'], ['--socket', 'socket'], ['--token-file', 'tokenFile']]);
  for (let i = 0; i < args.length; i++) {
    const key = args[i] === '--stdin' ? 'stdin' : flags.get(args[i]);
    if (!key || Object.hasOwn(options, key)) throw usageError();
    if (key === 'stdin') options[key] = true;
    else {
      const value = args[++i];
      if (value === undefined || value.startsWith('--') || !value) throw usageError();
      options[key] = value;
    }
  }
  if (['params', 'paramsFile', 'stdin'].filter(key => Object.hasOwn(options, key)).length > 1) throw usageError();
  if (Boolean(options.socket) !== Boolean(options.tokenFile) || (options.discovery && options.socket)) throw usageError();
  return options;
}

function parseJSON(text, label) {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new ClientError('INVALID_JSON', `${label}不是有效 JSON。`); }
}

async function boundedFile(file, label, privateFile = false) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_BYTES) throw new ClientError('INVALID_FILE', `${label}不是普通文件或超过 6 MiB。`);
    if (privateFile && process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) {
      throw new ClientError('INSECURE_PERMISSIONS', `${label}权限必须为 0600。`);
    }
    const data = await readFile(file);
    if (data.length > MAX_BYTES) throw new ClientError('INVALID_FILE', `${label}超过 6 MiB。`);
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch (error) {
    if (error instanceof ClientError) throw error;
    throw new ClientError('FILE_UNAVAILABLE', `无法读取${label}；请检查文件、权限和应用是否已启动。`);
  }
}

async function parameters(options) {
  let text = options.params;
  if (options.paramsFile) text = await boundedFile(options.paramsFile, '参数文件');
  if (options.stdin) {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new ClientError('INVALID_ARGUMENT', '标准输入超过 6 MiB。');
      chunks.push(chunk);
    }
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
    catch { throw new ClientError('INVALID_JSON', '标准输入必须为 UTF-8。'); }
  }
  if (text !== undefined && Buffer.byteLength(text) > MAX_BYTES) throw usageError();
  const params = text === undefined ? {} : parseJSON(text, '参数');
  if (!isObject(params)) throw usageError();
  if (WRITES.has(options.method) && !isRevision(params.expectedRevision)) {
    throw new ClientError('EXPECTED_REVISION_REQUIRED', '写操作必须明确提供读取所得的 expectedRevision 非负安全整数。');
  }
  return params;
}

function validateEndpoint(endpoint, transport) {
  if (typeof endpoint !== 'string' || !endpoint || /[\r\n\0]/.test(endpoint)) throw new ClientError('INVALID_DISCOVERY', '本地 endpoint 无效。');
  if (transport === 'pipe' && process.platform === 'win32' && endpoint.startsWith('\\\\.\\pipe\\') && endpoint.length > 9) return;
  if (transport === 'unix' && process.platform !== 'win32' && path.isAbsolute(endpoint)) return;
  throw new ClientError('INVALID_DISCOVERY', 'endpoint 必须为当前平台的本地 Unix socket 或 Windows named pipe。');
}

async function credentials(options) {
  if (options.socket) {
    const token = (await boundedFile(options.tokenFile, '凭据文件', true)).replace(/\r?\n$/, '');
    if (!token || /[\r\n\0]/.test(token)) throw new ClientError('INVALID_CREDENTIALS', '凭据文件须包含单个非空 token。');
    validateEndpoint(options.socket, process.platform === 'win32' ? 'pipe' : 'unix');
    return { endpoint: options.socket, token };
  }
  const file = options.discovery || path.join(process.env.SHIXU_RUNTIME_DIR || path.join(os.homedir(), '.config', 'shixu-todo'), 'automation.json');
  if (process.platform !== 'win32') {
    try {
      const info = await stat(path.dirname(file));
      if (!info.isDirectory() || (info.mode & 0o777) !== 0o700) throw new Error();
    } catch { throw new ClientError('INSECURE_PERMISSIONS', '发现文件目录须存在且权限为 0700。'); }
  }
  const config = parseJSON(await boundedFile(file, '发现文件', true), '发现文件');
  if (!isObject(config) || config.protocolVersion !== 1 || config.version !== '0.0.2' || !Number.isSafeInteger(config.pid) || config.pid <= 0 ||
      !['unix', 'pipe'].includes(config.transport) || typeof config.token !== 'string' || !config.token || /[\r\n\0]/.test(config.token)) {
    throw new ClientError('INVALID_DISCOVERY', '发现文件格式或协议版本无效。');
  }
  validateEndpoint(config.endpoint, config.transport);
  return { endpoint: config.endpoint, token: config.token };
}

function exchange(endpoint, token, method, params) {
  const id = randomUUID();
  const request = Buffer.from(`${JSON.stringify({ id, method, params, token })}\n`, 'utf8');
  if (request.length > 64 * 1024) throw new ClientError('REQUEST_TOO_LARGE', '完整请求超过服务端 64 KiB 上限；请缩短备注或拆分操作。');
  return new Promise((resolve, reject) => {
    let settled = false;
    let sent = false;
    let size = 0;
    const chunks = [];
    const socket = net.createConnection({ path: endpoint });
    const finish = (error, response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) {
        error.outcomeUnknown = sent && WRITES.has(method);
        if (error.outcomeUnknown) error.message += ' 写入结果不确定；先读取目标记录核实，不要盲目重试。';
        reject(error);
      } else resolve(response);
    };
    const timer = setTimeout(() => finish(new ClientError('TIMEOUT', '本地请求超过 5 秒。', 3)), TIMEOUT_MS);
    socket.once('connect', () => {
      sent = true;
      socket.write(request);
    });
    socket.on('error', () => finish(new ClientError('CONNECTION_FAILED', '无法连接本地自动化服务或连接中断；请检查TODO清单是否运行及发现文件是否过期。', 3)));
    socket.once('end', () => finish(new ClientError('INCOMPLETE_RESPONSE', '服务端在完整换行响应前关闭连接。', 3)));
    socket.once('close', () => finish(new ClientError('INCOMPLETE_RESPONSE', '连接关闭，未收到有效响应。', 3)));
    socket.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BYTES) return finish(new ClientError('RESPONSE_TOO_LARGE', '响应超过 6 MiB；请缩小查询范围或分页。', 3));
      const newline = chunk.indexOf(10);
      chunks.push(chunk);
      if (newline === -1) return;
      const data = Buffer.concat(chunks);
      const end = data.indexOf(10);
      if (end !== data.length - 1) return finish(new ClientError('INVALID_RESPONSE', '一次请求仅允许一条换行 JSON 响应。', 3));
      let response;
      try {
        response = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, end)));
      } catch { return finish(new ClientError('INVALID_RESPONSE', '响应不是有效 UTF-8 JSON。', 3)); }
      if (!isObject(response) || response.id !== id || typeof response.ok !== 'boolean' || !isRevision(response.revision) ||
          (response.ok && (!Object.hasOwn(response, 'result') || Object.hasOwn(response, 'error'))) ||
          (!response.ok && (Object.hasOwn(response, 'result') || !isObject(response.error) || typeof response.error.code !== 'string' || !response.error.code || typeof response.error.message !== 'string'))) {
        return finish(new ClientError('INVALID_RESPONSE', '响应的 id、ok、revision 或结果/错误结构无效。', 3));
      }
      finish(null, response.ok
        ? { id: response.id, ok: true, result: response.result, revision: response.revision }
        : { id: response.id, ok: false, error: { code: response.error.code, message: response.error.message }, revision: response.revision });
    });
  });
}

// Treat all server strings as untrusted, including credentials echoed in nested data or errors.
function redacted(value, token) {
  if (typeof value === 'string') return token ? value.split(token).join('[REDACTED]') : value;
  if (Array.isArray(value)) return value.map(item => redacted(item, token));
  if (isObject(value)) return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/^(token|authorization|api[_-]?key)$/i.test(key))
    .map(([key, item]) => [redacted(key, token), redacted(item, token)]));
  return value;
}

async function main() {
  let token;
  try {
    if (Number(process.versions.node.split('.')[0]) < 22) throw new ClientError('NODE_VERSION', '需要 Node.js >=22。');
    const options = parseArgs(process.argv.slice(2));
    if (options.help) { process.stdout.write(HELP); return; }
    const params = await parameters(options);
    const config = await credentials(options);
    token = config.token;
    const response = redacted(await exchange(config.endpoint, token, options.method, params), token);
    const stream = response.ok ? process.stdout : process.stderr;
    stream.write(`${JSON.stringify(response)}\n`);
    process.exitCode = response.ok ? 0 : 1;
  } catch (error) {
    const known = error instanceof ClientError;
    const output = { ok: false, error: { code: known ? error.code : 'CLIENT_ERROR', message: known ? error.message : '客户端无法完成请求。' }, revision: null };
    if (known && error.outcomeUnknown !== undefined) output.outcomeUnknown = error.outcomeUnknown;
    process.stderr.write(`${JSON.stringify(redacted(output, token))}\n`);
    process.exitCode = known ? error.exitCode : 3;
  }
}
await main();
