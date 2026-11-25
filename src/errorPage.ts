import type { Request } from "express";

export interface ErrorPageOptions {
  status: number;
  title: string;
  message: string;
  path?: string;
  secondaryHref?: string;
  secondaryLabel?: string;
  kind?: "not_found" | "method_not_allowed" | "oauth" | "server_error";
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => (
    {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c] || c
  ));
}

export function wantsHtmlError(req: Request): boolean {
  if (req.path.startsWith("/api/") || req.path === "/api") return false;
  if (req.path.startsWith("/.well-known/")) return false;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const accept = String(req.headers.accept || "").toLowerCase();
  if (!accept) return false;
  return accept.includes("text/html") || accept.includes("application/xhtml+xml");
}

export function renderErrorPage(opts: ErrorPageOptions): string {
  const status = Number.isFinite(opts.status) ? Math.max(400, Math.min(599, Math.round(opts.status))) : 500;
  const kind = opts.kind || (status === 404 ? "not_found" : status === 405 ? "method_not_allowed" : "server_error");
  const cleanPath = opts.path ? String(opts.path).slice(0, 220) : "";
  const hasSecondaryLink = Boolean(opts.secondaryHref && opts.secondaryLabel);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cutso — ${status} · ${escapeHtml(opts.title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #0b0b0e;
    --bg-elev: #111116;
    --card: #16161d;
    --card-hover: #1b1b24;
    --line: #242430;
    --line-strong: #323244;
    --fg: #f3f3f7;
    --mut: #8f8fa3;
    --acc: #2dd4bf;
    --acc-hover: #5eead4;
    --acc-fg: #041513;
    --acc-soft: rgba(45, 212, 191, 0.14);
    --bad: #ef4444;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: "Plus Jakarta Sans", system-ui, -apple-system, sans-serif;
    font-size: 14px;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .err-card {
    width: 100%;
    max-width: 500px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 28px;
  }
  .brand-mark {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-weight: 700;
    font-size: 15px;
    letter-spacing: -0.01em;
    color: var(--fg);
    text-decoration: none;
    margin-bottom: 22px;
  }
  .brand-icon {
    width: 26px;
    height: 26px;
    border-radius: 7px;
    background: var(--acc);
    color: var(--acc-fg);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 14px;
    font-weight: 700;
  }
  .err-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 12.5px;
    color: var(--mut);
    margin-bottom: 10px;
  }
  .err-status {
    color: var(--acc);
    font-weight: 600;
  }
  .err-path {
    color: var(--mut);
    word-break: break-all;
  }
  h1 {
    margin: 0 0 10px;
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.25;
    text-wrap: balance;
  }
  .err-msg {
    margin: 0 0 24px;
    color: var(--mut);
    font-size: 14px;
    line-height: 1.6;
  }
  .err-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 9px 18px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: var(--acc);
    color: var(--acc-fg);
    font-family: inherit;
    font-size: 13.5px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.15s ease, border-color 0.15s ease;
  }
  .btn:hover { background: var(--acc-hover); }
  .btn:focus-visible {
    outline: 2px solid var(--acc);
    outline-offset: 2px;
  }
  .btn.ghost {
    background: var(--bg-elev);
    color: var(--fg);
    border-color: var(--line-strong);
  }
  .btn.ghost:hover { background: var(--card-hover); }
</style>
</head>
<body>
  <main class="err-card">
    <a class="brand-mark" href="/">
      <span class="brand-icon" aria-hidden="true">✂</span>
      <span>Cutso</span>
    </a>
    <div class="err-meta">
      <span class="err-status">HTTP ${status}</span>
      ${cleanPath ? `<span aria-hidden="true">·</span><span class="err-path">${escapeHtml(cleanPath)}</span>` : ""}
    </div>
    <h1 id="errTitle">${escapeHtml(opts.title)}</h1>
    <p class="err-msg" id="errMsg">${escapeHtml(opts.message)}</p>
    <div class="err-actions">
      <a class="btn" id="errHome" href="/">Back to Cutso</a>
      ${
        hasSecondaryLink
          ? `<a class="btn ghost" id="errSec" href="${escapeHtml(opts.secondaryHref!)}">${escapeHtml(opts.secondaryLabel!)}</a>`
          : `<button class="btn ghost" id="errBack" type="button">Go back</button>`
      }
    </div>
  </main>
  <script>
    (function () {
      var backBtn = document.getElementById("errBack");
      if (backBtn) {
        backBtn.addEventListener("click", function () {
          if (window.history.length > 1) window.history.back();
          else window.location.href = "/";
        });
      }
      var lang = "en";
      try {
        var saved = localStorage.getItem("cutso_lang");
        if (saved === "pt" || saved === "es" || saved === "en") lang = saved;
        else {
          var raw = (navigator.languages && navigator.languages[0]) || navigator.language || "en";
          var base = String(raw).toLowerCase().split(/[-_]/)[0];
          if (base === "pt" || base === "es") lang = base;
        }
      } catch (e) {}
      if (lang === "en") return;
      var i18n = {
        pt: {
          home: "Voltar ao Cutso",
          back: "Voltar",
          secMcp: "Configurações MCP",
          not_found_title: "Página não encontrada",
          not_found_msg: "O endereço acessado não existe ou foi movido.",
          method_not_allowed_title: "Endpoint exclusivo para clientes MCP",
          method_not_allowed_msg: "Este endereço aceita apenas requisições POST automáticas durante a autenticação OAuth do ChatGPT ou Claude.",
          oauth_title: "Solicitação OAuth inválida",
          server_error_title: "Algo deu errado",
          server_error_msg: "Não foi possível processar esta solicitação no momento."
        },
        es: {
          home: "Volver a Cutso",
          back: "Volver",
          secMcp: "Configuración MCP",
          not_found_title: "Página no encontrada",
          not_found_msg: "La dirección solicitada no existe o fue movida.",
          method_not_allowed_title: "Endpoint exclusivo para clientes MCP",
          method_not_allowed_msg: "Esta dirección solo acepta solicitudes POST automáticas durante la autenticación OAuth de ChatGPT o Claude.",
          oauth_title: "Solicitud OAuth inválida",
          server_error_title: "Algo salió mal",
          server_error_msg: "No se pudo procesar esta solicitud en este momento."
        }
      }[lang];
      if (!i18n) return;
      document.documentElement.lang = lang === "pt" ? "pt-BR" : lang;
      var homeEl = document.getElementById("errHome");
      if (homeEl) homeEl.textContent = i18n.home;
      if (backBtn) backBtn.textContent = i18n.back;
      var secEl = document.getElementById("errSec");
      if (secEl && ${JSON.stringify(kind)} === "method_not_allowed") secEl.textContent = i18n.secMcp;
      var titleEl = document.getElementById("errTitle");
      var msgEl = document.getElementById("errMsg");
      var kind = ${JSON.stringify(kind)};
      if (kind === "not_found" && titleEl && msgEl) {
        titleEl.textContent = i18n.not_found_title;
        msgEl.textContent = i18n.not_found_msg;
      } else if (kind === "method_not_allowed" && titleEl && msgEl) {
        titleEl.textContent = i18n.method_not_allowed_title;
        msgEl.textContent = i18n.method_not_allowed_msg;
      } else if (kind === "oauth" && titleEl) {
        titleEl.textContent = i18n.oauth_title;
      } else if (kind === "server_error" && titleEl && msgEl) {
        titleEl.textContent = i18n.server_error_title;
        msgEl.textContent = i18n.server_error_msg;
      }
    })();
  </script>
</body>
</html>`;
}
