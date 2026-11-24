const $ = (s, r = document) => r.querySelector(s);
const app = $("#app");
const sidebar = $("#sidebar");
const topbar = $("#topbar");

let ME = null;
let CFG = {};
let poll = null;
let PENDING_DRAFT = null; // { kind: 'url'|'file', url?, file?, title, author, duration, resolution, thumbnail_url }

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

function toast(m) {
  const t = $("#toast");
  t.textContent = m;
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 3200);
}

async function api(path, opts = {}) {
  const o = {
    credentials: "same-origin",
    ...opts,
    headers: { "X-Requested-With": "Cutso", ...(opts.headers || {}) },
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
      if (location.hash === "#/login") route();
      else location.hash = "#/login";
      throw new Error("faça login");
    }
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.detail || d.error || "erro " + r.status);
  return d;
}

const ICONS = {
  scissors: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"/></svg>`,
  film: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M7 3v18M17 3v18M2 12h20"/></svg>`,
  calendar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>`,
  link: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  users: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  upload: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
};

function renderShell(activeRoute, topTitle, backHref = null) {
  if (!ME || !ME.id) {
    sidebar.hidden = true;
    topbar.hidden = true;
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
    <div class="sidebar-foot">
      <div class="user-row">
        <span class="user-email" title="${esc(ME.email)}">${esc(ME.email)}</span>
        <button class="btn ghost sm" id="out">Sair</button>
      </div>
    </div>
  `;

  $("#out", sidebar).onclick = async () => {
    try {
      await api("/auth/logout", { method: "POST" });
    } catch {}
    ME = null;
    setToken("");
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
      <a class="btn ghost sm" href="#/exports">Exportados</a>
    </div>
  `;
  $("#menuBtn", topbar).onclick = () => sidebar.classList.toggle("open");
}

// ---------- login ----------
function viewLogin() {
  renderShell("login", "Entrar");
  const reg = CFG.registration_open !== false;
  app.innerHTML = `
    <div class="auth-wrap">
      <div class="auth-card">
        <div class="brand-mark" style="margin-bottom:18px">
          <span class="brand-icon">✂</span>
          <span>Cutso</span>
        </div>
        <h1>${reg ? "Criar conta ou entrar" : "Entrar no workspace"}</h1>
        <p class="mut" style="margin:0 0 14px">${
          reg
            ? "Entre com seu e-mail e senha ou crie uma nova conta para acessar o studio."
            : "Entre com seu e-mail e senha cadastrados."
        }</p>
        <label class="field-label">E-mail</label>
        <input class="field" id="em" type="email" autocomplete="username" placeholder="voce@exemplo.com">
        <label class="field-label">Senha</label>
        <input class="field" id="pw" type="password" autocomplete="current-password" placeholder="mínimo 8 caracteres">
        <div class="row" style="margin-top:18px">
          <button class="btn grow" id="go" type="button">Entrar</button>
          ${reg ? '<button class="btn ghost grow" id="reg" type="button">Criar conta</button>' : ""}
        </div>
        <div class="err" id="er" role="alert"></div>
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
        body: { email, password },
      });
      if (res.token) setToken(res.token);
      ME = res;
      toast(isReg ? "Conta criada com sucesso" : "Login realizado");
      if (location.hash === "#/") {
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
  $("#go").onclick = () => send("/auth/login");
  if (reg) $("#reg").onclick = () => send("/auth/register");
  $("#pw").onkeydown = (e) => {
    if (e.key === "Enter") send("/auth/login");
  };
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
      resolve({ duration: dur, resolution: res });
    };
    vid.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ duration: 90, resolution: null });
    };
    vid.src = url;
  });
}

