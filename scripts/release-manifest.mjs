import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
let tag = process.env.RELEASE_TAG || (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined);
let directory = path.join(root, 'release');
for (let i = 0; i < args.length; i += 2) {
  if (!args[i + 1]) throw new Error('Missing value for ' + args[i]);
  if (args[i] === '--tag') tag = args[i + 1];
  else if (args[i] === '--dir') directory = path.resolve(args[i + 1]);
  else throw new Error('Unknown option: ' + args[i]);
}
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || tag !== pkg.version) {
  throw new Error('Supply --tag ' + pkg.version + ' (without v); tag must exactly match package.json version');
}
const prefix = pkg.name + '-' + pkg.version;
const expected = [
  prefix + '-win-x64.exe',
  prefix + '-mac-arm64.dmg',
  prefix + '-mac-arm64.zip',
  prefix + '-mac-x64.dmg',
  prefix + '-mac-x64.zip',
  prefix + '-linux-x86_64.AppImage',
  prefix + '-linux-amd64.deb',
  'shixu-socket-' + pkg.version + '.zip',
].sort();
// Validate the complete set before writing a manifest, including when rerunning a release.
for (const name of expected) {
  const info = await lstat(path.join(directory, name));
  if (!info.isFile() || info.size === 0) throw new Error('Release artifact must be a nonempty regular file: ' + name);
}
const lines = [];
for (const name of expected) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path.join(directory, name))) hash.update(chunk);
  lines.push(hash.digest('hex') + '  ' + name);
}
await writeFile(path.join(directory, 'SHA256SUMS'), lines.join('\n') + '\n');
console.log('Validated tag ' + tag + ' and ' + expected.length + ' artifacts; wrote ' + path.join(directory, 'SHA256SUMS'));