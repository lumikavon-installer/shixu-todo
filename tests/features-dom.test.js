import test from 'node:test';
import assert from 'node:assert/strict';
import { app, flush } from './dom-harness.js';
import { makeEmpty, makeSeed, normalizeState } from '../src/model.js';
async function uiFor(t, options) { const ui = await app(options); t.after(() => ui.close()); return ui; }
test('DOM feature: schedule add/edit/complete/delete/undo uses persisted state', async t => {
  const ui = await uiFor(t, { state: makeEmpty() });
  await ui.click('[data-view="schedule"]'); assert.equal(ui.get('#scheduleSurface').hidden, false);
  await ui.click('#newTask'); await ui.fill('#scheduleTitle', '评审安排');
  await ui.fill('#scheduleStart', '2026-10-13T14:00'); await ui.fill('#scheduleEnd', '2026-10-13T15:00');
  await ui.fill('#scheduleNotes', '携带讨论资料'); await ui.select('#scheduleReminder', '0'); await ui.click('#saveSchedule');
  const schedule = ui.state().schedules[0]; assert.equal(schedule.reminderMinutes,0); assert.equal(ui.open('#scheduleDialog'),false);
  await ui.click(`[data-schedule-edit="${schedule.id}"]`); await ui.fill('#scheduleTitle','评审安排修改'); await ui.click('#saveSchedule');
  assert.equal(ui.state().schedules[0].notes,'携带讨论资料');
  await ui.click(`[data-schedule-toggle="${schedule.id}"]`); assert.equal(ui.state().schedules[0].done,true);
  await ui.click(`[data-schedule-edit="${schedule.id}"]`); await ui.click('#deleteSchedule'); assert.equal(ui.state().schedules.length,0);
  await ui.click('#undoButton'); assert.equal(ui.state().schedules[0].id,schedule.id);
});
test('DOM feature: invalid or stale schedule is not saved, unsaved close can cancel', async t => {
  const ui = await uiFor(t, { state: makeEmpty() });
  await ui.click('[data-view="schedule"]'); await ui.click('#newTask'); await ui.fill('#scheduleTitle','未保存日程');
  await ui.fill('#scheduleStart','2026-10-13T14:00'); await ui.fill('#scheduleEnd','2026-10-13T13:00'); await ui.click('#saveSchedule');
  assert.equal(ui.open('#scheduleDialog'),true); assert.match(ui.get('#scheduleEnd').validationMessage,/晚于/);
  await ui.cancel('#scheduleDialog'); await ui.click('#confirmCancel'); assert.equal(ui.open('#scheduleDialog'),true);
});
test('DOM feature: task reminder retains timezone and other task metadata', async t => {
  const ui = await uiFor(t, { state: makeEmpty() });
  await ui.create('提醒任务',{taskReminder:'2026-10-14T09:15',taskNotes:'备注'});
  const task = ui.state().tasks[0]; assert.ok(task.reminderAt.endsWith('Z')); assert.equal(task.notes,'备注');
  await ui.click('[data-view="all"]'); await ui.click(`.task-content[data-edit="${task.id}"]`); assert.equal(ui.get('#taskReminder').value,'2026-10-14T09:15');
});
test('DOM feature: statistics use completion dates and distinguish zero bases', async t => {
  const state = makeEmpty();
  state.tasks.push({id:'finished',title:'完成',project:'design',priority:'normal',date:'',time:'',notes:'',created:1,done:true,completedAt:'2026-10-13T09:00:00Z',reminderAt:null});
  const ui = await uiFor(t, { state }); await ui.click('[data-view="statistics"]');
  assert.equal(ui.get('#statisticsSurface').hidden,false); assert.equal(ui.all('.stat-number').length,5);
  assert.match(ui.text('#statisticsContent'),/最近一周/); assert.match(ui.text('#statisticsContent'),/同比/);
  assert.doesNotMatch(ui.text('#statisticsContent'),/Infinity|NaN/);
});
test('DOM feature: AI proposed adjustments wait for explicit application and support undo', async t => {
  let nativeState = normalizeState(makeEmpty());
  const ui = await uiFor(t,{native:async(command,args)=>{
    if(command==='load_state') return {state:nativeState,settings:{},runtime:{storageWritable:true,warnings:[],devMode:true}};
    if(command==='window_is_maximized') return false;
    if(command==='ai_get_config') return {configured:true,hasApiKey:true,model:'mock',baseUrl:'https://example.invalid/v1',path:'~/.config/ai.yml'};
    if(command==='ai_chat') return {reply:'已整理好一件事',actions:[{type:'create_task',title:'AI 新任务',date:'2026-10-13'}]};
    if(command==='save_state') {nativeState=args.state;return null;}
  }});
  await ui.click('#aiSprite'); await ui.fill('#chatInput','安排一件事'); await ui.click('#sendChat');
  assert.equal(nativeState.tasks.length,0); assert.equal(ui.get('#aiProposal').hidden,false);
  await ui.click('#applyAiProposal'); assert.equal(nativeState.tasks[0].title,'AI 新任务');
  await ui.click('#aiUndo'); assert.equal(nativeState.tasks.length,0);
  assert.equal(ui.get('#devtoolsToggle').hidden,false);
});
test('DOM feature: stale AI proposal cannot overwrite a newer task', async t => {
  const ui = await uiFor(t,{native:async command=>{
    if(command==='load_state') return {state:makeEmpty(),settings:{},runtime:{storageWritable:true,warnings:[]}};
    if(command==='window_is_maximized') return false;
    if(command==='ai_get_config') return {configured:true,hasApiKey:true,model:'mock'};
    if(command==='ai_chat') return {reply:'待确认',actions:[{type:'create_task',title:'旧提案'}]};
  }});
  await ui.click('#aiSprite'); await ui.fill('#chatInput','安排'); await ui.click('#sendChat');
  await ui.click('#closeAiDrawer'); await ui.click('[data-view="today"]'); await ui.create('更新后的任务'); await ui.click('#aiSprite');
  await ui.click('#applyAiProposal'); assert.match(ui.text('#toastMessage'),/新修改/);
});
test('DOM feature: production hides devtools and reminder events reach visible status', async t => {
  const ui = await uiFor(t,{native:async command=> command==='load_state' ? {state:makeEmpty(),settings:{},runtime:{storageWritable:true,warnings:[],devMode:false}} : false});
  assert.equal(ui.get('#devtoolsToggle').hidden,true);
  await ui.emitNative('reminder',{kind:'schedule',title:'测试提醒'}); await flush();
  assert.match(ui.text('#toastMessage'),/日程提醒：测试提醒/);
});

