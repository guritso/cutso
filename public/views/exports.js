import { api, fileUrl, toast } from "../core/api.js";
import { $, esc, fmt, fmtSizeMb, I18N } from "../core/format.js";
import { ICONS } from "../core/icons.js";
import { state } from "../core/state.js";
import { cancelQueueButton, statusText, wireQueueCancellation } from "../core/status.js";
import { openConfirmDialog } from "../components/modal.js";
import { renderRenderStage, wireCutsoPlayers } from "../components/player.js";
import { renderShell } from "../components/shell.js";
import { renderEmptyState, renderLoadingSkeleton } from "../components/states.js";

const cardMarkup = new WeakMap();
let refreshId = 0;

// Rendered 9:16 exports gallery with queue tracking and delete confirmation.
export async function viewExports() {
  renderShell("exports", I18N.ui("exports"));
  const app = $("#app");
  if (!app.querySelector("[data-exports-all]")) {
    app.innerHTML = `
      <div class="section-bar clip-toolbar">
        <h2 class="section-title"></h2>
        <label class="config-toggle">
          <input type="checkbox" data-exports-all>
          <span>${I18N.ui("exports_show_all")}</span>
        </label>
      </div>
      <div data-exports-empty>${renderLoadingSkeleton("exports")}</div>
      <div class="clips-grid" data-exports-grid hidden></div>
    `;
    app.querySelector("[data-exports-all]").onchange = () => {
      void refreshExports().catch((error) => toast(I18N.error(error)));
    };
  }
  await refreshExports();
}

async function refreshExports() {
  if (location.hash !== "#/exports") return;
  const app = $("#app");
  const filter = app.querySelector("[data-exports-all]");
  if (!filter) return;
  clearTimeout(state.poll);
  const id = ++refreshId;
  const showAll = filter.checked;
  const rs = await api(showAll ? "/renders" : "/renders?scope=used");
  if (id !== refreshId || !filter.isConnected || location.hash !== "#/exports") return;

  const grid = app.querySelector("[data-exports-grid]");
  const empty = app.querySelector("[data-exports-empty]");
  grid.hidden = !rs.length;
  empty.hidden = Boolean(rs.length);
  empty.innerHTML = rs.length ? "" : renderEmptyState({
    icon: ICONS.film,
    title: I18N.ui(showAll ? "no_videos_exported_yet" : "exports_no_used_renders"),
    description: I18N.ui(showAll ? "open_a_project_in_cut_video_and_click_render_9" : "exports_show_all_hint"),
    actionHtml: showAll ? `<a class="btn" href="#/">${I18N.ui("go_to_cut_video")}</a>` : "",
  });
  const heading = app.querySelector(".section-title");
  const headingText = I18N.ui("rendered_videos_count", { count: rs.length });
  if (heading.textContent !== headingText) heading.textContent = headingText;

  const cards = new Map(Array.from(grid.children, (card) => [card.dataset.renderId, card]));
  const renderIds = new Set(rs.map((r) => String(r.id)));
  for (const [renderId, card] of cards) {
    if (!renderIds.has(renderId)) card.remove();
  }
  let next = grid.firstElementChild;
  for (const r of rs) {
    const renderId = String(r.id);
    const card = cards.get(renderId) ?? document.createElement("article");
    const markup = renderExportCard(r);
    if (cardMarkup.get(card) !== markup) {
      card.className = "clip-grid-card";
      card.dataset.renderId = renderId;
      card.innerHTML = markup;
      cardMarkup.set(card, markup);
      wireExportCard(card);
    }
    if (card !== next) grid.insertBefore(card, next);
    next = card.nextElementSibling;
  }

  if (rs.some((r) => ["queued", "processing"].includes(r.status))) {
    state.poll = setTimeout(() => void refreshExports().catch(() => {}), 2500);
  }
}

function renderExportCard(r) {
  const completed = r.status === "completed";
  const title = r.clip_title || I18N.ui("clip");
  const size = fmtSizeMb(r.size);
  return `
    <div class="clip-grid-media">
      <div class="render-preview-box">${renderRenderStage(r, "grid")}</div>
      ${r.duration ? `<span class="clip-grid-duration num">${fmt(r.duration)}</span>` : ""}
    </div>
    <h3 class="clip-grid-title" data-no-i18n title="${esc(title)}">${esc(title)}</h3>
    ${
      completed
        ? `<div class="clip-grid-meta">
      <span class="status-text ok">${esc(statusText(r.status))}</span>${size ? ` · <span class="num">${size}</span>` : ""}
    </div>`
        : ""
    }
    <div class="clip-grid-actions">
      ${completed ? `<a class="btn sm clip-grid-primary" href="${fileUrl(`/api/renders/${r.id}/file?download=true`)}">${I18N.ui("download")}</a>` : ""}
      <a class="btn ghost sm" href="#/v/${r.video_id}">${I18N.ui("open")}</a>
      ${["queued", "processing"].includes(r.status) ? cancelQueueButton("render", r.id) : `<button type="button" class="btn danger sm" data-del-render="${r.id}">${I18N.ui("delete")}</button>`}
    </div>
  `;
}

function wireExportCard(card) {
  wireCutsoPlayers(card);
  wireQueueCancellation(card, refreshExports);

  card.querySelectorAll("[data-del-render]").forEach((btn) => {
    btn.onclick = async () => {
      const ok = await openConfirmDialog({
        title: I18N.ui("delete"),
        message: I18N.ui("delete_render_confirm"),
        confirmLabel: I18N.ui("delete"),
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        await api("/renders/" + btn.dataset.delRender, { method: "DELETE" });
        toast(I18N.ui("rendered_video_deleted"));
        await refreshExports();
      } catch (err) {
        toast(I18N.error(err));
        btn.disabled = false;
      }
    };
  });
}