async function viewHome() {
  renderShell("home", "Cortar vídeo");
  let allVideos = [];
  let searchQ = "";
  let sortMode = "recent";

  app.innerHTML = `
    <div class="hero-drop">
      <div class="hero-input-bar">
        <span style="color:var(--mut);display:inline-flex">${ICONS.link}</span>
        <input id="url" type="url" placeholder="Cole o link do YouTube ou vídeo MP4 aqui...">
        <label class="btn ghost sm" style="margin:0;cursor:pointer">
          ${ICONS.upload}
          <span>Enviar arquivo</span>
          <input id="file" type="file" accept="video/*" hidden>
        </label>
      </div>
      <button class="hero-cta" id="goConfig">Gerar cortes agora ›</button>
      <div class="hero-note">Clipe apenas conteúdo seu ou autorizado · Cortes verticais 9:16 com legendas em MP4</div>
    </div>

    <div class="section-bar">
      <h2 class="section-title">Seus clipes</h2>
      <div class="toolbar-group">
        <input class="search-input" id="search" type="search" placeholder="Buscar vídeos...">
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

  $("#goConfig").onclick = async () => {
    const u = $("#url").value.trim();
    if (!u) {
      toast("Cole um link ou envie um arquivo de vídeo");
      $("#url").focus();
      return;
    }
    if (!u.startsWith("http://") && !u.startsWith("https://")) {
      toast("Informe um link http(s) válido");
      return;
    }
    const btn = $("#goConfig");
    btn.disabled = true;
    btn.textContent = "Carregando informações do vídeo...";
    try {
      const meta = await api("/videos/probe", { method: "POST", body: { url: u } });
      PENDING_DRAFT = {
        kind: "url",
        url: u,
        title: meta.title || u,
        author: meta.author || "Link externo",
        duration: meta.duration || 180,
        resolution: meta.resolution || null,
        thumbnail_url: meta.thumbnail_url || null,
      };
      location.hash = "#/configure";
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
      btn.textContent = "Gerar cortes agora ›";
    }
  };

  $("#url").onkeydown = (e) => {
    if (e.key === "Enter") $("#goConfig").click();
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
      resolution: meta.resolution,
      thumbnail_url: null,
    };
    location.hash = "#/configure";
  };

  function renderList() {
    const q = searchQ.trim().toLowerCase();
    let list = allVideos.filter(
      (v) =>
        !q ||
        (v.title || "").toLowerCase().includes(q) ||
        (v.author || "").toLowerCase().includes(q)
    );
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
          allVideos.length ? "Nenhum resultado para essa busca." : "Nenhum vídeo analisado ainda."
        }</p>
        <p class="mut" style="margin:0">Cole um link acima ou envie um arquivo MP4/MOV para gerar cortes 9:16.</p>
      </div>`;
      return;
    }

    el.className = "projects-grid";
    el.innerHTML = list
      .map((v) => {
        const thumbSrc = v.thumbnail_path
          ? fileUrl(`/api/videos/${v.id}/thumb.jpg`)
          : v.thumbnail_url || "";
        const statusCls = v.status === "ready" ? "ok" : v.status === "failed" ? "bad" : "warn";
        const statusLabel =
          v.status === "ready"
            ? `${v.clips_count} cortes`
            : v.status === "failed"
              ? "Falhou"
              : v.message || v.status;
        return `
          <a class="project-card" href="#/v/${v.id}">
            <div class="thumb-wrap">
              ${
                thumbSrc
                  ? `<img src="${esc(thumbSrc)}" alt="${esc(v.title)}" referrerpolicy="no-referrer" onerror="this.remove()">`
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
                ["ready", "failed"].includes(v.status)
                  ? ""
                  : `<div class="bar"><i style="width:${v.progress || 10}%"></i></div>`
              }
              ${v.error ? `<div class="err">${esc(v.error)}</div>` : ""}
            </div>
          </a>
        `;
      })
      .join("");
  }

  async function load() {
    try {
      allVideos = await api("/videos");
      if (location.hash !== "#/" && location.hash !== "") return;
      renderList();
      clearTimeout(poll);
      if (allVideos.some((v) => !["ready", "failed"].includes(v.status))) {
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

// ---------- configure: Gerar clipes (Screenshot 2) ----------
function viewConfigure() {
  if (!PENDING_DRAFT) {
    location.hash = "#/";
    return;
  }
  const d = PENDING_DRAFT;
  renderShell("home", "Gerar clipes", "#/");

  const totalDur = Math.max(30, Math.round(d.duration || 180));
  const state = {
    trimStart: 0,
    trimEnd: totalDur,
    focus: "viral",
    customPrompt: "",
    durPreset: "30-90",
    minLen: 30,
    maxLen: 89,
    mode: "fill",
    captionStyle: "yellow",
    captions: true,
    uppercase: true,
  };

  const FOCUS_OPTS = [
    { id: "viral", label: "⚡ Viral", desc: "Ganchos curtos, perguntas e frases de impacto." },
    { id: "humor", label: "☺ Humor", desc: "Momentos descontraídos, reações e histórias leves." },
    { id: "podcast", label: "🎙 Podcast", desc: "Blocos narrativos completos de pergunta e resposta." },
    { id: "dicas", label: "💡 Dicas", desc: "Explicações práticas, passos e aprendizados." },
    { id: "polemicas", label: "🔥 Polêmicas", desc: "Opiniões fortes, contrastes e debates." },
    { id: "custom", label: "✎ Escrever", desc: "Prioriza trechos com as palavras-chave que você informar." },
  ];

  const DUR_PRESETS = [
    { id: "15-30", label: "15 a 30 s", min: 15, max: 30 },
    { id: "30-90", label: "30 a 90 s", min: 30, max: 89 },
    { id: "60-120", label: "1 a 2 min", min: 60, max: 120 },
    { id: "120-300", label: "2 a 5 min", min: 120, max: 300 },
    { id: "custom", label: "Personalizar", min: 20, max: 75 },
  ];

  const STYLES = [
    { id: "yellow", name: "Amarelo viral", preview: "PALAVRA EM DESTAQUE", color: "#fde047" },
    { id: "white", name: "Branco limpo", preview: "LEGENDA MINIMALISTA", color: "#ffffff" },
    { id: "violet", name: "Lavanda Cutso", preview: "ESTILO ESTÚDIO", color: "#a195ff" },
  ];

  function estClipsText() {
    const span = Math.max(10, state.trimEnd - state.trimStart);
    const avg = (state.minLen + state.maxLen) / 2;
    const est = Math.max(1, Math.min(12, Math.round(span / Math.max(20, avg))));
    const low = Math.max(1, est - 2);
    const high = Math.min(15, est + 2);
    return `≈ ${low} a ${high} clipes`;
  }

  function render() {
    const focusObj = FOCUS_OPTS.find((x) => x.id === state.focus) || FOCUS_OPTS[0];
    const analyzedMin = Math.max(1, Math.ceil((state.trimEnd - state.trimStart) / 60));

    app.innerHTML = `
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
                <input id="rngStart" type="range" min="0" max="${totalDur - 5}" value="${state.trimStart}">
              </div>
              <div>
                <label class="field-label" style="margin-top:0" id="rngEndLbl">Fim (${fmt(state.trimEnd)})</label>
                <input id="rngEnd" type="range" min="5" max="${totalDur}" value="${state.trimEnd}">
              </div>
            </div>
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
                ? `<div style="margin-top:10px"><input class="field" id="customPrompt" value="${esc(state.customPrompt)}" placeholder="Ex.: produtividade, vendas, inteligência artificial..."></div>`
                : ""
            }
          </div>

          <div class="config-block">
            <div class="config-head">
              <div class="config-label">◷ Duração de cada clipe</div>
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
                    <div><label class="field-label" style="margin-top:0">Mínimo (s)</label><input class="field" id="cMin" type="number" min="5" max="300" value="${state.minLen}"></div>
                    <div><label class="field-label" style="margin-top:0">Máximo (s)</label><input class="field" id="cMax" type="number" min="10" max="300" value="${state.maxLen}"></div>
                  </div>`
                : ""
            }
            ${
              state.maxLen > 89
                ? `<div class="mut" style="margin-top:8px">Nota: cortes acima de 89 s excedem o limite do Instagram/Facebook Reels (use a opção de liberar limite ao renderizar).</div>`
                : ""
            }
          </div>

          <div class="config-block" style="border-bottom:0">
            <div class="config-head">
              <div class="config-label">▣ Estilo da legenda e visual</div>
            </div>
            <div class="times-grid" style="margin-bottom:12px">
              <div>
                <label class="field-label" style="margin-top:0">Enquadramento 9:16</label>
                <select class="field" id="cfgMode">
                  <option value="fill" ${state.mode === "fill" ? "selected" : ""}>Recortar ao centro (tela cheia)</option>
                  <option value="blur" ${state.mode === "blur" ? "selected" : ""}>Inteiro com fundo desfocado</option>
                </select>
              </div>
              <div style="display:flex;align-items:flex-end;gap:16px;padding-bottom:8px">
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13.5px">
                  <input type="checkbox" id="cfgCap" ${state.captions ? "checked" : ""}> Legendas automáticas
                </label>
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13.5px">
                  <input type="checkbox" id="cfgUp" ${state.uppercase ? "checked" : ""}> Caixa alta
                </label>
              </div>
            </div>
            <div class="style-grid">
              ${STYLES.map(
                (st) => `
                <button type="button" class="style-card ${state.captionStyle === st.id ? "active" : ""}" data-style="${st.id}">
                  <div class="style-preview" style="color:${st.color}">${st.preview}</div>
                  <div class="mut">${st.name}</div>
                </button>`
              ).join("")}
            </div>
          </div>
        </div>

        <aside class="summary-card">
          <div class="summary-video">
            <div class="summary-thumb">
              ${
                d.thumbnail_url
                  ? `<img src="${esc(d.thumbnail_url)}" alt="${esc(d.title)}" referrerpolicy="no-referrer">`
                  : `<div class="thumb-fallback" style="height:100%">${ICONS.film}</div>`
              }
            </div>
            <div class="grow">
              <div class="project-title">${esc(d.title)}</div>
              <div class="mut">${esc(d.author)} · <span class="num">${fmt(totalDur)}</span></div>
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
            <span class="mut">Origem</span>
            <strong>${d.kind === "file" ? "Arquivo local (FFmpeg completo)" : "Link externo"}</strong>
          </div>
          <button class="hero-cta" id="startBtn" style="margin-top:4px">Gerar clipes</button>
          <a class="btn ghost" href="#/" style="width:100%">Cancelar</a>
        </aside>
      </div>
    `;

    function syncRangeLabels() {
      $("#rngText").textContent = `${fmt(state.trimStart)} - ${fmt(state.trimEnd)}`;
      $("#rngStartLbl").textContent = `Início (${fmt(state.trimStart)})`;
      $("#rngEndLbl").textContent = `Fim (${fmt(state.trimEnd)})`;
      $("#estText").textContent = estClipsText();
      $("#sumEst").textContent = estClipsText();
      $("#sumMin").textContent = `${Math.max(1, Math.ceil((state.trimEnd - state.trimStart) / 60))} min`;
    }

    $("#rngStart").oninput = (e) => {
      const val = Math.min(Number(e.target.value), state.trimEnd - 5);
      state.trimStart = val;
      e.target.value = String(val);
      syncRangeLabels();
    };
    $("#rngEnd").oninput = (e) => {
      const val = Math.max(Number(e.target.value), state.trimStart + 5);
      state.trimEnd = val;
      e.target.value = String(val);
      syncRangeLabels();
    };

    app.querySelectorAll("[data-focus]").forEach((b) => {
      b.onclick = () => {
        state.focus = b.dataset.focus;
        render();
      };
    });
    if ($("#customPrompt")) {
      $("#customPrompt").oninput = (e) => {
        state.customPrompt = e.target.value;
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
        render();
      };
    });
    if ($("#cMin")) {
      $("#cMin").oninput = (e) => {
        state.minLen = Math.max(5, Number(e.target.value) || 20);
        $("#estText").textContent = estClipsText();
        $("#sumEst").textContent = estClipsText();
      };
      $("#cMax").oninput = (e) => {
        state.maxLen = Math.max(state.minLen + 5, Number(e.target.value) || 75);
        $("#estText").textContent = estClipsText();
        $("#sumEst").textContent = estClipsText();
      };
    }

    $("#cfgMode").onchange = (e) => {
      state.mode = e.target.value;
    };
    $("#cfgCap").onchange = (e) => {
      state.captions = e.target.checked;
    };
    $("#cfgUp").onchange = (e) => {
      state.uppercase = e.target.checked;
    };
    app.querySelectorAll("[data-style]").forEach((b) => {
      b.onclick = () => {
        state.captionStyle = b.dataset.style;
        render();
      };
    });

    $("#startBtn").onclick = async () => {
      const btn = $("#startBtn");
      btn.disabled = true;
      btn.textContent = d.kind === "file" ? "Enviando arquivo..." : "Iniciando análise...";
      const options = {
        trim_start: state.trimStart,
        trim_end: state.trimEnd,
        focus: state.focus,
        custom_prompt: state.customPrompt,
        min_len: state.minLen,
        max_len: state.maxLen,
        mode: state.mode,
        captions: state.captions,
        caption_style: state.captionStyle,
        uppercase: state.uppercase,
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
                duration: d.duration,
                resolution: d.resolution,
                thumbnail_url: d.thumbnail_url,
              },
            },
          });
        }
        PENDING_DRAFT = null;
        location.hash = "#/v/" + res.video_id;
      } catch (err) {
        toast(err.message);
        btn.disabled = false;
        btn.textContent = "Gerar clipes";
      }
    };
  }

  render();
}

// ---------- vídeo e cortes ----------
async function viewVideo(id) {
  const v = await api("/videos/" + id);
  renderShell("home", v.title || "Vídeo", "#/");

  const isProcessing = !["ready", "failed"].includes(v.status);
  const maxReel = CFG.max_reel_seconds || 89;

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
            <span class="status-text ${v.status === "ready" ? "ok" : v.status === "failed" ? "bad" : "warn"}">${esc(v.status)}</span>
          </div>
        </div>
        <div class="row">
          <button class="btn ghost sm" id="re">Reanalisar</button>
          <button class="btn danger sm" id="del">Excluir</button>
        </div>
      </div>
      ${
        !v.has_real_media && v.status === "ready"
          ? `<div class="mut" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line)">
               Link externo analisado (metadados e legendas). O render gera um MP4 9:16 com a capa e legendas; para recortar o vídeo original quadro a quadro, envie o arquivo MP4/MOV.
             </div>`
          : ""
      }
      ${isProcessing ? `<div class="bar" style="margin-top:12px"><i style="width:60%"></i></div><div class="mut" style="margin-top:6px">Analisando vídeo e selecionando melhores trechos...</div>` : ""}
      ${v.status === "failed" ? `<div class="err">${esc(v.error)}</div>` : ""}
    </div>

    <div class="section-bar">
      <h2 class="section-title">Cortes sugeridos (${v.clips.length})</h2>
    </div>
    <div id="clips" class="clips-list">
      ${v.clips.map((c) => clipCard(c, v, maxReel)).join("") || `<div class="empty-state">${isProcessing ? "Aguardando análise concluir..." : "Sem cortes encontrados para estes critérios."}</div>`}
    </div>
  `;

  if (isProcessing) {
    poll = setTimeout(() => viewVideo(id), 2000);
  }

  $("#re").onclick = async () => {
    try {
      await api(`/videos/${id}/reanalyze`, { method: "POST" });
      toast("Cortes reanalisados");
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

  v.clips.forEach((c) => wireClip(c, v, maxReel));
}

function clipCard(c, v, maxReel) {
  const d = c.end - c.start;
  const defMode = v.options?.mode || "fill";
  const defStyle = v.options?.caption_style || "yellow";
  const defCaps = v.options?.captions !== false;
  const defUpper = v.options?.uppercase !== false;

  return `
    <div class="clip-card no-render" id="c${c.id}">
      <div>
        <div class="row" style="align-items:flex-start;margin-bottom:12px">
          <span class="score-box">${c.score ?? "-"}</span>
          <div class="grow">
            <input class="field" data-f="title" value="${esc(c.title)}">
            <div class="meta-line" style="margin-top:6px">
              <span class="num">${fmt(c.start)}–${fmt(c.end)} (${Math.round(d)} s)</span>
              ${d > maxReel ? `<span class="status-text bad">passa de ${maxReel} s (Reels)</span>` : ""}
              <span aria-hidden="true">·</span>
              <span>${esc(c.reason || "")}</span>
            </div>
          </div>
        </div>

        <div class="times-grid">
          <div>
            <label class="field-label" style="margin-top:0">Início (s)</label>
            <input class="field num" data-f="start" type="number" step="0.1" value="${c.start}">
          </div>
          <div>
            <label class="field-label" style="margin-top:0">Fim (s)</label>
            <input class="field num" data-f="end" type="number" step="0.1" value="${c.end}">
          </div>
        </div>

        <label class="field-label">Descrição</label>
        <textarea class="field" data-f="description" rows="2">${esc(c.description)}</textarea>

        <label class="field-label">Hashtags</label>
        <input class="field" data-f="hashtags" value="${esc(c.hashtags)}">

        <div class="row" style="margin-top:14px">
          <select class="field" data-o="mode" style="width:auto">
            <option value="fill" ${defMode === "fill" ? "selected" : ""}>Recortar ao centro 9:16</option>
            <option value="blur" ${defMode === "blur" ? "selected" : ""}>Inteiro com fundo desfocado</option>
          </select>
          <select class="field" data-o="caption_style" style="width:auto">
            <option value="yellow" ${defStyle === "yellow" ? "selected" : ""}>Legenda Amarela</option>
            <option value="white" ${defStyle === "white" ? "selected" : ""}>Legenda Branca</option>
            <option value="violet" ${defStyle === "violet" ? "selected" : ""}>Legenda Lavanda</option>
          </select>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer">
            <input data-o="captions" type="checkbox" ${defCaps ? "checked" : ""}> legendas
          </label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer">
            <input data-o="uppercase" type="checkbox" ${defUpper ? "checked" : ""}> caixa alta
          </label>
        </div>

        <div class="row" style="margin-top:12px">
          <button class="btn ghost sm" data-a="save">Salvar alterações</button>
          <button class="btn sm" data-a="render">Renderizar 9:16</button>
        </div>
      </div>

      <div class="render-preview-box" data-r></div>
    </div>
  `;
}

function wireClip(c, v, maxReel) {
  const el = $("#c" + c.id);
  const fields = () =>
    Object.fromEntries(
      [...el.querySelectorAll("[data-f]")].map((i) => [
        i.dataset.f,
        i.type === "number" ? parseFloat(i.value) : i.value,
      ])
    );

  async function renders() {
    try {
      const rs = await api(`/clips/${c.id}/renders`);
      const box = $("[data-r]", el);
      if (rs.length > 0) {
        el.classList.remove("no-render");
      } else {
        el.classList.add("no-render");
      }
      box.innerHTML = rs
        .map(
          (r) => `
          <div style="border:1px solid var(--line);border-radius:10px;padding:10px;background:var(--bg-elev)">
            <div class="row" style="justify-content:space-between;margin-bottom:8px">
              <span class="status-text ${r.status === "completed" ? "ok" : r.status === "failed" ? "bad" : "warn"}">${esc(r.status)}</span>
              ${
                r.status === "completed"
                  ? `<span class="mut num">${fmt(r.duration)} · ${(r.size / 1e6).toFixed(1)} MB</span>`
                  : ""
              }
            </div>
            ${r.error ? `<div class="err" style="margin-bottom:8px">${esc(r.error)}</div>` : ""}
            ${
              r.status === "completed"
                ? `<video controls preload="metadata" src="${fileUrl(`/api/renders/${r.id}/file`)}"></video>
                   <div class="row" style="margin-top:8px">
                     <a class="btn ghost sm grow" href="${fileUrl(`/api/renders/${r.id}/file?download=true`)}">Baixar MP4</a>
                     <button class="btn sm grow" data-p="${r.id}">Agendar</button>
                   </div>`
                : `<div class="bar"><i style="width:55%"></i></div>`
            }
          </div>`
        )
        .join("");

      box.querySelectorAll("[data-p]").forEach((b) => {
        b.onclick = () => openSchedule(b.dataset.p, c);
      });

      if (rs.some((r) => ["queued", "processing"].includes(r.status))) {
        setTimeout(renders, 1800);
      }
    } catch (e) {
      toast(e.message);
    }
  }

  $('[data-a="save"]', el).onclick = async () => {
    try {
      await api("/clips/" + c.id, { method: "PATCH", body: fields() });
      toast("Corte salvo");
    } catch (e) {
      toast(e.message);
    }
  };

  $('[data-a="render"]', el).onclick = async () => {
    try {
      const f = fields();
      await api("/clips/" + c.id, { method: "PATCH", body: f });
      const dur = f.end - f.start;
      await api(`/clips/${c.id}/render`, {
        method: "POST",
        body: {
          mode: $('[data-o="mode"]', el).value,
          caption_style: $('[data-o="caption_style"]', el).value,
          captions: $('[data-o="captions"]', el).checked,
          uppercase: $('[data-o="uppercase"]', el).checked,
          max_seconds: dur > maxReel ? null : maxReel,
        },
      });
      toast("Renderização iniciada");
      renders();
    } catch (e) {
      toast(e.message);
    }
  };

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
              <span class="status-text ${r.status === "completed" ? "ok" : r.status === "failed" ? "bad" : "warn"}">${esc(r.status)}</span>
              ${r.duration ? `<span aria-hidden="true">·</span><span class="num">${fmt(r.duration)}</span>` : ""}
              ${r.size ? `<span aria-hidden="true">·</span><span class="num">${(r.size / 1e6).toFixed(1)} MB</span>` : ""}
            </div>
          </div>
          ${
            r.status === "completed"
              ? `<video controls preload="metadata" src="${fileUrl(`/api/renders/${r.id}/file`)}"></video>
                 <div class="row">
                   <a class="btn ghost sm grow" href="${fileUrl(`/api/renders/${r.id}/file?download=true`)}">Baixar</a>
                   <a class="btn ghost sm" href="#/v/${r.video_id}">Abrir</a>
                 </div>`
              : r.error
                ? `<div class="err">${esc(r.error)}</div>`
                : `<div class="bar"><i style="width:55%"></i></div>`
          }
        </div>`
        )
        .join("")}
    </div>
  `;
}

// ---------- agendar ----------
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
      <select class="field" id="ac">${accs.map((a) => `<option value="${a.id}">${esc(a.label)} (${esc(a.provider)})</option>`).join("")}</select>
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

  const send = async (when) => {
    try {
      await api("/posts", {
        method: "POST",
        body: {
          render_id: renderId,
          account_id: $("#ac", dlg).value,
          title: $("#ti", dlg).value,
          description: $("#de", dlg).value,
          scheduled_at: when,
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

// ---------- contas ----------
async function viewAccounts() {
  renderShell("accounts", "Contas conectadas");
  const [provs, accs] = await Promise.all([api("/providers"), api("/accounts")]);
  const group = (k, t) => `
    <h2 style="margin-top:26px">${t}</h2>
    <div class="cards-grid">
      ${provs
        .filter((p) => p.kind === k)
        .map(
          (p) => `
        <div class="card" style="display:flex;flex-direction:column;justify-content:space-between;gap:12px">
          <div>
            <div style="font-weight:600;margin-bottom:4px">${esc(p.name)}</div>
            <div class="mut">${esc(p.notes)}</div>
          </div>
          <button class="btn ghost sm" style="align-self:flex-start" data-add="${p.id}">Conectar</button>
        </div>`
        )
        .join("")}
    </div>
  `;

  app.innerHTML = `
    <div class="section-bar">
      <h2 class="section-title">Suas contas</h2>
    </div>
    <div class="card">
      ${
        accs.length
          ? accs
              .map(
                (a) => `
            <div class="row" style="justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--line)">
              <div>
                <strong>${esc(a.label)}</strong>
                <span class="mut" style="margin-left:8px">${esc(a.provider)}${a.network ? ` · ${esc(a.network)}` : ""}</span>
              </div>
              <button class="btn danger sm" data-del="${a.id}">Remover</button>
            </div>`
              )
              .join("")
          : '<span class="mut">Nenhuma conta conectada ainda. Escolha um provedor abaixo.</span>'
      }
    </div>
    ${group("internal", "Publicação interna (APIs oficiais)")}
    ${group("external", "Publicação externa (opcional)")}
  `;

  app.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = async () => {
      await api("/accounts/" + b.dataset.del, { method: "DELETE" });
      viewAccounts();
    };
  });

  app.querySelectorAll("[data-add]").forEach((b) => {
    b.onclick = () => {
      const p = provs.find((x) => x.id === b.dataset.add);
      const dlg = document.createElement("div");
      dlg.className = "modal-backdrop";
      dlg.innerHTML = `
        <div class="modal-card">
          <h2>${esc(p.name)}</h2>
          <label class="field-label">Nome da conta</label>
          <input class="field" id="lb" value="${esc(p.name)}">
          ${p.fields
            .map(
              (f) => `<label class="field-label">${esc(f.label)}</label>
            <input class="field" data-k="${f.key}" ${f.secret ? 'type="password"' : ""} placeholder="${esc(f.help || "")}">`
            )
            .join("")}
          ${
            p.id === "postiz" || p.id === "webhook"
              ? `<label class="field-label">Rede</label>
               <select class="field" id="nw">${p.networks.map((n) => `<option>${esc(n)}</option>`).join("")}</select>`
              : ""
          }
          <div class="err" id="er"></div>
          <div class="row" style="margin-top:16px">
            <button class="btn" id="ok">Salvar</button>
            <button class="btn ghost" id="x">Cancelar</button>
          </div>
        </div>
      `;
      document.body.appendChild(dlg);
      $("#x", dlg).onclick = () => dlg.remove();
      $("#ok", dlg).onclick = async () => {
        const credentials = Object.fromEntries(
          [...dlg.querySelectorAll("[data-k]")].map((i) => [i.dataset.k, i.value.trim()])
        );
        try {
          await api("/accounts", {
            method: "POST",
            body: {
              provider: p.id,
              network: $("#nw", dlg)?.value || p.networks[0],
              label: $("#lb", dlg).value,
              credentials,
            },
          });
          dlg.remove();
          viewAccounts();
        } catch (e) {
          $("#er", dlg).textContent = e.message;
        }
      };
    };
  });
}

// ---------- posts ----------
async function viewPosts() {
  renderShell("posts", "Agenda de publicações");
  const ps = await api("/posts");
  app.innerHTML = `
    <div class="section-bar">
      <h2 class="section-title">Posts agendados e publicados</h2>
    </div>
    ${
      ps.length
        ? `<div class="clips-list">${ps
            .map(
              (p) => `
          <div class="card">
            <div class="row" style="justify-content:space-between">
              <div class="grow">
                <strong>${esc(p.title)}</strong>
                <div class="meta-line" style="margin-top:4px">
                  <span>${esc(p.provider)}</span>
                  <span aria-hidden="true">·</span>
                  <span class="num">${new Date(p.scheduled_at * 1000).toLocaleString("pt-BR")}</span>
                  <span aria-hidden="true">·</span>
                  <span class="status-text ${p.status === "published" ? "ok" : p.status === "failed" ? "bad" : "warn"}">${esc(p.status)}</span>
                </div>
                ${p.error ? `<div class="err">${esc(p.error)}</div>` : ""}
                ${p.result ? `<div class="mut" style="margin-top:4px">${esc(JSON.parse(p.result).url || JSON.parse(p.result).note || "")}</div>` : ""}
              </div>
              ${p.status === "scheduled" ? `<button class="btn danger sm" data-c="${p.id}">Cancelar</button>` : ""}
            </div>
          </div>`
            )
            .join("")}</div>`
        : `<div class="empty-state">
             <p style="margin:0 0 8px;color:var(--fg);font-weight:600">Nenhuma publicação agendada.</p>
             <p class="mut" style="margin:0">Renderize um corte 9:16 e clique em Agendar para publicar nas suas contas.</p>
           </div>`
    }
  `;
  app.querySelectorAll("[data-c]").forEach((b) => {
    b.onclick = async () => {
      await api("/posts/" + b.dataset.c, { method: "DELETE" });
      viewPosts();
    };
  });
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
    return viewLogin();
  }
  const h = location.hash || "#/";
  try {
    if (h === "#/configure") return viewConfigure();
    if (h.startsWith("#/v/")) return await viewVideo(h.slice(4));
    if (h === "#/exports") return await viewExports();
    if (h === "#/accounts") return await viewAccounts();
    if (h === "#/posts") return await viewPosts();
    if (h === "#/login") {
      location.hash = "#/";
      return;
    }
    return await viewHome();
  } catch (e) {
    toast(e.message);
  }
}

window.addEventListener("hashchange", route);
fetch("/api/config")
  .then((r) => r.json())
  .then((c) => {
    CFG = c;
    route();
  })
  .catch(() => {
    CFG = { registration_open: true, max_reel_seconds: 89 };
    route();
  });
