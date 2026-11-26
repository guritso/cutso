// i18n.js é carregado antes; se faltar, o site continua funcionando em português.
const I18N = window.CutsoI18n || { tr: (x) => x, locale: () => "pt-BR" };
const STATUS_LABELS = {
  queued: "Na fila",
  downloading: "Baixando",
  transcribing: "Transcrevendo",
  selecting: "Selecionando cortes",
  processing: "Processando",
  ready: "Pronto",
  failed: "Falhou",
  draft: "Rascunho MCP",
  completed: "Concluído",
  scheduled: "Agendado",
  publishing: "Publicando",
  published: "Publicado",
};
const statusText = (st) => STATUS_LABELS[st] || st || "";

function queueStageLabel(stage) {
  if (stage === "transcribe") return "Na fila de transcrição";
  if (stage === "render") return "Na fila de renderização";
  if (stage === "download") return "Na fila de download";
  return "Na fila";
}

function queueStatusText(item) {
  const base = queueStageLabel(item?.queue_stage);
  const pos = Number(item?.queue_position || 0);
  const tot = Number(item?.queue_total || 0);
  if (pos > 0 && tot > 0) return `${base} (${pos} de ${tot})`;
  if (pos > 0) return `${base} (posição ${pos})`;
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
    if (el.closest("#loginForm")) return;
    if (["file", "checkbox", "radio", "range", "hidden"].includes(el.type)) return;
    if (el.getAttribute("autocomplete") !== "off") el.setAttribute("autocomplete", "off");
    if (!el.hasAttribute("data-lpignore")) el.setAttribute("data-lpignore", "true");
    if (!el.hasAttribute("data-1p-ignore")) el.setAttribute("data-1p-ignore", "true");
    if (!el.hasAttribute("data-bwignore")) el.setAttribute("data-bwignore", "true");
    if (!el.hasAttribute("data-form-type")) el.setAttribute("data-form-type", "other");
  });
}

function autoLogsEnabled() {
  try {
    return localStorage.getItem("cutso_auto_logs") !== "0";
  } catch {
    return true;
  }
}

function setAutoLogsEnabled(val) {
  try {
    localStorage.setItem("cutso_auto_logs", val ? "1" : "0");
  } catch {}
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
  return new Date(ts * 1000).toLocaleString(I18N.locale());
}

function toast(m) {
  const t = $("#toast");
  t.textContent = I18N.tr(String(m ?? ""));
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 3400);
}

async function copyText(text, label = "Copiado") {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    toast("Não foi possível copiar automaticamente");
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
      throw new Error("faça login");
    }
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.detail || d.error || "erro " + r.status);
  return d;
}

const isAdmin = () => ME?.role === "admin";

