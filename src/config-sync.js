// The same UI drives Tauri and Electron; credentials stay in the native bridge.
const errorCodes = new Set(["SYNC_LOCAL_CHANGED", "SYNC_CONFIG", "AGENT_UNAVAILABLE", "AGENT_PROTOCOL", "SYNC_BUSY", "SYNC_FILE_TOO_LARGE", "SYNC_CALLBACK", "SYNC_APPLICATION_OFFLINE", "SYNC_FAILED", "SYNC_VAULT", "SYNC_SETTINGS", "SYNC_DISABLED", "SYNC_NOT_CONFIGURED", "SYNC_ITEM_MISSING", "SYNC_AUTH", "SYNC_NETWORK", "SYNC_CONFLICT", "SYNC_DECRYPT", "UNAUTHORIZED", "AGENT_TOKEN", "SYNC_APPLICATION", "SYNC_INTERFACE", "SYNC_REPOSITORY", "SYNC_GIT", "SYNC_BRIDGE_MISSING"]);
const safeError = value => {
  const code = String(value?.message || value || "").match(/\b(?:SYNC_[A-Z_]+|AGENT_[A-Z_]+|UNAUTHORIZED)\b/)?.[0];
  return errorCodes.has(code) ? code : "SYNC_FAILED";
};
const safeTime = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : "尚无记录";
export function installConfigSync(persistence) {
  const panel = document.getElementById("configSync");
  const aiPanel = document.createElement("section");
  aiPanel.className = "settings-section";
  aiPanel.innerHTML = `<h3>AI Config Manager · AI 配置同步</h3>
    <p class="settings-copy muted">启用后同步 AI 服务地址、模型和 API 密钥；密钥将通过管理器同步到已配置的远端。其他 YAML 内容不参与同步。若管理器也直接管理此 YAML，请保持关闭，避免并发覆盖。自动同步设置与桌面偏好共用；立即同步会同步所有已启用的配置。</p>
    <p role="status">正在读取…</p><label class="settings-toggle"><span>启用 AI 配置和密钥同步</span><input type="checkbox" data-ai-enable></label>
    <div class="settings-actions"><button type="button" class="secondary" data-action="run">立即同步</button><button type="button" class="secondary" data-action="status">刷新状态</button></div><p role="alert" class="settings-error"></p>`;
  panel.append(aiPanel);
  const status = document.getElementById("configSyncStatus");
  const error = document.getElementById("configSyncError");
  const mainStatus = document.getElementById("mainConfigSyncStatus");
  let busy = false;
  let aiBusy = false;
  let aiEnabled = false;
  let aiView = null;
  let aiFailure = "";
  let view = null;
  let failure = "";
  let syncing = false;
  let aiSyncing = false;
  function renderStatus() {
    let label;
    const code = failure || view?.error_code;
    if (!persistence.native) label = "桌面版可用";
    else if (syncing || aiSyncing) label = "同步中";
    else if (code === "AGENT_UNAVAILABLE" || aiFailure === "AGENT_UNAVAILABLE" || aiView?.error_code === "AGENT_UNAVAILABLE") label = "管理器离线";
    else if (failure || aiFailure || aiView?.error_code) label = "同步错误";
    else if (view?.running || aiView?.running) label = "管理器同步中";
    else if (view?.error_code) label = "同步错误";
    else if (!view) label = "正在读取";
    else if (!view.registered) label = "等待注册";
    else if (!view.enabled) label = "未启用";
    else label = "已启用";
    mainStatus.textContent = `偏好同步：${label}`;
    mainStatus.parentElement.dataset.state = label;
    status.textContent = !persistence.native ? "配置同步仅在桌面版可用。" :
      `偏好同步：${label}${view ? ` · ${view.registered ? "已注册" : "等待注册"} · ${view.manager_auto_sync ? "管理器自动同步已开启" : "管理器自动同步未开启"} · 上次同步：${safeTime(view.last_synced_at)}` : ""}`;
  }
  async function runAi(action = "status", enabled) {
    if (aiBusy || !persistence.native) return;
    aiBusy = true;
    aiSyncing = action === "run";
    renderStatus();
    aiPanel.querySelectorAll("button,input").forEach(el => { el.disabled = true; });
    const error = aiPanel.querySelector('[role="alert"]');
    error.textContent = "";
    try {
      const view = await persistence.invoke("config_sync", { action, enabled, configId: "ai" });
      aiView = view;
      aiFailure = "";
      aiEnabled = view.enabled === true;
      aiPanel.querySelector("[data-ai-enable]").checked = aiEnabled;
      aiPanel.querySelector('[role="status"]').textContent = `${view.registered ? "已注册" : "等待注册"} · ${view.error_code === "AGENT_UNAVAILABLE" ? "管理器离线" : view.error_code ? "同步错误" : "管理器已连接"} · 上次同步：${safeTime(view.last_synced_at)}`;
      error.textContent = view.error_code ? safeError(view.error_code) : "";
    } catch (cause) {
      aiFailure = safeError(cause);
      aiPanel.querySelector("[data-ai-enable]").checked = aiEnabled;
      aiPanel.querySelector('[role="status"]').textContent = aiFailure === "SYNC_CONFIG"
        ? "AI 配置无法读取。若 ai.yml 使用管理器加密密钥，请使用管理器的 AI 配置同步，不要重复启用此项目。"
        : "AI 配置同步状态不可用，请检查本机 AI 配置与管理器。";
      error.textContent = aiFailure;
    } finally {
      aiBusy = false;
      aiSyncing = false;
      renderStatus();
      aiPanel.querySelectorAll("button,input").forEach(el => { el.disabled = !persistence.native; });
      if (action === "run") void run();
    }
  }
  aiPanel.querySelector("[data-ai-enable]").addEventListener("change", event => void runAi("enable", event.target.checked));
  aiPanel.querySelectorAll("[data-action]").forEach(el => el.addEventListener("click", () => void runAi(el.dataset.action)));
  async function run(action = "status", enabled) {
    if (busy || !persistence.native) return;
    busy = true;
    syncing = action === "run";
    renderStatus();
    panel.querySelectorAll("button,input").forEach(el => { if (!aiPanel.contains(el)) el.disabled = true; });
    error.textContent = "";
    try {
      view = await persistence.invoke("config_sync", { action, enabled });
      failure = "";
      document.getElementById("configSyncEnabled").checked = view.enabled === true;
      document.getElementById("configSyncAuto").checked = view.auto_sync === true;
      error.textContent = view.error_code ? safeError(view.error_code) : "";
    } catch (cause) {
      failure = safeError(cause);
      error.textContent = failure;
      if (view) {
        document.getElementById("configSyncEnabled").checked = view.enabled === true;
        document.getElementById("configSyncAuto").checked = view.auto_sync === true;
      }
    } finally {
      busy = false;
      syncing = false;
      renderStatus();
      panel.querySelectorAll("button,input").forEach(el => { if (!aiPanel.contains(el)) el.disabled = !persistence.native; });
    }
  }
  panel.querySelectorAll("[data-sync-action]").forEach(el => el.addEventListener("click", () => void run(el.dataset.syncAction)));
  document.getElementById("configSyncEnabled").addEventListener("change", event => void run("enable", event.target.checked));
  document.getElementById("configSyncAuto").addEventListener("change", event => void run("auto", event.target.checked));
  if (!persistence.native) {
    panel.querySelectorAll("button,input").forEach(el => { el.disabled = true; });
    aiPanel.querySelector('[role="status"]').textContent = "配置同步仅在桌面版可用。";
    aiPanel.querySelectorAll("button,input").forEach(el => { el.disabled = true; });
  }
  renderStatus();
  if (persistence.native) { void run(); void runAi(); }
  const timer = setInterval(() => { void run(); void runAi(); }, 15000);
  window.addEventListener("pagehide", () => clearInterval(timer), { once: true });
  return run;
}
