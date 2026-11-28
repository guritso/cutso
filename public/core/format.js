// Shared DOM, formatting, date, and validation utilities.
export const I18N = window.CutsoI18n;

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

export function fmt(seconds) {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const r = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${m}:${String(r).padStart(2, "0")}`;
}

export function fmtDate(ts) {
  if (!ts) return "—";
  return I18N.date(ts * 1000);
}

export function fmtLogTime(ts) {
  if (!ts) return "--:--:--";
  const d = new Date(ts * 1000);
  return (
    String(d.getHours()).padStart(2, "0") +
    ":" +
    String(d.getMinutes()).padStart(2, "0") +
    ":" +
    String(d.getSeconds()).padStart(2, "0")
  );
}

export function fmtSizeMb(bytes) {
  const num = Number(bytes) || 0;
  if (num <= 0) return "";
  return `${new Intl.NumberFormat(I18N.locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(num / 1e6)} MB`;
}

export function formatCropLabel(cropVal) {
  const pct = Math.round((Number.isFinite(cropVal) ? cropVal : 0.5) * 100);
  const side = pct < 35 ? I18N.ui("clip_crop_left") : pct > 65 ? I18N.ui("clip_crop_right") : I18N.ui("clip_crop_center");
  return I18N.ui("clip_crop_position", { percent: pct, side });
}

export function toLocalDateKey(date) {
  return (
    date.getFullYear() +
    "-" +
    String(date.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(date.getDate()).padStart(2, "0")
  );
}

export function isSafeRedirectTarget(url) {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]"))
    );
  } catch {
    return false;
  }
}

export function isValidVideoUrl(raw) {
  const u = String(raw || "").trim();
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return false;
    const host = (parsed.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host === "::1" ||
      /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    const isIpV4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    if (!isIpV4 && !/\.[a-z0-9-]{2,}$/i.test(host)) return false;
    if (/\.(?:jpe?g|png|gif|webp|svg|ico|bmp|pdf|zip|rar|7z|tar|gz|txt|csv|json|xml|css|js|mjs|woff2?|ttf|eot|exe|dmg|apk|ipa)$/i.test(parsed.pathname)) {
      return false;
    }
    if (/^(?:www\.)?(?:google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/i.test(host)) {
      return false;
    }
    if (
      parsed.pathname === "/" &&
      !parsed.search &&
      !parsed.hash &&
      /^(?:www\.|m\.)?(?:youtube\.com|youtu\.be|twitch\.tv|kick\.com|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|x\.com|twitter\.com|reddit\.com|vimeo\.com|dailymotion\.com|rumble\.com|github\.com|google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com)$/i.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function readLocalVideoMeta(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const vid = document.createElement("video");
    vid.preload = "metadata";
    vid.onloadedmetadata = () => {
      const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 90;
      const res = vid.videoHeight ? `${vid.videoHeight}p` : null;
      URL.revokeObjectURL(url);
      resolve({ duration: dur, duration_detected: Number.isFinite(vid.duration) && vid.duration > 0, resolution: res });
    };
    vid.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ duration: 90, duration_detected: false, resolution: null });
    };
    vid.src = url;
  });
}
