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
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Cutso — ${status} · ${escapeHtml(opts.title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fira+Code:wght@400;500&family=Fira+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<script src="/theme.js"></script>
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
    color-scheme: dark;
  }
  :root[data-theme="light"] {
    --bg: #f6f8f9;
    --bg-elev: #eef2f3;
    --card: #ffffff;
    --card-hover: #eef2f3;
    --line: #d5dde0;
    --line-strong: #bcc8cc;
    --fg: #0f1a1d;
    --mut: #4b5b60;
    --acc: #0d9488;
    --acc-hover: #0f766e;
    --acc-fg: #ffffff;
    --acc-soft: #ccfbf1;
    --bad: #b91c1c;
    color-scheme: light;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: "Fira Sans", system-ui, -apple-system, sans-serif;
    font-size: 15px;
    line-height: 1.5;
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
    border-radius: 12px;
    padding: 24px;
  }
  .brand-mark {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    font-weight: 600;
    font-size: 15px;
    letter-spacing: -0.01em;
    color: var(--fg);
    text-decoration: none;
    margin-bottom: 20px;
  }
  .brand-icon {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: var(--acc);
    color: var(--acc-fg);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 14px;
    font-weight: 600;
  }
  .err-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-family: "Fira Code", ui-monospace, monospace;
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
    font-weight: 600;
    letter-spacing: -0.01em;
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
    min-height: 44px;
    min-width: 44px;
    padding: 0 16px;
    border-radius: 8px;
    border: 1px solid var(--acc);
    background: var(--acc);
    color: var(--acc-fg);
    font-family: inherit;
    font-size: 14px;
    font-weight: 500;
    text-decoration: none;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.2s ease, border-color 0.2s ease;
  }
  .btn:hover { background: var(--acc-hover); border-color: var(--acc-hover); }
  .btn:focus-visible {
    outline: 2px solid var(--acc);
    outline-offset: 2px;
  }
  .btn.ghost {
    background: var(--bg-elev);
    color: var(--fg);
    border-color: var(--line);
  }
  .btn.ghost:hover { background: var(--card-hover); border-color: var(--acc); }
</style>
</head>
<body data-error-kind="${escapeHtml(kind)}">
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
  <script src="/error-page.js"></script>
</body>
</html>`;
}
