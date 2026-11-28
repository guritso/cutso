import { api, fileUrl, toast } from "./api.js";
import { esc, I18N } from "./format.js";
import { ICONS } from "./icons.js";

// Shared status labels, queue badges, role badges, and thumbnail fallbacks.
export const STATUS_LABELS = {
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

export function statusText(status) {
  return Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : status || "";
}

export function statusTone(status) {
  if (status === "ready" || status === "completed" || status === "published") return "ok";
  if (status === "failed") return "bad";
  if (status === "queued") return "queue";
  if (!status || status === "cancelled") return "mut";
  return "warn";
}

export function queueStageLabel(stage) {
  if (stage === "transcribe") return I18N.ui("queued_for_transcription");
  if (stage === "render") return I18N.ui("queued_for_rendering");
  if (stage === "download") return I18N.ui("queued_for_download");
  return I18N.ui("queued");
}

export function queueStatusText(item) {
  const base = queueStageLabel(item?.queue_stage);
  const pos = Number(item?.queue_position || 0);
  const tot = Number(item?.queue_total || 0);
  if (pos > 0 && tot > 0) return I18N.ui("queue_position_total", { stage: base, position: pos, total: tot });
  if (pos > 0) return I18N.ui("queue_position", { stage: base, position: pos });
  return base;
}

export function cancelQueueButton(kind, id) {
  const label = I18N.ui(kind === "video" ? "remove_from_queue" : "cancel_render");
  return `<button type="button" class="btn ghost sm" data-cancel-kind="${kind}" data-cancel-id="${esc(id)}">${label}</button>`;
}

export function wireQueueCancellation(root, refresh) {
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

export function accountRoleBadge(role, showUser = true) {
  const key = role === "admin" || role === "paid" ? role : "user";
  if (key === "user" && !showUser) return "";
  return `<span class="account-role account-role-${key}">${I18N.ui(key)}</span>`;
}

// Render thumbnail HTML using a shared fallback strategy without inline JS handlers.
export function renderThumbnailHtml({
  hasLocalThumb = false,
  videoId = "",
  thumbnailUrl = "",
  thumbnailProxyUrl = "",
  sourceUrl = "",
  alt = "",
  fallbackText = "",
  fullHeightFallback = false,
}) {
  const proxyThumb = thumbnailProxyUrl ? fileUrl(thumbnailProxyUrl) : "";
  const preferProxy = Boolean(proxyThumb && /kick\.com/i.test(`${thumbnailUrl || ""} ${sourceUrl || ""}`));
  const thumbSrc = hasLocalThumb && videoId
    ? fileUrl(`/api/videos/${videoId}/thumb.jpg`)
    : preferProxy
      ? proxyThumb
      : thumbnailUrl || proxyThumb || "";
  const proxyAttr = !hasLocalThumb && !preferProxy && proxyThumb ? ` data-proxy="${esc(proxyThumb)}"` : "";
  const fallbackHtml = `<div class="thumb-fallback${fullHeightFallback ? " thumb-fallback-fill" : ""}">${ICONS.film}${
    fallbackText ? `<span>${esc(fallbackText)}</span>` : ""
  }</div>`;
  if (!thumbSrc) return fallbackHtml;
  return `<img class="js-thumb-img" src="${esc(thumbSrc)}"${proxyAttr} alt="${esc(alt)}" referrerpolicy="no-referrer" data-fallback-text="${esc(fallbackText)}" data-fallback-fill="${fullHeightFallback ? "1" : "0"}">`;
}

// Attach safe error fallback listeners for thumbnail images rendered via renderThumbnailHtml.
export function wireThumbnails(root = document) {
  root.querySelectorAll("img.js-thumb-img").forEach((img) => {
    if (img.dataset.thumbWired === "1") return;
    img.dataset.thumbWired = "1";
    img.addEventListener("error", () => {
      if (img.dataset.proxy && !img.dataset.proxied) {
        img.dataset.proxied = "1";
        img.src = img.dataset.proxy;
        return;
      }
      const fallback = document.createElement("div");
      fallback.className = `thumb-fallback${img.dataset.fallbackFill === "1" ? " thumb-fallback-fill" : ""}`;
      fallback.innerHTML = ICONS.film;
      if (img.dataset.fallbackText) {
        const span = document.createElement("span");
        span.textContent = img.dataset.fallbackText;
        fallback.appendChild(span);
      }
      img.replaceWith(fallback);
    });
  });
}
