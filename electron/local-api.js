const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { AutomationError } = require('./automation.js');

const REQUEST_LIMIT = 64 * 1024;
const RESPONSE_LIMIT = 6 * 1024 * 1024;
const PROTOCOL_VERSION = 1;
function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('本地接口目录必须是普通目录。');
  if (process.platform !== 'win32') {
    if (stat.uid !== process.getuid()) throw new Error('本地接口目录属于其他用户。');
    fs.chmodSync(directory, 0o700);
  }
}
function ownedFile(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || (process.platform !== 'win32' && stat.uid !== process.getuid())) throw new Error('本地接口文件不是当前用户的普通文件。');
    return stat;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function staleSocket(endpoint) {
  const stat = ownedFile(endpoint);
  if (!stat) return;
  if (!stat.isSocket()) throw new Error('接口路径已被其他文件占用，不会覆盖。');
  const alive = await new Promise((resolve, reject) => {
    const probe = net.createConnection(endpoint);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', error => {
      if (['ECONNREFUSED', 'ENOENT'].includes(error.code)) resolve(false);
      else reject(new Error('无法确认已有 socket 是否可安全恢复。'));
    });
    probe.setTimeout(500, () => { probe.destroy(); reject(new Error('已有 socket 无响应，不会删除。')); });
  });
  if (alive) throw new Error('本地接口已由另一个实例提供。');
  const current = ownedFile(endpoint);
  if (current && current.isSocket() && current.ino === stat.ino) fs.unlinkSync(endpoint);
}

async function startLocalApi({ handle, getRevision, runtimeDir = process.env.SHIXU_RUNTIME_DIR || path.join(os.homedir(), '.config', 'shixu-todo'), version = '0.0.2', onError = () => {} }) {
  runtimeDir = path.resolve(runtimeDir);
  privateDirectory(runtimeDir);
  const discoveryPath = path.join(runtimeDir, 'automation.json');
  const existing = ownedFile(discoveryPath);
  if (existing && !existing.isFile()) throw new Error('接口发现文件路径已被占用。');
  const transport = process.platform === 'win32' ? 'pipe' : 'unix';
  const endpoint = transport === 'pipe'
    ? `\\\\.\\pipe\\shixu-todo-${createHash('sha256').update(runtimeDir).digest('hex').slice(0, 24)}`
    : path.join(runtimeDir, 'api.sock');
  if (transport === 'unix') {
    if (Buffer.byteLength(endpoint) > 103) throw new Error('Unix socket 路径过长，请通过 SHIXU_RUNTIME_DIR 设置较短的私有目录。');
    await staleSocket(endpoint);
  }
  // Bind at an instance-private name, then publish a hard link. libuv only
  // unlinks its original bind path, never a replacement at the public endpoint.
  const bindDirectory = transport === 'unix' ? fs.mkdtempSync(path.join(runtimeDir, '.bind-')) : null;
  const bindPath = bindDirectory ? path.join(bindDirectory, 's') : endpoint;
  if (bindDirectory && Buffer.byteLength(bindPath) > 103) { fs.rmdirSync(bindDirectory); throw new Error('Unix socket 内部路径过长，请缩短 SHIXU_RUNTIME_DIR。'); }
  const token = randomBytes(32).toString('hex');
  const descriptor = { protocolVersion: PROTOCOL_VERSION, transport, endpoint, pid: process.pid, token, version };
  const tokenBytes = Buffer.from(token);
  const sockets = new Set();
  let closed = false, socketInode = null;
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(5000, () => socket.destroy());
    let buffer = Buffer.alloc(0), received = false;
    const respond = (id, body) => {
      if (socket.destroyed) return;
      let serialized = JSON.stringify({ id, ...body, revision: getRevision() }) + '\n';
      if (Buffer.byteLength(serialized) > RESPONSE_LIMIT) serialized = JSON.stringify({ id, ok: false, error: { code: 'RESPONSE_TOO_LARGE', message: '结果过大，请缩小分页。' }, revision: getRevision() }) + '\n';
      socket.end(serialized);
    };
    socket.on('data', chunk => {
      if (received) return;
      if (buffer.length + chunk.length > REQUEST_LIMIT) {
        received = true; respond(null, { ok: false, error: { code: 'REQUEST_TOO_LARGE', message: '请求不能超过 64 KiB。' } }); return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      received = true;
      let request, id = null;
      try {
        if (buffer.subarray(newline + 1).toString('utf8').trim()) throw new AutomationError('INVALID_REQUEST', '每个连接仅支持一个请求。');
        try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, newline))); }
        catch { throw new AutomationError('INVALID_REQUEST', '请求必须为一行有效 UTF-8 JSON。'); }
        if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(key => !['id', 'method', 'params', 'token'].includes(key))) throw new AutomationError('INVALID_REQUEST', '请求字段无效。');
        if (!((typeof request.id === 'string' && request.id.length > 0 && request.id.length <= 128) || Number.isSafeInteger(request.id))) throw new AutomationError('INVALID_REQUEST', '需要有效的请求 id。');
        id = request.id;
        const supplied = typeof request.token === 'string' ? Buffer.from(request.token) : Buffer.alloc(0);
        if (supplied.length !== tokenBytes.length || !timingSafeEqual(supplied, tokenBytes)) throw new AutomationError('UNAUTHORIZED', '本地接口认证失败，请重新读取发现文件。');
        const result = handle(request.method, request.params === undefined ? {} : request.params);
        // Host commits are synchronous: no read/await/write interleaving with UI IPC.
        if (result && typeof result.then === 'function') throw new Error('Asynchronous automation handlers are unsupported');
        respond(id, { ok: true, result });
      } catch (error) {
        const known = error instanceof AutomationError;
        respond(id, { ok: false, error: { code: known ? error.code : 'INTERNAL_ERROR', message: known ? error.message : '本地操作未完成，请检查应用中的存储状态后重新查询。' } });
      }
    });
  });
  server.maxConnections = 32;
  server.on('error', () => { if (!closed) onError('本地接口出现监听错误。'); });
  function closeSync() {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    try { server.close(); } catch {}
    try {
      const stat = ownedFile(discoveryPath);
      if (stat?.isFile() && JSON.parse(fs.readFileSync(discoveryPath, 'utf8')).token === token) fs.unlinkSync(discoveryPath);
    } catch {}
    if (transport === 'unix') {
      try { const stat = ownedFile(endpoint); if (stat?.isSocket() && stat.ino === socketInode) fs.unlinkSync(endpoint); } catch {}
    }
    if (bindDirectory) { try { fs.rmdirSync(bindDirectory); } catch {} }
  }
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(transport === 'pipe' ? { path: bindPath, readableAll: false, writableAll: false } : bindPath, () => { server.removeListener('error', reject); resolve(); });
    });
    if (transport === 'unix') {
      fs.chmodSync(bindPath, 0o600);
      socketInode = fs.lstatSync(bindPath).ino;
      fs.linkSync(bindPath, endpoint); // exclusive creation; never overwrite an existing entry
      fs.unlinkSync(bindPath);
      fs.rmdirSync(bindDirectory);
    }
    const temp = path.join(runtimeDir, `.automation-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify(descriptor, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, discoveryPath);
    } finally { try { fs.unlinkSync(temp); } catch {} }
    server.unref();
  } catch (error) { closeSync(); throw error; }
  return { discoveryPath, descriptor, closeSync, close: async () => { closeSync(); } };
}
module.exports = { startLocalApi, REQUEST_LIMIT, RESPONSE_LIMIT, PROTOCOL_VERSION };
