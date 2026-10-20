import { test, expect } from '@playwright/test';
import { makeEmpty } from '../src/model.js';
const key='shixu-navigation-v1';
async function start(page) {
  await page.clock.setFixedTime(new Date('2026-10-13T10:00:00Z'));
  await page.addInitScript(state=>{if(!localStorage.getItem('shixu-todo-v1'))localStorage.setItem('shixu-todo-v1',JSON.stringify(state));},makeEmpty());
  await page.goto('/'); await expect(page.locator('#newTask')).toBeEnabled();
}
test('first launch opens All, then sidebar selection restores on reload without changing task bytes',async({page})=>{
  await start(page); await expect(page.locator('#pageTitle')).toHaveText('所有任务');
  const before=await page.evaluate(()=>localStorage.getItem('shixu-todo-v1'));
  await page.locator('[data-view="completed"]').click(); await page.reload();
  await expect(page.locator('#pageTitle')).toHaveText('已完成'); await expect(page.locator('[data-view="completed"]')).toHaveAttribute('aria-current','page');
  expect(await page.evaluate(()=>localStorage.getItem('shixu-todo-v1'))).toBe(before);
});
test('custom list restores in a new page, removed-list or corrupt preference falls back to All',async({page,context})=>{
  await start(page); await page.locator('[data-view="project:life"]').click();
  const next=await context.newPage(); await next.goto('/');
  await expect(next.locator('#pageTitle')).toHaveText('日常生活'); await expect(next.locator('[data-view="project:life"]')).toHaveAttribute('aria-current','page');
  for(const raw of [JSON.stringify({version:1,view:'project:deleted'}),'{bad']){
    await next.evaluate(({key,raw})=>localStorage.setItem(key,raw),{key,raw}); await next.reload(); await expect(next.locator('#pageTitle')).toHaveText('所有任务');
  }
});
test('window uses darker grey-green 1px outline without double borders or maximized layout changes',async({page})=>{
  await start(page);
  const normal=await page.locator('#app').evaluate(el=>{const css=getComputedStyle(el);return{color:css.borderTopColor,width:css.borderTopWidth};});
  expect(normal).toEqual({color:'rgb(123, 147, 135)',width:'1px'});
  await page.evaluate(()=>document.body.classList.add('is-native','is-maximized'));
  expect(await page.locator('#app').evaluate(el=>getComputedStyle(el).borderTopWidth)).toBe('0px');
  await page.evaluate(()=>document.body.classList.remove('is-maximized'));
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
