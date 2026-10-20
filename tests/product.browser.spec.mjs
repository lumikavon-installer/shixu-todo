import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeState, ensureDefaultProject, getDefaultProjectId } from '../src/model.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const seed = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/reference-seed-v1.json'), 'utf8'));
const viewports = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/viewports.json'), 'utf8'));
const EPOCH = new Date('2026-10-13T10:00:00Z');
const KEY = 'shixu-todo-v1';

async function start(page, state = seed) {
  await page.clock.setFixedTime(EPOCH);
  await page.addInitScript(({ key, value }) => {
    if (!sessionStorage.getItem('qa-seeded')) {
      localStorage.setItem(key, JSON.stringify(value));
      sessionStorage.setItem('qa-seeded', '1');
    }
  }, { key: KEY, value: state });
  await page.goto('/');
  await expect(page.locator('#newTask')).toBeEnabled();
}
async function stored(page) { return page.evaluate(key => JSON.parse(localStorage.getItem(key)), KEY); }
async function create(page, title, values = {}) {
  await page.locator('#newTask').click();
  await page.locator('#taskTitle').fill(title);
  for (const [id, value] of Object.entries(values)) {
    const locator = page.locator(`#${id}`);
    if (['taskPriority', 'taskProject'].includes(id)) await locator.selectOption(value);
    else await locator.fill(value);
  }
  await page.locator('#saveTask').click();
  await expect(page.locator('#taskDialog')).not.toBeVisible();
}

test('reference seed, navigation counts and calendar use the same fixed day', async ({ page }) => {
  await start(page);
  await expect(page.locator("#pageTitle")).toHaveText("所有任务");
  await page.locator('[data-view="today"]').click();
  await expect(page.locator('#eyebrow')).toContainText('2026年10月13日');
  for (const [view, count] of [['today', '6'], ['upcoming', '3'], ['all', '10'], ['completed', '2']]) {
    await expect(page.locator(`#mainNav [data-view="${view}"] .nav-count`)).toHaveText(count);
  }
  await expect(page.locator('#taskList .task-row')).toHaveCount(6);
  await expect(page.locator('#monthTitle')).toHaveText('2026年10月');
  await expect(page.locator('#calendarGrid [aria-current="date"]')).toHaveText('13');
});

test('create, edit notes/date/priority, complete, reopen, delete, undo, reload', async ({ page }) => {
  await start(page);
  await create(page, 'QA 生命周期', { taskNotes: '保留中文备注\nsecond line', taskDate: '2026-10-14', taskTime: '09:30', taskPriority: 'high', taskProject: 'work' });
  let state = await stored(page);
  const id = state.tasks.find(t => t.title === 'QA 生命周期').id;
  await page.locator('[data-view="all"]').click();
  await page.locator(`.task-content[data-edit="${id}"]`).click();
  await expect(page.locator('#taskNotes')).toHaveValue('保留中文备注\nsecond line');
  await page.locator('#taskTitle').fill('QA 已编辑');
  await page.locator('#taskDate').fill('2026-10-13');
  await page.locator('#saveTask').click();
  await page.locator(`[data-toggle="${id}"]`).click();
  expect((await stored(page)).tasks.find(t => t.id === id).done).toBe(true);
  await page.locator('[data-view="completed"]').click();
  await page.locator(`[data-toggle="${id}"]`).click();
  expect((await stored(page)).tasks.find(t => t.id === id).done).toBe(false);
  await page.locator('[data-view="all"]').click();
  await page.locator(`.task-content[data-edit="${id}"]`).click();
  await page.locator('#deleteTask').click();
  expect((await stored(page)).tasks.some(t => t.id === id)).toBe(false);
  await page.locator('#undoButton').click();
  expect((await stored(page)).tasks.some(t => t.id === id)).toBe(true);
  await page.reload();
  expect((await stored(page)).tasks.find(t => t.id === id).title).toBe('QA 已编辑');
});

