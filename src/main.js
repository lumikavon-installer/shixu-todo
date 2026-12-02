import {
  STORAGE_KEY,
  BACKUP_KEY,
  MAX_BYTES,
  dateKey,
  parseDate,
  todayKey,
  offsetDate,
  uid,
  weekday,
  validDate,
  validLocalDateTime,
  normalizeState,
  parseState,
  makeEmpty,
  makeSeed,
  ensureDefaultProject,
  getDefaultProjectId,
  clone,
} from "./model.js";
import { Persistence, DEFAULT_SETTINGS, downloadJSON } from "./storage.js";
import { installConfigSync } from "./config-sync.js";
import { completionStats, calendarCompletionStats } from "./statistics.js";
import { prepareAiActions, aiContext } from "./ai-actions.js";
import { createAiCompanion } from "./ai-companion.js";
import { createChatFeedback } from "./chat-feedback.js";
import { installCalendarMenu } from "./calendar-menu.js";
import { isSidebarView, readLastNavigation, rememberNavigation } from "./navigation-state.js";
const ICONS = {
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
  calendar:
    '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 11h18M8 15h2m4 0h2"/>',
  layers:
    '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8m-8 5h8"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  complete: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  edit: '<path d="m15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15l-1 6Z"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  down: '<path d="m5 9 7 7 7-7"/>',
  left: '<path d="m15 5-7 7 7 7"/>',
  flag: '<path d="M5 21V4m0 0c4-4 9 4 14 0v10c-5 4-10-4-14 0"/>',
  more: '<circle cx="5" cy="12" r=".7"/><circle cx="12" cy="12" r=".7"/><circle cx="19" cy="12" r=".7"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  home: '<path d="m3 10 9-7 9 7v10H3V10Z"/><path d="M9 20v-7h6v7"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  keyboard:
    '<rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M7 15h10"/>',
  sort: '<path d="M8 4v16m-4-4 4 4 4-4M14 5h7m-7 5h5m-5 5h3"/>',
  leaf: '<path d="M19 4c-8-1-15 3-15 9a7 7 0 0 0 7 7c6 0 10-7 8-16ZM4 20 15 9"/>',
  winMin: '<path d="M5 12h14"/>',
  winMax: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  winRestore: '<path d="M9 5h10v10M5 9v10h10"/>',
  winClose: '<path d="m6 6 12 12M6 18 18 6"/>',
};
const $ = (id) => document.getElementById(id),
  icon = (name, cls = "") =>
    `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ICONS.layers}</svg>`,
  esc = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );

const persistence = new Persistence();
const refreshConfigSync = installConfigSync(persistence);
let state = makeEmpty(),
  settings = { ...DEFAULT_SETTINGS },
  runtime = { warnings: [], trayAvailable: false, shortcutRegistered: false },
  view = "all",
  selectedDate = todayKey(),
  priorityFilter = "all",
  sortBy = "smart",
  showCompleted = false,
  editId = null,
  projectEditId = null,
  calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1),
  toastTimer,
  undoAction = null;
let ready = false,
  busy = false,
  saving = false,
  persistenceOK = true,
  readProblem = false,
  revision = 0,
  lastSave = Promise.resolve(),
  loadError = "",
  taskSnapshot = "",
  projectSnapshot = "",
  settingsSnapshot = "",
  confirmResolver = null;
let taskViewMode = "list", textEditor = null, textLoading = null, textSaving = false;
let scheduleEditId = null, scheduleSnapshot = "", scheduleRevision = 0;
let aiConfigSnapshot = "", aiConfig = null, aiPending = false, aiProposal = null;
let aiCompanion = null, aiConfigLoading = false, aiConfigSaving = false;
let aiFormLoaded = false, settingsGeneration = 0, aiConfigReadSequence = 0;
let aiConfigTesting = false, aiTestSequence = 0, soundPreviewing = false;
let navigationWarningShown = false;
const chatHistory = [];
const chatFeedback = createChatFeedback({ messages: $("chatMessages"), surface: $("chatSurface"), status: $("chatStatus") });
const projectFor = (t) =>
    state.projects.find((p) => p.id === t.project) || {
      name: "未分类",
      color: "gray",
    },
  isOverdue = (t) => !!t.date && t.date < todayKey() && !t.done;
