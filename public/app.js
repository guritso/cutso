const $ = (s, r = document) => r.querySelector(s);
const app = $("#app");
let ME = null, CFG = {};

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = s => { s = Math.round(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
function toast(m) { const t = $("#toast"); t.textContent = m; t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 3200); }

async function api(path, opts = {}) {
  const o = { credentials: "same-origin", ...opts };
  if (o.body && !(o.body instanceof FormData)) { o.headers = { "Content-Type": "application/json" }; o.body = JSON.stringify(o.body); }
  const r = await fetch("/api" + path, o);
  if (r.status === 401 && path !== "/me") { ME = null; location.hash = "#/login"; throw new Error("faça login"); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.detail || d.error || "erro " + r.status);
  return d;
}

function nav() {
  $("#nav").innerHTML = ME
    ? `<a href="#/">Vídeos</a><a href="#/accounts">Contas</a><a href="#/posts">Agendados</a><button id="out">Sair</button>`
    : "";
  const b = $("#out"); if (b) b.onclick = async () => { await api("/auth/logout", { method: "POST" }); ME = null; location.hash = "#/login"; };
}

// ---------- login ----------
function viewLogin() {
  const reg = CFG.registration_open;
  app.innerHTML = `<div class="card auth"><h1>${reg ? "Criar conta ou entrar" : "Entrar"}</h1>
    <label>E-mail</label><input id="em" type="email" autocomplete="username">
    <label>Senha</label><input id="pw" type="password" autocomplete="current-password">
    <div class="row" style="margin-top:14px"><button class="btn" id="go">Entrar</button>${reg ? '<button class="btn ghost" id="reg">Criar conta</button>' : ""}</div>
    <div class="err" id="er"></div></div>`;
  const send = async p => {
    try { ME = await api(p, { method: "POST", body: { email: $("#em").value, password: $("#pw").value } }); location.hash = "#/"; }
    catch (e) { $("#er").textContent = e.message; }
  };
  $("#go").onclick = () => send("/auth/login");
  if (reg) $("#reg").onclick = () => send("/auth/register");
}

// ---------- lista de vídeos ----------
let poll;
async function viewHome() {
  app.innerHTML = `<h1>Vídeos</h1>
    <div class="card"><div class="row">
      <input class="grow" id="url" placeholder="Cole um link (YouTube, etc.)">
      <button class="btn" id="add">Analisar</button>
      <label class="btn ghost" style="margin:0;cursor:pointer">Enviar arquivo<input id="file" type="file" accept="video/*" hidden></label>
    </div><div class="mut" style="margin-top:8px">A transcrição e a escolha dos trechos rodam no servidor, sem IA paga.</div></div>
    <div id="list"></div>`;
  $("#add").onclick = async () => { const u = $("#url").value.trim(); if (!u) return; try { await api("/videos", { method: "POST", body: { url: u } }); $("#url").value = ""; load(); } catch (e) { toast(e.message); } };
  $("#file").onchange = async e => { const f = e.target.files[0]; if (!f) return; const fd = new FormData(); fd.append("file", f); toast("enviando…"); try { await api("/videos/upload", { method: "POST", body: fd }); load(); } catch (er) { toast(er.message); } };
  async function load() {
    const vs = await api("/videos"); if (location.hash !== "#/" && location.hash !== "") return;
    $("#list").innerHTML = vs.length ? vs.map(v => `<a class="card" style="display:block;color:inherit;text-decoration:none" href="#/v/${v.id}">
      <div class="row"><div class="grow"><b>${esc(v.title || v.source_url || "Sem título")}</b>
      <div class="mut">${esc(v.author || "")} ${v.duration ? "· " + fmt(v.duration) : ""} ${v.status === "ready" ? "· " + v.clips_count + " cortes" : ""}</div></div>
      <span class="tag ${v.status === "ready" ? "ok" : v.status === "failed" ? "bad" : ""}">${esc(v.status)}</span></div>
      ${["ready", "failed"].includes(v.status) ? "" : `<div class="bar"><i style="width:${v.progress || 3}%"></i></div><div class="mut">${esc(v.message || "")}</div>`}
      ${v.error ? `<div class="err">${esc(v.error)}</div>` : ""}</a>`).join("") : '<p class="mut">Nenhum vídeo ainda.</p>';
    clearTimeout(poll); if (vs.some(v => !["ready", "failed"].includes(v.status))) poll = setTimeout(load, 3000);
  }
  load();
}

// ---------- vídeo e cortes ----------
async function viewVideo(id) {
  const v = await api("/videos/" + id);
  app.innerHTML = `<p><a href="#/">← Vídeos</a></p><h1>${esc(v.title || "Vídeo")}</h1>
    <div class="row mut"><span>${v.duration ? fmt(v.duration) : ""}</span><span class="tag">${esc(v.status)}</span>
    <button class="btn ghost" id="re">Reanalisar</button><button class="btn ghost" id="del">Excluir</button></div>
    ${v.status === "failed" ? `<div class="err">${esc(v.error)}</div>` : ""}
    <div id="clips">${v.clips.map(clipCard).join("") || '<p class="mut">Sem cortes ainda.</p>'}</div>`;
  $("#re").onclick = async () => { await api(`/videos/${id}/reanalyze`, { method: "POST" }); viewVideo(id); };
  $("#del").onclick = async () => { if (confirm("Excluir vídeo e renders?")) { await api("/videos/" + id, { method: "DELETE" }); location.hash = "#/"; } };
  v.clips.forEach(c => wireClip(c, v));
}

function clipCard(c) {
  const d = c.end - c.start;
  return `<div class="card" id="c${c.id}"><div class="clip-head"><span class="score">${c.score ?? "-"}</span>
    <div class="grow"><input data-f="title" value="${esc(c.title)}"><div class="mut" style="margin-top:4px">${fmt(c.start)}–${fmt(c.end)} · ${Math.round(d)} s ${d > 90 ? '<span class="tag bad">passa de 90 s</span>' : ""} · ${esc(c.reason || "")}</div></div></div>
    <div class="times"><div><label>Início (s)</label><input data-f="start" type="number" step="0.1" value="${c.start}"></div>
    <div><label>Fim (s)</label><input data-f="end" type="number" step="0.1" value="${c.end}"></div></div>
    <label>Descrição</label><textarea data-f="description" rows="2">${esc(c.description)}</textarea>
    <label>Hashtags</label><input data-f="hashtags" value="${esc(c.hashtags)}">
    <div class="row" style="margin-top:12px"><select data-o="mode" style="width:auto"><option value="fill">Recortar ao centro</option><option value="blur">Inteiro com fundo desfocado</option></select>
    <label style="margin:0"><input data-o="captions" type="checkbox" checked style="width:auto"> legendas</label>
    <button class="btn ghost" data-a="save">Salvar</button><button class="btn" data-a="render">Renderizar</button></div>
    <div data-r></div></div>`;
}
const CFG_MAX = 90;

function wireClip(c, v) {
  const el = $("#c" + c.id);
  const fields = () => Object.fromEntries([...el.querySelectorAll("[data-f]")].map(i => [i.dataset.f, i.type === "number" ? parseFloat(i.value) : i.value]));
  async function renders() {
    const rs = await api(`/clips/${c.id}/renders`);
    $("[data-r]", el).innerHTML = rs.map(r => `<div class="row" style="margin-top:10px"><span class="tag ${r.status === "completed" ? "ok" : r.status === "failed" ? "bad" : ""}">${esc(r.status)}</span>
      ${r.status === "completed" ? `<span class="mut">${fmt(r.duration)} · ${(r.size / 1e6).toFixed(1)} MB</span><a class="btn ghost" href="/api/renders/${r.id}/file?download=true">Baixar</a><button class="btn ghost" data-p="${r.id}">Agendar</button>` : ""}
      ${r.error ? `<span class="err">${esc(r.error)}</span>` : ""}</div>
      ${r.status === "completed" ? `<video controls preload="none" src="/api/renders/${r.id}/file"></video>` : ""}`).join("");
    el.querySelectorAll("[data-p]").forEach(b => b.onclick = () => openSchedule(b.dataset.p, c));
    if (rs.some(r => ["queued", "processing"].includes(r.status))) setTimeout(renders, 2500);
  }
  $('[data-a="save"]', el).onclick = async () => { try { await api("/clips/" + c.id, { method: "PATCH", body: fields() }); toast("salvo"); } catch (e) { toast(e.message); } };
  $('[data-a="render"]', el).onclick = async () => {
    try {
      await api("/clips/" + c.id, { method: "PATCH", body: fields() });
      await api(`/clips/${c.id}/render`, { method: "POST", body: { mode: $('[data-o="mode"]', el).value, captions: $('[data-o="captions"]', el).checked } });
      renders();
    } catch (e) { toast(e.message); }
  };
  renders();
}

// ---------- agendar ----------
async function openSchedule(renderId, clip) {
  const accs = await api("/accounts");
  if (!accs.length) { toast("Conecte uma conta primeiro"); location.hash = "#/accounts"; return; }
  const dlg = document.createElement("div");
  dlg.style.cssText = "position:fixed;inset:0;background:#0008;display:flex;align-items:center;justify-content:center;z-index:20;padding:16px";
  const now = new Date(Date.now() + 3600e3 - new Date().getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
  dlg.innerHTML = `<div class="card" style="max-width:460px;width:100%"><h2>Agendar</h2>
    <label>Conta</label><select id="ac">${accs.map(a => `<option value="${a.id}">${esc(a.label)} (${esc(a.provider)})</option>`).join("")}</select>
    <label>Título</label><input id="ti" value="${esc(clip.title)}">
    <label>Legenda</label><textarea id="de" rows="3">${esc((clip.description || "") + "\n\n" + (clip.hashtags || ""))}</textarea>
    <label>Quando</label><input id="wh" type="datetime-local" value="${now}">
    <div class="row" style="margin-top:14px"><button class="btn" id="ok">Agendar</button><button class="btn ghost" id="now">Publicar agora</button><button class="btn ghost" id="x">Cancelar</button></div></div>`;
  document.body.appendChild(dlg);
  const send = async when => {
    try { await api("/posts", { method: "POST", body: { render_id: renderId, account_id: $("#ac", dlg).value, title: $("#ti", dlg).value, description: $("#de", dlg).value, scheduled_at: when } }); dlg.remove(); toast("agendado"); }
    catch (e) { toast(e.message); }
  };
  $("#ok", dlg).onclick = () => send(new Date($("#wh", dlg).value).getTime() / 1000);
  $("#now", dlg).onclick = () => send(null);
  $("#x", dlg).onclick = () => dlg.remove();
}

// ---------- contas ----------
async function viewAccounts() {
  const [provs, accs] = await Promise.all([api("/providers"), api("/accounts")]);
  const group = (k, t) => `<h2>${t}</h2><div class="grid">${provs.filter(p => p.kind === k).map(p => `<div class="card"><b>${esc(p.name)}</b><div class="mut">${esc(p.notes)}</div>
    <button class="btn ghost" style="margin-top:10px" data-add="${p.id}">Conectar</button></div>`).join("")}</div>`;
  app.innerHTML = `<h1>Contas</h1>
    <div class="card">${accs.length ? accs.map(a => `<div class="row"><div class="grow"><b>${esc(a.label)}</b> <span class="mut">${esc(a.provider)}</span></div><button class="btn ghost" data-del="${a.id}">Remover</button></div>`).join("") : '<span class="mut">Nenhuma conta conectada.</span>'}</div>
    ${group("internal", "Publicação interna (APIs oficiais, com os seus apps)")}${group("external", "Publicação externa (opcional)")}`;
  app.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => { await api("/accounts/" + b.dataset.del, { method: "DELETE" }); viewAccounts(); });
  app.querySelectorAll("[data-add]").forEach(b => b.onclick = () => {
    const p = provs.find(x => x.id === b.dataset.add);
    const dlg = document.createElement("div");
    dlg.style.cssText = "position:fixed;inset:0;background:#0008;display:flex;align-items:center;justify-content:center;z-index:20;padding:16px";
    dlg.innerHTML = `<div class="card" style="max-width:460px;width:100%"><h2>${esc(p.name)}</h2>
      <label>Nome da conta</label><input id="lb" value="${esc(p.name)}">
      ${p.fields.map(f => `<label>${esc(f.label)}</label><input data-k="${f.key}" ${f.secret ? 'type="password"' : ""} placeholder="${esc(f.help || "")}">`).join("")}
      ${p.id === "postiz" || p.id === "webhook" ? `<label>Rede (para o provedor externo)</label><select id="nw">${p.networks.map(n => `<option>${esc(n)}</option>`).join("")}</select>` : ""}
      <div class="err" id="er"></div><div class="row" style="margin-top:14px"><button class="btn" id="ok">Salvar</button><button class="btn ghost" id="x">Cancelar</button></div></div>`;
    document.body.appendChild(dlg);
    $("#x", dlg).onclick = () => dlg.remove();
    $("#ok", dlg).onclick = async () => {
      const credentials = Object.fromEntries([...dlg.querySelectorAll("[data-k]")].map(i => [i.dataset.k, i.value.trim()]));
      try { await api("/accounts", { method: "POST", body: { provider: p.id, network: $("#nw", dlg)?.value || p.networks[0], label: $("#lb", dlg).value, credentials } }); dlg.remove(); viewAccounts(); }
      catch (e) { $("#er", dlg).textContent = e.message; }
    };
  });
}

// ---------- posts ----------
async function viewPosts() {
  const ps = await api("/posts");
  app.innerHTML = `<h1>Agendados</h1>` + (ps.length ? ps.map(p => `<div class="card"><div class="row"><div class="grow"><b>${esc(p.title)}</b>
    <div class="mut">${esc(p.provider)} · ${new Date(p.scheduled_at * 1000).toLocaleString("pt-BR")}</div>${p.error ? `<div class="err">${esc(p.error)}</div>` : ""}
    ${p.result ? `<div class="mut">${esc((JSON.parse(p.result).url) || "")}</div>` : ""}</div>
    <span class="tag ${p.status === "published" ? "ok" : p.status === "failed" ? "bad" : ""}">${esc(p.status)}</span>
    ${p.status === "scheduled" ? `<button class="btn ghost" data-c="${p.id}">Cancelar</button>` : ""}</div></div>`).join("") : '<p class="mut">Nada agendado.</p>');
  app.querySelectorAll("[data-c]").forEach(b => b.onclick = async () => { await api("/posts/" + b.dataset.c, { method: "DELETE" }); viewPosts(); });
}

// ---------- rotas ----------
async function route() {
  clearTimeout(poll);
  try { if (!ME) ME = await api("/me"); } catch { ME = null; }
  if (!ME || !ME.id) { ME = null; nav(); return viewLogin(); }
  nav();
  const h = location.hash || "#/";
  try {
    if (h.startsWith("#/v/")) return await viewVideo(h.slice(4));
    if (h === "#/accounts") return await viewAccounts();
    if (h === "#/posts") return await viewPosts();
    if (h === "#/login") { location.hash = "#/"; return; }
    return viewHome();
  } catch (e) { toast(e.message); }
}
window.addEventListener("hashchange", route);
fetch("/api/config").then(r => r.json()).then(c => { CFG = c; route(); });