test('form validation and keyboard/repeated modal flows', async ({ page }) => {
  await start(page);
  const initial = (await stored(page)).tasks.length;
  await page.keyboard.press('n');
  await expect(page.locator('#taskDialog')).toBeVisible();
  await page.locator('#taskTitle').fill('   ');
  await page.locator('#saveTask').click();
  await expect(page.locator('#taskDialog')).toBeVisible();
  expect((await stored(page)).tasks.length).toBe(initial);
  await page.locator('#taskTitle').fill('QA keyboard');
  await page.locator('#taskDate').fill('');
  await page.locator('#taskTime').fill('10:00');
  await page.locator('#saveTask').click();
  await expect(page.locator('#taskDialog')).toBeVisible();
  await page.locator('#taskTime').fill('');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('#taskDialog')).not.toBeVisible();
  expect((await stored(page)).tasks.length).toBe(initial + 1);
  for (let i = 0; i < 5; i++) {
    await page.locator('#newTask').click();
    await expect(page.locator('#taskTitle')).toBeFocused();
    await page.locator('#taskTitle').fill('discarded');
    await page.keyboard.press('Escape');
    await expect(page.locator('#confirmDialog')).toBeVisible();
    await page.locator('#confirmCancel').click();
    await expect(page.locator('#taskDialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.locator('#confirmAccept').click();
    await expect(page.locator('#taskDialog')).not.toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(page.locator('#searchInput')).toBeFocused();
    await page.keyboard.press('Escape');
  }
  expect((await stored(page)).tasks.length).toBe(initial + 1);
});

test('searches title, notes and list, includes completed, safely renders HTML-looking text', async ({ page }) => {
  await start(page);
  for (const query of ['桌面端', '信息层级', '工作计划', '晨间散步']) {
    await page.locator('#searchTrigger').click();
    await page.locator('#searchInput').fill(query);
    expect(await page.locator('#searchResults [data-search-edit]').count()).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
  }
  await create(page, '<img src=x onerror="window.qaXss=1">');
  await page.locator('[data-view="all"]').click();
  await expect(page.locator('#taskList')).toContainText('<img src=x onerror="window.qaXss=1">');
  expect(await page.evaluate(() => window.qaXss)).toBeUndefined();
  await page.locator('#searchTrigger').click();
  await page.locator('#searchInput').fill('no-results-6f9867');
  await expect(page.locator('#searchResults')).toContainText('没有找到');
});

test('calendar, high-priority filter and ordering controls', async ({ page }) => {
  await start(page);
  await page.locator('#filterHigh').click();
  await expect(page.locator('#taskList .task-row')).toHaveCount(2);
  await page.locator('#filterAll').click();
  await page.locator('#calendarGrid [data-date="2026-10-14"]').click();
  await expect(page.locator('#taskList .task-title')).toHaveText(['梳理下一版产品需求']);
  await page.locator('#nextMonth').click();
  await expect(page.locator('#monthTitle')).toHaveText('2026年11月');
  await page.locator('#prevMonth').click();
  await expect(page.locator('#monthTitle')).toHaveText('2026年10月');
  await page.locator('[data-view="all"]').click();
  for (const value of ['created', 'title', 'date', 'smart']) {
    await page.locator('#sortSelect').selectOption(value);
    await expect(page.locator('#sortSelect')).toHaveValue(value);
    await expect(page.locator('#taskList .task-row')).toHaveCount(10);
  }
});

test('storage write failure is visible instead of falsely claiming saved', async ({ page }) => {
  await start(page);
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('QA quota failure', 'QuotaExceededError'); }; });
  await page.locator('#newTask').click();
  await page.locator('#taskTitle').fill('QA 未保存错误');
  await page.locator('#saveTask').click();
  await expect(page.locator('#taskDialog')).toBeVisible();
  await expect(page.locator('#saveState')).toContainText(/未保存|失败|错误|无法/);
  expect((await stored(page)).tasks.some(t => t.title === 'QA 未保存错误')).toBe(false);
  await expect(page.locator('#taskTitle')).toHaveValue('QA 未保存错误');
});

