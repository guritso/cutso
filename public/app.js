const I18N = window.CutsoI18n;
const STATUS_LABELS = {
  queued: I18N.ui("queued"),
  downloading: I18N.ui("downloading"),
  transcribing: I18N.ui("transcribing"),
  selecting: I18N.ui("selecting_clips"),
  processing: I18N.ui("processing"),
  ready: I18N.ui("ready"),
  failed: I18N.ui("failed"),
  draft: I18N.ui("mcp_draft"),
  completed: I18N.ui("completed"),
  scheduled: I18N.ui("scheduled"),
  publishing: I18N.ui("publishing"),
  published: I18N.ui("published"),
  cancelled: I18N.ui("cancelled"),
};
const statusText = (st) => Object.hasOwn(STATUS_LABELS, st) ? STATUS_LABELS[st] : st || "";

function queueStageLabel(stage) {
  if (stage === "transcribe") return I18N.ui("queued_for_transcription");
  if (stage === "render") return I18N.ui("queued_for_rendering");
  if (stage === "download") return I18N.ui("queued_for_download");
  return I18N.ui("queued");
}

function cancelQueueButton(kind, id) {
  const label = I18N.ui(kind === "video" ? "remove_from_queue" : "cancel_render");
  return `<button type="button" class="btn ghost sm" data-cancel-kind="${kind}" data-cancel-id="${esc(id)}">${label}</button>`;
}

function wireQueueCancellation(root, refresh) {
  root.querySelectorAll("[data-cancel-kind]").forEach((button) => {
    button.onclick = async () => {
      button.disabled = true;
      try {
        await api(`/${button.dataset.cancelKind}s/${button.dataset.cancelId}/cancel`, { method: "POST" });
        await refresh();
      } catch (error) {
        toast(I18N.error(error));
        button.disabled = false;
      }
    };
  });
}

function queueStatusText(item) {
  const base = queueStageLabel(item?.queue_stage);
  const pos = Number(item?.queue_position || 0);
  const tot = Number(item?.queue_total || 0);
  if (pos > 0 && tot > 0) return I18N.ui("queue_position_total", { stage: base, position: pos, total: tot });
  if (pos > 0) return I18N.ui("queue_position", { stage: base, position: pos });
  return base;
}

const $ = (s, r = document) => r.querySelector(s);
const app = $("#app");
const sidebar = $("#sidebar");
const topbar = $("#topbar");

let ME = null;
let CFG = {};
let SYS_STATUS = null;
let poll = null;
let maintPoll = null;
let PENDING_DRAFT = null; // { kind: 'url'|'file', url?, file?, title, author, duration, duration_detected, resolution, thumbnail_url, max_clips? }
const OPEN_LOGS = new Set();
const CLIP_PREVIEW_TAB = new Map(); // clipId -> "render" | "preview" | "history"
const CLIP_EDITOR_TAB = new Map(); // clipId -> "cut" | "look" | "post"
const IN_IFRAME = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();

function defaultMaxClips() {
  try {
    const n = Number(localStorage.getItem("cutso_max_clips"));
    if (Number.isFinite(n) && n >= 1 && n <= 20) return Math.round(n);
  } catch {}
  return 8;
}

function setDefaultMaxClips(val) {
  try {
    const n = Math.max(1, Math.min(20, Math.round(Number(val) || 8)));
    localStorage.setItem("cutso_max_clips", String(n));
  } catch {}
}

function loadConfigurePrefs() {
  try {
    const raw = localStorage.getItem("cutso_configure_prefs");
    if (!raw) return null;
    const p = JSON.parse(raw);
    return p && typeof p === "object" ? p : null;
  } catch {
    return null;
  }
}

function saveConfigurePrefs(st) {
  try {
    localStorage.setItem(
      "cutso_configure_prefs",
      JSON.stringify({
        focus: st.focus,
        customPrompt: st.customPrompt,
        durPreset: st.durPreset,
        minLen: st.minLen,
        maxLen: st.maxLen,
        maxClips: st.maxClips,
        mode: st.mode,
        framingMode: st.smartFraming === "auto" ? "auto" : st.mode,
        captionLanguage: st.captionLanguage,
        captionStyle: st.captionStyle,
        captionPosition: st.captionPosition,
        captionSize: st.captionSize,
        captions: st.captions,
        uppercase: st.uppercase,
        showTitle: st.showTitle,
        titlePosition: st.titlePosition,
        titleDuration: st.titleDuration,
        titleBackground: st.titleBackground,
        showCredits: st.showCredits,
        creditsText: st.creditsText,
        skipTranscription: st.skipTranscription,
        autoRenderOnAi: Boolean(st.autoRenderOnAi),
      })
    );
  } catch {}
}

function suppressNonLoginAutofill(root = document) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll("input, textarea").forEach((el) => {
    if (el.closest("#loginForm, .profile-form, #profileDeleteForm")) return;
    if (["file", "checkbox", "radio", "range", "hidden"].includes(el.type)) return;
    if (el.getAttribute("autocomplete") !== "off") el.setAttribute("autocomplete", "off");
    if (!el.hasAttribute("data-lpignore")) el.setAttribute("data-lpignore", "true");
    if (!el.hasAttribute("data-1p-ignore")) el.setAttribute("data-1p-ignore", "true");
    if (!el.hasAttribute("data-bwignore")) el.setAttribute("data-bwignore", "true");
    if (!el.hasAttribute("data-form-type")) el.setAttribute("data-form-type", "other");
  });
}

let TOKEN = "";

function setToken(t) {
  TOKEN = t || "";
}

function fileUrl(path) {
  if (!TOKEN) return path;
  return path + (path.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(TOKEN);
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));

const fmt = (s) => {
  const sec = Math.max(0, Math.round(Number(s) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const r = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${m}:${String(r).padStart(2, "0")}`;
};

function fmtDate(ts) {
  if (!ts) return "—";
  return I18N.date(ts * 1000);
}

function toast(m) {
  const t = $("#toast");
  t.textContent = I18N.message(m);
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 3400);
}

async function copyText(text, label = I18N.ui("copied")) {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    toast(I18N.ui("could_not_copy_automatically"));
  }
}

async function refreshConfig() {
  try {
    CFG = await api("/config");
  } catch {
    // ignore config refresh errors
  }
}

async function api(path, opts = {}) {
  const o = {
    credentials: "same-origin",
    cache: "no-store",
    ...opts,
    headers: {
      "X-Requested-With": "Cutso",
      "X-Cutso-Embed": IN_IFRAME ? "1" : "0",
      ...(opts.headers || {}),
    },
  };
  if (TOKEN) o.headers["Authorization"] = "Bearer " + TOKEN;
  if (o.body && !(o.body instanceof FormData)) {
    o.headers["Content-Type"] = "application/json";
    o.body = JSON.stringify(o.body);
  }
  const r = await fetch("/api" + path, o);
  if (r.status === 401) {
    ME = null;
    setToken("");
    if (path !== "/me" && !path.startsWith("/auth/")) {
      if (location.hash === "#/login" || location.hash.startsWith("#/oauth")) route();
      else location.hash = "#/login";
      throw new Error(I18N.ui("please_sign_in"));
    }
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const error = new Error(d.detail || d.error_description || d.error?.message || d.error || "");
    error.code = d.code || d.error_code || d.error?.code || d.error;
    error.status = r.status;
    throw error;
  }
  return d;
}

const isAdmin = () => ME?.role === "admin";

function accountRoleBadge(role, showUser = true) {
  const key = role === "admin" || role === "paid" ? role : "user";
  if (key === "user" && !showUser) return "";
  return `<span class="account-role account-role-${key}">${I18N.ui(key)}</span>`;
}

const ICONS = {
  scissors: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/></svg>`,
  film: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M7 3v18M17 3v18M2 12h20"/></svg>`,
  calendar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>`,
  link: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  users: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  profile: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>`,
  upload: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
  settings: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  shield: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
};

function renderMaintBanner() {
  const banner = $("#maintBanner");
  if (!banner) return;
  if (!ME || !ME.id) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }
  if (!isAdmin()) {
    if (!CFG.maintenance_mode) {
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
  if (!SYS_STATUS?.maintenance_mode && !SYS_STATUS?.shutting_down) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }
  const total = Number(SYS_STATUS.active_total || 0);
  const vids = Number(SYS_STATUS.active_videos || 0);
  const rends = Number(SYS_STATUS.active_renders || 0);
  const ready = total === 0 && !SYS_STATUS.shutting_down;
  banner.hidden = false;
  banner.className = "maint-banner" + (ready ? " ready" : "");
  const countLabel = I18N.ui("active_task_count", { count: total });
  const detailLabel = total > 0
    ? I18N.ui("maintenance_task_breakdown", { videos: I18N.ui("video_count", { count: vids }), renders: I18N.ui("render_count", { count: rends }) })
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
    <div class="row" style="gap:8px">
      ${
        onAdmin && !SYS_STATUS.env_locked && !SYS_STATUS.shutting_down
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
        SYS_STATUS = await api("/system/maintenance", { method: "POST", body: { enabled: false } });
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

async function refreshSystemStatus() {
  clearTimeout(maintPoll);
  if (!ME || !ME.id || !isAdmin()) {
    SYS_STATUS = null;
    renderMaintBanner();
    return;
  }
  try {
    const status = await api("/system/status");
    if (!ME || !ME.id || !isAdmin()) return;
    SYS_STATUS = status;
    renderMaintBanner();
    updateMaintCardInPlace();
    if (SYS_STATUS?.maintenance_mode || SYS_STATUS?.shutting_down || Number(SYS_STATUS?.active_total || 0) > 0) {
      maintPoll = setTimeout(() => void refreshSystemStatus(), 2500);
    }
  } catch {
    // ignore transient status poll error
  }
}

function renderShell(activeRoute, topTitle, backHref = null) {
  if (!ME || !ME.id) {
    sidebar.hidden = true;
    topbar.hidden = true;
    renderMaintBanner();
    return;
  }
  sidebar.hidden = false;
  topbar.hidden = false;
  const displayName = ME.display_name || ME.email.split("@")[0];

  const navLink = (hash, icon, label, key) =>
    `<a class="nav-item ${activeRoute === key ? "active" : ""}" href="${hash}">${icon}<span>${label}</span></a>`;

  sidebar.innerHTML = `
    <div class="ws-head">
      <a class="brand-mark" href="#/">
        <span class="brand-icon">✂</span>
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
          ${accountRoleBadge(ME.role, false)}
        </div>
        <div class="sidebar-account-actions">
          ${["profile", "settings"].map((key) => `
            <a class="nav-item sidebar-account-action${activeRoute === key ? " active" : ""}" href="#/${key}"
              aria-label="${I18N.ui(key)}" title="${I18N.ui(key)}"${activeRoute === key ? ' aria-current="page"' : ""}>${ICONS[key]}</a>
          `).join("")}
        </div>
      </div>
    </div>
  `;

  sidebar.querySelectorAll("a").forEach((a) => {
    a.onclick = () => sidebar.classList.remove("open");
  });

  topbar.innerHTML = `
    <div class="topbar-title">
      <button class="menu-btn" id="menuBtn" aria-label="${I18N.ui("navigation_menu")}">☰</button>
      ${backHref ? `<a class="btn ghost sm" href="${backHref}">${I18N.ui("back")}</a>` : ""}
      <span>${esc(topTitle)}</span>
    </div>
    <div class="topbar-actions">
    </div>
  `;
  $("#menuBtn", topbar).onclick = () => sidebar.classList.toggle("open");
  renderMaintBanner();
}

// ---------- login ----------
function getOAuthQueryString() {
  const h = location.hash || "";
  if (!h.startsWith("#/oauth")) return null;
  const idx = h.indexOf("?");
  return idx >= 0 ? h.slice(idx + 1) : "";
}

function viewLogin() {
  renderShell("login", I18N.ui("sign_in"));
  const reg = CFG.registration_open !== false;
  const oauthQuery = getOAuthQueryString();
  const oauthParams = oauthQuery ? new URLSearchParams(oauthQuery) : null;
  const oauthClient = oauthParams?.get("client_id") || "";
  let oauthHost = "";
  try {
    const r = oauthParams?.get("redirect_uri");
    if (r) oauthHost = new URL(r).host;
  } catch {}

  app.innerHTML = `
    <div class="auth-wrap">
      <div class="auth-card">
        <div class="brand-mark" style="margin-bottom:18px">
          <span class="brand-icon">✂</span>
          <span>Cutso</span>
        </div>
        ${
          oauthParams
            ? `<div style="margin-bottom:14px;padding:10px 12px;border:1px solid var(--acc);border-radius:10px;background:var(--acc-soft);font-size:13px">
                 <strong>${I18N.ui("mcp_connection_oauth")}</strong> ${I18N.ui("sign_in_to_cutso_to_authorize")} <strong>${esc(oauthClient || I18N.ui("mcp_client"))}</strong>${oauthHost ? ` (${esc(oauthHost)})` : ""}.
               </div>`
            : ""
        }
        <form id="loginForm" autocomplete="on">
          <h1>${reg ? I18N.ui("create_account_or_sign_in") : I18N.ui("sign_in_to_your_workspace")}</h1>
          <p class="mut" style="margin:0 0 14px">${
            reg
              ? I18N.ui("sign_in_or_register_hint")
              : I18N.ui("sign_in_with_your_registered_email_and_password")
          }</p>
          <label class="field-label">${I18N.ui("email")}</label>
          <input class="field" id="em" name="email" type="email" autocomplete="username" placeholder="${I18N.ui("sign_in_email_placeholder")}">
          <label class="field-label">${I18N.ui("password")}</label>
          <input class="field" id="pw" name="password" type="password" autocomplete="current-password" placeholder="${I18N.ui("minimum_8_characters")}">
          <div class="row" style="margin-top:18px">
            <button class="btn grow" id="go" type="submit">${I18N.ui("sign_in")}</button>
            ${reg ? `<button class="btn ghost grow" id="reg" type="button">${I18N.ui("create_account")}</button>` : ""}
          </div>
          <div class="err" id="er" role="alert"></div>
        </form>
      </div>
    </div>
  `;
  const send = async (p) => {
    const email = $("#em").value.trim();
    const password = $("#pw").value;
    $("#er").textContent = "";
    if (!email || !email.includes("@")) {
      $("#er").textContent = I18N.ui("enter_a_valid_email_address");
      $("#em").focus();
      return;
    }
    if (password.length < 8) {
      $("#er").textContent = I18N.ui("password_must_be_at_least_8_characters");
      $("#pw").focus();
      return;
    }
    const goBtn = $("#go");
    const regBtn = $("#reg");
    const isReg = p === "/auth/register";
    goBtn.disabled = true;
    if (regBtn) regBtn.disabled = true;
    goBtn.textContent = isReg ? I18N.ui("sign_in") : I18N.ui("signing_in");
    if (regBtn) regBtn.textContent = isReg ? I18N.ui("creating_account") : I18N.ui("create_account");
    try {
      const res = await api(p, {
        method: "POST",
        body: { email, password, in_iframe: IN_IFRAME },
      });
      if (res.token) setToken(res.token);
      ME = res;
      await refreshConfig();
      toast(isReg ? I18N.ui("account_created_successfully") : I18N.ui("signed_in"));
      if (location.hash === "#/" || location.hash.startsWith("#/oauth")) {
        route();
      } else {
        location.hash = "#/";
      }
    } catch (e) {
      $("#er").textContent = I18N.error(e) || I18N.ui("could_not_sign_in");
      toast(I18N.error(e) || I18N.ui("authentication_error"));
      goBtn.disabled = false;
      if (regBtn) regBtn.disabled = false;
      goBtn.textContent = I18N.ui("sign_in");
      if (regBtn) regBtn.textContent = I18N.ui("create_account");
    }
  };
  $("#loginForm").onsubmit = (e) => {
    e.preventDefault();
    send("/auth/login");
  };
  if (reg) $("#reg").onclick = () => send("/auth/register");
}

// ---------- home: Cortar vídeo ----------
function readLocalVideoMeta(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const vid = document.createElement("video");
    vid.preload = "metadata";
    vid.onloadedmetadata = () => {
      const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 90;
      const res = vid.videoHeight ? `${vid.videoHeight}p` : null;
      URL.revokeObjectURL(url);
      resolve({ duration: dur, duration_detected: Number.isFinite(vid.duration) && vid.duration > 0, resolution: res });
    };
    vid.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ duration: 90, duration_detected: false, resolution: null });
    };
    vid.src = url;
  });
}