const ICONS = {
  scissors: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/></svg>`,
  film: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M7 3v18M17 3v18M2 12h20"/></svg>`,
  calendar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>`,
  link: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  users: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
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
        <span class="maint-banner-state">Modo manutenção ativo</span>
        <span aria-hidden="true">·</span>
        <span class="mut">Novos envios pausados</span>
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
  const countLabel = total === 1 ? "1 tarefa ativa" : `${total} tarefas ativas`;
  const detailLabel = total > 0
    ? `${vids} ${vids === 1 ? "vídeo" : "vídeos"} · ${rends} ${rends === 1 ? "render" : "renders"}`
    : "Pode reiniciar o servidor com segurança";
  const onAdmin = location.hash === "#/admin";
  banner.innerHTML = `
    <div class="maint-banner-text">
      <span class="maint-banner-state">${ready ? "Pronto para atualizar" : "Modo manutenção ativo"}</span>
      <span aria-hidden="true">·</span>
      <span class="num">${esc(countLabel)}</span>
      <span aria-hidden="true">·</span>
      <span class="mut">${ready ? detailLabel : `${detailLabel} · Novos envios pausados`}</span>
    </div>
    <div class="row" style="gap:8px">
      ${
        onAdmin && !SYS_STATUS.env_locked && !SYS_STATUS.shutting_down
          ? `<button class="btn ghost sm" type="button" id="bannerDisableMaint">Desativar</button>`
          : !onAdmin
            ? `<a class="btn ghost sm" href="#/admin">Gerenciar</a>`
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
        toast("Modo manutenção desativado");
      } catch (e) {
        toast(e.message);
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
      <div class="nav-label">Cortes</div>
      ${navLink("#/", ICONS.scissors, "Cortar vídeo", "home")}
    </div>
    <div class="nav-section">
      <div class="nav-label">Editor</div>
      ${navLink("#/exports", ICONS.film, "Exportados", "exports")}
    </div>
    <div class="nav-section">
      <div class="nav-label">Publicar</div>
      ${navLink("#/posts", ICONS.calendar, "Agenda", "posts")}
      ${navLink("#/accounts", ICONS.users, "Contas", "accounts")}
    </div>
    <div class="nav-section">
      <div class="nav-label">Sistema</div>
      ${navLink("#/settings", ICONS.settings, "Configurações", "settings")}
      ${isAdmin() ? navLink("#/admin", ICONS.shield, "Administração", "admin") : ""}
    </div>
    <div class="sidebar-foot">
      <div class="user-row">
        <span class="user-email" title="${esc(ME.email)}">${esc(ME.email)}</span>
        <button class="btn ghost sm" id="out">Sair</button>
      </div>
    </div>
  `;

  $("#out", sidebar).onclick = async () => {
    const outBtn = $("#out", sidebar);
    if (outBtn) outBtn.disabled = true;
    clearTimeout(poll);
    clearTimeout(maintPoll);
    try {
      await api("/auth/logout", { method: "POST" });
    } catch {}
    ME = null;
    SYS_STATUS = null;
    PENDING_DRAFT = null;
    setToken("");
    renderMaintBanner();
    if (location.hash === "#/login") route();
    else location.hash = "#/login";
  };

  sidebar.querySelectorAll("a").forEach((a) => {
    a.onclick = () => sidebar.classList.remove("open");
  });

  topbar.innerHTML = `
    <div class="topbar-title">
      <button class="menu-btn" id="menuBtn" aria-label="Menu">☰</button>
      ${backHref ? `<a class="btn ghost sm" href="${backHref}">← Voltar</a>` : ""}
      <span>${esc(topTitle)}</span>
    </div>
    <div class="topbar-actions">
      <a class="btn ghost sm" href="#/settings">MCP & Cookies</a>
      <a class="btn ghost sm" href="#/exports">Exportados</a>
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
  renderShell("login", "Entrar");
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
                 <strong>Conexão MCP (OAuth):</strong> entre no Cutso para autorizar <strong>${esc(oauthClient || "Cliente MCP")}</strong>${oauthHost ? ` (${esc(oauthHost)})` : ""}.
               </div>`
            : ""
        }
        <form id="loginForm" autocomplete="on">
          <h1>${reg ? "Criar conta ou entrar" : "Entrar no workspace"}</h1>
          <p class="mut" style="margin:0 0 14px">${
            reg
              ? "Entre com seu e-mail e senha ou crie uma nova conta para acessar o studio."
              : "Entre com seu e-mail e senha cadastrados."
          }</p>
          <label class="field-label">E-mail</label>
          <input class="field" id="em" name="email" type="email" autocomplete="username" placeholder="voce@exemplo.com">
          <label class="field-label">Senha</label>
          <input class="field" id="pw" name="password" type="password" autocomplete="current-password" placeholder="mínimo 8 caracteres">
          <div class="row" style="margin-top:18px">
            <button class="btn grow" id="go" type="submit">Entrar</button>
            ${reg ? '<button class="btn ghost grow" id="reg" type="button">Criar conta</button>' : ""}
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
      $("#er").textContent = "Informe um e-mail válido.";
      $("#em").focus();
      return;
    }
    if (password.length < 8) {
      $("#er").textContent = "A senha precisa ter pelo menos 8 caracteres.";
      $("#pw").focus();
      return;
    }
    const goBtn = $("#go");
    const regBtn = $("#reg");
    const isReg = p === "/auth/register";
    goBtn.disabled = true;
    if (regBtn) regBtn.disabled = true;
    goBtn.textContent = isReg ? "Entrar" : "Entrando...";
    if (regBtn) regBtn.textContent = isReg ? "Criando conta..." : "Criar conta";
    try {
      const res = await api(p, {
        method: "POST",
        body: { email, password, in_iframe: IN_IFRAME },
      });
      if (res.token) setToken(res.token);
      ME = res;
      await refreshConfig();
      toast(isReg ? "Conta criada com sucesso" : "Login realizado");
      if (location.hash === "#/" || location.hash.startsWith("#/oauth")) {
        route();
      } else {
        location.hash = "#/";
      }
    } catch (e) {
      $("#er").textContent = e.message || "Não foi possível autenticar.";
      toast(e.message || "Erro na autenticação");
      goBtn.disabled = false;
      if (regBtn) regBtn.disabled = false;
      goBtn.textContent = "Entrar";
      if (regBtn) regBtn.textContent = "Criar conta";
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
  renderShell("home", "Cortar vídeo");
  let allVideos = [];
  let searchQ = "";
  let sortMode = "recent";
  let statusFilter = "all";
  let probingUrl = false;
  let probeTimer = null;
  let lastFailedUrl = "";

  app.innerHTML = `
    <div class="hero-drop">
      <div class="hero-input-bar">
        <span style="color:var(--mut);display:inline-flex">${ICONS.link}</span>
        <input id="url" type="url" autocomplete="off" placeholder="Cole o link de um vídeo, live ou MP4 aqui...">
        <label class="btn ghost sm" style="margin:0;cursor:pointer">
          ${ICONS.upload}
          <span>Enviar arquivo</span>
          <input id="file" type="file" accept="video/*" hidden>
        </label>
      </div>
      <div id="urlErr" class="err" style="display:none;margin-top:8px;text-align:left"></div>
      <button class="hero-cta" id="goConfig">Gerar cortes agora ›</button>
      <div class="hero-note">Clipe apenas conteúdo seu ou autorizado · Gere na web ou salve como rascunho para sua IA via MCP</div>
    </div>

    <div class="section-bar">
      <div class="row">
        <h2 class="section-title">Seus clipes</h2>
        <div class="filter-tabs" id="statusTabs">
          <button type="button" class="tab-btn active" data-st="all">Todos</button>
          <button type="button" class="tab-btn" data-st="ready">Prontos</button>
          <button type="button" class="tab-btn" data-st="draft">Rascunhos MCP</button>
          <button type="button" class="tab-btn" data-st="failed">Erros</button>
        </div>
      </div>
      <div class="toolbar-group">
        <input class="search-input" id="search" type="search" autocomplete="off" placeholder="Buscar vídeos...">
        <select class="field" id="sort" style="width:auto;padding:7px 10px">
          <option value="recent">Mais recente</option>
          <option value="clips">Mais cortes</option>
          <option value="duration">Maior duração</option>
        </select>
        <button class="btn ghost sm" id="refresh">↻ Atualizar</button>
      </div>
    </div>
    <div id="list" class="projects-grid"></div>
  `;

  function setUrlError(msg) {
    const errEl = $("#urlErr");
    if (!errEl) return;
    if (msg) {
      errEl.textContent = I18N.tr(msg);
      errEl.style.display = "block";
    } else {
      errEl.textContent = "";
      errEl.style.display = "none";
    }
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
        setUrlError("Cole um link ou envie um arquivo de vídeo");
        toast("Cole um link ou envie um arquivo de vídeo");
        $("#url")?.focus();
      }
      return;
    }
    if (!u.startsWith("http://") && !u.startsWith("https://")) {
      if (explicitTrigger) {
        setUrlError("Informe um link http(s) válido");
        toast("Informe um link http(s) válido");
      }
      return;
    }
    if (!isValidVideoUrl(u)) {
      if (explicitTrigger) {
        setUrlError("Informe o link direto de um vídeo, live ou arquivo MP4.");
        toast("Informe o link direto de um vídeo, live ou arquivo MP4.");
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
    btn.textContent = "Carregando informações do vídeo...";
    try {
      const meta = await api("/videos/probe", { method: "POST", body: { url: u } });
      lastFailedUrl = "";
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
      setUrlError(e.message);
      toast(e.message);
      if ($("#goConfig")) {
        $("#goConfig").disabled = false;
        $("#goConfig").textContent = "Gerar cortes agora ›";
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
          allVideos.length ? "Nenhum vídeo encontrado neste filtro." : "Nenhum vídeo analisado ainda."
        }</p>
        <p class="mut" style="margin:0">Cole um link acima ou envie um arquivo MP4/MOV para gerar cortes 9:16.</p>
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
        const statusCls = v.status === "ready" ? "ok" : v.status === "failed" ? "bad" : isQueued ? "queue" : "warn";
        const statusLabel =
          v.status === "ready"
            ? `${v.clips_count} cortes`
            : v.status === "draft"
              ? "Rascunho MCP"
              : v.status === "failed"
                ? "Falhou"
                : isQueued
                  ? queueStatusText(v)
                  : v.message || statusText(v.status);
        return `
          <a class="project-card" href="#/v/${v.id}">
            <div class="thumb-wrap">
              ${
                thumbSrc
                  ? `<img src="${esc(thumbSrc)}"${fallbackAttr} alt="${esc(v.title)}" referrerpolicy="no-referrer" onerror="if(this.dataset.proxy&&!this.dataset.proxied){this.dataset.proxied='1';this.src=this.dataset.proxy;}else{this.remove();}">`
                  : `<div class="thumb-fallback">${ICONS.film}<span>${esc(v.author || "Vídeo")}</span></div>`
              }
              ${v.duration ? `<span class="thumb-duration">${fmt(v.duration)}</span>` : ""}
            </div>
            <div class="project-body">
              <div class="project-title">${esc(v.title || v.source_url || "Sem título")}</div>
              <div class="meta-line">
                <span class="status-text ${statusCls}">${esc(statusLabel)}</span>
                ${v.resolution ? `<span aria-hidden="true">·</span><span class="num">${esc(v.resolution)}</span>` : ""}
                ${v.author ? `<span aria-hidden="true">·</span><span>${esc(v.author)}</span>` : ""}
              </div>
              ${
                ["ready", "failed", "draft"].includes(v.status)
                  ? ""
                  : isQueued
                    ? `<div class="bar queued"><i style="width:100%"></i></div>`
                    : `<div class="bar"><i style="width:${v.progress || 10}%"></i></div>`
              }
              ${v.error ? `<div class="err">${esc(v.error)}</div>` : ""}
            </div>
          </a>
        `;
      })
      .join("");
  }

  $("#statusTabs").querySelectorAll("[data-st]").forEach((b) => {
    b.onclick = () => {
      statusFilter = b.dataset.st;
      $("#statusTabs").querySelectorAll("[data-st]").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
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
      toast(e.message);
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
function viewConfigure() {
  if (!PENDING_DRAFT) {
    location.hash = "#/";
    return;
  }
  const d = PENDING_DRAFT;
  renderShell("home", "Gerar clipes", "#/");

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
    showLogs: autoLogsEnabled(),
  };

  const FOCUS_OPTS = [
    { id: "viral", label: "⚡ Viral", desc: "Ganchos curtos, perguntas e frases de impacto." },
    { id: "humor", label: "☺ Humor", desc: "Momentos descontraídos, reações e histórias leves." },
    { id: "podcast", label: "🎙 Podcast", desc: "Blocos narrativos completos de pergunta e resposta." },
    { id: "dicas", label: "💡 Dicas", desc: "Explicações práticas, passos e aprendizados." },
    { id: "polemicas", label: "🔥 Polêmicas", desc: "Opiniões fortes, contrastes e debates." },
    { id: "custom", label: "✎ Escrever", desc: "Prioriza trechos com o tema ou instruções que você escrever." },
  ];

  const DUR_PRESETS = [
    { id: "15-30", label: "15 a 30 s", min: 15, max: 30 },
    { id: "30-90", label: "30 a 90 s", min: 30, max: 90 },
    { id: "60-120", label: "1 a 2 min", min: 60, max: 120 },
    { id: "120-300", label: "2 a 5 min", min: 120, max: 300 },
    { id: "custom", label: "Personalizar", min: 20, max: 75 },
  ];

  const STYLES = [
    { id: "yellow", name: "Amarelo viral", preview: "PALAVRA EM DESTAQUE", color: "#fde047" },
    { id: "white", name: "Branco limpo", preview: "LEGENDA MINIMALISTA", color: "#ffffff" },
    { id: "violet", name: "Lavanda", preview: "ESTILO ESTÚDIO", color: "#a195ff" },
  ];

  function estClipsText() {
    const span = Math.max(5, state.trimEnd - state.trimStart);
    const avg = (state.minLen + state.maxLen) / 2;
    const est = Math.max(1, Math.min(state.maxClips, Math.round(span / Math.max(15, avg))));
    const low = Math.max(1, Math.min(est, state.maxClips));
    return `até ${state.maxClips} clipes (≈ ${low})`;
  }

  function render() {
    const focusObj = FOCUS_OPTS.find((x) => x.id === state.focus) || FOCUS_OPTS[0];
    const analyzedMin = Math.max(1, Math.ceil((state.trimEnd - state.trimStart) / 60));

    const youtubeReady = CFG.youtube_ready !== undefined ? CFG.youtube_ready : CFG.cookies_configured !== false;
    const isYtUrl = d.kind === "url" && /(?:youtube\.com|youtu\.be)/i.test(d.url || "");
    const showCookieAlert = isYtUrl && youtubeReady === false;
    const cookieAlertHtml = showCookieAlert
      ? `<div class="warn-box" style="margin:0 0 16px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
           <div>
             <strong>Acesso ao YouTube não configurado</strong>
             <div style="margin-top:2px;color:var(--fg)">Sem PO Token ativo no servidor nem <span class="mono">cookies.txt</span>, o download ou a leitura automática da duração podem ser bloqueados pelo YouTube.</div>
           </div>
           <a class="btn sm" href="#/settings">Configurar acesso</a>
         </div>`
      : !d.duration_detected
        ? `<div class="warn-box" style="margin:0 0 16px">
             <strong>Duração automática indisponível neste link</strong> — ajuste a duração total em segundos abaixo antes de gerar os clipes.
           </div>`
        : "";

    app.innerHTML = `
      ${cookieAlertHtml}
      <div class="config-layout">
        <div>
          <div class="config-block">
            <div class="config-head">
              <div class="config-label">✂ Trecho do vídeo</div>
              <div class="mono" style="font-size:13px" id="rngText">${fmt(state.trimStart)} - ${fmt(state.trimEnd)}</div>
            </div>
            <div class="range-dual">
              <div>
                <label class="field-label" style="margin-top:0" id="rngStartLbl">Início (${fmt(state.trimStart)})</label>
                <input id="rngStart" type="range" min="0" max="${Math.max(1, state.totalDur - 5)}" value="${state.trimStart}">
                <input id="numStart" class="field num" type="number" min="0" max="${Math.max(1, state.totalDur - 5)}" value="${state.trimStart}" style="margin-top:6px">
              </div>
              <div>
                <label class="field-label" style="margin-top:0" id="rngEndLbl">Fim (${fmt(state.trimEnd)})</label>
                <input id="rngEnd" type="range" min="5" max="${state.totalDur}" value="${state.trimEnd}">
                <input id="numEnd" class="field num" type="number" min="5" max="${state.totalDur}" value="${state.trimEnd}" style="margin-top:6px">
              </div>
            </div>
            ${
              !d.duration_detected
                ? `<div class="warn-box row" style="margin-top:10px;justify-content:space-between">
                     <span>Duração automática indisponível; ajuste a duração total (s)${d.kind === "url" ? ` ou <a href="#/settings" style="color:inherit;font-weight:600;text-decoration:underline">configure cookies.txt</a>` : ""}:</span>
                     <input id="totalDurInput" class="field num" type="number" min="10" max="36000" value="${state.totalDur}" style="width:110px;padding:6px 10px">
                   </div>`
                : `<div class="mut" style="margin-top:8px">Duração real detectada: <strong class="num">${fmt(state.totalDur)}</strong> (${state.totalDur} s)</div>`
            }
          </div>

          <div class="config-block">
            <div class="config-head">
              <div class="config-label">◎ O que procurar no vídeo?</div>
            </div>
            <div class="focus-grid">
              ${FOCUS_OPTS.map(
                (f) => `<button type="button" class="focus-btn ${state.focus === f.id ? "active" : ""}" data-focus="${f.id}">${f.label}</button>`
              ).join("")}
            </div>
            <div class="mut" style="margin-top:10px">${focusObj.desc}</div>
            ${
              state.focus === "custom"
                ? `<div style="margin-top:10px"><input class="field" id="customPrompt" value="${esc(state.customPrompt)}" placeholder="Ex.: momentos falando sobre vendas, IA ou bastidores..."></div>`
                : ""
            }
          </div>

          <div class="config-block">
            <div class="config-head">
              <div class="config-label">◷ Duração e quantidade de clipes</div>
              <div style="color:var(--acc);font-size:13px;font-weight:600" id="estText">${estClipsText()}</div>
            </div>
            <div class="seg-bar">
              ${DUR_PRESETS.map(
                (p) => `<button type="button" class="seg-btn ${state.durPreset === p.id ? "active" : ""}" data-dur="${p.id}">${p.label}</button>`
              ).join("")}
            </div>
            ${
              state.durPreset === "custom"
                ? `<div class="times-grid" style="margin-top:12px">
                    <div><label class="field-label" style="margin-top:0">Mínimo (s)</label><input class="field" id="cMin" type="number" min="5" max="1800" value="${state.minLen}"></div>
                    <div><label class="field-label" style="margin-top:0">Máximo (s)</label><input class="field" id="cMax" type="number" min="10" max="1800" value="${state.maxLen}"></div>
                  </div>`
                : ""
            }
            <div class="row" style="margin-top:12px;justify-content:space-between">
              <span class="mut">Quantidade máxima de clipes escolhidos</span>
              <div class="row" style="gap:6px">
                ${[3, 5, 8, 12, 15]
                  .map(
                    (n) => `<button type="button" class="tab-btn ${state.maxClips === n ? "active" : ""}" data-maxc="${n}">${n}</button>`
                  )
                  .join("")}
                <input class="field num" id="cfgMaxClips" type="number" min="1" max="20" value="${state.maxClips}" style="width:68px;padding:5px 8px">
              </div>
            </div>
          </div>

          <div class="config-block" style="border-bottom:0">
            <div class="config-head">
              <div class="config-label">▣ Estilo da legenda e visual</div>
            </div>
            <div class="options-3col" style="margin-bottom:12px">
              <div>
                <label class="field-label" for="cfgMode" style="margin-top:0">Enquadramento 9:16</label>
                <select class="field" id="cfgMode">
                  <option value="auto" ${state.smartFraming === "auto" ? "selected" : ""}>Enquadramento inteligente</option>
                  <option value="fill" ${state.smartFraming === "off" && state.mode === "fill" ? "selected" : ""}>Recortar ao centro (tela cheia)</option>
                  <option value="blur" ${state.smartFraming === "off" && state.mode === "blur" ? "selected" : ""}>Inteiro com fundo desfocado</option>
                </select>
              </div>
              <div>
                <label class="field-label" style="margin-top:0">Tamanho da legenda</label>
                <select class="field" id="cfgCapSize">
                  <option value="sm" ${state.captionSize === "sm" ? "selected" : ""}>Pequena (compacta)</option>
                  <option value="md" ${state.captionSize === "md" ? "selected" : ""}>Média (padrão)</option>
                  <option value="lg" ${state.captionSize === "lg" ? "selected" : ""}>Grande (impacto)</option>
                  <option value="xl" ${state.captionSize === "xl" ? "selected" : ""}>Extra grande (máximo)</option>
                </select>
              </div>
              <div style="display:flex;align-items:flex-end;gap:14px;padding-bottom:8px">
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px">
                  <input type="checkbox" id="cfgCap" ${state.captions ? "checked" : ""}> Legendas
                </label>
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px">
                  <input type="checkbox" id="cfgUp" ${state.uppercase ? "checked" : ""}> Caixa alta
                </label>
              </div>
            </div>
            <label class="field-label" for="cfgCaptionLanguage">Subtitle language</label>
            <select class="field" id="cfgCaptionLanguage">
              ${Object.entries({"":"Keep the original language",pt:"Portuguese",en:"English",es:"Spanish",fr:"French",de:"German",it:"Italian",ja:"Japanese"}).map(([code,label]) => `<option value="${code}" ${state.captionLanguage === code ? "selected" : ""}>${label}</option>`).join("")}
            </select>
            <div class="style-grid">
              ${STYLES.map(
                (st) => `
                <button type="button" class="style-card ${state.captionStyle === st.id ? "active" : ""}" data-style="${st.id}">
                  <div class="style-preview" style="color:${st.color};font-size:${state.captionSize === "sm" ? "11.5px" : state.captionSize === "xl" ? "17px" : state.captionSize === "lg" ? "15px" : "13px"}">${st.preview}</div>
                  <div class="mut">${st.name}</div>
                </button>`
              ).join("")}
            </div>
            <div class="times-grid" style="margin-top:14px">
              <div>
                <label class="field-label" style="margin-top:0">Título no vídeo</label>
                <select class="field" id="cfgShowTitle">
                  <option value="0" ${!state.showTitle ? "selected" : ""}>Sem título</option>
                  <option value="1" ${state.showTitle ? "selected" : ""}>Com título</option>
                </select>
              </div>
              <div>
                <label class="field-label" style="margin-top:0">Local do título</label>
                <select class="field" id="cfgTitlePos" ${!state.showTitle ? "disabled" : ""}>
                  <option value="top" ${state.titlePosition === "top" ? "selected" : ""}>Topo</option>
                  <option value="center" ${state.titlePosition === "center" ? "selected" : ""}>Centro</option>
                  <option value="bottom" ${state.titlePosition === "bottom" ? "selected" : ""}>Embaixo</option>
                </select>
              </div>
              <div>
                <label class="field-label" style="margin-top:0">Duração do título</label>
                <select class="field" id="cfgTitleDur" ${!state.showTitle ? "disabled" : ""}>
                  <option value="always" ${state.titleDuration === "always" ? "selected" : ""}>Vídeo todo</option>
                  <option value="start" ${state.titleDuration === "start" ? "selected" : ""}>Apenas no começo (4s)</option>
                </select>
              </div>
              <div>
                <label class="field-label" style="margin-top:0">Fundo do título</label>
                <select class="field" id="cfgTitleBg" ${!state.showTitle ? "disabled" : ""}>
                  <option value="none" ${state.titleBackground === "none" ? "selected" : ""}>Sem fundo</option>
                  <option value="dark" ${state.titleBackground === "dark" ? "selected" : ""}>Faixa escura (ponta a ponta)</option>
                  <option value="accent" ${state.titleBackground === "accent" ? "selected" : ""}>Faixa na cor da legenda</option>
                </select>
              </div>
            </div>
            <div class="row" style="margin-top:12px;align-items:center;gap:12px">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px">
                <input type="checkbox" id="cfgCredits" ${state.showCredits ? "checked" : ""}> Créditos discretos no rodapé
              </label>
              <input class="field grow" id="cfgCreditsText" value="${esc(state.creditsText)}" placeholder="Padrão: autor do vídeo" ${!state.showCredits ? "disabled" : ""} style="max-width:300px">
            </div>
          </div>
        </div>

        <aside class="summary-card">
          <div class="summary-video">
            <div class="summary-thumb">
              ${(() => {
                const cfgProxy = d.thumbnail_proxy_url ? fileUrl(d.thumbnail_proxy_url) : "";
                const cfgPreferProxy = Boolean(cfgProxy && /kick\.com/i.test((d.thumbnail_url || "") + " " + (d.url || "")));
                const cfgSrc = cfgPreferProxy ? cfgProxy : d.thumbnail_url || cfgProxy || "";
                const cfgFallback = !cfgPreferProxy && cfgProxy ? ` data-proxy="${esc(cfgProxy)}"` : "";
                return cfgSrc
                  ? `<img src="${esc(cfgSrc)}"${cfgFallback} alt="${esc(d.title)}" referrerpolicy="no-referrer" onerror="if(this.dataset.proxy&&!this.dataset.proxied){this.dataset.proxied='1';this.src=this.dataset.proxy;}else{this.remove();}">`
                  : `<div class="thumb-fallback" style="height:100%">${ICONS.film}</div>`;
              })()}
            </div>
            <div class="grow">
              <div class="project-title">${esc(d.title)}</div>
              <div class="mut">${esc(d.author)} · <span class="num" id="sumTotalDur">${fmt(state.totalDur)}</span></div>
            </div>
          </div>
          <div class="summary-kv">
            <span class="mut">Clipes estimados</span>
            <strong class="num" id="sumEst">${estClipsText()}</strong>
          </div>
          <div class="summary-kv">
            <span class="mut">Trecho analisado</span>
            <strong class="num" id="sumMin">${analyzedMin} min</strong>
          </div>
          <div class="summary-kv">
            <span class="mut">Transcrição</span>
            <strong>${
              isAdmin()
                ? (CFG.whisper_available ? `Whisper local (${esc(CFG.whisper_model || "small")})` : "Indisponível (instale faster-whisper)")
                : (CFG.whisper_available ? "Automática" : "Indisponível")
            }</strong>
          </div>
          <div class="summary-kv">
            <span class="mut">Motor na web</span>
            <strong>${CFG.ai?.configured || CFG.gemini_configured ? esc(CFG.ai?.engine_label || "IA ativa") : "Rascunho MCP / Heurística"}</strong>
          </div>
          <label class="check-row" style="margin-top:2px">
            <input type="checkbox" id="cfgSkipTr" ${state.skipTranscription ? "checked" : ""}>
            <span>Pular transcrição (vídeo sem fala)</span>
          </label>
          <label class="check-row" style="margin-top:2px" title="${(CFG.ai?.configured || CFG.gemini_configured) ? "" : "Configure uma IA nas Configurações ou no servidor para ativar"}">
            <input type="checkbox" id="cfgAutoRender" ${state.autoRenderOnAi && (CFG.ai?.configured || CFG.gemini_configured) ? "checked" : ""} ${(CFG.ai?.configured || CFG.gemini_configured) ? "" : "disabled"}>
            <span>Renderizar todos automaticamente (apenas com IA)</span>
          </label>
          ${
            !(CFG.ai?.configured || CFG.gemini_configured)
              ? `<div class="mut" style="font-size:11.5px;margin:-8px 0 0 23px">Requer IA configurada (não executa em heurística ou rascunho).</div>`
              : ""
          }
          <label class="check-row" style="margin-top:2px">
            <input type="checkbox" id="cfgShowLogs" ${state.showLogs ? "checked" : ""}>
            <span>Abrir logs ao gerar</span>
          </label>
          <button class="hero-cta" id="startBtn" style="margin-top:0">Gerar clipes</button>
          <button class="btn ghost" id="draftBtn" style="width:100%">Salvar como rascunho (MCP)</button>
          <a class="btn ghost" href="#/" style="width:100%">Cancelar</a>
        </aside>
      </div>
    `;

    function syncRangeLabels() {
      $("#rngText").textContent = `${fmt(state.trimStart)} - ${fmt(state.trimEnd)}`;
      $("#rngStartLbl").textContent = `Início (${fmt(state.trimStart)})`;
      $("#rngEndLbl").textContent = `Fim (${fmt(state.trimEnd)})`;
      $("#rngStart").value = String(state.trimStart);
      $("#numStart").value = String(state.trimStart);
      $("#rngEnd").value = String(state.trimEnd);
      $("#numEnd").value = String(state.trimEnd);
      $("#estText").textContent = estClipsText();
      $("#sumEst").textContent = estClipsText();
      $("#sumMin").textContent = `${Math.max(1, Math.ceil((state.trimEnd - state.trimStart) / 60))} min`;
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
        $("#estText").textContent = estClipsText();
        $("#sumEst").textContent = estClipsText();
      };
      $("#cMax").oninput = (e) => {
        state.maxLen = Math.max(state.minLen + 5, Number(e.target.value) || 75);
        saveConfigurePrefs(state);
        $("#estText").textContent = estClipsText();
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
    $("#cfgCapSize").onchange = (e) => {
      state.captionSize = e.target.value;
      saveConfigurePrefs(state);
      render();
    };
    $("#cfgCap").onchange = (e) => {
      state.captions = e.target.checked;
      saveConfigurePrefs(state);
    };
    $("#cfgUp").onchange = (e) => {
      state.uppercase = e.target.checked;
      saveConfigurePrefs(state);
    };
    $("#cfgShowTitle").onchange = (e) => {
      state.showTitle = e.target.value === "1";
      $("#cfgTitlePos").disabled = !state.showTitle;
      $("#cfgTitleDur").disabled = !state.showTitle;
      $("#cfgTitleBg").disabled = !state.showTitle;
      saveConfigurePrefs(state);
    };
    $("#cfgTitlePos").onchange = (e) => {
      state.titlePosition = e.target.value;
      saveConfigurePrefs(state);
    };
    $("#cfgTitleDur").onchange = (e) => {
      state.titleDuration = e.target.value;
      saveConfigurePrefs(state);
    };
    $("#cfgTitleBg").onchange = (e) => {
      state.titleBackground = e.target.value;
      saveConfigurePrefs(state);
    };
    $("#cfgCredits").onchange = (e) => {
      state.showCredits = e.target.checked;
      $("#cfgCreditsText").disabled = !state.showCredits;
      saveConfigurePrefs(state);
    };
    $("#cfgCreditsText").oninput = (e) => {
      state.creditsText = e.target.value;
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
    $("#cfgShowLogs").onchange = (e) => {
      state.showLogs = e.target.checked;
      setAutoLogsEnabled(state.showLogs);
    };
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
        draftBtn.textContent = d.kind === "file" ? "Salvando rascunho..." : "Criando rascunho...";
      } else {
        startBtn.textContent = d.kind === "file" ? "Enviando arquivo..." : "Iniciando análise...";
      }

      const aiReady = Boolean(CFG.ai?.configured || CFG.gemini_configured);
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
        if (state.showLogs && res?.video_id) {
          OPEN_LOGS.add(res.video_id);
        }
        PENDING_DRAFT = null;
        if (saveAsDraft) {
          toast("Rascunho salvo para MCP");
          location.hash = "#/";
        } else {
          location.hash = "#/v/" + res.video_id;
        }
      } catch (err) {
        toast(err.message);
        startBtn.disabled = false;
        draftBtn.disabled = false;
        startBtn.textContent = "Gerar clipes";
        draftBtn.textContent = "Salvar como rascunho (MCP)";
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

function renderPipelineSteps(v, tr, engineLabel) {
  const segCount = tr.segments?.length || 0;
  const st = v.status;

  let s1State = "pending";
  let s1Sub = "aguardando";
  if (st === "queued" && v.queue_stage !== "transcribe" && !v.has_real_media) {
    s1State = "queued";
    s1Sub = queueStatusText({ ...v, queue_stage: v.queue_stage || "download" });
  } else if (st === "downloading") {
    s1State = "active";
    s1Sub = v.message || "baixando o vídeo";
  } else if (st === "failed" && !v.has_real_media) {
    s1State = "error";
    s1Sub = "falha no download";
  } else if (v.has_real_media || ["transcribing", "selecting", "ready", "draft"].includes(st) || (st === "queued" && v.queue_stage === "transcribe")) {
    s1State = "done";
    s1Sub = `${v.resolution || "MP4"}${v.duration ? ` · ${fmt(v.duration)}` : ""}`;
  }

  let s2State = "pending";
  let s2Sub = "aguardando";
  if (st === "queued" && (v.queue_stage === "transcribe" || v.has_real_media)) {
    s2State = "queued";
    s2Sub = queueStatusText({ ...v, queue_stage: "transcribe" });
  } else if (st === "transcribing") {
    s2State = "active";
    s2Sub = v.message || (isAdmin() ? "transcrevendo o áudio (Whisper)" : "transcrevendo o áudio");
  } else if (st === "failed" && v.has_real_media && segCount === 0) {
    s2State = "error";
    s2Sub = "sem transcrição";
  } else if (["selecting", "ready", "draft"].includes(st)) {
    if (segCount > 0) {
      s2State = "done";
      const src = tr.source && tr.source !== "none"
        ? (isAdmin() ? tr.source : (tr.source === "whisper" || tr.source === "automatic" ? "automática" : tr.source))
        : null;
      s2Sub = src ? `${segCount} trechos (${src})` : `${segCount} trechos`;
    } else {
      s2State = "warn";
      s2Sub = "sem transcrição";
    }
  }

  let s3State = "pending";
  let s3Sub = "aguardando";
  if (st === "selecting") {
    s3State = "active";
    s3Sub = v.message || "selecionando melhores trechos";
  } else if (st === "ready") {
    s3State = "done";
    s3Sub = `${v.clips?.length || 0} cortes (${engineLabel})`;
  } else if (st === "draft") {
    s3State = "done";
    s3Sub = "rascunho MCP";
  } else if (st === "failed" && v.has_real_media && segCount > 0) {
    s3State = "error";
    s3Sub = "Falhou";
  }

  const steps = [
    { label: "1. Download / Mídia", state: s1State, sub: s1Sub },
    { label: "2. Transcrição", state: s2State, sub: s2Sub },
    { label: "3. Escolha de clipes", state: s3State, sub: s3Sub },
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
  probe: "Análise",
  download: "Mídia",
  transcribe: "Transcrição",
  select: "Clipes",
  done: "Concluído",
  error: "Erro",
};

function renderLogsPanel(logs) {
  const admin = isAdmin();
  const rows = (logs || []).length
    ? logs
        .map((l) => {
          const step = admin ? (l.step || "info") : I18N.tr(GENERIC_LOG_STEPS[l.step] || l.step || "info");
          const msg = admin ? l.text : I18N.tr(l.text);
          return `<div class="log-row ${esc(l.level || "info")}"${admin ? " data-no-i18n" : ""}>
            <span class="log-ts">${fmtLogTime(l.ts)}</span>
            <span class="log-step">[${esc(step)}]</span>
            <span class="log-msg">${esc(msg)}</span>
          </div>`;
        })
        .join("")
    : `<div class="mut">Aguardando registros de execução...</div>`;

  return `<div class="log-panel">
    <div class="log-head">
      <span>Logs de processamento</span>
      <button class="btn ghost sm" type="button" id="copyLogsBtn">Copiar logs</button>
    </div>
    <div class="log-box" id="logBox">${rows}</div>
  </div>`;
}

const CLIP_SORT = new Map();
const CLIP_VIEW_MODE = new Map(); // videoId -> "grid" | "full"

async function viewVideo(id) {
  const prevTrEl = $("#trEdit");
  const prevTrDirty =
    prevTrEl &&
    prevTrEl.dataset.videoId === id &&
    prevTrEl.dataset.dirty === "1"
      ? prevTrEl.value
      : null;
  const prevTrOpen =
    $("#trDetails") && $("#trDetails").dataset.videoId === id
      ? $("#trDetails").open
      : null;

  const sortMode = CLIP_SORT.get(id) || "score";
  const [v, tr] = await Promise.all([
    api(`/videos/${id}?sort=${encodeURIComponent(sortMode)}`),
    api(`/videos/${id}/transcript`).catch(() => ({ segments: [], source: "none" })),
  ]);
  if (location.hash !== "#/v/" + id) return;
  renderShell("home", v.title || "Vídeo", "#/");

  const isDraft = v.status === "draft";
  const isQueued = v.status === "queued";
  const isProcessing = !["ready", "failed", "draft"].includes(v.status);
  const logs = Array.isArray(v.logs) ? v.logs : [];
  const logsOpen = OPEN_LOGS.has(id);
  const pct = Math.max(8, Math.min(100, Number(v.progress ?? 20)));
  const defaultViewMode =
    v.has_renders || (v.options?.auto_render_on_ai && ["ai", "gemini"].includes(v.analysis_engine))
      ? "grid"
      : "full";
  const viewMode = CLIP_VIEW_MODE.get(id) || defaultViewMode;
  const engineLabel =
    v.ai_label
      ? v.ai_label
      : v.analysis_engine === "gemini"
        ? "Gemini AI"
        : v.analysis_engine === "ai"
          ? "IA configurada"
          : v.analysis_engine === "mcp"
            ? "IA via MCP"
            : v.analysis_engine === "heuristic"
              ? "Automático"
              : "Aguardando";

  app.innerHTML = `
    <div class="card" style="margin-bottom:18px">
      <div class="row" style="justify-content:space-between">
        <div class="grow">
          <h1 style="margin:0 0 6px">${esc(v.title || "Vídeo")}</h1>
          <div class="meta-line">
            ${v.author ? `<span>${esc(v.author)}</span>` : ""}
            ${v.duration ? `<span aria-hidden="true">·</span><span class="num">${fmt(v.duration)}</span>` : ""}
            ${v.resolution ? `<span aria-hidden="true">·</span><span class="num">${esc(v.resolution)}</span>` : ""}
            <span aria-hidden="true">·</span>
            <span class="status-text ${v.status === "ready" ? "ok" : v.status === "failed" ? "bad" : isQueued ? "queue" : "warn"}">${
              esc(isQueued ? queueStatusText(v) : statusText(v.status))
            }</span>
            ${v.status === "ready" ? `<span aria-hidden="true">·</span><span>${esc(engineLabel)}</span>` : ""}
          </div>
        </div>
        <div class="row">
          <button class="btn ghost sm" type="button" id="toggleLogs">${
            logsOpen ? `Ocultar logs (${logs.length})` : `Ver logs (${logs.length})`
          }</button>
          <select class="field" id="reMaxClips" title="Quantidade máxima de clipes" style="width:auto;padding:5px 10px;font-size:12.5px">
            ${[3, 5, 8, 12, 15, 20]
              .map(
                (n) => `<option value="${n}" ${(v.options?.max_clips || 8) === n ? "selected" : ""}>Máx. ${n} clipes</option>`
              )
              .join("")}
          </select>
          <button class="btn ghost sm" id="re">${isDraft ? "Gerar agora na web" : "Reanalisar"}</button>
          <button class="btn danger sm" id="del">Excluir</button>
        </div>
      </div>

      ${isProcessing || v.status === "failed" || logsOpen ? renderPipelineSteps(v, tr, engineLabel) : ""}

      ${
        isProcessing
          ? isQueued
            ? `<div class="bar queued" style="margin-top:12px"><i style="width:100%"></i></div>
               <div class="row" style="margin-top:6px;justify-content:space-between;align-items:center">
                 <div class="mut"><span class="status-text queue">${esc(queueStatusText(v))}</span> <span aria-hidden="true">·</span> <span>Aguardando vaga disponível na fila...</span></div>
                 ${v.queue_stage === "transcribe" ? `<button class="btn ghost sm" type="button" id="skipTrBtn">Pular transcrição</button>` : ""}
               </div>`
            : `<div class="bar" style="margin-top:12px"><i style="width:${pct}%"></i></div>
               <div class="row" style="margin-top:6px;justify-content:space-between;align-items:center">
                 <div class="mut"><span>${esc(v.message || "Analisando vídeo e preparando transcrição...")}</span> <span aria-hidden="true">·</span> <span class="num">${pct}%</span>${
                   v.estimated_remaining_seconds > 0 ? ` <span aria-hidden="true">·</span> <span class="num">~${fmt(v.estimated_remaining_seconds)}</span>` : ""
                 }</div>
                 ${v.status === "transcribing" ? `<button class="btn ghost sm" type="button" id="skipTrBtn">Pular transcrição</button>` : ""}
               </div>`
          : ""
      }

      ${logsOpen ? renderLogsPanel(logs) : ""}

      ${
        isDraft
          ? `<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--line)">
               <div style="font-weight:600;margin-bottom:4px">Rascunho pronto para sua IA via MCP</div>
               <div class="mut">
                 ID do vídeo: <code class="mono">${esc(v.id)}</code> · Foco: <strong>${esc(v.options?.focus || "viral")}</strong> · Duração alvo: <span class="num">${esc(v.options?.min_len || 30)}–${esc(v.options?.max_len || 90)}s</span>
               </div>
               <div class="mut" style="margin-top:6px">
                 No seu cliente MCP, peça para a IA chamar <code class="mono">list_drafts</code>, ler <code class="mono">get_video_config_and_transcript</code> e enviar os cortes com <code class="mono">save_ai_clips</code> (ou usar <code class="mono">generate_clips_with_ai</code>).
               </div>
             </div>`
          : ""
      }

      ${
        !v.has_real_media && v.status === "ready"
          ? `<div class="mut" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line)">
               O arquivo de vídeo original não está disponível no servidor, então os cortes não podem ser renderizados. Importe o vídeo novamente (link ou arquivo MP4/MOV).
             </div>`
          : ""
      }
      ${v.status === "failed" ? `<div class="err">${esc(v.error)}</div>` : ""}
      ${v.warning ? `<div class="warn-box"><strong>Aviso:</strong> <span>${esc(v.warning)}</span></div>` : ""}
    </div>

    <details class="card" id="trDetails" data-video-id="${esc(id)}" style="margin-bottom:18px" ${
      prevTrOpen !== null ? (prevTrOpen ? "open" : "") : tr.segments?.length ? "" : "open"
    }>
      <summary style="cursor:pointer;font-weight:600">
        Transcrição (${tr.segments?.length || 0} trechos · fonte: ${esc(
          tr.source && tr.source !== "none"
            ? (isAdmin() ? tr.source : (tr.source === "whisper" || tr.source === "automatic" ? "automática" : tr.source))
            : "nenhuma"
        )}${tr.language && tr.language !== "und" ? ` · idioma: ${esc(tr.language)}` : ""})
      </summary>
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
            : `<div class="mut" style="margin-bottom:8px">Este vídeo ainda não tem transcrição. Use "Transcrever novamente" ou cole uma transcrição manual abaixo (uma linha por frase, opcionalmente com <code class="mono">[mm:ss]</code> no início) e salve.</div>`
        }
        <label class="field-label">Editar ou colar transcrição</label>
        <textarea class="field" id="trEdit" data-video-id="${esc(id)}" rows="3" placeholder="[00:05] Frase inicial do vídeo...">${esc(
          prevTrDirty !== null
            ? prevTrDirty
            : (tr.segments || []).map((s) => `[${fmt(s.start)}] ${s.text}`).join("\n")
        )}</textarea>
        <div class="row" style="margin-top:8px">
          <button class="btn ghost sm" id="saveTr">Salvar transcrição</button>
          <button class="btn ghost sm" id="reTr" ${v.has_real_media && !isProcessing ? "" : "disabled"}>Transcrever novamente</button>
        </div>
      </div>
    </details>

    <div class="section-bar">
      <h2 class="section-title">Cortes sugeridos (${v.clips.length})</h2>
      ${
        v.clips.length
          ? `<div class="row" style="gap:8px;flex-wrap:wrap">
               <div class="seg-tabs" role="tablist" aria-label="Modo de exibição dos cortes">
                 <button type="button" class="seg-tab ${viewMode === "grid" ? "active" : ""}" id="clipViewGrid">Prévias (Grid)</button>
                 <button type="button" class="seg-tab ${viewMode === "full" ? "active" : ""}" id="clipViewFull">Editor completo</button>
               </div>
               ${v.clips.length > 1 ? `<select class="field" id="clipSort" style="width:auto;padding:5px 10px;font-size:12.5px">
                 <option value="score" ${sortMode === "score" ? "selected" : ""}>Ordem: Melhor nota</option>
                 <option value="chronological" ${sortMode === "chronological" ? "selected" : ""}>Ordem: Cronológica</option>
               </select>` : ""}
               <button class="btn ghost sm" id="renderAll">Renderizar todos</button>
             </div>`
          : ""
      }
    </div>
    <div id="clips" class="${viewMode === "grid" ? "clips-grid" : "clips-list"}">
      ${
        v.clips.map((c) => clipCard(c, v, viewMode, false, tr)).join("") ||
        `<div class="empty-state">${
          isProcessing
            ? "Aguardando análise concluir..."
            : isDraft
              ? "Aguardando geração via MCP ou clique em 'Gerar agora na web'."
              : "Sem cortes encontrados para estes critérios."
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

  if (logsOpen && $("#logBox")) {
    $("#logBox").scrollTop = $("#logBox").scrollHeight;
  }

  $("#toggleLogs").onclick = () => {
    if (OPEN_LOGS.has(id)) OPEN_LOGS.delete(id);
    else OPEN_LOGS.add(id);
    viewVideo(id).catch((e) => toast(e.message));
  };

  if ($("#copyLogsBtn")) {
    $("#copyLogsBtn").onclick = () => {
      const admin = isAdmin();
      const txt = logs
        .map((l) => {
          const step = admin ? (l.step || "info") : I18N.tr(GENERIC_LOG_STEPS[l.step] || l.step || "info");
          const msg = admin ? l.text : I18N.tr(l.text);
          return `${fmtLogTime(l.ts)} [${step}] ${msg}`;
        })
        .join("\n");
      copyText(txt || "Sem logs ainda.", "Logs copiados");
    };
  }

  if ($("#skipTrBtn")) {
    $("#skipTrBtn").onclick = async () => {
      const btn = $("#skipTrBtn");
      btn.disabled = true;
      btn.textContent = "Pulando...";
      try {
        await api(`/videos/${id}/skip-transcription`, { method: "POST", body: {} });
        toast("Pulando transcrição...");
        viewVideo(id);
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
        btn.textContent = "Pular transcrição";
      }
    };
  }

  if ($("#clipViewGrid")) {
    $("#clipViewGrid").onclick = () => {
      CLIP_VIEW_MODE.set(id, "grid");
      viewVideo(id).catch((err) => toast(err.message));
    };
  }
  if ($("#clipViewFull")) {
    $("#clipViewFull").onclick = () => {
      CLIP_VIEW_MODE.set(id, "full");
      viewVideo(id).catch((err) => toast(err.message));
    };
  }

  if ($("#clipSort")) {
    $("#clipSort").onchange = (e) => {
      CLIP_SORT.set(id, e.target.value === "chronological" ? "chronological" : "score");
      viewVideo(id).catch((err) => toast(err.message));
    };
  }

  if (isProcessing) {
    poll = setTimeout(() => {
      if (location.hash === "#/v/" + id) {
        viewVideo(id).catch((e) => toast(e.message));
      }
    }, 1200);
  }

  $("#re").onclick = async () => {
    const btn = $("#re");
    btn.disabled = true;
    btn.textContent = "Gerando cortes...";
    try {
      const maxClips = Number($("#reMaxClips")?.value || v.options?.max_clips || 8);
      const out = await api(`/videos/${id}/reanalyze`, { method: "POST", body: { max_clips: maxClips } });
      if (out?.ai_error) {
        toast(`IA falhou: ${out.ai_error} (usando modo automático)`, "err");
      } else {
        toast("Cortes gerados");
      }
      viewVideo(id);
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
      btn.textContent = isDraft ? "Gerar agora na web" : "Reanalisar";
    }
  };

  $("#reTr").onclick = async () => {
    const btn = $("#reTr");
    btn.disabled = true;
    try {
      await api(`/videos/${id}/transcribe`, { method: "POST", body: {} });
      toast("Transcrição iniciada");
      OPEN_LOGS.add(id);
      viewVideo(id);
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
    }
  };

  $("#saveTr").onclick = async () => {
    try {
      await api(`/videos/${id}/transcript`, {
        method: "PUT",
        body: { text: $("#trEdit").value },
      });
      toast("Transcrição atualizada");
      viewVideo(id);
    } catch (e) {
      toast(e.message);
    }
  };

  $("#del").onclick = async () => {
    await api("/videos/" + id, { method: "DELETE" });
    toast("Vídeo excluído");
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
            toast(err.message);
            break;
          }
        }
      }
      if (started) {
        if (!CLIP_VIEW_MODE.has(id)) CLIP_VIEW_MODE.set(id, "grid");
        toast(`${started} renderizações iniciadas`);
      } else {
        toast("Não foi possível iniciar as renderizações");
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
  const side = pct < 35 ? "esquerda" : pct > 65 ? "direita" : "centro";
  return `${pct}% (${side})`;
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
  const fallback = I18N.tr("Exemplo de legenda aqui").split(/\s+/).filter(Boolean);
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
            : `<div class="live-stage-placeholder"><span>Prévia 9:16</span></div>`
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
  const text = warnings.map((w) => I18N.tr(String(w))).join(" · ");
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
      <button type="button" class="clip-warn-btn" data-warn-btn aria-label="${esc(I18N.tr("Ver aviso"))}" aria-expanded="${startOpen ? "true" : "false"}" title="${esc(text)}">!</button>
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
          <div class="cutso-seek" data-vp="seek" role="slider" tabindex="0" aria-label="Progresso do vídeo" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
            <div class="cutso-seek-track">
              <div class="cutso-seek-fill" data-vp="fill"></div>
            </div>
          </div>
          <span class="cutso-player-time num" data-vp="time">0:00 / ${fmt(knownDur)}</span>
        </div>
        <div class="cutso-player-controls">
          <button type="button" class="cutso-vp-btn" data-vp="rw" aria-label="Voltar 5 segundos" title="Voltar 5 segundos">${VP_ICONS.rw}</button>
          <button type="button" class="cutso-vp-btn is-primary" data-vp="play" aria-label="Reproduzir" title="Reproduzir">${VP_ICONS.play}</button>
          <button type="button" class="cutso-vp-btn" data-vp="fw" aria-label="Avançar 5 segundos" title="Avançar 5 segundos">${VP_ICONS.fw}</button>
          <button type="button" class="cutso-vp-btn" data-vp="mute" aria-label="Silenciar" title="Silenciar" aria-pressed="false">${VP_ICONS.vol}</button>
          <button type="button" class="cutso-vp-btn" data-vp="fs" aria-label="Tela cheia" title="Tela cheia" aria-pressed="false">${VP_ICONS.fsEnter}</button>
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
        const lbl = I18N.tr(playing ? "Pausar" : "Reproduzir");
        playBtn.setAttribute("aria-label", lbl);
        playBtn.title = lbl;
      }
      if (muteBtn) {
        const isMuted = Boolean(video.muted || video.volume === 0);
        muteBtn.innerHTML = isMuted ? VP_ICONS.muted : VP_ICONS.vol;
        muteBtn.setAttribute("aria-pressed", isMuted ? "true" : "false");
        const lbl = I18N.tr(isMuted ? "Ativar som" : "Silenciar");
        muteBtn.setAttribute("aria-label", lbl);
        muteBtn.title = lbl;
      }
      if (fsBtn) {
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        const inFs = fsEl === wrap || fsEl === video;
        fsBtn.innerHTML = inFs ? VP_ICONS.fsExit : VP_ICONS.fsEnter;
        fsBtn.setAttribute("aria-pressed", inFs ? "true" : "false");
        const lbl = I18N.tr(inFs ? "Sair da tela cheia" : "Tela cheia");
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

function clipCard(c, v, viewMode = "full", isModal = false) {
  const d = c.end - c.start;
  if (viewMode === "grid" && !isModal) {
    return `
      <div class="clip-grid-card" id="c${c.id}">
        <div class="clip-grid-head">
          <span class="score-box sm">${c.score ?? "-"}</span>
          <div class="grow" style="min-width:0">
            <div class="clip-grid-title" data-grid-title data-no-i18n>${esc(c.title || "Corte")}</div>
            <div class="meta-line" style="margin-top:2px;font-size:11.5px">
              <span class="num" data-times>${fmt(c.start)}–${fmt(c.end)} (${Math.round(d)} s)</span>
            </div>
          </div>
        </div>
        <div class="clip-grid-status" data-grid-status>
          <span class="mut">Não renderizado</span>
        </div>
        <div class="render-preview-box" data-r>
          <div class="clip-grid-stage empty">
            <div style="font-weight:600;color:var(--fg);font-size:13px">Prévia 9:16</div>
            <div class="mut" style="font-size:12px">O processamento e o vídeo aparecerão aqui.</div>
          </div>
        </div>
        <div class="clip-grid-foot">
          <div class="clip-grid-actions" data-grid-publish hidden></div>
          <div class="clip-grid-actions">
            <button type="button" class="btn ghost sm" data-edit-clip="${c.id}">Editar</button>
            <button type="button" class="btn sm" data-a="render-quick">Renderizar</button>
          </div>
        </div>
      </div>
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
                 <div class="clip-editor-title" data-card-title data-no-i18n>${esc(c.title || "Corte")}</div>
               </div>
               <div class="clip-editor-head-meta">
                 <span class="mut num" data-times>${fmt(c.start)}–${fmt(c.end)} (${Math.round(d)} s)</span>
                 <span class="mut" aria-hidden="true">·</span>
                 <span class="status-text mut" data-head-status>Não renderizado</span>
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
            <span class="mut">Não renderizado</span>
            <span class="num">${fmt(Math.max(0, d))}</span>
          </div>
          <div class="mut" data-title-dur-note style="font-size:11.5px" hidden>Título aparece só nos primeiros 4s</div>
        </div>

        <div class="clip-editor-controls">
          <div class="seg-tabs editor-step-tabs" role="tablist">
            <button type="button" class="seg-tab ${activeTab === "cut" ? "active" : ""}" data-etab="cut" role="tab" aria-selected="${activeTab === "cut"}">1. Trecho</button>
            <button type="button" class="seg-tab ${activeTab === "look" ? "active" : ""}" data-etab="look" role="tab" aria-selected="${activeTab === "look"}">2. Visual</button>
            <button type="button" class="seg-tab ${activeTab === "post" ? "active" : ""}" data-etab="post" role="tab" aria-selected="${activeTab === "post"}">3. Publicação</button>
          </div>

          <div class="editor-tab-panel" data-epanel="cut" ${activeTab === "cut" ? "" : "hidden"}>
            <p class="mut" style="margin:0">Escolha onde o corte começa e termina.</p>
            <div class="times-grid">
              <div>
                <label class="field-label" style="margin-top:0">Início (segundos)</label>
                <input class="field num" data-f="start" type="number" step="0.1" value="${c.start}">
                <div class="mut" style="margin-top:5px;font-size:12px"><span>no vídeo:</span> <span class="num" data-start-clock>${fmt(c.start)}</span></div>
              </div>
              <div>
                <label class="field-label" style="margin-top:0">Fim (segundos)</label>
                <input class="field num" data-f="end" type="number" step="0.1" value="${c.end}">
                <div class="mut" style="margin-top:5px;font-size:12px"><span>no vídeo:</span> <span class="num" data-end-clock>${fmt(c.end)}</span></div>
              </div>
            </div>
            <div class="clip-summary-row">
              <span>Duração do corte</span>
              <strong style="color:var(--acc)" data-cut-duration>${
                durSecs > 0
                  ? `<span class="num">${durSecs}</span> <span>segundos</span>`
                  : `<span class="status-text bad">o fim precisa ser depois do início</span>`
              }</strong>
            </div>
            ${
              c.reason
                ? `<div class="clip-reason-note"><strong>Por que este trecho:</strong> <span data-no-i18n>${esc(c.reason)}</span></div>`
                : ""
            }
          </div>

          <div class="editor-tab-panel" data-epanel="look" ${activeTab === "look" ? "" : "hidden"}>
            <div class="framing-section">
              <h3 class="framing-title">Enquadramento</h3>
              <div class="framing-grid">
                <select class="field" data-o="smart_framing" aria-label="Enquadramento inteligente">
                  <option value="" ${clipSmartFraming === "" ? "selected" : ""}>Padrão do vídeo (${videoSmartFraming === "auto" ? "inteligente" : "manual"})</option>
                  <option value="auto" ${clipSmartFraming === "auto" ? "selected" : ""}>Enquadramento inteligente</option>
                  <option value="off" ${clipSmartFraming === "off" ? "selected" : ""}>Enquadramento manual</option>
                </select>
                <select class="field" data-o="mode" aria-label="Formato do recorte" ${autoFraming ? "disabled" : ""}>
                  <option value="fill" ${defMode === "fill" ? "selected" : ""}>Recortar ao centro 9:16</option>
                  <option value="blur" ${defMode === "blur" ? "selected" : ""}>Inteiro com fundo desfocado</option>
                </select>
              </div>
              <div data-crop-wrap>
                <label class="field-label" style="margin-top:0">Posição horizontal do recorte: <span class="num" data-croplbl>${formatCropLabel(defCropX)}</span></label>
                <input type="range" data-o="crop_x" min="0" max="1" step="0.05" value="${defCropX}">
              </div>
              <div class="mut" data-framing-note style="font-size:12px" hidden></div>
            </div>

            <div class="option-rows">
              <div class="option-row">
                <input type="checkbox" data-o="captions" hidden ${defCaps ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="captions" aria-pressed="${defCaps ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>Legenda</span>
                </button>
                <div class="option-controls ${defCaps ? "" : "is-off"}" data-group="captions">
                  <select class="field" data-o="caption_style" aria-label="Estilo da legenda" ${defCaps ? "" : "disabled"}>
                    <option value="yellow" ${defStyle === "yellow" ? "selected" : ""}>Amarela</option>
                    <option value="white" ${defStyle === "white" ? "selected" : ""}>Branca</option>
                    <option value="violet" ${defStyle === "violet" ? "selected" : ""}>Lavanda</option>
                  </select>
                  <select class="field" data-o="caption_size" aria-label="Tamanho da legenda" ${defCaps ? "" : "disabled"}>
                    <option value="sm" ${defSize === "sm" ? "selected" : ""}>Pequena</option>
                    <option value="md" ${defSize === "md" ? "selected" : ""}>Média</option>
                    <option value="lg" ${defSize === "lg" ? "selected" : ""}>Grande</option>
                    <option value="xl" ${defSize === "xl" ? "selected" : ""}>Extra Grande</option>
                  </select>
                  <input type="checkbox" data-o="uppercase" hidden ${defUpper ? "checked" : ""}>
                  <button type="button" class="aa-btn" data-switch="uppercase" aria-pressed="${defUpper ? "true" : "false"}" title="Caixa alta" ${defCaps ? "" : "disabled"}>AA</button>
                </div>
              </div>

              <div class="option-row">
                <input type="checkbox" data-o="show_title" hidden ${defShowTitle ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="show_title" aria-pressed="${defShowTitle ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>Título</span>
                </button>
                <div class="option-controls ${defShowTitle ? "" : "is-off"}" data-group="show_title">
                  <select class="field" data-o="title_position" aria-label="Posição do título" ${defShowTitle ? "" : "disabled"}>
                    <option value="top" ${defTitlePos === "top" ? "selected" : ""}>Topo</option>
                    <option value="center" ${defTitlePos === "center" ? "selected" : ""}>Centro</option>
                    <option value="bottom" ${defTitlePos === "bottom" ? "selected" : ""}>Embaixo</option>
                  </select>
                  <select class="field" data-o="title_duration" aria-label="Duração do título" ${defShowTitle ? "" : "disabled"}>
                    <option value="always" ${defTitleDur === "always" ? "selected" : ""}>Vídeo todo</option>
                    <option value="start" ${defTitleDur === "start" ? "selected" : ""}>Só no começo</option>
                  </select>
                  <select class="field" data-o="title_background" aria-label="Fundo do título" ${defShowTitle ? "" : "disabled"}>
                    <option value="none" ${defTitleBg === "none" ? "selected" : ""}>Sem fundo</option>
                    <option value="dark" ${defTitleBg === "dark" ? "selected" : ""}>Faixa escura</option>
                    <option value="accent" ${defTitleBg === "accent" ? "selected" : ""}>Cor da legenda</option>
                  </select>
                </div>
              </div>

              <div class="option-row">
                <input type="checkbox" data-o="show_credits" hidden ${defShowCredits ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="show_credits" aria-pressed="${defShowCredits ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>Créditos</span>
                </button>
                <div class="option-controls ${defShowCredits ? "" : "is-off"}" data-group="show_credits">
                  <input class="field" data-o="credits_text" value="${esc(defCreditsText)}" placeholder="Créditos (padrão: autor)" ${defShowCredits ? "" : "disabled"}>
                </div>
              </div>
            </div>
          </div>

          <div class="editor-tab-panel" data-epanel="post" ${activeTab === "post" ? "" : "hidden"}>
            <p class="mut" style="margin:0">Textos usados no título sobre o vídeo e na publicação.</p>
            <div>
              <label class="field-label" style="margin-top:0">Título</label>
              <input class="field" data-f="title" value="${esc(c.title)}">
            </div>
            <div>
              <label class="field-label" style="margin-top:0">Descrição</label>
              <textarea class="field" data-f="description" rows="3">${esc(c.description)}</textarea>
            </div>
            <div>
              <label class="field-label" style="margin-top:0">Hashtags</label>
              <input class="field" data-f="hashtags" value="${esc(c.hashtags)}">
            </div>
            <div class="clip-post-actions-box" data-render-actions></div>
          </div>
        </div>
      </div>

      <div class="clip-editor-foot">
        <button type="button" class="btn danger sm" data-a="delclip">Excluir corte</button>
        <span class="clip-foot-hint">Mudanças no visual ou no tempo pedem nova renderização</span>
        <button type="button" class="btn ghost sm" data-a="save">Salvar</button>
        <button type="button" class="btn sm" data-a="render">Renderizar 9:16</button>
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
          <h2 class="clip-editor-title">Editar corte</h2>
          <span class="mut" aria-hidden="true">·</span>
          <span class="status-text mut" data-head-status>Não renderizado</span>
          <span class="clip-warn-slot" data-head-warn hidden></span>
        </div>
        <button type="button" class="btn ghost sm" data-close-modal>Fechar</button>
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
  const titleDurNote = $("[data-title-dur-note]", el);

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
        framingNote.textContent = I18N.tr("No enquadramento inteligente, o recorte acompanha o rosto automaticamente.");
      } else if (effMode === "blur") {
        framingNote.hidden = false;
        framingNote.textContent = I18N.tr("No modo fundo desfocado, o vídeo inteiro aparece centralizado sem recorte lateral.");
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
          ? `<span class="num">${dur}</span> <span>${esc(I18N.tr("segundos"))}</span>`
          : `<span class="status-text bad">${esc(I18N.tr("o fim precisa ser depois do início"))}</span>`;
    }
    if (timesEl) timesEl.textContent = `${fmt(sVal)}–${fmt(eVal)} (${Math.max(0, dur)} s)`;
    if (cardTitleEl) cardTitleEl.textContent = (f.title || "").trim() || I18N.tr("Corte");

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
        const rawTitle = String(f.title || "").trim() || I18N.tr("Título do corte");
        prevTitleEl.textContent = o.uppercase ? rawTitle.toUpperCase() : rawTitle;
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
    if (titleDurNote) {
      titleDurNote.hidden = !(o.show_title && o.title_duration === "start");
    }

    if (prevCapEl) {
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
        const creditStr = String(o.credits_text || "").trim() || v.author || I18N.tr("Autor do vídeo");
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
          ${r.error ? `<div class="err" style="margin:0">${esc(r.error)}</div>` : ""}
        </div>`;
    }
    if (r.status === "queued") {
      return `
        <div class="render-slot-frame queued">
          <span class="status-text queue">${esc(queueStatusText({ ...r, queue_stage: "render" }))}</span>
          <div class="bar queued" style="width:100%;max-width:180px"><i style="width:100%"></i></div>
          <div class="mut" style="font-size:12px">Aguardando vaga na fila de renderização...</div>
        </div>`;
    }
    const rPct = Math.max(8, Math.min(99, Number(r.progress ?? 35)));
    return `
      <div class="render-slot-frame active">
        <span class="status-text warn"><span>${esc(statusText(r.status))}</span> <span aria-hidden="true">·</span> <span class="num">${rPct}%</span></span>
        <div class="bar" style="width:100%;max-width:180px"><i style="width:${rPct}%"></i></div>
        <div class="mut" style="font-size:12px">Gerando prévia 9:16...</div>
      </div>`;
  }

  function renderGridStage(r) {
    if (!r) {
      return `
        <div class="clip-grid-stage empty">
          <div style="font-weight:600;color:var(--fg);font-size:13px">Prévia 9:16</div>
          <div class="mut" style="font-size:12px">O processamento e o vídeo aparecerão aqui.</div>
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
          ${r.error ? `<div class="err" style="margin:0">${esc(r.error)}</div>` : ""}
        </div>`;
    }
    if (r.status === "queued") {
      return `
        <div class="clip-grid-stage queued">
          <span class="status-text queue">${esc(queueStatusText({ ...r, queue_stage: "render" }))}</span>
          <div class="bar queued" style="width:100%;max-width:180px"><i style="width:100%"></i></div>
          <div class="mut" style="font-size:12px">Aguardando vaga na fila de renderização...</div>
        </div>`;
    }
    const rPct = Math.max(8, Math.min(99, Number(r.progress ?? 35)));
    return `
      <div class="clip-grid-stage active">
        <span class="status-text warn"><span>${esc(statusText(r.status))}</span> <span aria-hidden="true">·</span> <span class="num">${rPct}%</span></span>
        <div class="bar" style="width:100%;max-width:180px"><i style="width:${rPct}%"></i></div>
        <div class="mut" style="font-size:12px">Gerando prévia 9:16...</div>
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
              ${r.error ? `<div class="err" style="margin:0">${esc(r.error)}</div>` : ""}
              ${
                r.status === "completed"
                  ? `${buildCutsoPlayerHtml(fileUrl(`/api/renders/${r.id}/file`), { preload: "none", duration: r.duration })}
                     <div class="row" style="justify-content:space-between;align-items:center">
                       <span class="mut num" style="font-size:11.5px">${fmt(r.duration)} · ${(r.size / 1e6).toFixed(1)} MB</span>
                     </div>
                     <div class="row">
                       <a class="btn ghost sm grow" href="${fileUrl(`/api/renders/${r.id}/file?download=true`)}">Baixar MP4</a>
                       <button class="btn sm grow" data-p="${r.id}">Agendar</button>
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
        const publishBar = $("[data-grid-publish]", el);
        const latest = rs[0] || null;
        if (qBtn) {
          if (latest?.status === "queued") {
            qBtn.disabled = true;
            qBtn.textContent = I18N.tr("Na fila");
          } else if (latest?.status === "processing") {
            qBtn.disabled = true;
            qBtn.textContent = I18N.tr("Renderizando...");
          } else if (latest?.status === "completed") {
            qBtn.disabled = false;
            qBtn.textContent = I18N.tr("Re-renderizar");
          } else {
            qBtn.disabled = false;
            qBtn.textContent = I18N.tr("Renderizar");
          }
        }
        if (statusBar) {
          if (!latest) {
            statusBar.innerHTML = `<span class="mut">Não renderizado</span>`;
          } else if (latest.status === "completed") {
            statusBar.innerHTML = `
              <div class="row" style="gap:6px;min-width:0">
                <span class="status-text ok">${esc(statusText(latest.status))}</span>
                <span class="clip-warn-slot" data-grid-warn hidden></span>
              </div>
              <span class="mut num">${fmt(latest.duration)} · ${(latest.size / 1e6).toFixed(1)} MB</span>`;
            renderWarnSlot($("[data-grid-warn]", statusBar), c.id, latest, true);
          } else if (latest.status === "queued") {
            statusBar.innerHTML = `<span class="status-text queue">${esc(queueStatusText({ ...latest, queue_stage: "render" }))}</span>`;
          } else if (latest.status === "failed") {
            statusBar.innerHTML = `<span class="status-text bad">${esc(statusText(latest.status))}</span>`;
          } else {
            const rPct = Math.max(8, Math.min(99, Number(latest.progress ?? 35)));
            statusBar.innerHTML = `<span class="status-text warn"><span>${esc(statusText(latest.status))}</span> <span aria-hidden="true">·</span> <span class="num">${rPct}%</span></span>`;
          }
        }
        if (publishBar) {
          if (latest?.status === "completed") {
            publishBar.hidden = false;
            publishBar.innerHTML = `
              <a class="btn ghost sm" href="${fileUrl(`/api/renders/${latest.id}/file?download=true`)}">Baixar MP4</a>
              <button type="button" class="btn sm" data-p="${latest.id}">Agendar</button>`;
            $("[data-p]", publishBar).onclick = () => openSchedule(latest.id, c);
          } else {
            publishBar.hidden = true;
            publishBar.innerHTML = "";
          }
        }
        box.innerHTML = renderGridStage(latest);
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
          headStatusEl.textContent = I18N.tr("Não renderizado");
        } else if (latest.status === "completed") {
          headStatusEl.className = "status-text ok";
          headStatusEl.textContent = I18N.tr(statusText(latest.status));
        } else if (latest.status === "queued") {
          headStatusEl.className = "status-text queue";
          headStatusEl.textContent = I18N.tr(queueStatusText({ ...latest, queue_stage: "render" }));
        } else if (latest.status === "failed") {
          headStatusEl.className = "status-text bad";
          headStatusEl.textContent = I18N.tr(statusText(latest.status));
        } else {
          const rPct = Math.max(8, Math.min(99, Number(latest.progress ?? 35)));
          headStatusEl.className = "status-text warn";
          headStatusEl.textContent = `${I18N.tr(statusText(latest.status))} · ${rPct}%`;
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
          metaEl.innerHTML = `<span>${esc(I18N.tr("Prévia ao vivo"))}</span><span class="num">${fmt(clipDur)}</span>`;
        }
        if (actionsEl) {
          actionsEl.hidden = false;
          actionsEl.innerHTML = `
            <div class="clip-post-actions-row">
              <button type="button" class="btn sm" disabled>Agendar publicação</button>
              <button type="button" class="btn ghost sm" disabled>Baixar MP4</button>
            </div>
            <div class="mut" style="font-size:12px">Renderize o corte 9:16 para liberar o agendamento e o download.</div>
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
          <button type="button" class="seg-tab ${activeTab === "render" ? "active" : ""}" data-rtab="render">Renderizado</button>
          <button type="button" class="seg-tab ${activeTab === "preview" ? "active" : ""}" data-rtab="preview">Prévia visual</button>
          ${older.length > 0 ? `<button type="button" class="seg-tab ${activeTab === "history" ? "active" : ""}" data-rtab="history">Anteriores (${older.length})</button>` : ""}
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
              <button type="button" class="btn sm" data-p="${latest.id}">Agendar publicação</button>
              <a class="btn ghost sm" href="${fileUrl(`/api/renders/${latest.id}/file?download=true`)}">Baixar MP4</a>
            </div>
          `;
          $("[data-p]", actionsEl).onclick = () => openSchedule(latest.id, { ...c, ...fields() });
        } else {
          actionsEl.innerHTML = `
            <div class="clip-post-actions-row">
              <button type="button" class="btn sm" disabled>Agendar publicação</button>
              <button type="button" class="btn ghost sm" disabled>Baixar MP4</button>
            </div>
            <div class="mut" style="font-size:12px">Renderize o corte 9:16 para liberar o agendamento e o download.</div>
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
      toast(e.message);
    }
  }

  const editBtn = $("[data-edit-clip]", el);
  if (editBtn) {
    editBtn.onclick = () => {
      openClipEditModal(c, v, tr, () => {
        const cardEl = document.getElementById("c" + c.id) || el;
        if (!document.body.contains(cardEl)) return;
        const titleEl = $("[data-grid-title]", cardEl);
        if (titleEl) titleEl.textContent = c.title || "Corte";
        const timesEl = $("[data-times]", cardEl);
        if (timesEl) timesEl.textContent = `${fmt(c.start)}–${fmt(c.end)} (${Math.round(c.end - c.start)} s)`;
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
      timesEl.textContent = `${fmt(c.start)}–${fmt(c.end)} (${Math.round(c.end - c.start)} s)`;
    }
    modalCtx?.onSync?.();
    if (showSavedFeedback && saveBtn) {
      clearTimeout(saveBtn._savedTimer);
      saveBtn.textContent = I18N.tr("Salvo ✓");
      saveBtn._savedTimer = setTimeout(() => {
        if (document.body.contains(saveBtn)) {
          saveBtn.textContent = I18N.tr("Salvar");
        }
      }, 2000);
    }
  };

  if (saveBtn) {
    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      saveBtn.textContent = I18N.tr("Salvando...");
      try {
        await saveClipState(true);
        toast("Corte salvo");
      } catch (e) {
        saveBtn.textContent = I18N.tr("Salvar");
        toast(e.message);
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
        toast("Renderização iniciada");
        renders();
        modalCtx?.onSync?.();
      } catch (e) {
        toast(e.message);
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
        toast("Renderização iniciada");
        renders();
      } catch (e) {
        toast(e.message);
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
        toast("Corte excluído");
        if (modalCtx?.onDelete) modalCtx.onDelete();
        else viewVideo(v.id);
      } catch (e) {
        toast(e.message);
        delClipBtn.disabled = false;
      }
    };
  }

  renders();
}

// ---------- exportados ----------
async function viewExports() {
  renderShell("exports", "Exportados");
  const rs = await api("/renders");
  if (!rs.length) {
    app.innerHTML = `<div class="empty-state">
      <p style="margin:0 0 8px;color:var(--fg);font-weight:600">Nenhum vídeo exportado ainda.</p>
      <p class="mut" style="margin:0 0 14px">Abra um projeto em Cortar vídeo e clique em Renderizar 9:16.</p>
      <a class="btn" href="#/">Ir para Cortar vídeo</a>
    </div>`;
    return;
  }

  app.innerHTML = `
    <div class="section-bar">
      <h2 class="section-title">Vídeos renderizados (${rs.length})</h2>
    </div>
    <div class="exports-grid">
      ${rs
        .map(
          (r) => `
        <div class="card render-preview-box">
          <div>
            <div class="project-title">${esc(r.clip_title || "Corte")}</div>
            <div class="meta-line" style="margin-top:4px">
              <span class="status-text ${r.status === "completed" ? "ok" : r.status === "failed" ? "bad" : r.status === "queued" ? "queue" : "warn"}">${
                esc(r.status === "queued" ? queueStatusText({ ...r, queue_stage: "render" }) : r.status === "processing" ? `${statusText(r.status)} (${Math.max(8, Math.min(99, Number(r.progress ?? 35)))}%)` : statusText(r.status))
              }</span>
              ${r.duration ? `<span aria-hidden="true">·</span><span class="num">${fmt(r.duration)}</span>` : ""}
              ${r.size ? `<span aria-hidden="true">·</span><span class="num">${(r.size / 1e6).toFixed(1)} MB</span>` : ""}
            </div>
          </div>
          ${
            r.status === "completed"
              ? `${buildCutsoPlayerHtml(fileUrl(`/api/renders/${r.id}/file`), { preload: "metadata", duration: r.duration })}
                 <div class="row">
                   <a class="btn ghost sm grow" href="${fileUrl(`/api/renders/${r.id}/file?download=true`)}">Baixar</a>
                   <a class="btn ghost sm" href="#/v/${r.video_id}">Abrir</a>
                   <button type="button" class="btn danger sm" data-del-render="${r.id}">Excluir</button>
                 </div>`
              : `${
                  r.error
                    ? `<div class="err">${esc(r.error)}</div>`
                    : r.status === "queued"
                      ? `<div class="bar queued"><i style="width:100%"></i></div>
                         <div class="mut" style="font-size:12px">Aguardando vaga na fila de renderização...</div>`
                      : `<div class="bar"><i style="width:${Math.max(8, Math.min(99, Number(r.progress ?? 35)))}%"></i></div>`
                }
                 <div class="row">
                   <a class="btn ghost sm grow" href="#/v/${r.video_id}">Abrir</a>
                   <button type="button" class="btn danger sm" data-del-render="${r.id}">Excluir</button>
                 </div>`
          }
        </div>`
        )
        .join("")}
    </div>
  `;

  wireCutsoPlayers(app);

  app.querySelectorAll("[data-del-render]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api("/renders/" + b.dataset.delRender, { method: "DELETE" });
        toast("Vídeo renderizado excluído");
        viewExports();
      } catch (err) {
        toast(err.message);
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
      <label class="field-label" style="margin:0">Canais do Postso (${chs.length})</label>
      <div class="row" style="gap:8px">
        <button type="button" class="btn ghost sm" data-ch-all style="padding:2px 8px;font-size:11.5px">Todos</button>
        <button type="button" class="btn ghost sm" data-ch-none style="padding:2px 8px;font-size:11.5px">Limpar</button>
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
    toast("Conecte uma conta primeiro");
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
      <h2>Agendar publicação</h2>
      <label class="field-label">Conta</label>
      <select class="field" id="ac">${accs.map((a) => `<option value="${a.id}">${esc(a.label)} (${esc(a.provider === "postiz" && a.channels?.length ? `${a.channels.length} canais` : a.provider)})</option>`).join("")}</select>
      <div id="acChannels" hidden></div>
      <label class="field-label">Título</label>
      <input class="field" id="ti" value="${esc(clip.title)}">
      <label class="field-label">Legenda</label>
      <textarea class="field" id="de" rows="3">${esc((clip.description || "") + "\n\n" + (clip.hashtags || ""))}</textarea>
      <label class="field-label">Data e hora</label>
      <input class="field" id="wh" type="datetime-local" value="${nowStr}">
      <div class="row" style="margin-top:16px">
        <button class="btn" id="ok">Agendar</button>
        <button class="btn ghost" id="now">Publicar agora</button>
        <button class="btn ghost" id="x">Cancelar</button>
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
      toast("Publicação agendada");
    } catch (e) {
      toast(e.message);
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

async function viewAccounts() {
  renderShell("accounts", "Contas conectadas");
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
          <h2 style="margin:0">${esc(p.name)}</h2>
        </div>
        <div class="mut" style="margin-bottom:10px">${esc(p.notes)}</div>
        <label class="field-label">Nome da conta</label>
        <input class="field" id="lb" value="${esc(isPostiz ? "Postso" : SHORT_NAMES[p.id] || p.name)}">
        ${p.fields
          .map(
            (f) => `<label class="field-label">${esc(f.label)}</label>
          <input class="field ${f.secret ? "secret-input" : ""}" data-k="${f.key}" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" placeholder="${esc(f.help || "")}">`
          )
          .join("")}
        ${
          p.id === "webhook"
            ? `<label class="field-label">Rede</label>
             <select class="field" id="nw">${p.networks.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("")}</select>`
            : ""
        }
        <div class="err" id="er"></div>
        <div class="row" style="margin-top:16px">
          <button class="btn" id="ok">${isPostiz ? "Conectar e sincronizar" : "Salvar"}</button>
          <button class="btn ghost" id="x">Cancelar</button>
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
      if (isPostiz) btn.textContent = "Sincronizando...";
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
            ? `Postso conectado (${res.channels.length} canais)`
            : "Conta conectada"
        );
        viewAccounts();
      } catch (e) {
        $("#er", dlg).textContent = e.message;
        btn.disabled = false;
        btn.textContent = isPostiz ? "Conectar e sincronizar" : "Salvar";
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
          <h2 style="margin:0">${esc(p.name)}</h2>
        </div>
        <p class="mut" style="margin:0 0 12px">${esc(p.notes)}</p>
        <div class="mut" style="margin-bottom:14px">
          Campos necessários: ${p.fields.map((f) => `<strong style="color:var(--fg)">${esc(f.label)}</strong>`).join(", ")}
        </div>
        <div class="row">
          <button class="btn" id="connFromInfo">Conectar</button>
          <button class="btn ghost" id="closeInfo">Fechar</button>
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
      <h2>${accs.length ? `Contas conectadas (${accs.length})` : "Nenhuma conta conectada."}</h2>
      <div class="mut">${
        accs.length
          ? "Clique em uma rede abaixo para adicionar outra conta ou gerencie suas conexões."
          : "Escolha uma rede abaixo para conectar a primeira."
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
                        ? `${a.channels.length} canais sincronizados`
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
                  ${a.provider === "postiz" ? `<button class="btn ghost sm" data-sync="${a.id}">↻ Sincronizar</button>` : ""}
                  <button class="btn danger sm" data-del="${a.id}">Remover</button>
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
              ? `${totalCount} contas conectadas`
              : directCount === 1
                ? "1 conta conectada"
                : directCount > 1
                  ? `${directCount} contas conectadas`
                  : postsoCount > 0
                    ? `${postsoCount} via Postso`
                    : "0 de 1 conta";
          return `
          <div class="network-card ${totalCount ? "connected" : ""}" data-add="${p.id}" role="button" tabindex="0">
            <button type="button" class="net-info-btn" data-info="${p.id}" aria-label="Informações" title="Requisitos da API">i</button>
            <div class="net-icon">${PLATFORM_ICONS[p.id] || ""}</div>
            <div class="net-name">${esc(SHORT_NAMES[p.id] || p.name)}</div>
            <div class="net-sub ${totalCount ? "ok" : ""}">${esc(subText)}</div>
          </div>`;
        })
        .join("")}
    </div>

    <div style="margin-top:24px">
      <div class="mut" style="font-weight:600;margin-bottom:10px">Publicação externa (opcional)</div>
      <div class="ext-grid">
        ${extProvs
          .map(
            (p) => `
          <div class="ext-card">
            <div class="grow">
              <div style="font-weight:600;margin-bottom:2px">${esc(p.name)}</div>
              <div class="mut" style="font-size:12px">${esc(p.notes)}</div>
            </div>
            <button class="btn ghost sm" data-add="${p.id}">Conectar</button>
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
      toast("Conta removida");
      viewAccounts();
    };
  });

  app.querySelectorAll("[data-sync]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      b.disabled = true;
      try {
        const res = await api(`/accounts/${b.dataset.sync}/sync`, { method: "POST" });
        toast(`Postso sincronizado (${res.channels?.length || 0} canais)`);
        viewAccounts();
      } catch (err) {
        toast(err.message);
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
    toast("Conecte uma conta primeiro");
    location.hash = "#/accounts";
    return;
  }
  const completed = renders.filter((r) => r.status === "completed");
  if (!completed.length) {
    toast("Renderize um corte 9:16 antes de agendar");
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
      <h2 style="margin-top:0">Novo post agendado</h2>
      <label class="field-label">Vídeo renderizado</label>
      <select class="field" id="agRend">${completed
        .map(
          (r) => `<option value="${r.id}">${esc(r.clip_title || "Corte")} (${fmt(r.duration)})</option>`
        )
        .join("")}</select>
      <label class="field-label">Conta</label>
      <select class="field" id="agAcc">${accs
        .map((a) => `<option value="${a.id}">${esc(a.label)} (${esc(a.provider === "postiz" && a.channels?.length ? `${a.channels.length} canais` : SHORT_NAMES[a.provider] || a.provider)})</option>`)
        .join("")}</select>
      <div id="agChannels" hidden></div>
      <label class="field-label">Título</label>
      <input class="field" id="agTi" value="${esc(completed[0].clip_title || "")}">
      <label class="field-label">Legenda</label>
      <textarea class="field" id="agDe" rows="2"></textarea>
      <label class="field-label">Data e hora</label>
      <input class="field" id="agWh" type="datetime-local" value="${defaultDt}">
      <div class="row" style="margin-top:16px">
        <button class="btn" id="agOk">Agendar</button>
        <button class="btn ghost" id="agNow">Publicar agora</button>
        <button class="btn ghost" id="agX">Cancelar</button>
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
      toast("Publicação agendada");
      viewPosts();
    } catch (e) {
      toast(e.message);
    }
  };
  $("#agOk", dlg).onclick = () => send(new Date($("#agWh", dlg).value).getTime() / 1000);
  $("#agNow", dlg).onclick = () => send(null);
  $("#agX", dlg).onclick = () => dlg.remove();
}

async function viewPosts() {
  renderShell("posts", "Agenda de publicações");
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
  const loc = I18N.locale();

  let cells = [];
  let rangeTitle = "";
  if (AGENDA_STATE.gran === "week") {
    const sun = new Date(cursor);
    sun.setDate(cursor.getDate() - cursor.getDay());
    const sat = new Date(sun);
    sat.setDate(sun.getDate() + 6);
    const fmtShort = (dt) =>
      dt.toLocaleDateString(loc, { day: "numeric", month: "short" });
    rangeTitle = `${fmtShort(sun)} – ${fmtShort(sat)}`;
    for (let i = 0; i < 7; i++) {
      const d = new Date(sun);
      d.setDate(sun.getDate() + i);
      cells.push({ date: d, inMonth: true });
    }
  } else {
    const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
    const last = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);
    rangeTitle = first.toLocaleDateString(loc, { month: "long", year: "numeric" });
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
          <button type="button" class="cal-icon-btn" id="calPrev" aria-label="Anterior">‹</button>
          <span class="cal-range-title" data-no-i18n>${esc(rangeTitle)}</span>
          <button type="button" class="cal-icon-btn" id="calNext" aria-label="Próximo">›</button>
          <button type="button" class="btn ghost sm" id="calToday">Hoje</button>
        </div>
        <div class="seg-tabs">
          <button type="button" class="seg-tab ${AGENDA_STATE.gran === "month" ? "active" : ""}" data-gran="month">Mês</button>
          <button type="button" class="seg-tab ${AGENDA_STATE.gran === "week" ? "active" : ""}" data-gran="week">Semana</button>
        </div>
      </div>

      <div class="cal-weekdays">
        ${["DOM", "SEG", "TER", "QUA", "QUI", "SEX", "SÁB"].map((w) => `<div class="cal-wd">${w}</div>`).join("")}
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
                  const tm = new Date(p.scheduled_at * 1000).toLocaleTimeString(loc, {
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
                      <strong>${esc(p.title || "Sem título")}</strong>
                      <div class="meta-line" style="margin-top:3px">
                        <span>${esc(SHORT_NAMES[p.provider] || p.provider)}</span>
                        <span aria-hidden="true">·</span>
                        <span class="num">${new Date(p.scheduled_at * 1000).toLocaleTimeString(loc, {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}</span>
                        <span aria-hidden="true">·</span>
                        <span class="status-text ${p.status === "published" ? "ok" : p.status === "failed" ? "bad" : "warn"}">${esc(statusText(p.status))}</span>
                      </div>
                      ${p.error ? `<div class="err">${esc(p.error)}</div>` : ""}
                    </div>
                    ${
                      p.status === "scheduled"
                        ? `<button class="btn danger sm" data-c="${p.id}">Cancelar</button>`
                        : p.status === "failed" || p.status === "cancelled"
                          ? `<button class="btn danger sm" data-rm="${p.id}">Remover</button>`
                          : ""
                    }
                  </div>`
                  )
                  .join("")}
              </div>`
            : `<div class="cal-empty">
                <div style="color:var(--mut)">${ICONS.calendar}</div>
                <div style="font-weight:600;color:var(--fg)">Nada agendado para este dia.</div>
                <button type="button" class="btn" id="emptyNewPost">+ Novo post</button>
              </div>`
        }
      </div>
    </div>
  `;

  const renderDraftsBody = () => `
    <div class="settings-compact">
      <div class="compact-card">
        <div class="section-bar" style="margin-bottom:10px">
          <h2 style="margin:0">Cortes renderizados prontos para agendar (${readyRenders.length})</h2>
        </div>
        ${
          readyRenders.length
            ? readyRenders
                .map(
                  (r) => `<div class="list-item">
                    <div>
                      <strong>${esc(r.clip_title || "Corte")}</strong>
                      <div class="mut num">${fmt(r.duration)} · ${(r.size / 1e6).toFixed(1)} MB</div>
                    </div>
                    <button class="btn sm" data-sched="${r.id}">+ Novo post</button>
                  </div>`
                )
                .join("")
            : `<div class="mut">Nenhum render pendente de agendamento. Renderize cortes em Exportados ou Cortar vídeo.</div>`
        }
      </div>
      ${
        mcpDrafts.length
          ? `<div class="compact-card">
              <h2 style="margin:0 0 10px">Rascunhos MCP (${mcpDrafts.length})</h2>
              ${mcpDrafts
                .map(
                  (v) => `<div class="list-item">
                    <div>
                      <strong>${esc(v.title || "Sem título")}</strong>
                      <div class="mut">${esc(v.author || "")} · <span class="num">${fmt(v.duration)}</span></div>
                    </div>
                    <a class="btn ghost sm" href="#/v/${v.id}">Abrir</a>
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
                 <button type="button" class="btn danger sm" id="clearFailedPosts">Remover falhos</button>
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
                <span class="num">${new Date(p.scheduled_at * 1000).toLocaleString(loc)}</span>
                <span aria-hidden="true">·</span>
                <span class="status-text ${p.status === "published" ? "ok" : p.status === "failed" ? "bad" : "warn"}">${esc(statusText(p.status))}</span>
              </div>
              ${p.error ? `<div class="err">${esc(p.error)}</div>` : ""}
              ${p.result ? `<div class="mut" style="margin-top:4px">${esc(JSON.parse(p.result).url || JSON.parse(p.result).note || "")}</div>` : ""}
            </div>
            ${
              p.status === "scheduled"
                ? `<button class="btn danger sm" data-c="${p.id}">Cancelar</button>`
                : p.status === "failed" || p.status === "cancelled"
                  ? `<button class="btn danger sm" data-rm="${p.id}">Remover</button>`
                  : ""
            }
          </div>
        </div>`
          )
          .join("")}</div>`
      : `<div class="empty-state">
           <p style="margin:0 0 8px;color:var(--fg);font-weight:600">Nenhuma publicação agendada.</p>
           <p class="mut" style="margin:0">Renderize um corte 9:16 e clique em + Novo post para publicar nas suas contas.</p>
         </div>`;

  app.innerHTML = `
    <div class="agenda-top">
      <div class="seg-tabs">
        <button type="button" class="seg-tab ${AGENDA_STATE.tab === "calendar" ? "active" : ""}" data-agtab="calendar">Calendário</button>
        <button type="button" class="seg-tab ${AGENDA_STATE.tab === "drafts" ? "active" : ""}" data-agtab="drafts">Rascunhos</button>
        <button type="button" class="seg-tab ${AGENDA_STATE.tab === "list" ? "active" : ""}" data-agtab="list">Fila (${ps.filter((x) => x.status === "scheduled").length})</button>
      </div>
      <button type="button" class="btn" id="newPostBtn">+ Novo post</button>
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
      toast("Agendamento cancelado");
      viewPosts();
    };
  });

  app.querySelectorAll("[data-rm]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api("/posts/" + b.dataset.rm + "?remove=true", { method: "DELETE" });
        toast("Post removido");
        viewPosts();
      } catch (err) {
        toast(err.message);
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
        toast("Posts falhos removidos");
        viewPosts();
      } catch (err) {
        toast(err.message);
        $("#clearFailedPosts").disabled = false;
      }
    };
  }
}

