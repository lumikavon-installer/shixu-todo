import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('../scripts/release-manifest.mjs', import.meta.url));
// Names observed in the real 0.0.1 platform builds, including target-specific Linux architecture names.
const names = ['shixu-todo-0.0.1-win-x64.exe', 'shixu-todo-0.0.1-mac-arm64.dmg', 'shixu-todo-0.0.1-mac-arm64.zip',
  'shixu-todo-0.0.1-mac-x64.dmg', 'shixu-todo-0.0.1-mac-x64.zip', 'shixu-todo-0.0.1-linux-x86_64.AppImage',
  'shixu-todo-0.0.1-linux-amd64.deb', 'shixu-socket-0.0.1.zip'];
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shixu-release-manifest-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of names) fs.writeFileSync(path.join(directory, name), `synthetic manifest fixture: ${name}`);
  return directory;
}

test('release manifest accepts actual platform artifact names and includes the separate skill package', t => {
  const directory = fixture(t);
  execFileSync(process.execPath, [script, '--tag', '0.0.1', '--dir', directory]);
  const manifest = fs.readFileSync(path.join(directory, 'SHA256SUMS'), 'utf8').trim().split('\n');
  assert.equal(manifest.length, 8);
  assert.deepEqual(manifest.map(line => { assert.match(line, /^[a-f0-9]{64}  [^/\\]+$/); return line.slice(66); }).sort(), [...names].sort());
});

test('release manifest refuses missing Linux payloads and a tag/version mismatch', t => {
  const directory = fixture(t);
  fs.unlinkSync(path.join(directory, 'shixu-todo-0.0.1-linux-x86_64.AppImage'));
  assert.throws(() => execFileSync(process.execPath, [script, '--tag', '0.0.1', '--dir', directory], { stdio: 'pipe' }));
  assert.equal(fs.existsSync(path.join(directory, 'SHA256SUMS')), false);
  assert.throws(() => execFileSync(process.execPath, [script, '--tag', 'v0.0.1', '--dir', directory], { stdio: 'pipe' }));
});