async function viewHome() {
  renderShell("home", I18N.ui("cut_video"));
  let allVideos = [];
  let searchQ = "";
  let sortMode = "recent";
  let statusFilter = "all";
  let probingUrl = false;
  let probeTimer = null;
  let lastFailedUrl = "";

  app.innerHTML = `
    <section class="hero-drop" aria-labelledby="homeImportHeading">
      <h2 id="homeImportHeading">${I18N.ui("home_turn_video_into_clips")}</h2>
      <div class="hero-input-bar">
        <input id="url" type="url" autocomplete="off" aria-label="${I18N.ui("home_video_link")}" aria-describedby="urlErr" placeholder="${I18N.ui("paste_a_video_stream_or_mp4_link_here")}">
        <label class="hero-upload" title="${I18N.ui("upload_file")}">
          ${ICONS.upload}
          <input id="file" type="file" accept="video/*" aria-label="${I18N.ui("upload_file")}">
        </label>
      </div>
      <div id="urlErr" class="err" role="alert" hidden></div>
      <button type="button" class="hero-cta" id="goConfig">${I18N.ui("generate_clips_now")}</button>
      <p class="hero-note">${I18N.ui("clip_only_your_own_or_authorized_content_generate_on_the")}</p>
    </section>

    <div class="section-bar home-project-toolbar">
      <div class="row">
        <h2 class="section-title">${I18N.ui("your_clips")}</h2>
        <div class="filter-tabs" id="statusTabs">
          <button type="button" class="tab-btn active" data-st="all" aria-pressed="true">${I18N.ui("all")}</button>
          <button type="button" class="tab-btn" data-st="ready" aria-pressed="false">${I18N.ui("project_filter_ready")}</button>
          <button type="button" class="tab-btn" data-st="draft" aria-pressed="false">${I18N.ui("mcp_drafts")}</button>
          <button type="button" class="tab-btn" data-st="failed" aria-pressed="false">${I18N.ui("errors")}</button>
        </div>
      </div>
      <div class="toolbar-group">
        <input class="search-input" id="search" type="search" autocomplete="off" aria-label="${I18N.ui("search_videos")}" placeholder="${I18N.ui("search_videos")}">
        <select class="field" id="sort" aria-label="${I18N.ui("home_sort_videos")}">
          <option value="recent">${I18N.ui("most_recent")}</option>
          <option value="clips">${I18N.ui("most_clips")}</option>
          <option value="duration">${I18N.ui("longest")}</option>
        </select>
        <button class="btn ghost sm" id="refresh">${I18N.ui("refresh")}</button>
      </div>
    </div>
    <div id="list" class="projects-grid"></div>
  `;

  function setUrlError(msg) {
    const errEl = $("#urlErr");
    if (!errEl) return;
    errEl.textContent = msg ? I18N.message(msg) : "";
    errEl.hidden = !msg;
    $("#url").setAttribute("aria-invalid", String(Boolean(msg)));
  }

  function isValidVideoUrl(raw) {
    const u = String(raw || "").trim();
    if (!u.startsWith("http://") && !u.startsWith("https://")) return false;
    try {
      const parsed = new URL(u);
      if (parsed.username || parsed.password) return false;
      const host = (parsed.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
      if (
        !host ||
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal") ||
        host === "::1" ||
        /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      ) {
        return false;
      }
      const isIpV4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
      if (!isIpV4 && !/\.[a-z0-9-]{2,}$/i.test(host)) return false;
      if (/\.(?:jpe?g|png|gif|webp|svg|ico|bmp|pdf|zip|rar|7z|tar|gz|txt|csv|json|xml|css|js|mjs|woff2?|ttf|eot|exe|dmg|apk|ipa)$/i.test(parsed.pathname)) {
        return false;
      }
      if (/^(?:www\.)?(?:google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/i.test(host)) {
        return false;
      }
      if (
        parsed.pathname === "/" &&
        !parsed.search &&
        !parsed.hash &&
        /^(?:www\.|m\.)?(?:youtube\.com|youtu\.be|twitch\.tv|kick\.com|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|x\.com|twitter\.com|reddit\.com|vimeo\.com|dailymotion\.com|rumble\.com|github\.com|google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com)$/i.test(host)
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async function probeAndOpenConfigure(rawUrl, explicitTrigger) {
    const u = String(rawUrl || "").trim();
    if (!u) {
      if (explicitTrigger) {
        setUrlError(I18N.ui("paste_a_link_or_upload_a_video_file"));
        toast(I18N.ui("paste_a_link_or_upload_a_video_file"));
        $("#url")?.focus();
      }
      return;
    }
    if (!u.startsWith("http://") && !u.startsWith("https://")) {
      if (explicitTrigger) {
        setUrlError(I18N.ui("enter_a_valid_http_s_link"));
        toast(I18N.ui("enter_a_valid_http_s_link"));
      }
      return;
    }
    if (!isValidVideoUrl(u)) {
      if (explicitTrigger) {
        setUrlError(I18N.ui("enter_the_direct_link_to_a_video_livestream_or_mp4"));
        toast(I18N.ui("enter_the_direct_link_to_a_video_livestream_or_mp4"));
      }
      return;
    }
    if (probingUrl) return;

    setUrlError("");
    const btn = $("#goConfig");
    if (!btn) return;
    probingUrl = true;
    clearTimeout(probeTimer);
    btn.disabled = true;
    btn.textContent = I18N.ui("loading_video_information");
    try {
      const meta = await api("/videos/probe", { method: "POST", body: { url: u } });
      lastFailedUrl = "";
      if (meta.reused) {
        PENDING_DRAFT = null;
        location.hash = "#/v/" + meta.video_id;
        return;
      }
      PENDING_DRAFT = {
        kind: "url",
        url: u,
        title: meta.title || u,
        author: meta.author || "Link externo",
        duration: meta.duration || 180,
        duration_detected: Boolean(meta.duration_detected),
        resolution: meta.resolution || null,
        thumbnail_url: meta.thumbnail_url || null,
        thumbnail_proxy_url: meta.thumbnail_proxy_url || null,
        max_clips: defaultMaxClips(),
      };
      if (location.hash === "#/" || location.hash === "") {
        location.hash = "#/configure";
      }
    } catch (e) {
      lastFailedUrl = u;
      setUrlError(I18N.error(e));
      toast(I18N.error(e));
      if ($("#goConfig")) {
        $("#goConfig").disabled = false;
        $("#goConfig").textContent = I18N.ui("generate_clips_now");
      }
    } finally {
      probingUrl = false;
    }
  }

  $("#goConfig").onclick = () => probeAndOpenConfigure($("#url").value, true);

  $("#url").onpaste = () => {
    clearTimeout(probeTimer);
    setTimeout(() => {
      const el = $("#url");
      if (!el) return;
      const u = el.value.trim();
      setUrlError("");
      if (isValidVideoUrl(u)) probeAndOpenConfigure(u, false);
    }, 20);
  };

  $("#url").oninput = () => {
    clearTimeout(probeTimer);
    setUrlError("");
    const u = $("#url").value.trim();
    if (!isValidVideoUrl(u) || u === lastFailedUrl) return;
    probeTimer = setTimeout(() => {
      const el = $("#url");
      if (el && el.value.trim() === u) {
        probeAndOpenConfigure(u, false);
      }
    }, 450);
  };

  $("#url").onkeydown = (e) => {
    if (e.key === "Enter") {
      clearTimeout(probeTimer);
      probeAndOpenConfigure($("#url").value, true);
    }
  };

  $("#file").onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const meta = await readLocalVideoMeta(f);
    PENDING_DRAFT = {
      kind: "file",
      file: f,
      title: f.name.replace(/\.[^.]+$/, ""),
      author: "Arquivo local",
      duration: meta.duration,
      duration_detected: meta.duration_detected,
      resolution: meta.resolution,
      thumbnail_url: null,
      max_clips: defaultMaxClips(),
    };
    location.hash = "#/configure";
  };

  function renderList() {
    const q = searchQ.trim().toLowerCase();
    let list = allVideos.filter((v) => {
      const matchesQ =
        !q ||
        (v.title || "").toLowerCase().includes(q) ||
        (v.author || "").toLowerCase().includes(q);
      if (!matchesQ) return false;
      if (statusFilter === "all") return true;
      return v.status === statusFilter;
    });
    if (sortMode === "clips") {
      list = [...list].sort((a, b) => (b.clips_count || 0) - (a.clips_count || 0));
    } else if (sortMode === "duration") {
      list = [...list].sort((a, b) => (b.duration || 0) - (a.duration || 0));
    }

    const el = $("#list");
    if (!list.length) {
      el.className = "";
      el.innerHTML = `<div class="empty-state">
        <p style="margin:0 0 8px;color:var(--fg);font-weight:600">${
          allVideos.length ? I18N.ui("no_videos_found_for_this_filter") : I18N.ui("no_videos_analyzed_yet")
        }</p>
        <p class="mut" style="margin:0">${I18N.ui("paste_a_link_above_or_upload_an_mp4_mov_file")}</p>
      </div>`;
      return;
    }

    el.className = "projects-grid";
    el.innerHTML = list
      .map((v) => {
        const hasLocalThumb = Boolean(v.has_thumbnail || v.thumbnail_path);
        const proxyThumb = v.thumbnail_proxy_url ? fileUrl(v.thumbnail_proxy_url) : "";
        const preferProxy = Boolean(proxyThumb && /kick\.com/i.test((v.thumbnail_url || "") + " " + (v.source_url || "")));
        const thumbSrc = hasLocalThumb
          ? fileUrl(`/api/videos/${v.id}/thumb.jpg`)
          : preferProxy
            ? proxyThumb
            : v.thumbnail_url || proxyThumb || "";
        const fallbackAttr = !hasLocalThumb && !preferProxy && proxyThumb
          ? ` data-proxy="${esc(proxyThumb)}"`
          : "";
        const isQueued = v.status === "queued";
        const active = !["ready", "failed", "draft"].includes(v.status);
        const progress = Math.max(0, Math.min(100, Number(v.progress) || 0));
        const statusCls = v.status === "ready" ? "ok" : v.status === "failed" ? "bad" : isQueued ? "queue" : "warn";
        const statusLabel =
          v.status === "ready"
            ? I18N.ui("clip_count", { count: v.clips_count })
            : v.status === "draft"
              ? I18N.ui("mcp_draft")
              : v.status === "failed"
                ? I18N.ui("failed")
                : isQueued
                  ? queueStatusText(v)
                  : I18N.message(v.message) || statusText(v.status);
        return `
          <a class="project-card" href="#/v/${v.id}">
            <div class="thumb-wrap">
              ${
                thumbSrc
                  ? `<img src="${esc(thumbSrc)}"${fallbackAttr} alt="${esc(v.title)}" referrerpolicy="no-referrer" onerror="if(this.dataset.proxy&&!this.dataset.proxied){this.dataset.proxied='1';this.src=this.dataset.proxy;}else{this.remove();}">`
                  : `<div class="thumb-fallback">${ICONS.film}<span>${esc(v.author || I18N.ui("video"))}</span></div>`
              }
              ${v.duration ? `<span class="thumb-duration">${fmt(v.duration)}</span>` : ""}
              ${active ? `
                <span class="thumb-status status-text ${statusCls}">${esc(statusLabel)}</span>
                <div class="bar thumb-progress${isQueued ? " queued" : ""}"><i style="width:${isQueued ? 100 : progress}%"></i></div>` : ""}
            </div>
            <div class="project-body">
              <h3 class="project-title">${esc(v.title || v.source_url || I18N.ui("untitled"))}</h3>
              <div class="meta-line">
                ${!active ? `<span class="status-text ${statusCls}">${esc(statusLabel)}</span>` : ""}
                ${v.resolution ? `${!active ? '<span aria-hidden="true">·</span>' : ""}<span class="num">${esc(v.resolution)}</span>` : ""}
                ${v.author ? `${!active || v.resolution ? '<span aria-hidden="true">·</span>' : ""}<span data-no-i18n>${esc(v.author)}</span>` : ""}
              </div>
              ${v.error ? `<div class="err">${esc(I18N.message(v.error))}</div>` : ""}
            </div>
          </a>
        `;
      })
      .join("");
  }

  $("#statusTabs").querySelectorAll("[data-st]").forEach((b) => {
    b.onclick = () => {
      statusFilter = b.dataset.st;
      $("#statusTabs").querySelectorAll("[data-st]").forEach((x) => {
        x.classList.toggle("active", x === b);
        x.setAttribute("aria-pressed", String(x === b));
      });
      renderList();
    };
  });

  async function load() {
    try {
      allVideos = await api("/videos");
      if (location.hash !== "#/" && location.hash !== "") return;
      renderList();
      clearTimeout(poll);
      if (allVideos.some((v) => !["ready", "failed", "draft"].includes(v.status))) {
        poll = setTimeout(load, 2500);
      }
    } catch (e) {
      toast(I18N.error(e));
    }
  }

  $("#search").oninput = (e) => {
    searchQ = e.target.value;
    renderList();
  };
  $("#sort").onchange = (e) => {
    sortMode = e.target.value;
    renderList();
  };
  $("#refresh").onclick = () => load();

  await load();
}

// ---------- configure: Gerar clipes / Salvar rascunho MCP ----------
function captionPositionSelect(attrs, value, enabled) {
  const labels = { auto: I18N.ui("caption_position_auto"), bottom: I18N.ui("caption_position_bottom"), center: I18N.ui("caption_position_center") };
  return `<select class="field" aria-label="${I18N.ui("caption_position")}" ${attrs} ${enabled ? "" : "disabled"}>
    ${["auto", "bottom", "center"].map(pos => `<option value="${pos}" ${pos === value ? "selected" : ""}>${labels[pos]}</option>`).join("")}
  </select>`;
}

function translateConfigureCaptionSample() {
  const caption = $("#cfgPreviewCaption");
  if (!caption) return;

  const words = I18N.t("caption_preview_sample").split(/\s+/);
  const highlightedIndex = Math.max(0, words.length - 2);
  caption.innerHTML = words.map((word, index) =>
    index === highlightedIndex ? `<span>${esc(word)}</span>` : esc(word)
  ).join(" ");
}

function viewConfigure() {
  if (!PENDING_DRAFT) {
    location.hash = "#/";
    return;
  }
  const d = PENDING_DRAFT;
  renderShell("home", I18N.ui("configure_generate_clips"), "#/");

  const initialDur = Math.max(5, Math.round(d.duration || 180));
  const savedPrefs = loadConfigurePrefs();
  const hasSavedDur = Boolean(savedPrefs?.durPreset);
  const state = {
    totalDur: initialDur,
    trimStart: 0,
    trimEnd: initialDur,
    focus: typeof savedPrefs?.focus === "string" ? savedPrefs.focus : "viral",
    customPrompt: typeof savedPrefs?.customPrompt === "string" ? savedPrefs.customPrompt : "",
    durPreset: hasSavedDur ? savedPrefs.durPreset : initialDur < 30 ? "15-30" : "30-90",
    minLen: hasSavedDur && Number.isFinite(Number(savedPrefs.minLen))
      ? Math.max(5, Number(savedPrefs.minLen))
      : initialDur < 30
        ? 10
        : 30,
    maxLen: hasSavedDur && Number.isFinite(Number(savedPrefs.maxLen))
      ? Math.max(
          (hasSavedDur && Number.isFinite(Number(savedPrefs.minLen)) ? Math.max(5, Number(savedPrefs.minLen)) : 20) + 5,
          Number(savedPrefs.maxLen)
        )
      : initialDur < 30
        ? Math.max(15, initialDur)
        : 90,
    maxClips: Math.max(
      1,
      Math.min(20, Number(savedPrefs?.maxClips || d.max_clips || defaultMaxClips()))
    ),
    mode: savedPrefs?.framingMode === "blur" ||
      (savedPrefs?.framingMode !== "fill" && savedPrefs?.mode === "blur") ? "blur" : "fill",
    smartFraming: ["fill", "blur"].includes(savedPrefs?.framingMode) ? "off" : "auto",
    captionLanguage: savedPrefs?.captionLanguage || "",
    captionStyle: ["yellow", "white", "violet"].includes(savedPrefs?.captionStyle)
      ? savedPrefs.captionStyle
      : "yellow",
    captionPosition: savedPrefs?.captionPosition || "auto",
    captionSize: ["sm", "md", "lg", "xl"].includes(savedPrefs?.captionSize)
      ? savedPrefs.captionSize
      : "md",
    captions: typeof savedPrefs?.captions === "boolean" ? savedPrefs.captions : true,
    uppercase: typeof savedPrefs?.uppercase === "boolean" ? savedPrefs.uppercase : true,
    showTitle: typeof savedPrefs?.showTitle === "boolean" ? savedPrefs.showTitle : false,
    titlePosition: ["top", "center", "bottom"].includes(savedPrefs?.titlePosition)
      ? savedPrefs.titlePosition
      : "top",
    titleDuration: ["always", "start"].includes(savedPrefs?.titleDuration)
      ? savedPrefs.titleDuration
      : "always",
    titleBackground: ["none", "dark", "accent"].includes(savedPrefs?.titleBackground)
      ? savedPrefs.titleBackground
      : "none",
    showCredits: Boolean(savedPrefs?.showCredits),
    creditsText: typeof savedPrefs?.creditsText === "string" ? savedPrefs.creditsText : "",
    skipTranscription: Boolean(savedPrefs?.skipTranscription),
    autoRenderOnAi: Boolean(savedPrefs?.autoRenderOnAi),
  };

  const FOCUS_OPTS = [
    { id: "viral", label: I18N.ui("configure_focus_viral"), desc: I18N.ui("short_hooks_questions_and_punchy_lines") },
    { id: "humor", label: I18N.ui("configure_focus_humor"), desc: I18N.ui("lighthearted_moments_reactions_and_fun_stories") },
    { id: "podcast", label: I18N.ui("configure_focus_podcast"), desc: I18N.ui("complete_question_and_answer_story_blocks") },
    { id: "dicas", label: I18N.ui("tips"), desc: I18N.ui("practical_explanations_steps_and_takeaways") },
    { id: "polemicas", label: I18N.ui("controversial"), desc: I18N.ui("strong_opinions_contrasts_and_debates") },
    { id: "custom", label: I18N.ui("custom_prompt"), desc: I18N.ui("prioritizes_segments_matching_the_topic_or_instructions_you_write") },
  ];

  const DUR_PRESETS = [
    { id: "15-30", label: "15–30 s", min: 15, max: 30 },
    { id: "30-90", label: "30–90 s", min: 30, max: 90 },
    { id: "60-120", label: "1–2 min", min: 60, max: 120 },
    { id: "120-300", label: "2–5 min", min: 120, max: 300 },
    { id: "custom", label: I18N.ui("custom"), min: 20, max: 75 },
  ];

  const STYLES = [
    { id: "yellow", name: I18N.ui("viral_yellow"), preview: I18N.ui("highlighted_word"), color: "#fde047" },
    { id: "white", name: I18N.ui("clean_white"), preview: I18N.ui("minimal_caption"), color: "#ffffff" },
    { id: "violet", name: I18N.ui("lavender"), preview: I18N.ui("studio_style"), color: "#a195ff" },
  ];

  function estClipsText() {
    const span = Math.max(5, state.trimEnd - state.trimStart);
    const avg = (state.minLen + state.maxLen) / 2;
    const est = Math.max(1, Math.min(state.maxClips, Math.round(span / Math.max(15, avg))));
    const low = Math.max(1, Math.min(est, state.maxClips));
    return I18N.ui("configure_estimated_clips", { max: state.maxClips, estimate: low });
  }

  function render() {
    const focusObj = FOCUS_OPTS.find((x) => x.id === state.focus) || FOCUS_OPTS[0];
    const aiReady = Boolean(CFG.ai?.configured || CFG.gemini_configured);

    const youtubeReady = CFG.youtube_ready !== undefined ? CFG.youtube_ready : CFG.cookies_configured !== false;
    const isYtUrl = d.kind === "url" && /(?:youtube\.com|youtu\.be)/i.test(d.url || "");
    const showCookieAlert = isYtUrl && youtubeReady === false;
    const cookieAlertHtml = showCookieAlert
      ? `<div class="warn-box" style="margin:0 0 16px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
           <div>
             <strong>${I18N.ui("youtube_access_not_configured")}</strong>
             <div style="margin-top:2px;color:var(--fg)">${I18N.ui("without_an_active_server_po_token_or")} <span class="mono">cookies.txt</span>${I18N.ui("downloads_or_automatic_duration_detection_may_be_blocked_by_youtube")}</div>
           </div>
           <a class="btn sm" href="#/settings">${I18N.ui("configure_access")}</a>
         </div>`
      : !d.duration_detected
        ? `<div class="warn-box" style="margin:0 0 16px">
             <strong>${I18N.ui("automatic_duration_unavailable_for_this_link")}</strong> ${I18N.ui("adjust_the_total_duration_in_seconds_below_before_generating_clips")}
           </div>`
        : "";

    app.innerHTML = `
      ${cookieAlertHtml}
      <div class="config-layout">
        <div class="config-column">
          <div class="config-block">
            <div class="config-head">
              <h2 class="config-label">${I18N.ui("configure_video_range")}</h2>
              <div class="mono" id="rngText">${fmt(state.trimStart)} - ${fmt(state.trimEnd)}</div>
            </div>
            <div class="range-dual">
              <div>
                <label class="field-label" style="margin-top:0" for="numStart">${I18N.ui("start_seconds")}</label>
                <input id="rngStart" aria-label="${I18N.ui("start_in_the_video")}" type="range" min="0" max="${Math.max(1, state.totalDur - 5)}" value="${state.trimStart}">
                <input id="numStart" class="field num" type="number" min="0" max="${Math.max(1, state.totalDur - 5)}" value="${state.trimStart}" style="margin-top:6px">
              </div>
              <div>
                <label class="field-label" style="margin-top:0" for="numEnd">${I18N.ui("end_seconds")}</label>
                <input id="rngEnd" aria-label="${I18N.ui("end_in_the_video")}" type="range" min="5" max="${state.totalDur}" value="${state.trimEnd}">
                <input id="numEnd" class="field num" type="number" min="5" max="${state.totalDur}" value="${state.trimEnd}" style="margin-top:6px">
              </div>
            </div>
            ${
              !d.duration_detected
                ? `<div class="warn-box row" style="margin-top:10px;justify-content:space-between">
                     <span><span>${I18N.ui("automatic_duration_unavailable_adjust_total_duration_s")}</span>${d.kind === "url" ? ` <span>${I18N.ui("or")}</span> <a href="#/settings" style="color:inherit;font-weight:600;text-decoration:underline">${I18N.ui("set_up_cookies_txt")}</a>` : ""}:</span>
                     <input id="totalDurInput" class="field num" aria-label="${I18N.ui("total_duration_s")}" type="number" min="10" max="36000" value="${state.totalDur}" style="width:110px;padding:6px 10px">
                   </div>`
                : `<div class="mut" style="margin-top:8px">${I18N.ui("video_duration")} <strong class="num">${fmt(state.totalDur)}</strong> (${state.totalDur} s)</div>`
            }
          </div>

          <div class="config-block">
            <div class="config-head">
              <h2 class="config-label">${I18N.ui("what_to_look_for")}</h2>
            </div>
            <div class="focus-grid">
              ${FOCUS_OPTS.map(
                (f) => `<button type="button" class="focus-btn ${state.focus === f.id ? "active" : ""}" data-focus="${f.id}" aria-pressed="${state.focus === f.id}">${f.label}</button>`
              ).join("")}
            </div>
            ${
              state.focus === "custom"
                ? `<div style="margin-top:10px"><input class="field" id="customPrompt" aria-label="${I18N.ui("describe_what_to_look_for")}" value="${esc(state.customPrompt)}" placeholder="${I18N.ui("e_g_moments_about_sales_ai_or_behind_the_scenes")}"></div>`
                : `<div class="mut">${focusObj.desc}</div>`
            }
          </div>

          <div class="config-block">
            <div class="config-head">
              <h2 class="config-label">${I18N.ui("length_and_clip_count")}</h2>
            </div>
            <div class="seg-bar">
              ${DUR_PRESETS.map(
                (p) => `<button type="button" class="seg-btn ${state.durPreset === p.id ? "active" : ""}" data-dur="${p.id}" aria-pressed="${state.durPreset === p.id}">${p.label}</button>`
              ).join("")}
            </div>
            ${
              state.durPreset === "custom"
                ? `<div class="times-grid" style="margin-top:12px">
                    <div><label class="field-label" for="cMin" style="margin-top:0">${I18N.ui("minimum_s")}</label><input class="field" id="cMin" type="number" min="5" max="1800" value="${state.minLen}"></div>
                    <div><label class="field-label" for="cMax" style="margin-top:0">${I18N.ui("maximum_s")}</label><input class="field" id="cMax" type="number" min="10" max="1800" value="${state.maxLen}"></div>
                  </div>`
                : ""
            }
            <div class="row" style="margin-top:12px;justify-content:space-between">
              <span class="mut">${I18N.ui("maximum_clips")}</span>
              <div class="row" style="gap:6px">
                ${[3, 5, 8, 12, 15]
                  .map(
                    (n) => `<button type="button" class="tab-btn ${state.maxClips === n ? "active" : ""}" data-maxc="${n}" aria-pressed="${state.maxClips === n}">${n}</button>`
                  )
                  .join("")}
                <input class="field num" id="cfgMaxClips" aria-label="${I18N.ui("custom_clip_count")}" type="number" min="1" max="20" value="${state.maxClips}" style="width:68px;padding:5px 8px">
              </div>
            </div>
          </div>
        </div>

        <section class="config-block config-visual">
          <div class="config-head">
            <h2 class="config-label">${I18N.ui("captions_and_appearance")}</h2>
          </div>
          <div class="config-select-grid">
            <div>
              <label class="field-label" for="cfgMode" style="margin-top:0">${I18N.ui("vertical_framing")}</label>
              <select class="field" id="cfgMode">
                <option value="auto" ${state.smartFraming === "auto" ? "selected" : ""}>${I18N.ui("smart_framing")}</option>
                <option value="fill" ${state.smartFraming === "off" && state.mode === "fill" ? "selected" : ""}>${I18N.ui("crop_to_center_full_screen")}</option>
                <option value="blur" ${state.smartFraming === "off" && state.mode === "blur" ? "selected" : ""}>${I18N.ui("full_frame_with_blurred_background")}</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="cfgCaptionLanguage">${I18N.ui("caption_language")}</label>
              <select class="field" id="cfgCaptionLanguage">
                ${Object.entries({ "": I18N.ui("caption_language_original"), "pt": I18N.ui("caption_language_portuguese"), "en": I18N.ui("caption_language_english"), "es": I18N.ui("caption_language_spanish"), "fr": I18N.ui("caption_language_french"), "de": I18N.ui("caption_language_german"), "it": I18N.ui("caption_language_italian"), "ja": I18N.ui("caption_language_japanese") }).map(([code,label]) => `<option value="${code}" ${state.captionLanguage === code ? "selected" : ""}>${label}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="config-caption-controls">
            <label class="config-toggle">
              <input type="checkbox" id="cfgCap" ${state.captions ? "checked" : ""}> ${I18N.ui("captions")}
            </label>
            ${captionPositionSelect('id="cfgPosition"', state.captionPosition, state.captions)}
            <select class="field" id="cfgCapSize" aria-label="${I18N.ui("caption_size")}" ${state.captions ? "" : "disabled"}>
              <option value="sm" ${state.captionSize === "sm" ? "selected" : ""}>${I18N.ui("small_compact")}</option>
              <option value="md" ${state.captionSize === "md" ? "selected" : ""}>${I18N.ui("caption_size_medium_default")}</option>
              <option value="lg" ${state.captionSize === "lg" ? "selected" : ""}>${I18N.ui("large_bold")}</option>
              <option value="xl" ${state.captionSize === "xl" ? "selected" : ""}>${I18N.ui("extra_large_maximum")}</option>
            </select>
            <label class="config-uppercase" title="${I18N.ui("uppercase_captions")}">
              <input type="checkbox" id="cfgUp" aria-label="${I18N.ui("uppercase_captions")}" ${state.uppercase ? "checked" : ""} ${state.captions ? "" : "disabled"}>
              <span aria-hidden="true">AA</span>
            </label>
          </div>
          <div class="style-grid">
            ${STYLES.map(
              (st) => `
              <button type="button" class="style-card ${state.captionStyle === st.id ? "active" : ""}" data-style="${st.id}" aria-pressed="${state.captionStyle === st.id}" ${state.captions ? "" : "disabled"}>
                <div class="style-preview" style="color:${st.color}">${esc(st.preview)}</div>
                <div class="mut">${esc(st.name)}</div>
              </button>`
            ).join("")}
          </div>
          <label class="config-toggle config-divider">
            <input type="checkbox" id="cfgShowTitle" ${state.showTitle ? "checked" : ""}> ${I18N.ui("video_title")}
          </label>
          <div class="config-title-grid">
            <div>
              <label class="field-label" for="cfgTitlePos">${I18N.ui("position")}</label>
              <select class="field" id="cfgTitlePos" ${!state.showTitle ? "disabled" : ""}>
                <option value="top" ${state.titlePosition === "top" ? "selected" : ""}>${I18N.ui("top")}</option>
                <option value="center" ${state.titlePosition === "center" ? "selected" : ""}>${I18N.ui("center")}</option>
                <option value="bottom" ${state.titlePosition === "bottom" ? "selected" : ""}>${I18N.ui("bottom")}</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="cfgTitleDur">${I18N.ui("duration")}</label>
              <select class="field" id="cfgTitleDur" ${!state.showTitle ? "disabled" : ""}>
                <option value="always" ${state.titleDuration === "always" ? "selected" : ""}>${I18N.ui("full_video")}</option>
                <option value="start" ${state.titleDuration === "start" ? "selected" : ""}>${I18N.ui("start_only_4s")}</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="cfgTitleBg">${I18N.ui("background")}</label>
              <select class="field" id="cfgTitleBg" ${!state.showTitle ? "disabled" : ""}>
                <option value="none" ${state.titleBackground === "none" ? "selected" : ""}>${I18N.ui("no_background")}</option>
                <option value="dark" ${state.titleBackground === "dark" ? "selected" : ""}>${I18N.ui("dark_bar_edge_to_edge")}</option>
                <option value="accent" ${state.titleBackground === "accent" ? "selected" : ""}>${I18N.ui("caption_colored_bar")}</option>
              </select>
            </div>
          </div>
          <div class="config-credits config-divider">
            <label class="config-toggle">
              <input type="checkbox" id="cfgCredits" ${state.showCredits ? "checked" : ""}> ${I18N.ui("credits")}
            </label>
            <input class="field" aria-label="${I18N.ui("credit_text")}" id="cfgCreditsText" value="${esc(state.creditsText)}" placeholder="${I18N.ui("default_video_author")}" ${!state.showCredits ? "disabled" : ""}>
          </div>
          <div class="config-preview" role="group" aria-label="${I18N.ui("title_captions_and_credits_preview")}">
            <div id="cfgPreviewTitle" class="live-overlay-title" hidden>${I18N.ui("clip_preview_title")}</div>
            <div id="cfgPreviewCaption" class="live-overlay-caption" data-no-i18n hidden></div>
            <div id="cfgPreviewCredits" class="live-overlay-credits" data-no-i18n hidden></div>
          </div>
        </section>

        <aside class="summary-card">
          <div class="summary-video">
            <div class="summary-thumb">
              ${(() => {
                const cfgProxy = d.thumbnail_proxy_url ? fileUrl(d.thumbnail_proxy_url) : "";
                const cfgPreferProxy = Boolean(cfgProxy && /kick\.com/i.test((d.thumbnail_url || "") + " " + (d.url || "")));
                const cfgSrc = cfgPreferProxy ? cfgProxy : d.thumbnail_url || cfgProxy || "";
                const cfgFallback = !cfgPreferProxy && cfgProxy ? ` data-proxy="${esc(cfgProxy)}"` : "";
                return cfgSrc
                  ? `<img src="${esc(cfgSrc)}"${cfgFallback} alt="" referrerpolicy="no-referrer" onerror="if(this.dataset.proxy&&!this.dataset.proxied){this.dataset.proxied='1';this.src=this.dataset.proxy;}else{this.remove();}">`
                  : `<div class="thumb-fallback" style="height:100%">${ICONS.film}</div>`;
              })()}
            </div>
            <div class="grow">
              <div class="project-title">${esc(d.title)}</div>
              <div class="mut"><span data-no-i18n>${esc(d.author)}</span> · <span class="num" id="sumTotalDur">${fmt(state.totalDur)}</span></div>
            </div>
          </div>
          <div class="summary-kv">
            <span class="mut">${I18N.ui("estimated_clips")}</span>
            <strong class="num" id="sumEst">${estClipsText()}</strong>
          </div>
          <label class="config-toggle">
            <input type="checkbox" id="cfgSkipTr" ${state.skipTranscription ? "checked" : ""}>
            <span>${I18N.ui("skip_transcription_no_speech_video")}</span>
          </label>
          ${
            aiReady
              ? `<label class="config-toggle">
                   <input type="checkbox" id="cfgAutoRender" ${state.autoRenderOnAi ? "checked" : ""}>
                   <span>${I18N.ui("auto_render_all_clips_ai_only")}</span>
                 </label>`
              : ""
          }
          <div class="config-actions">
            <button class="hero-cta" id="startBtn" style="margin-top:0">${I18N.ui("configure_generate_clips")}</button>
            <button class="btn ghost" id="draftBtn" style="width:100%">${I18N.ui("save_as_draft_mcp")}</button>
            <a class="btn ghost" href="#/">${I18N.ui("cancel")}</a>
          </div>
        </aside>
      </div>
    `;

    translateConfigureCaptionSample();

    function syncVisualPreview() {
      const title = $("#cfgPreviewTitle");
      const caption = $("#cfgPreviewCaption");
      const credits = $("#cfgPreviewCredits");
      const highlight = CAPTION_STYLE_HEX[state.captionStyle];
      const uppercase = state.uppercase ? "uppercase" : "";

      title.hidden = !state.showTitle;
      title.className = `live-overlay-title pos-${state.titlePosition} bg-${state.titleBackground}`;
      title.style.color = highlight;
      title.style.backgroundColor = state.titleBackground === "accent" ? highlight : "";
      title.style.textTransform = uppercase;

      caption.hidden = !state.captions;
      caption.classList.toggle("caption-centered", state.captionPosition === "center");
      caption.style.fontSize = `${CAPTION_SIZE_PX[state.captionSize]}px`;
      caption.style.textTransform = uppercase;
      caption.style.setProperty("--cfg-caption-highlight", highlight);

      credits.hidden = !state.showCredits;
      credits.textContent = state.creditsText.trim() || d.author || I18N.ui("video_author_placeholder");
    }

    syncVisualPreview();

    function syncRangeLabels() {
      $("#rngText").textContent = `${fmt(state.trimStart)} - ${fmt(state.trimEnd)}`;
      $("#rngStart").value = String(state.trimStart);
      $("#numStart").value = String(state.trimStart);
      $("#rngEnd").value = String(state.trimEnd);
      $("#numEnd").value = String(state.trimEnd);
      $("#sumEst").textContent = estClipsText();
      $("#sumTotalDur").textContent = fmt(state.totalDur);
    }

    const updateStart = (raw) => {
      state.trimStart = Math.max(0, Math.min(Math.round(Number(raw) || 0), state.trimEnd - 5));
      syncRangeLabels();
    };
    const updateEnd = (raw) => {
      state.trimEnd = Math.min(state.totalDur, Math.max(Math.round(Number(raw) || 5), state.trimStart + 5));
      syncRangeLabels();
    };

    $("#rngStart").oninput = (e) => updateStart(e.target.value);
    $("#numStart").onchange = (e) => updateStart(e.target.value);
    $("#rngEnd").oninput = (e) => updateEnd(e.target.value);
    $("#numEnd").onchange = (e) => updateEnd(e.target.value);

    if ($("#totalDurInput")) {
      $("#totalDurInput").onchange = (e) => {
        const nextTotal = Math.max(10, Math.min(36000, Math.round(Number(e.target.value) || 180)));
        state.totalDur = nextTotal;
        state.trimEnd = nextTotal;
        state.trimStart = Math.min(state.trimStart, nextTotal - 5);
        $("#rngStart").max = String(Math.max(1, nextTotal - 5));
        $("#numStart").max = String(Math.max(1, nextTotal - 5));
        $("#rngEnd").max = String(nextTotal);
        $("#numEnd").max = String(nextTotal);
        syncRangeLabels();
      };
    }

    app.querySelectorAll("[data-focus]").forEach((b) => {
      b.onclick = () => {
        state.focus = b.dataset.focus;
        saveConfigurePrefs(state);
        render();
      };
    });
    if ($("#customPrompt")) {
      $("#customPrompt").oninput = (e) => {
        state.customPrompt = e.target.value;
        saveConfigurePrefs(state);
      };
    }

    app.querySelectorAll("[data-dur]").forEach((b) => {
      b.onclick = () => {
        const p = DUR_PRESETS.find((x) => x.id === b.dataset.dur);
        state.durPreset = p.id;
        if (p.id !== "custom") {
          state.minLen = p.min;
          state.maxLen = p.max;
        }
        saveConfigurePrefs(state);
        render();
      };
    });
    if ($("#cMin")) {
      $("#cMin").oninput = (e) => {
        state.minLen = Math.max(5, Number(e.target.value) || 20);
        saveConfigurePrefs(state);
        $("#sumEst").textContent = estClipsText();
      };
      $("#cMax").oninput = (e) => {
        state.maxLen = Math.max(state.minLen + 5, Number(e.target.value) || 75);
        saveConfigurePrefs(state);
        $("#sumEst").textContent = estClipsText();
      };
    }

    app.querySelectorAll("[data-maxc]").forEach((b) => {
      b.onclick = () => {
        state.maxClips = Math.max(1, Math.min(20, Number(b.dataset.maxc) || 8));
        setDefaultMaxClips(state.maxClips);
        saveConfigurePrefs(state);
        render();
      };
    });
    if ($("#cfgMaxClips")) {
      $("#cfgMaxClips").onchange = (e) => {
        state.maxClips = Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 8)));
        setDefaultMaxClips(state.maxClips);
        saveConfigurePrefs(state);
        render();
      };
    }

    $("#cfgMode").onchange = (e) => {
      const framingMode = e.target.value;
      state.smartFraming = framingMode === "auto" ? "auto" : "off";
      if (framingMode !== "auto") state.mode = framingMode;
      saveConfigurePrefs(state);
    };
    $("#cfgCaptionLanguage").onchange = (e) => {
      state.captionLanguage = e.target.value;
      saveConfigurePrefs(state);
    };
    $("#cfgPosition").onchange = e => {
      state.captionPosition = e.target.value;
      saveConfigurePrefs(state);
      syncVisualPreview();
    };
    $("#cfgCapSize").onchange = (e) => {
      state.captionSize = e.target.value;
      saveConfigurePrefs(state);
      syncVisualPreview();
    };
    $("#cfgCap").onchange = (e) => {
      state.captions = e.target.checked;
      $("#cfgPosition").disabled = !state.captions;
      $("#cfgCapSize").disabled = !state.captions;
      $("#cfgUp").disabled = !state.captions;
      app.querySelectorAll("[data-style]").forEach((button) => {
        button.disabled = !state.captions;
      });
      syncVisualPreview();
      saveConfigurePrefs(state);
    };
    $("#cfgUp").onchange = (e) => {
      state.uppercase = e.target.checked;
      syncVisualPreview();
      saveConfigurePrefs(state);
    };
    $("#cfgShowTitle").onchange = (e) => {
      state.showTitle = e.target.checked;
      $("#cfgTitlePos").disabled = !state.showTitle;
      $("#cfgTitleDur").disabled = !state.showTitle;
      $("#cfgTitleBg").disabled = !state.showTitle;
      syncVisualPreview();
      saveConfigurePrefs(state);
    };
    $("#cfgTitlePos").onchange = (e) => {
      state.titlePosition = e.target.value;
      syncVisualPreview();
      saveConfigurePrefs(state);
    };
    $("#cfgTitleDur").onchange = (e) => {
      state.titleDuration = e.target.value;
      saveConfigurePrefs(state);
    };
    $("#cfgTitleBg").onchange = (e) => {
      state.titleBackground = e.target.value;
      syncVisualPreview();
      saveConfigurePrefs(state);
    };
    $("#cfgCredits").onchange = (e) => {
      state.showCredits = e.target.checked;
      $("#cfgCreditsText").disabled = !state.showCredits;
      syncVisualPreview();
      saveConfigurePrefs(state);
    };
    $("#cfgCreditsText").oninput = (e) => {
      state.creditsText = e.target.value;
      syncVisualPreview();
      saveConfigurePrefs(state);
    };
    $("#cfgSkipTr").onchange = (e) => {
      state.skipTranscription = e.target.checked;
      saveConfigurePrefs(state);
    };
    if ($("#cfgAutoRender")) {
      $("#cfgAutoRender").onchange = (e) => {
        state.autoRenderOnAi = e.target.checked;
        saveConfigurePrefs(state);
      };
    }
    app.querySelectorAll("[data-style]").forEach((b) => {
      b.onclick = () => {
        state.captionStyle = b.dataset.style;
        saveConfigurePrefs(state);
        render();
      };
    });

    const submit = async (saveAsDraft) => {
      saveConfigurePrefs(state);
      const startBtn = $("#startBtn");
      const draftBtn = $("#draftBtn");
      startBtn.disabled = true;
      draftBtn.disabled = true;
      if (saveAsDraft) {
        draftBtn.textContent = d.kind === "file" ? I18N.ui("saving_draft") : I18N.ui("creating_draft");
      } else {
        startBtn.textContent = d.kind === "file" ? I18N.ui("uploading_file") : I18N.ui("starting_analysis");
      }

      const options = {
        trim_start: state.trimStart,
        trim_end: state.trimEnd,
        focus: state.focus,
        custom_prompt: state.customPrompt,
        min_len: state.minLen,
        max_len: state.maxLen,
        max_clips: state.maxClips,
        mode: state.mode,
        smart_framing: state.smartFraming,
        captions: state.captions,
        caption_language: state.captionLanguage,
        caption_style: state.captionStyle,
        caption_position: state.captionPosition,
        caption_size: state.captionSize,
        uppercase: state.uppercase,
        show_title: state.showTitle,
        title_position: state.titlePosition,
        title_duration: state.titleDuration,
        title_background: state.titleBackground,
        show_credits: state.showCredits,
        credits_text: state.creditsText,
        skip_transcription: state.skipTranscription,
        auto_render_on_ai: saveAsDraft ? false : Boolean(state.autoRenderOnAi && aiReady),
        save_as_draft: saveAsDraft,
      };
      try {
        let res;
        if (d.kind === "file") {
          const fd = new FormData();
          fd.append("file", d.file);
          fd.append("options", JSON.stringify(options));
          res = await api("/videos/upload", { method: "POST", body: fd });
        } else {
          res = await api("/videos", {
            method: "POST",
            body: {
              url: d.url,
              options,
              meta: {
                title: d.title,
                author: d.author,
                duration: state.totalDur,
                resolution: d.resolution,
                thumbnail_url: d.thumbnail_url,
              },
            },
          });
        }
        PENDING_DRAFT = null;
        if (saveAsDraft && !res.reused) {
          toast(I18N.ui("draft_saved_for_mcp"));
          location.hash = "#/";
        } else {
          location.hash = "#/v/" + res.video_id;
        }
      } catch (err) {
        toast(I18N.error(err));
        startBtn.disabled = false;
        draftBtn.disabled = false;
        startBtn.textContent = I18N.ui("configure_generate_clips");
        draftBtn.textContent = I18N.ui("save_as_draft_mcp");
      }
    };

    $("#startBtn").onclick = () => submit(false);
    $("#draftBtn").onclick = () => submit(true);
  }

  render();
}

// ---------- vídeo, transcrição e cortes ----------
function fmtLogTime(ts) {
  if (!ts) return "--:--:--";
  const d = new Date(ts * 1000);
  return (
    String(d.getHours()).padStart(2, "0") +
    ":" +
    String(d.getMinutes()).padStart(2, "0") +
    ":" +
    String(d.getSeconds()).padStart(2, "0")
  );
}

function renderPipelineSteps(v, tr, engineLabel, compact = false) {
  const segCount = tr.segments?.length || 0;
  const st = v.status;

  let s1State = "pending";
  let s1Sub = I18N.ui("waiting");
  if (st === "queued" && v.queue_stage !== "transcribe" && !v.has_real_media) {
    s1State = "queued";
    s1Sub = queueStatusText({ ...v, queue_stage: v.queue_stage || "download" });
  } else if (st === "downloading") {
    s1State = "active";
    s1Sub = I18N.message(v.message) || I18N.ui("downloading_video");
  } else if (st === "failed" && !v.has_real_media) {
    s1State = "error";
    s1Sub = I18N.ui("download_failed");
  } else if (v.has_real_media || ["transcribing", "selecting", "ready", "draft"].includes(st) || (st === "queued" && v.queue_stage === "transcribe")) {
    s1State = "done";
    s1Sub = `${v.resolution || "MP4"}${v.duration ? ` · ${fmt(v.duration)}` : ""}`;
  }

  let s2State = "pending";
  let s2Sub = I18N.ui("waiting");
  if (st === "queued" && (v.queue_stage === "transcribe" || v.has_real_media)) {
    s2State = "queued";
    s2Sub = queueStatusText({ ...v, queue_stage: "transcribe" });
  } else if (st === "transcribing") {
    s2State = "active";
    s2Sub = I18N.message(v.message) || (isAdmin() ? I18N.ui("transcribing_audio_whisper") : I18N.ui("transcribing_audio"));
  } else if (st === "failed" && v.has_real_media && segCount === 0) {
    s2State = "error";
    s2Sub = I18N.ui("no_transcript");
  } else if (["selecting", "ready", "draft"].includes(st)) {
    if (segCount > 0) {
      s2State = "done";
      const src = tr.source && tr.source !== "none"
        ? (isAdmin() ? tr.source : (tr.source === "whisper" || tr.source === "automatic" ? I18N.ui("transcript_source_automatic") : tr.source))
        : null;
      s2Sub = src ? I18N.ui("transcript_segment_count_source", { count: segCount, source: src }) : I18N.ui("transcript_segment_count", { count: segCount });
    } else {
      s2State = "warn";
      s2Sub = I18N.ui("no_transcript");
    }
  }

  let s3State = "pending";
  let s3Sub = I18N.ui("waiting");
  if (st === "selecting") {
    s3State = "active";
    s3Sub = I18N.message(v.message) || I18N.ui("selecting_best_clips");
  } else if (st === "ready") {
    s3State = v.analysis_engine === "heuristic" ? "warn" : "done";
    s3Sub = I18N.ui("clip_count_engine", { count: v.clips?.length || 0, engine: engineLabel });
  } else if (st === "draft") {
    s3State = "done";
    s3Sub = I18N.ui("pipeline_mcp_draft");
  } else if (st === "failed" && v.has_real_media && segCount > 0) {
    s3State = "error";
    s3Sub = I18N.ui("failed");
  }

  if (compact) {
    const badges = [
      [I18N.ui("result_download"), s1State, s1Sub],
      [I18N.ui("transcription"), s2State, s2Sub],
      [I18N.ui("result_selection_count", { count: v.clips.length }), s3State, s3Sub],
    ];
    return `<div class="result-badges">${badges.map(([label, state, detail]) =>
      `<span class="result-badge ${state}" title="${esc(detail)}"><span aria-hidden="true">${state === "done" ? "✓" : state === "pending" ? "·" : "!"}</span> ${label}</span>`
    ).join("")}</div>`;
  }

  const steps = [
    { label: I18N.ui("download_media"), state: s1State, sub: s1Sub },
    { label: I18N.ui("pipeline_transcription"), state: s2State, sub: s2Sub },
    { label: I18N.ui("clip_selection"), state: s3State, sub: s3Sub },
  ];

  return `<div class="steps-bar">
    ${steps
      .map(
        (s) => `<div class="step-item ${s.state}">
          <div class="step-head"><span class="step-dot"></span><span>${s.label}</span></div>
          <div class="step-sub">${esc(s.sub)}</div>
        </div>`
      )
      .join("")}
  </div>`;
}

const GENERIC_LOG_STEPS = {
  probe: I18N.ui("analysis"),
  download: I18N.ui("media"),
  transcribe: I18N.ui("transcription"),
  select: I18N.ui("log_step_clips"),
  done: I18N.ui("completed"),
  error: I18N.ui("error"),
};

function renderLogsPanel(logs) {
  const admin = isAdmin();
  const rows = (logs || []).length
    ? logs
        .map((l) => {
          const step = admin ? (l.step || "info") : GENERIC_LOG_STEPS[l.step] || l.step || "info";
          const msg = admin ? l.text : I18N.message(l.text);
          return `<div class="log-row ${esc(l.level || "info")}"${admin ? " data-no-i18n" : ""}>
            <span class="log-ts">${fmtLogTime(l.ts)}</span>
            <span class="log-step">[${esc(step)}]</span>
            <span class="log-msg">${esc(msg)}</span>
          </div>`;
        })
        .join("")
    : `<div class="mut">${I18N.ui("waiting_for_execution_logs")}</div>`;

  return `<div class="log-panel">
    <div class="log-head">
      <span id="resultLogsHeading">${I18N.ui("processing_logs")}</span>
      <div class="row">
        <button class="btn ghost sm" type="button" id="copyLogsBtn">${I18N.ui("copy_logs")}</button>
        <button class="btn ghost sm" type="button" data-close-result-dialog>${I18N.ui("close")}</button>
      </div>
    </div>
    <div class="log-box" id="logBox">${rows}</div>
  </div>`;
}

const CLIP_SORT = new Map();
const CLIP_VIEW_MODE = new Map(); // videoId -> "grid" | "full"

async function viewVideo(id) {
  const sortMode = CLIP_SORT.get(id) || "score";
  const [v, tr] = await Promise.all([
    api(`/videos/${id}?sort=${encodeURIComponent(sortMode)}`),
    api(`/videos/${id}/transcript`).catch(() => ({ segments: [], source: "none" })),
  ]);
  if (location.hash !== "#/v/" + id) return;
  const prevTrEl = $("#trEdit");
  const prevTrDialog = $("#trDetails");
  const prevTrDirty = prevTrEl?.dataset.videoId === id && prevTrEl.dataset.dirty === "1"
    ? prevTrEl.value
    : null;
  const prevTrOpen = prevTrDialog?.dataset.videoId === id && prevTrDialog.open;
  renderShell("home", v.title || I18N.ui("video"), "#/");

  const isDraft = v.status === "draft";
  const isQueued = v.status === "queued";
  const isProcessing = !["ready", "failed", "draft"].includes(v.status);
  const logs = Array.isArray(v.logs) ? v.logs : [];
  const logsOpen = OPEN_LOGS.has(id);
  const pct = Math.max(8, Math.min(100, Number(v.progress ?? 20)));
  const viewMode = CLIP_VIEW_MODE.get(id) || "grid";
  const engineLabel =
    v.ai_label
      ? v.ai_label
      : v.analysis_engine === "gemini"
        ? I18N.ui("gemini_ai")
        : v.analysis_engine === "ai"
          ? I18N.ui("configured_ai")
          : v.analysis_engine === "mcp"
            ? I18N.ui("ai_via_mcp")
            : v.analysis_engine === "heuristic"
              ? I18N.ui("analysis_engine_automatic")
              : I18N.ui("analysis_engine_waiting");

  const transcriptSummary = {
    segments: I18N.ui("transcript_segment_count", { count: tr.segments?.length || 0 }),
    source: tr.source && tr.source !== "none"
      ? (isAdmin() ? tr.source : (tr.source === "whisper" || tr.source === "automatic" ? I18N.ui("transcript_source_automatic") : tr.source))
      : I18N.ui("transcript_no_source"),
    language: tr.language,
  };

  app.innerHTML = `
    <header class="card result-header">
      <div class="result-heading">
        <h1 data-no-i18n>${esc(v.title || I18N.ui("video"))}</h1>
        <div class="meta-line">
          ${v.author ? `<span data-no-i18n>${esc(v.author)}</span>` : ""}
          ${v.duration ? `<span aria-hidden="true">·</span><span class="num">${fmt(v.duration)}</span>` : ""}
          ${v.resolution ? `<span aria-hidden="true">·</span><span class="num">${esc(v.resolution)}</span>` : ""}
          <span aria-hidden="true">·</span>
          <span class="status-text ${v.status === "ready" ? "ok" : v.status === "failed" ? "bad" : isQueued ? "queue" : "warn"}">${
            esc(isQueued ? queueStatusText(v) : statusText(v.status))
          }</span>
          ${v.status === "ready" ? `<span aria-hidden="true">·</span><span>${esc(engineLabel)}</span>` : ""}
        </div>
        ${!isProcessing && v.status !== "failed" ? renderPipelineSteps(v, tr, engineLabel, true) : ""}
      </div>
      <div class="row result-actions">
        ${/^https?:\/\//i.test(v.source_url || "") ? `<a class="btn ghost sm" href="${esc(v.source_url)}" target="_blank" rel="noopener noreferrer">${I18N.ui("open_original_video")}</a>` : ""}
        <button class="btn ghost sm" type="button" id="openTranscript">${I18N.ui("result_transcript_count", { count: tr.segments?.length || 0 })}</button>
        <button class="btn ghost sm" type="button" id="toggleLogs">${I18N.ui("result_logs_count", { count: logs.length })}</button>
        <select class="field" id="reMaxClips" aria-label="${I18N.ui("maximum_number_of_clips")}">
          ${[3, 5, 8, 12, 15, 20]
            .map(
              (n) => `<option value="${n}" ${(v.options?.max_clips || 8) === n ? "selected" : ""}>${I18N.ui("configure_max_clips", { max: n })}</option>`
            )
            .join("")}
        </select>
        <button class="btn ghost sm" id="re">${isDraft ? I18N.ui("generate_now_on_web") : I18N.ui("re_analyze")}</button>
        <button class="btn danger sm" id="del">${I18N.ui("delete")}</button>
      </div>
    </header>

    ${isProcessing || v.status === "failed" || isDraft || (!v.has_real_media && v.status === "ready") ? `<div class="card result-progress">
      ${isProcessing || v.status === "failed" ? renderPipelineSteps(v, tr, engineLabel) : ""}

      ${
        isProcessing
          ? isQueued
            ? `<div class="bar queued" style="margin-top:12px"><i style="width:100%"></i></div>
               <div class="row" style="margin-top:6px;justify-content:space-between;align-items:center">
                 <div class="mut"><span class="status-text queue">${esc(queueStatusText(v))}</span> <span aria-hidden="true">·</span> <span>${I18N.ui("waiting_for_a_free_slot_in_the_queue")}</span></div>
                 ${cancelQueueButton("video", id)}
                 ${v.queue_stage === "transcribe" ? `<button class="btn ghost sm" type="button" id="skipTrBtn">${I18N.ui("skip_transcription")}</button>` : ""}
               </div>`
            : `<div class="bar" style="margin-top:12px"><i style="width:${pct}%"></i></div>
               <div class="row" style="margin-top:6px;justify-content:space-between;align-items:center">
                 <div class="mut"><span>${esc(I18N.message(v.message) || I18N.ui("analyzing_video_and_preparing_transcription"))}</span> <span aria-hidden="true">·</span> <span class="num">${pct}%</span>${
                   v.estimated_remaining_seconds > 0 ? ` <span aria-hidden="true">·</span> <span class="num">~${fmt(v.estimated_remaining_seconds)}</span>` : ""
                 }</div>
                 ${v.status === "transcribing" ? `<button class="btn ghost sm" type="button" id="skipTrBtn">${I18N.ui("skip_transcription")}</button>` : ""}
               </div>`
          : ""
      }

      ${
        isDraft
          ? `<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--line)">
               <div style="font-weight:600;margin-bottom:4px">${I18N.ui("draft_ready_for_your_ai_via_mcp")}</div>
               <div class="mut">
                 ${I18N.ui("video_id")} <code class="mono">${esc(v.id)}</code> ${I18N.ui("focus")} <strong>${esc(v.options?.focus || "viral")}</strong> ${I18N.ui("target_length")} <span class="num">${esc(v.options?.min_len || 30)}–${esc(v.options?.max_len || 90)}s</span>
               </div>
               <div class="mut" style="margin-top:6px">
                 ${I18N.ui("in_your_mcp_client_ask_the_ai_to_call")} <code class="mono">list_drafts</code>${I18N.ui("read")} <code class="mono">get_video_config_and_transcript</code> ${I18N.ui("and_submit_clips_with")} <code class="mono">save_ai_clips</code> ${I18N.ui("or_use")} <code class="mono">generate_clips_with_ai</code>${I18N.ui("label")}
               </div>
             </div>`
          : ""
      }

      ${
        !v.has_real_media && v.status === "ready"
          ? `<div class="mut" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line)">
               ${I18N.ui("the_original_video_file_is_not_available_on_the_server")}
             </div>`
          : ""
      }
      ${v.status === "failed" ? `<div class="err">${esc(I18N.message(v.error))}</div>` : ""}
    </div>` : ""}
    ${v.warning ? `<section class="warn-box result-warning">
      <div><strong>${I18N.ui("warning")}</strong> <span>${esc(I18N.message(v.warning))}</span></div>
      <button class="btn ghost sm" type="button" id="openWarningLogs">${I18N.ui("result_view_details")}</button>
    </section>` : ""}

    <dialog class="result-dialog" id="resultLogs" aria-labelledby="resultLogsHeading">
      ${renderLogsPanel(logs)}
    </dialog>

    <dialog class="result-dialog result-transcript" id="trDetails" data-video-id="${esc(id)}" aria-labelledby="resultTranscriptHeading">
      <div class="row result-dialog-head">
        <strong id="resultTranscriptHeading">${tr.language && tr.language !== "und" ? I18N.ui("transcript_summary_language", transcriptSummary) : I18N.ui("transcript_summary", transcriptSummary)}</strong>
        <button class="btn ghost sm" type="button" data-close-result-dialog>${I18N.ui("close")}</button>
      </div>
      <div style="margin-top:12px">
        ${
          tr.segments?.length
            ? `<div class="transcript-list">
                ${tr.segments
                  .slice(0, 120)
                  .map(
                    (s) => `<div class="transcript-row">
                      <span class="mono mut">${fmt(s.start)}</span>
                      <span data-no-i18n>${esc(s.text)}</span>
                    </div>`
                  )
                  .join("")}
               </div>`
            : `<div class="mut" style="margin-bottom:8px">${I18N.ui("this_video_has_no_transcript_yet_use_transcribe_again_or")} <code class="mono">[mm:ss]</code> ${I18N.ui("at_the_start_and_save")}</div>`
        }
        <label class="field-label" for="trEdit">${I18N.ui("edit_or_paste_transcript")}</label>
        <textarea class="field" id="trEdit" data-video-id="${esc(id)}" rows="3" placeholder="${I18N.ui("transcript_example_placeholder")}">${esc(
          prevTrDirty !== null
            ? prevTrDirty
            : (tr.segments || []).map((s) => `[${fmt(s.start)}] ${s.text}`).join("\n")
        )}</textarea>
        <div class="row" style="margin-top:8px">
          <button class="btn sm" id="saveTr">${I18N.ui("save_transcript")}</button>
          <button class="btn ghost sm" id="reTr" ${v.has_real_media && !isProcessing ? "" : "disabled"}>${I18N.ui("transcribe_again")}</button>
        </div>
      </div>
    </dialog>

    <div class="section-bar clip-toolbar">
      <h2 class="section-title">${I18N.ui("suggested_clips_count", { count: v.clips.length })}</h2>
      ${
        v.clips.length
          ? `<div class="row suggested-clips-controls">
               <div class="seg-tabs" role="group" aria-label="${I18N.ui("clips_display_mode")}">
                 <button type="button" class="seg-tab ${viewMode === "grid" ? "active" : ""}" aria-pressed="${viewMode === "grid"}" id="clipViewGrid">${I18N.ui("clip_grid")}</button>
                 <button type="button" class="seg-tab ${viewMode === "full" ? "active" : ""}" aria-pressed="${viewMode === "full"}" id="clipViewFull">${I18N.ui("full_editor")}</button>
               </div>
               ${v.clips.length > 1 ? `<select class="field" id="clipSort">
                 <option value="score" ${sortMode === "score" ? "selected" : ""}>${I18N.ui("order_top_score")}</option>
                 <option value="chronological" ${sortMode === "chronological" ? "selected" : ""}>${I18N.ui("order_chronological")}</option>
               </select>` : ""}
               <button type="button" class="btn sm" id="renderAll">${I18N.ui("render_all")}</button>
             </div>`
          : ""
      }
    </div>
    <div id="clips" class="${viewMode === "grid" ? "clips-grid" : "clips-list"}">
      ${
        v.clips.map((c) => clipCard(c, v, viewMode, false, tr)).join("") ||
        `<div class="empty-state">${
          isProcessing
            ? I18N.ui("waiting_for_analysis_to_finish")
            : isDraft
              ? I18N.ui("waiting_for_generation_via_mcp_or_click_generate_now_on")
              : I18N.ui("no_clips_found_for_these_criteria")
        }</div>`
      }
    </div>
  `;

  if ($("#trEdit")) {
    if (prevTrDirty !== null) $("#trEdit").dataset.dirty = "1";
    $("#trEdit").oninput = (e) => {
      e.target.dataset.dirty = "1";
    };
  }

  const transcriptDialog = $("#trDetails");
  const logsDialog = $("#resultLogs");
  const showLogsDialog = () => {
    OPEN_LOGS.add(id);
    logsDialog.showModal();
    const logBox = $("#logBox");
    logBox.scrollTop = logBox.scrollHeight;
  };
  logsDialog.onclose = () => {
    if (logsDialog.isConnected && !logsDialog.open) OPEN_LOGS.delete(id);
  };
  $("#toggleLogs").onclick = showLogsDialog;
  $("#openTranscript").onclick = () => transcriptDialog.showModal();
  const warningDetails = $("#openWarningLogs");
  if (warningDetails) warningDetails.onclick = showLogsDialog;
  app.querySelectorAll("[data-close-result-dialog]").forEach((button) => {
    button.onclick = () => button.closest("dialog").close();
  });
  if (logsOpen) showLogsDialog();
  else if (prevTrOpen) transcriptDialog.showModal();

  if ($("#copyLogsBtn")) {
    $("#copyLogsBtn").onclick = () => {
      const admin = isAdmin();
      const txt = logs
        .map((l) => {
          const step = admin ? (l.step || "info") : GENERIC_LOG_STEPS[l.step] || l.step || "info";
          const msg = admin ? l.text : I18N.message(l.text);
          return `${fmtLogTime(l.ts)} [${step}] ${msg}`;
        })
        .join("\n");
      copyText(I18N.resolve(txt || I18N.ui("no_logs_yet")), I18N.ui("logs_copied"));
    };
  }

  wireQueueCancellation(app, () => viewVideo(id));
  if ($("#skipTrBtn")) {
    $("#skipTrBtn").onclick = async () => {
      const btn = $("#skipTrBtn");
      btn.disabled = true;
      btn.textContent = I18N.ui("skipping");
      try {
        await api(`/videos/${id}/skip-transcription`, { method: "POST", body: {} });
        toast(I18N.ui("skipping_transcription"));
        viewVideo(id);
      } catch (e) {
        toast(I18N.error(e));
        btn.disabled = false;
        btn.textContent = I18N.ui("skip_transcription");
      }
    };
  }

  if ($("#clipViewGrid")) {
    $("#clipViewGrid").onclick = () => {
      CLIP_VIEW_MODE.set(id, "grid");
      viewVideo(id).catch((err) => toast(I18N.error(err)));
    };
  }
  if ($("#clipViewFull")) {
    $("#clipViewFull").onclick = () => {
      CLIP_VIEW_MODE.set(id, "full");
      viewVideo(id).catch((err) => toast(I18N.error(err)));
    };
  }

  if ($("#clipSort")) {
    $("#clipSort").onchange = (e) => {
      CLIP_SORT.set(id, e.target.value === "chronological" ? "chronological" : "score");
      viewVideo(id).catch((err) => toast(I18N.error(err)));
    };
  }

  if (isProcessing) {
    poll = setTimeout(() => {
      if (location.hash === "#/v/" + id) {
        viewVideo(id).catch((e) => toast(I18N.error(e)));
      }
    }, 1200);
  }

  $("#re").onclick = async () => {
    const btn = $("#re");
    btn.disabled = true;
    btn.textContent = I18N.ui("generating_clips");
    try {
      const maxClips = Number($("#reMaxClips")?.value || v.options?.max_clips || 8);
      const out = await api(`/videos/${id}/reanalyze`, { method: "POST", body: { max_clips: maxClips } });
      if (out?.ai_error) {
        toast(I18N.ui("ai_automatic_fallback", { error: I18N.message(out.ai_error) }), "err");
      } else {
        toast(I18N.ui("clips_generated"));
      }
      viewVideo(id);
    } catch (e) {
      toast(I18N.error(e));
      btn.disabled = false;
      btn.textContent = isDraft ? I18N.ui("generate_now_on_web") : I18N.ui("re_analyze");
    }
  };

  $("#reTr").onclick = async () => {
    const btn = $("#reTr");
    btn.disabled = true;
    try {
      await api(`/videos/${id}/transcribe`, { method: "POST", body: {} });
      toast(I18N.ui("transcription_started"));
      OPEN_LOGS.add(id);
      viewVideo(id);
    } catch (e) {
      toast(I18N.error(e));
      btn.disabled = false;
    }
  };

  $("#saveTr").onclick = async () => {
    try {
      await api(`/videos/${id}/transcript`, {
        method: "PUT",
        body: { text: $("#trEdit").value },
      });
      $("#trEdit").dataset.dirty = "0";
      toast(I18N.ui("transcript_updated"));
      viewVideo(id);
    } catch (e) {
      toast(I18N.error(e));
    }
  };

  $("#del").onclick = async () => {
    await api("/videos/" + id, { method: "DELETE" });
    toast(I18N.ui("video_deleted"));
    location.hash = "#/";
  };

  if ($("#renderAll")) {
    $("#renderAll").onclick = async () => {
      let started = 0;
      for (const c of v.clips) {
        try {
          const cardEl = $("#c" + c.id);
          const hasEditForm = Boolean(cardEl && $('[data-o="smart_framing"]', cardEl));
          const f = hasEditForm ? readClipFields(cardEl) : null;
          const o = hasEditForm ? readClipOptions(cardEl) : {
            smart_framing: c.options?.smart_framing ?? null,
            mode: c.options?.mode ?? v.options?.mode ?? "fill",
            crop_x: c.options?.crop_x ?? 0.5,
            caption_style: c.options?.caption_style ?? v.options?.caption_style ?? "yellow",
            caption_size: c.options?.caption_size ?? v.options?.caption_size ?? "md",
            captions: (c.options?.captions ?? v.options?.captions) !== false,
            uppercase: (c.options?.uppercase ?? v.options?.uppercase) !== false,
            show_title: Boolean(c.options?.show_title ?? v.options?.show_title),
            title_position: c.options?.title_position ?? v.options?.title_position ?? "top",
            title_duration: c.options?.title_duration ?? v.options?.title_duration ?? "always",
            title_background: c.options?.title_background ?? v.options?.title_background ?? "none",
            show_credits: Boolean(c.options?.show_credits ?? v.options?.show_credits),
            credits_text: typeof (c.options?.credits_text ?? v.options?.credits_text) === "string"
              ? (c.options?.credits_text ?? v.options?.credits_text)
              : "",
          };
          const updated = await api(`/clips/${c.id}`, {
            method: "PATCH",
            body: f ? { ...f, options: o } : { options: o },
          });
          Object.assign(c, updated);
          await api(`/clips/${c.id}/render`, { method: "POST", body: clipRenderRequest(o, v) });
          CLIP_PREVIEW_TAB.set(c.id, "render");
          started++;
        } catch (err) {
          if (err && /manutenção|maintenance|shutting down/i.test(err.message || "")) {
            toast(I18N.error(err));
            break;
          }
        }
      }
      if (started) {
        toast(I18N.ui("renders_started_count", { count: started }));
      } else {
        toast(I18N.ui("could_not_start_renders"));
      }
      viewVideo(id);
    };
  }

  v.clips.forEach((c) => wireClip(c, v, viewMode, null, tr));
}

function readClipFields(el) {
  return Object.fromEntries(
    [...el.querySelectorAll("[data-f]")].map((i) => [
      i.dataset.f,
      i.type === "number" ? parseFloat(i.value) : i.value,
    ])
  );
}

function readClipOptions(el) {
  const showTitleEl = $('[data-o="show_title"]', el);
  return {
    smart_framing: $('[data-o="smart_framing"]', el).value || null,
    mode: $('[data-o="mode"]', el).value,
    crop_x: parseFloat($('[data-o="crop_x"]', el).value || "0.5"),
    caption_style: $('[data-o="caption_style"]', el).value,
    caption_position: $('[data-o="caption_position"]', el).value,
    caption_size: $('[data-o="caption_size"]', el).value,
    captions: $('[data-o="captions"]', el).checked,
    uppercase: $('[data-o="uppercase"]', el).checked,
    show_title: showTitleEl.type === "checkbox" ? showTitleEl.checked : showTitleEl.value === "1",
    title_position: $('[data-o="title_position"]', el).value,
    title_duration: $('[data-o="title_duration"]', el).value,
    title_background: $('[data-o="title_background"]', el).value,
    show_credits: $('[data-o="show_credits"]', el).checked,
    credits_text: $('[data-o="credits_text"]', el).value,
  };
}

function clipRenderRequest(options, video) {
  const { mode, crop_x, smart_framing, ...request } = options;
  if (smart_framing != null) request.smart_framing = smart_framing;
  if ((smart_framing ?? video.options?.smart_framing) !== "auto") {
    request.mode = mode;
    request.crop_x = crop_x;
  }
  return request;
}

function formatCropLabel(cropVal) {
  const pct = Math.round((Number.isFinite(cropVal) ? cropVal : 0.5) * 100);
  const side = pct < 35 ? I18N.ui("clip_crop_left") : pct > 65 ? I18N.ui("clip_crop_right") : I18N.ui("clip_crop_center");
  return I18N.ui("clip_crop_position", { percent: pct, side });
}

const CAPTION_STYLE_HEX = {
  yellow: "#ffe500",
  white: "#ffffff",
  violet: "#9c9eff",
};

const CAPTION_SIZE_PX = {
  sm: 12,
  md: 15,
  lg: 18.5,
  xl: 22,
};

function videoPreviewPoster(v) {
  if (!v) return "";
  if (v.has_thumbnail) return fileUrl(`/api/videos/${v.id}/thumb.jpg`);
  if (v.thumbnail_proxy_url) return fileUrl(v.thumbnail_proxy_url);
  return "";
}

function pickSampleCaption(tr, start, end, atSec = null) {
  const fallback = I18N.t("caption_preview_sample").split(/\s+/).filter(Boolean);
  const segs = Array.isArray(tr?.segments) ? tr.segments : [];
  if (!segs.length) return { words: fallback, activeIdx: 1 };

  const inRange = segs.filter((s) => Number(s.end) > start && Number(s.start) < end && String(s.text || "").trim());
  const chosen =
    (atSec !== null ? inRange.find((s) => atSec >= Number(s.start) && atSec <= Number(s.end)) : null) ||
    inRange[0] ||
    segs.find((s) => String(s.text || "").trim());

  if (!chosen) return { words: fallback, activeIdx: 1 };

  const rawWords = Array.isArray(chosen.words) && chosen.words.length
    ? chosen.words.filter((w) => String(w.w || "").trim())
    : String(chosen.text || "").trim().split(/\s+/).filter(Boolean).map((w) => ({ w }));

  if (!rawWords.length) return { words: fallback, activeIdx: 1 };

  let sliceStart = 0;
  let activeIdx = Math.min(1, rawWords.length - 1);
  if (atSec !== null && Array.isArray(chosen.words) && chosen.words.length) {
    const idx = chosen.words.findIndex((w) => atSec >= Number(w.start) && atSec <= Number(w.end) + 0.12);
    if (idx >= 0) {
      sliceStart = Math.max(0, idx - 1);
      activeIdx = idx - sliceStart;
    }
  }
  const windowWords = rawWords.slice(sliceStart, sliceStart + 4).map((w) => String(w.w || w).trim()).filter(Boolean);
  if (!windowWords.length) return { words: fallback, activeIdx: 1 };
  return {
    words: windowWords,
    activeIdx: Math.min(activeIdx, windowWords.length - 1),
  };
}

function renderLiveStageHtml(c, v) {
  const poster = videoPreviewPoster(v);
  return `
    <div class="live-stage-916" data-live-stage>
      ${
        poster
          ? `<img class="live-stage-bg" data-live-bg src="${esc(poster)}" alt="" hidden>`
          : `<div class="live-stage-bg" data-live-bg hidden style="background:radial-gradient(circle at 50% 45%,#282c3d,#0a0b10)"></div>`
      }
      <div class="live-stage-fg">
        ${
          poster
            ? `<img class="live-stage-media" data-live-img src="${esc(poster)}" alt="">`
            : `<div class="live-stage-placeholder"><span>${I18N.ui("vertical_preview")}</span></div>`
        }
      </div>
      <div class="live-overlay-title" data-prev-title data-no-i18n hidden></div>
      <div class="live-overlay-caption" data-prev-caption data-no-i18n hidden></div>
      <div class="live-overlay-credits" data-prev-credits data-no-i18n hidden></div>
    </div>
  `;
}

const VP_ICONS = {
  play: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5l12 7-12 7V5z"/></svg>`,
  pause: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>`,
  rw: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 17l-5-5 5-5"/><path d="M18 17l-5-5 5-5"/></svg>`,
  fw: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 17l5-5-5-5"/><path d="M6 17l5-5-5-5"/></svg>`,
  vol: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  muted: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`,
  fsEnter: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5"/><path d="M20 9V4h-5"/><path d="M4 15v5h5"/><path d="M20 15v5h-5"/></svg>`,
  fsExit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4v5H4"/><path d="M15 4v5h5"/><path d="M9 20v-5H4"/><path d="M15 20v-5h5"/></svg>`,
};

const CLIP_WARN_SEEN = new Set();

function renderWarnSlot(slotEl, clipId, renderObj, alignLeft = false) {
  if (!slotEl) return;
  const warnings = Array.isArray(renderObj?.warnings) ? renderObj.warnings.filter(Boolean) : [];
  if (!warnings.length) {
    delete slotEl.dataset.warnKey;
    slotEl.hidden = true;
    slotEl.innerHTML = "";
    return;
  }
  const text = warnings.map((w) => I18N.message(w)).join(" · ");
  const seenKey = `${clipId}:${renderObj.id}:${text}`;
  if (slotEl.dataset.warnKey === seenKey && slotEl.firstElementChild) {
    slotEl.hidden = false;
    return;
  }
  slotEl.dataset.warnKey = seenKey;
  slotEl.hidden = false;

  const startOpen = !CLIP_WARN_SEEN.has(seenKey);
  CLIP_WARN_SEEN.add(seenKey);

  slotEl.innerHTML = `
    <span class="clip-warn-wrap ${alignLeft ? "align-left" : ""} ${startOpen ? "is-open" : ""}" data-warn-wrap>
      <button type="button" class="clip-warn-btn" data-warn-btn aria-label="${esc(I18N.ui("view_warning"))}" aria-expanded="${startOpen ? "true" : "false"}" title="${esc(text)}">!</button>
      <div class="clip-warn-pop" role="status">
        <span data-no-i18n>${esc(text)}</span>
      </div>
    </span>
  `;

  const wrap = $("[data-warn-wrap]", slotEl);
  const btn = $("[data-warn-btn]", slotEl);
  let collapseTimer = null;

  const setOpen = (open, pulse = false) => {
    if (!wrap || !btn) return;
    wrap.classList.toggle("is-open", open);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (pulse && !open) {
      btn.classList.add("just-collapsed");
      setTimeout(() => btn.classList.remove("just-collapsed"), 650);
    }
  };

  if (startOpen) {
    collapseTimer = setTimeout(() => {
      if (document.body.contains(wrap)) setOpen(false, true);
    }, 4500);
  }

  if (btn) {
    btn.onclick = (e) => {
      e.stopPropagation();
      clearTimeout(collapseTimer);
      setOpen(!wrap.classList.contains("is-open"));
    };
  }

  const onDocClick = (e) => {
    if (!document.body.contains(wrap)) {
      document.removeEventListener("click", onDocClick);
      return;
    }
    if (!wrap.contains(e.target) && wrap.classList.contains("is-open")) {
      clearTimeout(collapseTimer);
      setOpen(false);
    }
  };
  document.addEventListener("click", onDocClick);
}

function buildCutsoPlayerHtml(src, { preload = "metadata", className = "", duration = 0 } = {}) {
  const knownDur = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 0;
  return `
    <div class="cutso-player ${esc(className)}" data-cutso-player data-known-duration="${knownDur}">
      <video playsinline preload="${esc(preload)}" src="${esc(src)}"></video>
      <div class="cutso-player-hud" data-player-hud>
        <div class="cutso-player-timeline">
          <div class="cutso-seek" data-vp="seek" role="slider" tabindex="0" aria-label="${I18N.ui("video_progress")}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="cutso-seek-track">
              <div class="cutso-seek-fill" data-vp="fill"></div>
            </div>
          </div>
          <span class="cutso-player-time num" data-vp="time">0:00 / ${fmt(knownDur)}</span>
        </div>
        <div class="cutso-player-controls">
          <button type="button" class="cutso-vp-btn" data-vp="mute" aria-label="${I18N.ui("mute")}" title="${I18N.ui("mute")}" aria-pressed="false">${VP_ICONS.vol}</button>
          <button type="button" class="cutso-vp-btn" data-vp="rw" aria-label="${I18N.ui("rewind_5_seconds")}" title="${I18N.ui("rewind_5_seconds")}">${VP_ICONS.rw}</button>
          <button type="button" class="cutso-vp-btn is-primary" data-vp="play" aria-label="${I18N.ui("play")}" title="${I18N.ui("play")}">${VP_ICONS.play}</button>
          <button type="button" class="cutso-vp-btn" data-vp="fw" aria-label="${I18N.ui("forward_5_seconds")}" title="${I18N.ui("forward_5_seconds")}">${VP_ICONS.fw}</button>
          <button type="button" class="cutso-vp-btn" data-vp="fs" aria-label="${I18N.ui("fullscreen")}" title="${I18N.ui("fullscreen")}" aria-pressed="false">${VP_ICONS.fsEnter}</button>
        </div>
      </div>
    </div>
  `;
}

function wireCutsoPlayers(root = document) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll("[data-cutso-player]").forEach((wrap) => {
    if (wrap.dataset.vpWired === "1") return;
    wrap.dataset.vpWired = "1";
    const video = $("video", wrap);
    const hud = $("[data-player-hud]", wrap);
    const seekEl = $('[data-vp="seek"]', wrap);
    const fillEl = $('[data-vp="fill"]', wrap);
    const timeEl = $('[data-vp="time"]', wrap);
    const playBtn = $('[data-vp="play"]', wrap);
    const rwBtn = $('[data-vp="rw"]', wrap);
    const fwBtn = $('[data-vp="fw"]', wrap);
    const muteBtn = $('[data-vp="mute"]', wrap);
    const fsBtn = $('[data-vp="fs"]', wrap);
    if (!video) return;

    let hideTimer;
    const showControls = () => {
      clearTimeout(hideTimer);
      wrap.classList.add("controls-visible");
      hideTimer = setTimeout(() => wrap.classList.remove("controls-visible"), 2000);
    };
    for (const event of ["pointerenter", "pointermove", "pointerdown"]) {
      wrap.addEventListener(event, showControls);
    }
    wrap.addEventListener("pointerleave", () => {
      clearTimeout(hideTimer);
      wrap.classList.remove("controls-visible");
    });

    const knownDur = Number(wrap.dataset.knownDuration || 0);
    const getDuration = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
      return knownDur > 0 ? knownDur : 0;
    };

    const syncTimeline = () => {
      const dur = getDuration();
      const cur = Math.max(0, Number(video.currentTime) || 0);
      const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
      if (fillEl) fillEl.style.width = `${pct.toFixed(2)}%`;
      if (seekEl) seekEl.setAttribute("aria-valuenow", String(Math.round(pct)));
      if (timeEl) timeEl.textContent = `${fmt(cur)} / ${fmt(dur)}`;
    };

    const sync = () => {
      const playing = !video.paused && !video.ended;
      wrap.classList.toggle("is-playing", playing);
      if (playBtn) {
        playBtn.innerHTML = playing ? VP_ICONS.pause : VP_ICONS.play;
        const lbl = playing ? I18N.ui("pause") : I18N.ui("play");
        playBtn.setAttribute("aria-label", lbl);
        playBtn.title = lbl;
      }
      if (muteBtn) {
        const isMuted = Boolean(video.muted || video.volume === 0);
        muteBtn.innerHTML = isMuted ? VP_ICONS.muted : VP_ICONS.vol;
        muteBtn.setAttribute("aria-pressed", isMuted ? "true" : "false");
        const lbl = isMuted ? I18N.ui("unmute") : I18N.ui("mute");
        muteBtn.setAttribute("aria-label", lbl);
        muteBtn.title = lbl;
      }
      if (fsBtn) {
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        const inFs = fsEl === wrap || fsEl === video;
        fsBtn.innerHTML = inFs ? VP_ICONS.fsExit : VP_ICONS.fsEnter;
        fsBtn.setAttribute("aria-pressed", inFs ? "true" : "false");
        const lbl = inFs ? I18N.ui("exit_fullscreen") : I18N.ui("fullscreen");
        fsBtn.setAttribute("aria-label", lbl);
        fsBtn.title = lbl;
      }
      syncTimeline();
    };

    const togglePlay = async () => {
      if (video.paused || video.ended) {
        document.querySelectorAll("[data-cutso-player] video").forEach((other) => {
          if (other !== video && !other.paused) other.pause();
        });
        try {
          await video.play();
        } catch {}
      } else {
        video.pause();
      }
      sync();
    };

    if (hud) {
      hud.addEventListener("click", (e) => e.stopPropagation());
    }

    video.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePlay();
    });

    if (seekEl) {
      const seekAtClientX = (clientX) => {
        const rect = seekEl.getBoundingClientRect();
        if (!rect.width) return;
        const dur = getDuration();
        if (!dur) return;
        const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        video.currentTime = frac * dur;
        syncTimeline();
      };
      let dragging = false;
      seekEl.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        dragging = true;
        wrap.classList.add("is-scrubbing");
        if (seekEl.setPointerCapture) {
          try {
            seekEl.setPointerCapture(e.pointerId);
          } catch {}
        }
        seekAtClientX(e.clientX);
      });
      seekEl.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        seekAtClientX(e.clientX);
      });
      const stopDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        wrap.classList.remove("is-scrubbing");
        if (seekEl.releasePointerCapture) {
          try {
            seekEl.releasePointerCapture(e.pointerId);
          } catch {}
        }
      };
      seekEl.addEventListener("pointerup", stopDrag);
      seekEl.addEventListener("pointercancel", stopDrag);
      seekEl.addEventListener("keydown", (e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          video.currentTime = Math.max(0, (Number(video.currentTime) || 0) - 5);
          syncTimeline();
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          const dur = getDuration() || Infinity;
          video.currentTime = Math.min(dur, (Number(video.currentTime) || 0) + 5);
          syncTimeline();
        }
      });
    }

    if (playBtn) {
      playBtn.onclick = (e) => {
        e.stopPropagation();
        togglePlay();
      };
    }
    if (rwBtn) {
      rwBtn.onclick = (e) => {
        e.stopPropagation();
        video.currentTime = Math.max(0, (Number(video.currentTime) || 0) - 5);
        syncTimeline();
      };
    }
    if (fwBtn) {
      fwBtn.onclick = (e) => {
        e.stopPropagation();
        const dur = getDuration() || Infinity;
        video.currentTime = Math.min(dur, (Number(video.currentTime) || 0) + 5);
        syncTimeline();
      };
    }
    if (muteBtn) {
      muteBtn.onclick = (e) => {
        e.stopPropagation();
        video.muted = !video.muted;
        sync();
      };
    }
    if (fsBtn) {
      fsBtn.onclick = (e) => {
        e.stopPropagation();
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        if (fsEl === wrap || fsEl === video) {
          if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
          else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
        } else if (wrap.requestFullscreen) {
          wrap.requestFullscreen().catch(() => {
            if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
          });
        } else if (wrap.webkitRequestFullscreen) {
          wrap.webkitRequestFullscreen();
        } else if (video.webkitEnterFullscreen) {
          video.webkitEnterFullscreen();
        }
      };
    }

    video.addEventListener("loadedmetadata", syncTimeline);
    video.addEventListener("durationchange", syncTimeline);
    video.addEventListener("timeupdate", syncTimeline);
    video.addEventListener("seeked", syncTimeline);
    video.addEventListener("play", sync);
    video.addEventListener("pause", sync);
    video.addEventListener("ended", sync);
    video.addEventListener("volumechange", sync);
    const onFsChange = () => {
      if (!document.body.contains(wrap)) {
        document.removeEventListener("fullscreenchange", onFsChange);
        document.removeEventListener("webkitfullscreenchange", onFsChange);
        return;
      }
      sync();
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    sync();
  });
}

