import { $, esc, I18N } from "./format.js";

// Shared clip configuration, caption styling constants, and live preview helpers.
export const CAPTION_STYLE_HEX = {
  yellow: "#ffe500",
  white: "#ffffff",
  violet: "#9c9eff",
};

export const CAPTION_SIZE_PX = {
  sm: 12,
  md: 15,
  lg: 18.5,
  xl: 22,
};

export function getFocusOptions() {
  return [
    { id: "viral", label: I18N.ui("configure_focus_viral"), desc: I18N.ui("short_hooks_questions_and_punchy_lines") },
    { id: "humor", label: I18N.ui("configure_focus_humor"), desc: I18N.ui("lighthearted_moments_reactions_and_fun_stories") },
    { id: "podcast", label: I18N.ui("configure_focus_podcast"), desc: I18N.ui("complete_question_and_answer_story_blocks") },
    { id: "dicas", label: I18N.ui("tips"), desc: I18N.ui("practical_explanations_steps_and_takeaways") },
    { id: "polemicas", label: I18N.ui("controversial"), desc: I18N.ui("strong_opinions_contrasts_and_debates") },
    { id: "custom", label: I18N.ui("custom_prompt"), desc: I18N.ui("prioritizes_segments_matching_the_topic_or_instructions_you_write") },
  ];
}

export function getDurationPresets() {
  return [
    { id: "15-30", label: "15–30 s", min: 15, max: 30 },
    { id: "30-90", label: "30–90 s", min: 30, max: 90 },
    { id: "60-120", label: "1–2 min", min: 60, max: 120 },
    { id: "120-300", label: "2–5 min", min: 120, max: 300 },
    { id: "custom", label: I18N.ui("custom"), min: 20, max: 75 },
  ];
}

export function getCaptionStyles() {
  return [
    { id: "yellow", name: I18N.ui("viral_yellow"), preview: I18N.ui("highlighted_word"), color: "#fde047" },
    { id: "white", name: I18N.ui("clean_white"), preview: I18N.ui("minimal_caption"), color: "#ffffff" },
    { id: "violet", name: I18N.ui("lavender"), preview: I18N.ui("studio_style"), color: "#a195ff" },
  ];
}

export function getCaptionLanguages() {
  return {
    "": I18N.ui("caption_language_original"),
    pt: I18N.ui("caption_language_portuguese"),
    en: I18N.ui("caption_language_english"),
    es: I18N.ui("caption_language_spanish"),
    fr: I18N.ui("caption_language_french"),
    de: I18N.ui("caption_language_german"),
    it: I18N.ui("caption_language_italian"),
    ja: I18N.ui("caption_language_japanese"),
  };
}

// Resolve effective options for a clip with parent video defaults applied consistently.
export function resolveClipOptions(clip, video) {
  const cOpts = clip?.options || {};
  const vOpts = video?.options || {};
  return {
    smart_framing: cOpts.smart_framing ?? null,
    mode: cOpts.mode ?? vOpts.mode ?? "fill",
    crop_x: Number.isFinite(Number(cOpts.crop_x)) ? Number(cOpts.crop_x) : 0.5,
    caption_style: cOpts.caption_style ?? vOpts.caption_style ?? "yellow",
    caption_position: cOpts.caption_position ?? vOpts.caption_position ?? "bottom",
    caption_size: cOpts.caption_size ?? vOpts.caption_size ?? "md",
    captions: (cOpts.captions ?? vOpts.captions) !== false,
    uppercase: (cOpts.uppercase ?? vOpts.uppercase) !== false,
    show_title: Boolean(cOpts.show_title ?? vOpts.show_title),
    title_position: cOpts.title_position ?? vOpts.title_position ?? "top",
    title_duration: cOpts.title_duration ?? vOpts.title_duration ?? "always",
    title_background: cOpts.title_background ?? vOpts.title_background ?? "none",
    show_credits: Boolean(cOpts.show_credits ?? vOpts.show_credits),
    credits_text: typeof (cOpts.credits_text ?? vOpts.credits_text) === "string"
      ? (cOpts.credits_text ?? vOpts.credits_text)
      : "",
  };
}

