import test from "node:test";
import assert from "node:assert/strict";
import { TASK_TEXT_LIMITS, TASK_TEXT_HISTORY_LIMITS, parseTaskText, serializeTaskText, repairTaskText,
  createTaskTextDocument, createTaskTextController } from "../src/task-text.js";

const meta = { projectId: "work", date: "2026-10-14", revision: 7 };
const initialTime = Date.parse("2026-10-14T09:00:00Z");
const task = (id, title = id, changes = {}) => ({
  id, title, project: "life", priority: "high", date: "2026-10-15", time: "16:30",
  notes: `notes-${id}`, done: false, created: 1234, completedAt: null,
  reminderAt: "2026-10-15T15:00:00Z", ...changes,
});
function documentFor(tasks) {
  let id = 0, timestamp = initialTime;
  const document = createTaskTextDocument({ makeId: () => `new-${++id}`, now: () => timestamp });
  document.reset(tasks, { ...meta, versionId: 1 });
  return { document, advance: () => { timestamp += 60000; } };
}
function controllerFor(tasks = [], options = {}) {
  let id = 0;
  const saves = [], dirty = [], errors = [];
  const controller = createTaskTextController({ debounceMs: 100000,
    makeId: () => `new-${++id}`, now: () => initialTime,
    onSave: async (payload) => { saves.push(payload); return true; },
    onDirty: (value) => dirty.push(value), onError: (error) => errors.push(error), ...options });
  controller.reset(tasks, meta);
  return { controller, saves, dirty, errors };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function applyChanges(text, changes) {
  for (const change of [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset))
    text = text.slice(0, change.rangeOffset) + change.text + text.slice(change.rangeOffset + change.rangeLength);
  return text;
}

test("strict canonical parsing accepts blank lines, duplicate titles and CRLF", () => {
  const result = parseTaskText("\r\n- [ ] 相同\r\n \t\r\n- [x] 相同\r\n");
  assert.equal(result.valid, true);
  assert.deepEqual(result.lines.filter((line) => !line.blank).map(({ title, done }) => ({ title, done })),
    [{ title: "相同", done: false }, { title: "相同", done: true }]);
  assert.equal(result.lines[3].number, 4);
});

test("illegal/noncheckbox/empty/oversized titles produce precise line markers", () => {
  const result = parseTaskText(`paragraph\n- title\n- [X] title\n- [ ]   \n- [ ] a\tb\n- [ ] ${"a".repeat(121)}`);
  assert.equal(result.valid, false);
  assert.deepEqual(result.errors.map(({ line, code }) => [line, code]),
    [[1, "syntax"], [2, "syntax"], [3, "syntax"], [4, "empty-title"], [5, "control"], [6, "title-limit"]]);
  assert.ok(result.errors.every((error) => error.endColumn > error.startColumn));
});

test("task and UTF-8 byte limits pause the entire document", () => {
  assert.ok(parseTaskText("- [ ] a\n".repeat(10001)).errors.some((error) => error.code === "task-limit"));
  assert.ok(parseTaskText("界".repeat(Math.ceil(TASK_TEXT_LIMITS.bytes / 3))).errors.some((error) => error.code === "byte-limit"));
  assert.equal(parseTaskText(`- [ ] ${"a".repeat(120)}`).valid, true);
});

test("repair normalizes only common list prefixes without dropping unknown content", () => {
  const text = "* [X] keep  \n +[ ] next\n[x]checked\n1. [ ] numbered\n• bullet\n- plain\n2) other\nparagraph\n- [?] unknown\n- [ ]   \n";
  assert.equal(repairTaskText(text),
    "- [x] keep  \n- [ ] next\n- [x] checked\n- [ ] numbered\n- [ ] bullet\n- [ ] plain\n- [ ] other\nparagraph\n- [?] unknown\n- [ ]   \n");
  assert.equal(parseTaskText(repairTaskText(text)).valid, false);
  assert.equal(repairTaskText("- [ ] unchanged  \n\t\n"), "- [ ] unchanged  \n\t\n");
});

test("title replacement and checkbox preserve IDs and every unrelated metadata field", () => {
  const original = task("a", "old");
  const { document } = documentFor([original]);
  const result = document.updateText("- [x] new");
  assert.deepEqual(result.tasks[0], { ...original, title: "new", done: true, completedAt: new Date(initialTime).toISOString() });
  assert.deepEqual(original, task("a", "old"));
});

test("whole-line title replacement keeps identity even when no original characters survive", () => {
  const { document } = documentFor([task("a", "one"), task("b", "two")]);
  const before = document.snapshot().text;
  const changes = [{ rangeOffset: 0, rangeLength: "- [ ] one".length, text: "- [x] 完全替换" }];
  const result = document.updateText(applyChanges(before, changes), { changes });
  assert.deepEqual(result.tasks.map((row) => row.id), ["a", "b"]);
  assert.equal(result.tasks[0].notes, "notes-a");
});

test("multiple Monaco replacements use original offsets including changed lengths", () => {
  const { document } = documentFor([task("a", "one"), task("b", "two"), task("c", "three")]);
  const before = document.snapshot().text;
  const changes = [
    { rangeOffset: before.indexOf("three"), rangeLength: 5, text: "三" },
    { rangeOffset: before.indexOf("one"), rangeLength: 3, text: "much longer" },
    { rangeOffset: before.indexOf("two") - 3, rangeLength: 1, text: "x" },
  ];
  const result = document.updateText(applyChanges(before, changes), { changes });
  assert.equal(result.valid, true);
  assert.deepEqual(result.tasks.map((row) => [row.id, row.title, row.done]),
    [["a", "much longer", false], ["b", "two", true], ["c", "三", false]]);
});

test("duplicate titles stay distinct after a top insertion and deletion", () => {
  const { document } = documentFor([task("a", "same"), task("b", "same"), task("c", "last")]);
  const before = document.snapshot().text;
  const insertion = [{ rangeOffset: 0, rangeLength: 0, text: "- [ ] same\n" }];
  let result = document.updateText(applyChanges(before, insertion), { changes: insertion });
  assert.deepEqual(result.tasks.map((row) => row.id), ["new-1", "a", "b", "c"]);
  const deletion = [{ rangeOffset: 11, rangeLength: 11, text: "" }];
  result = document.updateText(applyChanges(result.text, deletion), { changes: deletion });
  assert.deepEqual(result.tasks.map((row) => row.id), ["new-1", "b", "c"]);
  assert.equal(result.tasks[1].notes, "notes-b");
});

test("replacement by another duplicate title keeps the edited task's identity", () => {
  const { document } = documentFor([task("a", "first"), task("b", "second")]);
  const result = document.updateText("- [ ] second\n- [ ] second");
  assert.deepEqual(result.tasks.map((row) => row.id), ["a", "b"]);
});

test("reordering unique titles moves metadata, without generating new IDs", () => {
  const { document } = documentFor([task("a", "one"), task("b", "two"), task("c", "three")]);
  const result = document.updateText("- [ ] three\n- [ ] one\n- [ ] two");
  assert.deepEqual(result.tasks.map((row) => [row.id, row.notes]), [["c", "notes-c"], ["a", "notes-a"], ["b", "notes-b"]]);
});

test("explicit cut/paste reorder preserves duplicate identities by surviving ranges", () => {
  const { document } = documentFor([task("a", "same"), task("b", "same"), task("c", "last")]);
  const before = document.snapshot().text;
  const changes = [{ rangeOffset: 0, rangeLength: 11, text: "" }, { rangeOffset: before.length, rangeLength: 0, text: "\n- [ ] same" }];
  const result = document.updateText(applyChanges(before, changes), { changes });
  assert.deepEqual(result.tasks.map((row) => row.id), ["b", "c", "a"]);
});

test("paste adds defaults once and subsequent edits retain generated IDs and dates", () => {
  const { document, advance } = documentFor([task("a", "first")]);
  let result = document.updateText("- [ ] first\n\n- [ ] new\n- [x] checked");
  assert.deepEqual(result.tasks[1], { id: "new-1", title: "new", project: "work", priority: "normal", date: "2026-10-14",
    time: "", notes: "", created: initialTime, done: false, completedAt: null, reminderAt: null });
  assert.equal(result.tasks[2].completedAt, new Date(initialTime).toISOString());
  advance();
  result = document.updateText(result.text.replace("new", "renamed"));
  assert.equal(result.tasks[1].id, "new-1");
  assert.equal(result.tasks[1].created, initialTime);
  assert.equal(result.tasks[2].completedAt, new Date(initialTime).toISOString());
});

test("completion date changes only on checkbox transitions, including legacy null", () => {
  const completedAt = "2025-10-14T10:00:00Z";
  const { document, advance } = documentFor([task("a", "one", { done: true, completedAt }), task("b", "legacy", { done: true })]);
  let result = document.updateText("- [x] renamed\n- [x] legacy");
  assert.equal(result.tasks[0].completedAt, completedAt);
  assert.equal(result.tasks[1].completedAt, null);
  result = document.updateText("- [ ] renamed\n- [x] legacy");
  assert.equal(result.tasks[0].completedAt, null);
  advance();
  result = document.updateText("- [x] renamed\n- [x] legacy");
  assert.equal(result.tasks[0].completedAt, new Date(initialTime + 60000).toISOString());
});

test("invalid intermediate buffer retains the full last valid task snapshot", () => {
  const originals = [task("a", "one"), task("b", "two")];
  const { document } = documentFor(originals);
  const result = document.updateText("- [ ] edited\nthis is not a task");
  assert.equal(result.valid, false);
  assert.deepEqual(result.tasks, originals);
  const corrected = document.updateText("- [ ] edited\n- [ ] fixed");
  assert.deepEqual(corrected.tasks.map((row) => row.id), ["a", "b"]);
  assert.equal(corrected.tasks[1].notes, "notes-b");
});

test("restoring missing rows after an invalid whole-document edit preserves their metadata", () => {
  const originals = [task("a", "one"), task("b", "two"), task("c", "three")];
  const { document } = documentFor(originals);
  const invalid = document.updateText("unformatted");
  assert.deepEqual(invalid.tasks, originals);
  const restored = document.updateText("- [ ] three\n- [ ] one\n- [ ] two");
  assert.deepEqual(restored.tasks.map((row) => [row.id, row.notes]), [["c", "notes-c"], ["a", "notes-a"], ["b", "notes-b"]]);
  document.updateText("- [ ] three\n- [ ] one");
  const inserted = document.updateText("- [ ] three\n- [ ] one\n- [ ] two");
  // A later valid deletion really removed the row; ordinary retyping is new.
  assert.equal(inserted.tasks[2].id, "new-1");
});

test("legacy multiline titles block save without assigning the next task to their continuation", () => {
  const originals = [task("a", "one\ncontinuation"), task("b", "two")];
  const { document } = documentFor(originals);
  assert.equal(document.snapshot().valid, false);
  const corrected = document.updateText("- [ ] one continuation\n- [ ] two");
  assert.deepEqual(corrected.tasks.map((row) => row.id), ["a", "b"]);
  assert.equal(corrected.tasks[1].notes, "notes-b");
});

test("line merge keeps the first identity and undo restores both tasks and metadata", () => {
  const originals = [task("a", "one"), task("b", "two")];
  const { document } = documentFor(originals);
  const before = document.snapshot().text;
  const changes = [{ rangeOffset: before.indexOf("\n"), rangeLength: 1, text: "" }];
  // This is syntactically one checkbox title: a deliberate merge is one task.
  const merged = document.updateText(applyChanges(before, changes), { changes, versionId: 2 });
  assert.deepEqual(merged.tasks.map((row) => row.id), ["a"]);
  const restored = document.updateText(before, { isUndoing: true, versionId: 1 });
  assert.deepEqual(restored.tasks, originals);
});

test("undo/redo deletions restore IDs, metadata, and original completion dates", () => {
  const originals = [task("a", "one", { done: true, completedAt: "2025-01-01T00:00:00Z" }), task("b", "two")];
  const { document } = documentFor(originals);
  const before = document.snapshot().text;
  const removed = document.updateText("- [ ] two", { versionId: 2 });
  assert.deepEqual(removed.tasks.map((row) => row.id), ["b"]);
  assert.deepEqual(document.updateText(before, { isUndoing: true, versionId: 1 }).tasks, originals);
  assert.deepEqual(document.updateText(removed.text, { isRedoing: true, versionId: 2 }).tasks, removed.tasks);
});

test("undo and redo pasted new rows restore their generated identity and created time", () => {
  const { document, advance } = documentFor([]);
  const added = document.updateText("- [ ] pasted", { versionId: 2 });
  advance();
  assert.deepEqual(document.updateText("", { isUndoing: true, versionId: 1 }).tasks, []);
  assert.deepEqual(document.updateText(added.text, { isRedoing: true, versionId: 2 }).tasks, added.tasks);
});

test("undo completion after metadata refresh restores historical completion time", () => {
  const original = task("a", "one", { done: true, completedAt: "2025-01-01T00:00:00Z" });
  const { document, advance } = documentFor([original]);
  const before = document.snapshot().text;
  document.updateText("- [ ] one", { versionId: 2 });
  advance();
  const finished = document.updateText(before, { versionId: 3 });
  document.rebase(finished.tasks.map((row) => ({ ...row, notes: "updated" })));
  const undo = document.updateText(before, { isUndoing: true, versionId: 1 });
  assert.equal(undo.tasks[0].completedAt, original.completedAt);
  assert.equal(undo.tasks[0].notes, "updated");
});

test("snapshots are detached from input and internal task state", () => {
  const originals = [task("a")];
  const { document } = documentFor(originals);
  originals[0].notes = "outside";
  const result = document.snapshot();
  result.tasks[0].notes = "caller";
  assert.equal(document.snapshot().tasks[0].notes, "notes-a");
  assert.equal(serializeTaskText([task("a", "title", { done: true })]), "- [x] title");
});

test("new rows without a default project are invalid and cannot delete existing tasks", () => {
  const document = createTaskTextDocument();
  document.reset([], { date: "" });
  const result = document.updateText("- [ ] new");
  assert.equal(result.valid, false);
  assert.equal(result.errors[0].code, "project");
  assert.deepEqual(result.tasks, []);
});

test("flush sends only edited scope IDs and baseline revision, then clears dirty", async (t) => {
  const { controller, saves, dirty } = controllerFor([task("a", "one"), task("b", "two")]);
  t.after(() => controller.dispose());
  const before = controller.state().text;
  const changes = [{ rangeOffset: 0, rangeLength: 10, text: "" },
    { rangeOffset: before.length, rangeLength: 0, text: "\n- [ ] added" }];
  controller.updateText(applyChanges(before, changes), { changes });
  assert.equal(controller.isDirty(), true);
  assert.equal(await controller.flush(), true);
  assert.deepEqual(saves[0].scopeIds, ["a", "b"]);
  assert.equal(saves[0].baseRevision, 7);
  assert.deepEqual(saves[0].tasks.map((row) => row.id), ["b", "new-1"]);
  assert.deepEqual(dirty, [true, false]);
  assert.equal(controller.isDirty(), false);
});

test("empty document deletes only its scoped tasks", async (t) => {
  const { controller, saves } = controllerFor([task("a"), task("b")]);
  t.after(() => controller.dispose());
  controller.updateText("\n\t\n");
  assert.equal(await controller.flush(), true);
  assert.deepEqual(saves[0], { tasks: [], scopeIds: ["a", "b"], baseRevision: 7 });
});

test("invalid line prevents all saves, even if other lines were edited/deleted", async (t) => {
  const { controller, saves } = controllerFor([task("a", "one"), task("b", "two")], { debounceMs: 15 });
  t.after(() => controller.dispose());
  controller.updateText("- [x] edited\ninvalid");
  assert.equal(await controller.flush(), false);
  await wait(35);
  assert.equal(saves.length, 0);
  assert.equal(controller.isDirty(), true);
  assert.deepEqual(controller.state().tasks.map((row) => row.id), ["a", "b"]);
});

test("false save retains buffer, IDs and dirty state, and explicit retry can succeed", async (t) => {
  let succeed = false;
  const payloads = [];
  const { controller } = controllerFor([], { onSave: async (payload) => { payloads.push(payload); return succeed; } });
  t.after(() => controller.dispose());
  controller.updateText("- [ ] new");
  assert.equal(await controller.flush(), false);
  assert.equal(controller.state().text, "- [ ] new");
  assert.equal(controller.state().failed, true);
  assert.equal(controller.isDirty(), true);
  succeed = true;
  assert.equal(await controller.flush(), true);
  assert.deepEqual(payloads[1], payloads[0]);
  assert.equal(controller.isDirty(), false);
});

test("save exception calls onError and keeps the same editable buffer", async (t) => {
  const failure = new Error("disk unavailable");
  const { controller, errors } = controllerFor([], { onSave: async () => { throw failure; } });
  t.after(() => controller.dispose());
  controller.updateText("- [ ] new");
  assert.equal(await controller.flush(), false);
  assert.deepEqual(errors, [failure]);
  assert.equal(controller.isDirty(), true);
});

test("external revisions conflict while dirty, even when scoped tasks are unchanged", async (t) => {
  const originals = [task("a", "one")];
  const { controller, saves } = controllerFor(originals);
  t.after(() => controller.dispose());
  controller.updateText("- [ ] local");
  assert.equal(controller.refresh(originals, { ...meta, revision: 8 }), false);
  assert.equal(controller.state().text, "- [ ] local");
  assert.equal(controller.state().revision, 7);
  assert.equal(controller.state().conflict, true);
  assert.equal(await controller.flush(), false);
  assert.equal(saves.length, 0);
});

test("same-revision render leaves dirty text and identity untouched", (t) => {
  const originals = [task("a", "one")];
  const { controller } = controllerFor(originals);
  t.after(() => controller.dispose());
  controller.updateText("- [ ] local");
  assert.equal(controller.refresh(originals, meta), true);
  assert.equal(controller.state().text, "- [ ] local");
  assert.equal(controller.state().conflict, false);
  assert.equal(controller.isDirty(), true);
});

test("own save echo refresh advances revision without resetting text or undo identity", async (t) => {
  let controller;
  ({ controller } = controllerFor([task("a", "one")], { onSave: async ({ tasks }) => {
    controller.refresh(tasks, { ...meta, revision: 8 });
    return true;
  } }));
  t.after(() => controller.dispose());
  controller.rememberVersion(1);
  controller.updateText("- [ ] own", { versionId: 2 });
  assert.equal(await controller.flush(), true);
  assert.equal(controller.state().revision, 8);
  assert.equal(controller.state().text, "- [ ] own");
  controller.updateText("- [ ] one", { isUndoing: true, versionId: 1 });
  assert.equal(controller.state().tasks[0].id, "a");
  assert.equal(controller.isDirty(), true);
});

test("nullable fields added by migration still acknowledge an own save echo", async (t) => {
  const legacy = task("a", "one");
  delete legacy.completedAt;
  delete legacy.reminderAt;
  let controller;
  ({ controller } = controllerFor([legacy], { onSave: async ({ tasks }) => {
    controller.refresh(tasks.map((row) => ({ ...row, completedAt: row.completedAt ?? null, reminderAt: row.reminderAt ?? null })),
      { ...meta, revision: 8 });
    return true;
  } }));
  t.after(() => controller.dispose());
  controller.updateText("- [ ] edited");
  assert.equal(await controller.flush(), true);
  assert.equal(controller.state().revision, 8);
  assert.equal(controller.state().conflict, false);
  assert.equal(controller.isDirty(), false);
});

test("delayed own echo is consumed once; a later external revision must conflict", async (t) => {
  const { controller, saves } = controllerFor([task("a", "one")]);
  t.after(() => controller.dispose());
  controller.updateText("- [ ] own");
  assert.equal(await controller.flush(), true);
  controller.updateText("- [ ] next local");
  assert.equal(controller.refresh(saves[0].tasks, { ...meta, revision: 8 }), true);
  assert.equal(controller.state().text, "- [ ] next local");
  assert.equal(controller.refresh(saves[0].tasks, { ...meta, revision: 9 }), false);
  assert.equal(controller.state().conflict, true);
});

test("async save serially drains new edits, with refreshed base revision and scope", async (t) => {
  let resolveFirst, controller;
  const payloads = [];
  ({ controller } = controllerFor([], { onSave: async (payload) => {
    payloads.push(payload);
    if (payloads.length === 1) await new Promise((resolve) => { resolveFirst = resolve; });
    controller.refresh(payload.tasks, { ...meta, revision: 7 + payloads.length });
    return true;
  } }));
  t.after(() => controller.dispose());
  controller.updateText("- [ ] first");
  const saving = controller.flush();
  assert.equal(controller.flush(), saving);
  await Promise.resolve();
  controller.updateText("- [ ] edited\n- [ ] second");
  resolveFirst();
  assert.equal(await saving, true);
  assert.equal(payloads.length, 2);
  assert.equal(payloads[1].baseRevision, 8);
  assert.deepEqual(payloads[1].scopeIds, ["new-1"]);
  assert.deepEqual(payloads[1].tasks.map((row) => row.id), ["new-1", "new-2"]);
  assert.equal(controller.state().revision, 9);
  assert.equal(controller.isDirty(), false);
});

test("external update during async save preserves new buffer and prevents follow-on save", async (t) => {
  let resolveSave;
  const { controller } = controllerFor([task("a", "one")], {
    onSave: async () => new Promise((resolve) => { resolveSave = resolve; }),
  });
  t.after(() => controller.dispose());
  controller.updateText("- [ ] local");
  const saving = controller.flush();
  await Promise.resolve();
  controller.refresh([task("a", "external")], { ...meta, revision: 8 });
  resolveSave(true);
  assert.equal(await saving, false);
  assert.equal(controller.isDirty(), true);
  assert.equal(controller.state().text, "- [ ] local");
  assert.equal(controller.state().conflict, true);
});

test("another revision after own echo conflicts even while the save callback is pending", async (t) => {
  let resolveSave, firstPayload;
  const { controller } = controllerFor([task("a", "one")], { onSave: async (payload) => {
    firstPayload = payload;
    return new Promise((resolve) => { resolveSave = resolve; });
  } });
  t.after(() => controller.dispose());
  controller.updateText("- [ ] own");
  const saving = controller.flush();
  await Promise.resolve();
  assert.equal(controller.refresh(firstPayload.tasks, { ...meta, revision: 8 }), true);
  assert.equal(controller.refresh(firstPayload.tasks, { ...meta, revision: 9 }), false);
  resolveSave(true);
  assert.equal(await saving, false);
  assert.equal(controller.state().text, "- [ ] own");
  assert.equal(controller.isDirty(), true);
});

test("a buffer becoming invalid during save makes the final flush fail and preserves tasks", async (t) => {
  let resolveSave;
  const { controller } = controllerFor([task("a", "one"), task("b", "two")], {
    onSave: async () => new Promise((resolve) => { resolveSave = resolve; }),
  });
  t.after(() => controller.dispose());
  controller.updateText("- [ ] changed\n- [ ] two");
  const saving = controller.flush();
  await Promise.resolve();
  controller.updateText("invalid");
  resolveSave(true);
  assert.equal(await saving, false);
  assert.equal(controller.state().text, "invalid");
  assert.deepEqual(controller.state().tasks.map((row) => row.id), ["a", "b"]);
  assert.equal(controller.isDirty(), true);
});

test("clean refresh adopts external tasks; explicit reset clears conflicts/discarded text", (t) => {
  const { controller } = controllerFor([task("a", "one")]);
  t.after(() => controller.dispose());
  assert.equal(controller.refresh([task("a", "external")], { ...meta, revision: 8 }), true);
  assert.equal(controller.state().text, "- [ ] external");
  controller.updateText("invalid");
  controller.refresh([], { ...meta, revision: 9 });
  assert.equal(controller.state().conflict, true);
  controller.reset([], { ...meta, revision: 9 });
  assert.equal(controller.isDirty(), false);
  assert.equal(controller.state().conflict, false);
});

test("reset while save is pending cannot replace the new scope with stale results", async (t) => {
  let resolveSave;
  const { controller } = controllerFor([task("a")], { onSave: async () => new Promise((resolve) => { resolveSave = resolve; }) });
  t.after(() => controller.dispose());
  controller.updateText("- [ ] changed");
  const saving = controller.flush();
  await Promise.resolve();
  controller.reset([task("b")], { ...meta, revision: 20 });
  resolveSave(true);
  assert.equal(await saving, false);
  assert.equal(controller.state().text, "- [ ] b");
  assert.equal(controller.state().revision, 20);
  assert.equal(controller.isDirty(), false);
});

test("readOnly cancels autosave and refuses dirty flush until writable again", async (t) => {
  const { controller, saves } = controllerFor([], { debounceMs: 15 });
  t.after(() => controller.dispose());
  controller.updateText("- [ ] new");
  controller.setReadOnly(true);
  assert.equal(controller.updateText("- [ ] forbidden"), false);
  await wait(35);
  assert.equal(saves.length, 0);
  assert.equal(await controller.flush(), false);
  controller.setReadOnly(false);
  assert.equal(await controller.flush(), true);
});

test("default debounce is approximately 700ms and coalesces typing", async (t) => {
  const calls = [];
  const controller = createTaskTextController({ onSave: async (payload) => { calls.push(payload); return true; } });
  t.after(() => controller.dispose());
  controller.reset([], meta);
  controller.updateText("- [ ] n");
  await wait(50);
  controller.updateText("- [ ] new");
  await wait(100);
  assert.equal(calls.length, 0);
  await wait(670);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tasks[0].title, "new");
  assert.equal(controller.isDirty(), false);
});