function renderGridStage(r) {
  if (!r) {
    return `
      <div class="clip-grid-stage empty">
        <div style="font-weight:600;color:var(--fg);font-size:13px">${I18N.ui("vertical_preview")}</div>
        <div class="mut" style="font-size:12px">${I18N.ui("processing_status_and_video_will_appear_here")}</div>
      </div>`;
  }
  if (r.status === "completed") {
    return `
      <div class="clip-grid-stage">
        ${buildCutsoPlayerHtml(fileUrl(`/api/renders/${r.id}/file`), { preload: "metadata", duration: r.duration })}
      </div>`;
  }
  if (r.status === "failed") {
    return `
      <div class="clip-grid-stage failed">
        <span class="status-text bad">${esc(statusText(r.status))}</span>
        ${r.error ? `<div class="err" style="margin:0">${esc(I18N.message(r.error))}</div>` : ""}
      </div>`;
  }
  if (r.status === "queued") {
    return `
      <div class="clip-grid-stage queued">
        <span class="status-text queue">${esc(queueStatusText({ ...r, queue_stage: "render" }))}</span>
        <div class="bar queued" style="width:100%;max-width:180px"><i style="width:100%"></i></div>
        <div class="mut" style="font-size:12px">${I18N.ui("waiting_for_a_free_slot_in_the_render_queue")}</div>
      </div>`;
  }
  const rPct = Math.max(8, Math.min(99, Number(r.progress ?? 35)));
  return `
    <div class="clip-grid-stage active">
      <span class="status-text warn"><span>${esc(statusText(r.status))}</span> <span aria-hidden="true">·</span> <span class="num">${rPct}%</span></span>
      <div class="bar" style="width:100%;max-width:180px"><i style="width:${rPct}%"></i></div>
      <div class="mut" style="font-size:12px">${I18N.ui("generating_9_16_preview")}</div>
    </div>`;
}