test('DOM feature: settings owns OpenAI configuration and preserves unsaved desktop fields', async t => {
  let config={configured:true,hasApiKey:true,model:'before',baseUrl:'https://example.invalid/v1',path:'~/.config/ai.yml'}, saved;
  const ui=await uiFor(t,{native:async(command,args)=>{
    if(command==='load_state')return {state:makeEmpty(),settings:{},runtime:{storageWritable:true,warnings:[],trayAvailable:true}};
    if(command==='window_is_maximized')return false;
    if(command==='ai_get_config')return config;
    if(command==='ai_save_config'){saved=args;config={...config,baseUrl:args.baseUrl,model:args.model};return config;}
  }});
  await ui.click('#settingsButton');await ui.fill('#globalShortcut','Ctrl+Shift+M');
  await ui.click('#settingsAiTab');assert.equal(ui.get('#aiBaseUrl').value,config.baseUrl);
  assert.equal(ui.get('#aiApiKey').value,'');assert.match(ui.text('#aiKeyStatus'),/已配置/);
  await ui.fill('#aiBaseUrl','https://changed.invalid/v1');await ui.fill('#aiModel','after');await ui.fill('#aiApiKey','synthetic-input-key');
  await ui.click('#saveAiConfig');assert.deepEqual(JSON.parse(JSON.stringify(saved)),{baseUrl:'https://changed.invalid/v1',model:'after',apiKey:'synthetic-input-key'});
  assert.equal(ui.get('#aiApiKey').value,'');assert.match(ui.text('#aiConfigSaved'),/ai.yml/);assert.equal(ui.open('#settingsDialog'),true);
  await ui.fill('#aiModel','edited-again');assert.equal(ui.get('#aiConfigSaved').hidden,true);
  await ui.click('#settingsGeneralTab');assert.equal(ui.get('#globalShortcut').value,'Ctrl+Shift+M');
  await ui.cancel('#settingsDialog');assert.equal(ui.open('#confirmDialog'),true);await ui.click('#confirmCancel');assert.equal(ui.open('#settingsDialog'),true);
});

