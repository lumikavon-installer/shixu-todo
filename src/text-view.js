import { createTaskTextController, repairTaskText } from "./task-text.js";

let editorModules;
function loadEditor() {
  // Vite bundles the ESM editor, Markdown tokenizer and worker locally. See:
  // https://github.com/microsoft/monaco-editor/blob/main/docs/integrate-esm.md
  if (!editorModules) editorModules = (async () => {
    const [{ default: EditorWorker }, monaco] = await Promise.all([
      import("monaco-editor/esm/vs/editor/editor.worker.js?worker"),
      import("monaco-editor/esm/vs/editor/editor.api.js"),
    ]);
    globalThis.MonacoEnvironment = { ...globalThis.MonacoEnvironment, getWorker: () => new EditorWorker() };
    const markdown = await import("monaco-editor/esm/vs/languages/definitions/markdown/markdown.js");
    if (!monaco.languages.getLanguages().some(language => language.id === "markdown")) monaco.languages.register({ id: "markdown" });
    monaco.languages.setLanguageConfiguration("markdown", markdown.conf);
    monaco.languages.setMonarchTokensProvider("markdown", markdown.language);
    monaco.editor.defineTheme("shixu-paper", { base: "vs", inherit: true, rules: [], colors: {
      "editor.background": "#fffdf9", "editor.foreground": "#2e3d3a", "editorLineNumber.foreground": "#9baca3",
      "editorLineNumber.activeForeground": "#3d7f75", "editor.selectionBackground": "#dcebe4",
      "editor.lineHighlightBackground": "#edf3e9", "editorGutter.background": "#fffdf9",
    } });
    return monaco;
  })().catch((error) => { editorModules = undefined; throw error; });
  return editorModules;
}