function clipCard(c, v, viewMode = "full", isModal = false) {
  const d = c.end - c.start;
  if (viewMode === "grid" && !isModal) {
    return `
      <article class="clip-grid-card" id="c${c.id}">
        <div class="clip-grid-media">
          <div class="render-preview-box" data-r>
            ${renderGridStage(null)}
          </div>
          <span class="score-box sm clip-grid-score">${c.score ?? "-"}</span>
          <span class="clip-warn-slot clip-grid-warning" data-grid-warn hidden></span>
          <span class="clip-grid-duration num" data-grid-duration>${fmt(d)}</span>
        </div>
        <h3 class="clip-grid-title" data-grid-title data-no-i18n title="${esc(c.title || I18N.ui("clip"))}">${esc(c.title || I18N.ui("clip"))}</h3>
        <div class="clip-grid-meta">
          <span class="num" data-times>${fmt(c.start)}–${fmt(c.end)}</span>
          <span data-grid-status> · ${I18N.ui("not_rendered")}</span>
        </div>
        <div class="clip-grid-actions">
          <button type="button" class="btn sm clip-grid-primary" data-grid-schedule hidden>${I18N.ui("schedule_post_action")}</button>
          <button type="button" class="btn ghost sm" data-edit-clip="${c.id}">${I18N.ui("edit")}</button>
          <span data-grid-cancel></span>
          <a class="btn ghost sm" data-grid-download aria-label="${I18N.ui("download_mp4")}" title="${I18N.ui("download_mp4")}" hidden><span aria-hidden="true">⤓</span></a>
          <button type="button" class="btn sm clip-grid-primary" data-a="render-quick">${I18N.ui("render")}</button>
        </div>
      </article>
    `;
  }

  const opts = c.options || {};
  const videoSmartFraming = v.options?.smart_framing ?? "off";
  const clipSmartFraming = opts.smart_framing ?? "";
  const autoFraming = (opts.smart_framing ?? videoSmartFraming) === "auto";
  const defMode = opts.mode ?? v.options?.mode ?? "fill";
  const defStyle = opts.caption_style ?? v.options?.caption_style ?? "yellow";
  const defSize = opts.caption_size ?? v.options?.caption_size ?? "md";
  const defCaps = (opts.captions ?? v.options?.captions) !== false;
  const defUpper = (opts.uppercase ?? v.options?.uppercase) !== false;
  const defShowTitle = Boolean(opts.show_title ?? v.options?.show_title);
  const defTitlePos = opts.title_position ?? v.options?.title_position ?? "top";
  const defTitleDur = opts.title_duration ?? v.options?.title_duration ?? "always";
  const defTitleBg = opts.title_background ?? v.options?.title_background ?? "none";
  const defShowCredits = Boolean(opts.show_credits ?? v.options?.show_credits);
  const defCreditsText = typeof (opts.credits_text ?? v.options?.credits_text) === "string"
    ? (opts.credits_text ?? v.options?.credits_text)
    : "";
  const defCropX = Number.isFinite(Number(opts.crop_x)) ? Number(opts.crop_x) : 0.5;
  const activeTab = CLIP_EDITOR_TAB.get(c.id) || "cut";
  const durSecs = Math.round(d);

  return `
    <div class="clip-card${isModal ? " clip-card-modal" : ""}" ${isModal ? "" : `id="c${c.id}"`}>
      ${
        isModal
          ? ""
          : `<div class="clip-editor-head">
               <div class="clip-editor-head-main">
                 <span class="score-box sm">${c.score ?? "-"}</span>
                 <div class="clip-editor-title" data-card-title data-no-i18n>${esc(c.title || I18N.ui("clip"))}</div>
               </div>
               <div class="clip-editor-head-meta">
                 <span class="mut num" data-times>${fmt(c.start)}–${fmt(c.end)} (${Math.round(d)} s)</span>
                 <span class="mut" aria-hidden="true">·</span>
                 <span class="status-text mut" data-head-status>${I18N.ui("not_rendered")}</span>
                 <span class="clip-warn-slot" data-head-warn hidden></span>
               </div>
             </div>`
      }
      <div class="clip-editor-body">
        <div class="clip-editor-media">
          <div class="seg-tabs preview-mode-tabs" data-preview-tabs hidden></div>
          ${renderLiveStageHtml(c, v)}
          <div class="render-pane" data-render-pane hidden></div>
          <div class="clip-render-meta" data-render-meta>
            <span class="mut">${I18N.ui("not_rendered")}</span>
            <span class="num">${fmt(Math.max(0, d))}</span>
          </div>
        </div>

        <div class="clip-editor-controls">
          <div class="seg-tabs editor-step-tabs" role="tablist">
            <button type="button" class="seg-tab ${activeTab === "cut" ? "active" : ""}" data-etab="cut" role="tab" aria-selected="${activeTab === "cut"}">${I18N.ui("trim")}</button>
            <button type="button" class="seg-tab ${activeTab === "look" ? "active" : ""}" data-etab="look" role="tab" aria-selected="${activeTab === "look"}">${I18N.ui("look")}</button>
            <button type="button" class="seg-tab ${activeTab === "post" ? "active" : ""}" data-etab="post" role="tab" aria-selected="${activeTab === "post"}">${I18N.ui("clip_editor_publish")}</button>
          </div>

          <div class="editor-tab-panel" data-epanel="cut" ${activeTab === "cut" ? "" : "hidden"}>
            <p class="mut" style="margin:0">${I18N.ui("choose_where_the_clip_starts_and_ends")}</p>
            <div class="times-grid">
              <div>
                <label class="field-label" style="margin-top:0">${I18N.ui("start_seconds")}</label>
                <input class="field num" data-f="start" type="number" step="0.1" value="${c.start}">
                <div class="mut" style="margin-top:5px;font-size:12px"><span>${I18N.ui("in_video")}</span> <span class="num" data-start-clock>${fmt(c.start)}</span></div>
              </div>
              <div>
                <label class="field-label" style="margin-top:0">${I18N.ui("end_seconds")}</label>
                <input class="field num" data-f="end" type="number" step="0.1" value="${c.end}">
                <div class="mut" style="margin-top:5px;font-size:12px"><span>${I18N.ui("in_video")}</span> <span class="num" data-end-clock>${fmt(c.end)}</span></div>
              </div>
            </div>
            <div class="clip-summary-row">
              <span>${I18N.ui("clip_duration")}</span>
              <strong style="color:var(--acc)" data-cut-duration>${
                durSecs > 0
                  ? `<span class="num">${durSecs}</span> <span>${I18N.ui("seconds")}</span>`
                  : `<span class="status-text bad">${I18N.ui("end_must_be_after_start")}</span>`
              }</strong>
            </div>
            ${
              c.reason
                ? `<div class="clip-reason-note"><strong>${I18N.ui("why_this_clip")}</strong> <span data-no-i18n>${esc(c.reason)}</span></div>`
                : ""
            }
          </div>

          <div class="editor-tab-panel" data-epanel="look" ${activeTab === "look" ? "" : "hidden"}>
            <div class="framing-section">
              <h3 class="framing-title">${I18N.ui("framing")}</h3>
              <div class="framing-grid">
                <select class="field" data-o="smart_framing" aria-label="${I18N.ui("smart_framing")}">
                  <option value="" ${clipSmartFraming === "" ? "selected" : ""}>${I18N.ui("clip_video_framing_default", { mode: videoSmartFraming === "auto" ? I18N.ui("framing_mode_smart") : I18N.ui("framing_mode_manual") })}</option>
                  <option value="auto" ${clipSmartFraming === "auto" ? "selected" : ""}>${I18N.ui("smart_framing")}</option>
                  <option value="off" ${clipSmartFraming === "off" ? "selected" : ""}>${I18N.ui("manual_framing")}</option>
                </select>
                <select class="field" data-o="mode" aria-label="${I18N.ui("crop_format")}" ${autoFraming ? "disabled" : ""}>
                  <option value="fill" ${defMode === "fill" ? "selected" : ""}>${I18N.ui("crop_to_center_9_16")}</option>
                  <option value="blur" ${defMode === "blur" ? "selected" : ""}>${I18N.ui("full_frame_with_blurred_background")}</option>
                </select>
              </div>
              <div data-crop-wrap>
                <label class="field-label" style="margin-top:0">${I18N.ui("horizontal_crop_position")} <span class="num" data-croplbl>${formatCropLabel(defCropX)}</span></label>
                <input type="range" data-o="crop_x" min="0" max="1" step="0.05" value="${defCropX}">
              </div>
              <div class="mut" data-framing-note style="font-size:12px" hidden></div>
            </div>

            <div class="option-rows">
              <div class="option-row">
                <input type="checkbox" data-o="captions" hidden ${defCaps ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="captions" aria-pressed="${defCaps ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>${I18N.ui("captions")}</span>
                </button>
                <div class="option-controls ${defCaps ? "" : "is-off"}" data-group="captions">
                  <select class="field" data-o="caption_style" aria-label="${I18N.ui("caption_style")}" ${defCaps ? "" : "disabled"}>
                    <option value="yellow" ${defStyle === "yellow" ? "selected" : ""}>${I18N.ui("yellow")}</option>
                    <option value="white" ${defStyle === "white" ? "selected" : ""}>${I18N.ui("white")}</option>
                    <option value="violet" ${defStyle === "violet" ? "selected" : ""}>${I18N.ui("lavender")}</option>
                  </select>
                  ${captionPositionSelect('data-o="caption_position"', opts.caption_position ?? v.options?.caption_position ?? "bottom", defCaps)}
                  <select class="field" data-o="caption_size" aria-label="${I18N.ui("caption_size")}" ${defCaps ? "" : "disabled"}>
                    <option value="sm" ${defSize === "sm" ? "selected" : ""}>${I18N.ui("caption_size_small")}</option>
                    <option value="md" ${defSize === "md" ? "selected" : ""}>${I18N.ui("caption_size_medium")}</option>
                    <option value="lg" ${defSize === "lg" ? "selected" : ""}>${I18N.ui("caption_size_large")}</option>
                    <option value="xl" ${defSize === "xl" ? "selected" : ""}>${I18N.ui("caption_size_extra_large")}</option>
                  </select>
                  <input type="checkbox" data-o="uppercase" hidden ${defUpper ? "checked" : ""}>
                  <button type="button" class="aa-btn" data-switch="uppercase" aria-pressed="${defUpper ? "true" : "false"}" title="${I18N.ui("uppercase")}" ${defCaps ? "" : "disabled"}>AA</button>
                </div>
              </div>

              <div class="option-row">
                <input type="checkbox" data-o="show_title" hidden ${defShowTitle ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="show_title" aria-pressed="${defShowTitle ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>${I18N.ui("title")}</span>
                </button>
                <div class="option-controls ${defShowTitle ? "" : "is-off"}" data-group="show_title">
                  <select class="field" data-o="title_position" aria-label="${I18N.ui("title_position")}" ${defShowTitle ? "" : "disabled"}>
                    <option value="top" ${defTitlePos === "top" ? "selected" : ""}>${I18N.ui("top")}</option>
                    <option value="center" ${defTitlePos === "center" ? "selected" : ""}>${I18N.ui("center")}</option>
                    <option value="bottom" ${defTitlePos === "bottom" ? "selected" : ""}>${I18N.ui("bottom")}</option>
                  </select>
                  <select class="field" data-o="title_duration" aria-label="${I18N.ui("title_duration")}" ${defShowTitle ? "" : "disabled"}>
                    <option value="always" ${defTitleDur === "always" ? "selected" : ""}>${I18N.ui("full_video")}</option>
                    <option value="start" ${defTitleDur === "start" ? "selected" : ""}>${I18N.ui("start_only_4s")}</option>
                  </select>
                  <select class="field" data-o="title_background" aria-label="${I18N.ui("title_background")}" ${defShowTitle ? "" : "disabled"}>
                    <option value="none" ${defTitleBg === "none" ? "selected" : ""}>${I18N.ui("no_background")}</option>
                    <option value="dark" ${defTitleBg === "dark" ? "selected" : ""}>${I18N.ui("dark_bar")}</option>
                    <option value="accent" ${defTitleBg === "accent" ? "selected" : ""}>${I18N.ui("caption_color")}</option>
                  </select>
                </div>
              </div>

              <div class="option-row">
                <input type="checkbox" data-o="show_credits" hidden ${defShowCredits ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="show_credits" aria-pressed="${defShowCredits ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>${I18N.ui("credits")}</span>
                </button>
                <div class="option-controls ${defShowCredits ? "" : "is-off"}" data-group="show_credits">
                  <input class="field" data-o="credits_text" value="${esc(defCreditsText)}" placeholder="${I18N.ui("credits_default_author")}" ${defShowCredits ? "" : "disabled"}>
                </div>
              </div>
            </div>
          </div>

          <div class="editor-tab-panel" data-epanel="post" ${activeTab === "post" ? "" : "hidden"}>
            <p class="mut" style="margin:0">${I18N.ui("text_used_for_the_video_title_overlay_and_publishing")}</p>
            <div>
              <label class="field-label" style="margin-top:0">${I18N.ui("title")}</label>
              <input class="field" data-f="title" value="${esc(c.title)}">
            </div>
            <div>
              <label class="field-label" style="margin-top:0">${I18N.ui("description")}</label>
              <textarea class="field" data-f="description" rows="3">${esc(c.description)}</textarea>
            </div>
            <div>
              <label class="field-label" style="margin-top:0">${I18N.ui("hashtags")}</label>
              <input class="field" data-f="hashtags" value="${esc(c.hashtags)}">
            </div>
            <div class="clip-post-actions-box" data-render-actions></div>
          </div>
        </div>
      </div>

      <div class="clip-editor-foot">
        <button type="button" class="btn danger sm" data-a="delclip">${I18N.ui("delete_clip")}</button>
        <span class="clip-foot-hint">${I18N.ui("look_or_timing_changes_require_a_new_render")}</span>
        <button type="button" class="btn ghost sm" data-a="save">${I18N.ui("save")}</button>
        <button type="button" class="btn sm" data-a="render">${I18N.ui("render_9_16")}</button>
      </div>
    </div>
  `;
}

function openClipEditModal(c, v, tr, onSync) {
  document.querySelectorAll(".clip-modal-backdrop").forEach((m) => m.remove());
  const dlg = document.createElement("div");
  dlg.className = "modal-backdrop clip-modal-backdrop";
  dlg.innerHTML = `
    <div class="modal-card clip-edit-modal" role="dialog" aria-modal="true">
      <div class="clip-editor-head">
        <div class="clip-editor-head-main">
          <span class="score-box sm">${c.score ?? "-"}</span>
          <h2 class="clip-editor-title">${I18N.ui("edit_clip")}</h2>
          <span class="mut" aria-hidden="true">·</span>
          <span class="status-text mut" data-head-status>${I18N.ui("not_rendered")}</span>
          <span class="clip-warn-slot" data-head-warn hidden></span>
        </div>
        <button type="button" class="btn ghost sm" data-close-modal>${I18N.ui("close")}</button>
      </div>
      <div data-modal-body>
        ${clipCard(c, v, "full", true)}
      </div>
    </div>
  `;
  document.body.appendChild(dlg);

  const onKeyDown = (e) => {
    if (!dlg.isConnected) {
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("hashchange", onHashChange);
      return;
    }
    if (e.key === "Escape") close();
  };
  const onHashChange = () => close();
  const close = () => {
    document.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("hashchange", onHashChange);
    if (dlg.isConnected) dlg.remove();
    onSync?.();
  };

  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("hashchange", onHashChange);
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg) close();
  });
  $("[data-close-modal]", dlg).onclick = close;

  wireClip(
    c,
    v,
    "full",
    {
      root: dlg,
      onSync,
      onDelete: () => {
        document.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("hashchange", onHashChange);
        if (dlg.isConnected) dlg.remove();
        viewVideo(v.id);
      },
    },
    tr
  );
}