function scopeTasks() {
  if (view === "today")
    return state.tasks.filter((t) => t.date && t.date <= todayKey());
  if (view === "upcoming")
    return state.tasks.filter((t) => t.date > todayKey());
  if (view === "completed") return state.tasks.filter((t) => t.done);
  if (view === "date")
    return state.tasks.filter((t) => t.date === selectedDate);
  if (view.startsWith("project:"))
    return state.tasks.filter((t) => t.project === view.slice(8));
  return state.tasks;
}
function sorted(tasks) {
  const rank = { high: 0, normal: 1, low: 2 };
  return [...tasks].sort((a, b) =>
    sortBy === "title"
      ? a.title.localeCompare(b.title, "zh-CN")
      : sortBy === "created"
        ? b.created - a.created
        : sortBy === "date"
          ? (a.date || "9999").localeCompare(b.date || "9999") ||
            a.time.localeCompare(b.time)
          : rank[a.priority] - rank[b.priority] ||
            (a.date || "9999").localeCompare(b.date || "9999") ||
            a.time.localeCompare(b.time),
  );
}
function dateLabel(date) {
  if (!date) return "未设日期";
  if (date === todayKey()) return "今天";
  if (date === offsetDate(1)) return "明天";
  if (date === offsetDate(-1)) return "昨天";
  const d = parseDate(date);
  return `${d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + "年" : ""}${d.getMonth() + 1}月${d.getDate()}日`;
}
function getViewInfo() {
  if (view === "schedule") return { title: "日程管理", sub: "给重要的事情，留出刚刚好的时间。", icon: "calendar" };
  if (view === "statistics") return { title: "完成统计", sub: "看见每一步积累，也照顾自己的节奏。", icon: "complete" };
  if (view === "chat") return { title: "AI 助手", sub: "聊一聊，就把接下来的日子理顺。", icon: "layers" };
  if (view === "today")
    return {
      title: "今日待办",
      sub: "不必一次做完所有事，先从一件开始。",
      icon: "sun",
    };
  if (view === "upcoming")
    return {
      title: "近期安排",
      sub: "让接下来的日子，多一点从容。",
      icon: "calendar",
    };
  if (view === "all")
    return {
      title: "所有任务",
      sub: "把脑海里的事，安放在清单里。",
      icon: "layers",
    };
  if (view === "completed")
    return {
      title: "已完成",
      sub: "每一个小小的完成，都值得被看见。",
      icon: "complete",
    };
  if (view === "date")
    return {
      title: dateLabel(selectedDate),
      sub: "为这一天，留下一份刚刚好的计划。",
      icon: "calendar",
    };
  const p = state.projects.find((p) => p.id === view.slice(8));
  return {
    title: p?.name || "我的清单",
    sub: "有方向的小事，慢慢积累成想要的生活。",
    icon: "layers",
  };
}
function renderNav() {
  const counts = {
    today: state.tasks.filter((t) => !t.done && t.date && t.date <= todayKey())
      .length,
    upcoming: state.tasks.filter((t) => !t.done && t.date > todayKey()).length,
    all: state.tasks.filter((t) => !t.done).length,
    completed: state.tasks.filter((t) => t.done).length,
    schedule: (state.schedules || []).filter(s => !s.done).length,
    statistics: "", chat: "",
  };
  $("mainNav").innerHTML = [
    ["today", "今日待办", "sun"],
    ["upcoming", "近期安排", "calendar"],
    ["all", "所有任务", "layers"],
    ["completed", "已完成", "complete"],
    ["schedule", "日程管理", "calendar"],
    ["statistics", "完成统计", "layers"],
  ]
    .map(
      ([id, name, symbol]) =>
        `<button class="nav-item ${view === id ? "active" : ""}" data-view="${id}" data-od-id="nav-${id}" ${view === id ? 'aria-current="page"' : ""}>${icon(symbol)}<span>${name}</span><span class="nav-count">${counts[id]}</span></button>`,
    )
    .join("");
  $("projectNav").innerHTML = state.projects
    .map(
      (p) =>
        `<div class="project-row"><button class="nav-item ${view === "project:" + p.id ? "active" : ""}" data-view="project:${esc(p.id)}" data-od-id="project-${esc(p.id)}" ${view === "project:" + p.id ? 'aria-current="page"' : ""}><i class="project-dot ${p.color}"></i><span style="overflow-wrap:anywhere;min-width:0">${esc(p.name)}</span><span class="nav-count">${state.tasks.filter((t) => t.project === p.id && !t.done).length}</span></button><button ${p.id === getDefaultProjectId(state) ? "hidden" : ""} class="icon-btn project-edit" data-project-edit="${esc(p.id)}" aria-label="编辑清单：${esc(p.name)}" title="编辑清单">${icon("more")}</button></div>`,
    )
    .join("");
}
function taskHTML(t) {
  const p = projectFor(t);
  return `<article class="task-row ${t.done ? "completed" : ""}" data-od-id="task-${esc(t.id)}"><button class="task-check ${t.priority}" data-toggle="${esc(t.id)}" aria-label="${t.done ? "恢复任务：" : "完成任务："}${esc(t.title)}" aria-pressed="${t.done}"><span class="check-circle">${t.done ? icon("check") : ""}</span></button><button class="task-content" data-edit="${esc(t.id)}" aria-label="编辑任务：${esc(t.title)}"><span class="task-title">${esc(t.title)}</span><span class="task-meta"><span class="task-project"><i class="project-dot ${p.color}"></i>${esc(p.name)}</span>${t.date ? `<span class="meta-separator"></span><span class="task-date ${isOverdue(t) ? "overdue" : ""}">${icon("calendar")}${esc(dateLabel(t.date))}${t.time ? " · " + esc(t.time) : ""}${isOverdue(t) ? " · 已逾期" : ""}</span>` : ""}${t.done ? "<span>已完成</span>" : ""}</span></button>${!t.done && t.priority !== "normal" ? `<span class="priority-flag ${t.priority}" role="img" aria-label="${t.priority === "high" ? "高" : "低"}优先级" title="${t.priority === "high" ? "高" : "低"}优先级">${icon("flag")}</span>` : ""}<div class="task-row-actions" role="group" aria-label="任务操作：${esc(t.title)}"><button type="button" class="icon-btn row-edit" data-edit="${esc(t.id)}" aria-label="编辑任务详情：${esc(t.title)}" title="编辑任务">${icon("edit")}</button><button type="button" class="icon-btn row-delete" data-delete="${esc(t.id)}" aria-label="删除任务：${esc(t.title)}" title="删除任务">${icon("trash")}</button></div></article>`;
}
function groupHTML(title, tasks) {
  return tasks.length
    ? `<section class="task-group"><h2 class="group-heading">${esc(title)}<span class="count">${tasks.length}</span></h2>${sorted(tasks).map(taskHTML).join("")}</section>`
    : "";
}
function renderTasks() {
  const scope = scopeTasks(),
    allPending = scope.filter((t) => !t.done),
    isDoneView = view === "completed",
    pending = allPending.filter(
      (t) => priorityFilter !== "high" || t.priority === "high",
    ),
    completed = scope.filter(
      (t) => t.done && (priorityFilter !== "high" || t.priority === "high"),
    ),
    total = scope.length,
    done = scope.filter((t) => t.done).length,
    percent = total ? Math.round((done / total) * 100) : 0;
  const info = getViewInfo();
  $("pageTitle").textContent = info.title;
  $("breadcrumbTitle").textContent = info.title;
  $("pageSubtitle").textContent = info.sub;
  $("titleIcon").innerHTML = icon(info.icon, "title-mark");
  const d = parseDate(view === "date" ? selectedDate : todayKey());
  $("eyebrow").textContent =
    `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 · 星期${"日一二三四五六"[d.getDay()]}`;
  $("progressCard").innerHTML =
    `<div class="progress-ring" style="--progress:${percent}%" data-percent="${percent}%" aria-hidden="true"></div><div class="progress-copy"><div class="progress-top"><span class="progress-title">${isDoneView ? "每一步，都算数" : percent === 100 ? "今天的努力，收到了" : view === "today" ? "今日进度" : "清单进度"}</span><span class="progress-label"><strong class="num">${done}</strong> / <span class="num">${total}</span> 项已完成</span></div><p class="progress-caption">${total === 0 ? "从记录第一件小事开始。" : percent === 100 ? "给自己一个肯定，也留一点时间休息。" : done ? "已经迈出了很好的一步，按自己的节奏来。" : "从一件小事开始，进度自然会发生。"}</p></div>`;
  $("progressCard").setAttribute(
    "aria-label",
    `${done}项已完成，共${total}项，完成度${percent}%`,
  );
  const tabBase = isDoneView ? scope : allPending;
  for (const f of ["all", "high"]) {
    const button = $(f === "all" ? "filterAll" : "filterHigh");
    button.classList.toggle("active", priorityFilter === f);
    button.setAttribute("aria-selected", String(priorityFilter === f));
    button.querySelector("span").textContent =
      f === "all"
        ? tabBase.length
        : tabBase.filter((t) => t.priority === "high").length;
  }
  let html = "";
  if (isDoneView) {
    html = groupHTML("留下的每一个完成", completed);
  } else if (view === "upcoming") {
    for (const date of [...new Set(pending.map((t) => t.date))].sort())
      html += groupHTML(
        `${dateLabel(date)} · ${weekday(date)}`,
        pending.filter((t) => t.date === date),
      );
  } else {
    html += groupHTML(
      "优先处理",
      pending.filter((t) => t.priority === "high"),
    );
    html += groupHTML(
      priorityFilter === "high" ? "高优先级" : "接着完成",
      pending.filter((t) => t.priority !== "high"),
    );
  }
  if (!html)
    html = `<div class="empty">${icon(isDoneView ? "complete" : "leaf")}<h3>${priorityFilter === "high" ? "这里没有高优先级任务" : isDoneView ? "完成的小事，会留在这里" : view === "upcoming" ? "接下来的日子，还留着空白" : "这份清单，轻轻松松"}</h3><p>${priorityFilter === "high" ? "切换到「全部」，看看其他任务。" : isDoneView ? "勾选一项任务，记录就会自动出现。" : "记下一件想做的事，或享受此刻的留白。"}</p></div>`;
  if (!isDoneView && completed.length)
    html += `<button class="completed-toggle" data-completed-toggle="true" aria-expanded="${showCompleted}" data-od-id="completed-disclosure">${icon(showCompleted ? "down" : "chevron")}已完成<span class="num">${completed.length}</span></button>${showCompleted ? `<div class="task-group">${completed.map(taskHTML).join("")}</div>` : ""}`;
  $("taskList").innerHTML = html;
  $("addInline").hidden = isDoneView;
  $("contextNote").innerHTML =
    icon("leaf") +
    (state.sample
      ? "从示例任务开始，慢慢换成你自己的日常。"
      : "按自己的节奏，完成自己的清单。");
}
function renderCalendar() {
  calendarMenu.close();
  const y = calendarMonth.getFullYear(),
    m = calendarMonth.getMonth(),
    first = new Date(y, m, 1),
    start = new Date(y, m, 1 - ((first.getDay() + 6) % 7)),
    days =
      Math.ceil(
        (((first.getDay() + 6) % 7) + new Date(y, m + 1, 0).getDate()) / 7,
      ) * 7;
  $("monthTitle").textContent = `${y}年${m + 1}月`;
  const dates = new Set(
    [...state.tasks.filter((t) => !t.done && t.date).map((t) => t.date), ...(state.schedules || []).filter(s => !s.done).map(s => s.start.slice(0, 10))],
  );
  let html = "";
  for (let i = 0; i < days; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    const key = dateKey(d),
      today = key === todayKey(),
      selected = key === (view === "schedule" ? $("scheduleDate").value : view === "date" ? selectedDate : "");
    html += `<button class="calendar-day ${d.getMonth() !== m ? "outside" : ""} ${today ? "today" : ""} ${selected ? "selected" : ""} ${dates.has(key) ? "has-tasks" : ""}" data-date="${key}" aria-label="${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日${dates.has(key) ? "，有待办" : ""}" aria-pressed="${selected}" ${today ? 'aria-current="date"' : ""} ${validDate(key) ? "" : "disabled"}>${d.getDate()}</button>`;
  }
  $("calendarGrid").innerHTML = html;
  $("mobileCalendarGrid").innerHTML = html;
  $("mobileMonthTitle").textContent = $("monthTitle").textContent;
  const upcoming = state.tasks
    .filter((t) => !t.done && t.date > todayKey())
    .sort(
      (a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time),
    )
    .slice(0, 3);
  $("upcomingPreview").innerHTML = upcoming.length
    ? upcoming
        .map(
          (t) =>
            `<button class="upcoming-item" data-edit="${esc(t.id)}" data-od-id="upcoming-${esc(t.id)}"><span class="day-stamp num"><strong>${parseDate(t.date).getDate()}</strong><small>${weekday(t.date)}</small></span><span class="upcoming-copy"><strong>${esc(t.title)}</strong><small>${esc(projectFor(t).name)} · ${dateLabel(t.date)}${t.time ? " " + esc(t.time) : ""}</small></span></button>`,
        )
        .join("")
    : '<p class="muted" style="font-size:11px;padding:15px 0">近期暂无安排，享受一点留白。</p>';
  const nextSchedules = (state.schedules || []).filter(s => !s.done && s.end > localDateTime(new Date())).sort((a,b) => a.start.localeCompare(b.start)).slice(0,2);
  if (nextSchedules.length) {
    if (!upcoming.length) $("upcomingPreview").replaceChildren();
    $("upcomingPreview").insertAdjacentHTML("beforeend", nextSchedules.map(s => `<button class="upcoming-item" data-schedule-edit="${esc(s.id)}"><span class="day-stamp num"><strong>${parseDate(s.start.slice(0,10)).getDate()}</strong><small>日程</small></span><span class="upcoming-copy"><strong>${esc(s.title)}</strong><small>${esc(dateLabel(s.start.slice(0,10)))} ${esc(s.start.slice(11))}</small></span></button>`).join(""));
  }
}

