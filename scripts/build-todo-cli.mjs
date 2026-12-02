import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inject } from 'postject';

// The system-wide command is distributed with Windows and Linux installers.
if (process.platform === 'darwin') process.exit(0);
if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('构建独立客户端需要 Node.js 22 或更高版本');

// Node SEA embeds a CommonJS entry point; keep the skill as the only client source.
const root = fileURLToPath(new URL('../', import.meta.url));
const source = readFileSync(path.join(root, '.agents/skills/shixu-socket/scripts/shixu.mjs'), 'utf8')
  .replace(/^#!.*\n/, '')
  .replace(/^import (\w+) from '(node:[^']+)';$/gm, 'const $1 = require(\'$2\');')
  .replace(/^import \{ (.+) \} from '(node:[^']+)';$/gm, 'const { $1 } = require(\'$2\');')
  .replace('await main();', `
// The installer checks the system copy against this installed executable before deleting it.
if (process.argv[2] === '--installer-compare' && process.argv.length === 4) {
  const fs = require('node:fs');
  try {
    const a = fs.openSync(process.execPath, 'r');
    const b = fs.openSync(process.argv[3], 'r');
    const left = Buffer.allocUnsafe(65536), right = Buffer.allocUnsafe(65536);
    let equal = fs.fstatSync(a).size === fs.fstatSync(b).size;
    while (equal) {
      const n = fs.readSync(a, left, 0, left.length, null);
      if (n !== fs.readSync(b, right, 0, right.length, null) || !left.subarray(0, n).equals(right.subarray(0, n))) { equal = false; break; }
      if (!n) break;
    }
    fs.closeSync(a); fs.closeSync(b);
    process.exitCode = equal ? 0 : 1;
  } catch { process.exitCode = 1; }
} else main();`)
  .replaceAll('node scripts/shixu.mjs', 'shixu-todo-cli')
  .replace('（Node.js >=22，无外部依赖）', '（独立命令）');
if (/^import |^await main\(\);/m.test(source)) throw new Error('无法转换 skill 客户端入口');

const temp = mkdtempSync(path.join(os.tmpdir(), 'shixu-cli-build-'));
try {
  const entry = path.join(temp, 'entry.cjs');
  const blob = path.join(temp, 'sea.blob');
  const config = path.join(temp, 'sea.json');
  writeFileSync(entry, source);
  writeFileSync(config, JSON.stringify({ main: entry, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }));
  const result = spawnSync(process.execPath, ['--experimental-sea-config', config], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('生成 Node SEA 失败');
  const destination = path.join(root, 'electron/native', `shixu-todo-cli${process.platform === 'win32' ? '.exe' : ''}`);
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(process.execPath, destination);
  await inject(destination, 'NODE_SEA_BLOB', readFileSync(blob), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(process.platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
  });
  if (process.platform !== 'win32') chmodSync(destination, 0o755);
  if (process.platform === 'linux') {
    for (const [name, template] of [['install', 'after-install.tpl'], ['remove', 'after-remove.tpl']]) {
      const original = readFileSync(path.join(root, 'node_modules/app-builder-lib/templates/linux', template), 'utf8');
      const addition = readFileSync(path.join(root, 'scripts', `deb-cli-${name}.sh`), 'utf8');
      writeFileSync(path.join(root, 'electron/native', `deb-cli-${name}.sh`), `${original}\n${addition}\n`);
    }
  }
  console.log(`Built ${destination}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