function wireClip(c, v, viewMode = "full", modalCtx = null, tr = null) {
  const el = modalCtx?.root || $("#c" + c.id);
  if (!el) return;
  const isGridCard = viewMode === "grid" && !modalCtx;
  const fields = () => readClipFields(el);
  const clipOptions = () => readClipOptions(el);

  const cropRange = $('[data-o="crop_x"]', el);
  const framingSelect = $('[data-o="smart_framing"]', el);
  const modeSelect = $('[data-o="mode"]', el);
  const cropWrap = $("[data-crop-wrap]", el);
  const framingNote = $("[data-framing-note]", el);
  const cropLbl = $("[data-croplbl]", el);

  const liveStage = $("[data-live-stage]", el);
  const liveBg = $("[data-live-bg]", el);
  const liveImg = $("[data-live-img]", el);
  const prevTitleEl = $("[data-prev-title]", el);
  const prevCapEl = $("[data-prev-caption]", el);
  const prevCreditsEl = $("[data-prev-credits]", el);

  let latestRenders = [];

  function syncPreviewPaneVisibility() {
    if (isGridCard) return;
    const renderPane = $("[data-render-pane]", el);
    const tabsWrap = $("[data-preview-tabs]", el);
    if (!liveStage || !renderPane) return;
    const hasRenders = latestRenders.length > 0;
    const tab = hasRenders ? CLIP_PREVIEW_TAB.get(c.id) || "render" : "preview";
    liveStage.hidden = tab !== "preview";
    renderPane.hidden = tab === "preview";
    if (tabsWrap) {
      tabsWrap.querySelectorAll("[data-rtab]").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.rtab === tab);
      });
    }
    if (tab === "preview") {
      renderPane.querySelectorAll("video").forEach((vid) => {
        if (!vid.paused) vid.pause();
      });
    }
  }

  function syncControlStates() {
    if (isGridCard) return;
    const effFraming = framingSelect?.value || v.options?.smart_framing || "off";
    const isAuto = effFraming === "auto";
    const effMode = modeSelect?.value || "fill";
    if (modeSelect) modeSelect.disabled = isAuto;
    if (cropRange) cropRange.disabled = isAuto || effMode === "blur";
    if (cropWrap) cropWrap.style.opacity = isAuto || effMode === "blur" ? "0.45" : "1";
    if (framingNote) {
      if (isAuto) {
        framingNote.hidden = false;
        framingNote.textContent = I18N.ui("clip_framing_smart_hint");
      } else if (effMode === "blur") {
        framingNote.hidden = false;
        framingNote.textContent = I18N.ui("clip_framing_blur_hint");
      } else {
        framingNote.hidden = true;
      }
    }
    if (cropRange && cropLbl) {
      cropLbl.textContent = formatCropLabel(parseFloat(cropRange.value));
    }

    const capsOn = Boolean($('[data-o="captions"]', el)?.checked);
    const capsGroup = $('[data-group="captions"]', el);
    if (capsGroup) {
      capsGroup.classList.toggle("is-off", !capsOn);
      capsGroup.querySelectorAll("select, button").forEach((ctrl) => {
        ctrl.disabled = !capsOn;
      });
    }

    const titleOn = Boolean($('[data-o="show_title"]', el)?.checked);
    const titleGroup = $('[data-group="show_title"]', el);
    if (titleGroup) {
      titleGroup.classList.toggle("is-off", !titleOn);
      titleGroup.querySelectorAll("select").forEach((ctrl) => {
        ctrl.disabled = !titleOn;
      });
    }

    const creditsOn = Boolean($('[data-o="show_credits"]', el)?.checked);
    const creditsGroup = $('[data-group="show_credits"]', el);
    if (creditsGroup) {
      creditsGroup.classList.toggle("is-off", !creditsOn);
      creditsGroup.querySelectorAll("input").forEach((ctrl) => {
        ctrl.disabled = !creditsOn;
      });
    }

    ["captions", "show_title", "show_credits", "uppercase"].forEach((key) => {
      const chk = $(`[data-o="${key}"]`, el);
      const sw = $(`[data-switch="${key}"]`, el);
      if (chk && sw) sw.setAttribute("aria-pressed", chk.checked ? "true" : "false");
    });
  }

  function updateLivePreview(atSec = null) {
    if (isGridCard) return;
    const f = fields();
    const o = clipOptions();
    const sVal = Number(f.start) || 0;
    const eVal = Number(f.end) || 0;
    const dur = Math.round(eVal - sVal);

    const startClock = $("[data-start-clock]", el);
    const endClock = $("[data-end-clock]", el);
    const durEl = $("[data-cut-duration]", el);
    const timesEl = $("[data-times]", el);
    const cardTitleEl = $("[data-card-title]", el);

    if (startClock) startClock.textContent = fmt(sVal);
    if (endClock) endClock.textContent = fmt(eVal);
    if (durEl) {
      durEl.innerHTML =
        dur > 0
          ? `<span class="num">${dur}</span> <span>${esc(I18N.ui("seconds"))}</span>`
          : `<span class="status-text bad">${esc(I18N.ui("end_must_be_after_start"))}</span>`;
    }
    if (timesEl) timesEl.textContent = I18N.ui("clip_duration_range", { start: fmt(sVal), end: fmt(eVal), duration: I18N.ui("clip_duration_seconds", { seconds: Math.max(0, dur) }) });
    if (cardTitleEl) cardTitleEl.textContent = (f.title || "").trim() || I18N.ui("clip");

    if (!liveStage) return;

    const effFraming = o.smart_framing || v.options?.smart_framing || "off";
    const isBlur = effFraming !== "auto" && o.mode === "blur";
    const cropPct = effFraming === "auto" ? 50 : Math.round((Number.isFinite(o.crop_x) ? o.crop_x : 0.5) * 100);

    liveStage.classList.toggle("is-blur", isBlur);
    if (liveBg) liveBg.hidden = !isBlur;
    if (liveImg) {
      liveImg.style.objectPosition = isBlur ? "50% 50%" : `${cropPct}% 50%`;
    }

    const highlightHex = CAPTION_STYLE_HEX[o.caption_style] || CAPTION_STYLE_HEX.yellow;

    if (prevTitleEl) {
      if (!o.show_title) {
        prevTitleEl.hidden = true;
      } else {
        prevTitleEl.hidden = false;
        const rawTitle = String(f.title || "").trim();
        const title = rawTitle || I18N.t("clip_preview_title");
        prevTitleEl.textContent = o.uppercase ? title.toLocaleUpperCase(I18N.locale()) : title;
        prevTitleEl.className = `live-overlay-title pos-${o.title_position || "top"} bg-${o.title_background || "none"}`;
        if (o.title_background === "accent") {
          prevTitleEl.style.background = highlightHex;
          prevTitleEl.style.color = "#0e0b0b";
        } else {
          prevTitleEl.style.background = "";
          prevTitleEl.style.color = highlightHex;
        }
      }
    }

    $('[data-o="caption_position"]', el).disabled = !o.captions;
    if (prevCapEl) {
      prevCapEl.classList.toggle("caption-centered", o.caption_position === "center");
      if (!o.captions) {
        prevCapEl.hidden = true;
      } else {
        prevCapEl.hidden = false;
        prevCapEl.style.fontSize = `${CAPTION_SIZE_PX[o.caption_size] || 15}px`;
        prevCapEl.style.textTransform = o.uppercase ? "uppercase" : "none";
        const { words, activeIdx } = pickSampleCaption(tr, sVal, eVal, atSec);
        prevCapEl.innerHTML = words
          .map((w, idx) =>
            idx === activeIdx ? `<span style="color:${highlightHex}">${esc(w)}</span>` : esc(w)
          )
          .join(" ");
      }
    }

    if (prevCreditsEl) {
      if (!o.show_credits) {
        prevCreditsEl.hidden = true;
      } else {
        prevCreditsEl.hidden = false;
        const creditStr = String(o.credits_text || "").trim() || v.author || I18N.ui("video_author_placeholder");
        prevCreditsEl.textContent = creditStr;
      }
    }
  }

  if (!isGridCard) {
    el.querySelectorAll("[data-etab]").forEach((btn) => {
      btn.onclick = () => {
        const nextTab = btn.dataset.etab;
        CLIP_EDITOR_TAB.set(c.id, nextTab);
        el.querySelectorAll("[data-etab]").forEach((b) => {
          const active = b.dataset.etab === nextTab;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", active ? "true" : "false");
        });
        el.querySelectorAll("[data-epanel]").forEach((panel) => {
          panel.hidden = panel.dataset.epanel !== nextTab;
        });
      };
    });

    el.querySelectorAll("[data-switch]").forEach((btn) => {
      btn.onclick = () => {
        if (btn.disabled) return;
        const key = btn.dataset.switch;
        const chk = $(`[data-o="${key}"]`, el);
        if (!chk) return;
        chk.checked = !chk.checked;
        syncControlStates();
        if (latestRenders.length > 0) {
          CLIP_PREVIEW_TAB.set(c.id, "preview");
          syncPreviewPaneVisibility();
        }
        updateLivePreview(null);
      };
    });

    el.querySelectorAll("[data-f], [data-o]").forEach((ctrl) => {
      if (ctrl.type === "checkbox") return;
      const onEdit = () => {
        syncControlStates();
        const affectsVisual =
          ctrl.hasAttribute("data-o") ||
          ctrl.dataset.f === "start" ||
          ctrl.dataset.f === "end" ||
          (ctrl.dataset.f === "title" && Boolean($('[data-o="show_title"]', el)?.checked));
        if (affectsVisual && latestRenders.length > 0) {
          CLIP_PREVIEW_TAB.set(c.id, "preview");
          syncPreviewPaneVisibility();
        }
        updateLivePreview(null);
      };
      ctrl.addEventListener("input", onEdit);
      ctrl.addEventListener("change", onEdit);
    });

    syncControlStates();
    updateLivePreview(null);
  }

  function renderActiveCard(r) {
    if (r.status === "completed") {
      return `
        <div class="render-active-pane">
          ${buildCutsoPlayerHtml(fileUrl(`/api/renders/${r.id}/file`), { preload: "metadata", duration: r.duration })}
        </div>`;
    }
    if (r.status === "failed") {
      return `
        <div class="render-slot-frame failed">
          <span class="status-text bad">${esc(statusText(r.status))}</span>
          ${r.error ? `<div class="err" style="margin:0">${esc(I18N.message(r.error))}</div>` : ""}
        </div>`;
    }
    if (r.status === "queued") {
      return `
        <div class="render-slot-frame queued">
          <span class="status-text queue">${esc(queueStatusText({ ...r, queue_stage: "render" }))}</span>
          <div class="bar queued" style="width:100%;max-width:180px"><i style="width:100%"></i></div>
          <div class="mut" style="font-size:12px">${I18N.ui("waiting_for_a_free_slot_in_the_render_queue")}</div>
        </div>`;
    }
    const rPct = Math.max(8, Math.min(99, Number(r.progress ?? 35)));
    return `
      <div class="render-slot-frame active">
        <span class="status-text warn"><span>${esc(statusText(r.status))}</span> <span aria-hidden="true">·</span> <span class="num">${rPct}%</span></span>
        <div class="bar" style="width:100%;max-width:180px"><i style="width:${rPct}%"></i></div>
        <div class="mut" style="font-size:12px">${I18N.ui("generating_9_16_preview")}</div>
      </div>`;
  }


  function renderHistoryList(older) {
    return `
      <div class="render-history-list">
        ${older
          .map((r, idx) => {
            const ver = older.length - idx;
            return `
            <div class="render-history-item">
              <div class="row" style="justify-content:space-between">
                <span class="mono mut" style="font-size:11.5px">v${ver} · ${fmtDate(r.created_at)}</span>
                <span class="status-text ${r.status === "completed" ? "ok" : r.status === "failed" ? "bad" : r.status === "queued" ? "queue" : "warn"}" style="font-size:12px">${esc(r.status === "queued" ? queueStatusText({ ...r, queue_stage: "render" }) : statusText(r.status))}</span>
              </div>
              ${r.error ? `<div class="err" style="margin:0">${esc(I18N.message(r.error))}</div>` : ""}
              ${
                r.status === "completed"
                  ? `${buildCutsoPlayerHtml(fileUrl(`/api/renders/${r.id}/file`), { preload: "none", duration: r.duration })}
                     <div class="row" style="justify-content:space-between;align-items:center">
                       <span class="mut num" style="font-size:11.5px">${fmt(r.duration)} · ${(r.size / 1e6).toFixed(1)} MB</span>
                     </div>
                     <div class="row">
                       <a class="btn ghost sm grow" href="${fileUrl(`/api/renders/${r.id}/file?download=true`)}">${I18N.ui("download_mp4")}</a>
                       <button class="btn sm grow" data-p="${r.id}">${I18N.ui("schedule_post_action")}</button>
                     </div>`
                  : ""
              }
            </div>`;
          })
          .join("")}
      </div>`;
  }

  async function renders() {
    try {
      const rs = await api(`/clips/${c.id}/renders`);
      if (!document.body.contains(el)) return;
      latestRenders = rs;

      if (isGridCard) {
        const box = $("[data-r]", el);
        const qBtn = $('[data-a="render-quick"]', el);
        const statusBar = $("[data-grid-status]", el);
        const scheduleBtn = $("[data-grid-schedule]", el);
        const downloadBtn = $("[data-grid-download]", el);
        const latest = rs[0] || null;
        const completed = latest?.status === "completed";
        const pending = latest?.status === "queued" || latest?.status === "processing";
        const renderLabel = I18N.ui(completed ? "re_render" : latest?.status === "queued" ? "queued" : pending ? "rendering" : "render");
        qBtn.hidden = pending;
        qBtn.disabled = pending;
        qBtn.textContent = completed ? "↻" : renderLabel;
        qBtn.title = renderLabel;
        qBtn.setAttribute("aria-label", renderLabel);
        qBtn.classList.toggle("clip-grid-primary", !completed);
        qBtn.classList.toggle("ghost", completed);

        const size = completed && latest.size > 0
          ? `${new Intl.NumberFormat(I18N.locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(latest.size / 1e6)} MB`
          : "";
        const status = completed
          ? size
          : latest?.status === "queued"
            ? queueStatusText({ ...latest, queue_stage: "render" })
            : latest ? statusText(latest.status) : I18N.ui("not_rendered");
        statusBar.textContent = status ? ` · ${status}` : "";
        $("[data-grid-duration]", el).textContent = fmt(completed ? latest.duration ?? c.end - c.start : c.end - c.start);
        renderWarnSlot($("[data-grid-warn]", el), c.id, completed ? latest : null);

        scheduleBtn.hidden = !completed;
        downloadBtn.hidden = !completed;
        if (completed) {
          scheduleBtn.onclick = () => openSchedule(latest.id, c);
          downloadBtn.href = fileUrl(`/api/renders/${latest.id}/file?download=true`);
        }
        box.innerHTML = renderGridStage(latest);
        const cancelSlot = $("[data-grid-cancel]", el);
        cancelSlot.innerHTML = pending ? cancelQueueButton("render", latest.id) : "";
        wireQueueCancellation(cancelSlot, renders);
        wireCutsoPlayers(box);
        if (rs.some((r) => ["queued", "processing"].includes(r.status))) {
          setTimeout(() => {
            if (document.body.contains(el)) renders();
          }, 1800);
        }
        return;
      }

      const tabsWrap = $("[data-preview-tabs]", el);
      const renderPane = $("[data-render-pane]", el);
      const metaEl = $("[data-render-meta]", el);
      const actionsEl = $("[data-render-actions]", el);
      const headStatusEl = $("[data-head-status]", el);
      const headWarnEl = $("[data-head-warn]", el);
      const latest = rs[0] || null;
      const older = rs.slice(1);

      if (headStatusEl) {
        if (!latest) {
          headStatusEl.className = "status-text mut";
          headStatusEl.textContent = I18N.ui("not_rendered");
        } else if (latest.status === "completed") {
          headStatusEl.className = "status-text ok";
          headStatusEl.textContent = statusText(latest.status);
        } else if (latest.status === "queued") {
          headStatusEl.className = "status-text queue";
          headStatusEl.textContent = queueStatusText({ ...latest, queue_stage: "render" });
        } else if (latest.status === "failed") {
          headStatusEl.className = "status-text bad";
          headStatusEl.textContent = statusText(latest.status);
        } else {
          const rPct = Math.max(8, Math.min(99, Number(latest.progress ?? 35)));
          headStatusEl.className = "status-text warn";
          headStatusEl.textContent = I18N.ui("progress_status", { status: statusText(latest.status), progress: rPct });
        }
      }
      renderWarnSlot(headWarnEl, c.id, latest, Boolean(modalCtx));

      if (!latest) {
        if (tabsWrap) {
          tabsWrap.hidden = true;
          tabsWrap.innerHTML = "";
        }
        if (renderPane) renderPane.innerHTML = "";
        if (metaEl) {
          const f = fields();
          const clipDur = Math.max(0, (Number(f.end) || 0) - (Number(f.start) || 0));
          metaEl.innerHTML = `<span>${esc(I18N.ui("clip_live_preview"))}</span><span class="num">${fmt(clipDur)}</span>`;
        }
        if (actionsEl) {
          actionsEl.hidden = false;
          actionsEl.innerHTML = `
            <div class="clip-post-actions-row">
              <button type="button" class="btn sm" disabled>${I18N.ui("schedule_post")}</button>
              <button type="button" class="btn ghost sm" disabled>${I18N.ui("download_mp4")}</button>
            </div>
            <div class="mut" style="font-size:12px">${I18N.ui("render_the_9_16_clip_to_enable_scheduling_and_download")}</div>
          `;
        }
        syncPreviewPaneVisibility();
        return;
      }

      let activeTab = CLIP_PREVIEW_TAB.get(c.id);
      if (!activeTab || (activeTab === "history" && older.length === 0)) {
        activeTab = "render";
        CLIP_PREVIEW_TAB.set(c.id, activeTab);
      }

      if (tabsWrap) {
        tabsWrap.hidden = false;
        tabsWrap.innerHTML = `
          <button type="button" class="seg-tab ${activeTab === "render" ? "active" : ""}" data-rtab="render">${I18N.ui("rendered")}</button>
          <button type="button" class="seg-tab ${activeTab === "preview" ? "active" : ""}" data-rtab="preview">${I18N.ui("visual_preview")}</button>
          ${older.length > 0 ? `<button type="button" class="seg-tab ${activeTab === "history" ? "active" : ""}" data-rtab="history">${I18N.ui("earlier_renders_count", { count: older.length })}</button>` : ""}
        `;
        tabsWrap.querySelectorAll("[data-rtab]").forEach((btn) => {
          btn.onclick = () => {
            CLIP_PREVIEW_TAB.set(c.id, btn.dataset.rtab);
            renders();
          };
        });
      }

      if (renderPane) {
        renderPane.innerHTML = activeTab === "history" && older.length > 0
          ? renderHistoryList(older)
          : renderActiveCard(latest);
        wireCutsoPlayers(renderPane);
        renderPane.querySelectorAll("[data-p]").forEach((b) => {
          b.onclick = () => openSchedule(b.dataset.p, { ...c, ...fields() });
        });
      }

      if (metaEl) {
        if (latest.status === "completed") {
          metaEl.innerHTML = `<span class="num">${fmt(latest.duration)}</span><span class="num">${(latest.size / 1e6).toFixed(1)} MB</span>`;
        } else if (latest.status === "queued") {
          metaEl.innerHTML = `<span class="status-text queue">${esc(queueStatusText({ ...latest, queue_stage: "render" }))}</span>`;
        } else if (latest.status === "failed") {
          metaEl.innerHTML = `<span class="status-text bad">${esc(statusText(latest.status))}</span>`;
        } else {
          const rPct = Math.max(8, Math.min(99, Number(latest.progress ?? 35)));
          metaEl.innerHTML = `<span class="status-text warn">${esc(statusText(latest.status))}</span><span class="num">${rPct}%</span>`;
        }
      }

      if (actionsEl) {
        actionsEl.hidden = false;
        if (latest.status === "completed") {
          actionsEl.innerHTML = `
            <div class="clip-post-actions-row">
              <button type="button" class="btn sm" data-p="${latest.id}">${I18N.ui("schedule_post")}</button>
              <a class="btn ghost sm" href="${fileUrl(`/api/renders/${latest.id}/file?download=true`)}">${I18N.ui("download_mp4")}</a>
            </div>
          `;
          $("[data-p]", actionsEl).onclick = () => openSchedule(latest.id, { ...c, ...fields() });
        } else if (["queued", "processing"].includes(latest.status)) {
          actionsEl.innerHTML = cancelQueueButton("render", latest.id);
          wireQueueCancellation(actionsEl, renders);
        } else {
          actionsEl.innerHTML = `
            <div class="clip-post-actions-row">
              <button type="button" class="btn sm" disabled>${I18N.ui("schedule_post")}</button>
              <button type="button" class="btn ghost sm" disabled>${I18N.ui("download_mp4")}</button>
            </div>
            <div class="mut" style="font-size:12px">${I18N.ui("render_the_9_16_clip_to_enable_scheduling_and_download")}</div>
          `;
        }
      }

      syncPreviewPaneVisibility();

      if (rs.some((r) => ["queued", "processing"].includes(r.status))) {
        setTimeout(() => {
          if (document.body.contains(el)) renders();
        }, 1800);
      }
    } catch (e) {
      toast(I18N.error(e));
    }
  }

  const editBtn = $("[data-edit-clip]", el);
  if (editBtn) {
    editBtn.onclick = () => {
      openClipEditModal(c, v, tr, () => {
        const cardEl = document.getElementById("c" + c.id) || el;
        if (!document.body.contains(cardEl)) return;
        const titleEl = $("[data-grid-title]", cardEl);
        if (titleEl) {
          titleEl.textContent = c.title || I18N.ui("clip");
          titleEl.title = titleEl.textContent;
        }
        const timesEl = $("[data-times]", cardEl);
        if (timesEl) timesEl.textContent = `${fmt(c.start)}–${fmt(c.end)}`;
        if (cardEl === el) renders();
      });
    };
  }

  const saveBtn = $('[data-a="save"]', el);
  const renderBtn = $('[data-a="render"]', el);

  const saveClipState = async (showSavedFeedback) => {
    const updated = await api("/clips/" + c.id, {
      method: "PATCH",
      body: { ...fields(), options: clipOptions() },
    });
    Object.assign(c, updated);
    const timesEl = $("[data-times]", el);
    if (timesEl) {
      timesEl.textContent = I18N.ui("clip_duration_range", { start: fmt(c.start), end: fmt(c.end), duration: I18N.ui("clip_duration_seconds", { seconds: Math.round(c.end - c.start) }) });
    }
    modalCtx?.onSync?.();
    if (showSavedFeedback && saveBtn) {
      clearTimeout(saveBtn._savedTimer);
      saveBtn.textContent = I18N.ui("saved");
      saveBtn._savedTimer = setTimeout(() => {
        if (document.body.contains(saveBtn)) {
          saveBtn.textContent = I18N.ui("save");
        }
      }, 2000);
    }
  };

  if (saveBtn) {
    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      saveBtn.textContent = I18N.ui("saving");
      try {
        await saveClipState(true);
        toast(I18N.ui("clip_saved"));
      } catch (e) {
        saveBtn.textContent = I18N.ui("save");
        toast(I18N.error(e));
      } finally {
        saveBtn.disabled = false;
      }
    };
  }

  if (renderBtn) {
    renderBtn.onclick = async () => {
      renderBtn.disabled = true;
      try {
        await saveClipState(false);
        await api(`/clips/${c.id}/render`, {
          method: "POST",
          body: clipRenderRequest(clipOptions(), v),
        });
        CLIP_PREVIEW_TAB.set(c.id, "render");
        toast(I18N.ui("rendering_started"));
        renders();
        modalCtx?.onSync?.();
      } catch (e) {
        toast(I18N.error(e));
      } finally {
        renderBtn.disabled = false;
      }
    };
  }

  const quickRenderBtn = $('[data-a="render-quick"]', el);
  if (quickRenderBtn) {
    quickRenderBtn.onclick = async () => {
      quickRenderBtn.disabled = true;
      try {
        const opts = c.options || {};
        const reqOpts = clipRenderRequest({
          smart_framing: opts.smart_framing ?? null,
          mode: opts.mode ?? v.options?.mode ?? "fill",
          crop_x: Number.isFinite(Number(opts.crop_x)) ? Number(opts.crop_x) : 0.5,
          caption_style: opts.caption_style ?? v.options?.caption_style ?? "yellow",
          caption_size: opts.caption_size ?? v.options?.caption_size ?? "md",
          captions: (opts.captions ?? v.options?.captions) !== false,
          uppercase: (opts.uppercase ?? v.options?.uppercase) !== false,
          show_title: Boolean(opts.show_title ?? v.options?.show_title),
          title_position: opts.title_position ?? v.options?.title_position ?? "top",
          title_duration: opts.title_duration ?? v.options?.title_duration ?? "always",
          title_background: opts.title_background ?? v.options?.title_background ?? "none",
          show_credits: Boolean(opts.show_credits ?? v.options?.show_credits),
          credits_text: typeof (opts.credits_text ?? v.options?.credits_text) === "string"
            ? (opts.credits_text ?? v.options?.credits_text)
            : "",
        }, v);
        await api(`/clips/${c.id}/render`, { method: "POST", body: reqOpts });
        CLIP_PREVIEW_TAB.set(c.id, "render");
        toast(I18N.ui("rendering_started"));
        renders();
      } catch (e) {
        toast(I18N.error(e));
      } finally {
        if (document.body.contains(quickRenderBtn)) quickRenderBtn.disabled = false;
      }
    };
  }

  const delClipBtn = $('[data-a="delclip"]', el);
  if (delClipBtn) {
    delClipBtn.onclick = async () => {
      delClipBtn.disabled = true;
      try {
        await api(`/clips/${c.id}`, { method: "DELETE" });
        toast(I18N.ui("clip_deleted"));
        if (modalCtx?.onDelete) modalCtx.onDelete();
        else viewVideo(v.id);
      } catch (e) {
        toast(I18N.error(e));
        delClipBtn.disabled = false;
      }
    };
  }

  if (!isGridCard) I18N.onChange(el, () => updateLivePreview());
  renders();
}

// ---------- exportados ----------
async function viewExports() {
  renderShell("exports", I18N.ui("exports"));
  const rs = await api("/renders");
  if (!rs.length) {
    app.innerHTML = `<div class="empty-state">
      <p style="margin:0 0 8px;color:var(--fg);font-weight:600">${I18N.ui("no_videos_exported_yet")}</p>
      <p class="mut" style="margin:0 0 14px">${I18N.ui("open_a_project_in_cut_video_and_click_render_9")}</p>
      <a class="btn" href="#/">${I18N.ui("go_to_cut_video")}</a>
    </div>`;
    return;
  }

  app.innerHTML = `
    <div class="section-bar clip-toolbar">
      <h2 class="section-title">${I18N.ui("rendered_videos_count", { count: rs.length })}</h2>
    </div>
    <div class="clips-grid">
      ${rs.map((r) => {
        const completed = r.status === "completed";
        const title = r.clip_title || I18N.ui("clip");
        const size = r.size > 0
          ? `${new Intl.NumberFormat(I18N.locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(r.size / 1e6)} MB`
          : "";
        return `
          <article class="clip-grid-card">
            <div class="clip-grid-media">
              <div class="render-preview-box">${renderGridStage(r)}</div>
              ${r.duration ? `<span class="clip-grid-duration num">${fmt(r.duration)}</span>` : ""}
            </div>
            <h3 class="clip-grid-title" data-no-i18n title="${esc(title)}">${esc(title)}</h3>
            ${completed ? `<div class="clip-grid-meta">
              <span class="status-text ok">${esc(statusText(r.status))}</span>${size ? ` · <span class="num">${size}</span>` : ""}
            </div>` : ""}
            <div class="clip-grid-actions">
              ${completed ? `<a class="btn sm clip-grid-primary" href="${fileUrl(`/api/renders/${r.id}/file?download=true`)}">${I18N.ui("download")}</a>` : ""}
              <a class="btn ghost sm" href="#/v/${r.video_id}">${I18N.ui("open")}</a>
              ${["queued", "processing"].includes(r.status) ? cancelQueueButton("render", r.id) : `<button type="button" class="btn danger sm" data-del-render="${r.id}">${I18N.ui("delete")}</button>`}
            </div>
          </article>`;
      }).join("")}
    </div>
  `;

  wireCutsoPlayers(app);

  wireQueueCancellation(app, viewExports);
  app.querySelectorAll("[data-del-render]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api("/renders/" + b.dataset.delRender, { method: "DELETE" });
        toast(I18N.ui("rendered_video_deleted"));
        viewExports();
      } catch (err) {
        toast(I18N.error(err));
        b.disabled = false;
      }
    };
  });

  if (rs.some((r) => ["queued", "processing"].includes(r.status))) {
    poll = setTimeout(() => {
      if (location.hash === "#/exports") {
        viewExports().catch(() => {});
      }
    }, 2500);
  }
}

// ---------- agendar ----------
function renderPostsoChannelPicker(hostEl, acc) {
  if (!hostEl) return;
  const chs = acc?.provider === "postiz" && Array.isArray(acc.channels) ? acc.channels : [];
  if (!chs.length) {
    hostEl.innerHTML = "";
    hostEl.hidden = true;
    return;
  }
  hostEl.hidden = false;
  hostEl.innerHTML = `
    <div class="row" style="justify-content:space-between;margin:10px 0 6px">
      <label class="field-label" style="margin:0">${I18N.ui("postso_channels_count", { count: chs.length })}</label>
      <div class="row" style="gap:8px">
        <button type="button" class="btn ghost sm" data-ch-all style="padding:2px 8px;font-size:11.5px">${I18N.ui("all")}</button>
        <button type="button" class="btn ghost sm" data-ch-none style="padding:2px 8px;font-size:11.5px">${I18N.ui("clear")}</button>
      </div>
    </div>
    <div class="postso-ch-list">
      ${chs
        .map(
          (ch) => `
        <label class="postso-ch-opt">
          <input type="checkbox" value="${esc(ch.id)}" checked>
          <span><strong>${esc(SHORT_NAMES[ch.identifier] || ch.identifier)}</strong> · <span class="mut">${esc(ch.name)}</span></span>
        </label>`
        )
        .join("")}
    </div>
  `;
  const allBoxes = () => [...hostEl.querySelectorAll('input[type="checkbox"]')];
  hostEl.querySelector("[data-ch-all]").onclick = () => allBoxes().forEach((b) => (b.checked = true));
  hostEl.querySelector("[data-ch-none]").onclick = () => allBoxes().forEach((b) => (b.checked = false));
}

function getSelectedChannelIds(hostEl, acc) {
  if (!hostEl || acc?.provider !== "postiz" || !acc?.channels?.length) return undefined;
  return [...hostEl.querySelectorAll('input[type="checkbox"]:checked')].map((b) => b.value);
}

async function openSchedule(renderId, clip) {
  const accs = await api("/accounts");
  if (!accs.length) {
    toast(I18N.ui("connect_an_account_first"));
    location.hash = "#/accounts";
    return;
  }
  const dlg = document.createElement("div");
  dlg.className = "modal-backdrop";
  const nowStr = new Date(Date.now() + 3600e3 - new Date().getTimezoneOffset() * 60e3)
    .toISOString()
    .slice(0, 16);

  dlg.innerHTML = `
    <div class="modal-card">
      <h2>${I18N.ui("schedule_post")}</h2>
      <label class="field-label">${I18N.ui("account")}</label>
      <select class="field" id="ac">${accs.map((a) => `<option value="${a.id}">${esc(a.label)} (${esc(a.provider === "postiz" && a.channels?.length ? I18N.ui("channel_count", { count: a.channels.length }) : a.provider)})</option>`).join("")}</select>
      <div id="acChannels" hidden></div>
      <label class="field-label">${I18N.ui("title")}</label>
      <input class="field" id="ti" value="${esc(clip.title)}">
      <label class="field-label">${I18N.ui("captions")}</label>
      <textarea class="field" id="de" rows="3">${esc((clip.description || "") + "\n\n" + (clip.hashtags || ""))}</textarea>
      <label class="field-label">${I18N.ui("date_and_time")}</label>
      <input class="field" id="wh" type="datetime-local" value="${nowStr}">
      <div class="row" style="margin-top:16px">
        <button class="btn" id="ok">${I18N.ui("schedule_post_action")}</button>
        <button class="btn ghost" id="now">${I18N.ui("publish_now")}</button>
        <button class="btn ghost" id="x">${I18N.ui("cancel")}</button>
      </div>
    </div>
  `;
  document.body.appendChild(dlg);

  const syncPicker = () => {
    const acc = accs.find((a) => a.id === $("#ac", dlg).value);
    renderPostsoChannelPicker($("#acChannels", dlg), acc);
  };
  $("#ac", dlg).onchange = syncPicker;
  syncPicker();

  const send = async (when) => {
    try {
      const acc = accs.find((a) => a.id === $("#ac", dlg).value);
      const channel_ids = getSelectedChannelIds($("#acChannels", dlg), acc);
      await api("/posts", {
        method: "POST",
        body: {
          render_id: renderId,
          account_id: $("#ac", dlg).value,
          title: $("#ti", dlg).value,
          description: $("#de", dlg).value,
          scheduled_at: when,
          ...(channel_ids ? { channel_ids } : {}),
        },
      });
      dlg.remove();
      toast(I18N.ui("post_scheduled"));
    } catch (e) {
      toast(I18N.error(e));
    }
  };
  $("#ok", dlg).onclick = () => send(new Date($("#wh", dlg).value).getTime() / 1000);
  $("#now", dlg).onclick = () => send(null);
  $("#x", dlg).onclick = () => dlg.remove();
}

// ---------- contas (Redes) ----------
const PLATFORM_ICONS = {
  youtube: `<svg width="36" height="36" viewBox="0 0 24 24" fill="none"><rect x="2" y="5" width="20" height="14" rx="4" fill="#ff0000"/><path d="M10 9.2v5.6l5-2.8-5-2.8z" fill="#fff"/></svg>`,
  tiktok: `<svg width="34" height="34" viewBox="0 0 24 24" fill="none"><path d="M16.6 5.8A4.8 4.8 0 0 1 14 2h-3v13.2a2.6 2.6 0 1 1-1.8-2.5V9.6a5.6 5.6 0 1 0 4.8 5.6V8.4a7.7 7.7 0 0 0 4.5 1.4V6.8a4.7 4.7 0 0 1-1.9-1z" fill="#25f4ee" transform="translate(-0.7,-0.5)"/><path d="M16.6 5.8A4.8 4.8 0 0 1 14 2h-3v13.2a2.6 2.6 0 1 1-1.8-2.5V9.6a5.6 5.6 0 1 0 4.8 5.6V8.4a7.7 7.7 0 0 0 4.5 1.4V6.8a4.7 4.7 0 0 1-1.9-1z" fill="#fe2c55" transform="translate(0.7,0.5)"/><path d="M16.6 5.8A4.8 4.8 0 0 1 14 2h-3v13.2a2.6 2.6 0 1 1-1.8-2.5V9.6a5.6 5.6 0 1 0 4.8 5.6V8.4a7.7 7.7 0 0 0 4.5 1.4V6.8a4.7 4.7 0 0 1-1.9-1z" fill="#ffffff"/></svg>`,
  instagram: `<svg width="34" height="34" viewBox="0 0 24 24" fill="none"><rect x="3" y="3" width="18" height="18" rx="5" stroke="#e1306c" stroke-width="2"/><circle cx="12" cy="12" r="4" stroke="#e1306c" stroke-width="2"/><circle cx="17.3" cy="6.7" r="1.2" fill="#e1306c"/></svg>`,
  facebook: `<svg width="34" height="34" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" fill="#1877f2"/><path d="M13.3 20v-7h2.3l.4-2.7h-2.7V8.6c0-.8.2-1.3 1.4-1.3h1.4V4.9c-.3 0-1.1-.1-2.1-.1-2.1 0-3.5 1.3-3.5 3.6v1.9H8.2V13h2.3v7h2.8z" fill="#fff"/></svg>`,
};

const SHORT_NAMES = {
  youtube: "YouTube",
  tiktok: "TikTok",
  instagram: "Instagram",
  facebook: "Facebook",
  x: "X",
  linkedin: "LinkedIn",
  threads: "Threads",
};

const PROVIDER_COPY = {
  youtube: {
    name: I18N.ui("provider_name_youtube"),
    notes: I18N.ui("provider_notes_youtube"),
    fields: {
      client_id: { label: I18N.ui("provider_field_youtube_client_id") },
      client_secret: { label: I18N.ui("provider_field_youtube_client_secret") },
      refresh_token: { label: I18N.ui("provider_field_youtube_refresh_token"), help: I18N.ui("provider_help_youtube_refresh_token") },
    },
  },
  facebook: {
    name: I18N.ui("provider_name_facebook"),
    notes: I18N.ui("provider_notes_facebook"),
    fields: {
      page_id: { label: I18N.ui("provider_field_facebook_page_id") },
      page_token: { label: I18N.ui("provider_field_facebook_page_token"), help: I18N.ui("provider_help_facebook_page_token") },
    },
  },
  instagram: {
    name: I18N.ui("provider_name_instagram"),
    notes: I18N.ui("provider_notes_instagram"),
    fields: {
      ig_user_id: { label: I18N.ui("provider_field_instagram_ig_user_id") },
      access_token: { label: I18N.ui("provider_field_instagram_access_token"), help: I18N.ui("provider_help_instagram_access_token") },
    },
  },
  tiktok: {
    name: I18N.ui("provider_name_tiktok"),
    notes: I18N.ui("provider_notes_tiktok"),
    fields: {
      client_key: { label: I18N.ui("provider_field_tiktok_client_key") },
      client_secret: { label: I18N.ui("provider_field_tiktok_client_secret") },
      refresh_token: { label: I18N.ui("provider_field_tiktok_refresh_token"), help: I18N.ui("provider_help_tiktok_refresh_token") },
    },
  },
  postiz: {
    name: I18N.ui("provider_name_postiz"),
    notes: I18N.ui("provider_notes_postiz"),
    fields: {
      base_url: { label: I18N.ui("provider_field_postiz_base_url"), help: I18N.ui("provider_help_postiz_base_url") },
      api_key: { label: I18N.ui("provider_field_postiz_api_key") },
    },
  },
  webhook: {
    name: I18N.ui("provider_name_webhook"),
    notes: I18N.ui("provider_notes_webhook"),
    fields: {
      url: { label: I18N.ui("provider_field_webhook_url") },
      secret: { label: I18N.ui("provider_field_webhook_secret") },
    },
  },
};

