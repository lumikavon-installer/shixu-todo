import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = relative => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
const reference = read('./fixtures/reference.html');
const css = read('../src/styles.css');
const html = read('../index.html');
const originalStyles = reference.match(/<style>([\s\S]*?)<\/style>/)[1];

test('original stylesheet is retained exactly before product-only extensions', () => {
  assert.ok(css.startsWith(originalStyles), 'Original styles were changed; review layout/token drift explicitly.');
});
test('all original design selectors and interaction IDs are retained', () => {
  const ids = [...reference.split('<script>')[0].matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `Missing reference ID ${id}`);
  for (const selector of ['.sidebar', '.workspace', '.topbar', '.body-grid', '.main', '.right-panel', '.progress-card', '.task-row', '.statusbar']) assert.ok(css.includes(selector), selector);
});
test('source geometry and all original responsive/reduced-motion thresholds are retained', () => {
  for (const rule of ['grid-template-columns:226px minmax(0,1fr)', 'grid-template-columns:minmax(0,1fr) 287px', 'grid-template-rows:64px minmax(0,1fr) 35px', 'padding:39px clamp(25px,3.6vw,65px) 30px', '@media(min-width:1600px)', '@media(max-width:1190px)', '@media(max-width:760px)', '@media(max-width:580px)', '@media(prefers-reduced-motion:reduce)']) assert.ok(css.includes(rule), rule);
});
test('requested viewport matrix is complete and exact', () => {
  const rows = JSON.parse(read('./fixtures/viewports.json'));
  assert.deepEqual(rows.map(v => [v.width, v.height]), [[360,800],[390,844],[430,932],[600,960],[820,1180],[1024,768],[1366,768],[1440,900],[1920,1080]]);
  assert.ok(rows.every(v => v.mustAvoidHorizontalScroll));
});
test('original brand and meaningful interface copy remain intact', () => {
  for (const text of ['拾序', '把日子，理出头绪。', '有条理，也有余地。', '我的空间', '任务名称', '所属清单', '优先级', '截止日期', '备注']) assert.ok(html.includes(text), text);
});

// These assertions prove source preservation, not pixel equivalence or actual geometry.
// CSS layout, paint, focus trapping and horizontal overflow require a real browser.
