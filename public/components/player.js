import { fileUrl } from "../core/api.js";
import { $, esc, fmt, I18N } from "../core/format.js";
import { ICONS } from "../core/icons.js";
import { queueStatusText, statusText } from "../core/status.js";

// Custom accessible 9:16 video player and unified render stage presenter.
export function buildCutsoPlayerHtml(src, { lazyPreview = false, className = "", duration = 0 } = {}) {
  const knownDur = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 0;
  return `
    <div class="cutso-player ${esc(className)}" data-cutso-player data-known-duration="${knownDur}">
      <video playsinline ${lazyPreview ? 'preload="none" data-lazy-preview' : 'preload="metadata"'} src="${esc(src)}"></video>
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
          <button type="button" class="cutso-vp-btn" data-vp="mute" aria-label="${I18N.ui("mute")}" title="${I18N.ui("mute")}" aria-pressed="false">${ICONS.vol}</button>
          <button type="button" class="cutso-vp-btn" data-vp="rw" aria-label="${I18N.ui("rewind_5_seconds")}" title="${I18N.ui("rewind_5_seconds")}">${ICONS.rw}</button>
          <button type="button" class="cutso-vp-btn is-primary" data-vp="play" aria-label="${I18N.ui("play")}" title="${I18N.ui("play")}">${ICONS.play}</button>
          <button type="button" class="cutso-vp-btn" data-vp="fw" aria-label="${I18N.ui("forward_5_seconds")}" title="${I18N.ui("forward_5_seconds")}">${ICONS.fw}</button>
          <button type="button" class="cutso-vp-btn" data-vp="fs" aria-label="${I18N.ui("fullscreen")}" title="${I18N.ui("fullscreen")}" aria-pressed="false">${ICONS.fsEnter}</button>
        </div>
      </div>
    </div>
  `;
}

const playerSync = new WeakMap();
const lazyPreviewSelector = "video[data-lazy-preview]";
let previewObserver;

function loadPreview(video) {
  video.preload = "metadata";
  video.removeAttribute("data-lazy-preview");
  previewObserver?.unobserve(video);
}

function observePreview(video) {
  if (!video.matches(lazyPreviewSelector)) return;
  if (typeof IntersectionObserver !== "function") {
    loadPreview(video);
    return;
  }
  if (!previewObserver) {
    previewObserver = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting && target.isConnected) loadPreview(target);
      }
    });
    new MutationObserver((records) => {
      for (const { removedNodes } of records) {
        for (const node of removedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE || node.isConnected) continue;
          if (node.matches(lazyPreviewSelector)) previewObserver.unobserve(node);
          node.querySelectorAll(lazyPreviewSelector).forEach((video) => previewObserver.unobserve(video));
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }
  previewObserver.observe(video);
}

function syncFullscreenPlayers() {
  document.querySelectorAll("[data-cutso-player]").forEach((wrap) => playerSync.get(wrap)?.());
}

export function wireCutsoPlayers(root = document) {
  if (!root || !root.querySelectorAll) return;
  document.addEventListener("fullscreenchange", syncFullscreenPlayers);
  document.addEventListener("webkitfullscreenchange", syncFullscreenPlayers);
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
    observePreview(video);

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
        playBtn.innerHTML = playing ? ICONS.pause : ICONS.play;
        const lbl = playing ? I18N.ui("pause") : I18N.ui("play");
        playBtn.setAttribute("aria-label", lbl);
        playBtn.title = lbl;
      }
      if (muteBtn) {
        const isMuted = Boolean(video.muted || video.volume === 0);
        muteBtn.innerHTML = isMuted ? ICONS.muted : ICONS.vol;
        muteBtn.setAttribute("aria-pressed", isMuted ? "true" : "false");
        const lbl = isMuted ? I18N.ui("unmute") : I18N.ui("mute");
        muteBtn.setAttribute("aria-label", lbl);
        muteBtn.title = lbl;
      }
      if (fsBtn) {
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        const inFs = fsEl === wrap || fsEl === video;
        fsBtn.innerHTML = inFs ? ICONS.fsExit : ICONS.fsEnter;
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

    if (hud) hud.addEventListener("click", (e) => e.stopPropagation());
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
        if (dragging) seekAtClientX(e.clientX);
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
    playerSync.set(wrap, sync);
    sync();
  });
}

// Unified stage markup shared between clip grid cards and full clip editor pane.
export function renderRenderStage(renderObj, variant = "grid") {
  const baseCls = variant === "grid" ? "clip-grid-stage" : "render-slot-frame";
  if (!renderObj) {
    return `
      <div class="${baseCls} empty">
        <div class="stage-empty-title">${I18N.ui("vertical_preview")}</div>
        <div class="mut stage-sub-note">${I18N.ui("processing_status_and_video_will_appear_here")}</div>
      </div>`;
  }
  if (renderObj.status === "completed") {
    return `
      <div class="${variant === "grid" ? "clip-grid-stage" : "render-active-pane"}">
        ${buildCutsoPlayerHtml(fileUrl(`/api/renders/${renderObj.id}/file`), {
          lazyPreview: true,
          duration: renderObj.duration,
        })}
      </div>`;
  }
  if (renderObj.status === "failed") {
    return `
      <div class="${baseCls} failed">
        <span class="status-text bad">${esc(statusText(renderObj.status))}</span>
        ${renderObj.error ? `<div class="err err-compact">${esc(I18N.message(renderObj.error))}</div>` : ""}
      </div>`;
  }
  if (renderObj.status === "queued") {
    return `
      <div class="${baseCls} queued">
        <span class="status-text queue">${esc(queueStatusText({ ...renderObj, queue_stage: "render" }))}</span>
        <div class="bar queued stage-progress-bar"><i style="width:100%"></i></div>
        <div class="mut stage-sub-note">${I18N.ui("waiting_for_a_free_slot_in_the_render_queue")}</div>
      </div>`;
  }
  const rPct = Math.max(8, Math.min(99, Number(renderObj.progress ?? 35)));
  return `
    <div class="${baseCls} active">
      <span class="status-text warn"><span>${esc(statusText(renderObj.status))}</span> <span aria-hidden="true">·</span> <span class="num">${rPct}%</span></span>
      <div class="bar stage-progress-bar"><i style="width:${rPct}%"></i></div>
      <div class="mut stage-sub-note">${esc(I18N.message(renderObj.message) || I18N.ui("generating_9_16_preview"))}</div>
    </div>`;
}
