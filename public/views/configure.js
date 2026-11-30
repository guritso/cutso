import { api, toast } from "../core/api.js";
import {
  CAPTION_SIZE_PX,
  CAPTION_STYLE_HEX,
  getCaptionLanguages,
  getCaptionStyles,
  getDurationPresets,
  getFocusOptions,
  renderCaptionPositionSelect,
} from "../core/clip-options.js";
import { $, esc, fmt, I18N } from "../core/format.js";
import { defaultMaxClips, loadConfigurePrefs, saveConfigurePrefs, setDefaultMaxClips, state } from "../core/state.js";
import { renderThumbnailHtml, wireThumbnails } from "../core/status.js";
import { renderShell } from "../components/shell.js";

// Pre-processing configuration view before launching clip generation or saving an MCP draft.
export function translateConfigureCaptionSample() {
  const caption = $("#cfgPreviewCaption");
  if (!caption) return;

  const words = I18N.t("caption_preview_sample").split(/\s+/);
  const highlightedIndex = Math.max(0, words.length - 2);
  caption.innerHTML = words
    .map((word, index) => (index === highlightedIndex ? `<span>${esc(word)}</span>` : esc(word)))
    .join(" ");
}

export function viewConfigure() {
  const app = $("#app");
  if (!state.pendingDraft) {
    location.hash = "#/";
    return;
  }
  const d = state.pendingDraft;
  renderShell("home", I18N.ui("configure_generate_clips"), "#/");

  const youtubeAlertKey = `cutso_youtube_access_dismissed:${state.me.id}`;
  let youtubeAlertDismissed = false;
  try {
    youtubeAlertDismissed = localStorage.getItem(youtubeAlertKey) === "1";
  } catch {}

  const initialDur = Math.max(5, Math.round(d.duration || 180));
  const savedPrefs = loadConfigurePrefs();
  const hasSavedDur = Boolean(savedPrefs?.durPreset);
  const cfgState = {
    totalDur: initialDur,
    trimStart: 0,
    trimEnd: initialDur,
    focus: typeof savedPrefs?.focus === "string" ? savedPrefs.focus : "viral",
    customPrompt: typeof savedPrefs?.customPrompt === "string" ? savedPrefs.customPrompt : "",
    durPreset: hasSavedDur ? savedPrefs.durPreset : initialDur < 30 ? "15-30" : "30-90",
    minLen:
      hasSavedDur && Number.isFinite(Number(savedPrefs.minLen))
        ? Math.max(5, Number(savedPrefs.minLen))
        : initialDur < 30
          ? 10
          : 30,
    maxLen:
      hasSavedDur && Number.isFinite(Number(savedPrefs.maxLen))
        ? Math.max(
            (hasSavedDur && Number.isFinite(Number(savedPrefs.minLen)) ? Math.max(5, Number(savedPrefs.minLen)) : 20) +
              5,
            Number(savedPrefs.maxLen)
          )
        : initialDur < 30
          ? Math.max(15, initialDur)
          : 90,
    maxClips: Math.max(1, Math.min(20, Number(savedPrefs?.maxClips || d.max_clips || defaultMaxClips()))),
    mode:
      savedPrefs?.framingMode === "blur" || (savedPrefs?.framingMode !== "fill" && savedPrefs?.mode === "blur")
        ? "blur"
        : "fill",
    smartFraming: ["fill", "blur"].includes(savedPrefs?.framingMode) ? "off" : "auto",
    captionLanguage: savedPrefs?.captionLanguage || "",
    captionStyle: ["yellow", "white", "violet"].includes(savedPrefs?.captionStyle)
      ? savedPrefs.captionStyle
      : "yellow",
    captionPosition: savedPrefs?.captionPosition || "auto",
    captionSize: ["sm", "md", "lg", "xl"].includes(savedPrefs?.captionSize) ? savedPrefs.captionSize : "md",
    captions: typeof savedPrefs?.captions === "boolean" ? savedPrefs.captions : true,
    uppercase: typeof savedPrefs?.uppercase === "boolean" ? savedPrefs.uppercase : true,
    showTitle: typeof savedPrefs?.showTitle === "boolean" ? savedPrefs.showTitle : false,
    titlePosition: ["top", "center", "bottom"].includes(savedPrefs?.titlePosition)
      ? savedPrefs.titlePosition
      : "top",
    titleDuration: ["always", "start"].includes(savedPrefs?.titleDuration) ? savedPrefs.titleDuration : "always",
    titleBackground: ["none", "dark", "accent"].includes(savedPrefs?.titleBackground)
      ? savedPrefs.titleBackground
      : "none",
    showCredits: Boolean(savedPrefs?.showCredits),
    creditsText: typeof savedPrefs?.creditsText === "string" ? savedPrefs.creditsText : "",
    skipTranscription: Boolean(savedPrefs?.skipTranscription),
    forceWhisper: Boolean(savedPrefs?.forceWhisper) && !savedPrefs?.skipTranscription,
    autoRenderOnAi: Boolean(savedPrefs?.autoRenderOnAi),
  };

  const FOCUS_OPTS = getFocusOptions();
  const DUR_PRESETS = getDurationPresets();
  const STYLES = getCaptionStyles();
  const CAPTION_LANGUAGES = getCaptionLanguages();

  function estClipsText() {
    const span = Math.max(5, cfgState.trimEnd - cfgState.trimStart);
    const avg = (cfgState.minLen + cfgState.maxLen) / 2;
    const est = Math.max(1, Math.min(cfgState.maxClips, Math.round(span / Math.max(15, avg))));
    const low = Math.max(1, Math.min(est, cfgState.maxClips));
    return I18N.ui("configure_estimated_clips", { max: cfgState.maxClips, estimate: low });
  }

  function render() {
    const focusObj = FOCUS_OPTS.find((x) => x.id === cfgState.focus) || FOCUS_OPTS[0];
    const aiReady = Boolean(state.cfg.ai_configured);

    const youtubeReady = state.cfg.youtube_ready !== false;
    const isYtUrl = d.kind === "url" && /(?:youtube\.com|youtu\.be)/i.test(d.url || "");
    const showCookieAlert = isYtUrl && youtubeReady === false && !youtubeAlertDismissed;
    const cookieAlertHtml = showCookieAlert
      ? `<div class="warn-box cfg-alert-row">
           <div class="cfg-alert-header">
             <div>
               <strong>${I18N.ui("youtube_access_not_configured")}</strong>
               <div class="cfg-alert-detail">${I18N.ui("without_an_active_server_po_token_or")} <span class="mono">cookies.txt</span>${I18N.ui("downloads_or_automatic_duration_detection_may_be_blocked_by_youtube")}</div>
             </div>
             <button type="button" id="dismissYoutubeAlert" class="cfg-alert-dismiss" aria-label="${I18N.ui("close")}" title="${I18N.ui("close")}"><span aria-hidden="true">×</span></button>
           </div>
           <a class="btn sm" href="#/settings">${I18N.ui("configure_access")}</a>
         </div>`
      : !d.duration_detected
        ? `<div class="warn-box cfg-alert-box">
             <strong>${I18N.ui("automatic_duration_unavailable_for_this_link")}</strong> ${I18N.ui("adjust_the_total_duration_in_seconds_below_before_generating_clips")}
           </div>`
        : "";

    app.innerHTML = `
      ${cookieAlertHtml}
      <div class="config-layout">
        <div class="config-column">
          <div class="config-block">
            <div class="config-head">
              <h2 class="config-label">${I18N.ui("configure_video_range")}</h2>
              <div class="mono" id="rngText">${fmt(cfgState.trimStart)} - ${fmt(cfgState.trimEnd)}</div>
            </div>
            <div class="range-dual">
              <div>
                <label class="field-label field-label-flush" for="numStart">${I18N.ui("start_seconds")}</label>
                <input id="rngStart" aria-label="${I18N.ui("start_in_the_video")}" type="range" min="0" max="${Math.max(1, cfgState.totalDur - 5)}" value="${cfgState.trimStart}">
                <input id="numStart" class="field num field-mt-xs" type="number" min="0" max="${Math.max(1, cfgState.totalDur - 5)}" value="${cfgState.trimStart}">
              </div>
              <div>
                <label class="field-label field-label-flush" for="numEnd">${I18N.ui("end_seconds")}</label>
                <input id="rngEnd" aria-label="${I18N.ui("end_in_the_video")}" type="range" min="5" max="${cfgState.totalDur}" value="${cfgState.trimEnd}">
                <input id="numEnd" class="field num field-mt-xs" type="number" min="5" max="${cfgState.totalDur}" value="${cfgState.trimEnd}">
              </div>
            </div>
            ${
              !d.duration_detected
                ? `<div class="warn-box row cfg-duration-warn">
                     <span><span>${I18N.ui("automatic_duration_unavailable_adjust_total_duration_s")}</span>${d.kind === "url" ? ` <span>${I18N.ui("or")}</span> <a href="#/settings" class="inline-warn-link">${I18N.ui("set_up_cookies_txt")}</a>` : ""}:</span>
                     <input id="totalDurInput" class="field num cfg-total-dur-input" aria-label="${I18N.ui("total_duration_s")}" type="number" min="10" max="36000" value="${cfgState.totalDur}">
                   </div>`
                : `<div class="mut cfg-dur-summary">${I18N.ui("video_duration")} <strong class="num">${fmt(cfgState.totalDur)}</strong> (${cfgState.totalDur} s)</div>`
            }
          </div>

          <div class="config-block">
            <div class="config-head">
              <h2 class="config-label">${I18N.ui("what_to_look_for")}</h2>
            </div>
            <div class="focus-grid">
              ${FOCUS_OPTS.map(
                (f) =>
                  `<button type="button" class="focus-btn ${cfgState.focus === f.id ? "active" : ""}" data-focus="${f.id}" aria-pressed="${cfgState.focus === f.id}">${f.label}</button>`
              ).join("")}
            </div>
            ${
              cfgState.focus === "custom"
                ? `<div class="row-mt-sm"><input class="field" id="customPrompt" aria-label="${I18N.ui("describe_what_to_look_for")}" value="${esc(cfgState.customPrompt)}" placeholder="${I18N.ui("e_g_moments_about_sales_ai_or_behind_the_scenes")}"></div>`
                : `<div class="mut">${focusObj.desc}</div>`
            }
          </div>

          <div class="config-block">
            <div class="config-head">
              <h2 class="config-label">${I18N.ui("length_and_clip_count")}</h2>
            </div>
            <div class="seg-bar">
              ${DUR_PRESETS.map(
                (p) =>
                  `<button type="button" class="seg-btn ${cfgState.durPreset === p.id ? "active" : ""}" data-dur="${p.id}" aria-pressed="${cfgState.durPreset === p.id}">${p.label}</button>`
              ).join("")}
            </div>
            ${
              cfgState.durPreset === "custom"
                ? `<div class="times-grid cfg-custom-times">
                    <div><label class="field-label field-label-flush" for="cMin">${I18N.ui("minimum_s")}</label><input class="field" id="cMin" type="number" min="5" max="1800" value="${cfgState.minLen}"></div>
                    <div><label class="field-label field-label-flush" for="cMax">${I18N.ui("maximum_s")}</label><input class="field" id="cMax" type="number" min="10" max="1800" value="${cfgState.maxLen}"></div>
                  </div>`
                : ""
            }
            <div class="row cfg-max-clips-row">
              <span class="mut">${I18N.ui("maximum_clips")}</span>
              <div class="row cfg-max-clips-btns">
                ${[3, 5, 8, 12, 15]
                  .map(
                    (n) =>
                      `<button type="button" class="tab-btn ${cfgState.maxClips === n ? "active" : ""}" data-maxc="${n}" aria-pressed="${cfgState.maxClips === n}">${n}</button>`
                  )
                  .join("")}
                <input class="field num cfg-max-clips-input" id="cfgMaxClips" aria-label="${I18N.ui("custom_clip_count")}" type="number" min="1" max="20" value="${cfgState.maxClips}">
              </div>
            </div>
          </div>
        </div>

        <section class="config-block config-visual">
          <div class="config-head">
            <h2 class="config-label">${I18N.ui("captions_and_appearance")}</h2>
          </div>
          <div class="config-select-grid">
            <div>
              <label class="field-label field-label-flush" for="cfgMode">${I18N.ui("vertical_framing")}</label>
              <select class="field" id="cfgMode">
                <option value="auto" ${cfgState.smartFraming === "auto" ? "selected" : ""}>${I18N.ui("smart_framing")}</option>
                <option value="fill" ${cfgState.smartFraming === "off" && cfgState.mode === "fill" ? "selected" : ""}>${I18N.ui("crop_to_center_full_screen")}</option>
                <option value="blur" ${cfgState.smartFraming === "off" && cfgState.mode === "blur" ? "selected" : ""}>${I18N.ui("full_frame_with_blurred_background")}</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="cfgCaptionLanguage">${I18N.ui("caption_language")}</label>
              <select class="field" id="cfgCaptionLanguage">
                ${Object.entries(CAPTION_LANGUAGES)
                  .map(([code, label]) => `<option value="${code}" ${cfgState.captionLanguage === code ? "selected" : ""}>${label}</option>`)
                  .join("")}
              </select>
            </div>
          </div>
          <div class="config-caption-controls">
            <label class="config-toggle">
              <input type="checkbox" id="cfgCap" ${cfgState.captions ? "checked" : ""}> ${I18N.ui("captions")}
            </label>
            ${renderCaptionPositionSelect('id="cfgPosition"', cfgState.captionPosition, cfgState.captions)}
            <select class="field" id="cfgCapSize" aria-label="${I18N.ui("caption_size")}" ${cfgState.captions ? "" : "disabled"}>
              <option value="sm" ${cfgState.captionSize === "sm" ? "selected" : ""}>${I18N.ui("small_compact")}</option>
              <option value="md" ${cfgState.captionSize === "md" ? "selected" : ""}>${I18N.ui("caption_size_medium_default")}</option>
              <option value="lg" ${cfgState.captionSize === "lg" ? "selected" : ""}>${I18N.ui("large_bold")}</option>
              <option value="xl" ${cfgState.captionSize === "xl" ? "selected" : ""}>${I18N.ui("extra_large_maximum")}</option>
            </select>
            <label class="config-uppercase" title="${I18N.ui("uppercase_captions")}">
              <input type="checkbox" id="cfgUp" aria-label="${I18N.ui("uppercase_captions")}" ${cfgState.uppercase ? "checked" : ""} ${cfgState.captions ? "" : "disabled"}>
              <span aria-hidden="true">AA</span>
            </label>
          </div>
          <div class="style-grid">
            ${STYLES.map(
              (st) => `
              <button type="button" class="style-card ${cfgState.captionStyle === st.id ? "active" : ""}" data-style="${st.id}" aria-pressed="${cfgState.captionStyle === st.id}" ${cfgState.captions ? "" : "disabled"}>
                <div class="style-preview style-preview-${st.id}">${esc(st.preview)}</div>
                <div class="mut">${esc(st.name)}</div>
              </button>`
            ).join("")}
          </div>
          <label class="config-toggle config-divider">
            <input type="checkbox" id="cfgShowTitle" ${cfgState.showTitle ? "checked" : ""}> ${I18N.ui("video_title")}
          </label>
          <div class="config-title-grid">
            <div>
              <label class="field-label" for="cfgTitlePos">${I18N.ui("position")}</label>
              <select class="field" id="cfgTitlePos" ${!cfgState.showTitle ? "disabled" : ""}>
                <option value="top" ${cfgState.titlePosition === "top" ? "selected" : ""}>${I18N.ui("top")}</option>
                <option value="center" ${cfgState.titlePosition === "center" ? "selected" : ""}>${I18N.ui("center")}</option>
                <option value="bottom" ${cfgState.titlePosition === "bottom" ? "selected" : ""}>${I18N.ui("bottom")}</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="cfgTitleDur">${I18N.ui("duration")}</label>
              <select class="field" id="cfgTitleDur" ${!cfgState.showTitle ? "disabled" : ""}>
                <option value="always" ${cfgState.titleDuration === "always" ? "selected" : ""}>${I18N.ui("full_video")}</option>
                <option value="start" ${cfgState.titleDuration === "start" ? "selected" : ""}>${I18N.ui("start_only_4s")}</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="cfgTitleBg">${I18N.ui("background")}</label>
              <select class="field" id="cfgTitleBg" ${!cfgState.showTitle ? "disabled" : ""}>
                <option value="none" ${cfgState.titleBackground === "none" ? "selected" : ""}>${I18N.ui("no_background")}</option>
                <option value="dark" ${cfgState.titleBackground === "dark" ? "selected" : ""}>${I18N.ui("dark_bar_edge_to_edge")}</option>
                <option value="accent" ${cfgState.titleBackground === "accent" ? "selected" : ""}>${I18N.ui("caption_colored_bar")}</option>
              </select>
            </div>
          </div>
          <div class="config-credits config-divider">
            <label class="config-toggle">
              <input type="checkbox" id="cfgCredits" ${cfgState.showCredits ? "checked" : ""}> ${I18N.ui("credits")}
            </label>
            <input class="field" aria-label="${I18N.ui("credit_text")}" id="cfgCreditsText" value="${esc(cfgState.creditsText)}" placeholder="${I18N.ui("default_video_author")}" ${!cfgState.showCredits ? "disabled" : ""}>
          </div>
          <div class="config-preview" role="group" aria-label="${I18N.ui("title_captions_and_credits_preview")}">
            <div id="cfgPreviewTitle" class="live-overlay-title" hidden>${I18N.ui("clip_preview_title")}</div>
            <div id="cfgPreviewCaption" class="live-overlay-caption" data-no-i18n hidden></div>
            <div id="cfgPreviewCredits" class="live-overlay-credits" data-no-i18n hidden></div>
          </div>
        </section>

        <aside class="summary-card">
          <div class="summary-video">
            <div class="summary-thumb">
              ${renderThumbnailHtml({
                thumbnailUrl: d.thumbnail_url || "",
                thumbnailProxyUrl: d.thumbnail_proxy_url || "",
                sourceUrl: d.url || "",
                alt: "",
                fullHeightFallback: true,
              })}
            </div>
            <div class="grow">
              <div class="project-title">${esc(d.title)}</div>
              <div class="mut"><span data-no-i18n>${esc(d.author)}</span> <span aria-hidden="true">·</span> <span class="num" id="sumTotalDur">${fmt(cfgState.totalDur)}</span></div>
            </div>
          </div>
          <div class="summary-kv">
            <span class="mut">${I18N.ui("estimated_clips")}</span>
            <strong class="num" id="sumEst">${estClipsText()}</strong>
          </div>
          <label class="config-toggle">
            <input type="checkbox" id="cfgSkipTr" ${cfgState.skipTranscription ? "checked" : ""}>
            <span>${I18N.ui("skip_transcription_no_speech_video")}</span>
          </label>
          <label class="config-toggle">
            <input type="checkbox" id="cfgForceWhisper" ${cfgState.forceWhisper ? "checked" : ""}>
            <span>${I18N.ui("force_whisper")}</span>
          </label>
          ${
            aiReady
              ? `<label class="config-toggle">
                   <input type="checkbox" id="cfgAutoRender" ${cfgState.autoRenderOnAi ? "checked" : ""}>
                   <span>${I18N.ui("auto_render_all_clips_ai_only")}</span>
                 </label>`
              : ""
          }
          <div class="config-actions">
            <button type="button" class="hero-cta summary-start-btn" id="startBtn">${I18N.ui("configure_generate_clips")}</button>
            <button type="button" class="btn ghost btn-full" id="draftBtn">${I18N.ui("save_as_draft_mcp")}</button>
            <a class="btn ghost" href="#/">${I18N.ui("cancel")}</a>
          </div>
        </aside>
      </div>
    `;

    wireThumbnails(app);
    translateConfigureCaptionSample();

    if ($("#dismissYoutubeAlert")) {
      $("#dismissYoutubeAlert").onclick = () => {
        youtubeAlertDismissed = true;
        try {
          localStorage.setItem(youtubeAlertKey, "1");
        } catch {}
        render();
      };
    }

    function syncVisualPreview() {
      const title = $("#cfgPreviewTitle");
      const caption = $("#cfgPreviewCaption");
      const credits = $("#cfgPreviewCredits");
      const highlight = CAPTION_STYLE_HEX[cfgState.captionStyle];
      const uppercase = cfgState.uppercase ? "uppercase" : "";

      title.hidden = !cfgState.showTitle;
      title.className = `live-overlay-title pos-${cfgState.titlePosition} bg-${cfgState.titleBackground}`;
      title.style.color = cfgState.titleBackground === "accent" ? "" : highlight;
      title.style.backgroundColor = cfgState.titleBackground === "accent" ? highlight : "";
      title.style.textTransform = uppercase;

      caption.hidden = !cfgState.captions;
      caption.classList.toggle("caption-centered", cfgState.captionPosition === "center");
      caption.style.fontSize = `${CAPTION_SIZE_PX[cfgState.captionSize]}px`;
      caption.style.textTransform = uppercase;
      caption.style.setProperty("--cfg-caption-highlight", highlight);

      credits.hidden = !cfgState.showCredits;
      credits.textContent = cfgState.creditsText.trim() || d.author || I18N.ui("video_author_placeholder");
    }

    syncVisualPreview();

    function syncRangeLabels() {
      $("#rngText").textContent = `${fmt(cfgState.trimStart)} - ${fmt(cfgState.trimEnd)}`;
      $("#rngStart").value = String(cfgState.trimStart);
      $("#numStart").value = String(cfgState.trimStart);
      $("#rngEnd").value = String(cfgState.trimEnd);
      $("#numEnd").value = String(cfgState.trimEnd);
      $("#sumEst").textContent = estClipsText();
      $("#sumTotalDur").textContent = fmt(cfgState.totalDur);
    }

    const updateStart = (raw) => {
      cfgState.trimStart = Math.max(0, Math.min(Math.round(Number(raw) || 0), cfgState.trimEnd - 5));
      syncRangeLabels();
    };
    const updateEnd = (raw) => {
      cfgState.trimEnd = Math.min(cfgState.totalDur, Math.max(Math.round(Number(raw) || 5), cfgState.trimStart + 5));
      syncRangeLabels();
    };

    $("#rngStart").oninput = (e) => updateStart(e.target.value);
    $("#numStart").onchange = (e) => updateStart(e.target.value);
    $("#rngEnd").oninput = (e) => updateEnd(e.target.value);
    $("#numEnd").onchange = (e) => updateEnd(e.target.value);

    if ($("#totalDurInput")) {
      $("#totalDurInput").onchange = (e) => {
        const nextTotal = Math.max(10, Math.min(36000, Math.round(Number(e.target.value) || 180)));
        cfgState.totalDur = nextTotal;
        cfgState.trimEnd = nextTotal;
        cfgState.trimStart = Math.min(cfgState.trimStart, nextTotal - 5);
        $("#rngStart").max = String(Math.max(1, nextTotal - 5));
        $("#numStart").max = String(Math.max(1, nextTotal - 5));
        $("#rngEnd").max = String(nextTotal);
        $("#numEnd").max = String(nextTotal);
        syncRangeLabels();
      };
    }

    app.querySelectorAll("[data-focus]").forEach((b) => {
      b.onclick = () => {
        cfgState.focus = b.dataset.focus;
        saveConfigurePrefs(cfgState);
        render();
      };
    });
    if ($("#customPrompt")) {
      $("#customPrompt").oninput = (e) => {
        cfgState.customPrompt = e.target.value;
        saveConfigurePrefs(cfgState);
      };
    }

    app.querySelectorAll("[data-dur]").forEach((b) => {
      b.onclick = () => {
        const p = DUR_PRESETS.find((x) => x.id === b.dataset.dur);
        cfgState.durPreset = p.id;
        if (p.id !== "custom") {
          cfgState.minLen = p.min;
          cfgState.maxLen = p.max;
        }
        saveConfigurePrefs(cfgState);
        render();
      };
    });
    if ($("#cMin")) {
      $("#cMin").oninput = (e) => {
        cfgState.minLen = Math.max(5, Number(e.target.value) || 20);
        saveConfigurePrefs(cfgState);
        $("#sumEst").textContent = estClipsText();
      };
      $("#cMax").oninput = (e) => {
        cfgState.maxLen = Math.max(cfgState.minLen + 5, Number(e.target.value) || 75);
        saveConfigurePrefs(cfgState);
        $("#sumEst").textContent = estClipsText();
      };
    }

    app.querySelectorAll("[data-maxc]").forEach((b) => {
      b.onclick = () => {
        cfgState.maxClips = Math.max(1, Math.min(20, Number(b.dataset.maxc) || 8));
        setDefaultMaxClips(cfgState.maxClips);
        saveConfigurePrefs(cfgState);
        render();
      };
    });
    if ($("#cfgMaxClips")) {
      $("#cfgMaxClips").onchange = (e) => {
        cfgState.maxClips = Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 8)));
        setDefaultMaxClips(cfgState.maxClips);
        saveConfigurePrefs(cfgState);
        render();
      };
    }

    $("#cfgMode").onchange = (e) => {
      const framingMode = e.target.value;
      cfgState.smartFraming = framingMode === "auto" ? "auto" : "off";
      if (framingMode !== "auto") cfgState.mode = framingMode;
      saveConfigurePrefs(cfgState);
    };
    $("#cfgCaptionLanguage").onchange = (e) => {
      cfgState.captionLanguage = e.target.value;
      saveConfigurePrefs(cfgState);
    };
    $("#cfgPosition").onchange = (e) => {
      cfgState.captionPosition = e.target.value;
      saveConfigurePrefs(cfgState);
      syncVisualPreview();
    };
    $("#cfgCapSize").onchange = (e) => {
      cfgState.captionSize = e.target.value;
      saveConfigurePrefs(cfgState);
      syncVisualPreview();
    };
    $("#cfgCap").onchange = (e) => {
      cfgState.captions = e.target.checked;
      $("#cfgPosition").disabled = !cfgState.captions;
      $("#cfgCapSize").disabled = !cfgState.captions;
      $("#cfgUp").disabled = !cfgState.captions;
      app.querySelectorAll("[data-style]").forEach((button) => {
        button.disabled = !cfgState.captions;
      });
      syncVisualPreview();
      saveConfigurePrefs(cfgState);
    };
    $("#cfgUp").onchange = (e) => {
      cfgState.uppercase = e.target.checked;
      syncVisualPreview();
      saveConfigurePrefs(cfgState);
    };
    $("#cfgShowTitle").onchange = (e) => {
      cfgState.showTitle = e.target.checked;
      $("#cfgTitlePos").disabled = !cfgState.showTitle;
      $("#cfgTitleDur").disabled = !cfgState.showTitle;
      $("#cfgTitleBg").disabled = !cfgState.showTitle;
      syncVisualPreview();
      saveConfigurePrefs(cfgState);
    };
    $("#cfgTitlePos").onchange = (e) => {
      cfgState.titlePosition = e.target.value;
      syncVisualPreview();
      saveConfigurePrefs(cfgState);
    };
    $("#cfgTitleDur").onchange = (e) => {
      cfgState.titleDuration = e.target.value;
      saveConfigurePrefs(cfgState);
    };
    $("#cfgTitleBg").onchange = (e) => {
      cfgState.titleBackground = e.target.value;
      syncVisualPreview();
      saveConfigurePrefs(cfgState);
    };
    $("#cfgCredits").onchange = (e) => {
      cfgState.showCredits = e.target.checked;
      $("#cfgCreditsText").disabled = !cfgState.showCredits;
      syncVisualPreview();
      saveConfigurePrefs(cfgState);
    };
    $("#cfgCreditsText").oninput = (e) => {
      cfgState.creditsText = e.target.value;
      syncVisualPreview();
      saveConfigurePrefs(cfgState);
    };
    $("#cfgSkipTr").onchange = (e) => {
      cfgState.skipTranscription = e.target.checked;
      if (cfgState.skipTranscription) {
        cfgState.forceWhisper = false;
        $("#cfgForceWhisper").checked = false;
      }
      saveConfigurePrefs(cfgState);
    };
    $("#cfgForceWhisper").onchange = (e) => {
      cfgState.forceWhisper = e.target.checked;
      if (cfgState.forceWhisper) {
        cfgState.skipTranscription = false;
        $("#cfgSkipTr").checked = false;
      }
      saveConfigurePrefs(cfgState);
    };
    if ($("#cfgAutoRender")) {
      $("#cfgAutoRender").onchange = (e) => {
        cfgState.autoRenderOnAi = e.target.checked;
        saveConfigurePrefs(cfgState);
      };
    }
    app.querySelectorAll("[data-style]").forEach((b) => {
      b.onclick = () => {
        cfgState.captionStyle = b.dataset.style;
        saveConfigurePrefs(cfgState);
        render();
      };
    });

    const submit = async (saveAsDraft) => {
      saveConfigurePrefs(cfgState);
      const startBtn = $("#startBtn");
      const draftBtn = $("#draftBtn");
      startBtn.disabled = true;
      draftBtn.disabled = true;
      if (saveAsDraft) {
        draftBtn.textContent = d.kind === "file" ? I18N.ui("saving_draft") : I18N.ui("creating_draft");
      } else {
        startBtn.textContent = d.kind === "file" ? I18N.ui("uploading_file") : I18N.ui("starting_analysis");
      }

      const options = {
        trim_start: cfgState.trimStart,
        trim_end: cfgState.trimEnd,
        focus: cfgState.focus,
        custom_prompt: cfgState.customPrompt,
        min_len: cfgState.minLen,
        max_len: cfgState.maxLen,
        max_clips: cfgState.maxClips,
        mode: cfgState.mode,
        smart_framing: cfgState.smartFraming,
        captions: cfgState.captions,
        caption_language: cfgState.captionLanguage,
        caption_style: cfgState.captionStyle,
        caption_position: cfgState.captionPosition,
        caption_size: cfgState.captionSize,
        uppercase: cfgState.uppercase,
        show_title: cfgState.showTitle,
        title_position: cfgState.titlePosition,
        title_duration: cfgState.titleDuration,
        title_background: cfgState.titleBackground,
        show_credits: cfgState.showCredits,
        credits_text: cfgState.creditsText,
        skip_transcription: cfgState.skipTranscription,
        force_whisper: cfgState.forceWhisper,
        auto_render_on_ai: saveAsDraft ? false : Boolean(cfgState.autoRenderOnAi && aiReady),
        save_as_draft: saveAsDraft,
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
                duration: cfgState.totalDur,
                resolution: d.resolution,
                thumbnail_url: d.thumbnail_url,
              },
            },
          });
        }
        state.pendingDraft = null;
        if (saveAsDraft && !res.reused) {
          toast(I18N.ui("draft_saved_for_mcp"));
          location.hash = "#/";
        } else {
          location.hash = "#/v/" + res.video_id;
        }
      } catch (err) {
        toast(I18N.error(err));
        startBtn.disabled = false;
        draftBtn.disabled = false;
        startBtn.textContent = I18N.ui("configure_generate_clips");
        draftBtn.textContent = I18N.ui("save_as_draft_mcp");
      }
    };

    $("#startBtn").onclick = () => submit(false);
    $("#draftBtn").onclick = () => submit(true);
  }

  render();
}
