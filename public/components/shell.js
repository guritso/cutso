import { api, refreshConfig, setToken, toast } from "../core/api.js";
import { $, esc, I18N } from "../core/format.js";
import { ICONS, iconLabel } from "../core/icons.js";
import { isAdmin, state } from "../core/state.js";
import { accountRoleBadge } from "../core/status.js";

// App shell, sidebar navigation, topbar, theme switcher, maintenance banner, and sign-out controls.
let routeCallback = () => {};
let themeListenerBound = false;

export function registerShellRouteCallback(fn) {
  routeCallback = typeof fn === "function" ? fn : () => {};
}

function currentTheme() {
  return window.CutsoTheme?.get?.() === "light" ? "light" : "dark";
}

function syncThemeToggleButton(btn) {
  const isLight = currentTheme() === "light";
  const label = I18N.ui(isLight ? "switch_to_dark_theme" : "switch_to_light_theme");
  btn.innerHTML = isLight ? ICONS.moon : ICONS.sun;
  btn.setAttribute("aria-label", label);
  btn.setAttribute("title", label);
  btn.setAttribute("aria-pressed", String(isLight));
}

export function renderThemeToggleHtml() {
  const isLight = currentTheme() === "light";
  const label = I18N.ui(isLight ? "switch_to_dark_theme" : "switch_to_light_theme");
  return `<button type="button" class="theme-btn" data-theme-toggle aria-label="${esc(label)}" title="${esc(label)}" aria-pressed="${isLight}">${isLight ? ICONS.moon : ICONS.sun}</button>`;
}

export function wireThemeToggles(root = document) {
  if (!themeListenerBound) {
    themeListenerBound = true;
    const syncAll = () => document.querySelectorAll("[data-theme-toggle]").forEach(syncThemeToggleButton);
    window.addEventListener("cutso:themechange", syncAll);
    window.addEventListener("cutso:langchange", syncAll);
  }
  root.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
    syncThemeToggleButton(btn);
    btn.onclick = () => {
      window.CutsoTheme?.toggle?.();
    };
  });
}

export function renderMaintCardHtml(st) {
  const s = st || {
    maintenance_mode: Boolean(state.cfg.maintenance_mode),
    env_locked: false,
    shutting_down: false,
    active_videos: 0,
    active_renders: 0,
    active_total: 0,
    safe_to_restart: true,
  };
  const total = Number(s.active_total || 0);
  const vids = Number(s.active_videos || 0);
  const rends = Number(s.active_renders || 0);
  const countTxt = I18N.ui("active_task_count", { count: total });
  const breakdownTxt = I18N.ui("maintenance_task_breakdown", {
    videos: I18N.ui("video_count", { count: vids }),
    renders: I18N.ui("render_count", { count: rends }),
  });

  const isMaintOn = Boolean(s.maintenance_mode || s.shutting_down);
  let badgeCls = "status-badge";
  let dotCls = "dot";
  let badgeText = I18N.ui("admin_maintenance_badge_normal", { count: countTxt });
  if (isMaintOn) {
    if (total === 0 && !s.shutting_down) {
      badgeText = I18N.ui("admin_maintenance_badge_ready", { count: countTxt });
    } else {
      badgeCls = "status-badge wn";
      dotCls = "dot wn";
      badgeText = I18N.ui("admin_maintenance_badge_active", { count: countTxt });
    }
  }
  const suffix = total > 0 ? ` (${esc(breakdownTxt)})` : "";

  const btnHtml = s.env_locked
    ? `<button class="btn ghost sm" type="button" disabled>${I18N.ui("locked_by_cutso_maintenance_1")}</button>`
    : `<button class="sw" type="button" id="toggleMaintBtn" role="switch" aria-checked="${Boolean(s.maintenance_mode)}" aria-label="${I18N.ui("server_updates_maintenance")}" ${s.shutting_down ? "disabled" : ""}></button>`;

  return `
    <div class="card-row">
      <div>
        <h3>${I18N.ui("server_updates_maintenance")}</h3>
        <span class="${badgeCls}" id="maintBadge"><span class="${dotCls}"></span><span class="num">${esc(badgeText)}${suffix}</span></span>
      </div>
      ${btnHtml}
    </div>
    <p class="card-desc">
      ${I18N.ui("blocks_new_uploads_and_renders_while_active_tasks_finish_on")}
    </p>
    <div class="warn" id="maintWarn"${isMaintOn ? "" : " hidden"}>${I18N.ui("admin_maintenance_warning")}</div>
  `;
}