async function viewAccounts() {
  renderShell("accounts", I18N.ui("connected_accounts"));
  const [provs, accs] = await Promise.all([api("/providers"), api("/accounts")]);
  const mainOrder = ["youtube", "tiktok", "instagram", "facebook"];
  const mainProvs = mainOrder.map((id) => provs.find((p) => p.id === id)).filter(Boolean);
  const extProvs = provs.filter((p) => p.kind === "external");
  const postsoChannels = accs
    .filter((a) => a.provider === "postiz")
    .flatMap((a) => a.channels || []);

  function openProviderConnect(p) {
    const isPostiz = p.id === "postiz";
    const dlg = document.createElement("div");
    dlg.className = "modal-backdrop";
    dlg.innerHTML = `
      <div class="modal-card">
        <div class="row" style="margin-bottom:6px">
          ${PLATFORM_ICONS[p.id] ? `<span>${PLATFORM_ICONS[p.id]}</span>` : ""}
          <h2 style="margin:0">${esc(PROVIDER_COPY[p.id]?.name ?? p.name)}</h2>
        </div>
        <div class="mut" style="margin-bottom:10px">${esc(PROVIDER_COPY[p.id]?.notes ?? p.notes)}</div>
        <label class="field-label">${I18N.ui("account_name")}</label>
        <input class="field" id="lb" value="${esc(isPostiz ? "Postso" : SHORT_NAMES[p.id] || p.name)}">
        ${p.fields
          .map(
            (f) => `<label class="field-label">${esc(PROVIDER_COPY[p.id]?.fields[f.key]?.label ?? f.label)}</label>
          <input class="field ${f.secret ? "secret-input" : ""}" data-k="${f.key}" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" placeholder="${esc(PROVIDER_COPY[p.id]?.fields[f.key]?.help ?? f.help ?? "")}">`
          )
          .join("")}
        ${
          p.id === "webhook"
            ? `<label class="field-label">${I18N.ui("network")}</label>
             <select class="field" id="nw">${p.networks.map((n) => `<option value="${esc(n)}">${esc(SHORT_NAMES[n] || (n === "qualquer" ? I18N.ui("provider_network_any") : n))}</option>`).join("")}</select>`
            : ""
        }
        <div class="err" id="er"></div>
        <div class="row" style="margin-top:16px">
          <button class="btn" id="ok">${isPostiz ? I18N.ui("connect_sync") : I18N.ui("save")}</button>
          <button class="btn ghost" id="x">${I18N.ui("cancel")}</button>
        </div>
      </div>
    `;
    document.body.appendChild(dlg);
    $("#x", dlg).onclick = () => dlg.remove();
    $("#ok", dlg).onclick = async () => {
      const btn = $("#ok", dlg);
      const credentials = Object.fromEntries(
        [...dlg.querySelectorAll("[data-k]")].map((i) => [i.dataset.k, i.value.trim()])
      );
      btn.disabled = true;
      if (isPostiz) btn.textContent = I18N.ui("syncing");
      $("#er", dlg).textContent = "";
      try {
        const res = await api("/accounts", {
          method: "POST",
          body: {
            provider: p.id,
            network: $("#nw", dlg)?.value || (isPostiz ? "all" : p.networks[0]),
            label: $("#lb", dlg).value,
            credentials,
          },
        });
        dlg.remove();
        toast(
          isPostiz && res.channels?.length
            ? I18N.ui("postso_connected", { count: res.channels.length })
            : I18N.ui("account_connected")
        );
        viewAccounts();
      } catch (e) {
        $("#er", dlg).textContent = I18N.error(e);
        btn.disabled = false;
        btn.textContent = isPostiz ? I18N.ui("connect_sync") : I18N.ui("save");
      }
    };
  }

  function openProviderInfo(p) {
    const dlg = document.createElement("div");
    dlg.className = "modal-backdrop";
    dlg.innerHTML = `
      <div class="modal-card">
        <div class="row" style="margin-bottom:8px">
          ${PLATFORM_ICONS[p.id] ? `<span>${PLATFORM_ICONS[p.id]}</span>` : ""}
          <h2 style="margin:0">${esc(PROVIDER_COPY[p.id]?.name ?? p.name)}</h2>
        </div>
        <p class="mut" style="margin:0 0 12px">${esc(PROVIDER_COPY[p.id]?.notes ?? p.notes)}</p>
        <div class="mut" style="margin-bottom:14px">
          ${I18N.ui("provider_required_fields", { fields: p.fields.map(f => PROVIDER_COPY[p.id]?.fields[f.key]?.label ?? f.label).join(", ") })}
        </div>
        <div class="row">
          <button class="btn" id="connFromInfo">${I18N.ui("connect")}</button>
          <button class="btn ghost" id="closeInfo">${I18N.ui("close")}</button>
        </div>
      </div>
    `;
    document.body.appendChild(dlg);
    $("#closeInfo", dlg).onclick = () => dlg.remove();
    $("#connFromInfo", dlg).onclick = () => {
      dlg.remove();
      openProviderConnect(p);
    };
  }

  app.innerHTML = `
    <div class="networks-head">
      <h2>${accs.length ? I18N.ui("connected_accounts_count", { count: accs.length }) : I18N.ui("no_accounts_connected")}</h2>
      <div class="mut">${
        accs.length
          ? I18N.ui("click_a_network_below_to_add_another_account_or_manage")
          : I18N.ui("choose_a_network_below_to_connect_your_first_one")
      }</div>
    </div>

    ${
      accs.length
        ? `<div class="card" style="margin-bottom:18px;padding:10px 16px">
            ${accs
              .map((a) => {
                const isPostso = a.provider === "postiz" && Array.isArray(a.channels) && a.channels.length > 0;
                return `
              <div class="list-item" style="align-items:flex-start">
                <div class="grow">
                  <div class="row" style="gap:10px">
                    <strong>${esc(a.label)}</strong>
                    <span class="mut">${
                      isPostso
                        ? I18N.ui("synced_channel_count", { count: a.channels.length })
                        : `${esc(SHORT_NAMES[a.provider] || a.provider)}${a.network && a.network !== a.provider ? ` · ${esc(a.network)}` : ""}`
                    }</span>
                  </div>
                  ${
                    isPostso
                      ? `<div class="mut" style="font-size:12.5px;margin-top:4px;line-height:1.5">${a.channels
                          .map((ch) => `${esc(SHORT_NAMES[ch.identifier] || ch.identifier)} (${esc(ch.name)})`)
                          .join(" · ")}</div>`
                      : ""
                  }
                </div>
                <div class="row" style="gap:8px">
                  ${a.provider === "postiz" ? `<button class="btn ghost sm" data-sync="${a.id}">${I18N.ui("sync")}</button>` : ""}
                  <button class="btn danger sm" data-del="${a.id}">${I18N.ui("remove")}</button>
                </div>
              </div>`;
              })
              .join("")}
          </div>`
        : ""
    }

    <div class="networks-grid">
      ${mainProvs
        .map((p) => {
          const directCount = accs.filter((a) => a.provider === p.id).length;
          const postsoCount = postsoChannels.filter((c) => c.identifier === p.id).length;
          const totalCount = directCount + postsoCount;
          const subText =
            directCount > 0 && postsoCount > 0
              ? I18N.ui("account_count", { count: totalCount })
              : directCount === 1
                ? I18N.ui("connected_account")
                : directCount > 1
                  ? I18N.ui("account_count", { count: directCount })
                  : postsoCount > 0
                    ? I18N.ui("account_count_postso", { count: postsoCount })
                    : I18N.ui("of_1_account");
          return `
          <div class="network-card ${totalCount ? "connected" : ""}" data-add="${p.id}" role="button" tabindex="0">
            <button type="button" class="net-info-btn" data-info="${p.id}" aria-label="${I18N.ui("information")}" title="${I18N.ui("api_requirements")}">i</button>
            <div class="net-icon">${PLATFORM_ICONS[p.id] || ""}</div>
            <div class="net-name">${esc(SHORT_NAMES[p.id] || p.name)}</div>
            <div class="net-sub ${totalCount ? "ok" : ""}">${esc(subText)}</div>
          </div>`;
        })
        .join("")}
    </div>

    <div style="margin-top:24px">
      <div class="mut" style="font-weight:600;margin-bottom:10px">${I18N.ui("external_publishing_optional")}</div>
      <div class="ext-grid">
        ${extProvs
          .map(
            (p) => `
          <div class="ext-card">
            <div class="grow">
              <div style="font-weight:600;margin-bottom:2px">${esc(PROVIDER_COPY[p.id]?.name ?? p.name)}</div>
              <div class="mut" style="font-size:12px">${esc(PROVIDER_COPY[p.id]?.notes ?? p.notes)}</div>
            </div>
            <button class="btn ghost sm" data-add="${p.id}">${I18N.ui("connect")}</button>
          </div>`
          )
          .join("")}
      </div>
    </div>
  `;

  app.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      await api("/accounts/" + b.dataset.del, { method: "DELETE" });
      toast(I18N.ui("account_removed"));
      viewAccounts();
    };
  });

  app.querySelectorAll("[data-sync]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      b.disabled = true;
      try {
        const res = await api(`/accounts/${b.dataset.sync}/sync`, { method: "POST" });
        toast(I18N.ui("postso_synced", { count: res.channels?.length || 0 }));
        viewAccounts();
      } catch (err) {
        toast(I18N.error(err));
        b.disabled = false;
      }
    };
  });

  app.querySelectorAll("[data-info]").forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const p = provs.find((x) => x.id === b.dataset.info);
      if (p) openProviderInfo(p);
    };
  });

  app.querySelectorAll("[data-add]").forEach((el) => {
    const trigger = () => {
      const p = provs.find((x) => x.id === el.dataset.add);
      if (p) openProviderConnect(p);
    };
    el.onclick = trigger;
    if (el.getAttribute("role") === "button") {
      el.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          trigger();
        }
      };
    }
  });
}

// ---------- posts (Agenda) ----------
function toLocalDateKey(d) {
  return (
    d.getFullYear() +
    "-" +
    String(d.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(d.getDate()).padStart(2, "0")
  );
}

const AGENDA_STATE = {
  tab: "calendar", // calendar | drafts | list
  gran: "week", // week | month
  cursor: new Date(),
  selectedKey: toLocalDateKey(new Date()),
};

async function openNewPostFromAgenda(defaultDateKey) {
  const [accs, renders] = await Promise.all([api("/accounts"), api("/renders")]);
  if (!accs.length) {
    toast(I18N.ui("connect_an_account_first"));
    location.hash = "#/accounts";
    return;
  }
  const completed = renders.filter((r) => r.status === "completed");
  if (!completed.length) {
    toast(I18N.ui("render_a_9_16_clip_before_scheduling"));
    location.hash = "#/exports";
    return;
  }

  const targetDate = defaultDateKey || toLocalDateKey(new Date());
  const nextHour = String((new Date().getHours() + 1) % 24).padStart(2, "0");
  const defaultDt = `${targetDate}T${nextHour}:00`;

  const dlg = document.createElement("div");
  dlg.className = "modal-backdrop";
  dlg.innerHTML = `
    <div class="modal-card">
      <h2 style="margin-top:0">${I18N.ui("new_scheduled_post")}</h2>
      <label class="field-label">${I18N.ui("rendered_video")}</label>
      <select class="field" id="agRend">${completed
        .map(
          (r) => `<option value="${r.id}">${esc(r.clip_title || I18N.ui("clip"))} (${fmt(r.duration)})</option>`
        )
        .join("")}</select>
      <label class="field-label">${I18N.ui("account")}</label>
      <select class="field" id="agAcc">${accs
        .map((a) => `<option value="${a.id}">${esc(a.label)} (${esc(a.provider === "postiz" && a.channels?.length ? I18N.ui("channel_count", { count: a.channels.length }) : SHORT_NAMES[a.provider] || a.provider)})</option>`)
        .join("")}</select>
      <div id="agChannels" hidden></div>
      <label class="field-label">${I18N.ui("title")}</label>
      <input class="field" id="agTi" value="${esc(completed[0].clip_title || "")}">
      <label class="field-label">${I18N.ui("captions")}</label>
      <textarea class="field" id="agDe" rows="2"></textarea>
      <label class="field-label">${I18N.ui("date_and_time")}</label>
      <input class="field" id="agWh" type="datetime-local" value="${defaultDt}">
      <div class="row" style="margin-top:16px">
        <button class="btn" id="agOk">${I18N.ui("schedule_post_action")}</button>
        <button class="btn ghost" id="agNow">${I18N.ui("publish_now")}</button>
        <button class="btn ghost" id="agX">${I18N.ui("cancel")}</button>
      </div>
    </div>
  `;
  document.body.appendChild(dlg);

  const syncPicker = () => {
    const acc = accs.find((a) => a.id === $("#agAcc", dlg).value);
    renderPostsoChannelPicker($("#agChannels", dlg), acc);
  };
  $("#agAcc", dlg).onchange = syncPicker;
  syncPicker();

  $("#agRend", dlg).onchange = () => {
    const sel = completed.find((r) => r.id === $("#agRend", dlg).value);
    if (sel) $("#agTi", dlg).value = sel.clip_title || "";
  };

  const send = async (when) => {
    try {
      const acc = accs.find((a) => a.id === $("#agAcc", dlg).value);
      const channel_ids = getSelectedChannelIds($("#agChannels", dlg), acc);
      await api("/posts", {
        method: "POST",
        body: {
          render_id: $("#agRend", dlg).value,
          account_id: $("#agAcc", dlg).value,
          title: $("#agTi", dlg).value,
          description: $("#agDe", dlg).value,
          scheduled_at: when,
          ...(channel_ids ? { channel_ids } : {}),
        },
      });
      dlg.remove();
      toast(I18N.ui("post_scheduled"));
      viewPosts();
    } catch (e) {
      toast(I18N.error(e));
    }
  };
  $("#agOk", dlg).onclick = () => send(new Date($("#agWh", dlg).value).getTime() / 1000);
  $("#agNow", dlg).onclick = () => send(null);
  $("#agX", dlg).onclick = () => dlg.remove();
}

async function viewPosts() {
  renderShell("posts", I18N.ui("publishing_schedule"));
  const [ps, renders, videos] = await Promise.all([
    api("/posts"),
    api("/renders").catch(() => []),
    api("/videos").catch(() => []),
  ]);

  const todayKey = toLocalDateKey(new Date());
  const byDay = new Map();
  for (const p of ps) {
    if (p.status === "cancelled") continue;
    const key = toLocalDateKey(new Date(p.scheduled_at * 1000));
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(p);
  }

  const cursor = new Date(AGENDA_STATE.cursor);
  cursor.setHours(0, 0, 0, 0);

  let cells = [];
  let rangeTitle = "";
  if (AGENDA_STATE.gran === "week") {
    const sun = new Date(cursor);
    sun.setDate(cursor.getDate() - cursor.getDay());
    const sat = new Date(sun);
    sat.setDate(sun.getDate() + 6);
    const fmtShort = (dt) =>
      I18N.date(dt.getTime(), { day: "numeric", month: "short" });
    rangeTitle = `${fmtShort(sun)} – ${fmtShort(sat)}`;
    for (let i = 0; i < 7; i++) {
      const d = new Date(sun);
      d.setDate(sun.getDate() + i);
      cells.push({ date: d, inMonth: true });
    }
  } else {
    const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
    const last = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);
    rangeTitle = I18N.date(first.getTime(), { month: "long", year: "numeric" });
    const startOffset = first.getDay();
    const startGrid = new Date(first);
    startGrid.setDate(1 - startOffset);
    const totalCells = startOffset + last.getDate() > 35 ? 42 : 35;
    for (let i = 0; i < totalCells; i++) {
      const d = new Date(startGrid);
      d.setDate(startGrid.getDate() + i);
      cells.push({ date: d, inMonth: d.getMonth() === cursor.getMonth() });
    }
  }

  const selectedPosts = (byDay.get(AGENDA_STATE.selectedKey) || []).sort(
    (a, b) => a.scheduled_at - b.scheduled_at
  );
  const scheduledRenderIds = new Set(ps.filter((p) => p.status !== "cancelled").map((p) => p.render_id));
  const readyRenders = renders.filter((r) => r.status === "completed" && !scheduledRenderIds.has(r.id));
  const mcpDrafts = videos.filter((v) => v.status === "draft");

  const renderCalendarBody = () => `
    <div class="cal-shell">
      <div class="cal-toolbar">
        <div class="cal-nav">
          <button type="button" class="cal-icon-btn" id="calPrev" aria-label="${I18N.ui("previous")}">‹</button>
          <span class="cal-range-title" data-no-i18n>${esc(rangeTitle)}</span>
          <button type="button" class="cal-icon-btn" id="calNext" aria-label="${I18N.ui("next")}">›</button>
          <button type="button" class="btn ghost sm" id="calToday">${I18N.ui("today")}</button>
        </div>
        <div class="seg-tabs">
          <button type="button" class="seg-tab ${AGENDA_STATE.gran === "month" ? "active" : ""}" data-gran="month">${I18N.ui("month")}</button>
          <button type="button" class="seg-tab ${AGENDA_STATE.gran === "week" ? "active" : ""}" data-gran="week">${I18N.ui("week")}</button>
        </div>
      </div>

      <div class="cal-weekdays">
        ${[I18N.ui("sun"), I18N.ui("mon"), I18N.ui("tue"), I18N.ui("wed"), I18N.ui("thu"), I18N.ui("fri"), I18N.ui("sat")].map((w) => `<div class="cal-wd">${w}</div>`).join("")}
      </div>

      <div class="cal-grid ${AGENDA_STATE.gran}">
        ${cells
          .map((c) => {
            const k = toLocalDateKey(c.date);
            const isToday = k === todayKey;
            const isSel = k === AGENDA_STATE.selectedKey;
            const dayPosts = byDay.get(k) || [];
            return `
            <div class="cal-cell ${isToday ? "today" : ""} ${isSel ? "selected" : ""} ${c.inMonth ? "" : "out"}" data-day="${k}">
              <span class="cal-day-num ${isToday ? "today" : ""}">${c.date.getDate()}</span>
              ${dayPosts
                .slice(0, 3)
                .map((p) => {
                  const tm = I18N.date(p.scheduled_at * 1000, {
                    hour: "2-digit",
                    minute: "2-digit",
                  });
                  return `<div class="cal-event ${esc(p.status)}" data-no-i18n title="${esc(p.title)}">
                    <span class="mono mut">${tm}</span>
                    <span>${esc(p.title || SHORT_NAMES[p.provider] || p.provider)}</span>
                  </div>`;
                })
                .join("")}
              ${dayPosts.length > 3 ? `<div class="mut" style="font-size:11px">+${dayPosts.length - 3}</div>` : ""}
            </div>`;
          })
          .join("")}
      </div>

      <div class="cal-detail">
        ${
          selectedPosts.length
            ? `<div style="display:flex;flex-direction:column;gap:10px">
                ${selectedPosts
                  .map(
                    (p) => `
                  <div class="list-item" style="border-bottom:1px solid var(--line);padding:8px 0">
                    <div class="grow">
                      <strong>${esc(p.title || I18N.ui("untitled"))}</strong>
                      <div class="meta-line" style="margin-top:3px">
                        <span>${esc(SHORT_NAMES[p.provider] || p.provider)}</span>
                        <span aria-hidden="true">·</span>
                        <span class="num">${I18N.date(p.scheduled_at * 1000, {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}</span>
                        <span aria-hidden="true">·</span>
                        <span class="status-text ${p.status === "published" ? "ok" : p.status === "failed" ? "bad" : "warn"}">${esc(statusText(p.status))}</span>
                      </div>
                      ${p.error ? `<div class="err">${esc(I18N.message(p.error))}</div>` : ""}
                    </div>
                    ${
                      p.status === "scheduled"
                        ? `<button class="btn danger sm" data-c="${p.id}">${I18N.ui("cancel")}</button>`
                        : p.status === "failed" || p.status === "cancelled"
                          ? `<button class="btn danger sm" data-rm="${p.id}">${I18N.ui("remove")}</button>`
                          : ""
                    }
                  </div>`
                  )
                  .join("")}
              </div>`
            : `<div class="cal-empty">
                <div style="color:var(--mut)">${ICONS.calendar}</div>
                <div style="font-weight:600;color:var(--fg)">${I18N.ui("nothing_scheduled_for_this_day")}</div>
                <button type="button" class="btn" id="emptyNewPost">${I18N.ui("new_post")}</button>
              </div>`
        }
      </div>
    </div>
  `;

  const renderDraftsBody = () => `
    <div class="settings-compact">
      <div class="compact-card">
        <div class="section-bar" style="margin-bottom:10px">
          <h2 style="margin:0">${I18N.ui("ready_to_schedule_count", { count: readyRenders.length })}</h2>
        </div>
        ${
          readyRenders.length
            ? readyRenders
                .map(
                  (r) => `<div class="list-item">
                    <div>
                      <strong>${esc(r.clip_title || I18N.ui("clip"))}</strong>
                      <div class="mut num">${fmt(r.duration)} · ${(r.size / 1e6).toFixed(1)} MB</div>
                    </div>
                    <button class="btn sm" data-sched="${r.id}">${I18N.ui("new_post")}</button>
                  </div>`
                )
                .join("")
            : `<div class="mut">${I18N.ui("no_rendered_clips_waiting_to_be_scheduled_render_clips_in")}</div>`
        }
      </div>
      ${
        mcpDrafts.length
          ? `<div class="compact-card">
              <h2 style="margin:0 0 10px">${I18N.ui("mcp_drafts_count", { count: mcpDrafts.length })}</h2>
              ${mcpDrafts
                .map(
                  (v) => `<div class="list-item">
                    <div>
                      <strong>${esc(v.title || I18N.ui("untitled"))}</strong>
                      <div class="mut">${esc(v.author || "")} · <span class="num">${fmt(v.duration)}</span></div>
                    </div>
                    <a class="btn ghost sm" href="#/v/${v.id}">${I18N.ui("open")}</a>
                  </div>`
                )
                .join("")}
            </div>`
          : ""
      }
    </div>
  `;

  const failedPosts = ps.filter((x) => x.status === "failed" || x.status === "cancelled");
  const renderListBody = () =>
    ps.length
      ? `${
          failedPosts.length
            ? `<div class="row" style="justify-content:flex-end;margin-bottom:10px">
                 <button type="button" class="btn danger sm" id="clearFailedPosts">${I18N.ui("remove_failed")}</button>
               </div>`
            : ""
        }<div class="clips-list">${ps
          .map(
            (p) => `
        <div class="card">
          <div class="row" style="justify-content:space-between">
            <div class="grow">
              <strong>${esc(p.title)}</strong>
              <div class="meta-line" style="margin-top:4px">
                <span>${esc(SHORT_NAMES[p.provider] || p.provider)}</span>
                <span aria-hidden="true">·</span>
                <span class="num">${fmtDate(p.scheduled_at)}</span>
                <span aria-hidden="true">·</span>
                <span class="status-text ${p.status === "published" ? "ok" : p.status === "failed" ? "bad" : "warn"}">${esc(statusText(p.status))}</span>
              </div>
              ${p.error ? `<div class="err">${esc(I18N.message(p.error))}</div>` : ""}
              ${p.result ? `<div class="mut" style="margin-top:4px">${esc(JSON.parse(p.result).url || JSON.parse(p.result).note || "")}</div>` : ""}
            </div>
            ${
              p.status === "scheduled"
                ? `<button class="btn danger sm" data-c="${p.id}">${I18N.ui("cancel")}</button>`
                : p.status === "failed" || p.status === "cancelled"
                  ? `<button class="btn danger sm" data-rm="${p.id}">${I18N.ui("remove")}</button>`
                  : ""
            }
          </div>
        </div>`
          )
          .join("")}</div>`
      : `<div class="empty-state">
           <p style="margin:0 0 8px;color:var(--fg);font-weight:600">${I18N.ui("no_scheduled_posts")}</p>
           <p class="mut" style="margin:0">${I18N.ui("render_a_9_16_clip_and_click_new_post_to")}</p>
         </div>`;

  app.innerHTML = `
    <div class="agenda-top">
      <div class="seg-tabs">
        <button type="button" class="seg-tab ${AGENDA_STATE.tab === "calendar" ? "active" : ""}" data-agtab="calendar">${I18N.ui("calendar")}</button>
        <button type="button" class="seg-tab ${AGENDA_STATE.tab === "drafts" ? "active" : ""}" data-agtab="drafts">${I18N.ui("drafts")}</button>
        <button type="button" class="seg-tab ${AGENDA_STATE.tab === "list" ? "active" : ""}" data-agtab="list">${I18N.ui("post_queue_count", { count: ps.filter((x) => x.status === "scheduled").length })}</button>
      </div>
      <button type="button" class="btn" id="newPostBtn">${I18N.ui("new_post")}</button>
    </div>
    ${
      AGENDA_STATE.tab === "calendar"
        ? renderCalendarBody()
        : AGENDA_STATE.tab === "drafts"
          ? renderDraftsBody()
          : renderListBody()
    }
  `;

  $("#newPostBtn").onclick = () => openNewPostFromAgenda(AGENDA_STATE.selectedKey);
  if ($("#emptyNewPost")) {
    $("#emptyNewPost").onclick = () => openNewPostFromAgenda(AGENDA_STATE.selectedKey);
  }

  app.querySelectorAll("[data-agtab]").forEach((b) => {
    b.onclick = () => {
      AGENDA_STATE.tab = b.dataset.agtab;
      viewPosts();
    };
  });

  app.querySelectorAll("[data-gran]").forEach((b) => {
    b.onclick = () => {
      AGENDA_STATE.gran = b.dataset.gran;
      viewPosts();
    };
  });

  if ($("#calPrev")) {
    $("#calPrev").onclick = () => {
      const d = new Date(AGENDA_STATE.cursor);
      if (AGENDA_STATE.gran === "week") d.setDate(d.getDate() - 7);
      else d.setMonth(d.getMonth() - 1);
      AGENDA_STATE.cursor = d;
      viewPosts();
    };
    $("#calNext").onclick = () => {
      const d = new Date(AGENDA_STATE.cursor);
      if (AGENDA_STATE.gran === "week") d.setDate(d.getDate() + 7);
      else d.setMonth(d.getMonth() + 1);
      AGENDA_STATE.cursor = d;
      viewPosts();
    };
    $("#calToday").onclick = () => {
      const nowD = new Date();
      AGENDA_STATE.cursor = nowD;
      AGENDA_STATE.selectedKey = toLocalDateKey(nowD);
      viewPosts();
    };
  }

  app.querySelectorAll("[data-day]").forEach((c) => {
    c.onclick = () => {
      AGENDA_STATE.selectedKey = c.dataset.day;
      viewPosts();
    };
  });

  app.querySelectorAll("[data-sched]").forEach((b) => {
    b.onclick = async () => {
      const rend = readyRenders.find((r) => r.id === b.dataset.sched);
      await openSchedule(b.dataset.sched, { title: rend?.clip_title || "Corte", description: "", hashtags: "" });
      viewPosts();
    };
  });

  app.querySelectorAll("[data-c]").forEach((b) => {
    b.onclick = async () => {
      await api("/posts/" + b.dataset.c, { method: "DELETE" });
      toast(I18N.ui("schedule_cancelled"));
      viewPosts();
    };
  });

  app.querySelectorAll("[data-rm]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api("/posts/" + b.dataset.rm + "?remove=true", { method: "DELETE" });
        toast(I18N.ui("post_removed"));
        viewPosts();
      } catch (err) {
        toast(I18N.error(err));
        b.disabled = false;
      }
    };
  });

  if ($("#clearFailedPosts")) {
    $("#clearFailedPosts").onclick = async () => {
      $("#clearFailedPosts").disabled = true;
      try {
        await Promise.all(
          failedPosts.map((p) => api("/posts/" + p.id + "?remove=true", { method: "DELETE" }))
        );
        toast(I18N.ui("failed_posts_removed"));
        viewPosts();
      } catch (err) {
        toast(I18N.error(err));
        $("#clearFailedPosts").disabled = false;
      }
    };
  }
}

// ---------- configurações (compacta: Cookies + IA + MCP + Motores) ----------
let COOKIE_EDITOR_OPEN = false;
let ADMIN_COOKIE_EDITOR_OPEN = false;

function renderMaintCardHtml(st) {
  const s = st || {
    maintenance_mode: Boolean(CFG.maintenance_mode),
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
  const breakdownTxt = I18N.ui("maintenance_task_breakdown", { videos: I18N.ui("video_count", { count: vids }), renders: I18N.ui("render_count", { count: rends }) });

  let statusHtml = `<span class="status-text ok">${I18N.ui("normal_operation")}</span> · <span class="num">${esc(countTxt)}</span>`;
  if (s.maintenance_mode || s.shutting_down) {
    if (total === 0 && !s.shutting_down) {
      statusHtml = `<span class="status-text ok">${I18N.ui("ready_to_update")}</span> · <span class="num">${esc(countTxt)}</span>`;
    } else {
      statusHtml = `<span class="status-text warn">${I18N.ui("maintenance_mode_active")}</span> · <span class="num">${esc(countTxt)}</span> (${esc(breakdownTxt)})`;
    }
  } else if (total > 0) {
    statusHtml = `<span class="status-text ok">${I18N.ui("normal_operation")}</span> · <span class="num">${esc(countTxt)}</span> (${esc(breakdownTxt)})`;
  }

  const btnHtml = s.env_locked
    ? `<button class="btn ghost sm" type="button" disabled>${I18N.ui("locked_by_cutso_maintenance_1")}</button>`
    : `<button class="admin-switch" type="button" id="toggleMaintBtn" role="switch" aria-checked="${Boolean(s.maintenance_mode)}" aria-label="${I18N.ui("server_updates_maintenance")}" ${s.shutting_down ? "disabled" : ""}></button>`;

  return `
    <div class="cookie-row">
      <div>
        <div style="font-weight:700;font-size:15px">${I18N.ui("server_updates_maintenance")}</div>
        <div class="mut" style="margin-top:2px">${statusHtml}</div>
      </div>
      <div class="row" style="gap:8px">${btnHtml}</div>
    </div>
    <div class="mut" style="margin-top:8px;font-size:12px">
      ${I18N.ui("blocks_new_uploads_and_renders_while_active_tasks_finish_on")}
    </div>
  `;
}

function wireMaintCard() {
  const btn = $("#toggleMaintBtn");
  if (!btn) return;
  btn.onclick = async () => {
    btn.disabled = true;
    const next = !Boolean(SYS_STATUS?.maintenance_mode);
    try {
      SYS_STATUS = await api("/system/maintenance", {
        method: "POST",
        body: { enabled: next },
      });
      renderMaintBanner();
      updateMaintCardInPlace();
      toast(next ? I18N.ui("maintenance_mode_enabled") : I18N.ui("maintenance_mode_disabled"));
      if (next || Number(SYS_STATUS?.active_total || 0) > 0) {
        clearTimeout(maintPoll);
        maintPoll = setTimeout(() => void refreshSystemStatus(), 2500);
      }
    } catch (e) {
      toast(I18N.error(e));
      btn.disabled = false;
    }
  };
}

function updateMaintCardInPlace() {
  const card = $("#maintCard");
  if (!card) return;
  card.innerHTML = renderMaintCardHtml(SYS_STATUS);
  wireMaintCard();
}

async function signOut(event) {
  event.currentTarget.disabled = true;
  try {
    await api("/auth/logout", { method: "POST" });
  } catch {}
  finishSignOut();
}

function finishSignOut() {
  clearTimeout(poll);
  clearTimeout(maintPoll);
  ME = null;
  SYS_STATUS = null;
  PENDING_DRAFT = null;
  setToken("");
  renderMaintBanner();
  if (location.hash === "#/login") route();
  else location.hash = "#/login";
}

async function viewProfile() {
  renderShell("profile", I18N.ui("profile"));
  const profile = await api("/profile");
  if (location.hash !== "#/profile") return;

  app.innerHTML = `
    <div class="profile-layout">
      <header class="compact-card profile-summary">
        <div class="profile-identity">
          <div class="profile-avatar" id="profileAvatar" aria-hidden="true" data-no-i18n></div>
          <div class="profile-identity-text">
            <div class="row profile-name-row">
              <h2 id="profileName" data-no-i18n></h2>
              ${accountRoleBadge(profile.role, false)}
            </div>
            <div class="mut" id="profileAddress" data-no-i18n></div>
          </div>
        </div>
        <dl class="profile-facts">
          <div><dt>${I18N.ui("profile_member_since")}</dt><dd>${I18N.date(profile.created_at * 1000, { dateStyle: "medium" })}</dd></div>
        </dl>
        <div class="row profile-summary-actions">
          <a class="btn ghost sm" href="#/settings">${I18N.ui("settings")}</a>
          <button type="button" class="btn ghost sm" id="profileSignOut">${I18N.ui("sign_out")}</button>
        </div>
      </header>

      <div class="profile-panels">
        <section class="compact-card profile-panel profile-personal">
          <h2>${I18N.ui("profile_personal_details")}</h2>
          <form class="profile-form" id="profileNameForm">
            <div>
              <label class="field-label" for="profileDisplayName">${I18N.ui("profile_display_name")}</label>
              <input class="field" id="profileDisplayName" name="display_name" autocomplete="name" maxlength="80" value="${esc(profile.display_name)}">
            </div>
            <div class="row">
              <button class="btn sm" type="submit">${I18N.ui("save")}</button>
              <span class="profile-feedback" role="status"></span>
            </div>
          </form>
          <div class="profile-preferences">
            <label class="field-label" for="profileLanguage">${I18N.ui("profile_interface_language")}</label>
            <select class="field" id="profileLanguage">
              ${I18N.LIST.map(({ code, name }) => `<option value="${code}" ${code === I18N.lang() ? "selected" : ""}>${esc(name)}</option>`).join("")}
            </select>
          </div>
        </section>

        <section class="compact-card profile-panel profile-security">
          <h2>${I18N.ui("profile_security")}</h2>
          <form class="profile-form" id="profileEmailForm">
            <h3>${I18N.ui("profile_change_email")}</h3>
            <div class="profile-fields">
              <div>
                <label class="field-label" for="profileEmail">${I18N.ui("email")}</label>
                <input class="field" id="profileEmail" name="email" type="email" autocomplete="email" maxlength="254" value="${esc(profile.email)}" required>
              </div>
              <div>
                <label class="field-label" for="profileEmailPassword">${I18N.ui("profile_current_password")}</label>
                <input class="field" id="profileEmailPassword" name="current_password" type="password" autocomplete="current-password" required>
              </div>
            </div>
            <div class="row">
              <button class="btn sm" type="submit">${I18N.ui("profile_update_email")}</button>
              <span class="profile-feedback" role="status"></span>
            </div>
          </form>

          <form class="profile-form" id="profilePasswordForm">
            <h3>${I18N.ui("profile_change_password")}</h3>
            <p class="mut">${I18N.ui("profile_credential_sessions_note")}</p>
            <div class="profile-fields">
              <div>
                <label class="field-label" for="profileCurrentPassword">${I18N.ui("profile_current_password")}</label>
                <input class="field" id="profileCurrentPassword" name="current_password" type="password" autocomplete="current-password" required>
              </div>
              <div>
                <label class="field-label" for="profileNewPassword">${I18N.ui("profile_new_password")}</label>
                <input class="field" id="profileNewPassword" name="new_password" type="password" autocomplete="new-password" minlength="8" maxlength="256" required>
              </div>
              <div>
                <label class="field-label" for="profileConfirmPassword">${I18N.ui("profile_confirm_password")}</label>
                <input class="field" id="profileConfirmPassword" name="confirm_password" type="password" autocomplete="new-password" required>
              </div>
            </div>
            <div class="row">
              <button class="btn sm" type="submit">${I18N.ui("profile_update_password")}</button>
              <span class="profile-feedback" role="status"></span>
            </div>
          </form>
        </section>
        <section class="compact-card profile-danger">
          <div>
            <h2>${I18N.ui("profile_delete_account")}</h2>
            <p class="mut">${I18N.ui("profile_delete_description")}</p>
          </div>
          <button type="button" class="btn danger sm" id="profileOpenDelete">${I18N.ui("profile_delete_account")}</button>
        </section>
      </div>
    </div>
    <dialog class="result-dialog profile-delete-dialog" id="profileDeleteDialog" aria-labelledby="profileDeleteHeading">
      <h2 id="profileDeleteHeading">${I18N.ui("profile_delete_account")}</h2>
      <p class="mut">${I18N.ui("profile_delete_confirmation")}</p>
      <form id="profileDeleteForm">
        <label class="field-label" for="profileDeletePassword">${I18N.ui("profile_current_password")}</label>
        <input class="field" id="profileDeletePassword" name="current_password" type="password" autocomplete="current-password" required>
        <div class="err" id="profileDeleteError" role="alert" hidden></div>
        <div class="row profile-delete-actions">
          <button type="button" class="btn ghost sm" id="profileCancelDelete">${I18N.ui("cancel")}</button>
          <button type="submit" class="btn danger sm" id="profileConfirmDelete">${I18N.ui("profile_delete_account")}</button>
        </div>
      </form>
    </dialog>
  `;

  function syncIdentity() {
    const name = profile.display_name || profile.email.split("@")[0];
    const initials = name.split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0]).join("");
    $("#profileAvatar").textContent = initials || "?";
    $("#profileName").textContent = name;
    $("#profileAddress").textContent = profile.email;
  }

  syncIdentity();
  $("#profileSignOut").onclick = signOut;
  const deleteDialog = $("#profileDeleteDialog");
  const deleteForm = $("#profileDeleteForm");
  const deleteButton = $("#profileConfirmDelete");
  const cancelDelete = $("#profileCancelDelete");
  const deleteError = $("#profileDeleteError");
  $("#profileOpenDelete").onclick = () => deleteDialog.showModal();
  cancelDelete.onclick = () => deleteDialog.close();
  deleteDialog.oncancel = (event) => {
    if (deleteButton.disabled) event.preventDefault();
  };
  deleteDialog.onclose = () => {
    deleteForm.reset();
    deleteError.hidden = true;
    deleteError.textContent = "";
  };
  deleteForm.onsubmit = async (event) => {
    event.preventDefault();
    if (deleteButton.disabled) return;
    deleteButton.disabled = cancelDelete.disabled = true;
    deleteError.hidden = true;
    try {
      await api("/profile", {
        method: "DELETE",
        body: { current_password: deleteForm.elements.current_password.value },
      });
      deleteDialog.close();
      finishSignOut();
      toast(I18N.ui("profile_deleted"));
    } catch (error) {
      deleteError.textContent = I18N.error(error);
      deleteError.hidden = false;
    } finally {
      deleteButton.disabled = cancelDelete.disabled = false;
    }
  };
  const language = $("#profileLanguage");
  language.onchange = () => I18N.setLang(language.value);
  I18N.onChange(language, () => { language.value = I18N.lang(); });

  const forms = [...app.querySelectorAll("form.profile-form")];
  for (const form of forms) {
    form.onsubmit = async (event) => {
      event.preventDefault();
      const fields = Object.fromEntries(new FormData(form));
      const { confirm_password, ...body } = fields;
      const feedback = $(".profile-feedback", form);
      feedback.classList.remove("err");
      feedback.textContent = "";
      if (confirm_password !== undefined && body.new_password !== confirm_password) {
        feedback.classList.add("err");
        feedback.textContent = I18N.ui("profile_password_mismatch");
        form.elements.confirm_password.focus();
        return;
      }

      for (const item of forms) $('button[type="submit"]', item).disabled = true;
      try {
        const { token, ...updated } = await api("/profile", { method: "PATCH", body });
        if (ME?.id !== updated.id) return;
        if (token) setToken(token);
        ME.email = updated.email;
        ME.display_name = updated.display_name;
        if (location.hash !== "#/profile" || !form.isConnected) return;
        Object.assign(profile, updated);
        const sidebarName = $(".sidebar-name", sidebar);
        sidebarName.title = sidebarName.textContent = profile.display_name || profile.email.split("@")[0];
        syncIdentity();
        if (form.elements.display_name) form.elements.display_name.defaultValue = profile.display_name;
        if (form.elements.email) form.elements.email.defaultValue = profile.email;
        form.reset();
        feedback.textContent = I18N.ui("profile_saved");
      } catch (error) {
        feedback.classList.add("err");
        feedback.textContent = I18N.error(error);
      } finally {
        for (const item of forms) $('button[type="submit"]', item).disabled = false;
      }
    };
  }
}

async function viewSettings(freshToken = null) {
  renderShell("settings", I18N.ui("settings_mcp_cookies"));
  const [mcp, cookies, ai] = await Promise.all([
    api("/settings/mcp"),
    api("/settings/cookies"),
    api("/settings/ai"),
  ]);
  renderMaintBanner();
  const mcpUrl = `${location.origin}/mcp`;
  const sampleConfig = JSON.stringify(
    {
      mcpServers: {
        cutso: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${freshToken?.token || I18N.ui("mcp_token_example_placeholder")}`,
          },
        },
      },
    },
    null,
    2
  );

  const showCookieBox = !cookies.configured || COOKIE_EDITOR_OPEN;
  const ytSummaryHtml = !cookies.configured
    ? `<span class="status-text warn">${I18N.ui("not_configured")}</span> ${I18N.ui("paste_below_or_upload_cookies_txt_fallback_if_the_server")}`
    : cookies.source === "pot"
      ? `<span class="status-text ok">${I18N.ui("active")}</span> · <strong>${I18N.ui("automatic_server_po_token")}</strong> <span class="mut">${I18N.ui("personal_cookies_optional_as_fallback")}</span>`
      : cookies.source === "pot+web"
        ? `<span class="status-text ok">${I18N.ui("active")}</span> · <strong>${I18N.ui("automatic_po_token_personal_fallback")}</strong> · ${I18N.ui("youtube_cookie_summary", { count: cookies.cookie_count, domains: (cookies.domains || []).join(", ") })}${cookies.updated_at ? ` · ${fmtDate(cookies.updated_at)}` : ""}`
        : cookies.source === "server"
          ? `<span class="status-text ok">${I18N.ui("active")}</span> · <strong>${I18N.ui("default_server_cookies")}</strong> <span class="mut">${I18N.ui("personal_cookies_optional_as_fallback")}</span>`
          : cookies.source === "env"
            ? `<span class="status-text ok">${I18N.ui("active")}</span> · <strong>${I18N.ui("server_cookies")}</strong> · <span class="mono">.env</span>`
            : `<span class="status-text ok">${I18N.ui("active")}</span> · ${I18N.ui("youtube_cookie_summary", { count: cookies.cookie_count, domains: (cookies.domains || []).join(", ") })}${cookies.updated_at ? ` · ${fmtDate(cookies.updated_at)}` : ""}`;
  const aiProviders = Array.isArray(ai.providers) ? ai.providers : [];
  const activeProv = aiProviders.find((p) => p.id === ai.provider) || aiProviders[0] || {
    id: "gemini",
    name: "Google Gemini",
    default_model: "gemini-2.5-flash",
    models: ["gemini-2.5-flash"],
    needs_base_url: false,
  };
  const aiSummaryHtml = !ai.configured
    ? `<span class="status-text warn">${I18N.ui("not_configured")}</span> ${I18N.ui("configure_gemini_openai_claude_openrouter_or_compatible_api")}`
    : ai.source === "server"
      ? `<span class="status-text ok">${I18N.ui("active")}</span> · <strong>${I18N.ui("default_server_ai")}</strong>${ai.model ? ` <span class="mut">(${esc(ai.provider_name)} · <span class="mono">${esc(ai.model)}</span>)</span>` : ""}`
      : `<span class="status-text ok">${I18N.ui("active")}</span> · <strong>${esc(ai.provider_name)}</strong>${ai.model ? ` · <span class="mono">${esc(ai.model)}</span>` : ""}${ai.api_key_hint ? ` · <span class="mono">${esc(ai.api_key_hint)}</span>` : ""}`;

  app.innerHTML = `
    <div class="settings-columns">
      <div class="settings-column">
        <div class="compact-card">
          <div class="cookie-row">
            <div>
              <div style="font-weight:700;font-size:15px">${I18N.ui("youtube_access")}</div>
              <div class="mut" style="margin-top:2px">${ytSummaryHtml}</div>
            </div>
            <div class="row" style="gap:8px">
              ${
                cookies.configured && !COOKIE_EDITOR_OPEN
                  ? `<button class="btn ghost sm" type="button" id="editCookiesBtn">${cookies.source === "pot" || cookies.source === "server" || cookies.source === "env" ? I18N.ui("use_my_cookies_fallback") : I18N.ui("change")}</button>`
                  : ""
              }
              ${
                cookies.user_configured
                  ? `<button class="btn danger sm" type="button" id="delCookies">${I18N.ui("remove")}</button>`
                  : ""
              }
            </div>
          </div>
          ${
            showCookieBox
              ? `<div style="margin-top:12px">
                   ${
                     cookies.pot_active
                       ? `<div class="mut" style="font-size:12px;margin-bottom:8px">${I18N.ui("the_server_already_generates_po_tokens_automatically_only_add_your")}</div>`
                       : ""
                   }
                   <textarea class="field mono" id="cookieText" rows="2" placeholder="${I18N.ui("paste_cookies_txt_or_cookie_header_here_auto_saves_on")}"></textarea>
                   <div class="row" style="margin-top:8px">
                     <button class="btn sm" type="button" id="saveCookies">${I18N.ui("save_cookies")}</button>
                     <label class="btn ghost sm" style="margin:0;cursor:pointer">
                       ${I18N.ui("upload_txt")}
                       <input type="file" id="cookieFile" accept=".txt" hidden>
                     </label>
                     ${cookies.configured ? `<button class="btn ghost sm" type="button" id="cancelCookies">${I18N.ui("cancel")}</button>` : ""}
                   </div>
                 </div>`
              : ""
          }
        </div>

        <div class="compact-card">
          <div class="cookie-row">
            <div>
              <div style="font-weight:700;font-size:15px">${I18N.ui("ai_for_clip_selection")}</div>
              <div class="mut" style="margin-top:2px">${aiSummaryHtml}</div>
            </div>
            <div class="row" style="gap:8px">
              ${ai.configured && ai.source !== "server" ? `<button class="btn ghost sm" type="button" id="testAiQuick">${I18N.ui("test")}</button>` : ""}
              <button class="btn ghost sm" type="button" id="editAiBtn">${ai.source === "web" ? I18N.ui("change") : I18N.ui("use_my_key")}</button>
              ${
                ai.configured && ai.source === "web"
                  ? `<button class="btn danger sm" type="button" id="delAiBtn">${I18N.ui("remove")}</button>`
                  : ""
              }
            </div>
          </div>

        </div>
      </div>
      <div class="settings-column">
        <div class="compact-card">
          <div class="section-bar" style="margin-bottom:10px">
            <div>
              <h2 style="margin:0;font-size:15px">${I18N.ui("mcp_server_model_context_protocol")}</h2>
              <div class="mut" style="font-size:12px">${I18N.ui("use_the_url_below_with_oauth_auto_detect_in_claude")}</div>
            </div>
            <button class="btn ghost sm" id="refreshMcp">${I18N.ui("refresh")}</button>
          </div>

          <div class="settings-mcp-stack">
            <div>
              <label class="field-label" for="settingsMcpUrl">${I18N.ui("mcp_endpoint_oauth_2_1")}</label>
              <div class="row settings-mcp-input">
                <input class="field mono" id="settingsMcpUrl" readonly value="${esc(mcpUrl)}">
                <button class="btn ghost sm" id="copyUrl">${I18N.ui("copy_url")}</button>
              </div>
            </div>
            <div>
              <label class="field-label" for="tokLabel">${I18N.ui("generate_bearer_token")}</label>
              <div class="row settings-mcp-input">
                <input class="field" id="tokLabel" placeholder="${I18N.ui("e_g_claude_desktop_cursor")}">
                <button class="btn sm" id="newTok">${I18N.ui("generate")}</button>
              </div>
            </div>
          </div>

          ${
            freshToken
              ? `<div style="margin-top:10px;padding:10px 12px;border:1px solid var(--acc);border-radius:10px;background:var(--acc-soft)">
                   <div style="font-weight:600;margin-bottom:6px;font-size:13px">${I18N.ui("mcp_token_created_copy", { label: freshToken.label })}</div>
                   <div class="row settings-mcp-input">
                     <input class="field mono" readonly value="${esc(freshToken.token)}">
                     <button class="btn sm" id="copyNewTok">${I18N.ui("copy_token")}</button>
                   </div>
                 </div>`
              : ""
          }

          <div class="settings-mcp-stack">
            <div>
              <h3 class="settings-mcp-subtitle">${I18N.ui("active_tokens_count", { count: mcp.tokens.length })}</h3>
              ${
                mcp.tokens.length
                  ? mcp.tokens
                      .map(
                        (t) => `
                    <div class="list-item" style="padding:7px 0">
                      <div>
                        <strong>${esc(t.label)}</strong> <span class="mono mut">${esc(t.prefix)}</span>
                        <div class="mut" style="font-size:12px">${I18N.ui("mcp_token_last_used", { date: fmtDate(t.last_used_at) })}</div>
                      </div>
                      <button class="btn danger sm" data-rev="${t.id}">${I18N.ui("revoke")}</button>
                    </div>`
                      )
                      .join("")
                  : `<div class="mut" style="font-size:12.5px">${I18N.ui("no_mcp_token_created_yet")}</div>`
              }
            </div>
            <div>
              <h3 class="settings-mcp-subtitle">${I18N.ui("connected_clients_count", { count: mcp.sessions.length })}</h3>
              ${
                mcp.sessions.length
                  ? mcp.sessions
                      .map(
                        (s) => `
                    <div class="list-item" style="padding:7px 0">
                      <div>
                        <strong>${esc(s.client_name)}</strong>
                        ${s.token_label && s.token_label !== s.client_name ? `<span class="mut" style="font-size:11.5px;margin-left:6px" data-no-i18n>${esc(s.token_label)}</span>` : ""}
                        <div class="mut" style="font-size:12px"><code class="mono">${esc(s.last_tool || "—")}</code> · ${fmtDate(s.last_seen)}</div>
                      </div>
                      <button class="btn danger sm" data-disc="${s.id}">${I18N.ui("disconnect")}</button>
                    </div>`
                      )
                      .join("")
                  : `<div class="mut" style="font-size:12.5px">${I18N.ui("no_active_mcp_session_right_now")}</div>`
              }
            </div>
          </div>

          <details style="margin-top:12px;padding-top:10px;border-top:1px solid var(--line)">
            <summary style="cursor:pointer;font-weight:600;font-size:13px">${I18N.ui("json_config_and_mcp_tools_24")}</summary>
            <div style="margin-top:10px">
              <div class="row" style="justify-content:space-between;margin-bottom:6px">
                <span class="mut">${I18N.ui("client_json_mcp_apps_mcp_tasks_long_poll")}</span>
                <button class="btn ghost sm" id="copyJson">${I18N.ui("copy_json")}</button>
              </div>
              <pre class="code-box" id="mcpJson">${esc(sampleConfig)}</pre>
              <div class="mut" style="margin-top:8px;line-height:1.7;font-size:12px">
                <code class="mono">list_drafts</code>, <code class="mono">list_videos</code>, <code class="mono">delete_video</code>, <code class="mono">get_video_config_and_transcript</code>, <code class="mono">add_video_url</code>, <code class="mono">save_ai_clips</code>, <code class="mono">generate_clips_with_ai</code>, <code class="mono">transcribe_video</code>, <code class="mono">skip_transcription</code>, <code class="mono">update_transcript</code>, <code class="mono">list_clips</code>, <code class="mono">update_clip</code>, <code class="mono">delete_clip</code>, <code class="mono">render_clip</code>, <code class="mono">get_job_status</code>, <code class="mono">wait_for_video</code>, <code class="mono">wait_for_job</code>, <code class="mono">get_render_status</code>, <code class="mono">list_renders</code>, <code class="mono">delete_render</code>, <code class="mono">list_accounts</code>, <code class="mono">schedule_post</code>, <code class="mono">list_posts</code>, <code class="mono">delete_post</code>.
              </div>
            </div>
          </details>
        </div>
      </div>
    </div>
    <dialog class="ai-config-dialog" id="settingsAiDialog" aria-labelledby="settingsAiHeading">
      <h2 id="settingsAiHeading">${ai.source === "web" ? I18N.ui("ai_for_clip_selection") : I18N.ui("use_my_key")}</h2>
      <form id="settingsAiForm">
        <div class="settings-split" style="margin-top:0">
          <div>
            <label class="field-label" style="margin-top:0" for="aiProvider">${I18N.ui("provider")}</label>
            <select class="field" id="aiProvider">
              ${aiProviders
                .map(
                  (p) => `<option value="${esc(p.id)}" ${p.id === activeProv.id ? "selected" : ""}>${esc(PROVIDER_COPY[p.id]?.name ?? p.name)}</option>`
                )
                .join("")}
            </select>
          </div>
          <div>
            <label class="field-label" style="margin-top:0" for="aiModel">${I18N.ui("model")}</label>
            <input class="field mono" id="aiModel" list="aiModelList" value="${esc(ai.model || activeProv.default_model)}" placeholder="${esc(activeProv.default_model)}">
            <datalist id="aiModelList">
              ${(activeProv.models || []).map((m) => `<option value="${esc(m)}">`).join("")}
            </datalist>
          </div>
        </div>
        <div id="aiBaseWrap" style="margin-top:10px;${activeProv.needs_base_url ? "" : "display:none"}">
          <label class="field-label" style="margin-top:0" for="aiBaseUrl">${I18N.ui("api_base_url_openai_compatible")}</label>
          <input class="field mono" id="aiBaseUrl" value="${esc(ai.base_url || "")}" placeholder="${esc(activeProv.base_url_placeholder || "https://api.groq.com/openai/v1")}">
        </div>
        <div style="margin-top:10px">
          <label class="field-label" style="margin-top:0" for="aiKey">${I18N.ui("api_key")}</label>
          <input class="field mono secret-input" id="aiKey" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" placeholder="${ai.source === "web" ? I18N.ui("leave_blank_to_keep_the_current_key") : I18N.ui("paste_your_api_key_here")}">
        </div>
        <div class="row" style="margin-top:10px">
          <button class="btn sm" type="button" id="saveAiBtn">${I18N.ui("save_ai")}</button>
          <button class="btn ghost sm" type="button" id="testAiBtn">${I18N.ui("test")}</button>
          <button class="btn ghost sm" type="button" id="cancelAiBtn">${I18N.ui("cancel")}</button>
        </div>
      </form>
    </dialog>
  `;

  $("#copyUrl").onclick = () => copyText(mcpUrl, I18N.ui("mcp_url_copied"));
  $("#copyJson").onclick = () => copyText(I18N.resolve(sampleConfig), I18N.ui("json_copied"));
  $("#refreshMcp").onclick = () => viewSettings(freshToken);
  if ($("#copyNewTok")) {
    $("#copyNewTok").onclick = () => copyText(freshToken.token, I18N.ui("mcp_token_copied"));
  }

  $("#newTok").onclick = async () => {
    try {
      const created = await api("/settings/mcp/tokens", {
        method: "POST",
        body: { label: $("#tokLabel").value || "Cliente MCP" },
      });
      toast(I18N.ui("mcp_token_created"));
      viewSettings(created);
    } catch (e) {
      toast(I18N.error(e));
    }
  };

  app.querySelectorAll("[data-rev]").forEach((b) => {
    b.onclick = async () => {
      await api("/settings/mcp/tokens/" + b.dataset.rev, { method: "DELETE" });
      toast(I18N.ui("token_revoked"));
      viewSettings();
    };
  });

  app.querySelectorAll("[data-disc]").forEach((b) => {
    b.onclick = async () => {
      await api("/settings/mcp/sessions/" + b.dataset.disc, { method: "DELETE" });
      toast(I18N.ui("mcp_session_disconnected"));
      viewSettings();
    };
  });

  // --- AI Settings handlers ---
  const aiDialog = $("#settingsAiDialog");
  const aiForm = $("#settingsAiForm");
  $("#editAiBtn").onclick = () => aiDialog.showModal();
  $("#cancelAiBtn").onclick = () => aiDialog.close();
  aiForm.onsubmit = (event) => event.preventDefault();
  aiDialog.onclose = () => {
    aiForm.reset();
    $("#aiBaseWrap", aiForm).style.display = activeProv.needs_base_url ? "" : "none";
    $("#aiModel", aiForm).placeholder = activeProv.default_model;
    $("#aiModelList", aiForm).innerHTML = (activeProv.models || []).map((model) => `<option value="${esc(model)}">`).join("");
  };
  if ($("#delAiBtn")) {
    $("#delAiBtn").onclick = async () => {
      await api("/settings/ai", { method: "DELETE" });
      await refreshConfig();
      toast(I18N.ui("ai_configuration_removed"));
      viewSettings();
    };
  }
  if ($("#testAiQuick")) {
    $("#testAiQuick").onclick = async () => {
      const btn = $("#testAiQuick");
      btn.disabled = true;
      btn.textContent = I18N.ui("testing");
      try {
        const res = await api("/settings/ai/test", { method: "POST", body: {} });
        toast(I18N.ui("api_test_success", { model: res.model, latency: res.latency_ms }));
      } catch (e) {
        toast(I18N.error(e));
      } finally {
        btn.disabled = false;
        btn.textContent = I18N.ui("test");
      }
    };
  }
  if ($("#aiProvider")) {
    $("#aiProvider").onchange = () => {
      const pid = $("#aiProvider").value;
      const p = aiProviders.find((x) => x.id === pid);
      if (!p) return;
      $("#aiModel").value = p.default_model;
      $("#aiModel").placeholder = p.default_model;
      $("#aiModelList").innerHTML = (p.models || []).map((m) => `<option value="${esc(m)}">`).join("");
      $("#aiBaseWrap").style.display = p.needs_base_url ? "" : "none";
    };
  }
  if ($("#saveAiBtn")) {
    $("#saveAiBtn").onclick = async () => {
      const btn = $("#saveAiBtn");
      btn.disabled = true;
      try {
        await api("/settings/ai", {
          method: "PUT",
          body: {
            provider: $("#aiProvider").value,
            model: $("#aiModel").value,
            base_url: $("#aiBaseUrl")?.value || "",
            api_key: $("#aiKey").value,
          },
        });
        await refreshConfig();
        toast(I18N.ui("ai_configured_on_server"));
        viewSettings(freshToken);
      } catch (e) {
        toast(I18N.error(e));
        btn.disabled = false;
      }
    };
  }
  if ($("#testAiBtn")) {
    $("#testAiBtn").onclick = async () => {
      const btn = $("#testAiBtn");
      btn.disabled = true;
      btn.textContent = I18N.ui("testing");
      try {
        const res = await api("/settings/ai/test", {
          method: "POST",
          body: {
            provider: $("#aiProvider").value,
            model: $("#aiModel").value,
            base_url: $("#aiBaseUrl")?.value || "",
            api_key: $("#aiKey").value,
          },
        });
        toast(I18N.ui("api_test_success", { model: res.model, latency: res.latency_ms }));
      } catch (e) {
        toast(I18N.error(e));
      } finally {
        btn.disabled = false;
        btn.textContent = I18N.ui("test");
      }
    };
  }

  async function saveCookiesRaw(raw) {
    const clean = String(raw || "").trim();
    if (!clean) {
      toast(I18N.ui("paste_or_load_cookies_txt_content"));
      return;
    }
    try {
      await api("/settings/cookies", { method: "PUT", body: { cookies: clean } });
      COOKIE_EDITOR_OPEN = false;
      await refreshConfig();
      toast(I18N.ui("cookies_updated_on_server"));
      viewSettings();
    } catch (e) {
      toast(I18N.error(e));
    }
  }

  if ($("#editCookiesBtn")) {
    $("#editCookiesBtn").onclick = () => {
      COOKIE_EDITOR_OPEN = true;
      viewSettings(freshToken);
    };
  }
  if ($("#cancelCookies")) {
    $("#cancelCookies").onclick = () => {
      COOKIE_EDITOR_OPEN = false;
      viewSettings(freshToken);
    };
  }

  if ($("#cookieFile")) {
    $("#cookieFile").onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      await saveCookiesRaw(await f.text());
    };
  }

  if ($("#cookieText")) {
    $("#cookieText").onpaste = () => {
      setTimeout(() => {
        const val = $("#cookieText")?.value?.trim();
        if (val && val.length >= 12) {
          void saveCookiesRaw(val);
        }
      }, 30);
    };
  }

  if ($("#saveCookies")) {
    $("#saveCookies").onclick = () => saveCookiesRaw($("#cookieText").value);
  }

  if ($("#delCookies")) {
    $("#delCookies").onclick = async () => {
      await api("/settings/cookies", { method: "DELETE" });
      COOKIE_EDITOR_OPEN = false;
      await refreshConfig();
      toast(I18N.ui("cookies_removed"));
      viewSettings();
    };
  }
}