export function clipRenderRequest(options, video) {
  const { mode, crop_x, smart_framing, ...request } = options;
  if (smart_framing != null) request.smart_framing = smart_framing;
  if ((smart_framing ?? video.options?.smart_framing) !== "auto") {
    request.mode = mode;
    request.crop_x = crop_x;
  }
  return request;
}

export function readClipFields(el) {
  return Object.fromEntries(
    [...el.querySelectorAll("[data-f]")].map((input) => [
      input.dataset.f,
      input.type === "number" ? parseFloat(input.value) : input.value,
    ])
  );
}

export function readClipOptions(el) {
  const showTitleEl = $('[data-o="show_title"]', el);
  return {
    smart_framing: $('[data-o="smart_framing"]', el).value || null,
    mode: $('[data-o="mode"]', el).value,
    crop_x: parseFloat($('[data-o="crop_x"]', el).value || "0.5"),
    caption_style: $('[data-o="caption_style"]', el).value,
    caption_position: $('[data-o="caption_position"]', el).value,
    caption_size: $('[data-o="caption_size"]', el).value,
    captions: $('[data-o="captions"]', el).checked,
    uppercase: $('[data-o="uppercase"]', el).checked,
    show_title: showTitleEl.type === "checkbox" ? showTitleEl.checked : showTitleEl.value === "1",
    title_position: $('[data-o="title_position"]', el).value,
    title_duration: $('[data-o="title_duration"]', el).value,
    title_background: $('[data-o="title_background"]', el).value,
    show_credits: $('[data-o="show_credits"]', el).checked,
    credits_text: $('[data-o="credits_text"]', el).value,
  };
}

export function renderCaptionPositionSelect(attrs, value, enabled) {
  const labels = {
    auto: I18N.ui("caption_position_auto"),
    bottom: I18N.ui("caption_position_bottom"),
    center: I18N.ui("caption_position_center"),
  };
  return `<select class="field" aria-label="${I18N.ui("caption_position")}" ${attrs} ${enabled ? "" : "disabled"}>
    ${["auto", "bottom", "center"]
      .map((pos) => `<option value="${pos}" ${pos === value ? "selected" : ""}>${labels[pos]}</option>`)
      .join("")}
  </select>`;
}

export function pickSampleCaption(tr, start, end, atSec = null) {
  const fallback = I18N.t("caption_preview_sample").split(/\s+/).filter(Boolean);
  const segs = Array.isArray(tr?.segments) ? tr.segments : [];
  if (!segs.length) return { words: fallback, activeIdx: 1 };

  const inRange = segs.filter((s) => Number(s.end) > start && Number(s.start) < end && String(s.text || "").trim());
  const chosen =
    (atSec !== null ? inRange.find((s) => atSec >= Number(s.start) && atSec <= Number(s.end)) : null) ||
    inRange[0] ||
    segs.find((s) => String(s.text || "").trim());

  if (!chosen) return { words: fallback, activeIdx: 1 };

  const rawWords = Array.isArray(chosen.words) && chosen.words.length
    ? chosen.words.filter((w) => String(w.w || "").trim())
    : String(chosen.text || "").trim().split(/\s+/).filter(Boolean).map((w) => ({ w }));

  if (!rawWords.length) return { words: fallback, activeIdx: 1 };

  let sliceStart = 0;
  let activeIdx = Math.min(1, rawWords.length - 1);
  if (atSec !== null && Array.isArray(chosen.words) && chosen.words.length) {
    const idx = chosen.words.findIndex((w) => atSec >= Number(w.start) && atSec <= Number(w.end) + 0.12);
    if (idx >= 0) {
      sliceStart = Math.max(0, idx - 1);
      activeIdx = idx - sliceStart;
    }
  }
  const windowWords = rawWords.slice(sliceStart, sliceStart + 4).map((w) => String(w.w || w).trim()).filter(Boolean);
  if (!windowWords.length) return { words: fallback, activeIdx: 1 };
  return {
    words: windowWords,
    activeIdx: Math.min(activeIdx, windowWords.length - 1),
  };
}