export function wireMaintCard() {
  const btn = $("#toggleMaintBtn");
  if (!btn) return;
  btn.onclick = async () => {
    btn.disabled = true;
    const next = !Boolean(state.sysStatus?.maintenance_mode);
    try {
      state.sysStatus = await api("/system/maintenance", {
        method: "POST",
        body: { enabled: next },
      });
      await refreshConfig();
      renderMaintBanner();
      updateMaintCardInPlace();
      toast(next ? I18N.ui("maintenance_mode_enabled") : I18N.ui("maintenance_mode_disabled"));
      if (next || Number(state.sysStatus?.active_total || 0) > 0) {
        clearTimeout(state.maintPoll);
        state.maintPoll = setTimeout(() => void refreshSystemStatus(), 2500);
      }
    } catch (e) {
      toast(I18N.error(e));
      btn.disabled = false;
    }
  };
}

export function updateMaintCardInPlace() {
  const card = $("#maintCard");
  if (!card) return;
  card.innerHTML = renderMaintCardHtml(state.sysStatus);
  wireMaintCard();
}

export function renderMaintBanner() {
  const banner = $("#maintBanner");
  if (!banner) return;
  if (!state.me || !state.me.id) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }
  if (!isAdmin()) {
    if (!state.cfg.maintenance_mode) {
      banner.hidden = true;
      banner.innerHTML = "";
      return;
    }
    banner.hidden = false;
    banner.className = "maint-banner";
    banner.innerHTML = `
      <div class="maint-banner-text">
        <span class="maint-banner-state">${I18N.ui("maintenance_mode_active")}</span>
        <span aria-hidden="true">·</span>
        <span class="mut">${I18N.ui("new_uploads_paused")}</span>
      </div>
    `;
    return;
  }
  if (!state.sysStatus?.maintenance_mode && !state.sysStatus?.shutting_down) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }
  const total = Number(state.sysStatus.active_total || 0);
  const vids = Number(state.sysStatus.active_videos || 0);
  const rends = Number(state.sysStatus.active_renders || 0);
  const ready = total === 0 && !state.sysStatus.shutting_down;
  banner.hidden = false;
  banner.className = "maint-banner" + (ready ? " ready" : "");
  const countLabel = I18N.ui("active_task_count", { count: total });
  const detailLabel = total > 0
    ? I18N.ui("maintenance_task_breakdown", {
        videos: I18N.ui("video_count", { count: vids }),
        renders: I18N.ui("render_count", { count: rends }),
      })
    : I18N.ui("you_can_restart_the_server_safely");
  const onAdmin = location.hash === "#/admin";
  banner.innerHTML = `
    <div class="maint-banner-text">
      <span class="maint-banner-state">${ready ? I18N.ui("ready_to_update") : I18N.ui("maintenance_mode_active")}</span>
      <span aria-hidden="true">·</span>
      <span class="num">${esc(countLabel)}</span>
      <span aria-hidden="true">·</span>
      <span class="mut">${ready ? detailLabel : I18N.ui("maintenance_uploads_paused", { detail: detailLabel })}</span>
    </div>
    <div class="row row-gap-sm">
      ${
        onAdmin && !state.sysStatus.env_locked && !state.sysStatus.shutting_down
          ? `<button class="btn ghost sm" type="button" id="bannerDisableMaint">${I18N.ui("disable")}</button>`
          : !onAdmin
            ? `<a class="btn ghost sm" href="#/admin">${I18N.ui("manage")}</a>`
            : ""
      }
    </div>
  `;
  const disBtn = $("#bannerDisableMaint", banner);
  if (disBtn) {
    disBtn.onclick = async () => {
      disBtn.disabled = true;
      try {
        state.sysStatus = await api("/system/maintenance", { method: "POST", body: { enabled: false } });
        renderMaintBanner();
        updateMaintCardInPlace();
        toast(I18N.ui("maintenance_mode_disabled"));
      } catch (e) {
        toast(I18N.error(e));
        disBtn.disabled = false;
      }
    };
  }
}

