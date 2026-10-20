import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { completionStats } from '../src/statistics.js';
test('local schedule timestamps reject nonexistent DST times and retain ambiguous clock times', () => {
  const probe = spawnSync(process.execPath, ['--input-type=module','-e',
    "import {validLocalDateTime} from './src/model.js';console.log(JSON.stringify(['2026-03-08T02:30','2026-03-08T03:30','2026-11-01T01:30'].map(validLocalDateTime)));"],
    {cwd:new URL('../', import.meta.url),env:{...process.env,TZ:'America/Los_Angeles'},encoding:'utf8'});
  assert.equal(probe.status,0,probe.stderr); assert.deepEqual(JSON.parse(probe.stdout),[false,true,true]);
});
test('statistics rejects unrepresentable historical comparison windows', () => {
  assert.throws(()=>completionStats([],new Date('1000-01-01T12:00:00')),RangeError);
});