test("dispose cancels pending autosave and makes flush fail", async () => {
  const { controller, saves } = controllerFor([], { debounceMs: 15 });
  controller.updateText("- [ ] new");
  controller.dispose();
  await wait(35);
  assert.equal(saves.length, 0);
  assert.equal(await controller.flush(), false);
  assert.equal(controller.isDirty(), true);
});

test("view module is lazy and can be imported with Monaco absent", async () => {
  const module = await import("../src/text-view.js");
  assert.deepEqual(Object.keys(module), ["createTaskTextView"]);
  await assert.rejects(module.createTaskTextView(), /缺少文本编辑器容器/);
  await assert.rejects(module.createTaskTextView({ container: {} }), /onSave 必须是函数/);
});

test("one event renaming A to B and deleting B retains A's identity and metadata", async (t) => {
  const original = task("a", "first");
  const { controller, saves } = controllerFor([original, task("b", "second")]);
  t.after(() => controller.dispose());
  const before = controller.state().text;
  const changes = [
    { rangeOffset: 6, rangeLength: 5, text: "second" },
    { rangeOffset: before.indexOf("\n"), rangeLength: before.length - before.indexOf("\n"), text: "" },
  ];
  controller.updateText(applyChanges(before, changes), { changes });
  assert.equal(await controller.flush(), true);
  assert.deepEqual(saves[0].tasks, [{ ...original, title: "second" }]);
  assert.deepEqual(saves[0].scopeIds, ["a", "b"]);
});