let frozenElements = null;
function freezeForms() {
  if (busy && !frozenElements) {
    frozenElements = [
      ...document.querySelectorAll(
        "form input,form select,form textarea,form button",
      ),
    ].map((el) => [el, el.disabled]);
    for (const [el] of frozenElements) el.disabled = true;
  } else if (!busy && frozenElements) {
    for (const [el, disabled] of frozenElements) el.disabled = disabled;
    frozenElements = null;
  }
}
function renderStatus() {
  freezeForms();
  const status = $("saveState");
  status.classList.toggle("failed", !persistenceOK || readProblem);
  status.classList.toggle("pending", saving || !ready);
  status.lastElementChild.textContent = !ready
    ? "正在读取本地记录…"
    : saving
      ? "正在保存，请稍候…"
      : readProblem
        ? "原始记录已保留，写入已暂停"
        : !persistenceOK
          ? "保存失败，原有记录未被修改"
          : `所有修改已保存在${persistence.native ? "本机" : "此浏览器"}`;
  $("totalCount").textContent =
    `${state.sample ? "示例任务 · " : ""}共 ${state.tasks.length} 项任务`;
  $("taskList").setAttribute("aria-busy", String(!ready || busy));
  $("storageAlert").hidden = !loadError;
  $("storageAlert").replaceChildren();
  if (loadError) {
    $("storageAlert").append(document.createTextNode(loadError));
    const button = document.createElement("button");
    button.textContent = "打开设置与备份";
    button.addEventListener("click", openSettings);
    $("storageAlert").append(button);
  }
  for (const id of [
    "newTask",
    "addInline",
    "addProject",
    "saveTask",
    "saveProject",
    "deleteTask",
    "deleteProject",
  ])
    $(id).disabled = !ready || busy || readProblem;
  document
    .querySelectorAll("[data-toggle],[data-delete]")
    .forEach((button) => (button.disabled = !ready || busy || readProblem));
  $("loadDemo").hidden = !ready || readProblem || state.tasks.length !== 0 || Boolean(state.schedules?.length);
  $("loadDemo").disabled = busy;
  if (state.projects.length < 2) $("deleteProject").disabled = true;
  $("undoButton").disabled = busy;
  textEditor?.setReadOnly(!ready || busy || readProblem);
  for (const button of document.querySelectorAll('[data-schedule-toggle],[data-schedule-edit]')) button.disabled = !ready || busy || readProblem;
  $("sendChat").disabled = !ready || busy || aiPending || !persistence.native || readProblem;
  $("sendChat").innerHTML = aiPending ? '等待回复 <span aria-hidden="true">…</span>' : '发送 <span aria-hidden="true">↑</span>';
  $("chatForm").setAttribute("aria-busy", String(aiPending));
  aiCompanion?.setBusy(aiPending);
  $("aiUndo").hidden = !undoAction;
  $("aiUndo").disabled = busy;
  renderAiConfigStatus();
  renderReminderSoundControls();
}
function render() {
  renderNav();
  renderTasks();
  renderCalendar();
  renderFeatures();
  renderStatus();
  if ($("searchDialog").open) renderSearch();
}
function setView(next, nextDate = selectedDate) {
  if (textEditor?.isDirty() && taskViewMode === "text" && (next !== view || next === "date" && nextDate !== selectedDate)) {
    void (async () => {
      if (!(await textEditor.flush()) && !(await confirmAction("离开文本视图？", "当前文本尚未保存。可以留在这里修复，或放弃文本修改并切换。", { accept: "放弃文本并切换" }))) return;
      if (textEditor.isDirty()) textEditor.reset(scopeTasks(), textMeta());
      setView(next, nextDate);
    })();
    return;
  }
  const fromMobileNav =
    innerWidth <= 580 && $("app").classList.contains("nav-open");
  view = next;
  selectedDate = nextDate;
  if (isSidebarView(view, state.projects) && !rememberNavigation(view, state.projects) && !navigationWarningShown) {
    navigationWarningShown = true;
    toast("当前导航选择无法记住，下次启动将使用可用的默认视图；任务记录不受影响。");
  }
  priorityFilter = "all";
  showCompleted = false;
  closeNav();
  render();
  $("main").scrollTop = 0;
  if (fromMobileNav) {
    $("pageTitle").setAttribute("tabindex", "-1");
    $("pageTitle").focus({ preventScroll: true });
  }
}
function toast(message, undo = null) {
  clearTimeout(toastTimer);
  undoAction = undo;
  $("toastMessage").textContent = message;
  $("undoButton").hidden = !undo;
  $("toast").classList.add("visible");
  // Native popover moves the toast into the top layer above open modal dialogs.
  if ($("toast").showPopover) {
    try {
      $("toast").showPopover();
    } catch {}
  }
  toastTimer = setTimeout(() => {
    $("toast").classList.remove("visible");
    if ($("toast").hidePopover)
      try {
        $("toast").hidePopover();
      } catch {}
    undoAction = null;
  }, 8000);
}
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
async function commit(
  message,
  action,
  { imported = false, undoable = true } = {},
) {
  if (busy || !ready) return false;
  if (readProblem && !imported) {
    toast("原始记录无法读取，已暂停写入。请在设置中恢复备份。");
    return false;
  }
  const before = clone(state),
    candidate = clone(state);
  try {
    action(candidate);
    Object.assign(candidate, ensureDefaultProject(candidate));
    normalizeState(candidate);
  } catch (error) {
    toast(messageOf(error));
    return false;
  }
  busy = true;
  saving = true;
  undoAction = null;
  renderStatus();
  let succeeded = false;
  lastSave = (async () => {
    try {
      const saved = await persistence.save(candidate, { imported });
      state = saved;
      revision++;
      persistenceOK = true;
      readProblem = false;
      loadError = "";
      runtime.storageWritable = true;
      if (
        view.startsWith("project:") &&
        !state.projects.some((p) => view === "project:" + p.id)
      )
        view = "all";
      const savedRevision = revision;
      toast(
        message,
        undoable
          ? async () => {
              if (savedRevision !== revision) {
                toast("记录已有新修改，无法撤销旧操作。");
                return;
              }
              await commit(
                "已撤销刚才的操作",
                (draft) => Object.assign(draft, before),
                { undoable: false },
              );
            }
          : null,
      );
      succeeded = true;
    } catch (error) {
      persistenceOK = false;
      toast(`未能保存：${messageOf(error)}`);
    } finally {
      busy = false;
      saving = false;
      render();
    }
  })();
  await lastSave;
  return succeeded;
}
async function toggleTask(id) {
  const t = state.tasks.find((t) => t.id === id);
  if (!t) return;
  const done = !t.done;
  await commit(done ? "又完成了一件小事" : "任务已恢复", (draft) => {
    const task = draft.tasks.find((t) => t.id === id);
    task.done = done;
    task.completedAt = done ? new Date().toISOString() : null;
  });
  [...document.querySelectorAll("[data-toggle]")]
    .find((button) => button.dataset.toggle === id)
    ?.focus();
}
async function deleteTaskFromRow(id) {
  if (!ready || busy || readProblem) return;
  const task = state.tasks.find(t => t.id === id), baseRevision = revision;
  if (!task) return;
  if (!(await confirmAction("删除这项任务？", `将删除「${task.title}」，删除后可以撤销。`, { accept: "删除任务" }))) return;
  if (revision !== baseRevision) { toast("记录已有新修改，请重新确认删除。"); return; }
  await commit("任务已删除", draft => { draft.tasks = draft.tasks.filter(t => t.id !== id); });
}
let editorRevision = 0;
function taskValues() {
  return {
    title: $("taskTitle").value,
    project: $("taskProject").value,
    priority: $("taskPriority").value,
    date: $("taskDate").value,
    time: $("taskTime").value,
    notes: $("taskNotes").value,
    reminderAt: $("taskReminder").value ? new Date($("taskReminder").value).toISOString() : null,
  };
}
function projectValues() {
  return { name: $("projectName").value, color: $("projectColor").value };
}
function settingsValues() {
  return {
    ...settings,
    globalShortcut: $("globalShortcut").value.trim(),
    closeToTray: $("closeToTray").checked,
    startAtLogin: $("startAtLogin").checked,
    silentStart: $("silentStart").checked,
    reminderSoundEnabled: $("reminderSoundEnabled").checked,
    reminderSound: $("reminderSound").value,
  };
}
function openTask(id = null) {
  if (!ready || busy) return;
  const t = id ? state.tasks.find((t) => t.id === id) : null;
  if (id && !t) return;
  editId = id;
  editorRevision = revision;
  $("taskForm").reset();
  $("taskTitle").setCustomValidity("");
  $("taskDate").setCustomValidity("");
  $("taskTime").setCustomValidity("");
  $("taskProject").innerHTML = state.projects
    .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
    .join("");
  $("taskTitle").value = t?.title || "";
  $("taskProject").value = t?.project || getDefaultProjectId(state);
  $("taskPriority").value = t?.priority || "normal";
  $("taskDate").value = t?.date || "";
  $("taskTime").value = t?.time || "";
  $("taskNotes").value = t?.notes || "";
  $("taskReminder").value = t?.reminderAt ? localDateTime(new Date(t.reminderAt)) : "";
  $("taskDialogTitle").textContent = t ? "编辑任务" : "新建任务";
  $("saveTask").textContent = t ? "保存修改" : "创建任务";
  $("deleteTask").hidden = !t;
  taskSnapshot = JSON.stringify(taskValues());
  $("taskDialog").showModal();
  $("taskTitle").focus();
}
function openProject(id = null) {
  if (!ready || busy || readProblem) return;
  const project = id ? state.projects.find((p) => p.id === id) : null;
  if (id === getDefaultProjectId(state)) { toast("默认清单固定保留，不能改名或删除。"); return; }
  if (id && !project) return;
  projectEditId = id;
  editorRevision = revision;
  $("projectForm").reset();
  $("projectName").setCustomValidity("");
  $("projectName").value = project?.name || "";
  $("projectColor").value = project?.color || "blue";
  $("projectDialogTitle").textContent = project ? "编辑清单" : "新建清单";
  $("saveProject").textContent = project ? "保存修改" : "创建清单";
  $("deleteProject").hidden = !project;
  $("deleteProject").disabled = state.projects.length < 2;
  $("deleteProject").title =
    state.projects.length < 2 ? "至少保留一个清单" : "";
  projectSnapshot = JSON.stringify(projectValues());
  $("projectDialog").showModal();
  $("projectName").focus();
}
function openSearch() {
  if (!ready) return;
  $("searchDialog").showModal();
  $("searchInput").value = "";
  renderSearch();
  $("searchInput").focus();
}
function renderSearch() {
  const q = $("searchInput").value.trim().toLocaleLowerCase();
  const results = state.tasks
    .filter(
      (t) =>
        !q ||
        [t.title, t.notes, projectFor(t).name].some((x) =>
          x.toLocaleLowerCase().includes(q),
        ),
    )
    .sort((a, b) => Number(a.done) - Number(b.done));
  $("searchResults").innerHTML = results.length
    ? results
        .map(
          (t) =>
            `<button class="search-result" data-search-edit="${esc(t.id)}">${icon(t.done ? "complete" : "layers")}<span><strong>${esc(t.title)}</strong><small>${esc(projectFor(t).name)} · ${t.done ? "已完成" : dateLabel(t.date)}</small></span>${icon("chevron")}</button>`,
        )
        .join("")
    : '<div class="empty"><h3>没有找到相关任务</h3><p>试试更短的关键词，或搜索清单名称。</p></div>';
}
function closeNav() {
  $("app").classList.remove("nav-open");
  $("menuToggle").setAttribute("aria-expanded", "false");
  if (innerWidth <= 580) $("sidebar").inert = true;
}
function confirmAction(title, message, { accept = "确认", extra = "" } = {}) {
  if (confirmResolver) return Promise.resolve(false);
  $("confirmTitle").textContent = title;
  $("confirmMessage").textContent = message;
  $("confirmAccept").textContent = accept;
  $("confirmExtra").innerHTML = extra;
  $("confirmDialog").showModal();
  $("confirmCancel").focus();
  return new Promise((resolve) => (confirmResolver = resolve));
}
function finishConfirm(accepted) {
  const resolve = confirmResolver;
  confirmResolver = null;
  // Capture the transfer selection before closing the dialog.
  const target = $("reassignProject")?.value;
  $("confirmDialog").close();
  resolve?.(accepted ? target || true : false);
}
function isDirty(dialog) {
  return dialog === $("taskDialog")
    ? taskSnapshot !== JSON.stringify(taskValues())
    : dialog === $("projectDialog")
      ? projectSnapshot !== JSON.stringify(projectValues())
      : dialog === $("settingsDialog")
        ? settingsSnapshot !== JSON.stringify(settingsValues()) || aiConfigDirty()
        : dialog === $("scheduleDialog") ? scheduleSnapshot !== JSON.stringify(scheduleValues())
        : false;
}
async function requestClose(dialog) {
  if (busy || aiConfigSaving || !dialog) return;
  if (dialog === $("confirmDialog")) {
    finishConfirm(false);
    return;
  }
  if (
    isDirty(dialog) &&
    !(await confirmAction(
      "放弃未保存的修改？",
      "这些修改还没有保存，关闭后会丢失。",
      { accept: "放弃修改" },
    ))
  )
    return;
  dialog.close();
}
function openSettings(panel = "general") {
  if (!ready || busy) return;
  if (typeof panel !== "string") panel = "general";
  panel = panel === "ai" || panel === "sync" ? panel : "general";
  if ($("settingsDialog").open) { void selectSettingsPanel(panel); return; }
  settingsGeneration++;
  aiFormLoaded = false;
  aiConfigLoading = false;
  fillAiConfig(aiConfig);
  $("aiConfigError").hidden = true;
  $("aiConfigSaved").hidden = true;
  $("globalShortcut").value = settings.globalShortcut;
  $("closeToTray").checked = settings.closeToTray;
  $("startAtLogin").checked = settings.startAtLogin;
  $("silentStart").checked = settings.silentStart;
  $("reminderSoundEnabled").checked = settings.reminderSoundEnabled;
  $("reminderSound").value = settings.reminderSound;
  $("soundPreviewError").hidden = true;
  $("aiTestResult").hidden = true;
  renderReminderSoundControls();
  $("globalShortcut").disabled = !persistence.native;
  $("closeToTray").disabled = !persistence.native || !runtime.trayAvailable;
  $("startAtLogin").disabled = !persistence.native || runtime.startAtLoginAvailable === false;
  $("silentStart").disabled = !persistence.native;
  $("saveSettings").hidden = !persistence.native;
  $("settingsError").hidden = true;
  $("nativeStatus").textContent = persistence.native
    ? `桌面版 · ${runtime.shortcutRegistered ? "全局快捷键已注册" : "全局快捷键未注册"} · ${runtime.trayAvailable ? "托盘可用" : "当前环境不支持托盘"}`
    : "浏览器预览 · 启动设置、全局快捷键与系统托盘仅在桌面版可用。";
  $("runtimeWarnings").textContent = (runtime.warnings || []).join(" ");
  $("backupDescription").textContent = persistence.native
    ? "任务保存在此设备的应用数据目录。导出一份 JSON，便于迁移到另一台设备。"
    : "任务保存在当前浏览器。清除站点数据会移除记录，请定期导出备份。";
  $("exportOriginal").hidden =
    persistence.native || !readProblem || persistence.raw === null;
  $("exportData").disabled = readProblem;
  $("restoreBackup").hidden = persistence.native || !hasBackup();
  $("clearDemo").hidden = !state.sample;
  settingsSnapshot = JSON.stringify(settingsValues());
  $("settingsDialog").showModal();
  void refreshConfigSync();
  void selectSettingsPanel(panel);
}
function hasBackup() {
  try {
    return localStorage.getItem(BACKUP_KEY) !== null;
  } catch {
    return false;
  }
}
async function prepareImport(raw, label = "导入备份") {
  let candidate;
  try {
    candidate = ensureDefaultProject(parseState(raw));
  } catch (error) {
    toast(messageOf(error));
    return false;
  }
  const accepted = await confirmAction(
    label,
    `这份备份包含 ${candidate.projects.length} 个清单、${candidate.tasks.length} 项任务、${candidate.schedules?.length || 0} 项日程${candidate.sample ? "（示例数据）" : ""}。\n确认后将替换当前全部清单、任务和日程。现有记录会先保留为上一份备份。`,
    { accept: "备份并导入" },
  );
  if (!accepted) return false;
  const done = await commit(
    "备份已导入",
    (draft) => Object.assign(draft, candidate),
    { imported: true, undoable: false },
  );
  if (done) {
    if (!isDirty($("settingsDialog"))) $("settingsDialog").close();
    setView("today");
  }
  return done;
}
async function importFile(file) {
  if (!file) return;
  if (file.size > MAX_BYTES) {
    toast("文件不能超过 5 MiB。");
    return;
  }
  try {
    await prepareImport(await file.text());
  } catch (error) {
    toast(`无法读取文件：${messageOf(error)}`);
  }
}
async function exportData() {
  if (busy || readProblem) return;
  try {
    if (persistence.native) {
      const result = await persistence.invoke("export_to_file");
      if (result) toast(`备份已导出：${result.path}`);
    } else {
      downloadJSON(
        JSON.stringify(normalizeState(state), null, 2),
        `拾序备份-${todayKey()}.json`,
      );
      toast("备份下载已发起，请妥善保存 JSON 文件。");
    }
  } catch (error) {
    toast(`导出失败：${messageOf(error)}`);
  }
}
async function loadDemo() {
  if (state.tasks.length || state.schedules?.length || readProblem || busy) return;
  const yes = await confirmAction(
    "载入示例任务？",
    "将载入 12 项演示任务和 3 个示例清单，方便体验拾序。它们会明确标记为示例；当前空清单将保留到上一份备份。",
    { accept: "载入示例" },
  );
  if (yes)
    await commit(
      "示例任务已载入",
      (draft) => Object.assign(draft, makeSeed()),
      { imported: true, undoable: false },
    );
}
function changeMonth(delta) {
  const next = new Date(
    calendarMonth.getFullYear(),
    calendarMonth.getMonth() + delta,
    1,
  );
  if (next.getFullYear() < 1000 || next.getFullYear() > 9999) return;
  calendarMonth = next;
  renderCalendar();
}

