import { _electron as electron, expect } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = await mkdtemp(path.join(os.tmpdir(), 'shixu-shortcuts-'));
const checks = [];
let desktop;
try {
  desktop = await electron.launch({
    executablePath: path.join(root, 'node_modules/electron/dist/electron.exe'),
    args: [root, `--user-data-dir=${profile}`],
    cwd: root,
    timeout: 20000,
    env: { ...process.env, SHIXU_RUNTIME_DIR: path.join(profile, 'runtime') },
  });
  const page = await desktop.firstWindow();
  await expect(page.locator('#newTask')).toBeEnabled();
  const actualProfile = await desktop.evaluate(({ app }) => app.getPath('userData'));
  if (path.resolve(actualProfile) !== path.resolve(profile)) throw new Error('Isolated test profile was not applied');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.keyboard.press('Control+n');
  await expect(page.locator('#taskDialog')).toBeVisible();
  await expect(page.locator('#taskTitle')).toBeFocused();
  await page.locator('#taskTitle').fill('未保存的快捷键测试');
  await page.keyboard.press('Control+n');
  await page.keyboard.press('Control+i');
  await expect(page.locator('#taskTitle')).toHaveValue('未保存的快捷键测试');
  await expect(page.locator('#aiDrawer')).not.toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('#confirmAccept').click();
  checks.push('Ctrl+N opens the task editor and shortcuts preserve an existing task draft');

  await page.keyboard.press('Control+i');
  await expect(page.locator('#aiDrawer')).toBeVisible();
  await expect(page.locator('#chatInput')).toBeFocused();
  await page.locator('#chatInput').fill('保留的聊天草稿');
  await page.locator('#closeAiDrawer').focus();
  await page.keyboard.press('Control+i');
  await expect(page.locator('#chatInput')).toBeFocused();
  await expect(page.locator('#chatInput')).toHaveValue('保留的聊天草稿');
  await page.keyboard.press('Control+n');
  await expect(page.locator('#aiDrawer')).not.toBeVisible();
  await expect(page.locator('#taskDialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+i');
  await expect(page.locator('#chatInput')).toHaveValue('保留的聊天草稿');
  await page.keyboard.press('Escape');
  checks.push('Ctrl+I opens/refocuses chat and Ctrl+N preserves the chat draft');

  for (const view of ['schedule', 'statistics']) {
    await page.locator(`[data-view="${view}"]`).click();
    await page.keyboard.press('Control+n');
    await expect(page.locator('#taskDialog')).toBeVisible();
    await expect(page.locator('#scheduleDialog')).not.toBeVisible();
    await page.keyboard.press('Escape');
  }
  checks.push('Ctrl+N creates tasks from schedule and statistics views');

  await page.locator('[data-view="all"]').click();
  await page.locator('#textView').click();
  const editor = page.locator('.monaco-editor textarea');
  await expect(editor).toBeVisible({ timeout: 20000 });
  await editor.focus();
  await page.keyboard.press('Control+i');
  await expect(page.locator('#aiDrawer')).toBeVisible();
  await expect(page.locator('#chatInput')).toBeFocused();
  await page.keyboard.press('Escape');
  await editor.focus();
  await page.keyboard.press('Control+n');
  await expect(page.locator('#taskDialog')).toBeVisible();
  await expect(page.locator('#taskTitle')).toBeFocused();
  await page.keyboard.press('Escape');
  checks.push('Both shortcuts work with the real Monaco editor focused');

  await page.locator('#settingsButton').click();
  await page.keyboard.press('Control+n');
  await page.keyboard.press('Control+i');
  await expect(page.locator('#settingsDialog')).toBeVisible();
  await expect(page.locator('#taskDialog')).not.toBeVisible();
  await expect(page.locator('#aiDrawer')).not.toBeVisible();
  await page.keyboard.press('Escape');
  checks.push('Settings stays open without nested task/chat dialogs');
  expect(errors).toEqual([]);
  const report = { passed: true, checks, rendererErrors: errors, testedAt: new Date().toISOString() };
  await writeFile(path.join(root, 'evidence/shortcuts-electron-results.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (desktop) {
    await desktop.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await desktop.close().catch(() => {});
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
