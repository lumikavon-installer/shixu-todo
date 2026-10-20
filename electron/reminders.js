const path = require("node:path");
const { createHash } = require("node:crypto");
const { readFileGuarded, decodeUtf8, atomicWrite } = require("./native-files.js");

const CATCHUP_MS = 24 * 60 * 60 * 1000;
const LEDGER_LIMIT = 5 * 1024 * 1024;
function localStartTime(value) {
  const parts = typeof value === "string" && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!parts) return NaN;
  const date = new Date(value);
  const actual = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()];
  // Date chooses the earliest instant for a repeated local time. Reject its
  // forward normalization of nonexistent times (including DST gaps).
  return actual.every((part, index) => part === Number(parts[index + 1])) ? date.getTime() : NaN;
}
function dueReminders(state, now) {
  const result = [];
  const add = (kind, item, due) => {
    if (item.done || !Number.isFinite(due) || due > now || due < now - CATCHUP_MS) return;
    const key = createHash("sha256").update(JSON.stringify([kind, item.id, due])).digest("hex");
    result.push({ key, kind, id: item.id, title: item.title, dueAt: new Date(due).toISOString() });
  };
  for (const task of state?.tasks || []) {
    if (task.reminderAt) add("task", task, Date.parse(task.reminderAt));
  }
  for (const schedule of state?.schedules || []) {
    if (Number.isInteger(schedule.reminderMinutes) && schedule.reminderMinutes >= 0) {
      add("schedule", schedule, localStartTime(schedule.start) - schedule.reminderMinutes * 60000);
    }
  }
  return result.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
}

function createReminderScheduler({ directory, getState, notify, emit, warn = () => {}, now = Date.now, intervalMs = 15000 }) {
  const file = path.join(directory, "reminders.ledger.json");
  let entries = {};
  let timer = null;
  let blocked = false;
  try {
    const buffer = readFileGuarded(file, LEDGER_LIMIT);
    if (buffer !== null) {
      const parsed = JSON.parse(decodeUtf8(buffer));
      if (parsed.version !== 1 || !parsed.entries || Array.isArray(parsed.entries) ||
          typeof parsed.entries !== "object" ||
          Object.entries(parsed.entries).some(([key, value]) => !/^[a-f0-9]{64}$/.test(key) ||
            !Number.isSafeInteger(value) || value < 0)) throw new Error("提醒去重记录格式无效");
      entries = parsed.entries;
    }
  } catch {
    blocked = true;
    warn("提醒去重记录无法读取，已暂停提醒以避免重复通知。原始记录已保留。");
  }

  function tick() {
    if (blocked) return [];
    const time = now();
    const pending = dueReminders(getState(), time).filter((item) => !Object.hasOwn(entries, item.key));
    const next = Object.fromEntries(Object.entries(entries).filter(([, delivered]) => delivered >= time - CATCHUP_MS));
    for (const item of pending) next[item.key] = time;
    if (JSON.stringify(next) !== JSON.stringify(entries)) {
      try {
        const raw = JSON.stringify({ version: 1, entries: next });
        if (Buffer.byteLength(raw, "utf8") > LEDGER_LIMIT) throw new Error("提醒去重记录达到限额");
        atomicWrite(file, raw);
      }
      catch {
        warn("提醒去重记录未能保存，本轮提醒已暂停；应用将稍后重试。");
        return [];
      }
      // Record before callbacks: crashes/reentrant ticks must not duplicate delivery.
      entries = next;
    }
    for (const item of pending) {
      try { emit(item); } catch { warn("提醒事件未能送达窗口。"); }
      try { notify(item); } catch { warn("系统通知不可用，请留意应用中的提醒。"); }
    }
    return pending;
  }
  function start() {
    if (timer) return;
    tick();
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
  }
  function stop() { clearInterval(timer); timer = null; }
  return { tick, start, stop };
}

module.exports = { CATCHUP_MS, dueReminders, createReminderScheduler };
