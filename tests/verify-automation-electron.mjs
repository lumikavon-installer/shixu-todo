import { _electron as electron, expect } from '@playwright/test';
import electronPath from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, access, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = await mkdtemp(path.join(os.tmpdir(), 'sx-desktop-'));
const runtime = path.join(profile, 'runtime');
const discovery = path.join(runtime, 'automation.json');
const client = path.join(root, '.agents/skills/shixu-socket/scripts/shixu.mjs');
const checks = [], errors = [];
let desktop;
async function call(method, params = {}, allowError = false) {
  const args = [client, method, '--discovery', discovery, '--params', JSON.stringify(params)];
  try {
    const { stdout } = await run(process.execPath, args, { timeout: 10000, windowsHide: true });
    return JSON.parse(stdout);
  } catch (error) {
    if (allowError && error.stderr) return JSON.parse(error.stderr);
    throw error;
  }
}
try {
  const packaged = Boolean(process.env.SHIXU_EXECUTABLE_PATH);
  desktop = await electron.launch({ executablePath: process.env.SHIXU_EXECUTABLE_PATH || electronPath,
    args: [...(packaged ? [] : [root]), `--user-data-dir=${profile}`], cwd: root,
    env: { ...process.env, SHIXU_RUNTIME_DIR: runtime }, timeout: 25000 });
  const page = await desktop.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  await expect(page.locator('#newTask')).toBeEnabled();
  await expect.poll(async () => access(discovery).then(() => true, () => false)).toBe(true);
  const pong = await call('system.ping');
  expect(pong.ok).toBe(true); expect(pong.result.version).toBe('0.0.1');
  const actualProfile = await desktop.evaluate(({ app }) => app.getPath('userData'));
  expect(path.resolve(actualProfile)).toBe(path.resolve(profile));
  checks.push('Application starts a discoverable authenticated local endpoint in an isolated profile');

  const created = await call('tasks.create', { expectedRevision: pong.revision, task: { title: '接口创建任务', notes: '真实 IPC 测试' } });
  expect(created.ok).toBe(true);
  await expect(page.locator('#taskList')).toContainText('接口创建任务');
  const done = await call('tasks.complete', { expectedRevision: created.revision, id: created.result.id, done: true });
  expect(done.result.completedAt).toBeTruthy();
  const pending = await call('tasks.create', { expectedRevision: done.revision, task: { title: '待处理任务' } });
  await page.locator('[data-view="statistics"]').click();
  for (const period of ['day', 'week', 'month']) {
    await expect(page.locator(`[data-calendar-period="${period}"] .stat-number`)).toContainText('1');
    await expect(page.locator(`[data-calendar-period="${period}"] .calendar-rate`)).toContainText('50.0%');
  }
  const stats = await call('stats.get');
  expect(stats.result.day.completed).toBe(1); expect(stats.result.day.rate).toBe(50);
  checks.push('Skill client creates/completes tasks and the UI plus API show matching day/week/month counts and rates');
  await page.screenshot({ path: path.join(root, 'evidence/automation-statistics.png') });
  expect((await stat(path.join(root, 'evidence/automation-statistics.png'))).size).toBeGreaterThan(0);

  await page.locator('[data-view="all"]').click();
  await page.locator(`.task-content[data-edit="${pending.result.id}"]`).click();
  await page.locator('#taskTitle').fill('尚未保存的界面草稿');
  const changed = await call('tasks.update', { id: pending.result.id, expectedRevision: pending.revision, changes: { notes: '工具的新备注' } });
  await expect(page.locator('#toastMessage')).toContainText('本地工具已更新');
  await page.locator('#saveTask').click();
  await expect(page.locator('#taskDialog')).toBeVisible();
  await expect(page.locator('#taskTitle')).toHaveValue('尚未保存的界面草稿');
  const stored = await call('tasks.get', { id: pending.result.id });
  expect(stored.result.title).toBe('待处理任务'); expect(stored.result.notes).toBe('工具的新备注');
  await page.keyboard.press('Escape'); await page.locator('#confirmAccept').click();
  const conflict = await call('tasks.delete', { id: pending.result.id, expectedRevision: pending.revision }, true);
  expect(conflict.ok).toBe(false); expect(conflict.error.code).toBe('CONFLICT');
  checks.push('External changes preserve UI drafts and reject both stale UI saves and stale socket writes');

  const today = new Date(), pad = value => String(value).padStart(2, '0');
  const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const schedule = await call('schedules.create', { expectedRevision: changed.revision, schedule: { title: '接口日程', start: `${day}T14:00`, end: `${day}T15:00`, notes: '仅测试', reminderMinutes: null } });
  await page.locator('[data-view="schedule"]').click();
  await expect(page.locator('#scheduleSurface')).toContainText('接口日程');
  const moved = await call('schedules.update', { id: schedule.result.id, expectedRevision: schedule.revision, changes: { start: `${day}T16:00`, end: `${day}T17:00` } });
  expect(moved.result.notes).toBe('仅测试');
  await expect(page.locator('#scheduleSurface')).toContainText('16:00');
  const finished = await call('schedules.complete', { id: schedule.result.id, expectedRevision: moved.revision, done: true });
  expect(finished.result.done).toBe(true);
  const removed = await call('schedules.delete', { id: schedule.result.id, expectedRevision: finished.revision });
  expect(removed.result.deleted).toBe(true);
  await expect(page.locator('#scheduleSurface')).not.toContainText('接口日程');
  checks.push('Skill client creates, reschedules, completes and deletes schedules with live UI synchronization');
  expect(errors).toEqual([]);
  await page.evaluate(() => window.electronAPI.invoke('quit_app')).catch(() => {});
  await expect.poll(async () => access(discovery).then(() => true, () => false)).toBe(false);
  checks.push('Normal application exit cleans its discovery credentials');
  const report = { passed: true, packaged, checks, rendererErrors: errors, testedAt: new Date().toISOString() };
  await writeFile(path.join(root, `evidence/automation-electron-${packaged ? 'packaged' : 'source'}.json`), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (desktop) {
    await desktop.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await desktop.close().catch(() => {});
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
