import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, readlinkSync, unlinkSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('DEB CLI link preserves foreign files and survives upgrades', { skip: process.platform === 'win32' }, t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'shixu-deb-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const link = path.join(directory, 'bin', 'shixu-todo-cli');
  const target = path.join(directory, 'app', 'shixu-todo-cli');
  const source = name => readFileSync(new URL(`../scripts/deb-cli-${name}.sh`, import.meta.url), 'utf8')
    .replaceAll('/usr/local/bin/shixu-todo-cli', link)
    .replaceAll('/usr/local/bin', path.dirname(link))
    .replaceAll('/opt/${sanitizedProductName}/resources/cli/shixu-todo-cli', target);
  const run = (name, arg) => execFileSync('bash', ['-c', source(name), 'script', arg || ''], { stdio: 'pipe' });

  run('install');
  assert.equal(readlinkSync(link), target);
  run('install');
  run('remove', 'upgrade');
  assert.equal(readlinkSync(link), target);
  run('remove', 'remove');
  assert.equal(existsSync(link), false);
  symlinkSync('/opt/拾序/resources/cli/shixu-todo-cli', link);
  run('install');
  assert.equal(readlinkSync(link), target);
  run('remove', 'remove');
  writeFileSync(link, 'foreign');
  assert.throws(() => run('install'));
  run('remove', 'remove');
  assert.equal(readFileSync(link, 'utf8'), 'foreign');
  unlinkSync(link);
});