// ---------- configurações (compacta: Cookies + IA + MCP + Motores) ----------
let COOKIE_EDITOR_OPEN = false;
let AI_EDITOR_OPEN = false;
let ADMIN_COOKIE_EDITOR_OPEN = false;
let ADMIN_AI_EDITOR_OPEN = false;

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
  const countTxt = total === 1 ? "1 tarefa ativa" : `${total} tarefas ativas`;
  const breakdownTxt = `${vids} ${vids === 1 ? "vídeo" : "vídeos"} · ${rends} ${rends === 1 ? "render" : "renders"}`;

  let statusHtml = `<span class="status-text ok">Operação normal</span> · <span class="num">${esc(countTxt)}</span>`;
  if (s.maintenance_mode || s.shutting_down) {
    if (total === 0 && !s.shutting_down) {
      statusHtml = `<span class="status-text ok">Pronto para atualizar</span> · <span class="num">${esc(countTxt)}</span>`;
    } else {
      statusHtml = `<span class="status-text warn">Modo manutenção ativo</span> · <span class="num">${esc(countTxt)}</span> (${esc(breakdownTxt)})`;
    }
  } else if (total > 0) {
    statusHtml = `<span class="status-text ok">Operação normal</span> · <span class="num">${esc(countTxt)}</span> (${esc(breakdownTxt)})`;
  }

  const btnHtml = s.env_locked
    ? `<button class="btn ghost sm" type="button" disabled>Bloqueado por CUTSO_MAINTENANCE=1</button>`
    : s.maintenance_mode
      ? `<button class="btn ghost sm" type="button" id="toggleMaintBtn">Desativar modo manutenção</button>`
      : `<button class="btn sm" type="button" id="toggleMaintBtn">Ativar modo manutenção</button>`;

  return `
    <div class="cookie-row">
      <div>
        <div style="font-weight:700;font-size:15px">Atualização e manutenção do servidor</div>
        <div class="mut" style="margin-top:2px">${statusHtml}</div>
      </div>
      <div class="row" style="gap:8px">${btnHtml}</div>
    </div>
    <div class="mut" style="margin-top:8px;font-size:12px">
      Bloqueia novos envios e renders enquanto as tarefas em andamento finalizam. Ao reiniciar o servidor, etapas já concluídas (download, transcrição e renders na fila) são retomadas automaticamente.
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
      toast(next ? "Modo manutenção ativado" : "Modo manutenção desativado");
      if (next || Number(SYS_STATUS?.active_total || 0) > 0) {
        clearTimeout(maintPoll);
        maintPoll = setTimeout(() => void refreshSystemStatus(), 2500);
      }
    } catch (e) {
      toast(e.message);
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

async function viewSettings(freshToken = null) {
  renderShell("settings", "Configurações (MCP & Cookies)");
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
            Authorization: `Bearer ${freshToken?.token || I18N.tr("SEU_TOKEN_MCP_AQUI")}`,
          },
        },
      },
    },
    null,
    2
  );

  const showCookieBox = !cookies.configured || COOKIE_EDITOR_OPEN;
  const ytSummaryHtml = !cookies.configured
    ? `<span class="status-text warn">Não configurado</span> — cole abaixo ou envie cookies.txt (fallback se o servidor não tiver PO Token)`
    : cookies.source === "pot"
      ? `<span class="status-text ok">Ativo</span> · <strong>PO Token automático do servidor</strong> <span class="mut">(cookies pessoais opcionais como fallback)</span>`
      : cookies.source === "pot+web"
        ? `<span class="status-text ok">Ativo</span> · <strong>PO Token automático + fallback pessoal</strong> · <span class="num">${cookies.cookie_count}</span> cookies (${esc((cookies.domains || []).join(", "))})${cookies.updated_at ? ` · ${fmtDate(cookies.updated_at)}` : ""}`
        : cookies.source === "server"
          ? `<span class="status-text ok">Ativo</span> · <strong>Cookies padrão do servidor</strong> <span class="mut">(cookies pessoais opcionais como fallback)</span>`
          : cookies.source === "env"
            ? `<span class="status-text ok">Ativo</span> · <strong>Cookies do servidor</strong> · <span class="mono">.env</span>`
            : `<span class="status-text ok">Ativo</span> · <span class="num">${cookies.cookie_count}</span> cookies (${esc((cookies.domains || []).join(", "))})${cookies.updated_at ? ` · ${fmtDate(cookies.updated_at)}` : ""}`;
  const showAiBox = !ai.configured || AI_EDITOR_OPEN;
  const aiProviders = Array.isArray(ai.providers) ? ai.providers : [];
  const activeProv = aiProviders.find((p) => p.id === ai.provider) || aiProviders[0] || {
    id: "gemini",
    name: "Google Gemini",
    default_model: "gemini-2.5-flash",
    models: ["gemini-2.5-flash"],
    needs_base_url: false,
  };
  const aiSummaryHtml = !ai.configured
    ? `<span class="status-text warn">Não configurado</span> — configure Gemini, OpenAI, Claude, OpenRouter ou API compatível`
    : ai.source === "server"
      ? `<span class="status-text ok">Ativo</span> · <strong>IA padrão do servidor</strong>${ai.model ? ` <span class="mut">(${esc(ai.provider_name)} · <span class="mono">${esc(ai.model)}</span>)</span>` : ""}`
      : `<span class="status-text ok">Ativo</span> · <strong>${esc(ai.provider_name)}</strong>${ai.model ? ` · <span class="mono">${esc(ai.model)}</span>` : ""}${ai.api_key_hint ? ` · <span class="mono">${esc(ai.api_key_hint)}</span>` : ""}`;

  app.innerHTML = `
    <div class="settings-compact">
      <div class="compact-card">
        <div class="cookie-row">
          <div>
            <div style="font-weight:700;font-size:15px">Acesso ao YouTube</div>
            <div class="mut" style="margin-top:2px">${ytSummaryHtml}</div>
          </div>
          <div class="row" style="gap:8px">
            ${
              cookies.configured && !COOKIE_EDITOR_OPEN
                ? `<button class="btn ghost sm" type="button" id="editCookiesBtn">${cookies.source === "pot" || cookies.source === "server" || cookies.source === "env" ? "Usar meus cookies (fallback)" : "Alterar"}</button>`
                : ""
            }
            ${
              cookies.user_configured
                ? `<button class="btn danger sm" type="button" id="delCookies">Remover</button>`
                : ""
            }
          </div>
        </div>
        ${
          showCookieBox
            ? `<div style="margin-top:12px">
                 ${
                   cookies.pot_active
                     ? `<div class="mut" style="font-size:12px;margin-bottom:8px">O servidor já gera PO Tokens automaticamente. Só adicione seus cookies se precisar baixar vídeos restritos para sua conta.</div>`
                     : ""
                 }
                 <textarea class="field mono" id="cookieText" rows="2" placeholder="Cole aqui o cookies.txt ou cabeçalho Cookie: ... (salva automaticamente ao colar)"></textarea>
                 <div class="row" style="margin-top:8px">
                   <button class="btn sm" type="button" id="saveCookies">Salvar cookies</button>
                   <label class="btn ghost sm" style="margin:0;cursor:pointer">
                     Enviar .txt
                     <input type="file" id="cookieFile" accept=".txt" hidden>
                   </label>
                   ${cookies.configured ? `<button class="btn ghost sm" type="button" id="cancelCookies">Cancelar</button>` : ""}
                 </div>
               </div>`
            : ""
        }
      </div>

      <div class="compact-card">
        <div class="cookie-row">
          <div>
            <div style="font-weight:700;font-size:15px">IA para escolha de cortes</div>
            <div class="mut" style="margin-top:2px">${aiSummaryHtml}</div>
          </div>
          <div class="row" style="gap:8px">
            ${
              ai.configured && !AI_EDITOR_OPEN
                ? `${ai.source !== "server" ? `<button class="btn ghost sm" type="button" id="testAiQuick">Testar</button>` : ""}
                   <button class="btn ghost sm" type="button" id="editAiBtn">${ai.source === "server" ? "Usar minha chave" : "Alterar"}</button>`
                : ""
            }
            ${
              ai.configured && ai.source === "web"
                ? `<button class="btn danger sm" type="button" id="delAiBtn">Remover</button>`
                : ""
            }
          </div>
        </div>
        ${
          showAiBox
            ? `<div style="margin-top:12px">
                 <div class="settings-split" style="margin-top:0">
                   <div>
                     <label class="field-label" style="margin-top:0">Provedor</label>
                     <select class="field" id="aiProvider">
                       ${aiProviders
                         .map(
                           (p) => `<option value="${esc(p.id)}" ${p.id === activeProv.id ? "selected" : ""}>${esc(p.name)}</option>`
                         )
                         .join("")}
                     </select>
                   </div>
                   <div>
                     <label class="field-label" style="margin-top:0">Modelo</label>
                     <input class="field mono" id="aiModel" list="aiModelList" value="${esc(ai.model || activeProv.default_model)}" placeholder="${esc(activeProv.default_model)}">
                     <datalist id="aiModelList">
                       ${(activeProv.models || []).map((m) => `<option value="${esc(m)}">`).join("")}
                     </datalist>
                   </div>
                 </div>
                 <div id="aiBaseWrap" style="margin-top:10px;${activeProv.needs_base_url ? "" : "display:none"}">
                   <label class="field-label" style="margin-top:0">URL base da API (OpenAI-compatível)</label>
                   <input class="field mono" id="aiBaseUrl" value="${esc(ai.base_url || "")}" placeholder="${esc(activeProv.base_url_placeholder || "https://api.groq.com/openai/v1")}">
                 </div>
                 <div style="margin-top:10px">
                   <label class="field-label" style="margin-top:0">Chave de API</label>
                   <input class="field mono secret-input" id="aiKey" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" placeholder="${ai.source === "web" ? "Deixe em branco para manter a chave atual" : "Cole sua API key aqui..."}">
                 </div>
                 <div class="row" style="margin-top:10px">
                   <button class="btn sm" type="button" id="saveAiBtn">Salvar IA</button>
                   <button class="btn ghost sm" type="button" id="testAiBtn">Testar</button>
                   ${ai.configured ? `<button class="btn ghost sm" type="button" id="cancelAiBtn">Cancelar</button>` : ""}
                 </div>
               </div>`
            : ""
        }
      </div>

      <div class="compact-card">
        <div class="section-bar" style="margin-bottom:10px">
          <div>
            <h2 style="margin:0;font-size:15px">Servidor MCP (Model Context Protocol)</h2>
            <div class="mut" style="font-size:12px">Use a URL abaixo com OAuth auto-detect no Claude.ai ou gere um token Bearer.</div>
          </div>
          <button class="btn ghost sm" id="refreshMcp">↻ Atualizar</button>
        </div>

        <div class="settings-split">
          <div>
            <label class="field-label" style="margin-top:0">Endpoint MCP (OAuth 2.1)</label>
            <div class="row">
              <input class="field mono" readonly value="${esc(mcpUrl)}">
              <button class="btn ghost sm" id="copyUrl">Copiar URL</button>
            </div>
          </div>
          <div>
            <label class="field-label" style="margin-top:0">Gerar token Bearer</label>
            <div class="row">
              <input class="field" id="tokLabel" placeholder="Ex.: Claude Desktop, Cursor">
              <button class="btn sm" id="newTok">Gerar</button>
            </div>
          </div>
        </div>

        ${
          freshToken
            ? `<div style="margin-top:10px;padding:10px 12px;border:1px solid var(--acc);border-radius:10px;background:var(--acc-soft)">
                 <div style="font-weight:600;margin-bottom:6px;font-size:13px">Token criado (${esc(freshToken.label)}) — copie agora, não será exibido novamente:</div>
                 <div class="row">
                   <input class="field mono" readonly value="${esc(freshToken.token)}">
                   <button class="btn sm" id="copyNewTok">Copiar token</button>
                 </div>
               </div>`
            : ""
        }

        <div class="settings-split">
          <div>
            <label class="field-label" style="margin-top:4px">Tokens ativos (${mcp.tokens.length})</label>
            ${
              mcp.tokens.length
                ? mcp.tokens
                    .map(
                      (t) => `
                  <div class="list-item" style="padding:7px 0">
                    <div>
                      <strong>${esc(t.label)}</strong> <span class="mono mut">${esc(t.prefix)}</span>
                      <div class="mut" style="font-size:12px">Último uso: ${fmtDate(t.last_used_at)}</div>
                    </div>
                    <button class="btn danger sm" data-rev="${t.id}">Revogar</button>
                  </div>`
                    )
                    .join("")
                : `<div class="mut" style="font-size:12.5px">Nenhum token MCP criado ainda.</div>`
            }
          </div>
          <div>
            <label class="field-label" style="margin-top:4px">Clientes conectados (${mcp.sessions.length})</label>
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
                    <button class="btn danger sm" data-disc="${s.id}">Desconectar</button>
                  </div>`
                    )
                    .join("")
                : `<div class="mut" style="font-size:12.5px">Nenhuma sessão MCP ativa no momento.</div>`
            }
          </div>
        </div>

        <details style="margin-top:12px;padding-top:10px;border-top:1px solid var(--line)">
          <summary style="cursor:pointer;font-weight:600;font-size:13px">Configuração JSON e ferramentas MCP (24)</summary>
          <div style="margin-top:10px">
            <div class="row" style="justify-content:space-between;margin-bottom:6px">
              <span class="mut">JSON do cliente (MCP Apps + MCP Tasks + long-poll)</span>
              <button class="btn ghost sm" id="copyJson">Copiar JSON</button>
            </div>
            <pre class="code-box" id="mcpJson">${esc(sampleConfig)}</pre>
            <div class="mut" style="margin-top:8px;line-height:1.7;font-size:12px">
              <code class="mono">list_drafts</code>, <code class="mono">list_videos</code>, <code class="mono">delete_video</code>, <code class="mono">get_video_config_and_transcript</code>, <code class="mono">add_video_url</code>, <code class="mono">save_ai_clips</code>, <code class="mono">generate_clips_with_ai</code>, <code class="mono">transcribe_video</code>, <code class="mono">skip_transcription</code>, <code class="mono">update_transcript</code>, <code class="mono">list_clips</code>, <code class="mono">update_clip</code>, <code class="mono">delete_clip</code>, <code class="mono">render_clip</code>, <code class="mono">get_job_status</code>, <code class="mono">wait_for_video</code>, <code class="mono">wait_for_job</code>, <code class="mono">get_render_status</code>, <code class="mono">list_renders</code>, <code class="mono">delete_render</code>, <code class="mono">list_accounts</code>, <code class="mono">schedule_post</code>, <code class="mono">list_posts</code>, <code class="mono">delete_post</code>.
            </div>
          </div>
        </details>
      </div>

    </div>
  `;

  $("#copyUrl").onclick = () => copyText(mcpUrl, "URL MCP copiada");
  $("#copyJson").onclick = () => copyText(sampleConfig, "JSON copiado");
  $("#refreshMcp").onclick = () => viewSettings(freshToken);
  if ($("#copyNewTok")) {
    $("#copyNewTok").onclick = () => copyText(freshToken.token, "Token MCP copiado");
  }

  $("#newTok").onclick = async () => {
    try {
      const created = await api("/settings/mcp/tokens", {
        method: "POST",
        body: { label: $("#tokLabel").value || "Cliente MCP" },
      });
      toast("Token MCP criado");
      viewSettings(created);
    } catch (e) {
      toast(e.message);
    }
  };

  app.querySelectorAll("[data-rev]").forEach((b) => {
    b.onclick = async () => {
      await api("/settings/mcp/tokens/" + b.dataset.rev, { method: "DELETE" });
      toast("Token revogado");
      viewSettings();
    };
  });

  app.querySelectorAll("[data-disc]").forEach((b) => {
    b.onclick = async () => {
      await api("/settings/mcp/sessions/" + b.dataset.disc, { method: "DELETE" });
      toast("Sessão MCP desconectada");
      viewSettings();
    };
  });

  // --- AI Settings handlers ---
  if ($("#editAiBtn")) {
    $("#editAiBtn").onclick = () => {
      AI_EDITOR_OPEN = true;
      viewSettings(freshToken);
    };
  }
  if ($("#cancelAiBtn")) {
    $("#cancelAiBtn").onclick = () => {
      AI_EDITOR_OPEN = false;
      viewSettings(freshToken);
    };
  }
  if ($("#delAiBtn")) {
    $("#delAiBtn").onclick = async () => {
      await api("/settings/ai", { method: "DELETE" });
      AI_EDITOR_OPEN = false;
      await refreshConfig();
      toast("Configuração de IA removida");
      viewSettings();
    };
  }
  if ($("#testAiQuick")) {
    $("#testAiQuick").onclick = async () => {
      const btn = $("#testAiQuick");
      btn.disabled = true;
      btn.textContent = "Testando...";
      try {
        const res = await api("/settings/ai/test", { method: "POST", body: {} });
        toast(`API OK (${res.model} · ${res.latency_ms} ms)`);
      } catch (e) {
        toast(e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "Testar";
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
        AI_EDITOR_OPEN = false;
        await refreshConfig();
        toast("IA configurada no servidor");
        viewSettings(freshToken);
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
      }
    };
  }
  if ($("#testAiBtn")) {
    $("#testAiBtn").onclick = async () => {
      const btn = $("#testAiBtn");
      btn.disabled = true;
      btn.textContent = "Testando...";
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
        toast(`API OK (${res.model} · ${res.latency_ms} ms)`);
      } catch (e) {
        toast(e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "Testar";
      }
    };
  }

  async function saveCookiesRaw(raw) {
    const clean = String(raw || "").trim();
    if (!clean) {
      toast("Cole ou carregue o conteúdo do cookies.txt");
      return;
    }
    try {
      await api("/settings/cookies", { method: "PUT", body: { cookies: clean } });
      COOKIE_EDITOR_OPEN = false;
      await refreshConfig();
      toast("Cookies atualizados no servidor");
      viewSettings();
    } catch (e) {
      toast(e.message);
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
      toast("Cookies removidos");
      viewSettings();
    };
  }
}