test('list create/edit/delete transfers tasks and undo restores list while default stays fixed', async ({ page }) => {
  await start(page);
  const defaultId = getDefaultProjectId(ensureDefaultProject(normalizeState(seed)));
  const defaultProject = ensureDefaultProject(normalizeState(seed)).projects.find(p => p.id === defaultId);
  await expect(page.locator(`[data-project-edit="${defaultId}"]`)).toBeHidden();
  await page.locator('#addProject').click();
  await page.locator('#projectName').fill('QA 清单');
  await page.locator('#saveProject').click();
  const id = (await stored(page)).projects.find(p => p.name === 'QA 清单').id;
  await create(page, 'QA 清单任务', { taskProject: id });
  await page.locator(`[data-project-edit="${id}"]`).click();
  await page.locator('#projectName').fill('QA 改名');
  await page.locator('#projectColor').selectOption('gray');
  await page.locator('#saveProject').click();
  expect((await stored(page)).projects.find(p => p.id === id).name).toBe('QA 改名');
  await page.locator(`[data-project-edit="${id}"]`).click();
  await page.locator('#deleteProject').click();
  await page.locator('#confirmCancel').click();
  expect((await stored(page)).projects.some(p => p.id === id)).toBe(true);
  await page.locator('#deleteProject').click();
  await page.locator('#reassignProject').selectOption('life');
  await page.locator('#confirmAccept').click();
  expect((await stored(page)).tasks.find(t => t.title === 'QA 清单任务').project).toBe('life');
  await page.locator('#undoButton').click();
  expect((await stored(page)).tasks.find(t => t.title === 'QA 清单任务').project).toBe(id);
  expect((await stored(page)).projects.find(p => p.id === defaultId)).toEqual(defaultProject);
  await expect(page.locator(`[data-project-edit="${defaultId}"]`)).toBeHidden();
});

test('JSON export, invalid import, canceled import and confirmed backup replacement', async ({ page }) => {
  await start(page);
  await page.locator('#settingsButton').click();
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#exportData').click();
  const download = await downloadEvent;
  expect(JSON.parse(fs.readFileSync(await download.path(), 'utf8'))).toEqual(ensureDefaultProject(normalizeState(seed)));
  await page.locator('#importFile').setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{broken') });
  await expect(page.locator('#toastMessage')).toContainText('JSON');
  expect((await stored(page)).tasks.length).toBe(12);
  const candidate = { ...seed, tasks: [], sample: false };
  const file = { name: 'empty.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(candidate)) };
  await page.locator('#importFile').setInputFiles(file);
  await page.locator('#confirmCancel').click();
  expect((await stored(page)).tasks.length).toBe(12);
  await page.locator('#importFile').setInputFiles(file);
  await page.locator('#confirmAccept').click();
  await expect(page.locator('#settingsDialog')).not.toBeVisible();
  expect((await stored(page)).tasks.length).toBe(0);
  expect(await stored(page)).toEqual(ensureDefaultProject(normalizeState(candidate)));
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('shixu-todo-v1-backup')).tasks.length)).toBe(12);
  expect(await page.evaluate(() => localStorage.getItem('shixu-todo-v1-backup'))).toBe(JSON.stringify(seed));
});

for (const viewport of viewports) {
  test(`responsive ${viewport.width}×${viewport.height}: no overflow, dialog and navigation`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await start(page);
    const widths = await page.evaluate(() => ({ root: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(widths.root).toBeLessThanOrEqual(widths.viewport);
    await page.screenshot({ path: `evidence/app-${viewport.width}x${viewport.height}.png` });
    await page.locator('#newTask').click();
    const bounds = await page.locator('#taskDialog').boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width + 1);
    await page.screenshot({ path: `evidence/dialog-${viewport.width}x${viewport.height}.png` });
    await page.keyboard.press('Escape');
    if (viewport.width <= 580) {
      await page.locator('#menuToggle').click();
      await expect(page.locator('#menuToggle')).toHaveAttribute('aria-expanded', 'true');
      await page.locator('[data-view="all"]').click();
      await expect(page.locator('#menuToggle')).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('#pageTitle')).toHaveText('所有任务');
    }
  });
}