function localDateTime(date) {
  return `${dateKey(date)}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
function textMeta() {
  return { projectId: getDefaultProjectId(state), defaultProjectId: getDefaultProjectId(state),
    date: "", revision,
    scopeId: view === "date" ? `date:${selectedDate}` : view };
}
async function ensureTextEditor() {
  if (textEditor) return textEditor;
  if (!textLoading) textLoading = (async () => {
    try {
      const { createTaskTextView } = await import("./text-view.js");
      textEditor = await createTaskTextView({ container: $("monacoTasks"), statusElement: $("textStatus"),
        onDirty: () => {}, onError: message => { $("textStatus").textContent = messageOf(message); $("textStatus").classList.add("error"); },
        onSave: async ({ tasks, scopeIds, baseRevision }) => {
          if (baseRevision !== revision) throw new Error("清单已有新修改，文本已保留。请重新读取清单后再编辑。");
          if (busy || readProblem) return false;
          const ids = new Set(scopeIds);
          textSaving = true;
          try {
            const saved = await commit("文本清单已同步", draft => { draft.tasks = [...draft.tasks.filter(t => !ids.has(t.id)), ...tasks]; });
            if (!saved) return false;
            const submitted = new Set(tasks.map(t => t.id));
            return { success: true, revision, tasks: state.tasks.filter(t => submitted.has(t.id)) };
          } finally { textSaving = false; }
        } });
      textEditor.reset(scopeTasks(), textMeta());
      textEditor.setReadOnly(!ready || busy || readProblem);
      return textEditor;
    } catch (error) {
      $("textStatus").textContent = `文本编辑器加载失败：${messageOf(error)}。可切换回列表继续使用。`;
      $("textStatus").classList.add("error"); textLoading = null; return null;
    }
  })();
  return textLoading;
}
async function switchTaskMode(mode) {
  if (mode !== "text" && textEditor?.isDirty() && !(await textEditor.flush())) {
    toast("文本尚未保存，请先修复格式或重新读取清单。"); return;
  }
  const enteringText = taskViewMode !== "text" && mode === "text";
  taskViewMode = mode;
  try { localStorage.setItem("shixu-task-view-v1", mode); } catch {}
  if (mode === "text") { const editor = await ensureTextEditor(); if (editor && enteringText) editor.reset(scopeTasks(), textMeta()); }
  renderFeatures();
}
function renderFeatures() {
  const isTaskView = !["schedule", "statistics"].includes(view);
  $("viewSwitch").hidden = !isTaskView;
  $("taskSurface").hidden = !isTaskView || taskViewMode === "text";
  $("textSurface").hidden = !isTaskView || taskViewMode !== "text";
  $("scheduleSurface").hidden = view !== "schedule";
  $("statisticsSurface").hidden = view !== "statistics";
  $("newTask").hidden = view === "statistics";
  $("newTask").innerHTML = icon("plus") + (view === "schedule" ? "新建日程" : "新建任务");
  $("listView").setAttribute("aria-pressed", String(taskViewMode === "list"));
  $("gridView").setAttribute("aria-pressed", String(taskViewMode === "grid"));
  $("textView").setAttribute("aria-pressed", String(taskViewMode === "text"));
  $("taskList").classList.toggle("grid-view", taskViewMode === "grid");
  if (isTaskView && taskViewMode === "text") {
    if (textEditor && !textSaving) textEditor.refresh(scopeTasks(), textMeta());
    else void ensureTextEditor();
  }
  if (view === "schedule") renderSchedules();
  if (view === "statistics") renderStatistics();
  $("aiConnectionStatus").textContent = !persistence.native ? "桌面版可连接本机配置的 AI 服务。" : aiConfig ? (aiConfig.configured ? `已连接 · ${aiConfig.model}` : "在设置中连接 OpenAI Compatible 服务。") : "使用 ~/.config/ai.yml 中的服务配置。";
}
function scheduleValues() {
  return { title: $("scheduleTitle").value.trim(), start: $("scheduleStart").value, end: $("scheduleEnd").value,
    notes: $("scheduleNotes").value, reminderMinutes: $("scheduleReminder").value === "" ? null : Number($("scheduleReminder").value) };
}
function openSchedule(id = null, date = "") {
  if (!ready || busy || readProblem) return;
  const schedule = id ? state.schedules?.find(s => s.id === id) : null;
  if (id && !schedule) return;
  scheduleEditId = id; scheduleRevision = revision;
  $("scheduleForm").reset();
  $("scheduleEnd").setCustomValidity("");
  const start = new Date(`${date || $("scheduleDate").value || todayKey()}T09:00:00`);
  if (!id && dateKey(start) === todayKey() && start < new Date()) {
    start.setHours(Math.min(23, new Date().getHours() + 1), 0, 0, 0);
  }
  $("scheduleTitle").value = schedule?.title || "";
  $("scheduleStart").value = schedule?.start || localDateTime(start);
  $("scheduleEnd").value = schedule?.end || localDateTime(new Date(start.getTime() + 3600000));
  $("scheduleNotes").value = schedule?.notes || "";
  const minutes = schedule ? schedule.reminderMinutes : 15;
  if (minutes !== null && ![...$("scheduleReminder").options].some(o => o.value === String(minutes))) {
    const option = new Option(`提前 ${minutes} 分钟`, String(minutes)); $("scheduleReminder").add(option);
  }
  $("scheduleReminder").value = minutes === null ? "" : String(minutes);
  $("scheduleDialogTitle").textContent = schedule ? "编辑日程" : "新建日程";
  $("saveSchedule").textContent = schedule ? "保存修改" : "创建日程";
  $("deleteSchedule").hidden = !schedule;
  scheduleSnapshot = JSON.stringify(scheduleValues());
  $("scheduleDialog").showModal(); $("scheduleTitle").focus();
}
function renderSchedules() {
  const filter = $("scheduleDate").value;
  const schedules = (state.schedules || []).filter(s => !filter || (s.start.slice(0,10) <= filter && s.end.slice(0,10) >= filter)).sort((a,b) => a.start.localeCompare(b.start));
  let day = "";
  $("scheduleList").innerHTML = schedules.length ? schedules.map(s => {
    const date = s.start.slice(0,10), heading = date !== day ? `<h2 class="schedule-date-heading">${esc(dateLabel(date))} · ${esc(weekday(date))}</h2>` : "";
    day = date;
    return `${heading}<article class="schedule-card ${s.done ? "done" : ""}"><div class="schedule-time">${esc(s.start.slice(11))}<small>至 ${esc(s.end.slice(0,10) !== date ? s.end.replace("T", " ") : s.end.slice(11))}</small></div><div class="schedule-copy"><strong>${esc(s.title)}</strong><p>${s.done ? "已完成" : s.end < localDateTime(new Date()) ? "日程时间已结束" : "已安排"}${s.reminderMinutes !== null ? ` · ${s.reminderMinutes ? `提前 ${s.reminderMinutes} 分钟提醒` : "开始时提醒"}` : ""}</p>${s.notes ? `<p>${esc(s.notes)}</p>` : ""}</div><div class="schedule-actions"><button class="icon-btn" data-schedule-toggle="${esc(s.id)}" aria-label="${s.done ? "恢复" : "完成"}日程：${esc(s.title)}" aria-pressed="${s.done}">${icon(s.done ? "complete" : "check")}</button><button class="icon-btn" data-schedule-edit="${esc(s.id)}" aria-label="编辑日程：${esc(s.title)}">${icon("more")}</button></div></article>`;
  }).join("") : `<div class="empty">${icon("calendar")}<h3>给日子留一点从容</h3><p>${filter ? "这一天还没有日程。" : "把需要留出时间的事情，安排在这里。"}</p><button class="secondary" id="emptyNewSchedule">新建日程</button></div>`;
  $("emptyNewSchedule")?.addEventListener("click", () => openSchedule());
}
function renderStatistics() {
  const stats = completionStats(state.tasks);
  const calendar = calendarCompletionStats(state.tasks);
  const calendarCards = [["day", "本日"], ["week", "本周"], ["month", "本月"]].map(([period, label]) => {
    const data = calendar[period];
    return `<article class="stat-period" data-calendar-period="${period}"><h2>${label}</h2><p class="range">${data.start} — ${data.end}</p><p class="stat-number">${data.completed}<small>项任务已完成</small></p><p class="calendar-rate">完成率 <strong>${data.rate.toFixed(1)}%</strong></p><progress max="100" value="${data.rate}" aria-label="${label}任务完成率 ${data.rate.toFixed(1)}%"></progress><p class="range">本期待办 ${data.pending} 项 · 统计总量 ${data.total} 项</p></article>`;
  }).join("");
  const comparison = (delta, percent, base) => `${delta > 0 ? "+" : ""}${delta} 项${percent === null ? (delta ? " · 新的积累" : " · 暂无变化") : ` · ${percent > 0 ? "+" : ""}${percent.toFixed(1)}%`}（上期 ${base}）`;
  const card = (label, data) => {
    const max = Math.max(1, ...data.series.map(item => item.count));
    return `<article class="stat-period"><h2>${label}</h2><p class="range">${data.start} — ${data.end}</p><p class="stat-number">${data.current}<small>件事已完成</small></p><div class="stat-comparisons"><div class="stat-comparison"><span>环比 · 前一个同长时段</span><strong>${comparison(data.delta, data.percent, data.previous)}</strong></div><div class="stat-comparison"><span>同比 · 去年相同时段</span><strong>${comparison(data.yearDelta, data.yearPercent, data.yearAgo)}</strong></div></div><div class="completion-bars" role="img" aria-label="${label}每天的完成数：${data.series.map(i => `${i.date} ${i.count}项`).join('，')}">${data.series.map(i => `<div class="completion-bar ${i.count ? "has-completions" : ""}" style="height:${Math.max(3, i.count / max * 100)}%" title="${i.date} · ${i.count} 项"></div>`).join("")}</div><div class="chart-range"><span>${data.start.slice(5)}</span><span>${data.end.slice(5)}</span></div><p class="stat-encouragement">${esc(data.encouragement)}</p></article>`;
  };
  $("statisticsContent").innerHTML = `<p class="stats-intro">按本地日历统计任务：本周为周一至周日，本月为自然月。完成率＝本期完成 ÷（本期完成＋本期待办）；待办按截止日期归属，无日期时按创建日，本期尚未到期的任务也计入。只统计仍保留的记录，缺少完成时间的旧任务不计入完成数。${state.sample ? "当前为示例数据。" : ""}</p><div class="stats-grid calendar-stats">${calendarCards}</div><p class="stats-intro stats-trend-note">以下保留近 7 天 / 30 天的完成趋势；按实际完成时间统计并含今天。去年同期遇到闰日按 2 月 28 日计算。</p><div class="stats-grid">${card("最近一周", stats.week)}${card("最近一个月", stats.month)}</div>`;
}
function aiConfigValues() {
  return { baseUrl: $("aiBaseUrl").value.trim(), model: $("aiModel").value.trim(), apiKey: $("aiApiKey").value };
}
function aiConfigDirty() {
  return aiConfigSnapshot !== JSON.stringify(aiConfigValues());
}
function fillAiConfig(config) {
  $("aiBaseUrl").value = config?.baseUrl || "";
  $("aiModel").value = config?.model || "";
  $("aiApiKey").value = "";
  $("aiConfigPath").textContent = config?.path || "~/.config/ai.yml";
  $("aiKeyStatus").textContent = config?.hasApiKey ? "本机已配置密钥；留空保留原值。" : "尚未配置 API Key。";
  aiConfigSnapshot = JSON.stringify(aiConfigValues());
  $("aiTestResult").hidden = true;
}
function renderReminderSoundControls() {
  const disabled = !persistence.native || busy;
  $("reminderSoundEnabled").disabled = disabled;
  $("reminderSound").disabled = disabled || !$("reminderSoundEnabled").checked;
  $("previewReminderSound").disabled = disabled || !$("reminderSoundEnabled").checked || soundPreviewing;
  $("previewReminderSound").textContent = soundPreviewing ? "试听中…" : "试听";
  $("reminderSoundHint").textContent = persistence.native
    ? "使用本机系统铃声，只播放一次；音量受系统音量与静音设置控制。更换后点击“保存设置”生效。"
    : "声音提醒仅在桌面版可用；完全退出拾序后不提醒。";
}
function renderAiConfigStatus() {
  const disabled = !persistence.native || aiConfigLoading || aiConfigSaving || aiConfigTesting || busy;
  for (const id of ["aiBaseUrl", "aiModel", "aiApiKey", "saveAiConfig", "reloadAiConfig", "testAiConfig"])
    $(id).disabled = disabled;
  $("saveAiConfig").textContent = aiConfigSaving ? "正在保存…" : "保存 AI 配置";
  $("testAiConfig").textContent = aiConfigTesting ? "测试中…" : "API 测试";
  $("aiConfigForm").setAttribute("aria-busy", String(aiConfigLoading || aiConfigSaving || aiConfigTesting));
  for (const tab of document.querySelectorAll("[data-settings-tab]")) tab.disabled = aiConfigSaving || aiConfigTesting;
}
async function selectSettingsPanel(panel) {
  for (const tab of document.querySelectorAll("[data-settings-tab]")) {
    const active = tab.dataset.settingsTab === panel;
    tab.setAttribute("aria-selected", String(active)); tab.tabIndex = active ? 0 : -1;
    $(tab.getAttribute("aria-controls")).hidden = !active;
  }
  $("settingsForm").hidden = panel === "ai";
  if (panel !== "ai" || aiFormLoaded || aiConfigLoading || aiConfigDirty()) return;
  if (!persistence.native) {
    $("aiConfigError").textContent = "请在桌面版中配置本机 OpenAI Compatible 接口。";
    $("aiConfigError").hidden = false; renderAiConfigStatus(); return;
  }
  const generation = settingsGeneration;
  aiConfigLoading = true; renderAiConfigStatus();
  try {
    const config = await readAiConfig({ accept: () => generation === settingsGeneration && $("settingsDialog").open });
    if (!config) return;
    fillAiConfig(config); aiFormLoaded = true; $("aiConfigError").hidden = true;
  } catch (error) {
    if (generation === settingsGeneration && $("settingsDialog").open) {
      $("aiConfigError").textContent = messageOf(error); $("aiConfigError").hidden = false;
    }
  } finally {
    if (generation === settingsGeneration) { aiConfigLoading = false; renderAiConfigStatus(); }
  }
}
async function readAiConfig({ accept = () => true } = {}) {
  if (!persistence.native) throw new Error("请在桌面版中使用本机 AI 配置。");
  const sequence = ++aiConfigReadSequence;
  let config;
  try { config = await persistence.invoke("ai_get_config"); }
  catch (error) { if (sequence !== aiConfigReadSequence || !accept()) return null; throw error; }
  if (sequence !== aiConfigReadSequence || !accept()) return null;
  aiConfig = config; renderFeatures(); return config;
}
async function openAiSettings() {
  openSettings("ai");
}
function appendChat(role, content, error = false) {
  const bubble = document.createElement("div"); bubble.className = `chat-message ${role}${error ? " error" : ""}`;
  const who = document.createElement("small"); who.textContent = role === "user" ? "我" : "拾序";
  bubble.append(who, document.createTextNode(content)); $("chatMessages").append(bubble);
  $("aiWelcome").hidden = true;
  $("chatSurface").scrollTop = $("chatSurface").scrollHeight;
}
function clearProposal() { aiProposal = null; $("aiProposal").hidden = true; $("aiProposal").replaceChildren(); }
async function sendChat(event) {
  event.preventDefault();
  const message = $("chatInput").value.trim();
  if (!ready || !message || aiPending || busy || readProblem || !persistence.native) return;
  // Lock before any asynchronous preparation so keyboard submits cannot race.
  aiPending = true; renderStatus();
  try {
    if (textEditor?.isDirty() && !(await textEditor.flush())) { toast("请先保存文本视图中的修改，再交给 AI 整理。"); return; }
    clearProposal();
    if (!aiConfig) await readAiConfig();
    if (!aiConfig?.configured) { await openAiSettings(); return; }
    const context = aiContext(state), baseRevision = revision;
    appendChat("user", message); chatHistory.push({ role: "user", content: message }); $("chatInput").value = "";
    chatFeedback.start();
    const response = await persistence.invoke("ai_chat", { messages: chatHistory.slice(-16), context });
    if (!response || typeof response.reply !== "string" || response.reply.length > 30000) throw new Error("AI 回复格式无效，请重试。");
    chatFeedback.stop();
    appendChat("assistant", response.reply); chatHistory.push({ role: "assistant", content: response.reply.slice(0,6000) });
    if (response.actions?.length) {
      const prepared = prepareAiActions(state, response.actions);
      aiProposal = { actions: response.actions, revision: baseRevision };
      $("aiProposal").innerHTML = `<h3>建议进行 ${prepared.preview.length} 项调整</h3><ul>${prepared.preview.map(line => `<li>${esc(line)}</li>`).join("")}</ul><div class="proposal-actions"><button class="primary" id="applyAiProposal">应用这些调整</button><button class="secondary" id="cancelAiProposal">暂不应用</button></div>`;
      $("aiProposal").hidden = false;
      $("applyAiProposal").addEventListener("click", applyAiProposal); $("cancelAiProposal").addEventListener("click", clearProposal);
      $("chatSurface").scrollTop = $("chatSurface").scrollHeight;
    }
    $("chatStatus").textContent = response.actions?.length ? "确认后才会修改你的记录，也可以撤销。" : "每次操作都会先给你看。";
  } catch (error) {
    chatFeedback.stop();
    appendChat("assistant", messageOf(error), true); $("chatStatus").textContent = "暂未完成，请检查配置后重试。";
  } finally { chatFeedback.stop(); aiPending = false; renderStatus(); }
}
async function applyAiProposal() {
  if (!aiProposal || busy || readProblem) return;
  if (aiProposal.revision !== revision) { clearProposal(); toast("清单在聊天期间有新修改，请让 AI 根据最新记录重新整理。"); return; }
  try {
    const prepared = prepareAiActions(state, aiProposal.actions);
    if (await commit("AI 调整已保存", draft => Object.assign(draft, prepared.state))) clearProposal();
  } catch (error) { toast(messageOf(error)); }
}

ICONS.settings =
  '<path d="m9 3 .6 2.1a7 7 0 0 1 4.8 0L15 3l3 1.7-.7 2.1a7 7 0 0 1 2.4 4.2L22 12l-2.3 1a7 7 0 0 1-2.4 4.2l.7 2.1-3 1.7-.6-2.1a7 7 0 0 1-4.8 0L9 21l-3-1.7.7-2.1A7 7 0 0 1 4.3 13L2 12l2.3-1a7 7 0 0 1 2.4-4.2L6 4.7 9 3Z"/><circle cx="12" cy="12" r="3"/>';
const reminderField = document.createElement("div");
reminderField.className = "field";
reminderField.innerHTML = '<label for="taskReminder">定时提醒（选填）</label><input id="taskReminder" type="datetime-local" min="1000-01-01T00:00" max="9999-12-31T23:59"><p class="field-hint">与截止时间独立；拾序运行或托盘驻留时提醒。</p>';
$("taskNotes").closest(".field").before(reminderField);
$("addProject").innerHTML = icon("plus");
$("homeIcon").innerHTML = icon("home");
$("privateLabel").innerHTML = icon("lock") + "仅自己可见";
$("helpButton").innerHTML = icon("keyboard");
$("settingsButton").innerHTML = icon("settings");
$("calendarButton").innerHTML = icon("calendar");
$("menuToggle").innerHTML = icon("menu");
$("winMinimize").innerHTML = icon("winMin");
$("winToggleMax").innerHTML = icon("winMax");
$("winClose").innerHTML = icon("winClose");
$("newTask").innerHTML = icon("plus") + "新建任务";
$("addInline").innerHTML = icon("plus") + "添加一个小任务" + "<kbd>N</kbd>";
$("sortIcon").innerHTML = icon("sort");
$("prevMonth").innerHTML = icon("left");
$("nextMonth").innerHTML = icon("chevron");
$("searchIcon").innerHTML = icon("search");
document
  .querySelectorAll(".close-dialog.icon-btn:not(#searchDialog .close-dialog)")
  .forEach((b) => (b.innerHTML = icon("close")));
$("confirmClose").innerHTML = icon("close");
$("toast").setAttribute("popover", "manual");
const calendarMenu = installCalendarMenu({
  menu: $("calendarContextMenu"), item: $("calendarAddSchedule"),
  canOpen: () => ready && !busy && !readProblem && ![...document.querySelectorAll("dialog[open]")].some(d => d.id !== "calendarDialog"),
  onCreate: date => { $("calendarDialog").close(); openSchedule(null, date); }
});

document.addEventListener("click", (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;
  const nav = target.closest("[data-view]");
  if (nav) setView(nav.dataset.view);
  const toggle = target.closest("[data-toggle]");
  if (toggle) void toggleTask(toggle.dataset.toggle);
  const edit = target.closest("[data-edit]");
  if (edit) openTask(edit.dataset.edit);
  const remove = target.closest("[data-delete]");
  if (remove) void deleteTaskFromRow(remove.dataset.delete);
  const scheduleEdit = target.closest("[data-schedule-edit]");
  if (scheduleEdit) openSchedule(scheduleEdit.dataset.scheduleEdit);
  const scheduleToggle = target.closest("[data-schedule-toggle]");
  if (scheduleToggle) void commit("日程状态已更新", draft => { const s = draft.schedules.find(s => s.id === scheduleToggle.dataset.scheduleToggle); if (s) s.done = !s.done; });
  const project = target.closest("[data-project-edit]");
  if (project) openProject(project.dataset.projectEdit);
  const date = target.closest("[data-date]");
  if (date) {
    if (view === "schedule") { selectedDate = date.dataset.date; $("scheduleDate").value = selectedDate; renderFeatures(); }
    else setView("date", date.dataset.date);
    $("calendarDialog").close();
  }
  const month = target.closest("[data-month]");
  if (month) changeMonth(Number(month.dataset.month));
  const filter = target.closest("[data-filter]");
  if (filter) {
    priorityFilter = filter.dataset.filter;
    renderTasks();
    renderStatus();
  }
  if (target.closest("[data-completed-toggle]")) {
    showCompleted = !showCompleted;
    renderTasks();
    renderStatus();
  }
  const close = target.closest(".close-dialog");
  if (close) void requestClose(close.closest("dialog"));
  const result = target.closest("[data-search-edit]");
  if (result) {
    $("searchDialog").close();
    openTask(result.dataset.searchEdit);
  }
});
$("newTask").addEventListener("click", () => view === "schedule" ? openSchedule() : openTask());
$("addInline").addEventListener("click", () => openTask());
$("addProject").addEventListener("click", () => openProject());
$("searchTrigger").addEventListener("click", openSearch);
$("searchInput").addEventListener("input", renderSearch);
$("helpButton").addEventListener("click", () => $("helpDialog").showModal());
$("settingsButton").addEventListener("click", openSettings);
$("mainConfigSync").addEventListener("click", () => openSettings("sync"));
$("calendarButton").addEventListener("click", () =>
  $("calendarDialog").showModal(),
);
$("seeUpcoming").addEventListener("click", () => setView("upcoming"));
$("listView").addEventListener("click", () => void switchTaskMode("list"));
$("gridView").addEventListener("click", () => void switchTaskMode("grid"));
$("textView").addEventListener("click", () => void switchTaskMode("text"));
$("repairText").addEventListener("click", () => textEditor?.repair());
$("discardText").addEventListener("click", async () => {
  if (busy || !textEditor) return;
  if (textEditor.isDirty() && !(await confirmAction("重新读取清单？", "将放弃文本中未保存的修改，读取已保存的任务。", { accept: "重新读取" }))) return;
  textEditor.reset(scopeTasks(), textMeta());
});
$("scheduleDate").value = todayKey();
$("scheduleDate").addEventListener("change", () => { renderFeatures(); renderCalendar(); });
$("scheduleToday").addEventListener("click", () => { $("scheduleDate").value = todayKey(); renderFeatures(); renderCalendar(); });
$("scheduleAll").addEventListener("click", () => { $("scheduleDate").value = ""; renderFeatures(); renderCalendar(); });
$("scheduleStart").addEventListener("input", () => $("scheduleEnd").setCustomValidity(""));
$("scheduleEnd").addEventListener("input", () => $("scheduleEnd").setCustomValidity(""));
$("scheduleForm").addEventListener("submit", async event => {
  event.preventDefault(); if (busy || readProblem) return;
  const values = scheduleValues();
  if (!values.title || !validLocalDateTime(values.start) || !validLocalDateTime(values.end) || values.end <= values.start) {
    $("scheduleEnd").setCustomValidity("起止时间应为实际存在的本地时间，结束时间应晚于开始时间。"); $("scheduleEnd").reportValidity(); return;
  }
  if (scheduleRevision !== revision) { toast("记录已有新修改，请重新打开日程编辑。"); return; }
  const id = scheduleEditId;
  if (await commit(id ? "日程已更新" : "新的日程已安排", draft => {
    if (id) { const schedule = draft.schedules.find(s => s.id === id); if (!schedule) throw new Error("日程已不存在。"); Object.assign(schedule, values); }
    else draft.schedules.push({ ...values, id: uid(), done: false, created: Date.now() });
  })) $("scheduleDialog").close();
});
$("deleteSchedule").addEventListener("click", async () => {
  if (!scheduleEditId || busy || readProblem) return;
  if (scheduleRevision !== revision) { toast("记录已有新修改，请重新打开日程。"); return; }
  const id = scheduleEditId;
  if (await commit("日程已删除", draft => { draft.schedules = draft.schedules.filter(s => s.id !== id); })) $("scheduleDialog").close();
});
$("aiSettingsButton").addEventListener("click", () => void openAiSettings());
aiCompanion = createAiCompanion({ button: $("aiSprite"), drawer: $("aiDrawer"), closeButton: $("closeAiDrawer"), onOpen: () => {
  if (persistence.native && !aiConfig) void readAiConfig().catch(error => { $("aiConnectionStatus").textContent = messageOf(error); });
} });
for (const prompt of document.querySelectorAll("[data-ai-prompt]")) prompt.addEventListener("click", () => {
  $("chatInput").value = prompt.dataset.aiPrompt; $("chatInput").focus();
});
$("aiUndo").addEventListener("click", () => $("undoButton").click());
$("aiConfigForm").addEventListener("input", () => { $("aiConfigSaved").hidden = true; $("aiTestResult").hidden = true; });
$("settingsDialog").addEventListener("close", () => {
  settingsGeneration++; aiConfigLoading = false; aiFormLoaded = false;
  aiTestSequence++; aiConfigTesting = false; $("aiTestResult").hidden = true;
  $("aiApiKey").value = ""; aiConfigSnapshot = JSON.stringify(aiConfigValues());
});
for (const tab of document.querySelectorAll("[data-settings-tab]")) {
  tab.addEventListener("click", () => void selectSettingsPanel(tab.dataset.settingsTab));
  tab.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll("[data-settings-tab]")];
    const index = tabs.indexOf(tab);
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    void selectSettingsPanel(tabs[next].dataset.settingsTab); tabs[next].focus();
  });
}
$("testAiConfig").addEventListener("click", async () => {
  if (!persistence.native || busy || aiConfigLoading || aiConfigSaving || aiConfigTesting) return;
  if (!$("aiConfigForm").reportValidity()) return;
  const config = aiConfigValues(), generation = settingsGeneration, sequence = ++aiTestSequence;
  aiConfigTesting = true; renderAiConfigStatus();
  const result = $("aiTestResult");
  result.hidden = false; result.dataset.state = "pending"; result.textContent = "正在测试接口、密钥和模型，最多等待 30 秒…";
  try {
    const tested = await persistence.invoke("test_ai_config", { config });
    if (generation !== settingsGeneration || sequence !== aiTestSequence || !$("settingsDialog").open) return;
    if (!tested || typeof tested.model !== "string" || !Number.isFinite(tested.elapsedMs)) throw new Error("API 测试返回了无效结果，请重试。");
    result.dataset.state = "success";
    result.textContent = `测试成功 · ${tested.model} · ${Math.round(tested.elapsedMs)} ms。当前配置可用${aiConfigDirty() ? "，请保存后用于聊天" : ""}。`;
  } catch (error) {
    if (generation !== settingsGeneration || sequence !== aiTestSequence || !$("settingsDialog").open) return;
    result.dataset.state = "error"; result.textContent = `测试失败：${messageOf(error)}`;
  } finally {
    if (sequence === aiTestSequence) { aiConfigTesting = false; renderAiConfigStatus(); }
  }
});
$("reminderSoundEnabled").addEventListener("change", renderReminderSoundControls);
$("previewReminderSound").addEventListener("click", async () => {
  if (!persistence.native || busy || soundPreviewing || !$("reminderSoundEnabled").checked) return;
  soundPreviewing = true; renderReminderSoundControls(); $("soundPreviewError").hidden = true;
  try { await persistence.invoke("preview_reminder_sound", { sound: $("reminderSound").value }); }
  catch (error) { $("soundPreviewError").textContent = `无法试听：${messageOf(error)}`; $("soundPreviewError").hidden = false; }
  finally { soundPreviewing = false; renderReminderSoundControls(); }
});
$("reloadAiConfig").addEventListener("click", async () => {
  if (aiConfigLoading || aiConfigSaving || aiConfigTesting) return;
  if (aiConfigSnapshot !== JSON.stringify(aiConfigValues()) && !(await confirmAction("重新读取 AI 配置？", "当前填写的配置尚未保存，重新读取会放弃这些修改。", { accept: "重新读取" }))) return;
  const generation = settingsGeneration;
  aiConfigLoading = true; renderAiConfigStatus();
  try {
    const config = await readAiConfig({ accept: () => generation === settingsGeneration && $("settingsDialog").open });
    if (config) { fillAiConfig(config); aiFormLoaded = true; $("aiConfigError").hidden = true; $("aiConfigSaved").hidden = true; }
  } catch (error) { if (generation === settingsGeneration) { $("aiConfigError").textContent = messageOf(error); $("aiConfigError").hidden = false; } }
  finally { if (generation === settingsGeneration) { aiConfigLoading = false; renderAiConfigStatus(); } }
});
$("aiConfigForm").addEventListener("submit", async event => {
  event.preventDefault(); if (!persistence.native || aiConfigLoading || aiConfigSaving || aiConfigTesting || busy) return;
  const values = aiConfigValues();
  if (!values.baseUrl || !values.model) { $("aiConfigForm").reportValidity(); return; }
  aiConfigSaving = true; renderAiConfigStatus(); $("aiConfigError").hidden = true; $("aiConfigSaved").hidden = true;
  let saved = false;
  try {
    aiConfigReadSequence++;
    await persistence.invoke("ai_save_config", values); saved = true;
    $("aiApiKey").value = ""; fillAiConfig(await readAiConfig()); aiFormLoaded = true;
    $("aiConfigSaved").textContent = "已保存到 ~/.config/ai.yml，原配置已备份。"; $("aiConfigSaved").hidden = false;
    toast("AI 配置已保存。");
  } catch (error) { $("aiConfigError").textContent = (saved ? "配置已写入，但重新读取失败：" : "") + messageOf(error); $("aiConfigError").hidden = false; }
  finally { aiConfigSaving = false; renderAiConfigStatus(); }
});
$("chatForm").addEventListener("submit", event => void sendChat(event));
$("chatInput").addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); $("chatForm").requestSubmit(); }
});
$("devtoolsToggle").addEventListener("click", async () => {
  if (!persistence.native || !runtime.devMode) return;
  try { const open = await persistence.invoke("window_toggle_devtools"); $("devtoolsToggle").setAttribute("aria-pressed", String(Boolean(open))); }
  catch (error) { toast(messageOf(error)); }
});
$("sortSelect").addEventListener("change", (e) => {
  sortBy = e.target.value;
  renderTasks();
  renderStatus();
});
$("prevMonth").addEventListener("click", () => changeMonth(-1));
$("nextMonth").addEventListener("click", () => changeMonth(1));
$("menuToggle").addEventListener("click", () => {
  const open = $("app").classList.toggle("nav-open");
  $("sidebar").inert = !open;
  $("menuToggle").setAttribute("aria-expanded", String(open));
  if (open) $("searchTrigger").focus();
});
$("navScrim").addEventListener("click", () => {
  closeNav();
  $("menuToggle").focus();
});
window.addEventListener("resize", () => {
  if (innerWidth > 580) {
    $("sidebar").inert = false;
    closeNav();
  } else if (!$("app").classList.contains("nav-open"))
    $("sidebar").inert = true;
  scheduleMaximizedRefresh();
});
for (const id of ["taskTitle", "taskTime", "taskDate", "taskReminder", "projectName"])
  $(id).addEventListener("input", () => {
    $(id).setCustomValidity("");
    $("taskTime").setCustomValidity("");
  });
$("taskForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (busy) return;
  if ($("taskReminder").value && !validLocalDateTime($("taskReminder").value)) {
    $("taskReminder").setCustomValidity("该本地时间不存在，请选择其他提醒时间。"); $("taskReminder").reportValidity(); return;
  }
  const values = taskValues();
  values.title = values.title.trim();
  if (!values.title) {
    $("taskTitle").setCustomValidity("请填写任务名称，不能只有空格。");
    $("taskTitle").reportValidity();
    return;
  }
  if (values.time && !values.date) {
    $("taskTime").setCustomValidity("设置时间前，请先选择截止日期。");
    $("taskTime").reportValidity();
    return;
  }
  if (!validDate(values.date)) {
    $("taskDate").setCustomValidity("请选择有效的截止日期。");
    $("taskDate").reportValidity();
    return;
  }
  if (editorRevision !== revision) {
    toast("记录已在另一处更新，请关闭并重新打开编辑，避免覆盖新内容。");
    return;
  }
  const editing = editId;
  const saved = await commit(
    editing ? "任务已更新" : "新任务已记下",
    (draft) => {
      if (editing) {
        const task = draft.tasks.find((t) => t.id === editing);
        if (!task) throw new Error("任务已不存在，请重新打开。");
        Object.assign(task, values);
      } else
        draft.tasks.push({
          ...values,
          id: uid(),
          done: false,
          created: Date.now(),
          completedAt: null,
        });
    },
  );
  if (saved) $("taskDialog").close();
});
$("deleteTask").addEventListener("click", async () => {
  if (!editId || busy) return;
  if (editorRevision !== revision) {
    toast("记录已更新，请重新打开任务。");
    return;
  }
  const id = editId;
  if (
    await commit("任务已删除", (draft) => {
      draft.tasks = draft.tasks.filter((t) => t.id !== id);
    })
  )
    $("taskDialog").close();
});
$("projectForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (busy) return;
  if (projectEditId === getDefaultProjectId(state)) return;
  const name = $("projectName").value.trim();
  if (
    !name ||
    state.projects.some((p) => p.id !== projectEditId && p.name === name)
  ) {
    $("projectName").setCustomValidity(
      name ? "已经有同名清单，换一个名字吧。" : "请填写清单名称。",
    );
    $("projectName").reportValidity();
    return;
  }
  if (editorRevision !== revision) {
    toast("记录已更新，请重新打开清单编辑。");
    return;
  }
  const id = projectEditId || uid(),
    editing = Boolean(projectEditId),
    color = $("projectColor").value;
  if (
    await commit(editing ? "清单已更新" : "新清单已创建", (draft) => {
      if (editing)
        Object.assign(
          draft.projects.find((p) => p.id === id),
          { name, color },
        );
      else draft.projects.push({ id, name, color });
    })
  ) {
    $("projectDialog").close();
    setView("project:" + id);
  }
});
$("deleteProject").addEventListener("click", async () => {
  if (busy || !projectEditId) return;
  if (projectEditId === getDefaultProjectId(state)) { toast("默认清单不能删除。"); return; }
  if (state.projects.length < 2) {
    toast("至少保留一个清单。");
    return;
  }
  if (editorRevision !== revision) {
    toast("记录已更新，请重新打开清单编辑。");
    return;
  }
  const id = projectEditId,
    p = state.projects.find((p) => p.id === id),
    count = state.tasks.filter((t) => t.project === id).length;
  const options = state.projects
    .filter((p) => p.id !== id)
    .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
    .join("");
  const transfer = await confirmAction(
    "删除这个清单？",
    `将删除「${p.name}」。${count ? `${count} 项任务（含已完成）会移到你选择的清单，任务不会被删除。` : "这个清单没有任务。"}`,
    {
      accept: "删除并移交",
      extra: count
        ? `<div class="field"><label for="reassignProject">将任务移到</label><select id="reassignProject">${options}</select></div>`
        : "",
    },
  );
  if (!transfer) return;
  const to =
    typeof transfer === "string"
      ? transfer
      : state.projects.find((p) => p.id !== id).id;
  if (
    await commit("清单已删除，任务已妥善保留", (draft) => {
      draft.projects = draft.projects.filter((p) => p.id !== id);
      for (const t of draft.tasks) if (t.project === id) t.project = to;
    })
  ) {
    $("projectDialog").close();
    setView("project:" + to);
  }
});
$("settingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!persistence.native || busy) return;
  const next = settingsValues();
  const baseline = JSON.parse(settingsSnapshot || "{}");
  for (const key of Object.keys(next)) if (next[key] === baseline[key]) next[key] = settings[key];
  if (!next.globalShortcut) {
    $("settingsError").textContent = "请填写带修饰键的快捷键，例如 Alt+M。";
    $("settingsError").hidden = false;
    return;
  }
  busy = true;
  freezeForms();
  $("saveSettings").disabled = true;
  $("saveSettings").textContent = "正在保存…";
  lastSave = (async () => {
    try {
      settings = await persistence.saveSettings(next);
      let runtimeWarning = "";
      try {
        runtime = (await persistence.invoke("load_state")).runtime;
      } catch (error) {
        runtimeWarning = `；暂时无法重新确认桌面状态：${messageOf(error)}`;
      }
      $("globalShortcut").value = settings.globalShortcut;
      $("closeToTray").checked = settings.closeToTray;
      $("startAtLogin").checked = settings.startAtLogin;
      $("silentStart").checked = settings.silentStart;
      $("reminderSoundEnabled").checked = settings.reminderSoundEnabled;
      $("reminderSound").value = settings.reminderSound;
      settingsSnapshot = JSON.stringify(settingsValues());
      toast("设置已保存" + runtimeWarning);
      if (!aiConfigDirty()) $("settingsDialog").close();
    } catch (error) {
      $("settingsError").textContent =
        `未能保存设置，原设置仍然有效：${messageOf(error)}`;
      $("settingsError").hidden = false;
    } finally {
      busy = false;
      $("saveSettings").disabled = false;
      $("saveSettings").textContent = "保存设置";
      renderStatus();
    }
  })();
  await lastSave;
});
$("confirmAccept").addEventListener("click", () => finishConfirm(true));
$("confirmCancel").addEventListener("click", () => finishConfirm(false));
$("confirmClose").addEventListener("click", () => finishConfirm(false));
$("undoButton").addEventListener("click", () => {
  if (busy) return;
  const action = undoAction;
  undoAction = null;
  if (action) void action();
});
$("loadDemo").addEventListener("click", loadDemo);
$("clearDemo").addEventListener("click", async () => {
  if (!state.sample || busy) return;
  if (
    await confirmAction(
      "清空示例任务？",
      "将移除当前所有任务（包括在示例中新增或修改的任务），保留清单。现有记录会先备份。",
      { accept: "备份并清空" },
    )
  ) {
    if (
      await commit(
        "示例任务已清空，开始记录自己的日常吧",
        (draft) => {
          draft.tasks = [];
          draft.sample = false;
        },
        { imported: true, undoable: false },
      )
    )
      if (!isDirty($("settingsDialog"))) $("settingsDialog").close();
  }
});
$("exportData").addEventListener("click", exportData);
$("exportOriginal").addEventListener("click", () => {
  if (persistence.raw !== null)
    downloadJSON(persistence.raw, `拾序原始记录-${todayKey()}.json`);
});
$("importData").addEventListener("click", async () => {
  if (busy) return;
  if (persistence.native) {
    try {
      const json = await persistence.invoke("import_from_file");
      if (json !== null) await prepareImport(json);
    } catch (error) {
      toast(`导入失败：${messageOf(error)}`);
    }
  } else {
    $("importFile").value = "";
    $("importFile").click();
  }
});
$("importFile").addEventListener(
  "change",
  () => void importFile($("importFile").files?.[0]),
);
$("restoreBackup").addEventListener("click", async () => {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    if (raw === null) {
      toast("未找到上一份备份。");
      return;
    }
    await prepareImport(raw, "恢复上一份备份？");
  } catch (error) {
    toast(messageOf(error));
  }
});

// Capture app shortcuts before Monaco or editable fields handle the same keys.
document.addEventListener("keydown", (e) => {
  const key = e.key.toLowerCase();
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.isComposing || !["n", "i"].includes(key)) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat || !ready || document.querySelector("dialog[open]:not(#aiDrawer)")) return;
  if (key === "n") {
    if (busy || readProblem) return;
    aiCompanion?.close();
    closeNav();
    openTask();
  } else {
    closeNav();
    aiCompanion?.open();
    $("chatInput").focus({ preventScroll: true });
  }
}, { capture: true });

document.addEventListener("keydown", (e) => {
  const dialog = document.querySelector("dialog[open]"),
    typing =
      e.target instanceof Element &&
      (e.target.matches('input,textarea,select,[contenteditable="true"]') || Boolean(e.target.closest('.monaco-editor')));
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (!dialog) openSearch();
    else if (dialog === $("searchDialog")) $("searchInput").focus();
    return;
  }
  if (
    (e.ctrlKey || e.metaKey) &&
    e.key === "Enter" &&
    $("taskDialog").open &&
    !$("confirmDialog").open
  ) {
    e.preventDefault();
    $("taskForm").requestSubmit();
    return;
  }
  if (
    e.key === "Escape" &&
    $("app").classList.contains("nav-open") &&
    !dialog
  ) {
    closeNav();
    $("menuToggle").focus();
  }
  if (
    !typing &&
    !dialog &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    e.key.toLowerCase() === "n"
  ) {
    e.preventDefault();
    if (view === "schedule") openSchedule();
    else if (view !== "chat" && view !== "statistics") openTask();
  }
  if (e.key === "Tab" && $("app").classList.contains("nav-open") && !dialog) {
    const focusable = [
      ...$("sidebar").querySelectorAll("button:not([disabled]),input"),
    ];
    const first = focusable[0],
      last = focusable.at(-1);
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last?.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first?.focus();
    }
  }
  if (
    e.target.matches?.('#filterAll,#filterHigh') &&
    ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)
  ) {
    e.preventDefault();
    const next =
      e.key === "Home"
        ? "all"
        : e.key === "End"
          ? "high"
          : priorityFilter === "all"
            ? "high"
            : "all";
    priorityFilter = next;
    renderTasks();
    $(next === "all" ? "filterAll" : "filterHigh").focus();
  }
});
for (const dialog of document.querySelectorAll("dialog:not(#aiDrawer)")) {
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    if (dialog === $("confirmDialog")) finishConfirm(false);
    else void requestClose(dialog);
  });
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) {
      const r = dialog.getBoundingClientRect();
      if (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      ) {
        if (dialog === $("confirmDialog")) finishConfirm(false);
        else void requestClose(dialog);
      }
    }
  });
}
window.addEventListener("storage", (e) => {
  if (persistence.native || (e.key !== STORAGE_KEY && e.key !== null)) return;
  try {
    const updated = persistence.acceptExternal(
      e.key === null ? null : e.newValue,
    );
    state = ensureDefaultProject(updated || makeEmpty());
    revision++;
    undoAction = null;
    persistenceOK = true;
    readProblem = false;
    loadError = "";
    if (
      view.startsWith("project:") &&
      !state.projects.some((p) => view === "project:" + p.id)
    )
      view = "all";
    render();
    toast("已读取此浏览器另一窗口的修改；正在编辑的内容需重新打开后保存。");
  } catch (error) {
    readProblem = true;
    persistence.writable = false;
    persistence.raw = e.newValue;
    persistence.expectedRaw = e.newValue;
    loadError = `另一窗口写入的记录无法读取，原始数据已保留。${messageOf(error)}`;
    renderStatus();
  }
});
let lastDay = todayKey();
window.addEventListener("focus", () => {
  if (todayKey() !== lastDay) {
    lastDay = todayKey();
    render();
  }
  void refreshMaximized();
});
window.addEventListener("pagehide", event => { if (!event.persisted) chatFeedback.stop(); });
window.addEventListener("beforeunload", (e) => {
  if (busy || textEditor?.isDirty() || [...document.querySelectorAll("dialog[open]")].some(isDirty)) {
    e.preventDefault();
    e.returnValue = "";
  }
});
let quitRequested = false;
let maximized = false;
function renderWindowControls() {
  document.body.classList.toggle("is-native", persistence.native);
  document.body.classList.toggle("is-electron", Boolean(window.electronAPI));
  $("windowControls").classList.toggle("is-native", persistence.native);
  $("windowControls").hidden = !persistence.native;
  document.body.classList.toggle("is-maximized", persistence.native && maximized);
  $("winToggleMax").innerHTML = icon(maximized ? "winRestore" : "winMax");
  $("winToggleMax").setAttribute("aria-label", maximized ? "还原" : "最大化");
  $("winToggleMax").title = maximized ? "还原" : "最大化";
  $("devtoolsToggle").hidden = !persistence.native || runtime.devMode !== true;
}
async function refreshMaximized() {
  if (!persistence.native) return;
  try {
    maximized = await persistence.invoke("window_is_maximized");
    renderWindowControls();
  } catch {}
}
let maximizedRefreshTimer = 0;
function scheduleMaximizedRefresh() {
  clearTimeout(maximizedRefreshTimer);
  maximizedRefreshTimer = setTimeout(() => void refreshMaximized(), 250);
}
$("winMinimize").addEventListener("click", () => {
  if (persistence.native)
    persistence.invoke("window_minimize").catch((e) => toast(messageOf(e)));
});
$("winToggleMax").addEventListener("click", async () => {
  if (!persistence.native) return;
  try {
    await persistence.invoke("window_toggle_maximize");
    await refreshMaximized();
  } catch (error) {
    toast(messageOf(error));
  }
});
document.querySelector(".topbar").addEventListener("dblclick", (event) => {
  // Draggable Electron regions are handled by the OS; the breadcrumb is a
  // non-draggable hit target so that its double-click can reach the renderer.
  if (!window.electronAPI || event.button !== 0 || !event.target.closest(".breadcrumb") || event.target.closest("button, input, select, textarea, a")) return;
  event.preventDefault();
  $("winToggleMax").click();
});
$("winClose").addEventListener("click", () => {
  if (persistence.native)
    persistence.invoke("window_close").catch((e) => toast(messageOf(e)));
});
async function handleQuit() {
  if (quitRequested) return;
  quitRequested = true;
  try {
    await lastSave;
    if (textEditor?.isDirty()) await textEditor.flush();
    const dirty = Boolean(textEditor?.isDirty()) || [...document.querySelectorAll("dialog[open]")].some(isDirty);
    if (
      dirty &&
      !(await confirmAction(
        "退出拾序？",
        "编辑器中还有未保存的修改，退出会丢弃这些修改。",
        { accept: "放弃修改并退出" },
      ))
    )
      return;
    await persistence.invoke("quit_app");
  } catch (error) {
    toast(`暂时无法退出：${messageOf(error)}`);
  } finally {
    quitRequested = false;
  }
}
let nativeRefresh = Promise.resolve();
function refreshNativeState() {
  nativeRefresh = nativeRefresh.then(async () => {
    // Never let a delayed external reload replace a renderer save in flight.
    let loaded;
    for (;;) {
      const currentSave = lastSave;
      await currentSave;
      loaded = await persistence.load();
      if (currentSave === lastSave) break;
    }
    const next = ensureDefaultProject(loaded.state || makeEmpty());
    persistence.acceptNative(loaded);
    runtime = loaded.runtime;
    const settingsDirty = $("settingsDialog").open && settingsSnapshot !== JSON.stringify(settingsValues());
    settings = { ...DEFAULT_SETTINGS, ...loaded.settings };
    if ($("settingsDialog").open && !settingsDirty) {
      for (const key of ["globalShortcut", "reminderSound"]) $(key).value = settings[key];
      for (const key of ["closeToTray", "startAtLogin", "silentStart", "reminderSoundEnabled"]) $(key).checked = settings[key];
      settingsSnapshot = JSON.stringify(settingsValues());
      renderReminderSoundControls();
    }
    const changed = JSON.stringify(next) !== JSON.stringify(state);
    if (changed) {
      state = next;
      revision++;
      undoAction = null;
      if (view.startsWith("project:") && !state.projects.some(project => view === `project:${project.id}`)) view = "all";
    }
    readProblem = runtime.storageWritable === false;
    persistenceOK = !readProblem;
    loadError = readProblem ? (runtime.warnings || []).join(" ") : "";
    render();
    if (changed) toast("本地工具已更新记录，当前编辑草稿已保留；保存前请确认最新内容。");
  }).catch(error => { toast(`外部记录刷新失败：${messageOf(error)}。请重新打开应用后再保存。`); });
  return nativeRefresh;
}

export async function boot() {
  $("taskList").innerHTML =
    '<div class="loading-state" role="status">正在读取你的清单…</div>';
  renderStatus();
  try {
    const loaded = await persistence.load();
    state = ensureDefaultProject(loaded.state || makeEmpty());
    if (persistence.native) persistence.acceptNative(loaded);
    settings = { ...DEFAULT_SETTINGS, ...loaded.settings };
    runtime = loaded.runtime;
    readProblem = runtime.storageWritable === false;
    loadError = readProblem
      ? (runtime.warnings || []).join(" ") ||
        "无法读取原始记录。写入已暂停，请在设置中恢复备份。"
      : "";
    if (!readProblem && (runtime.warnings || []).length)
      toast(runtime.warnings.join(" "));
  } catch (error) {
    readProblem = true;
    persistenceOK = false;
    loadError = `无法读取本地记录，原始文件不会被覆盖。${messageOf(error)}`;
  }
  view = readLastNavigation(state.projects);
  try {
    const savedMode = localStorage.getItem("shixu-task-view-v1");
    if (["list", "grid", "text"].includes(savedMode)) taskViewMode = savedMode;
  } catch {}
  ready = true;
  render();
  $("sidebarScroll").querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" });
  renderWindowControls();
  void refreshMaximized();
  closeNav();
  $("storageHelp").textContent = persistence.native
    ? "任务保存在本机应用数据目录。可以在设置中导出 JSON 备份。"
    : "任务保存在当前浏览器的本地存储中。清除浏览器数据会移除这些记录。";
  if (persistence.native) {
    try {
      await persistence.listen("new-task", async () => {
        const open = document.querySelector("dialog[open]");
        if (open) {
          if (open === $("taskDialog")) {
            $("taskTitle").focus();
            return;
          }
          await requestClose(open);
          if (open.open) return;
        }
        openTask();
      });
      await persistence.listen("quit-requested", handleQuit);
      await persistence.listen("state-changed", () => void refreshNativeState());
      await persistence.listen("settings-changed", () => void refreshNativeState());
      // Catch changes that arrived between initial loading and event subscription.
      void refreshNativeState();
      await persistence.listen("reminder", event => {
        const reminder = event.payload || {};
        toast(`${reminder.kind === "schedule" ? "日程" : "待办"}提醒：${reminder.title || "时间到了"}`);
      });
      await persistence.listen("native-warning", (event) => {
        const warning =
          typeof event.payload === "string"
            ? event.payload
            : JSON.stringify(event.payload);
        runtime.warnings = [...(runtime.warnings || []), warning];
        toast(warning);
        $("runtimeWarnings").textContent = runtime.warnings.join(" ");
      });
    } catch (error) {
      toast(`桌面事件连接失败：${messageOf(error)}`);
    }
  }
}
export const booted = boot();
