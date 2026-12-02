import { api, toast } from "../core/api.js";
import { $, esc, fmt, I18N, isValidVideoUrl, readLocalVideoMeta } from "../core/format.js";
import { ICONS, iconLabel } from "../core/icons.js";
import { defaultMaxClips, state } from "../core/state.js";
import {
  queueStatusText,
  renderThumbnailHtml,
  statusText,
  statusTone,
  wireThumbnails,
} from "../core/status.js";
import { renderShell } from "../components/shell.js";
import { renderEmptyState, renderErrorPanel, renderLoadingSkeleton } from "../components/states.js";

// Home workspace: video link/file import hero and searchable project gallery.
export async function viewHome() {
  const app = $("#app");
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
        <button type="button" class="btn ghost sm" id="refresh">${iconLabel(ICONS.refresh, I18N.ui("refresh"))}</button>
      </div>
    </div>
    <div id="list">${renderLoadingSkeleton("home")}</div>
  `;

  function setUrlError(msg) {
    const errEl = $("#urlErr");
    if (!errEl) return;
    errEl.textContent = msg ? I18N.message(msg) : "";
    errEl.hidden = !msg;
    $("#url")?.setAttribute("aria-invalid", String(Boolean(msg)));
  }

  async function probeAndOpenConfigure(rawUrl, explicitTrigger) {
    const urlStr = String(rawUrl || "").trim();
    if (!urlStr) {
      if (explicitTrigger) {
        setUrlError(I18N.ui("paste_a_link_or_upload_a_video_file"));
        toast(I18N.ui("paste_a_link_or_upload_a_video_file"));
        $("#url")?.focus();
      }
      return;
    }
    if (!urlStr.startsWith("http://") && !urlStr.startsWith("https://")) {
      if (explicitTrigger) {
        setUrlError(I18N.ui("enter_a_valid_http_s_link"));
        toast(I18N.ui("enter_a_valid_http_s_link"));
        $("#url")?.focus();
      }
      return;
    }
    if (!isValidVideoUrl(urlStr)) {
      if (explicitTrigger) {
        setUrlError(I18N.ui("enter_the_direct_link_to_a_video_livestream_or_mp4"));
        toast(I18N.ui("enter_the_direct_link_to_a_video_livestream_or_mp4"));
        $("#url")?.focus();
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
      let meta = await api("/videos/probe", { method: "POST", body: { url: urlStr } });
      lastFailedUrl = "";
      if (meta.reused) {
        meta = await api("/videos/" + meta.video_id);
        meta.duration_detected = Boolean(meta.duration);
      }
      state.pendingDraft = {
        kind: "url",
        url: urlStr,
        title: meta.title || urlStr,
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
      lastFailedUrl = urlStr;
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
      if (isValidVideoUrl(u)) void probeAndOpenConfigure(u, false);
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
        void probeAndOpenConfigure(u, false);
      }
    }, 450);
  };

  $("#url").onkeydown = (e) => {
    if (e.key === "Enter") {
      clearTimeout(probeTimer);
      void probeAndOpenConfigure($("#url").value, true);
    }
  };

  $("#file").onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const meta = await readLocalVideoMeta(f);
    state.pendingDraft = {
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

  function syncFilterTabButtons() {
    $("#statusTabs")
      ?.querySelectorAll("[data-st]")
      .forEach((btn) => {
        const active = btn.dataset.st === statusFilter;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", String(active));
      });
  }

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
    if (!el) return;
    if (!list.length) {
      el.className = "";
      const hasFilteredEmpty = allVideos.length > 0;
      el.innerHTML = renderEmptyState({
        icon: ICONS.film,
        title: hasFilteredEmpty ? I18N.ui("no_videos_found_for_this_filter") : I18N.ui("no_videos_analyzed_yet"),
        description: hasFilteredEmpty ? "" : I18N.ui("paste_a_link_above_or_upload_an_mp4_mov_file"),
        actionHtml: hasFilteredEmpty
          ? `<button type="button" class="btn ghost sm" id="clearFiltersBtn">${I18N.ui("clear_filters")}</button>`
          : "",
      });
      const clearBtn = $("#clearFiltersBtn", el);
      if (clearBtn) {
        clearBtn.onclick = () => {
          searchQ = "";
          statusFilter = "all";
          const searchEl = $("#search");
          if (searchEl) searchEl.value = "";
          syncFilterTabButtons();
          renderList();
        };
      }
      return;
    }

    el.className = "projects-grid";
    el.innerHTML = list
      .map((v) => {
        const isQueued = v.status === "queued";
        const active = !["ready", "failed", "draft"].includes(v.status);
        const progress = Math.max(0, Math.min(100, Number(v.progress) || 0));
        const statusCls = statusTone(v.status);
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
              ${renderThumbnailHtml({
                hasLocalThumb: Boolean(v.has_thumbnail || v.thumbnail_path),
                videoId: v.id,
                thumbnailUrl: v.thumbnail_url || "",
                thumbnailProxyUrl: v.thumbnail_proxy_url || "",
                sourceUrl: v.source_url || "",
                alt: v.title || "",
                fallbackText: v.author || I18N.ui("video"),
              })}
              ${v.duration ? `<span class="thumb-duration">${fmt(v.duration)}</span>` : ""}
              ${
                active
                  ? `<span class="thumb-status status-text ${statusCls}">${esc(statusLabel)}</span>
                     <div class="bar thumb-progress${isQueued ? " queued" : ""}"><i style="width:${isQueued ? 100 : progress}%"></i></div>`
                  : ""
              }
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
    wireThumbnails(el);
  }

  $("#statusTabs")
    .querySelectorAll("[data-st]")
    .forEach((b) => {
      b.onclick = () => {
        statusFilter = b.dataset.st;
        syncFilterTabButtons();
        renderList();
      };
    });

  async function load(showSkeleton = false) {
    const listEl = $("#list");
    if (showSkeleton && listEl) {
      listEl.className = "";
      listEl.innerHTML = renderLoadingSkeleton("home");
    }
    try {
      allVideos = await api("/videos");
      if (location.hash !== "#/" && location.hash !== "") return;
      renderList();
      clearTimeout(state.poll);
      if (allVideos.some((v) => !["ready", "failed", "draft"].includes(v.status))) {
        state.poll = setTimeout(() => void load(false), 2500);
      }
    } catch (e) {
      const msg = I18N.error(e);
      toast(msg);
      if (listEl && !allVideos.length) {
        listEl.className = "";
        listEl.innerHTML = renderErrorPanel({
          message: msg,
          retryId: "retryVideosBtn",
        });
        const retryBtn = $("#retryVideosBtn", listEl);
        if (retryBtn) retryBtn.onclick = () => void load(true);
      }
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
  $("#refresh").onclick = () => void load(false);

  await load(true);
}
