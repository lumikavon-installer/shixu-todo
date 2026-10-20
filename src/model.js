/** Read v1 without writing, migrate to v2 in memory, and reject unknown versions. */
export const CURRENT_VERSION = 2;
export const STORAGE_KEY = "shixu-todo-v1";
export const SETTINGS_KEY = "shixu-settings-v1";
export const BACKUP_KEY = `${STORAGE_KEY}-backup`;
export const MIGRATION_BACKUP_KEY = `${STORAGE_KEY}-migration-v1-backup`;
export const MAX_BYTES = 5 * 1024 * 1024;
export const COLORS = ["blue", "green", "ochre", "gray"];
export const DEFAULT_PROJECT_ID = "default";
const DEFAULT_PROJECT_NAME = "默认清单";
// No schema marker is added: preserve the v1/v2 JS/native validation contract.
// A legacy project occupying a reserved ID is never renamed or reassigned.
const defaultProjectIds = Array.from({ length: 101 }, (_, index) =>
  index === 0 ? DEFAULT_PROJECT_ID : `${DEFAULT_PROJECT_ID}-${index}`);
function findDefaultProject(state) {
  // An exact reserved-ID/name/color match is adopted unchanged on reload.
  // Same-name lists at arbitrary user IDs are not treated as the fixed list.
  const projects = new Map(state.projects.map((project) => [project.id, project]));
  return defaultProjectIds.map((id) => projects.get(id)).find((project) =>
    project?.name === DEFAULT_PROJECT_NAME && project.color === "gray");
}
/** Resolve the fixed list after ensureDefaultProject; never assume projects[0]. */
export function getDefaultProjectId(state) {
  const project = findDefaultProject(state);
  if (!project) throw new Error("缺少默认清单，请先补全默认清单。");
  return project.id;
}
/** Explicit domain migration, deliberately separate from strict parsing. */
export function ensureDefaultProject(input) {
  const state = normalizeState(input);
  if (findDefaultProject(state)) return state;
  if (state.projects.length >= 100)
    throw new Error("清单已达 100 个，无法安全添加默认清单；请先自行整理清单，原记录未修改。");
  const ids = new Set(state.projects.map((project) => project.id));
  const id = defaultProjectIds.find((candidate) => !ids.has(candidate));
  state.projects.unshift({ id, name: DEFAULT_PROJECT_NAME, color: "gray" });
  // Recheck the total byte budget as well as the project-count invariant.
  return normalizeState(state);
}
export const pad = (n) => String(n).padStart(2, "0");
export const dateKey = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseDate = (s) => new Date(`${s}T12:00:00`);
export const todayKey = () => dateKey(new Date());
export const offsetDate = (n, base = todayKey()) => {
  const d = parseDate(base);
  d.setDate(d.getDate() + n);
  return dateKey(d);
};
export const uid = () =>
  globalThis.crypto?.randomUUID?.() ||
  `id-${Date.now()}-${Math.random().toString(36).slice(2)}`;
export const weekday = (d) =>
  ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][
    parseDate(d).getDay()
  ];
export const clone = (value) => JSON.parse(JSON.stringify(value));
export function validDate(s) {
  return (
    s === "" ||
    (typeof s === "string" &&
      /^[1-9]\d{3}-\d{2}-\d{2}$/.test(s) &&
      !isNaN(parseDate(s)) &&
      dateKey(parseDate(s)) === s)
  );
}
const object = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const string = (x, min, max) =>
  typeof x === "string" && x.length >= min && x.length <= max;
const hasOnlyKeys = (value, keys) =>
  Object.keys(value).every((key) => keys.includes(key));
const validId = (id) =>
  string(id, 1, 128) &&
  id.trim().length > 0 &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(id);