test("simultaneously toggling duplicate checkboxes never swaps IDs or completion metadata", () => {
  const completedAt = "2025-01-01T00:00:00Z";
  const originals = [task("a", "same"), task("b", "same", { done: true, completedAt })];
  const { document } = documentFor(originals);
  const before = document.snapshot().text;
  const changes = [
    { rangeOffset: 3, rangeLength: 1, text: "x" },
    { rangeOffset: before.indexOf("\n") + 4, rangeLength: 1, text: " " },
  ];
  const result = document.updateText(applyChanges(before, changes), { changes, versionId: 2 });
  assert.deepEqual(result.tasks, [
    { ...originals[0], done: true, completedAt: new Date(initialTime).toISOString() },
    { ...originals[1], done: false, completedAt: null },
  ]);
  assert.deepEqual(document.updateText(before, { isUndoing: true, versionId: 1 }).tasks, originals);
  assert.deepEqual(document.updateText(result.text, { isRedoing: true, versionId: 2 }).tasks, result.tasks);
});

test("a merged surviving row cannot supply its identity to a newly inserted matching row", () => {
  const { document } = documentFor([task("a", "one"), task("b", "two")]);
  const before = document.snapshot().text;
  const changes = [
    { rangeOffset: before.indexOf("\n"), rangeLength: 1, text: "" },
    { rangeOffset: before.length, rangeLength: 0, text: "\n- [ ] two" },
  ];
  const result = document.updateText(applyChanges(before, changes), { changes });
  assert.deepEqual(result.tasks.map((row) => row.id), ["a", "new-1"]);
  assert.equal(result.tasks[1].notes, "");
});