test('DOM feature: configuration failures retain user input and never report success', async t => {
  const ui=await uiFor(t,{native:async command=>{
    if(command==='load_state')return {state:makeEmpty(),settings:{},runtime:{storageWritable:true,warnings:[]}};
    if(command==='window_is_maximized')return false;
    if(command==='ai_get_config')return {configured:false,hasApiKey:false,baseUrl:'',model:''};
    if(command==='ai_save_config')throw new Error('测试写入失败');
  }});
  await ui.click('#aiSprite');await ui.click('#aiSettingsButton');assert.equal(ui.get('#settingsAiTab').getAttribute('aria-selected'),'true');
  await ui.fill('#aiBaseUrl','https://example.invalid/v1');await ui.fill('#aiModel','model');await ui.fill('#aiApiKey','retry-key');await ui.click('#saveAiConfig');
  assert.equal(ui.get('#aiApiKey').value,'retry-key');assert.equal(ui.get('#aiConfigSaved').hidden,true);assert.match(ui.text('#aiConfigError'),/写入失败/);
  await ui.cancel('#settingsDialog');await ui.click('#confirmAccept');assert.equal(ui.get('#aiApiKey').value,'');assert.equal(ui.open('#aiDrawer'),true);
});

test('DOM feature: delayed config read cannot replace a newer settings session', async t => {
  let resolveOld, reads=0;
  const ui=await uiFor(t,{native:async command=>{
    if(command==='load_state')return {state:makeEmpty(),settings:{},runtime:{storageWritable:true,warnings:[]}};
    if(command==='window_is_maximized')return false;
    if(command==='ai_get_config'){
      if(++reads===1)return new Promise(resolve=>{resolveOld=resolve;});
      return {configured:true,hasApiKey:true,baseUrl:'https://new.invalid/v1',model:'new'};
    }
  }});
  await ui.click('#settingsButton');await ui.click('#settingsAiTab');assert.equal(ui.get('#aiModel').disabled,true);
  await ui.cancel('#settingsDialog');await ui.click('#settingsButton');await ui.click('#settingsAiTab');
  await ui.fill('#aiModel','newer-unsaved');resolveOld({configured:false,hasApiKey:false,baseUrl:'https://old.invalid/v1',model:'old'});await flush();
  assert.equal(ui.get('#aiModel').value,'newer-unsaved');assert.equal(ui.get('#aiBaseUrl').value,'https://new.invalid/v1');
  assert.match(ui.text('#aiConnectionStatus'),/已连接 · new/);
});

test('DOM feature: failed initial config read never authorizes automatic overwrite of edited fields',async t=>{
  let reads=0;
  const ui=await uiFor(t,{native:async command=>{
    if(command==='load_state')return {state:makeEmpty(),settings:{},runtime:{storageWritable:true,warnings:[]}};
    if(command==='window_is_maximized')return false;
    if(command==='ai_get_config'){
      if(++reads===1)throw new Error('暂时无法读取');
      return {configured:true,hasApiKey:true,baseUrl:'https://loaded.invalid/v1',model:'loaded'};
    }
  }});
  await ui.click('#settingsButton');await ui.click('#settingsAiTab');assert.match(ui.text('#aiConfigError'),/无法读取/);
  await ui.fill('#aiBaseUrl','https://unsaved.invalid/v1');await ui.fill('#aiModel','unsaved');await ui.fill('#aiApiKey','unsaved-key');
  await ui.click('#settingsGeneralTab');await ui.click('#settingsAiTab');assert.equal(reads,1);assert.equal(ui.get('#aiApiKey').value,'unsaved-key');
  await ui.click('#reloadAiConfig');assert.equal(ui.open('#confirmDialog'),true);await ui.click('#confirmAccept');
  assert.equal(reads,2);assert.equal(ui.get('#aiModel').value,'loaded');assert.equal(ui.get('#aiApiKey').value,'');
});

for(const operation of ['import','clearDemo'])test(`DOM feature: ${operation} keeps unsaved AI settings intact`,async t=>{
  let state=normalizeState(makeSeed()), replacements=0;
  const ui=await uiFor(t,{native:async(command,args)=>{
    if(command==='load_state')return {state,settings:{},runtime:{storageWritable:true,warnings:[]}};
    if(command==='window_is_maximized')return false;
    if(command==='ai_get_config')return {configured:true,hasApiKey:true,baseUrl:'https://example.invalid/v1',model:'original'};
    if(command==='import_from_file')return JSON.stringify(makeEmpty());
    if(command==='import_state'){state=JSON.parse(args.json);replacements++;return null;}
    if(command==='save_state'){state=args.state;return null;}
  }});
  await ui.click('#settingsButton');await ui.click('#settingsAiTab');await ui.fill('#aiModel','pending-model');await ui.fill('#aiApiKey','pending-key');
  await ui.click('#settingsGeneralTab');await ui.click(operation==='import'?'#importData':'#clearDemo');await ui.click('#confirmAccept');
  assert.equal(replacements,1);assert.equal(state.tasks.length,0);assert.equal(ui.open('#settingsDialog'),true);await ui.click('#settingsAiTab');
  assert.equal(ui.get('#aiModel').value,'pending-model');assert.equal(ui.get('#aiApiKey').value,'pending-key');
});