export function validTimestamp(value) {
  if (typeof value !== "string" || value.length > 64) return false;
  const match =
    /^([1-9]\d{3}-\d{2}-\d{2})[Tt]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  return Boolean(
    match && validDate(match[1]) && Number.isFinite(Date.parse(value)),
  );
}
export function validLocalDateTime(value) {
  const valid = (
    typeof value === "string" &&
    /^[1-9]\d{3}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(value) &&
    validDate(value.slice(0, 10))
  );
  if (!valid) return false;
  // Local clocks skip some times when daylight saving begins. Do not silently
  // normalize a requested 02:30 reminder into 03:30.
  const local = new Date(`${value}:00`);
  return Number.isFinite(local.getTime()) && dateKey(local) === value.slice(0, 10) &&
    `${pad(local.getHours())}:${pad(local.getMinutes())}` === value.slice(11);
}
export function normalizeState(input) {
  const fail = (text) => {
    throw new Error(`数据格式有误：${text}`);
  };
  if (!object(input)) fail("应为一个 JSON 对象。");
  if (input.version !== 1 && input.version !== CURRENT_VERSION)
    fail("仅支持版本 1 和 2，未知版本不会覆盖现有记录。");
  const legacy = input.version === 1;
  if (
    !hasOnlyKeys(input, [
      "version", "projects", "tasks", "sample",
      ...(legacy ? [] : ["schedules"]),
    ])
  )
    fail("包含无法识别的字段，请勿导入其他应用的文件。");
  if (
    !Array.isArray(input.projects) ||
    input.projects.length < 1 ||
    input.projects.length > 100
  )
    fail("清单数量应为 1 至 100 个。");
  if (!Array.isArray(input.tasks) || input.tasks.length > 10000)
    fail("任务不能超过 10000 项。");
  if (input.sample !== undefined && typeof input.sample !== "boolean")
    fail("示例标记无效。");
  const projects = input.projects.map((p) => {
    if (
      !object(p) ||
      !validId(p.id) ||
      !hasOnlyKeys(p, ["id", "name", "color"]) ||
      !string(p.name, 1, 24) ||
      !p.name.trim() ||
      !COLORS.includes(p.color)
    )
      fail("清单名称、标记或编号无效。");
    return { id: p.id, name: p.name.trim(), color: p.color };
  });
  if (new Set(projects.map((p) => p.id)).size !== projects.length)
    fail("清单编号重复。");
  const projectIds = new Set(projects.map((p) => p.id));
  const tasks = input.tasks.map((t) => {
    if (
      !object(t) ||
      !validId(t.id) ||
      !hasOnlyKeys(t, [
        "id",
        "title",
        "project",
        "priority",
        "date",
        "time",
        "done",
        "notes",
        "created",
        "completedAt",
        ...(legacy ? [] : ["reminderAt"]),
      ]) ||
      !string(t.title, 1, 120) ||
      !t.title.trim()
    )
      fail("任务名称或编号无效。");
    if (!projectIds.has(t.project)) fail("任务引用了不存在的清单。");
    if (
      !["normal", "high", "low"].includes(t.priority) ||
      typeof t.done !== "boolean"
    )
      fail("任务优先级或完成状态无效。");
    if (!string(t.date, 0, 10) || !validDate(t.date)) fail("截止日期无效。");
    if (
      typeof t.time !== "string" ||
      (t.time !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.time)) ||
      (t.time && !t.date)
    )
      fail("截止时间无效，时间必须有对应日期。");
    if (!string(t.notes, 0, 2000)) fail("备注不能超过 2000 字。");
    if (!Number.isSafeInteger(t.created) || t.created < 0)
      fail("创建时间无效。");
    if (
      t.completedAt !== undefined &&
      t.completedAt !== null &&
      !validTimestamp(t.completedAt)
    )
      fail("完成时间无效。");
    if (
      t.reminderAt !== undefined && t.reminderAt !== null &&
      !validTimestamp(t.reminderAt)
    )
      fail("提醒时间必须是带时区的有效 RFC3339 时间戳。");
    return {
      id: t.id,
      title: t.title.trim(),
      project: t.project,
      priority: t.priority,
      date: t.date,
      time: t.time,
      done: t.done,
      notes: t.notes,
      created: t.created,
      completedAt: t.completedAt ?? null,
      reminderAt: t.reminderAt ?? null,
    };
  });
  if (new Set(tasks.map((t) => t.id)).size !== tasks.length)
    fail("任务编号重复。");
  const scheduleInput =
    legacy || input.schedules === undefined ? [] : input.schedules;
  if (!Array.isArray(scheduleInput) || scheduleInput.length > 10000)
    fail("日程不能超过 10000 项。");
  const schedules = scheduleInput.map((s) => {
    if (
      !object(s) ||
      !hasOnlyKeys(s, [
        "id", "title", "start", "end", "notes", "reminderMinutes", "done", "created",
      ]) ||
      !validId(s.id) || !string(s.title, 1, 120) || !s.title.trim()
    )
      fail("日程名称或编号无效。");
    if (!validLocalDateTime(s.start) || !validLocalDateTime(s.end) || s.end <= s.start)
      fail("日程起止时间必须是有效的本地 YYYY-MM-DDTHH:mm，且结束晚于开始。");
    if (!string(s.notes, 0, 2000)) fail("日程备注不能超过 2000 字。");
    if (typeof s.done !== "boolean" || !Number.isSafeInteger(s.created) || s.created < 0)
      fail("日程完成状态或创建时间无效。");
    if (
      s.reminderMinutes !== undefined && s.reminderMinutes !== null &&
      (!Number.isSafeInteger(s.reminderMinutes) || s.reminderMinutes < 0 || s.reminderMinutes > 10080)
    )
      fail("日程提醒分钟数必须为 0 至 10080 的整数或 null。");
    return {
      id: s.id, title: s.title.trim(), start: s.start, end: s.end,
      notes: s.notes, reminderMinutes: s.reminderMinutes ?? null,
      done: s.done, created: s.created,
    };
  });
  if (new Set(schedules.map((s) => s.id)).size !== schedules.length)
    fail("日程编号重复。");
  const result = {
    version: CURRENT_VERSION, projects, tasks, sample: input.sample ?? false, schedules,
  };
  if (
    new TextEncoder().encode(JSON.stringify(result, null, 2)).length > MAX_BYTES
  )
    fail("数据不能超过 5 MiB。");
  return result;
}
// JSON.parse otherwise silently accepts duplicate keys. Walk the already-valid
// syntax with a bounded depth, decoding each key so "id" and "\\u0069d" collide.
function assertUniqueJsonKeys(text) {
  let cursor = 0;
  const whitespace = () => {
    while (/\s/.test(text[cursor] || "") && cursor < text.length) cursor++;
  };
  const readString = () => {
    const start = cursor++;
    while (cursor < text.length) {
      if (text[cursor] === "\\") cursor += 2;
      else if (text[cursor++] === '"') break;
    }
    return JSON.parse(text.slice(start, cursor));
  };
  const value = (depth = 0) => {
    if (depth > 64)
      throw new Error("JSON 嵌套层级过深，请选择拾序导出的备份。");
    whitespace();
    if (text[cursor] === '"') {
      readString();
      return;
    }
    if (text[cursor] === "{") {
      cursor++;
      whitespace();
      const keys = new Set();
      if (text[cursor] === "}") {
        cursor++;
        return;
      }
      while (cursor < text.length) {
        whitespace();
        const key = readString();
        if (keys.has(key)) throw new Error("JSON 包含重复字段，无法安全导入。");
        keys.add(key);
        whitespace();
        cursor++;
        value(depth + 1);
        whitespace();
        if (text[cursor++] === "}") return;
      }
    } else if (text[cursor] === "[") {
      cursor++;
      whitespace();
      if (text[cursor] === "]") {
        cursor++;
        return;
      }
      while (cursor < text.length) {
        value(depth + 1);
        whitespace();
        if (text[cursor++] === "]") return;
      }
    } else {
      while (cursor < text.length && !/[\s,}\]]/.test(text[cursor])) cursor++;
    }
  };
  value();
}
export function parseState(text) {
  if (
    typeof text !== "string" ||
    new TextEncoder().encode(text).length > MAX_BYTES
  )
    throw new Error("文件不能超过 5 MiB。");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("无法读取 JSON，请选择拾序导出的 JSON 备份。");
  }
  assertUniqueJsonKeys(text);
  return normalizeState(data);
}
export function makeEmpty() {
  return {
    version: CURRENT_VERSION,
    projects: [
      { id: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME, color: "gray" },
      { id: "design", name: "产品设计", color: "blue" },
      { id: "work", name: "工作计划", color: "green" },
      { id: "life", name: "日常生活", color: "ochre" },
    ],
    tasks: [],
    schedules: [],
    sample: false,
  };
}
export function makeSeed() {
  const now = Date.now(),
    today = todayKey();
  const rows = [
    [
      "完成桌面端首页设计",
      "design",
      "high",
      0,
      "14:00",
      false,
      "梳理信息层级，完成任务列表和日历区域的设计。",
    ],
    [
      "整理本周项目反馈",
      "work",
      "high",
      -1,
      "",
      false,
      "把需要跟进的意见整理成可执行的小任务。",
    ],
    [
      "和开发同事对齐交互细节",
      "design",
      "normal",
      0,
      "16:00",
      false,
      "重点确认任务完成、编辑和空状态。",
    ],
    ["读 20 页《设计心理学》", "life", "low", 0, "20:30", false, ""],
    ["把散落的灵感整理进笔记", "life", "normal", 0, "", false, ""],
    ["预约周末的运动课程", "life", "low", 0, "", false, ""],
    ["梳理今天的工作安排", "work", "normal", 0, "", true, ""],
    ["晨间散步 20 分钟", "life", "low", 0, "", true, ""],
    ["梳理下一版产品需求", "work", "normal", 1, "10:00", false, ""],
    ["打磨作品集的项目介绍", "design", "normal", 2, "", false, ""],
    ["给家里的植物浇水", "life", "low", 3, "", false, ""],
    [
      "试试一个想了很久的点子",
      "life",
      "low",
      null,
      "",
      false,
      "先记下来，等一个合适的时机。",
    ],
  ];
  return {
    ...makeEmpty(),
    tasks: rows.map((r, i) => ({
      id: uid(),
      title: r[0],
      project: r[1],
      priority: r[2],
      date: r[3] === null ? "" : offsetDate(r[3], today),
      time: r[4],
      done: r[5],
      notes: r[6],
      created: now - i * 1000,
      completedAt: r[5] ? new Date().toISOString() : null,
      reminderAt: null,
    })),
    sample: true,
  };
}