test("today-to-all scope refresh cannot undo an old buffer and submit a deletion of B", async (t) => {
  const originals = [task("a", "one"), task("b", "two")];
  const { controller, saves } = controllerFor([originals[0]]);
  t.after(() => controller.dispose());
  controller.reset([originals[0]], { ...meta, scopeId: "today" });
  controller.rememberVersion(1);
  const before = controller.state();
  assert.equal(controller.refresh(originals, { ...meta, scopeId: "all" }), true);
  assert.equal(controller.state().scopeId, "all");
  assert.deepEqual(controller.state().scopeIds, ["a", "b"]);
  assert.ok(controller.state().historyEpoch > before.historyEpoch);
  assert.equal(controller.updateText(before.text, { isUndoing: true, versionId: 1 }), false);
  assert.deepEqual(controller.state().tasks, originals);
  assert.equal(await controller.flush(), true);
  assert.equal(saves.length, 0);
});

test("scope identity changes clear history even with identical text, project, date and revision", (t) => {
  const originals = [task("a", "one")];
  const { controller } = controllerFor(originals);
  t.after(() => controller.dispose());
  controller.reset(originals, { ...meta, scopeId: "completed" });
  controller.rememberVersion(1);
  const before = controller.state();
  assert.equal(controller.refresh(originals, { ...meta, scopeId: "all" }), true);
  assert.equal(controller.state().text, before.text);
  assert.equal(controller.state().scopeId, "all");
  assert.ok(controller.state().historyEpoch > before.historyEpoch);
  const epoch = controller.state().historyEpoch;
  assert.equal(controller.refresh(originals, { revision: 7 }), true);
  assert.equal(controller.state().historyEpoch, epoch);
});

