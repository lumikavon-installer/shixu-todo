import { test, expect } from '@playwright/test';
import { makeEmpty } from '../src/model.js';

async function start(page) {
  await page.clock.install();
  await page.addInitScript(({ state }) => {
    window.qaChatRequests = [];
    window.electronAPI = {
      on: () => () => {},
      invoke: async (command, args) => {
        if (command === 'load_state') return { state, settings: {}, runtime: { storageWritable: true, warnings: [] } };
        if (command === 'window_is_maximized') return false;
        if (command === 'ai_get_config') return { configured: true, hasApiKey: true, model: 'test-model' };
        if (command === 'ai_chat') {
          window.qaChatRequests.push(args);
          return new Promise((resolve, reject) => {
            window.qaReply = resolve;
            window.qaReject = message => reject(new Error(message));
          });
        }
      },
    };
  }, { state: makeEmpty() });
  await page.goto('/');
  await expect(page.locator('#newTask')).toBeEnabled();
  await page.locator('#aiSprite').click();
  await page.locator('#chatInput').fill('帮我整理今天的待办');
  await page.locator('#sendChat').click();
  await expect(page.locator('#chatPending')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.qaChatRequests.length)).toBe(1);
}

test('chat waiting animation, long-response feedback, close/reopen, response and failure lifecycle', async ({ page }) => {
  await start(page);
  await expect(page.locator('.chat-pending-label')).toHaveText('正在等待回复');
  await expect(page.locator('.chat-thinking-dots > span')).toHaveCount(3);
  await expect(page.locator('#chatForm')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#sendChat')).toBeDisabled();
  expect(await page.locator('.chat-thinking-dots > span').first().evaluate(el => getComputedStyle(el).animationName)).toBe('chat-dot-breathe');
  await page.clock.runFor(1000);
  await expect(page.locator('.chat-pending-elapsed')).toHaveText('已等待 1 秒');
  await page.clock.runFor(9000);
  await expect(page.locator('.chat-pending-label')).toHaveText('仍在等待服务回复');
  await page.clock.runFor(10000);
  await expect(page.locator('.chat-pending-label')).toHaveText('服务响应较慢，请稍候');
  await page.locator('#chatInput').fill('保留下一条草稿');
  await page.locator('#chatInput').press('Control+Enter');
  await page.locator('#closeAiDrawer').click();
  await page.locator('#aiSprite').click();
  await expect(page.locator('#chatPending')).toBeVisible();
  await expect(page.locator('#chatInput')).toHaveValue('保留下一条草稿');
  expect(await page.evaluate(() => window.qaChatRequests.length)).toBe(1);
  await page.screenshot({ path: 'evidence/chat-feedback/desktop-waiting.png' });
  await page.evaluate(() => window.qaReply({ reply: '已收到你的安排。', actions: [] }));
  await expect(page.locator('#chatPending')).toHaveCount(0);
  await expect(page.locator('.chat-message.assistant')).toHaveText('拾序已收到你的安排。');
  await expect(page.locator('#sendChat')).toBeEnabled();
  await expect(page.locator('#chatForm')).toHaveAttribute('aria-busy', 'false');
  await page.locator('#sendChat').click();
  await expect(page.locator('#chatPending')).toBeVisible();
  await expect(page.locator('.chat-pending-elapsed')).toHaveText('已等待 0 秒');
  await expect.poll(() => page.evaluate(() => window.qaChatRequests.length)).toBe(2);
  const history = await page.evaluate(() => window.qaChatRequests[1].messages);
  expect(history.map(message => message.content)).toEqual(['帮我整理今天的待办', '已收到你的安排。', '保留下一条草稿']);
  await page.evaluate(() => window.qaReject('请求超时，请重试。'));
  await expect(page.locator('#chatPending')).toHaveCount(0);
  await expect(page.locator('.chat-message.error')).toContainText('请求超时，请重试。');
  await expect(page.locator('#sendChat')).toBeEnabled();
  await page.clock.runFor(30000);
  await expect(page.locator('#chatStatus')).toHaveText('暂未完成，请检查配置后重试。');
});

test('narrow chat respects reduced motion and waiting bubble stays inside its scroll surface', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await start(page);
  await page.clock.runFor(20000);
  const bounds = await page.locator('#chatPending').boundingBox();
  const surface = await page.locator('#chatSurface').boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(surface.x);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(surface.x + surface.width);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(surface.y + surface.height);
  expect(await page.locator('.chat-thinking-dots > span').first().evaluate(el => getComputedStyle(el).animationName)).toBe('none');
  await page.screenshot({ path: 'evidence/chat-feedback/mobile-reduced-motion.png' });
  await page.evaluate(() => window.qaReply({ reply: '收到。' }));
  await expect(page.locator('#chatPending')).toHaveCount(0);
});
