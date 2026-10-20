/** Suppress browser menus, retaining one accessible, date-scoped app menu. */
export function installCalendarMenu({ menu, item, canOpen, onCreate }) {
  let date = "", origin = null;
  function close({ restoreFocus = false } = {}) {
    if (menu.hidden) return;
    if (menu.hidePopover) { try { menu.hidePopover(); } catch {} }
    menu.hidden = true;
    origin?.removeAttribute("aria-expanded");
    if (restoreFocus && origin?.isConnected) origin.focus();
    date = "";
  }
  function show(event, button) {
    close();
    if (!canOpen() || button.disabled) return;
    date = button.dataset.date;
    origin = button;
    button.setAttribute("aria-expanded", "true");
    // A top-layer popover outside an open modal is still inert. Keep it inside
    // the invoking dialog so pointer and keyboard interactions remain available.
    const host = button.closest("dialog") || document.body;
    if (menu.parentElement !== host) host.append(menu);
    item.textContent = `添加日程 · ${date}`;
    menu.hidden = false;
    if (menu.showPopover) { try { menu.showPopover(); } catch {} }
    const rect = button.getBoundingClientRect();
    const x = event.clientX || rect.left, y = event.clientY || rect.bottom;
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
    item.focus();
  }
  document.addEventListener("contextmenu", event => {
    event.preventDefault();
    event.stopPropagation();
    const button = event.target instanceof Element && event.target.closest(".calendar-day[data-date]");
    if (button) show(event, button); else close();
  }, true);
  document.addEventListener("click", event => {
    if (!menu.contains(event.target)) close();
  }, true);
  document.addEventListener("keydown", event => {
    if (!menu.hidden) {
      if (["Escape", "Tab"].includes(event.key)) {
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation(); close({ restoreFocus: true });
      } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
        event.preventDefault(); item.focus();
      }
    } else if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) {
      event.preventDefault();
      const button = event.target instanceof Element && event.target.closest(".calendar-day[data-date]");
      if (button) show(event, button);
    }
  }, true);
  item.addEventListener("click", () => {
    const selected = date;
    close();
    if (selected && canOpen()) onCreate(selected);
  });
  window.addEventListener("resize", () => close());
  window.addEventListener("blur", () => close());
  document.addEventListener("scroll", () => close(), true);
  return { close };
}
