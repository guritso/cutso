import { toLocalDateKey } from "./format.js";

// Shared application state across routes and components.
export const state = {
  me: null,
  cfg: {},
  sysStatus: null,
  poll: null,
  maintPoll: null,
  pendingDraft: null,
  cookieEditorOpen: false,
  adminCookieEditorOpen: false,
  adminViewRequest: 0,
  renderedAdminView: 0,
  openLogs: new Set(),
  clipPreviewTab: new Map(),
  clipEditorTab: new Map(),
  clipSort: new Map(),
  clipViewMode: new Map(),
  clipWarnSeen: new Set(),
  agenda: {
    tab: "calendar",
    gran: "week",
    cursor: new Date(),
    selectedKey: toLocalDateKey(new Date()),
  },
};

export const isAdmin = () => state.me?.role === "admin";

export function defaultMaxClips() {
  try {
    const n = Number(localStorage.getItem("cutso_max_clips"));
    if (Number.isFinite(n) && n >= 1 && n <= 20) return Math.round(n);
  } catch {}
  return 8;
}

export function setDefaultMaxClips(val) {
  try {
    const n = Math.max(1, Math.min(20, Math.round(Number(val) || 8)));
    localStorage.setItem("cutso_max_clips", String(n));
  } catch {}
}

export function loadConfigurePrefs() {
  try {
    const raw = localStorage.getItem("cutso_configure_prefs");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function saveConfigurePrefs(st) {
  try {
    localStorage.setItem(
      "cutso_configure_prefs",
      JSON.stringify({
        focus: st.focus,
        customPrompt: st.customPrompt,
        durPreset: st.durPreset,
        minLen: st.minLen,
        maxLen: st.maxLen,
        maxClips: st.maxClips,
        mode: st.mode,
        framingMode: st.smartFraming === "auto" ? "auto" : st.mode,
        captionLanguage: st.captionLanguage,
        captionStyle: st.captionStyle,
        captionPosition: st.captionPosition,
        captionSize: st.captionSize,
        captions: st.captions,
        uppercase: st.uppercase,
        showTitle: st.showTitle,
        titlePosition: st.titlePosition,
        titleDuration: st.titleDuration,
        titleBackground: st.titleBackground,
        showCredits: st.showCredits,
        creditsText: st.creditsText,
        skipTranscription: st.skipTranscription,
        autoRenderOnAi: Boolean(st.autoRenderOnAi),
      })
    );
  } catch {}
}

export function suppressNonLoginAutofill(root = document) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll("input, textarea").forEach((el) => {
    if (el.closest("#loginForm, .profile-form, #profileDeleteForm")) return;
    if (["file", "checkbox", "radio", "range", "hidden"].includes(el.type)) return;
    if (el.getAttribute("autocomplete") !== "off") el.setAttribute("autocomplete", "off");
    if (!el.hasAttribute("data-lpignore")) el.setAttribute("data-lpignore", "true");
    if (!el.hasAttribute("data-1p-ignore")) el.setAttribute("data-1p-ignore", "true");
    if (!el.hasAttribute("data-bwignore")) el.setAttribute("data-bwignore", "true");
    if (!el.hasAttribute("data-form-type")) el.setAttribute("data-form-type", "other");
  });
}
