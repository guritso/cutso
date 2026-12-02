import { api, toast } from "../core/api.js";
import { $, esc, fmtDate, I18N } from "../core/format.js";
import { SHORT_NAMES } from "../core/icons.js";
import { statusText, statusTone } from "../core/status.js";
import { openScheduleModal } from "./schedule-modal.js";

// Shared scheduled post row presenter and action bindings for Calendar and Queue views.
function parsePostResult(rawResult) {
  if (!rawResult) return "";
  try {
    const parsed = JSON.parse(rawResult);
    return parsed?.url || parsed?.note || "";
  } catch {
    return "";
  }
}

function formatPostTarget(post) {
  const providerName = SHORT_NAMES[post.provider] || post.provider;
  const channelSummary = post.channels?.length
    ? post.channels.map((ch) => SHORT_NAMES[ch.identifier] || ch.identifier).join(", ")
    : post.network && post.network !== post.provider && post.network !== "qualquer"
      ? post.network
      : "";
  return channelSummary ? `${providerName} (${channelSummary})` : providerName;
}

export function renderPostItemHtml(post, { layout = "list" } = {}) {
  const isCalendar = layout === "calendar";
  const timeText = isCalendar
    ? I18N.date(post.scheduled_at * 1000, { hour: "2-digit", minute: "2-digit" })
    : fmtDate(post.scheduled_at);
  const actionBtn =
    post.status === "scheduled"
      ? `<div class="row row-gap-sm">
          <button type="button" class="btn ghost sm" data-edit-post="${esc(post.id)}">${I18N.ui("edit")}</button>
          <button type="button" class="btn danger sm" data-c="${esc(post.id)}">${I18N.ui("cancel")}</button>
        </div>`
      : post.status === "failed" || post.status === "cancelled"
        ? `<button type="button" class="btn danger sm" data-rm="${esc(post.id)}">${I18N.ui("remove")}</button>`
        : "";
  const resultNote = !isCalendar ? parsePostResult(post.result) : "";

  const inner = `
    <div class="${isCalendar ? "list-item post-cal-item" : "row post-list-row"}">
      <div class="grow">
        <strong>${esc(post.title || I18N.ui("untitled"))}</strong>
        <div class="meta-line post-meta-line">
          <span>${esc(formatPostTarget(post))}</span>
          <span aria-hidden="true">·</span>
          <span class="num">${esc(timeText)}</span>
          <span aria-hidden="true">·</span>
          <span class="status-text ${statusTone(post.status)}">${esc(statusText(post.status))}</span>
        </div>
        ${post.error ? `<div class="err">${esc(I18N.message(post.error))}</div>` : ""}
        ${resultNote ? `<div class="mut post-result-note">${esc(resultNote)}</div>` : ""}
      </div>
      ${actionBtn}
    </div>
  `;

  return isCalendar ? inner : `<div class="card">${inner}</div>`;
}

export function wirePostActions(root, { posts = [], failedPosts = [], onRefresh }) {
  const byId = new Map(posts.map((p) => [String(p.id), p]));

  root.querySelectorAll("[data-edit-post]").forEach((btn) => {
    btn.onclick = () => {
      const post = byId.get(btn.dataset.editPost);
      if (!post) return;
      void openScheduleModal({ post, onScheduled: onRefresh });
    };
  });

  root.querySelectorAll("[data-c]").forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api("/posts/" + btn.dataset.c, { method: "DELETE" });
        toast(I18N.ui("schedule_cancelled"));
        await onRefresh();
      } catch (err) {
        toast(I18N.error(err));
        btn.disabled = false;
      }
    };
  });

  root.querySelectorAll("[data-rm]").forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api("/posts/" + btn.dataset.rm + "?remove=true", { method: "DELETE" });
        toast(I18N.ui("post_removed"));
        await onRefresh();
      } catch (err) {
        toast(I18N.error(err));
        btn.disabled = false;
      }
    };
  });

  const clearBtn = $("#clearFailedPosts", root);
  if (clearBtn) {
    clearBtn.onclick = async () => {
      clearBtn.disabled = true;
      try {
        await Promise.all(failedPosts.map((p) => api("/posts/" + p.id + "?remove=true", { method: "DELETE" })));
        toast(I18N.ui("failed_posts_removed"));
        await onRefresh();
      } catch (err) {
        toast(I18N.error(err));
        clearBtn.disabled = false;
      }
    };
  }
}
