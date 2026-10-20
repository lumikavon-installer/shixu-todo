/** Local window preference, independent of task/backup data and native settings. */
export const NAVIGATION_KEY = "shixu-navigation-v1";
const SIDEBAR_VIEWS = new Set(["today", "upcoming", "all", "completed", "schedule", "statistics"]);
export function isSidebarView(view, projects) {
  return typeof view === "string" && (SIDEBAR_VIEWS.has(view) ||
    view.startsWith("project:") && projects.some(project => view === `project:${project.id}`));
}
export function readLastNavigation(projects, getStorage = () => globalThis.localStorage) {
  try {
    const saved = JSON.parse(getStorage().getItem(NAVIGATION_KEY));
    return saved?.version === 1 && isSidebarView(saved.view, projects) ? saved.view : "all";
  } catch { return "all"; }
}
export function rememberNavigation(view, projects, getStorage = () => globalThis.localStorage) {
  // Calendar dates and priority tabs are transient filters, not sidebar entries.
  if (!isSidebarView(view, projects)) return false;
  try {
    getStorage().setItem(NAVIGATION_KEY, JSON.stringify({ version: 1, view }));
    return true;
  } catch { return false; }
}