test("external revisions and membership changes invalidate history while preserving dirty text on conflict", (t) => {
  const original = task("a", "one");
  const { controller } = controllerFor([original]);
  t.after(() => controller.dispose());
  controller.rememberVersion(1);
  let epoch = controller.state().historyEpoch;
  assert.equal(controller.refresh([original], { ...meta, revision: 8 }), true);
  assert.ok(controller.state().historyEpoch > epoch);
  epoch = controller.state().historyEpoch;
  assert.equal(controller.refresh([original, task("b", "two")], { ...meta, revision: 8 }), true);
  assert.ok(controller.state().historyEpoch > epoch);
  controller.updateText("- [ ] local\n- [ ] two", { versionId: 2 });
  const before = controller.state();
  assert.equal(controller.refresh([original], { ...meta, revision: 9, scopeId: "other" }), false);
  assert.equal(controller.state().text, before.text);
  assert.deepEqual(controller.state().tasks, before.tasks);
  assert.ok(controller.state().historyEpoch > before.historyEpoch);
  assert.equal(controller.state().conflict, true);
});

test("explicit full-scope acknowledgement saves an unchecked task retained in a completed buffer", async (t) => {
  const original = task("a", "one", { done: true, completedAt: "2025-01-01T00:00:00Z" });
  let displayTasks, controller;
  const payloads = [];
  ({ controller } = controllerFor([original], { onSave: async (payload) => {
    payloads.push(payload);
    const tasks = payload.tasks.map((row) => ({ ...row, notes: "saved metadata", reminderAt: null }));
    displayTasks = tasks.filter((row) => row.done);
    return { success: true, revision: 8, tasks };
  } }));
  t.after(() => controller.dispose());
  controller.reset([original], { ...meta, scopeId: "completed" });
  controller.rememberVersion(1);
  controller.updateText("- [ ] one", { versionId: 2 });
  const epoch = controller.state().historyEpoch;
  assert.equal(await controller.flush(), true);
  assert.deepEqual(displayTasks, []);
  assert.equal(controller.state().text, "- [ ] one");
  assert.equal(controller.state().revision, 8);
  assert.equal(controller.state().scopeId, "completed");
  assert.deepEqual(controller.state().scopeIds, ["a"]);
  assert.equal(controller.state().tasks[0].notes, "saved metadata");
  assert.equal(controller.state().tasks[0].reminderAt, null);
  assert.equal(controller.isDirty(), false);
  assert.equal(controller.state().historyEpoch, epoch);
  controller.updateText("- [x] one", { isUndoing: true, versionId: 1 });
  assert.equal(controller.state().tasks[0].id, "a");
  assert.equal(controller.state().tasks[0].notes, "saved metadata");
  assert.equal(controller.state().tasks[0].completedAt, original.completedAt);
  assert.equal(await controller.flush(), true);
  assert.equal(payloads[1].baseRevision, 8);
  assert.deepEqual(payloads[1].scopeIds, ["a"]);
  controller.reset(displayTasks, { ...meta, revision: 8, scopeId: "all" });
  assert.ok(controller.state().historyEpoch > epoch);
});