// ---------- administração (somente admin) ----------
async function viewAdmin() {
  if (!isAdmin()) {
    return viewError(403, "Acesso restrito", "Esta área é exclusiva para administradores do site.");
  }
  renderShell("admin", "Administração");
  const data = await api("/admin/overview");
  if (data.system) SYS_STATUS = data.system;
  renderMaintBanner();

  const reg = data.registration || { open: true, env_locked: false };
  const users = Array.isArray(data.users) ? data.users : [];
  const whisper = data.whisper || {};
  const pot = data.pot || {};
  const serverCookies = data.server_cookies || { configured: false, source: "none", cookie_count: 0, domains: [], updated_at: null };
  const envDefaults = data.env_defaults || {};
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
  const showAdminAiBox = !defaultAi.configured || ADMIN_AI_EDITOR_OPEN;
  const adminAiSummary = !defaultAi.configured
    ? `<span class="status-text warn">Não configurado</span> — defina provedor, modelo e chave padrão para todos os usuários`
    : defaultAi.source === "env"
      ? `<span class="status-text ok">Ativo via .env</span> · <strong>${esc(defaultAi.provider_name)}</strong>${defaultAi.model ? ` · <span class="mono">${esc(defaultAi.model)}</span>` : ""}${defaultAi.api_key_hint ? ` · <span class="mono">${esc(defaultAi.api_key_hint)}</span>` : ""}`
      : `<span class="status-text ok">Ativo no painel</span> · <strong>${esc(defaultAi.provider_name)}</strong>${defaultAi.model ? ` · <span class="mono">${esc(defaultAi.model)}</span>` : ""}${defaultAi.api_key_hint ? ` · <span class="mono">${esc(defaultAi.api_key_hint)}</span>` : ""}`;

  const showAdminCookieBox = !serverCookies.configured || ADMIN_COOKIE_EDITOR_OPEN;
  const adminCookieSummary = !serverCookies.configured
    ? `<span class="status-text warn">Não configurado</span> — defina um cookies.txt geral para todos os usuários`
    : serverCookies.source === "env"
      ? `<span class="status-text ok">Ativo</span> · <strong>Cookies do servidor</strong> · <span class="mono">.env</span>`
      : `<span class="status-text ok">Ativo</span> · <span class="num">${serverCookies.cookie_count}</span> cookies (${esc((serverCookies.domains || []).join(", "))})${serverCookies.updated_at ? ` · ${fmtDate(serverCookies.updated_at)}` : ""}`;

  app.innerHTML = `
    <div class="settings-compact">
      <div class="compact-card" id="maintCard">
        ${renderMaintCardHtml(SYS_STATUS)}
      </div>

      <div class="compact-card">
        <div class="cookie-row" style="margin-bottom:12px">
          <div>
            <div style="font-weight:700;font-size:15px">Processamento simultâneo (filas)</div>
            <div class="mut" style="margin-top:2px">Defina quantos downloads, transcrições (Whisper) e renderizações rodam ao mesmo tempo no servidor (1 a 16).</div>
          </div>
          <button class="btn sm" type="button" id="saveConcurrencyBtn">Salvar limites</button>
        </div>
        <div class="conc-grid">
          <div class="conc-box">
            <label class="field-label" style="margin-top:0" for="admDlConc">Downloads simultâneos</label>
            <input class="field num" id="admDlConc" type="number" min="1" max="16" value="${esc(conc.download_concurrency)}">
            <div class="mut" style="font-size:12px;margin-top:6px"><span>Ativos:</span> <span class="num">${qStats.download?.active ?? 0}</span> <span aria-hidden="true">·</span> <span>Na fila:</span> <span class="num">${qStats.download?.waiting ?? 0}</span></div>
          </div>
          <div class="conc-box">
            <label class="field-label" style="margin-top:0" for="admTrConc">Transcrições simultâneas (Whisper)</label>
            <input class="field num" id="admTrConc" type="number" min="1" max="16" value="${esc(conc.transcribe_concurrency)}">
            <div class="mut" style="font-size:12px;margin-top:6px"><span>Ativos:</span> <span class="num">${qStats.transcribe?.active ?? 0}</span> <span aria-hidden="true">·</span> <span>Na fila:</span> <span class="num">${qStats.transcribe?.waiting ?? 0}</span></div>
          </div>
          <div class="conc-box">
            <label class="field-label" style="margin-top:0" for="admRnConc">Renderizações simultâneas</label>
            <input class="field num" id="admRnConc" type="number" min="1" max="16" value="${esc(conc.render_concurrency)}">
            <div class="mut" style="font-size:12px;margin-top:6px"><span>Ativos:</span> <span class="num">${qStats.render?.active ?? 0}</span> <span aria-hidden="true">·</span> <span>Na fila:</span> <span class="num">${qStats.render?.waiting ?? 0}</span></div>
          </div>
        </div>
      </div>

      <div class="compact-card">
        <div class="cookie-row">
          <div>
            <div style="font-weight:700;font-size:15px">IA padrão do servidor</div>
            <div class="mut" style="margin-top:2px">${adminAiSummary}</div>
          </div>
          <div class="row" style="gap:8px">
            ${
              defaultAi.configured && !ADMIN_AI_EDITOR_OPEN
                ? `<button class="btn ghost sm" type="button" id="testAdminAiQuick">Testar</button>
                   <button class="btn ghost sm" type="button" id="editAdminAiBtn">${defaultAi.source === "env" ? "Substituir no painel" : "Alterar"}</button>`
                : ""
            }
            ${
              defaultAi.source === "server"
                ? `<button class="btn danger sm" type="button" id="delAdminAiBtn">Remover</button>`
                : ""
            }
          </div>
        </div>
        ${
          showAdminAiBox
            ? `<div style="margin-top:12px">
                 <div class="mut" style="font-size:12px;margin-bottom:8px">Usada automaticamente por todos os usuários que não configurarem uma chave pessoal. Usuários comuns veem apenas "IA padrão do servidor", sem acesso ao modelo ou chave.</div>
                 <div class="settings-split" style="margin-top:0">
                   <div>
                     <label class="field-label" style="margin-top:0">Provedor padrão</label>
                     <select class="field" id="admAiProvider">
                       ${admProviders
                         .map(
                           (p) => `<option value="${esc(p.id)}" ${p.id === activeAdmProv.id ? "selected" : ""}>${esc(p.name)}</option>`
                         )
                         .join("")}
                     </select>
                   </div>
                   <div>
                     <label class="field-label" style="margin-top:0">Modelo padrão</label>
                     <input class="field mono" id="admAiModel" list="admAiModelList" value="${esc(defaultAi.model || activeAdmProv.default_model)}" placeholder="${esc(activeAdmProv.default_model)}">
                     <datalist id="admAiModelList">
                       ${(activeAdmProv.models || []).map((m) => `<option value="${esc(m)}">`).join("")}
                     </datalist>
                   </div>
                 </div>
                 <div id="admAiBaseWrap" style="margin-top:10px;${activeAdmProv.needs_base_url ? "" : "display:none"}">
                   <label class="field-label" style="margin-top:0">URL base da API (OpenAI-compatível)</label>
                   <input class="field mono" id="admAiBaseUrl" value="${esc(defaultAi.base_url || "")}" placeholder="${esc(activeAdmProv.base_url_placeholder || "https://api.groq.com/openai/v1")}">
                 </div>
                 <div style="margin-top:10px">
                   <label class="field-label" style="margin-top:0">Chave de API padrão</label>
                   <input class="field mono secret-input" id="admAiKey" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" placeholder="${defaultAi.source === "server" ? "Deixe em branco para manter a chave salva no painel" : "Cole a API key padrão do servidor..."}">
                 </div>
                 <div class="row" style="margin-top:10px">
                   <button class="btn sm" type="button" id="saveAdmAiBtn">Salvar IA padrão</button>
                   <button class="btn ghost sm" type="button" id="testAdmAiBtn">Testar</button>
                   ${defaultAi.configured ? `<button class="btn ghost sm" type="button" id="cancelAdmAiBtn">Cancelar</button>` : ""}
                 </div>
               </div>`
            : ""
        }
      </div>

      <div class="compact-card">
        <div class="cookie-row">
          <div>
            <div style="font-weight:700;font-size:15px">Cookies globais do YouTube</div>
            <div class="mut" style="margin-top:2px">${adminCookieSummary}</div>
          </div>
          <div class="row" style="gap:8px">
            ${
              serverCookies.configured && !ADMIN_COOKIE_EDITOR_OPEN
                ? `<button class="btn ghost sm" type="button" id="editAdminCookiesBtn">${serverCookies.source === "env" ? "Substituir no painel" : "Alterar"}</button>`
                : ""
            }
            ${
              serverCookies.source === "admin"
                ? `<button class="btn danger sm" type="button" id="delAdminCookies">Remover</button>`
                : ""
            }
          </div>
        </div>
        ${
          showAdminCookieBox
            ? `<div style="margin-top:12px">
                 <div class="mut" style="font-size:12px;margin-bottom:8px">Usado automaticamente por todos os usuários como padrão do servidor (cookies pessoais continuam tendo prioridade se o usuário configurar).</div>
                 <textarea class="field mono" id="adminCookieText" rows="2" placeholder="Cole aqui o cookies.txt ou cabeçalho Cookie: ... (salva automaticamente ao colar)"></textarea>
                 <div class="row" style="margin-top:8px">
                   <button class="btn sm" type="button" id="saveAdminCookies">Salvar cookies globais</button>
                   <label class="btn ghost sm" style="margin:0;cursor:pointer">
                     Enviar .txt
                     <input type="file" id="adminCookieFile" accept=".txt" hidden>
                   </label>
                   ${serverCookies.configured ? `<button class="btn ghost sm" type="button" id="cancelAdminCookies">Cancelar</button>` : ""}
                 </div>
               </div>`
            : ""
        }
      </div>

      <div class="compact-card">
        <div class="cookie-row" style="margin-bottom:12px">
          <div>
            <div style="font-weight:700;font-size:15px">Cadastros e usuários (${users.length})</div>
            <div class="mut" style="margin-top:2px">
              ${
                reg.env_locked
                  ? `<span class="status-text warn">Cadastros fechados por CUTSO_ALLOW_REGISTRATION=0</span>`
                  : reg.open
                    ? `<span class="status-text ok">Cadastros abertos</span> — novos usuários entram com perfil padrão`
                    : `<span class="status-text warn">Cadastros fechados</span> — apenas usuários já criados podem entrar`
              }
            </div>
          </div>
          <div class="row" style="gap:8px">
            ${
              reg.env_locked
                ? `<button class="btn ghost sm" type="button" disabled>Bloqueado por ambiente</button>`
                : `<button class="btn ${reg.open ? "ghost" : ""} sm" type="button" id="toggleRegBtn">${reg.open ? "Fechar cadastros" : "Abrir cadastros"}</button>`
            }
          </div>
        </div>

        <div>
          ${users
            .map((u) => {
              const isSelf = u.id === ME.id;
              const isUserAdmin = u.role === "admin";
              return `
                <div class="list-item" style="padding:9px 0">
                  <div>
                    <div class="row" style="gap:8px;align-items:center">
                      <strong>${esc(u.email)}</strong>
                      <span class="status-text ${isUserAdmin ? "ok" : ""}">${isUserAdmin ? "Admin" : "Usuário"}</span>
                      ${isSelf ? `<span class="mut" style="font-size:12px">(você)</span>` : ""}
                    </div>
                    <div class="mut" style="font-size:12px;margin-top:2px">
                      ID ${u.id} · ${u.videos_count} ${u.videos_count === 1 ? "vídeo" : "vídeos"} · ${u.accounts_count} ${u.accounts_count === 1 ? "conta" : "contas"} · Criado em ${fmtDate(u.created_at)}
                    </div>
                  </div>
                  <div class="row" style="gap:8px">
                    ${
                      isSelf
                        ? ""
                        : `<button class="btn ghost sm" type="button" data-role-uid="${u.id}" data-next-role="${isUserAdmin ? "user" : "admin"}">${isUserAdmin ? "Tornar usuário" : "Tornar admin"}</button>
                           <button class="btn danger sm" type="button" data-del-uid="${u.id}" data-del-email="${esc(u.email)}">Remover</button>`
                    }
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>
      </div>

      <div class="compact-card engine-strip">
        <div><span class="mut">Transcrição:</span> <strong>${whisper.available ? `Whisper local (${esc(whisper.model || "small")})` : "faster-whisper indisponível"}</strong></div>
        <div class="row" style="gap:8px;align-items:center">
          <span><span class="mut">PO Token (bgutil):</span> <strong>${
            !pot.configured
              ? "Não definido"
              : pot.available
                ? `Ativo${pot.latency_ms !== undefined ? ` (${pot.latency_ms} ms)` : ""}`
                : `Indisponível${pot.error ? ` (${esc(pot.error)})` : ""}`
          }</strong></span>
          ${pot.configured ? `<button class="btn ghost sm" type="button" id="testPotBtn">Testar</button>` : ""}
        </div>
        <div><span class="mut">Chave Gemini (.env):</span> <strong>${envDefaults.gemini_configured ? "Configurada" : "Não definida"}</strong></div>
        <div><span class="mut">Cookies (.env):</span> <strong>${envDefaults.cookies_configured ? "Configurado" : "Não definido"}</strong></div>
      </div>
    </div>
  `;

  wireMaintCard();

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
        toast("Limites de processamento atualizados");
        viewAdmin();
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
      }
    };
  }

  if ($("#editAdminAiBtn")) {
    $("#editAdminAiBtn").onclick = () => {
      ADMIN_AI_EDITOR_OPEN = true;
      viewAdmin();
    };
  }
  if ($("#cancelAdmAiBtn")) {
    $("#cancelAdmAiBtn").onclick = () => {
      ADMIN_AI_EDITOR_OPEN = false;
      viewAdmin();
    };
  }
  if ($("#delAdminAiBtn")) {
    $("#delAdminAiBtn").onclick = async () => {
      await api("/admin/ai", { method: "DELETE" });
      ADMIN_AI_EDITOR_OPEN = false;
      await refreshConfig();
      toast("IA padrão removida do painel");
      viewAdmin();
    };
  }
  if ($("#testAdminAiQuick")) {
    $("#testAdminAiQuick").onclick = async () => {
      const btn = $("#testAdminAiQuick");
      btn.disabled = true;
      btn.textContent = "Testando...";
      try {
        const res = await api("/admin/ai/test", { method: "POST", body: {} });
        toast(`API OK (${res.model} · ${res.latency_ms} ms)`);
      } catch (e) {
        toast(e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "Testar";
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
        ADMIN_AI_EDITOR_OPEN = false;
        await refreshConfig();
        toast("IA padrão do servidor salva");
        viewAdmin();
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
      }
    };
  }
  if ($("#testAdmAiBtn")) {
    $("#testAdmAiBtn").onclick = async () => {
      const btn = $("#testAdmAiBtn");
      btn.disabled = true;
      btn.textContent = "Testando...";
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
        toast(`API OK (${res.model} · ${res.latency_ms} ms)`);
      } catch (e) {
        toast(e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "Testar";
      }
    };
  }

  async function saveAdminCookiesRaw(raw) {
    const clean = String(raw || "").trim();
    if (!clean) {
      toast("Cole ou carregue o conteúdo do cookies.txt");
      return;
    }
    try {
      await api("/admin/cookies", { method: "PUT", body: { cookies: clean } });
      ADMIN_COOKIE_EDITOR_OPEN = false;
      await refreshConfig();
      toast("Cookies globais atualizados no servidor");
      viewAdmin();
    } catch (e) {
      toast(e.message);
    }
  }

  if ($("#editAdminCookiesBtn")) {
    $("#editAdminCookiesBtn").onclick = () => {
      ADMIN_COOKIE_EDITOR_OPEN = true;
      viewAdmin();
    };
  }
  if ($("#cancelAdminCookies")) {
    $("#cancelAdminCookies").onclick = () => {
      ADMIN_COOKIE_EDITOR_OPEN = false;
      viewAdmin();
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
      toast("Cookies globais removidos");
      viewAdmin();
    };
  }

  if ($("#testPotBtn")) {
    $("#testPotBtn").onclick = async () => {
      const btn = $("#testPotBtn");
      btn.disabled = true;
      btn.textContent = "Testando...";
      try {
        const res = await api("/admin/pot/test", { method: "POST" });
        toast(`PO Token OK (${res.latency_ms ?? 0} ms)`);
        viewAdmin();
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
        btn.textContent = "Testar";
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
        toast(reg.open ? "Cadastros fechados" : "Cadastros abertos");
        viewAdmin();
      } catch (e) {
        toast(e.message);
        toggleRegBtn.disabled = false;
      }
    };
  }

  app.querySelectorAll("[data-role-uid]").forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/admin/users/${btn.dataset.roleUid}/role`, {
          method: "PATCH",
          body: { role: btn.dataset.nextRole },
        });
        toast("Perfil atualizado");
        viewAdmin();
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
      }
    };
  });

  app.querySelectorAll("[data-del-uid]").forEach((btn) => {
    btn.onclick = async () => {
      const email = btn.dataset.delEmail || "";
      if (btn.dataset.confirm !== "1") {
        btn.dataset.confirm = "1";
        btn.textContent = "Confirmar remoção";
        setTimeout(() => {
          if (btn.isConnected && btn.dataset.confirm === "1") {
            btn.dataset.confirm = "";
            btn.textContent = "Remover";
          }
        }, 4000);
        return;
      }
      btn.disabled = true;
      try {
        await api(`/admin/users/${btn.dataset.delUid}`, { method: "DELETE" });
        toast(`Usuário ${email} removido`);
        viewAdmin();
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
      }
    };
  });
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
  renderShell("settings", "Autorizar conexão MCP");
  const q = getOAuthQueryString() || "";
  let info;
  try {
    info = await api("/oauth/inspect?" + q);
  } catch (e) {
    app.innerHTML = `
      <div class="auth-wrap">
        <div class="auth-card">
          <h1 style="margin-top:0">Solicitação OAuth inválida</h1>
          <p class="err" style="margin-bottom:14px">${esc(e.message || "Parâmetros inválidos")}</p>
          <a class="btn ghost" href="#/">Voltar ao Cutso</a>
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
        <h1 style="margin:0 0 8px">Authorize MCP client</h1>
        <p class="mut" style="margin:0 0 16px">
          Signed in as <strong>${esc(ME.email)}</strong>
        </p>

        <div class="card" style="margin-bottom:16px;padding:14px">
          <div style="margin-bottom:8px"><strong>Client:</strong> ${esc(info.client_name)} <span class="mut mono">(${esc(info.client_id)})</span></div>
          <div style="margin-bottom:8px"><strong>Callback host:</strong> <span class="mono">${esc(info.redirect_host)}</span></div>
          <div><strong>Scopes:</strong> <span class="mono">${esc(info.scope)}</span></div>
        </div>

        <ul class="mut" style="margin:0 0 18px;padding-left:18px;line-height:1.7;font-size:13px">
          <li>List drafts, videos, configurations, and transcripts</li>
          <li>Save AI-selected clips and trigger 9:16 renders</li>
          <li>Schedule or publish rendered clips to connected accounts</li>
        </ul>

        <div class="row">
          <button class="btn grow" id="oauthApprove" type="button">Authorize &amp; continue</button>
          <button class="btn ghost grow" id="oauthDeny" type="button">Deny</button>
        </div>
        <div class="err" id="oauthErr" role="alert"></div>
      </div>
    </div>
  `;

  $("#oauthApprove").onclick = async () => {
    const btn = $("#oauthApprove");
    btn.disabled = true;
    btn.textContent = "Authorizing...";
    try {
      const res = await api("/oauth/approve", { method: "POST", body: rawParams });
      if (!isSafeRedirectTarget(res.redirect_to)) {
        throw new Error("Invalid OAuth redirect target");
      }
      window.location.href = res.redirect_to;
    } catch (e) {
      $("#oauthErr").textContent = e.message || "Failed to authorize";
      btn.disabled = false;
      btn.textContent = "Authorize & continue";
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
  renderShell("home", "Erro", "#/");
  app.innerHTML = `
    <div class="error-wrap">
      <div class="error-card">
        <div class="error-meta">
          <span class="error-status">HTTP ${esc(String(code || 404))}</span>
          <span aria-hidden="true">·</span>
          <span class="mono">${esc(location.hash || "#/")}</span>
        </div>
        <h1>${esc(title || "Página não encontrada")}</h1>
        <p class="mut" style="margin:0 0 22px;line-height:1.6">${esc(message || "O endereço acessado não existe no Cutso.")}</p>
        <div class="row">
          <a class="btn" href="#/">← Voltar para Cortar vídeo</a>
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
    if (h === "#/admin") return await viewAdmin();
    if (h === "#/login") {
      location.hash = "#/";
      return;
    }
    if (h === "" || h === "#" || h === "#/") {
      return await viewHome();
    }
    return viewError(404, "Página não encontrada", "O endereço acessado não existe no Cutso.");
  } catch (e) {
    toast(e.message);
    return viewError(e.status || 404, "Não foi possível carregar", e.message || "O endereço acessado não existe no Cutso.");
  }
}

suppressNonLoginAutofill(document.body);
const autofillObserver = new MutationObserver(() => suppressNonLoginAutofill(document.body));
autofillObserver.observe(document.body, { childList: true, subtree: true });

window.addEventListener("hashchange", route);
window.addEventListener("cutso:langchange", () => {
  if (location.hash === "#/posts") route();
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