/** Async public contract; importing this file does not load Monaco until creation. */
export async function createTaskTextView({ container, statusElement, onSave, onDirty, onError, historyLimits } = {}) {
  if (!container) throw new TypeError("缺少文本编辑器容器。");
  if (typeof onSave !== "function") throw new TypeError("onSave 必须是函数。");
  let monaco;
  try { monaco = await loadEditor(); }
  catch (error) { onError?.(error); throw error; }
  const model = monaco.editor.createModel("", "markdown");
  model.setEOL(monaco.editor.EndOfLineSequence.LF);
  const editor = monaco.editor.create(container, {
    model, theme: "shixu-paper", automaticLayout: true, minimap: { enabled: false }, lineNumbers: "on", glyphMargin: true, wordWrap: "on",
    scrollBeyondLastLine: false, fontSize: 14, tabSize: 2, insertSpaces: true,
    contextmenu: false,
    renderWhitespace: "selection", ariaLabel: "待办文本编辑器", padding: { top: 12, bottom: 12 },
  });
  let suppressChange = false, disposed = false, syncedHistoryEpoch = -1;
  const checkboxDecorations = editor.createDecorationsCollection();
  function renderCheckboxes() {
    const decorations = [];
    for (let line = 1; line <= model.getLineCount(); line++) {
      const match = /^- \[([ x])\] /.exec(model.getLineContent(line));
      if (match) decorations.push({ range: new monaco.Range(line, 1, line, 1), options: {
        glyphMarginClassName: match[1] === "x" ? "task-text-checkbox checked" : "task-text-checkbox",
        glyphMarginHoverMessage: { value: match[1] === "x" ? "恢复任务" : "完成任务" },
      } });
    }
    checkboxDecorations.set(decorations);
  }
  const markerOwner = "shixu-task-text";
  function renderStatus(state) {
    if (disposed) return;
    monaco.editor.setModelMarkers(model, markerOwner, state.errors.map((error) => ({
      startLineNumber: error.line, endLineNumber: error.line,
      startColumn: error.startColumn, endColumn: error.endColumn,
      severity: monaco.MarkerSeverity.Error, message: error.message, code: error.code,
    })));
    if (!statusElement) return;
    let kind = "saved", message = "已同步";
    if (state.conflict) { kind = "conflict"; message = "任务已在外部更新，当前文本已保留。请处理冲突后重试。"; }
    else if (!state.valid) { kind = "invalid"; message = `有 ${state.errors.length} 处格式错误，自动同步已暂停。`; }
    else if (state.failed) { kind = "failed"; message = "保存未成功，当前文本已保留。可重试保存。"; }
    else if (state.saving) { kind = "saving"; message = "正在同步…"; }
    else if (state.readOnly) { kind = "readonly"; message = state.dirty ? "只读，仍有未保存文本" : "只读"; }
    else if (state.dirty) { kind = "dirty"; message = "有未保存修改"; }
    statusElement.textContent = message;
    statusElement.dataset.state = kind;
    statusElement.setAttribute("role", "status");
    statusElement.setAttribute("aria-live", "polite");
  }
  const controller = createTaskTextController({ onSave, onDirty, onError, historyLimits, onState: (state) => {
    syncModel();
    renderStatus(state);
  } });
  // The minimal editor API need not include contributed undo keybindings.
  // Use the model's public undo stack without loading editor.all or other languages.
  const historyActions = [
    editor.addAction({ id: "shixu-task-text.undo", label: "撤销", precondition: "editorTextFocus && !editorReadonly",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyZ],
      run: () => { if (!disposed && !controller.state().readOnly) return model.undo(); } }),
    editor.addAction({ id: "shixu-task-text.redo", label: "重做", precondition: "editorTextFocus && !editorReadonly",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyZ,
        monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyY],
      run: () => { if (!disposed && !controller.state().readOnly) return model.redo(); } }),
  ];
  const changeListener = model.onDidChangeContent((event) => {
    if (suppressChange || disposed) return;
    controller.updateText(model.getValue(), { changes: event.changes, isUndoing: event.isUndoing,
      isRedoing: event.isRedoing, versionId: model.getAlternativeVersionId() });
    renderCheckboxes();
  });
  const checkboxListener = editor.onMouseDown(event => {
    if (controller.state().readOnly || event.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN || !event.target.position) return;
    const line = event.target.position.lineNumber, text = model.getLineContent(line);
    const match = /^- \[([ x])\] /.exec(text); if (!match) return;
    editor.pushUndoStop();
    editor.executeEdits("task-checkbox", [{ range: new monaco.Range(line, 4, line, 5), text: match[1] === "x" ? " " : "x" }]);
    editor.pushUndoStop();
  });
  function syncModel() {
    const { text, historyEpoch } = controller.state();
    if (syncedHistoryEpoch !== historyEpoch || model.getValue() !== text) {
      const viewState = editor.saveViewState();
      suppressChange = true;
      try {
        // Only explicit resets, external changes or exhausted identity history
        // reach this boundary, including identical-text scope changes. Routine
        // renders and own save acknowledgements leave Monaco undo untouched.
        model.setValue(text);
        syncedHistoryEpoch = historyEpoch;
        if (viewState) editor.restoreViewState(viewState);
      } finally { suppressChange = false; }
    }
    controller.rememberVersion(model.getAlternativeVersionId());
    renderCheckboxes();
  }
  function reset(tasks, meta) {
    if (disposed) return false;
    const result = controller.reset(tasks, meta);
    syncModel();
    renderStatus(controller.state());
    return result;
  }
  function refresh(tasks, meta) {
    if (disposed) return false;
    const result = controller.refresh(tasks, meta);
    if (result) syncModel();
    renderStatus(controller.state());
    return result;
  }
  function repair() {
    if (disposed || controller.state().readOnly) return false;
    const current = model.getValue(), repaired = repairTaskText(current);
    if (current === repaired) return controller.state().valid;
    const before = current.split("\n"), after = repaired.split("\n");
    const edits = [];
    before.forEach((line, index) => {
      if (line !== after[index]) edits.push({ range: new monaco.Range(index + 1, 1, index + 1, line.length + 1), text: after[index] });
    });
    // One undoable, multi-change transaction; never setValue or delete unknown rows.
    editor.pushUndoStop();
    editor.executeEdits("task-format-repair", edits);
    editor.pushUndoStop();
    return controller.state().valid;
  }
  function setReadOnly(value) {
    if (disposed) return;
    editor.updateOptions({ readOnly: !!value });
    controller.setReadOnly(value);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    controller.dispose();
    changeListener.dispose();
    checkboxListener.dispose(); checkboxDecorations.clear();
    historyActions.forEach((action) => action.dispose());
    monaco.editor.setModelMarkers(model, markerOwner, []);
    editor.dispose();
    model.dispose();
  }
  controller.reset([], {});
  controller.rememberVersion(model.getAlternativeVersionId());
  return { reset, refresh, flush: controller.flush, isDirty: controller.isDirty, setReadOnly, repair, dispose };
}