test("explicit acknowledgements drain asynchronous edits using full saved IDs, revision and metadata", async (t) => {
  let resolveFirst;
  const payloads = [];
  const { controller } = controllerFor([], { onSave: async (payload) => {
    payloads.push(payload);
    if (payloads.length === 1) await new Promise((resolve) => { resolveFirst = resolve; });
    return { success: true, revision: 7 + payloads.length,
      tasks: payload.tasks.map((row) => ({ ...row, notes: "acknowledged" })) };
  } });
  t.after(() => controller.dispose());
  controller.updateText("- [x] first", { versionId: 1 });
  const saving = controller.flush();
  await Promise.resolve();
  controller.updateText("- [ ] edited\n- [ ] second", { versionId: 2 });
  resolveFirst();
  assert.equal(await saving, true);
  assert.equal(payloads.length, 2);
  assert.equal(payloads[1].baseRevision, 8);
  assert.deepEqual(payloads[1].scopeIds, ["new-1"]);
  assert.equal(payloads[1].tasks[0].notes, "acknowledged");
  assert.equal(controller.state().revision, 9);
  assert.deepEqual(controller.state().scopeIds, ["new-1", "new-2"]);
  assert.equal(controller.state().tasks[0].title, "edited");
  assert.equal(controller.state().tasks[0].done, false);
  assert.equal(controller.state().tasks[0].completedAt, null);
  assert.equal(controller.isDirty(), false);
});

