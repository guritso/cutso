import { api, fileUrl, toast } from "../core/api.js";
import {
  CAPTION_SIZE_PX,
  CAPTION_STYLE_HEX,
  clipRenderRequest,
  pickSampleCaption,
  readClipFields,
  readClipOptions,
  renderCaptionPositionSelect,
  resolveClipOptions,
} from "../core/clip-options.js";
import { $, esc, fmt, fmtDate, fmtSizeMb, formatCropLabel, I18N } from "../core/format.js";
import { ICONS } from "../core/icons.js";
import { state } from "../core/state.js";
import { cancelQueueButton, queueStatusText, statusText, statusTone, wireQueueCancellation } from "../core/status.js";
import { openBackdropModal, openConfirmDialog } from "./modal.js";
import { buildCutsoPlayerHtml, renderRenderStage, wireCutsoPlayers } from "./player.js";
import { openScheduleModal } from "./schedule-modal.js";

// Clip grid card, full-featured 9:16 editor, edit modal, and render status polling.
const closeClipWarning = new WeakMap();

function closeWarningsOutside(event) {
  document.querySelectorAll("[data-warn-wrap].is-open").forEach((wrap) => {
    if (!wrap.contains(event.target)) closeClipWarning.get(wrap)?.();
  });
}

export function renderWarnSlot(slotEl, clipId, renderObj, alignLeft = false) {
  if (!slotEl) return;
  const warnings = Array.isArray(renderObj?.warnings) ? renderObj.warnings.filter(Boolean) : [];
  if (!warnings.length) {
    delete slotEl.dataset.warnKey;
    slotEl.hidden = true;
    slotEl.innerHTML = "";
    return;
  }
  const text = warnings.map((w) => I18N.message(w)).join(" · ");
  const seenKey = `${clipId}:${renderObj.id}:${text}`;
  if (slotEl.dataset.warnKey === seenKey && slotEl.firstElementChild) {
    slotEl.hidden = false;
    return;
  }
  slotEl.dataset.warnKey = seenKey;
  slotEl.hidden = false;

  const startOpen = !state.clipWarnSeen.has(seenKey);
  state.clipWarnSeen.add(seenKey);

  slotEl.innerHTML = `
    <span class="clip-warn-wrap ${alignLeft ? "align-left" : ""} ${startOpen ? "is-open" : ""}" data-warn-wrap>
      <button type="button" class="clip-warn-btn" data-warn-btn aria-label="${esc(I18N.ui("view_warning"))}" aria-expanded="${startOpen ? "true" : "false"}" title="${esc(text)}">!</button>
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

  closeClipWarning.set(wrap, () => {
    clearTimeout(collapseTimer);
    setOpen(false);
  });
  document.addEventListener("click", closeWarningsOutside);
}

export function renderLiveStageHtml() {
  return `
    <div class="live-stage-916" data-live-stage>
      <div class="live-stage-bg" data-live-bg hidden></div>
      <div class="live-stage-fg">
        <div class="live-stage-frame" data-live-frame></div>
      </div>
      <div class="live-overlay-title" data-prev-title data-no-i18n hidden></div>
      <div class="live-overlay-caption" data-prev-caption data-no-i18n hidden></div>
      <div class="live-overlay-credits" data-prev-credits data-no-i18n hidden></div>
    </div>
  `;
}

export function clipCard(c, v, viewMode = "full", isModal = false) {
  const duration = c.end - c.start;
  if (viewMode === "grid" && !isModal) {
    return `
      <article class="clip-grid-card" id="c${c.id}">
        <div class="clip-grid-media">
          <div class="render-preview-box" data-r>
            ${renderRenderStage(null, "grid")}
          </div>
          <span class="score-box sm clip-grid-score">${c.score ?? "-"}</span>
          <span class="clip-warn-slot clip-grid-warning" data-grid-warn hidden></span>
          <span class="clip-grid-duration num" data-grid-duration>${fmt(duration)}</span>
        </div>
        <h3 class="clip-grid-title" data-grid-title data-no-i18n title="${esc(c.title || I18N.ui("clip"))}">${esc(c.title || I18N.ui("clip"))}</h3>
        <div class="clip-grid-meta">
          <span class="num" data-times>${fmt(c.start)}–${fmt(c.end)}</span>
          <span data-grid-status> · ${I18N.ui("not_rendered")}</span>
        </div>
        <div class="clip-grid-actions">
          <button type="button" class="btn sm clip-grid-primary" data-grid-schedule hidden>${I18N.ui("schedule_post_action")}</button>
          <button type="button" class="btn ghost sm" data-edit-clip="${c.id}">${I18N.ui("edit")}</button>
          <span data-grid-cancel></span>
          <a class="btn ghost sm icon-btn" data-grid-download aria-label="${I18N.ui("download_mp4")}" title="${I18N.ui("download_mp4")}" hidden>${ICONS.download}</a>
          <button type="button" class="btn sm clip-grid-primary" data-a="render-quick">${I18N.ui("render")}</button>
        </div>
      </article>
    `;
  }

  const resolved = resolveClipOptions(c, v);
  const videoSmartFraming = v.options?.smart_framing ?? "off";
  const clipSmartFraming = resolved.smart_framing ?? "";
  const autoFraming = (resolved.smart_framing ?? videoSmartFraming) === "auto";
  const activeTab = state.clipEditorTab.get(c.id) || "cut";
  const durSecs = Math.round(duration);

  return `
    <div class="clip-card${isModal ? " clip-card-modal" : ""}" ${isModal ? "" : `id="c${c.id}"`}>
      ${
        isModal
          ? ""
          : `<div class="clip-editor-head">
               <div class="clip-editor-head-main">
                 <span class="score-box sm">${c.score ?? "-"}</span>
                 <div class="clip-editor-title" data-card-title data-no-i18n>${esc(c.title || I18N.ui("clip"))}</div>
               </div>
               <div class="clip-editor-head-meta">
                 <span class="mut num" data-times>${fmt(c.start)}–${fmt(c.end)} (${durSecs} s)</span>
                 <span class="mut" aria-hidden="true">·</span>
                 <span class="status-text mut" data-head-status>${I18N.ui("not_rendered")}</span>
                 <span class="clip-warn-slot" data-head-warn hidden></span>
               </div>
             </div>`
      }
      <div class="clip-editor-body">
        <div class="clip-editor-media">
          <div class="seg-tabs preview-mode-tabs" data-preview-tabs hidden></div>
          ${renderLiveStageHtml()}
          <div class="render-pane" data-render-pane hidden></div>
          <div class="clip-render-meta" data-render-meta>
            <span class="mut">${I18N.ui("not_rendered")}</span>
            <span class="num">${fmt(Math.max(0, duration))}</span>
          </div>
        </div>

        <div class="clip-editor-controls">
          <div class="seg-tabs editor-step-tabs" role="tablist">
            <button type="button" class="seg-tab ${activeTab === "cut" ? "active" : ""}" data-etab="cut" role="tab" aria-selected="${activeTab === "cut"}">${I18N.ui("trim")}</button>
            <button type="button" class="seg-tab ${activeTab === "look" ? "active" : ""}" data-etab="look" role="tab" aria-selected="${activeTab === "look"}">${I18N.ui("look")}</button>
            <button type="button" class="seg-tab ${activeTab === "post" ? "active" : ""}" data-etab="post" role="tab" aria-selected="${activeTab === "post"}">${I18N.ui("clip_editor_publish")}</button>
          </div>

          <div class="editor-tab-panel" data-epanel="cut" ${activeTab === "cut" ? "" : "hidden"}>
            <p class="mut text-flush">${I18N.ui("choose_where_the_clip_starts_and_ends")}</p>
            <div class="times-grid">
              <div>
                <label class="field-label field-label-flush">${I18N.ui("start_seconds")}</label>
                <input class="field num" data-f="start" type="number" step="0.1" value="${c.start}">
                <div class="mut clip-clock-note"><span>${I18N.ui("in_video")}</span> <span class="num" data-start-clock>${fmt(c.start)}</span></div>
              </div>
              <div>
                <label class="field-label field-label-flush">${I18N.ui("end_seconds")}</label>
                <input class="field num" data-f="end" type="number" step="0.1" value="${c.end}">
                <div class="mut clip-clock-note"><span>${I18N.ui("in_video")}</span> <span class="num" data-end-clock>${fmt(c.end)}</span></div>
              </div>
            </div>
            <div class="clip-summary-row">
              <span>${I18N.ui("clip_duration")}</span>
              <strong class="clip-duration-value" data-cut-duration>${
                durSecs > 0
                  ? `<span class="num">${durSecs}</span> <span>${I18N.ui("seconds")}</span>`
                  : `<span class="status-text bad">${I18N.ui("end_must_be_after_start")}</span>`
              }</strong>
            </div>
            ${
              c.reason
                ? `<div class="clip-reason-note"><strong>${I18N.ui("why_this_clip")}</strong> <span data-no-i18n>${esc(c.reason)}</span></div>`
                : ""
            }
          </div>

          <div class="editor-tab-panel" data-epanel="look" ${activeTab === "look" ? "" : "hidden"}>
            <div class="framing-section">
              <h3 class="framing-title">${I18N.ui("framing")}</h3>
              <div class="framing-grid">
                <select class="field" data-o="smart_framing" aria-label="${I18N.ui("smart_framing")}">
                  <option value="" ${clipSmartFraming === "" ? "selected" : ""}>${I18N.ui("clip_video_framing_default", { mode: videoSmartFraming === "auto" ? I18N.ui("framing_mode_smart") : I18N.ui("framing_mode_manual") })}</option>
                  <option value="auto" ${clipSmartFraming === "auto" ? "selected" : ""}>${I18N.ui("smart_framing")}</option>
                  <option value="off" ${clipSmartFraming === "off" ? "selected" : ""}>${I18N.ui("manual_framing")}</option>
                </select>
                <select class="field" data-o="mode" aria-label="${I18N.ui("crop_format")}" ${autoFraming ? "disabled" : ""}>
                  <option value="fill" ${resolved.mode === "fill" ? "selected" : ""}>${I18N.ui("crop_to_center_9_16")}</option>
                  <option value="blur" ${resolved.mode === "blur" ? "selected" : ""}>${I18N.ui("full_frame_with_blurred_background")}</option>
                </select>
              </div>
              <div data-crop-wrap>
                <label class="field-label field-label-flush">${I18N.ui("horizontal_crop_position")} <span class="num" data-croplbl>${formatCropLabel(resolved.crop_x)}</span></label>
                <input type="range" data-o="crop_x" min="0" max="1" step="0.05" value="${resolved.crop_x}">
              </div>
              <div class="mut stage-sub-note" data-framing-note hidden></div>
            </div>

            <div class="option-rows">
              <div class="option-row">
                <input type="checkbox" data-o="captions" hidden ${resolved.captions ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="captions" aria-pressed="${resolved.captions ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>${I18N.ui("captions")}</span>
                </button>
                <div class="option-controls ${resolved.captions ? "" : "is-off"}" data-group="captions">
                  <select class="field" data-o="caption_style" aria-label="${I18N.ui("caption_style")}" ${resolved.captions ? "" : "disabled"}>
                    <option value="yellow" ${resolved.caption_style === "yellow" ? "selected" : ""}>${I18N.ui("yellow")}</option>
                    <option value="white" ${resolved.caption_style === "white" ? "selected" : ""}>${I18N.ui("white")}</option>
                    <option value="violet" ${resolved.caption_style === "violet" ? "selected" : ""}>${I18N.ui("lavender")}</option>
                  </select>
                  ${renderCaptionPositionSelect('data-o="caption_position"', resolved.caption_position, resolved.captions)}
                  <select class="field" data-o="caption_size" aria-label="${I18N.ui("caption_size")}" ${resolved.captions ? "" : "disabled"}>
                    <option value="sm" ${resolved.caption_size === "sm" ? "selected" : ""}>${I18N.ui("caption_size_small")}</option>
                    <option value="md" ${resolved.caption_size === "md" ? "selected" : ""}>${I18N.ui("caption_size_medium")}</option>
                    <option value="lg" ${resolved.caption_size === "lg" ? "selected" : ""}>${I18N.ui("caption_size_large")}</option>
                    <option value="xl" ${resolved.caption_size === "xl" ? "selected" : ""}>${I18N.ui("caption_size_extra_large")}</option>
                  </select>
                  <input type="checkbox" data-o="uppercase" hidden ${resolved.uppercase ? "checked" : ""}>
                  <button type="button" class="aa-btn" data-switch="uppercase" aria-pressed="${resolved.uppercase ? "true" : "false"}" title="${I18N.ui("uppercase")}" ${resolved.captions ? "" : "disabled"}>AA</button>
                </div>
              </div>

              <div class="option-row">
                <input type="checkbox" data-o="show_title" hidden ${resolved.show_title ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="show_title" aria-pressed="${resolved.show_title ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>${I18N.ui("title")}</span>
                </button>
                <div class="option-controls ${resolved.show_title ? "" : "is-off"}" data-group="show_title">
                  <select class="field" data-o="title_position" aria-label="${I18N.ui("title_position")}" ${resolved.show_title ? "" : "disabled"}>
                    <option value="top" ${resolved.title_position === "top" ? "selected" : ""}>${I18N.ui("top")}</option>
                    <option value="center" ${resolved.title_position === "center" ? "selected" : ""}>${I18N.ui("center")}</option>
                    <option value="bottom" ${resolved.title_position === "bottom" ? "selected" : ""}>${I18N.ui("bottom")}</option>
                  </select>
                  <select class="field" data-o="title_duration" aria-label="${I18N.ui("title_duration")}" ${resolved.show_title ? "" : "disabled"}>
                    <option value="always" ${resolved.title_duration === "always" ? "selected" : ""}>${I18N.ui("full_video")}</option>
                    <option value="start" ${resolved.title_duration === "start" ? "selected" : ""}>${I18N.ui("start_only_4s")}</option>
                  </select>
                  <select class="field" data-o="title_background" aria-label="${I18N.ui("title_background")}" ${resolved.show_title ? "" : "disabled"}>
                    <option value="none" ${resolved.title_background === "none" ? "selected" : ""}>${I18N.ui("no_background")}</option>
                    <option value="dark" ${resolved.title_background === "dark" ? "selected" : ""}>${I18N.ui("dark_bar")}</option>
                    <option value="accent" ${resolved.title_background === "accent" ? "selected" : ""}>${I18N.ui("caption_color")}</option>
                  </select>
                </div>
              </div>

              <div class="option-row">
                <input type="checkbox" data-o="show_credits" hidden ${resolved.show_credits ? "checked" : ""}>
                <button type="button" class="switch-btn" data-switch="show_credits" aria-pressed="${resolved.show_credits ? "true" : "false"}">
                  <span class="switch-track"><span class="switch-knob"></span></span>
                  <span>${I18N.ui("credits")}</span>
                </button>
                <div class="option-controls ${resolved.show_credits ? "" : "is-off"}" data-group="show_credits">
                  <input class="field" data-o="credits_text" value="${esc(resolved.credits_text)}" placeholder="${I18N.ui("credits_default_author")}" ${resolved.show_credits ? "" : "disabled"}>
                </div>
              </div>
            </div>
          </div>

          <div class="editor-tab-panel" data-epanel="post" ${activeTab === "post" ? "" : "hidden"}>
            <p class="mut text-flush">${I18N.ui("text_used_for_the_video_title_overlay_and_publishing")}</p>
            <div>
              <label class="field-label field-label-flush">${I18N.ui("title")}</label>
              <input class="field" data-f="title" value="${esc(c.title)}">
            </div>
            <div>
              <label class="field-label field-label-flush">${I18N.ui("description")}</label>
              <textarea class="field" data-f="description" rows="3">${esc(c.description)}</textarea>
            </div>
            <div>
              <label class="field-label field-label-flush">${I18N.ui("hashtags")}</label>
              <input class="field" data-f="hashtags" value="${esc(c.hashtags)}">
            </div>
            <div class="clip-post-actions-box" data-render-actions></div>
          </div>
        </div>
      </div>

      <div class="clip-editor-foot">
        <button type="button" class="btn danger sm" data-a="delclip">${I18N.ui("delete_clip")}</button>
        <span class="clip-foot-hint">${I18N.ui("look_or_timing_changes_require_a_new_render")}</span>
        <button type="button" class="btn ghost sm" data-a="save">${I18N.ui("save")}</button>
        <button type="button" class="btn sm" data-a="render">${I18N.ui("render_9_16")}</button>
      </div>
    </div>
  `;
}

export function openClipEditModal(c, v, tr, onSync, onReloadVideo) {
  document.querySelectorAll(".clip-modal-backdrop").forEach((m) => m.remove());
  const { backdrop, close } = openBackdropModal({
    className: "clip-modal-backdrop",
    cardClassName: "clip-edit-modal",
    ariaLabelledBy: "clipModalHeading",
    focusSelector: "[data-close-modal]",
    onClose: () => onSync?.(),
    html: `
      <div class="clip-editor-head">
        <div class="clip-editor-head-main">
          <span class="score-box sm">${c.score ?? "-"}</span>
          <h2 id="clipModalHeading" class="clip-editor-title">${I18N.ui("edit_clip")}</h2>
          <span class="mut" aria-hidden="true">·</span>
          <span class="status-text mut" data-head-status>${I18N.ui("not_rendered")}</span>
          <span class="clip-warn-slot" data-head-warn hidden></span>
        </div>
        <button type="button" class="btn ghost sm" data-close-modal>${I18N.ui("close")}</button>
      </div>
      <div data-modal-body>
        ${clipCard(c, v, "full", true)}
      </div>
    `,
  });

  $("[data-close-modal]", backdrop).onclick = () => close(false);

  wireClip(
    c,
    v,
    "full",
    {
      root: backdrop,
      onSync,
      onReloadVideo,
      onDelete: () => {
        close(true);
        onReloadVideo?.();
      },
    },
    tr
  );
}

export function wireClip(c, v, viewMode = "full", modalCtx = null, tr = null, onReloadVideo = null) {
  const el = modalCtx?.root || $("#c" + c.id);
  if (!el) return;
  const isGridCard = viewMode === "grid" && !modalCtx;
  const fields = () => readClipFields(el);
  const clipOptions = () => readClipOptions(el);
  const reloadParent = modalCtx?.onReloadVideo || onReloadVideo;

  const cropRange = $('[data-o="crop_x"]', el);
  const framingSelect = $('[data-o="smart_framing"]', el);
  const modeSelect = $('[data-o="mode"]', el);
  const cropWrap = $("[data-crop-wrap]", el);
  const framingNote = $("[data-framing-note]", el);
  const cropLbl = $("[data-croplbl]", el);

  const liveStage = $("[data-live-stage]", el);
  const liveBg = $("[data-live-bg]", el);
  const prevTitleEl = $("[data-prev-title]", el);
  const prevCapEl = $("[data-prev-caption]", el);
  const prevCreditsEl = $("[data-prev-credits]", el);

  let latestRenders = [];

  function syncPreviewPaneVisibility() {
    if (isGridCard) return;
    const renderPane = $("[data-render-pane]", el);
    const tabsWrap = $("[data-preview-tabs]", el);
    if (!liveStage || !renderPane) return;
    const hasRenders = latestRenders.length > 0;
    const tab = hasRenders ? state.clipPreviewTab.get(c.id) || "render" : "preview";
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
    if (cropWrap) cropWrap.classList.toggle("is-dimmed", isAuto || effMode === "blur");
    if (framingNote) {
      if (isAuto) {
        framingNote.hidden = false;
        framingNote.textContent = I18N.ui("clip_framing_smart_hint");
      } else if (effMode === "blur") {
        framingNote.hidden = false;
        framingNote.textContent = I18N.ui("clip_framing_blur_hint");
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
          ? `<span class="num">${dur}</span> <span>${esc(I18N.ui("seconds"))}</span>`
          : `<span class="status-text bad">${esc(I18N.ui("end_must_be_after_start"))}</span>`;
    }
    if (timesEl) {
      timesEl.textContent = I18N.ui("clip_duration_range", {
        start: fmt(sVal),
        end: fmt(eVal),
        duration: I18N.ui("clip_duration_seconds", { seconds: Math.max(0, dur) }),
      });
    }
    if (cardTitleEl) cardTitleEl.textContent = (f.title || "").trim() || I18N.ui("clip");

    if (!liveStage) return;

    const effFraming = o.smart_framing || v.options?.smart_framing || "off";
    const isBlur = effFraming !== "auto" && o.mode === "blur";

    liveStage.classList.toggle("is-blur", isBlur);
    if (liveBg) liveBg.hidden = !isBlur;

    const highlightHex = CAPTION_STYLE_HEX[o.caption_style] || CAPTION_STYLE_HEX.yellow;

    if (prevTitleEl) {
      if (!o.show_title) {
        prevTitleEl.hidden = true;
      } else {
        prevTitleEl.hidden = false;
        const rawTitle = String(f.title || "").trim();
        const title = rawTitle || I18N.t("clip_preview_title");
        prevTitleEl.textContent = o.uppercase ? title.toLocaleUpperCase(I18N.locale()) : title;
        prevTitleEl.className = `live-overlay-title pos-${o.title_position || "top"} bg-${o.title_background || "none"}`;
        if (o.title_background === "accent") {
          prevTitleEl.style.background = highlightHex;
          prevTitleEl.style.color = "";
        } else {
          prevTitleEl.style.background = "";
          prevTitleEl.style.color = highlightHex;
        }
      }
    }

    $('[data-o="caption_position"]', el).disabled = !o.captions;
    if (prevCapEl) {
      prevCapEl.classList.toggle("caption-centered", o.caption_position === "center");
      if (!o.captions) {
        prevCapEl.hidden = true;
      } else {
        prevCapEl.hidden = false;
        prevCapEl.style.fontSize = `${CAPTION_SIZE_PX[o.caption_size] || 15}px`;
        prevCapEl.style.textTransform = o.uppercase ? "uppercase" : "none";
        prevCapEl.style.setProperty("--clip-cap-highlight", highlightHex);
        const { words, activeIdx } = pickSampleCaption(tr, sVal, eVal, atSec);
        prevCapEl.innerHTML = words
          .map((w, idx) => (idx === activeIdx ? `<span class="live-cap-word-active">${esc(w)}</span>` : esc(w)))
          .join(" ");
      }
    }

    if (prevCreditsEl) {
      if (!o.show_credits) {
        prevCreditsEl.hidden = true;
      } else {
        prevCreditsEl.hidden = false;
        const creditStr = String(o.credits_text || "").trim() || v.author || I18N.ui("video_author_placeholder");
        prevCreditsEl.textContent = creditStr;
      }
    }
  }

  if (!isGridCard) {
    el.querySelectorAll("[data-etab]").forEach((btn) => {
      btn.onclick = () => {
        const nextTab = btn.dataset.etab;
        state.clipEditorTab.set(c.id, nextTab);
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
          state.clipPreviewTab.set(c.id, "preview");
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
          state.clipPreviewTab.set(c.id, "preview");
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

  function renderHistoryItem(r, ver) {
    return `
      <div class="row row-between">
        <span class="mono mut render-history-meta">v${ver} · ${fmtDate(r.created_at)}</span>
        <span class="status-text ${statusTone(r.status)} render-history-status">${esc(
          r.status === "queued" ? queueStatusText({ ...r, queue_stage: "render" }) : statusText(r.status)
        )}</span>
      </div>
      ${r.error ? `<div class="err err-compact">${esc(I18N.message(r.error))}</div>` : ""}
      ${
        r.status === "completed"
          ? `${buildCutsoPlayerHtml(fileUrl(`/api/renders/${r.id}/file`), { preload: "none", duration: r.duration })}
             <div class="row row-between">
               <span class="mut num render-history-meta">${fmt(r.duration)} · ${fmtSizeMb(r.size)}</span>
             </div>
             <div class="row">
               <a class="btn ghost sm grow" href="${fileUrl(`/api/renders/${r.id}/file?download=true`)}">${I18N.ui("download_mp4")}</a>
               <button type="button" class="btn sm grow" data-p="${r.id}">${I18N.ui("schedule_post_action")}</button>
             </div>`
          : ""
      }
    `;
  }

  const renderMarkup = new WeakMap();
  let renderPoll;
  let renderRequestId = 0;

  function updateRenderMarkup(target, markup) {
    if (renderMarkup.get(target) === markup) return false;
    target.innerHTML = markup;
    renderMarkup.set(target, markup);
    return true;
  }

  function updateHistory(pane, older) {
    updateRenderMarkup(pane, '<div class="render-history-list"></div>');
    const list = pane.firstElementChild;
    const items = new Map(Array.from(list.children, (item) => [item.dataset.renderId, item]));
    const ids = new Set(older.map((r) => String(r.id)));
    for (const [id, item] of items) {
      if (!ids.has(id)) item.remove();
    }
    let next = list.firstElementChild;
    older.forEach((r, index) => {
      const id = String(r.id);
      const item = items.get(id) ?? document.createElement("div");
      item.className = "render-history-item";
      item.dataset.renderId = id;
      if (updateRenderMarkup(item, renderHistoryItem(r, older.length - index))) {
        wireCutsoPlayers(item);
        const scheduleBtn = $("[data-p]", item);
        if (scheduleBtn) {
          scheduleBtn.onclick = () => openScheduleModal({ renderId: id, clip: { ...c, ...fields() } });
        }
      }
      if (item !== next) list.insertBefore(item, next);
      next = item.nextElementSibling;
    });
  }

  async function renders() {
    if (!el.isConnected) return;
    clearTimeout(renderPoll);
    const requestId = ++renderRequestId;
    try {
      const rs = await api(`/clips/${c.id}/renders`);
      if (requestId !== renderRequestId || !el.isConnected) return;
      latestRenders = rs;
      updateRenders();
      const watchedRenders = isGridCard ? rs.slice(0, 1) : rs;
      if (watchedRenders.some((r) => ["queued", "processing"].includes(r.status))) {
        renderPoll = setTimeout(renders, 1800);
      }
    } catch (e) {
      if (requestId === renderRequestId && el.isConnected) toast(I18N.error(e));
    }
  }

  function updateRenders() {
    const rs = latestRenders;
    if (isGridCard) {
      const box = $("[data-r]", el);
      const qBtn = $('[data-a="render-quick"]', el);
      const statusBar = $("[data-grid-status]", el);
      const scheduleBtn = $("[data-grid-schedule]", el);
      const downloadBtn = $("[data-grid-download]", el);
      const latest = rs[0] || null;
      const completed = latest?.status === "completed";
      const pending = latest?.status === "queued" || latest?.status === "processing";
      const renderLabel = I18N.ui(
        completed ? "re_render" : latest?.status === "queued" ? "queued" : pending ? "rendering" : "render"
      );
      qBtn.hidden = pending;
      qBtn.disabled = pending;
      qBtn.innerHTML = completed ? ICONS.refresh : renderLabel;
      qBtn.title = renderLabel;
      qBtn.setAttribute("aria-label", renderLabel);
      qBtn.classList.toggle("clip-grid-primary", !completed);
      qBtn.classList.toggle("ghost", completed);
      qBtn.classList.toggle("icon-btn", completed);

      const size = completed ? fmtSizeMb(latest.size) : "";
      const status = completed
        ? size
        : latest?.status === "queued"
          ? queueStatusText({ ...latest, queue_stage: "render" })
          : latest
            ? statusText(latest.status)
            : I18N.ui("not_rendered");
      statusBar.textContent = status ? ` · ${status}` : "";
      $("[data-grid-duration]", el).textContent = fmt(completed ? latest.duration ?? c.end - c.start : c.end - c.start);
      renderWarnSlot($("[data-grid-warn]", el), c.id, completed ? latest : null);

      scheduleBtn.hidden = !completed;
      downloadBtn.hidden = !completed;
      if (completed) {
        scheduleBtn.onclick = () => openScheduleModal({ renderId: latest.id, clip: c });
        downloadBtn.href = fileUrl(`/api/renders/${latest.id}/file?download=true`);
      }
      if (updateRenderMarkup(box, renderRenderStage(latest, "grid", { preload: "none" }))) {
        wireCutsoPlayers(box);
      }
      const cancelSlot = $("[data-grid-cancel]", el);
      if (updateRenderMarkup(cancelSlot, pending ? cancelQueueButton("render", latest.id) : "")) {
        wireQueueCancellation(cancelSlot, renders);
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
        headStatusEl.textContent = I18N.ui("not_rendered");
      } else if (latest.status === "completed" || latest.status === "failed") {
        headStatusEl.className = `status-text ${statusTone(latest.status)}`;
        headStatusEl.textContent = statusText(latest.status);
      } else if (latest.status === "queued") {
        headStatusEl.className = "status-text queue";
        headStatusEl.textContent = queueStatusText({ ...latest, queue_stage: "render" });
      } else {
        const rPct = Math.max(8, Math.min(99, Number(latest.progress ?? 35)));
        headStatusEl.className = "status-text warn";
        headStatusEl.textContent = I18N.ui("progress_status", { status: statusText(latest.status), progress: rPct });
      }
    }
    renderWarnSlot(headWarnEl, c.id, latest, Boolean(modalCtx));

    if (!latest) {
      if (tabsWrap) {
        tabsWrap.hidden = true;
        tabsWrap.innerHTML = "";
      }
      if (renderPane) updateRenderMarkup(renderPane, "");
      if (metaEl) {
        const f = fields();
        const clipDur = Math.max(0, (Number(f.end) || 0) - (Number(f.start) || 0));
        metaEl.innerHTML = `<span>${esc(I18N.ui("clip_live_preview"))}</span><span class="num">${fmt(clipDur)}</span>`;
      }
      if (actionsEl) {
        actionsEl.hidden = false;
        renderMarkup.delete(actionsEl);
        actionsEl.innerHTML = `
          <div class="clip-post-actions-row">
            <button type="button" class="btn sm" disabled>${I18N.ui("schedule_post")}</button>
            <button type="button" class="btn ghost sm" disabled>${I18N.ui("download_mp4")}</button>
          </div>
          <div class="mut stage-sub-note">${I18N.ui("render_the_9_16_clip_to_enable_scheduling_and_download")}</div>
        `;
      }
      syncPreviewPaneVisibility();
      return;
    }

    let activeTab = state.clipPreviewTab.get(c.id);
    if (!activeTab || (activeTab === "history" && older.length === 0)) {
      activeTab = "render";
      state.clipPreviewTab.set(c.id, activeTab);
    }

    if (tabsWrap) {
      tabsWrap.hidden = false;
      tabsWrap.innerHTML = `
        <button type="button" class="seg-tab ${activeTab === "render" ? "active" : ""}" data-rtab="render">${I18N.ui("rendered")}</button>
        <button type="button" class="seg-tab ${activeTab === "preview" ? "active" : ""}" data-rtab="preview">${I18N.ui("visual_preview")}</button>
        ${older.length > 0 ? `<button type="button" class="seg-tab ${activeTab === "history" ? "active" : ""}" data-rtab="history">${I18N.ui("earlier_renders_count", { count: older.length })}</button>` : ""}
      `;
      tabsWrap.querySelectorAll("[data-rtab]").forEach((btn) => {
        btn.onclick = () => {
          state.clipPreviewTab.set(c.id, btn.dataset.rtab);
          updateRenders();
        };
      });
    }

    if (renderPane) {
      if (activeTab === "history") {
        updateHistory(renderPane, older);
      } else if (updateRenderMarkup(renderPane, renderRenderStage(latest, "editor", { preload: "none" }))) {
        wireCutsoPlayers(renderPane);
      }
    }

    if (metaEl) {
      if (latest.status === "completed") {
        metaEl.innerHTML = `<span class="num">${fmt(latest.duration)}</span><span class="num">${fmtSizeMb(latest.size)}</span>`;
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
        renderMarkup.delete(actionsEl);
        actionsEl.innerHTML = `
          <div class="clip-post-actions-row">
            <button type="button" class="btn sm" data-p="${latest.id}">${I18N.ui("schedule_post")}</button>
            <a class="btn ghost sm" href="${fileUrl(`/api/renders/${latest.id}/file?download=true`)}">${I18N.ui("download_mp4")}</a>
          </div>
        `;
        $("[data-p]", actionsEl).onclick = () =>
          openScheduleModal({ renderId: latest.id, clip: { ...c, ...fields() } });
      } else if (["queued", "processing"].includes(latest.status)) {
        if (updateRenderMarkup(actionsEl, cancelQueueButton("render", latest.id))) {
          wireQueueCancellation(actionsEl, renders);
        }
      } else {
        renderMarkup.delete(actionsEl);
        actionsEl.innerHTML = `
          <div class="clip-post-actions-row">
            <button type="button" class="btn sm" disabled>${I18N.ui("schedule_post")}</button>
            <button type="button" class="btn ghost sm" disabled>${I18N.ui("download_mp4")}</button>
          </div>
          <div class="mut stage-sub-note">${I18N.ui("render_the_9_16_clip_to_enable_scheduling_and_download")}</div>
        `;
      }
    }

    syncPreviewPaneVisibility();
  }

  const editBtn = $("[data-edit-clip]", el);
  if (editBtn) {
    editBtn.onclick = () => {
      openClipEditModal(
        c,
        v,
        tr,
        () => {
          const cardEl = document.getElementById("c" + c.id) || el;
          if (!document.body.contains(cardEl)) return;
          const titleEl = $("[data-grid-title]", cardEl);
          if (titleEl) {
            titleEl.textContent = c.title || I18N.ui("clip");
            titleEl.title = titleEl.textContent;
          }
          const timesEl = $("[data-times]", cardEl);
          if (timesEl) timesEl.textContent = `${fmt(c.start)}–${fmt(c.end)}`;
          if (cardEl === el) renders();
        },
        reloadParent
      );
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
      timesEl.textContent = I18N.ui("clip_duration_range", {
        start: fmt(c.start),
        end: fmt(c.end),
        duration: I18N.ui("clip_duration_seconds", { seconds: Math.round(c.end - c.start) }),
      });
    }
    modalCtx?.onSync?.();
    if (showSavedFeedback && saveBtn) {
      clearTimeout(saveBtn._savedTimer);
      saveBtn.textContent = I18N.ui("saved");
      saveBtn._savedTimer = setTimeout(() => {
        if (document.body.contains(saveBtn)) {
          saveBtn.textContent = I18N.ui("save");
        }
      }, 2000);
    }
  };

  if (saveBtn) {
    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      saveBtn.textContent = I18N.ui("saving");
      try {
        await saveClipState(true);
        toast(I18N.ui("clip_saved"));
      } catch (e) {
        saveBtn.textContent = I18N.ui("save");
        toast(I18N.error(e));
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
        state.clipPreviewTab.set(c.id, "render");
        toast(I18N.ui("rendering_started"));
        renders();
        modalCtx?.onSync?.();
      } catch (e) {
        toast(I18N.error(e));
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
        const reqOpts = clipRenderRequest(resolveClipOptions(c, v), v);
        await api(`/clips/${c.id}/render`, { method: "POST", body: reqOpts });
        state.clipPreviewTab.set(c.id, "render");
        toast(I18N.ui("rendering_started"));
        renders();
      } catch (e) {
        toast(I18N.error(e));
      } finally {
        if (document.body.contains(quickRenderBtn)) quickRenderBtn.disabled = false;
      }
    };
  }

  const delClipBtn = $('[data-a="delclip"]', el);
  if (delClipBtn) {
    delClipBtn.onclick = async () => {
      const ok = await openConfirmDialog({
        title: I18N.ui("delete_clip"),
        message: I18N.ui("delete_clip_confirm"),
        confirmLabel: I18N.ui("delete_clip"),
      });
      if (!ok) return;
      delClipBtn.disabled = true;
      try {
        await api(`/clips/${c.id}`, { method: "DELETE" });
        toast(I18N.ui("clip_deleted"));
        if (modalCtx?.onDelete) modalCtx.onDelete();
        else reloadParent?.();
      } catch (e) {
        toast(I18N.error(e));
        delClipBtn.disabled = false;
      }
    };
  }

  if (!isGridCard) I18N.onChange(el, () => updateLivePreview());
  renders();
}
