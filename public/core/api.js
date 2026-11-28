import { $, I18N } from "./format.js";
import { state } from "./state.js";

// Centralized API client, auth token management, and transient feedback helpers.
export const IN_IFRAME = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();

let token = "";
let routeHandler = () => {};

export function registerRouteHandler(fn) {
  routeHandler = typeof fn === "function" ? fn : () => {};
}

export function setToken(nextToken) {
  token = nextToken || "";
}

export function fileUrl(path) {
  if (!token) return path;
  return path + (path.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(token);
}

export function toast(message) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = I18N.message(message);
  el.classList.add("show");
  clearTimeout(el._h);
  el._h = setTimeout(() => el.classList.remove("show"), 3400);
}

export async function copyText(text, label = I18N.ui("copied")) {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    toast(I18N.ui("could_not_copy_automatically"));
  }
}

export async function api(path, opts = {}) {
  const options = {
    credentials: "same-origin",
    cache: "no-store",
    ...opts,
    headers: {
      "X-Requested-With": "Cutso",
      "X-Cutso-Embed": IN_IFRAME ? "1" : "0",
      ...(opts.headers || {}),
    },
  };
  if (token) options.headers["Authorization"] = "Bearer " + token;
  if (options.body && !(options.body instanceof FormData)) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.body);
  }

  const response = await fetch("/api" + path, options);
  if (response.status === 401) {
    state.me = null;
    setToken("");
    if (path !== "/me" && !path.startsWith("/auth/")) {
      if (location.hash === "#/login" || location.hash.startsWith("#/oauth")) routeHandler();
      else location.hash = "#/login";
      throw new Error(I18N.ui("please_sign_in"));
    }
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.detail || data.error_description || data.error?.message || data.error || "");
    error.code = data.code || data.error_code || data.error?.code || data.error;
    error.status = response.status;
    throw error;
  }
  return data;
}

export async function refreshConfig() {
  try {
    state.cfg = await api("/config");
  } catch {
    // Keep last known config when offline or unavailable.
  }
}