test("incomplete or mismatched acknowledgements fail without advancing baseline authority", async (t) => {
  for (const result of [
    { success: false, revision: 8, tasks: [] },
    { success: true, tasks: [] },
    { success: true, revision: 8, tasks: [] },
    { success: true, revision: 8, tasks: [task("b", "edited")] },
  ]) {
    const { controller } = controllerFor([task("a", "one")], { onSave: async () => result });
    t.after(() => controller.dispose());
    controller.updateText("- [ ] edited");
    assert.equal(await controller.flush(), false);
    assert.equal(controller.state().revision, 7);
    assert.deepEqual(controller.state().scopeIds, ["a"]);
    assert.equal(controller.state().text, "- [ ] edited");
    assert.equal(controller.state().failed, true);
  }
});

test("an explicit acknowledgement does not authorize a later matching external revision as an echo", async (t) => {
  let saved;
  const { controller } = controllerFor([task("a", "one")], { onSave: async ({ tasks }) => {
    saved = tasks;
    return { success: true, revision: 8, tasks };
  } });
  t.after(() => controller.dispose());
  controller.updateText("- [ ] saved");
  assert.equal(await controller.flush(), true);
  controller.updateText("- [ ] local");
  assert.equal(controller.refresh(saved, { ...meta, revision: 9 }), false);
  assert.equal(controller.state().revision, 8);
  assert.equal(controller.state().conflict, true);
});