// ---------- administração (somente admin) ----------
let adminViewRequest = 0;
let renderedAdminView = 0;

async function viewAdmin() {
  if (!isAdmin()) {
    return viewError(403, I18N.ui("restricted_access"), I18N.ui("this_area_is_restricted_to_site_administrators"));
  }
  renderShell("admin", I18N.ui("administration"));
  const request = ++adminViewRequest;
  const data = await api("/admin/overview");
  if (request !== adminViewRequest || location.hash !== "#/admin") return;
  renderedAdminView = request;
  const refreshAdmin = () => {
    if (request === renderedAdminView && location.hash === "#/admin") return viewAdmin();
  };
  if (data.system) SYS_STATUS = data.system;
  renderMaintBanner();

  const reg = data.registration || { open: true, env_locked: false };
  const whisper = data.whisper || {};
  const pot = data.pot || {};
  const serverCookies = data.server_cookies || { configured: false, source: "none", cookie_count: 0, domains: [], updated_at: null };
  const conc = data.concurrency || {
    download_concurrency: 2,
    transcribe_concurrency: 1,
    render_concurrency: 2,
    queues: {
      download: { active: 0, waiting: 0 },
      transcribe: { active: 0, waiting: 0 },
      render: { active: 0, waiting: 0 },
    },
  };
  const qStats = conc.queues || {};
  const defaultAi = data.default_ai || {
    configured: false,
    source: "none",
    provider: "gemini",
    provider_name: "Google Gemini",
    model: "gemini-2.5-flash",
    base_url: null,
    api_key_hint: null,
    providers: [],
  };
  const admProviders = Array.isArray(defaultAi.providers) ? defaultAi.providers : [];
  const activeAdmProv = admProviders.find((p) => p.id === defaultAi.provider) || admProviders[0] || {
    id: "gemini",
    name: "Google Gemini",
    default_model: "gemini-2.5-flash",
    models: ["gemini-2.5-flash"],
    needs_base_url: false,
  };
  const adminAiSummary = !defaultAi.configured
    ? `<span class="status-text warn">${I18N.ui("not_configured")}</span> ${I18N.ui("set_default_provider_model_and_key_for_all_users")}`
    : defaultAi.source === "env"
      ? `<span class="status-text ok">${I18N.ui("active_via_env")}</span> · <strong>${esc(defaultAi.provider_name)}</strong>${defaultAi.model ? ` · <span class="mono">${esc(defaultAi.model)}</span>` : ""}${defaultAi.api_key_hint ? ` · <span class="mono">${esc(defaultAi.api_key_hint)}</span>` : ""}`
      : `<span class="status-text ok">${I18N.ui("active_in_panel")}</span> · <strong>${esc(defaultAi.provider_name)}</strong>${defaultAi.model ? ` · <span class="mono">${esc(defaultAi.model)}</span>` : ""}${defaultAi.api_key_hint ? ` · <span class="mono">${esc(defaultAi.api_key_hint)}</span>` : ""}`;

  const showAdminCookieBox = !serverCookies.configured || ADMIN_COOKIE_EDITOR_OPEN;
  const adminCookieSummary = !serverCookies.configured
    ? `<span class="status-text warn">${I18N.ui("not_configured")}</span> ${I18N.ui("set_a_global_cookies_txt_for_all_users")}`
    : serverCookies.source === "env"
      ? `<span class="status-text ok">${I18N.ui("active")}</span> · <strong>${I18N.ui("server_cookies")}</strong> · <span class="mono">.env</span>`
      : `<span class="status-text ok">${I18N.ui("active")}</span> · ${I18N.ui("youtube_cookie_summary", { count: serverCookies.cookie_count, domains: (serverCookies.domains || []).join(", ") })}${serverCookies.updated_at ? ` · ${fmtDate(serverCookies.updated_at)}` : ""}`;

  app.innerHTML = `
    <div class="admin-layout">
      <div class="admin-status-strip">
        <div class="admin-status-chip ${whisper.available ? "ok" : "warn"}"><span class="mut">${I18N.ui("admin_transcription_label")}</span> <strong>${whisper.available ? I18N.ui("local_whisper_model", { model: whisper.model || "small" }) : I18N.ui("faster_whisper_unavailable")}</strong></div>
        <div class="admin-status-chip row ${pot.available ? "ok" : "warn"}">
          <span><span class="mut">${I18N.ui("po_token_bgutil")}</span> <strong>${
            !pot.configured
              ? I18N.ui("not_set")
              : pot.available
                ? (pot.latency_ms !== undefined ? I18N.ui("po_token_active_latency", { latency: pot.latency_ms }) : I18N.ui("active"))
                : (pot.error ? I18N.ui("po_token_unavailable_detail", { detail: I18N.message(pot.error) }) : I18N.ui("unavailable"))
          }</strong></span>
          ${pot.configured ? `<button class="btn ghost sm" type="button" id="testPotBtn">${I18N.ui("test")}</button>` : ""}
        </div>
        <div class="admin-status-chip ${defaultAi.configured ? "ok" : "warn"}"><span class="mut">${I18N.ui("default_server_ai")}</span> <strong>${defaultAi.configured ? esc(defaultAi.provider_name) : I18N.ui("not_configured")}</strong></div>
        <div class="admin-status-chip ${serverCookies.configured ? "ok" : "warn"}"><span class="mut">${I18N.ui("admin_cookies")}</span> <strong>${serverCookies.configured ? I18N.ui("admin_cookies_configured") : I18N.ui("not_set")}</strong></div>
      </div>
      <div class="settings-columns">
        <div class="settings-column">
          <div class="compact-card" id="maintCard">
            ${renderMaintCardHtml(SYS_STATUS)}
          </div>

          <div class="compact-card">
            <div class="cookie-row" style="margin-bottom:12px">
              <div>
                <div style="font-weight:700;font-size:15px">${I18N.ui("concurrent_processing_queues")}</div>
                <div class="mut" style="margin-top:2px">${I18N.ui("set_how_many_downloads_transcriptions_whisper_and_renders_run_at")}</div>
              </div>
              <div class="row" style="gap:8px;flex-wrap:wrap">
                <button class="btn ghost sm" id="openAdminQueue" type="button">${I18N.ui("admin_queue_manage")}</button>
                <button class="btn sm" type="button" id="saveConcurrencyBtn">${I18N.ui("save_limits")}</button>
              </div>
            </div>
            <div class="conc-grid">
              <div class="conc-box">
                <label class="field-label" style="margin-top:0" for="admDlConc">${I18N.ui("concurrent_downloads")}</label>
                <input class="field num" id="admDlConc" type="number" min="1" max="16" value="${esc(conc.download_concurrency)}">
                <div class="mut" style="font-size:12px;margin-top:6px"><span>${I18N.ui("admin_queue_active")}</span> <span class="num">${qStats.download?.active ?? 0}</span> <span aria-hidden="true">·</span> <span>${I18N.ui("admin_queue_waiting")}</span> <span class="num">${qStats.download?.waiting ?? 0}</span></div>
              </div>
              <div class="conc-box">
                <label class="field-label" style="margin-top:0" for="admTrConc">${I18N.ui("concurrent_transcriptions_whisper")}</label>
                <input class="field num" id="admTrConc" type="number" min="1" max="16" value="${esc(conc.transcribe_concurrency)}">
                <div class="mut" style="font-size:12px;margin-top:6px"><span>${I18N.ui("admin_queue_active")}</span> <span class="num">${qStats.transcribe?.active ?? 0}</span> <span aria-hidden="true">·</span> <span>${I18N.ui("admin_queue_waiting")}</span> <span class="num">${qStats.transcribe?.waiting ?? 0}</span></div>
              </div>
              <div class="conc-box">
                <label class="field-label" style="margin-top:0" for="admRnConc">${I18N.ui("concurrent_renders")}</label>
                <input class="field num" id="admRnConc" type="number" min="1" max="16" value="${esc(conc.render_concurrency)}">
                <div class="mut" style="font-size:12px;margin-top:6px"><span>${I18N.ui("admin_queue_active")}</span> <span class="num">${qStats.render?.active ?? 0}</span> <span aria-hidden="true">·</span> <span>${I18N.ui("admin_queue_waiting")}</span> <span class="num">${qStats.render?.waiting ?? 0}</span></div>
              </div>
            </div>
          </div>

          <form class="compact-card" id="smartFramingEngineForm">
            <div class="cookie-row">
              <div>
                <h2 style="margin:0;font-size:15px">${I18N.ui("smart_framing_engine")}</h2>
                <div class="mut">${I18N.ui("smart_framing_engine_description")}</div>
              </div>
              <div class="row">
                <select class="field" name="engine" aria-label="${I18N.ui("smart_framing_engine")}" style="width:auto">
                  ${Object.entries({ builtin: I18N.ui("smart_framing_builtin"), "autocrop-vertical": "Autocrop-vertical", pyautoflip: "PyAutoFlip" }).map(([engine, label]) =>
                    `<option value="${engine}" ${(data.smart_framing_engine || "builtin") === engine ? "selected" : ""}>${label}</option>`
                  ).join("")}
                </select>
                <button class="btn sm" type="submit">${I18N.ui("save")}</button>
              </div>
            </div>
          </form>

          <div class="compact-card">
            <div class="cookie-row">
              <div>
                <div style="font-weight:700;font-size:15px">${I18N.ui("default_server_ai")}</div>
                <div class="mut" style="margin-top:2px">${adminAiSummary}</div>
              </div>
              <div class="row" style="gap:8px">
                ${defaultAi.configured ? `<button class="btn ghost sm" type="button" id="testAdminAiQuick">${I18N.ui("test")}</button>` : ""}
                <button class="btn ghost sm" type="button" id="editAdminAiBtn">${defaultAi.source === "env" ? I18N.ui("override_in_panel") : I18N.ui("change")}</button>
                ${
                  defaultAi.source === "server"
                    ? `<button class="btn danger sm" type="button" id="delAdminAiBtn">${I18N.ui("remove")}</button>`
                    : ""
                }
              </div>
            </div>

          </div>

        </div>
        <div class="settings-column">
          <div class="compact-card">
            <div class="cookie-row">
              <div>
                <div style="font-weight:700;font-size:15px">${I18N.ui("global_youtube_cookies")}</div>
                <div class="mut" style="margin-top:2px">${adminCookieSummary}</div>
              </div>
              <div class="row" style="gap:8px">
                ${
                  serverCookies.configured && !ADMIN_COOKIE_EDITOR_OPEN
                    ? `<button class="btn ghost sm" type="button" id="editAdminCookiesBtn">${serverCookies.source === "env" ? I18N.ui("override_in_panel") : I18N.ui("change")}</button>`
                    : ""
                }
                ${
                  serverCookies.source === "admin"
                    ? `<button class="btn danger sm" type="button" id="delAdminCookies">${I18N.ui("remove")}</button>`
                    : ""
                }
              </div>
            </div>
            ${
              showAdminCookieBox
                ? `<div style="margin-top:12px">
                     <div class="mut" style="font-size:12px;margin-bottom:8px">${I18N.ui("used_automatically_by_all_users_as_the_server_default_personal")}</div>
                     <textarea class="field mono" id="adminCookieText" rows="2" placeholder="${I18N.ui("paste_cookies_txt_or_cookie_header_here_auto_saves_on")}"></textarea>
                     <div class="row" style="margin-top:8px">
                       <button class="btn sm" type="button" id="saveAdminCookies">${I18N.ui("save_global_cookies")}</button>
                       <label class="btn ghost sm" style="margin:0;cursor:pointer">
                         ${I18N.ui("upload_txt")}
                         <input type="file" id="adminCookieFile" accept=".txt" hidden>
                       </label>
                       ${serverCookies.configured ? `<button class="btn ghost sm" type="button" id="cancelAdminCookies">${I18N.ui("cancel")}</button>` : ""}
                     </div>
                   </div>`
                : ""
            }
          </div>

          <div class="compact-card">
            <div class="cookie-row" style="margin-bottom:12px">
              <div>
                <div id="adminUsersHeading" style="font-weight:700;font-size:15px">${adminUsersCount(data.users_pagination.total)}</div>
                <div class="mut" style="margin-top:2px">
                  ${
                    reg.env_locked
                      ? `<span class="status-text warn">${I18N.ui("signups_locked_by_cutso_allow_registration_0")}</span>`
                      : reg.open
                        ? `<span class="status-text ok">${I18N.ui("signups_open")}</span> ${I18N.ui("signups_open_default_role")}`
                        : `<span class="status-text warn">${I18N.ui("signups_closed")}</span> ${I18N.ui("signups_closed_existing_users")}`
                  }
                </div>
              </div>
              <div class="row" style="gap:8px">
                ${
                  reg.env_locked
                    ? `<button class="btn ghost sm" type="button" disabled>${I18N.ui("locked_by_environment")}</button>`
                    : `<button class="admin-switch" type="button" id="toggleRegBtn" role="switch" aria-checked="${reg.open}" aria-label="${I18N.ui("signups_open")}"></button>`
                }
              </div>
            </div>

            <button class="btn ghost sm" type="button" id="openAdminUsers">${I18N.ui("admin_manage_users")}</button>
          </div>
        </div>
      </div>
    </div>
    <dialog class="ai-config-dialog admin-list-dialog" id="adminQueueDialog" aria-labelledby="adminQueueTitle">
      <div class="cookie-row">
        <h2 id="adminQueueTitle">${I18N.ui("admin_queue_manage")}</h2>
        <form method="dialog"><button class="btn ghost sm" type="submit">${I18N.ui("close")}</button></form>
      </div>
      <form class="admin-list-filters" id="adminQueueFilters">
        <input class="field" type="search" name="search" maxlength="254" placeholder="${I18N.ui("admin_queue_search_hint")}" aria-label="${I18N.ui("admin_queue_search_hint")}" autofocus>
        <select class="field" name="stage" aria-label="${I18N.ui("admin_queue_stage")}">
          <option value="">${I18N.ui("admin_queue_all_stages")}</option>
          <option value="download">${I18N.ui("admin_queue_download")}</option>
          <option value="transcribe">${I18N.ui("transcription")}</option>
          <option value="render">${I18N.ui("admin_queue_render")}</option>
        </select>
        <select class="field" name="status" aria-label="${I18N.ui("admin_queue_status")}">
          <option value="">${I18N.ui("admin_queue_all_statuses")}</option>
          <option value="queued">${I18N.ui("queued")}</option>
          <option value="processing">${I18N.ui("processing")}</option>
        </select>
        <button class="btn sm" type="submit">${I18N.ui("admin_users_search")}</button>
        <button class="btn ghost sm" type="button" id="refreshAdminQueue">${I18N.ui("refresh")}</button>
      </form>
      <p class="mut admin-queue-message" id="adminQueueMessage" role="status" hidden></p>
      <div id="adminQueueResults"></div>
      <div id="adminQueuePagination" class="row" hidden></div>
    </dialog>
    <dialog class="ai-config-dialog admin-list-dialog" id="adminUsersDialog" aria-labelledby="adminUsersDialogTitle">
      <div class="cookie-row">
        <h2 id="adminUsersDialogTitle">${I18N.ui("admin_manage_users")}</h2>
        <form method="dialog"><button class="btn ghost sm" type="submit">${I18N.ui("close")}</button></form>
      </div>
      <form id="adminUsersFilters" class="admin-list-filters">
        <input class="field" name="search" type="search" maxlength="254" placeholder="${I18N.ui("admin_users_search_email")}" aria-label="${I18N.ui("admin_users_search_email")}" autofocus>
        <select class="field" name="role" aria-label="${I18N.ui("account_role")}">
          <option value="">${I18N.ui("all")}</option>
          ${["user", "paid", "admin"].map((role) => `<option value="${role}">${I18N.ui(role)}</option>`).join("")}
        </select>
        <button class="btn sm" type="submit">${I18N.ui("admin_users_search")}</button>
      </form>
      <div id="adminUsersResults"></div>
      <div id="adminUsersPagination" class="row" hidden></div>
    </dialog>
    <dialog class="ai-config-dialog" id="adminAiDialog" aria-labelledby="adminAiHeading">
      <h2 id="adminAiHeading">${I18N.ui("default_server_ai")}</h2>
      <form id="adminAiForm">
        <div class="mut" style="font-size:12px;margin-bottom:8px">${I18N.ui("used_automatically_for_all_users_who_have_not_configured_a")}</div>
          <div class="settings-split" style="margin-top:0">
            <div>
              <label class="field-label" style="margin-top:0" for="admAiProvider">${I18N.ui("default_provider")}</label>
              <select class="field" id="admAiProvider">
                ${admProviders
                  .map(
                    (p) => `<option value="${esc(p.id)}" ${p.id === activeAdmProv.id ? "selected" : ""}>${esc(PROVIDER_COPY[p.id]?.name ?? p.name)}</option>`
                  )
                  .join("")}
              </select>
            </div>
            <div>
              <label class="field-label" style="margin-top:0" for="admAiModel">${I18N.ui("default_model")}</label>
              <input class="field mono" id="admAiModel" list="admAiModelList" value="${esc(defaultAi.model || activeAdmProv.default_model)}" placeholder="${esc(activeAdmProv.default_model)}">
              <datalist id="admAiModelList">
                ${(activeAdmProv.models || []).map((m) => `<option value="${esc(m)}">`).join("")}
              </datalist>
            </div>
          </div>
          <div id="admAiBaseWrap" style="margin-top:10px;${activeAdmProv.needs_base_url ? "" : "display:none"}">
            <label class="field-label" style="margin-top:0" for="admAiBaseUrl">${I18N.ui("api_base_url_openai_compatible")}</label>
            <input class="field mono" id="admAiBaseUrl" value="${esc(defaultAi.base_url || "")}" placeholder="${esc(activeAdmProv.base_url_placeholder || "https://api.groq.com/openai/v1")}">
          </div>
          <div style="margin-top:10px">
            <label class="field-label" style="margin-top:0" for="admAiKey">${I18N.ui("default_api_key")}</label>
            <input class="field mono secret-input" id="admAiKey" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" placeholder="${defaultAi.source === "server" ? I18N.ui("leave_blank_to_keep_the_panel_saved_key") : I18N.ui("paste_the_server_default_api_key")}">
          </div>
          <div class="row" style="margin-top:10px">
            <button class="btn sm" type="button" id="saveAdmAiBtn">${I18N.ui("save_default_ai")}</button>
            <button class="btn ghost sm" type="button" id="testAdmAiBtn">${I18N.ui("test")}</button>
            <button class="btn ghost sm" type="button" id="cancelAdmAiBtn">${I18N.ui("cancel")}</button>
          </div>
      </form>
    </dialog>
  `;

  wireMaintCard();

  const framingForm = $("#smartFramingEngineForm");
  framingForm.onsubmit = async (event) => {
    event.preventDefault();
    const button = $('button[type="submit"]', framingForm);
    button.disabled = true;
    try {
      await api("/admin/smart-framing", {
        method: "PUT",
        body: { engine: framingForm.elements.engine.value },
      });
      toast(I18N.ui("profile_saved"));
    } catch (error) {
      toast(I18N.error(error));
    } finally {
      button.disabled = false;
    }
  };

  if ($("#saveConcurrencyBtn")) {
    $("#saveConcurrencyBtn").onclick = async () => {
      const btn = $("#saveConcurrencyBtn");
      btn.disabled = true;
      try {
        await api("/admin/concurrency", {
          method: "PUT",
          body: {
            download_concurrency: Number($("#admDlConc").value),
            transcribe_concurrency: Number($("#admTrConc").value),
            render_concurrency: Number($("#admRnConc").value),
          },
        });
        toast(I18N.ui("processing_limits_updated"));
        refreshAdmin();
      } catch (e) {
        toast(I18N.error(e));
        btn.disabled = false;
      }
    };
  }

  const aiDialog = $("#adminAiDialog");
  const aiForm = $("#adminAiForm");
  $("#editAdminAiBtn").onclick = () => aiDialog.showModal();
  $("#cancelAdmAiBtn").onclick = () => aiDialog.close();
  aiForm.onsubmit = (event) => event.preventDefault();
  aiDialog.onclose = () => {
    aiForm.reset();
    $("#admAiBaseWrap", aiForm).style.display = activeAdmProv.needs_base_url ? "" : "none";
    $("#admAiModel", aiForm).placeholder = activeAdmProv.default_model;
    $("#admAiModelList", aiForm).innerHTML = (activeAdmProv.models || []).map((model) => `<option value="${esc(model)}">`).join("");
  };
  if ($("#delAdminAiBtn")) {
    $("#delAdminAiBtn").onclick = async () => {
      await api("/admin/ai", { method: "DELETE" });
      await refreshConfig();
      toast(I18N.ui("panel_default_ai_removed"));
      refreshAdmin();
    };
  }
  if ($("#testAdminAiQuick")) {
    $("#testAdminAiQuick").onclick = async () => {
      const btn = $("#testAdminAiQuick");
      btn.disabled = true;
      btn.textContent = I18N.ui("testing");
      try {
        const res = await api("/admin/ai/test", { method: "POST", body: {} });
        toast(I18N.ui("api_test_success", { model: res.model, latency: res.latency_ms }));
      } catch (e) {
        toast(I18N.error(e));
      } finally {
        btn.disabled = false;
        btn.textContent = I18N.ui("test");
      }
    };
  }
  if ($("#admAiProvider")) {
    $("#admAiProvider").onchange = () => {
      const pid = $("#admAiProvider").value;
      const p = admProviders.find((x) => x.id === pid);
      if (!p) return;
      $("#admAiModel").value = p.default_model;
      $("#admAiModel").placeholder = p.default_model;
      $("#admAiModelList").innerHTML = (p.models || []).map((m) => `<option value="${esc(m)}">`).join("");
      $("#admAiBaseWrap").style.display = p.needs_base_url ? "" : "none";
    };
  }
  if ($("#saveAdmAiBtn")) {
    $("#saveAdmAiBtn").onclick = async () => {
      const btn = $("#saveAdmAiBtn");
      btn.disabled = true;
      try {
        await api("/admin/ai", {
          method: "PUT",
          body: {
            provider: $("#admAiProvider").value,
            model: $("#admAiModel").value,
            base_url: $("#admAiBaseUrl")?.value || "",
            api_key: $("#admAiKey").value,
          },
        });
        await refreshConfig();
        toast(I18N.ui("server_default_ai_saved"));
        refreshAdmin();
      } catch (e) {
        toast(I18N.error(e));
        btn.disabled = false;
      }
    };
  }
  if ($("#testAdmAiBtn")) {
    $("#testAdmAiBtn").onclick = async () => {
      const btn = $("#testAdmAiBtn");
      btn.disabled = true;
      btn.textContent = I18N.ui("testing");
      try {
        const res = await api("/admin/ai/test", {
          method: "POST",
          body: {
            provider: $("#admAiProvider").value,
            model: $("#admAiModel").value,
            base_url: $("#admAiBaseUrl")?.value || "",
            api_key: $("#admAiKey").value,
          },
        });
        toast(I18N.ui("api_test_success", { model: res.model, latency: res.latency_ms }));
      } catch (e) {
        toast(I18N.error(e));
      } finally {
        btn.disabled = false;
        btn.textContent = I18N.ui("test");
      }
    };
  }

  async function saveAdminCookiesRaw(raw) {
    const clean = String(raw || "").trim();
    if (!clean) {
      toast(I18N.ui("paste_or_load_cookies_txt_content"));
      return;
    }
    try {
      await api("/admin/cookies", { method: "PUT", body: { cookies: clean } });
      ADMIN_COOKIE_EDITOR_OPEN = false;
      await refreshConfig();
      toast(I18N.ui("global_cookies_updated_on_server"));
      refreshAdmin();
    } catch (e) {
      toast(I18N.error(e));
    }
  }

  if ($("#editAdminCookiesBtn")) {
    $("#editAdminCookiesBtn").onclick = () => {
      ADMIN_COOKIE_EDITOR_OPEN = true;
      refreshAdmin();
    };
  }
  if ($("#cancelAdminCookies")) {
    $("#cancelAdminCookies").onclick = () => {
      ADMIN_COOKIE_EDITOR_OPEN = false;
      refreshAdmin();
    };
  }
  if ($("#adminCookieFile")) {
    $("#adminCookieFile").onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      await saveAdminCookiesRaw(await f.text());
    };
  }
  if ($("#adminCookieText")) {
    $("#adminCookieText").onpaste = () => {
      setTimeout(() => {
        const val = $("#adminCookieText")?.value?.trim();
        if (val && val.length >= 12) {
          void saveAdminCookiesRaw(val);
        }
      }, 30);
    };
  }
  if ($("#saveAdminCookies")) {
    $("#saveAdminCookies").onclick = () => saveAdminCookiesRaw($("#adminCookieText").value);
  }
  if ($("#delAdminCookies")) {
    $("#delAdminCookies").onclick = async () => {
      await api("/admin/cookies", { method: "DELETE" });
      ADMIN_COOKIE_EDITOR_OPEN = false;
      await refreshConfig();
      toast(I18N.ui("global_cookies_removed"));
      refreshAdmin();
    };
  }

  wireAdminQueue();
  if ($("#testPotBtn")) {
    $("#testPotBtn").onclick = async () => {
      const btn = $("#testPotBtn");
      btn.disabled = true;
      btn.textContent = I18N.ui("testing");
      try {
        const res = await api("/admin/pot/test", { method: "POST" });
        toast(I18N.ui("po_token_test_success", { latency: res.latency_ms ?? 0 }));
        refreshAdmin();
      } catch (e) {
        toast(I18N.error(e));
        btn.disabled = false;
        btn.textContent = I18N.ui("test");
      }
    };
  }

  const toggleRegBtn = $("#toggleRegBtn");
  if (toggleRegBtn) {
    toggleRegBtn.onclick = async () => {
      toggleRegBtn.disabled = true;
      try {
        await api("/admin/registration", {
          method: "POST",
          body: { enabled: !reg.open },
        });
        await refreshConfig();
        toast(reg.open ? I18N.ui("signups_closed") : I18N.ui("signups_open"));
        refreshAdmin();
      } catch (e) {
        toast(I18N.error(e));
        toggleRegBtn.disabled = false;
      }
    };
  }

  wireAdminUsers(data);
}

