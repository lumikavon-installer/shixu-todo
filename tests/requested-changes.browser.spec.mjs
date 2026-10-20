import { test, expect } from '@playwright/test';
import { makeEmpty } from '../src/model.js';

async function start(page, { native = false, devMode = false } = {}) {
  await page.clock.setFixedTime(new Date('2026-10-13T10:00:00Z'));
  await page.addInitScript(({ state, native, devMode }) => {
    localStorage.clear(); localStorage.setItem('shixu-todo-v1', JSON.stringify(state));
    window.qaCalls = [];
    if (native) window.electronAPI = {
      on: () => () => {},
      invoke: async (command, args) => {
        window.qaCalls.push({ command, args });
        if (command === 'load_state') return { state, settings: { globalShortcut: 'Alt+M', closeToTray: true, reminderSoundEnabled: true, reminderSound: 'system' }, runtime: { storageWritable: true, trayAvailable: true, warnings: [], devMode } };
        if (command === 'window_is_maximized') return false;
        if (command === 'ai_get_config') return { configured: true, hasApiKey: true, baseUrl: 'https://example.invalid/v1', model: 'saved-model' };
        if (command === 'test_ai_config') return { model: args.config.model, elapsedMs: 11 };
        if (command === 'preview_reminder_sound') return true;
        if (command === 'window_toggle_devtools') return true;
      }
    };
  }, { state: makeEmpty(), native, devMode });
  await page.goto('/'); await expect(page.locator('#newTask')).toBeEnabled();
}

test('new task has blank deadline, fixed default across scopes, separate visible row icons and safe deletion', async ({ page }) => {
  await start(page); await page.locator('[data-view="project:work"]').click(); await page.locator('#newTask').click();
  await expect(page.locator('#taskDate')).toHaveValue(''); await expect(page.locator('#taskTime')).toHaveValue('');
  await expect(page.locator('#taskProject')).toHaveValue('default'); await page.locator('#taskTitle').fill('图标操作回归'); await page.locator('#saveTask').click();
  await page.locator('[data-view="all"]').click();
  await expect(page.locator('.task-row-actions .row-edit')).toBeVisible(); await expect(page.locator('.task-row-actions .row-delete')).toBeVisible();
  await page.locator('.row-edit').click(); await expect(page.locator('#taskDialogTitle')).toHaveText('编辑任务'); await page.keyboard.press('Escape');
  await page.locator('.row-delete').click(); await expect(page.locator('#confirmDialog')).toBeVisible(); await page.locator('#confirmCancel').click(); await expect(page.locator('.task-row')).toHaveCount(1);
  await page.locator('.row-delete').click(); await page.locator('#confirmAccept').click(); await expect(page.locator('.task-row')).toHaveCount(0);
  await page.locator('#undoButton').click(); await expect(page.locator('.task-row')).toHaveCount(1);
});

test('real calendar right click opens custom menu and schedules the clicked day', async ({ page }) => {
  await start(page); await page.locator('#calendarGrid [data-date="2026-10-20"]').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '添加日程 · 2026-10-20' })).toBeVisible();
  await page.getByRole('menuitem').click(); await expect(page.locator('#scheduleDialog')).toBeVisible();
  await expect(page.locator('#scheduleStart')).toHaveValue('2026-10-20T09:00'); await page.locator('#scheduleTitle').fill('右键日程'); await page.locator('#saveSchedule').click();
  const schedules = await page.evaluate(() => JSON.parse(localStorage.getItem('shixu-todo-v1')).schedules);
  expect(schedules[0].start.slice(0, 10)).toBe('2026-10-20');
  const prevented = await page.locator('#pageTitle').evaluate(el => !el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(prevented).toBe(true); await expect(page.locator('#calendarContextMenu')).not.toBeVisible();
});

test('mobile calendar menu is above modal, keyboard dismissible, and fits the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await start(page); await page.locator('#calendarButton').click();
  const day = page.locator('#mobileCalendarGrid [data-date="2026-10-21"]'); await day.click({ button: 'right' });
  await expect(page.getByRole('menuitem')).toBeVisible();
  const bounds = await page.locator('#calendarContextMenu').boundingBox(); expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await page.keyboard.press('Escape'); await expect(page.locator('#calendarContextMenu')).not.toBeVisible(); await expect(page.locator('#calendarDialog')).toBeVisible();
  await day.focus(); await page.keyboard.press('Shift+F10'); await page.getByRole('menuitem').click();
  await expect(page.locator('#calendarDialog')).not.toBeVisible(); await expect(page.locator('#scheduleStart')).toHaveValue('2026-10-21T09:00');
});

test('native protocol UI: API test does not save, sound selector/preview and developer toggle are wired', async ({ page }) => {
  await start(page, { native: true, devMode: true });
  await expect(page.locator('#devtoolsToggle')).toBeVisible(); await page.locator('#devtoolsToggle').click(); await expect(page.locator('#devtoolsToggle')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#settingsButton').click(); await page.locator('#reminderSound').selectOption('gentle'); await page.locator('#previewReminderSound').click();
  await page.locator('#settingsAiTab').click(); await page.locator('#aiModel').fill('draft-model'); await page.locator('#testAiConfig').click();
  await expect(page.locator('#aiTestResult')).toContainText('测试成功 · draft-model'); await expect(page.locator('#aiConfigSaved')).not.toBeVisible();
  const calls = await page.evaluate(() => window.qaCalls); expect(calls.some(call => call.command === 'ai_save_config')).toBe(false);
  expect(calls.find(call => call.command === 'test_ai_config').args).toEqual({ config: { baseUrl: 'https://example.invalid/v1', model: 'draft-model', apiKey: '' } });
  expect(calls.find(call => call.command === 'preview_reminder_sound').args).toEqual({ sound: 'gentle' });
});
