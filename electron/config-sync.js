const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");

const fields = ["globalShortcut", "closeToTray", "silentStart", "reminderSoundEnabled", "reminderSound"];
function portable(settings) { return Object.fromEntries(fields.map(key => [key, settings[key]])); }
function digest(value) {
  const canonical = Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
function merge(current, value, expected) {
  if (digest(portable(current)) !== expected) throw new Error("SYNC_LOCAL_CHANGED");
  if (!value || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some(key => !(key in value)) ||
      typeof value.globalShortcut !== "string" || !value.globalShortcut.trim() || value.globalShortcut.length > 64 ||
      !["system", "alarm", "gentle"].includes(value.reminderSound) ||
      ["closeToTray", "silentStart", "reminderSoundEnabled"].some(key => typeof value[key] !== "boolean")) throw new Error("SYNC_CONFIG");
  return { ...current, ...portable(value) };
}
function fixedCode(error) {
  const code = typeof error === "string" ? error : error?.message;
  return /^(SYNC|AGENT)_[A-Z_]+$/.test(code) ? code : "SYNC_CONFIG";
}
function createConfigSync({ executable, stateDir, read, apply, aiRead, aiApply, onError }) {
  const child = spawn(executable, [stateDir], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const pending = new Map();
  let sequence = 0, failure = null, buffer = "", closing = null;
  const exited = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  function fail(code) {
    failure = code;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(code)); }
    pending.clear();
    onError(code);
  }
  function send(value) {
    if (failure || !child.stdin.writable) throw new Error(failure || "SYNC_BRIDGE_UNAVAILABLE");
    child.stdin.write(`${JSON.stringify(value)}\n`);
  }
  child.on("error", () => fail("SYNC_BRIDGE_MISSING"));
  child.on("exit", () => { if (!failure) fail("SYNC_BRIDGE_UNAVAILABLE"); });
  child.stdin.on("error", () => fail("SYNC_BRIDGE_UNAVAILABLE"));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    if (closing) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 1_048_576) { fail("SYNC_CONFIG"); child.kill(); return; }
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try {
        const message = JSON.parse(line);
        if (message.kind === "adapter") {
          let response;
          try {
            // Synchronous callbacks share Electron's normal settings transaction.
            const ai = message.config_id === "ai";
            if (message.config_id && !["ai", "preferences"].includes(message.config_id)) throw new Error("SYNC_CONFIG");
            const value = message.action === "read" ? (ai ? aiRead() : portable(read())) : message.action === "apply" ? (ai ? aiApply(message.value, message.expected) : apply(message.value, message.expected)) : (() => { throw new Error("SYNC_CONFIG"); })();
            response = { kind: "response", id: message.id, value: value ?? null };
          } catch (error) { response = { kind: "response", id: message.id, error: fixedCode(error) }; }
          send(response);
        } else if (message.kind === "result") {
          const request = pending.get(message.id);
          if (!request) continue;
          pending.delete(message.id); clearTimeout(request.timer);
          if (message.error) request.reject(new Error(fixedCode(message.error)));
          else request.resolve(message.value);
        }
      } catch { fail("SYNC_CONFIG"); child.kill(); return; }
    }
  });
  function invoke({ action, enabled, configId = "preferences" } = {}) {
    if (!["preferences", "ai"].includes(configId)) return Promise.reject(new Error("SYNC_CONFIG"));
    if (!["status", "run", "enable", "auto", "changed"].includes(action) || (["enable", "auto"].includes(action) && typeof enabled !== "boolean")) return Promise.reject(new Error("SYNC_CONFIG"));
    if (failure) return Promise.reject(new Error(failure));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      // The manager can spend up to 600 seconds on a manual run. Commands are
      // serialized by the helper, so subsequent requests can wait behind it.
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("SYNC_BUSY")); }, 630_000);
      pending.set(id, { resolve, reject, timer });
      try { send({ kind: "command", id, action, enabled, config_id: configId }); }
      catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  }
  return { invoke, localChanged: (configId = "preferences") => invoke({ action: "changed", configId }).catch(error => onError(fixedCode(error))),
    close: () => {
      if (closing) return closing;
      failure = "SYNC_BRIDGE_UNAVAILABLE";
      // EOF lets the helper drop its last SyncHandle and remove its own socket.
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      timer.unref();
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(failure)); }
      pending.clear();
      closing = exited.finally(() => clearTimeout(timer));
      return closing;
    } };
}
module.exports = { createConfigSync, portable, digest, merge };
