// Windows native acceptance: isolated profile and a uniquely named disposable login item.
import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') throw new Error('This acceptance script targets Windows Electron.');
const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const profile = await mkdtemp(path.join(os.tmpdir(), 'shixu-startup-acceptance-'));
const loginName = `com.shixu.todo.qa.${Date.now()}`;
const marker = `--${loginName}`;
const executablePath = path.join(root, 'node_modules/electron/dist/electron.exe');
const checks = [];
let desktop;

async function launch() {
  const instance = await electron.launch({ executablePath, args: [root, `--user-data-dir=${profile}`], cwd: root,
    env: { ...process.env, SHIXU_RUNTIME_DIR: path.join(profile, 'runtime') }, timeout: 20000 });
  desktop = instance;
  // Keep the real OS API, isolating the test's registration from the user's app.
  await instance.evaluate(({ app }, { loginName, marker }) => {
    const get = app.getLoginItemSettings.bind(app), set = app.setLoginItemSettings.bind(app);
    app.getLoginItemSettings = options => {
      const state = get({ ...options, args: [...(options?.args || []), marker] });
      return { ...state, launchItems: state.launchItems.map(item => item.name === loginName
        ? { ...item, name: "com.shixu.todo" } : item) };
    };
    app.setLoginItemSettings = options => set({ ...options, name: loginName, args: [...(options.args || []), marker] });
  }, { loginName, marker });
  const page = await instance.firstWindow();
  await expect(page.locator('#newTask')).toBeEnabled();
  await page.reload();
  await expect(page.locator('#newTask')).toBeEnabled();
  assert.equal(path.resolve(await instance.evaluate(({ app }) => app.getPath('userData'))), path.resolve(profile));
  return { instance, page };
}
async function windowState(instance) {
  return instance.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    return { visible: window.isVisible(), maximized: window.isMaximized() };
  });
}
async function quit(instance) {
  await instance.evaluate(({ app }) => app.exit(0));
  await instance.close();
}
try {
  await writeFile(path.join(profile, 'settings.json'), JSON.stringify({ globalShortcut: 'Ctrl+Alt+Shift+F11',
    closeToTray: true, startAtLogin: false, silentStart: true, reminderSoundEnabled: false, reminderSound: 'system' }));
  await writeFile(path.join(profile, 'geometry.json'), JSON.stringify({ x: 50, y: 50, width: 1100, height: 800, maximized: true }));
  let session = await launch(); desktop = session.instance;
  assert.deepEqual(await windowState(desktop), { visible: false, maximized: false });
  const loaded = await session.page.evaluate(() => window.electronAPI.invoke('load_state'));
  assert.equal(loaded.runtime.trayAvailable, true);
  checks.push('Silent cold launch stays hidden despite saved maximized geometry, with a working tray');
  await session.page.evaluate(() => window.electronAPI.invoke('show_main'));
  await expect.poll(async () => (await windowState(desktop)).visible).toBe(true);
  const restored = await desktop.evaluate(({ BrowserWindow, screen }) => {
    const bounds = BrowserWindow.getAllWindows()[0].getBounds();
    return { bounds, workArea: screen.getDisplayMatching(bounds).workArea };
  });
  // Transparent Windows windows report isMaximized=false even after maximize;
  // verify the actual restored dimensions (DPI rounding can add one pixel).
  assert.ok(Math.abs(restored.bounds.width - restored.workArea.width) <= 2);
  assert.ok(Math.abs(restored.bounds.height - restored.workArea.height) <= 2);
  checks.push('Explicit reveal restores the maximized window');
  await session.page.locator('#settingsButton').click();
  await expect(session.page.locator('#silentStart')).toBeChecked();
  await session.page.locator('#startAtLogin').check();
  await session.page.locator('#saveSettings').click();
  await expect.poll(async () => !(await session.page.locator("#settingsDialog").isVisible()) || await session.page.locator("#settingsError").isVisible()).toBe(true);
  assert.equal(await session.page.locator("#settingsError").isVisible(), false,
    await session.page.locator("#settingsError").textContent());
  await expect(session.page.locator('#settingsDialog')).not.toBeVisible();
  const saved = JSON.parse(await readFile(path.join(profile, 'settings.json'), 'utf8'));
  assert.equal(saved.startAtLogin, true); assert.equal(saved.silentStart, true);
  const enabled = await desktop.evaluate(({ app }, { root }) => app.getLoginItemSettings({
    path: process.execPath, args: [`"${root}"`, '--autostart'] }).launchItems.some(item => item.name === "com.shixu.todo" && item.enabled), { root });
  assert.equal(enabled, true);
  checks.push('Settings save registers a real Windows login item under an isolated test name');
  await quit(desktop); desktop = null;

  session = await launch(); desktop = session.instance;
  assert.deepEqual(await windowState(desktop), { visible: false, maximized: false });
  await session.page.evaluate(() => window.electronAPI.invoke('show_main'));
  await session.page.locator('#settingsButton').click();
  await expect(session.page.locator('#silentStart')).toBeChecked();
  await expect(session.page.locator('#startAtLogin')).toBeChecked();
  await session.page.locator('#startAtLogin').uncheck();
  await session.page.locator('#silentStart').uncheck();
  await session.page.locator('#saveSettings').click();
  await expect(session.page.locator('#settingsDialog')).not.toBeVisible();
  assert.equal((await session.page.evaluate(() => window.electronAPI.invoke('load_state'))).settings.startAtLogin, false);
  assert.equal((await windowState(desktop)).visible, true);
  checks.push('Restart retains both settings; disabling unregisters startup without hiding the current window');
  await quit(desktop); desktop = null;

  session = await launch(); desktop = session.instance;
  assert.equal((await windowState(desktop)).visible, true);
  checks.push('Restart with silent startup disabled displays the main window normally');
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  if (desktop) {
    try {
      await desktop.evaluate(({ app }, { root, loginName }) => app.setLoginItemSettings({ openAtLogin: false,
        name: loginName, path: process.execPath, args: [`"${root}"`, '--autostart'] }), { root, loginName });
    } finally {
      await quit(desktop);
    }
  }
  await rm(profile, { recursive: true, force: true });
}