function wireAdminQueue() {
  const dialog = $("#adminQueueDialog");
  const form = $("#adminQueueFilters");
  const results = $("#adminQueueResults");
  const pagination = $("#adminQueuePagination");
  const message = $("#adminQueueMessage");
  const stages = { download: "admin_queue_download", transcribe: "transcription", render: "admin_queue_render" };
  let filters = new URLSearchParams();
  let page = 1;
  let latestRequest = 0;

  function setMessage(text) {
    message.hidden = !text;
    message.textContent = text;
  }

  async function load(requestedPage, requestedFilters = filters) {
    const request = ++latestRequest;
    filters = requestedFilters;
    page = requestedPage;
    const query = new URLSearchParams(filters);
    query.set("page", page);
    results.setAttribute("aria-busy", "true");
    setMessage(I18N.ui("admin_queue_loading"));
    try {
      const data = await api(`/admin/queue?${query}`);
      if (request !== latestRequest || !dialog.open || !dialog.isConnected) return;
      page = data.page;
      render(data);
      setMessage(data.items.length ? "" : I18N.ui("admin_queue_empty"));
    } catch (error) {
      if (request === latestRequest && dialog.open) setMessage(I18N.error(error));
    } finally {
      if (request === latestRequest) results.removeAttribute("aria-busy");
    }
  }

  function render(data) {
    results.innerHTML = data.items.map((item, index) => {
      const title = item.title || I18N.ui(item.kind === "render" ? "clip" : "video");
      const stage = I18N.ui(stages[item.stage]);
      const queued = item.status === "queued";
      const status = I18N.ui(queued ? "queued" : "processing");
      const detail = queued && item.queue_position > 0
        ? queueStatusText({ ...item, queue_stage: item.stage })
        : !queued && Number.isFinite(item.progress)
          ? `${Math.round(item.progress)}%`
          : "";
      const eta = !queued && item.estimated_remaining_seconds > 0
        ? I18N.ui("admin_queue_eta", { minutes: Math.ceil(item.estimated_remaining_seconds / 60) })
        : "";
      return `<div class="list-item admin-user">
        <div>
          <strong>${esc(title)}</strong>
          <div class="mut" data-no-i18n>${esc(item.email ?? "—")}</div>
          <div class="mut">${[stage, status, detail, eta].filter(Boolean).join(" · ")}</div>
        </div>
        <button class="btn danger sm" type="button" data-queue-cancel="${index}">${I18N.ui("cancel")}</button>
      </div>`;
    }).join("");
    results.scrollTop = 0;
    pagination.hidden = data.total_pages <= 1;
    pagination.innerHTML = pagination.hidden ? "" : `
      <button class="btn ghost sm" type="button" data-queue-page="${page - 1}" ${page === 1 ? "disabled" : ""}>${I18N.ui("previous")}</button>
      <span class="mut">${I18N.ui("admin_users_page", { page, total: data.total_pages })}</span>
      <button class="btn ghost sm" type="button" data-queue-page="${page + 1}" ${page === data.total_pages ? "disabled" : ""}>${I18N.ui("next")}</button>
    `;
    pagination.querySelectorAll("[data-queue-page]").forEach((button) => {
      button.onclick = () => {
        if (!results.hasAttribute("aria-busy")) void load(Number(button.dataset.queuePage));
      };
    });
    results.querySelectorAll("[data-queue-cancel]").forEach((button) => {
      button.onclick = async () => {
        if (results.hasAttribute("aria-busy")) return;
        const item = data.items[Number(button.dataset.queueCancel)];
        const title = item.title || I18N.resolve(I18N.ui(item.kind === "render" ? "clip" : "video"));
        if (!confirm(I18N.resolve(I18N.ui("admin_queue_confirm", { title, email: item.email ?? "—" })))) return;
        button.disabled = true;
        try {
          await api(`/${item.kind}s/${encodeURIComponent(item.id)}/cancel`, {
            method: "POST", body: { job_id: item.job_id },
          });
          if (dialog.open && dialog.isConnected) await load(page);
        } catch (error) {
          if (error.status === 409) {
            toast(I18N.ui("admin_queue_changed"));
            if (dialog.open && dialog.isConnected) await load(page);
          } else {
            toast(I18N.error(error));
          }
        } finally {
          button.disabled = false;
        }
      };
    });
  }

  $("#openAdminQueue").onclick = () => {
    dialog.showModal();
    void load(page);
  };
  $("#refreshAdminQueue").onclick = () => void load(page);
  form.onsubmit = (event) => {
    event.preventDefault();
    void load(1, new URLSearchParams(new FormData(form)));
  };
  form.elements.stage.onchange = form.elements.status.onchange = () => form.requestSubmit();
}

function adminUsersCount(total) {
  return I18N.ui("signups_users_count", { count: total.toLocaleString(I18N.locale()) });
}

function wireAdminUsers(initialPage) {
  const dialog = $("#adminUsersDialog");
  const form = $("#adminUsersFilters");
  const results = $("#adminUsersResults");
  const pagination = $("#adminUsersPagination");
  const heading = $("#adminUsersHeading");
  let filters = new URLSearchParams();
  let latestRequest = 0;

  async function loadUsers(page, nextFilters = filters) {
    const request = ++latestRequest;
    const query = new URLSearchParams(nextFilters);
    query.set("page", page);
    results.setAttribute("aria-busy", "true");
    try {
      const data = await api(`/admin/users?${query}`);
      if (request !== latestRequest || !dialog.isConnected) return;
      filters = nextFilters;
      renderUsers(data);
    } catch (error) {
      if (request === latestRequest) toast(I18N.error(error));
    } finally {
      if (request === latestRequest) results.removeAttribute("aria-busy");
    }
  }

  $("#openAdminUsers").onclick = () => dialog.showModal();
  form.onsubmit = (event) => {
    event.preventDefault();
    void loadUsers(1, new URLSearchParams(new FormData(form)));
  };
  form.elements.role.onchange = () => form.requestSubmit();

  function renderUsers({ users, users_pagination: usersPagination, total_users: totalUsers }) {
    heading.textContent = adminUsersCount(totalUsers ?? usersPagination.total);
    results.innerHTML = `
      ${users.length ? "" : `<p class="mut" role="status">${I18N.ui("admin_users_no_results")}</p>`}
      <div>
        ${users
          .map((u) => {
            const isSelf = u.id === ME.id;
            return `
              <div class="list-item admin-user">
                <div>
                  <div class="row" style="gap:8px;align-items:center">
                    <strong data-no-i18n>${esc(u.email)}</strong>
                    ${accountRoleBadge(u.role)}
                    ${isSelf ? `<span class="mut" style="font-size:12px">${I18N.ui("you")}</span>` : ""}
                  </div>
                  <div class="mut" style="font-size:12px;margin-top:2px">
                    ${I18N.ui("admin_user_summary", { id: String(u.id), videos: I18N.ui("video_count", { count: u.videos_count }), accounts: I18N.ui("user_account_count", { count: u.accounts_count }), date: fmtDate(u.created_at) })}
                  </div>
                </div>
                <div class="row" style="gap:8px">
                  ${
                    isSelf
                      ? ""
                      : `<select class="field admin-role-select" data-role-uid="${u.id}" data-current-role="${u.role}" aria-label="${I18N.ui("account_role")}">
                           ${["user", "paid", "admin"].map((role) => `<option value="${role}" ${u.role === role ? "selected" : ""}>${I18N.ui(role)}</option>`).join("")}
                         </select>
                         <button class="btn danger sm" type="button" data-del-uid="${u.id}" data-del-email="${esc(u.email)}">${I18N.ui("remove")}</button>`
                  }
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
    results.scrollTop = 0;
    pagination.hidden = usersPagination.total_pages <= 1;
    pagination.innerHTML = pagination.hidden ? "" : `
      <button class="btn ghost sm" type="button" data-admin-users-page="${usersPagination.page - 1}" ${usersPagination.page === 1 ? "disabled" : ""}>${I18N.ui("previous")}</button>
      <span class="mut">${I18N.ui("admin_users_page", { page: usersPagination.page, total: usersPagination.total_pages })}</span>
      <button class="btn ghost sm" type="button" data-admin-users-page="${usersPagination.page + 1}" ${usersPagination.page === usersPagination.total_pages ? "disabled" : ""}>${I18N.ui("next")}</button>
    `;
    pagination.querySelectorAll("[data-admin-users-page]").forEach((button) => {
      button.onclick = () => {
        if (results.getAttribute("aria-busy") !== "true") void loadUsers(Number(button.dataset.adminUsersPage));
      };
    });
    results.querySelectorAll("[data-role-uid]").forEach((select) => {
      select.onchange = async () => {
        select.disabled = true;
        try {
          await api(`/admin/users/${select.dataset.roleUid}/role`, {
            method: "PATCH",
            body: { role: select.value },
          });
          toast(I18N.ui("role_updated"));
          await loadUsers(usersPagination.page);
        } catch (e) {
          toast(I18N.error(e));
          select.value = select.dataset.currentRole;
          select.disabled = false;
        }
      };
    });

    results.querySelectorAll("[data-del-uid]").forEach((btn) => {
      btn.onclick = async () => {
        const email = btn.dataset.delEmail || "";
        if (btn.dataset.confirm !== "1") {
          btn.dataset.confirm = "1";
          btn.textContent = I18N.ui("confirm_removal");
          setTimeout(() => {
            if (btn.isConnected && btn.dataset.confirm === "1") {
              btn.dataset.confirm = "";
              btn.textContent = I18N.ui("remove");
            }
          }, 4000);
          return;
        }
        btn.disabled = true;
        try {
          await api(`/admin/users/${btn.dataset.delUid}`, { method: "DELETE" });
          toast(I18N.ui("user_removed", { email }));
          await loadUsers(usersPagination.page);
        } catch (e) {
          toast(I18N.error(e));
          btn.disabled = false;
        }
      };
    });
  }

  renderUsers(initialPage);
}

// ---------- OAuth consent ----------
function isSafeRedirectTarget(url) {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" ||
      (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))
    );
  } catch {
    return false;
  }
}

async function viewOAuthConsent() {
  renderShell("settings", I18N.ui("authorize_mcp_connection"));
  const q = getOAuthQueryString() || "";
  let info;
  try {
    info = await api("/oauth/inspect?" + q);
  } catch (e) {
    app.innerHTML = `
      <div class="auth-wrap">
        <div class="auth-card">
          <h1 style="margin-top:0">${I18N.ui("invalid_oauth_request")}</h1>
          <p class="err" style="margin-bottom:14px">${esc(I18N.error(e) || I18N.ui("invalid_parameters"))}</p>
          <a class="btn ghost" href="#/">${I18N.ui("back_to_cutso")}</a>
        </div>
      </div>
    `;
    return;
  }

  const rawParams = Object.fromEntries(new URLSearchParams(q).entries());
  app.innerHTML = `
    <div class="auth-wrap">
      <div class="auth-card" style="max-width:480px">
        <div class="brand-mark" style="margin-bottom:16px">
          <span class="brand-icon">✂</span>
          <span>Cutso</span>
        </div>
        <h1 style="margin:0 0 8px">${I18N.ui("authorize_mcp_client")}</h1>
        <p class="mut" style="margin:0 0 16px">
          ${I18N.ui("signed_in_as")} <strong>${esc(ME.email)}</strong>
        </p>

        <div class="card" style="margin-bottom:16px;padding:14px">
          <div style="margin-bottom:8px"><strong>${I18N.ui("client")}</strong> ${esc(info.client_name)} <span class="mut mono">(${esc(info.client_id)})</span></div>
          <div style="margin-bottom:8px"><strong>${I18N.ui("callback_host")}</strong> <span class="mono">${esc(info.redirect_host)}</span></div>
          <div><strong>${I18N.ui("scopes")}</strong> <span class="mono">${esc(info.scope)}</span></div>
        </div>

        <ul class="mut" style="margin:0 0 18px;padding-left:18px;line-height:1.7;font-size:13px">
          <li>${I18N.ui("list_drafts_videos_configurations_and_transcripts")}</li>
          <li>${I18N.ui("save_ai_selected_clips_and_trigger_9_16_renders")}</li>
          <li>${I18N.ui("schedule_or_publish_rendered_clips_to_connected_accounts")}</li>
        </ul>

        <div class="row">
          <button class="btn grow" id="oauthApprove" type="button">${I18N.ui("authorize_continue")}</button>
          <button class="btn ghost grow" id="oauthDeny" type="button">${I18N.ui("deny")}</button>
        </div>
        <div class="err" id="oauthErr" role="alert"></div>
      </div>
    </div>
  `;

  $("#oauthApprove").onclick = async () => {
    const btn = $("#oauthApprove");
    btn.disabled = true;
    btn.textContent = I18N.ui("authorizing");
    try {
      const res = await api("/oauth/approve", { method: "POST", body: rawParams });
      if (!isSafeRedirectTarget(res.redirect_to)) {
        throw new Error(I18N.ui("invalid_oauth_redirect_target"));
      }
      window.location.href = res.redirect_to;
    } catch (e) {
      $("#oauthErr").textContent = I18N.error(e) || I18N.ui("failed_to_authorize");
      btn.disabled = false;
      btn.textContent = I18N.ui("authorize_continue");
    }
  };

  $("#oauthDeny").onclick = async () => {
    try {
      const res = await api("/oauth/deny", { method: "POST", body: rawParams });
      if (isSafeRedirectTarget(res.redirect_to)) {
        window.location.href = res.redirect_to;
        return;
      }
    } catch {}
    location.hash = "#/";
  };
}

function viewError(code, title, message) {
  renderShell("home", I18N.ui("error"), "#/");
  app.innerHTML = `
    <div class="error-wrap">
      <div class="error-card">
        <div class="error-meta">
          <span class="error-status">${I18N.ui("http_status", { status: String(code || 404) })}</span>
          <span aria-hidden="true">·</span>
          <span class="mono">${esc(location.hash || "#/")}</span>
        </div>
        <h1>${esc(title || I18N.ui("page_not_found"))}</h1>
        <p class="mut" style="margin:0 0 22px;line-height:1.6">${esc(message || I18N.ui("the_requested_page_does_not_exist_in_cutso"))}</p>
        <div class="row">
          <a class="btn" href="#/">${I18N.ui("back_to_cut_video")}</a>
        </div>
      </div>
    </div>
  `;
}

// ---------- rotas ----------
async function route() {
  clearTimeout(poll);
  try {
    if (!ME) ME = await api("/me");
  } catch {
    ME = null;
  }
  if (!ME || !ME.id) {
    ME = null;
    clearTimeout(maintPoll);
    SYS_STATUS = null;
    return viewLogin();
  }
  void refreshSystemStatus();
  const h = location.hash || "#/";
  try {
    if (h.startsWith("#/oauth")) return await viewOAuthConsent();
    if (h === "#/configure") return viewConfigure();
    if (h.startsWith("#/v/")) return await viewVideo(h.slice(4));
    if (h === "#/exports") return await viewExports();
    if (h === "#/accounts") return await viewAccounts();
    if (h === "#/posts") return await viewPosts();
    if (h === "#/settings") return await viewSettings();
    if (h === "#/profile") return await viewProfile();
    if (h === "#/admin") return await viewAdmin();
    if (h === "#/login") {
      location.hash = "#/";
      return;
    }
    if (h === "" || h === "#" || h === "#/") {
      return await viewHome();
    }
    return viewError(404, I18N.ui("page_not_found"), I18N.ui("the_requested_page_does_not_exist_in_cutso"));
  } catch (e) {
    toast(I18N.error(e));
    return viewError(e.status || 404, I18N.ui("could_not_load"), I18N.error(e) || I18N.ui("the_requested_page_does_not_exist_in_cutso"));
  }
}

suppressNonLoginAutofill(document.body);
const autofillObserver = new MutationObserver(() => suppressNonLoginAutofill(document.body));
autofillObserver.observe(document.body, { childList: true, subtree: true });

window.addEventListener("hashchange", route);
window.addEventListener("cutso:langchange", () => {
  if (location.hash === "#/configure") translateConfigureCaptionSample();
});
fetch("/api/config", { credentials: "same-origin", cache: "no-store" })
  .then((r) => r.json())
  .then((c) => {
    CFG = c;
    route();
  })
  .catch(() => {
    CFG = { registration_open: true, max_reel_seconds: null, gemini_configured: false };
    route();
  });
