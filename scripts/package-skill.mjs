import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error('Expected a plain release version in package.json');
const tag = process.env.RELEASE_TAG || (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined);
if (tag && tag !== pkg.version) throw new Error('Tag ' + tag + ' does not match package version ' + pkg.version);

// An explicit list excludes caches, local configuration, and unrelated skill files.
const required = ['SKILL.md', 'scripts/shixu.mjs', 'references/protocol.md'];
const files = {};
for (const name of required) {
  const source = path.join(root, '.agents', 'skills', 'shixu-socket', name);
  const info = await lstat(source);
  if (!info.isFile() || info.size === 0) throw new Error('Skill file must be a nonempty regular file: ' + name);
  files['shixu-socket/' + name] = [new Uint8Array(await readFile(source)), {
    mtime: new Date(2000, 0, 1),
    os: 3,
    attrs: 0o100644 * 65536,
  }];
}
const output = path.join(root, 'release', 'shixu-socket-' + pkg.version + '.zip');
await mkdir(path.dirname(output), { recursive: true });
const archive = zipSync(files, { level: 9 });
await writeFile(output, archive);
console.log('Created ' + path.relative(root, output) + ' (' + archive.length + ' bytes)');