export async function refreshSystemStatus() {
  clearTimeout(state.maintPoll);
  if (!state.me || !state.me.id || !isAdmin()) {
    state.sysStatus = null;
    renderMaintBanner();
    return;
  }
  try {
    const status = await api("/system/status");
    if (!state.me || !state.me.id || !isAdmin()) return;
    state.sysStatus = status;
    renderMaintBanner();
    updateMaintCardInPlace();
    if (
      state.sysStatus?.maintenance_mode ||
      state.sysStatus?.shutting_down ||
      Number(state.sysStatus?.active_total || 0) > 0
    ) {
      state.maintPoll = setTimeout(() => void refreshSystemStatus(), 2500);
    }
  } catch {
    // Ignore transient polling failures.
  }
}

export function renderShell(activeRoute, topTitle, backHref = null) {
  const sidebar = $("#sidebar");
  const topbar = $("#topbar");
  if (!state.me || !state.me.id) {
    sidebar.hidden = true;
    topbar.hidden = true;
    renderMaintBanner();
    return;
  }
  sidebar.hidden = false;
  topbar.hidden = false;
  const displayName = state.me.display_name || state.me.email.split("@")[0];

  const navLink = (hash, icon, label, key) =>
    `<a class="nav-item ${activeRoute === key ? "active" : ""}" href="${hash}"${
      activeRoute === key ? ' aria-current="page"' : ""
    }>${icon}<span>${label}</span></a>`;

  sidebar.innerHTML = `
    <div class="ws-head">
      <a class="brand-mark" href="#/">
        <span class="brand-icon">${ICONS.scissors}</span>
        <span>Cutso</span>
      </a>
    </div>
    <div class="nav-section">
      <div class="nav-label">${I18N.ui("clips")}</div>
      ${navLink("#/", ICONS.scissors, I18N.ui("cut_video"), "home")}
    </div>
    <div class="nav-section">
      <div class="nav-label">${I18N.ui("editor")}</div>
      ${navLink("#/exports", ICONS.film, I18N.ui("exports"), "exports")}
    </div>
    <div class="nav-section">
      <div class="nav-label">${I18N.ui("publish")}</div>
      ${navLink("#/posts", ICONS.calendar, I18N.ui("schedule"), "posts")}
      ${navLink("#/accounts", ICONS.users, I18N.ui("accounts"), "accounts")}
    </div>
    ${isAdmin() ? `<div class="nav-section">
      <div class="nav-label">${I18N.ui("system")}</div>
      ${navLink("#/admin", ICONS.shield, I18N.ui("administration"), "admin")}
    </div>` : ""}
    <div class="sidebar-foot">
      <div class="user-row">
        <div class="sidebar-account">
          <div class="sidebar-name" data-no-i18n title="${esc(displayName)}">${esc(displayName)}</div>
          ${accountRoleBadge(state.me.role, false)}
        </div>
        <div class="sidebar-account-actions">
          ${["profile", "settings"]
            .map(
              (key) => `
            <a class="nav-item sidebar-account-action${activeRoute === key ? " active" : ""}" href="#/${key}"
              aria-label="${I18N.ui(key)}" title="${I18N.ui(key)}"${activeRoute === key ? ' aria-current="page"' : ""}>${ICONS[key]}</a>
          `
            )
            .join("")}
        </div>
      </div>
    </div>
  `;

  sidebar.querySelectorAll("a").forEach((anchor) => {
    anchor.onclick = () => sidebar.classList.remove("open");
  });

  topbar.innerHTML = `
    <div class="topbar-title">
      <button type="button" class="menu-btn" id="menuBtn" aria-label="${I18N.ui("navigation_menu")}">${ICONS.menu}</button>
      ${backHref ? `<a class="btn ghost sm" href="${backHref}">${iconLabel(ICONS.back, I18N.ui("back"))}</a>` : ""}
      <span>${esc(topTitle)}</span>
    </div>
    <div class="topbar-actions">${renderThemeToggleHtml()}</div>
  `;
  $("#menuBtn", topbar).onclick = () => sidebar.classList.toggle("open");
  wireThemeToggles(topbar);
  renderMaintBanner();
}

export async function signOut(event) {
  if (event?.currentTarget) event.currentTarget.disabled = true;
  try {
    await api("/auth/logout", { method: "POST" });
  } catch {}
  finishSignOut();
}

export function finishSignOut() {
  clearTimeout(state.poll);
  clearTimeout(state.maintPoll);
  state.me = null;
  state.sysStatus = null;
  state.pendingDraft = null;
  setToken("");
  renderMaintBanner();
  if (location.hash === "#/login") routeCallback();
  else location.hash = "#/login";
}
