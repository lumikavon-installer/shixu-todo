import test from 'node:test';
import assert from 'node:assert/strict';
import { NAVIGATION_KEY, isSidebarView, readLastNavigation, rememberNavigation } from '../src/navigation-state.js';
import { app, KEY, seed } from './dom-harness.js';
import { makeEmpty } from '../src/model.js';
const projects = makeEmpty().projects;
const record = view => JSON.stringify({ version: 1, view });
function storage(raw = null) { return { value: raw, getItem(key) { assert.equal(key, NAVIGATION_KEY); return this.value; }, setItem(key, value) { assert.equal(key, NAVIGATION_KEY); this.value = value; } }; }
async function uiFor(t, options) { const ui = await app(options); t.after(() => ui.close()); return ui; }

test('navigation: absent, malformed, unknown-version and missing-project preferences resolve to All', () => {
  for (const raw of [null, '', '{bad', 'null', '[]', record('date'), record('project:deleted'), record('chat'), JSON.stringify({version:2,view:'today'}), record(1)]) {
    assert.equal(readLastNavigation(projects, () => storage(raw)), 'all');
  }
});
test('navigation: every actual sidebar view and valid custom project survives a fresh read', () => {
  for (const view of ['today','upcoming','all','completed','schedule','statistics','project:default','project:work']) {
    const store = storage(); assert.equal(isSidebarView(view, projects), true);
    assert.equal(rememberNavigation(view, projects, () => store), true); assert.equal(readLastNavigation(projects, () => store), view);
  }
});
test('navigation: transient date filters never replace saved sidebar selection', () => {
  const store = storage(record('upcoming'));
  assert.equal(rememberNavigation('date', projects, () => store), false); assert.equal(readLastNavigation(projects, () => store), 'upcoming');
});
test('navigation: storage access, parse and quota failures never throw or change task data', () => {
  const denied = () => { throw new Error('denied'); };
  assert.equal(readLastNavigation(projects, denied), 'all'); assert.equal(rememberNavigation('today', projects, denied), false);
  assert.equal(rememberNavigation('today', projects, () => ({setItem(){throw new Error('quota');}})), false);
});

test('DOM navigation: first boot selects All and never rewrites task records just for navigation', async t => {
  const ui = await uiFor(t);
  assert.equal(ui.text('#pageTitle'), '所有任务'); assert.equal(ui.get('[data-view="all"]').getAttribute('aria-current'), 'page');
  assert.deepEqual(ui.state(), seed); assert.equal(ui.window.localStorage.getItem(NAVIGATION_KEY), null);
  await ui.click('[data-view="completed"]'); assert.deepEqual(ui.state(), seed);
});
test('DOM navigation: builtin and project selections restore in new app runtimes', async t => {
  for (const view of ['upcoming','completed','schedule','statistics','project:life']) {
    const first = await uiFor(t); await first.click(`[data-view="${view}"]`);
    const second = await uiFor(t, {raw:first.window.localStorage.getItem(KEY),navigationRaw:first.window.localStorage.getItem(NAVIGATION_KEY)});
    assert.equal(second.get(`[data-view="${view}"]`).getAttribute('aria-current'), 'page');
    assert.equal(second.text('#breadcrumbTitle'), first.text('#breadcrumbTitle'));
  }
});
test('DOM navigation: calendar filtering retains the last actual left-navigation entry', async t => {
  const first = await uiFor(t); await first.click('[data-view="upcoming"]'); await first.click('#calendarGrid [data-date="2026-10-20"]');
  assert.equal(first.get('#calendarGrid [data-date="2026-10-20"]').getAttribute('aria-pressed'), 'true');
  const next = await uiFor(t,{navigationRaw:first.window.localStorage.getItem(NAVIGATION_KEY)});
  assert.equal(next.text('#pageTitle'), '近期安排');
});
test('DOM navigation: deleted or corrupt stored selection safely selects All', async t => {
  for (const navigationRaw of [record('project:missing'), '{bad']) {
    const ui = await uiFor(t,{navigationRaw}); assert.equal(ui.text('#pageTitle'),'所有任务'); assert.deepEqual(ui.errors,[]);
  }
});
test('DOM navigation: native mode restores the preference without writing native task/settings files', async t => {
  const ui = await uiFor(t,{navigationRaw:record('project:work'), native:async command => command==='load_state' ? {state:makeEmpty(),settings:{},runtime:{warnings:[],storageWritable:true}} : false});
  assert.equal(ui.text('#pageTitle'),'工作计划'); await ui.click('[data-view="all"]');
  assert.equal(ui.nativeCalls.some(call => ['save_state','update_settings'].includes(call.command)),false);
  assert.equal(JSON.parse(ui.window.localStorage.getItem(NAVIGATION_KEY)).view,'all');
});
test('DOM navigation: blocked preference writes still switch views and leave task storage untouched',async t=>{
  const ui=await uiFor(t); const before=ui.window.localStorage.getItem(KEY);
  ui.window.Storage.prototype.setItem=()=>{throw new Error('quota');};
  await ui.click('[data-view="completed"]'); assert.equal(ui.text('#pageTitle'),'已完成');
  assert.match(ui.text('#toastMessage'),/导航选择无法记住/); assert.equal(ui.window.localStorage.getItem(KEY),before);
});