test("history count budget clears unsafe undo snapshots without changing current buffer or tasks", () => {
  const document = createTaskTextDocument({ historyLimits: { count: 2 } });
  const original = task("a", "one");
  document.reset([original], { ...meta, versionId: 1 });
  document.updateText("- [ ] two", { versionId: 2 });
  const epoch = document.snapshot().historyEpoch;
  const current = document.updateText("- [ ] three", { versionId: 3 });
  assert.ok(current.historyEpoch > epoch);
  assert.equal(current.history.count, 1);
  assert.ok(current.history.bytes <= TASK_TEXT_HISTORY_LIMITS.bytes);
  assert.deepEqual(current.tasks, [{ ...original, title: "three" }]);
  assert.deepEqual(document.updateText("- [ ] one", { isUndoing: true, versionId: 1 }).tasks, current.tasks);
  assert.equal(document.snapshot().text, current.text);
  for (let i = 0; i < 200; i++) document.rememberVersion(1000 + i);
  assert.equal(document.snapshot().history.count, 1);
});

test("history byte budget includes metadata, bounds oversized frames, and does not repeatedly reset on renders", () => {
  const original = task("a", "one", { notes: "界".repeat(1000) });
  const probe = createTaskTextDocument();
  const bytes = probe.reset([original], meta).history.bytes;
  const document = createTaskTextDocument({ historyLimits: { count: 100, bytes: bytes + 10 } });
  document.reset([original], { ...meta, versionId: 1 });
  const epoch = document.snapshot().historyEpoch;
  const current = document.updateText("- [ ] two", { versionId: 2 });
  assert.ok(current.historyEpoch > epoch);
  assert.equal(current.history.count, 1);
  assert.ok(current.history.bytes <= bytes + 10);
  const tiny = createTaskTextDocument({ historyLimits: { bytes: 1 } });
  const large = tiny.reset([original], meta);
  assert.deepEqual(large.history, { count: 0, bytes: 0 });
  for (let i = 0; i < 200; i++) tiny.rememberVersion(i);
  assert.equal(tiny.snapshot().historyEpoch, large.historyEpoch);
  assert.deepEqual(tiny.snapshot().tasks, [original]);
});

test("own metadata acknowledgement that exhausts history bytes invalidates undo without losing the saved buffer", async (t) => {
  const { controller } = controllerFor([task("a", "one")], {
    historyLimits: { bytes: 5000 },
    onSave: async ({ tasks }) => ({ success: true, revision: 8,
      tasks: tasks.map((row) => ({ ...row, notes: "large metadata ".repeat(1000) })) }),
  });
  t.after(() => controller.dispose());
  controller.rememberVersion(1);
  controller.updateText("- [ ] saved", { versionId: 2 });
  const epoch = controller.state().historyEpoch;
  assert.equal(await controller.flush(), true);
  assert.ok(controller.state().historyEpoch > epoch);
  assert.deepEqual(controller.state().history, { count: 0, bytes: 0 });
  assert.equal(controller.state().text, "- [ ] saved");
  assert.equal(controller.state().tasks[0].notes, "large metadata ".repeat(1000));
  assert.equal(controller.state().revision, 8);
  assert.equal(controller.isDirty(), false);
});
