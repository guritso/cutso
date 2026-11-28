import { api, registerRouteHandler, toast } from "./core/api.js";
import { I18N } from "./core/format.js";
import { state, suppressNonLoginAutofill } from "./core/state.js";
import { refreshSystemStatus, registerShellRouteCallback, renderMaintBanner } from "./components/shell.js";
import { initOfflineBanner } from "./components/states.js";
import { viewAccounts } from "./views/accounts.js";
import { viewAdmin } from "./views/admin.js";
import { translateConfigureCaptionSample, viewConfigure } from "./views/configure.js";
import { viewError } from "./views/error.js";
import { viewExports } from "./views/exports.js";
import { viewHome } from "./views/home.js";
import { viewLogin } from "./views/login.js";
import { viewOAuthConsent } from "./views/oauth.js";
import { viewPosts } from "./views/posts.js";
import { viewProfile } from "./views/profile.js";
import { viewSettings } from "./views/settings.js";
import { viewVideo } from "./views/video.js";

// Main Cutso SPA router and bootstrapper.
async function route() {
  clearTimeout(state.poll);
  try {
    if (!state.me) state.me = await api("/me");
  } catch {
    state.me = null;
  }
  if (!state.me || !state.me.id) {
    state.me = null;
    clearTimeout(state.maintPoll);
    state.sysStatus = null;
    return viewLogin(route);
  }
  void refreshSystemStatus();
  const hash = location.hash || "#/";
  try {
    if (hash.startsWith("#/oauth")) return await viewOAuthConsent();
    if (hash === "#/configure") return viewConfigure();
    if (hash.startsWith("#/v/")) return await viewVideo(hash.slice(4));
    if (hash === "#/exports") return await viewExports();
    if (hash === "#/accounts") return await viewAccounts();
    if (hash === "#/posts") return await viewPosts();
    if (hash === "#/settings") return await viewSettings();
    if (hash === "#/profile") return await viewProfile();
    if (hash === "#/admin") return await viewAdmin();
    if (hash === "#/login") {
      location.hash = "#/";
      return;
    }
    if (hash === "" || hash === "#" || hash === "#/") {
      return await viewHome();
    }
    return viewError(404, I18N.ui("page_not_found"), I18N.ui("the_requested_page_does_not_exist_in_cutso"));
  } catch (e) {
    toast(I18N.error(e));
    return viewError(
      e.status || 503,
      I18N.ui("could_not_load"),
      I18N.error(e) || I18N.ui("the_requested_page_does_not_exist_in_cutso"),
      () => void route()
    );
  }
}

registerRouteHandler(route);
registerShellRouteCallback(route);
initOfflineBanner(() => {
  if (state.me?.id) void route();
});

suppressNonLoginAutofill(document.body);
const autofillObserver = new MutationObserver(() => suppressNonLoginAutofill(document.body));
autofillObserver.observe(document.body, { childList: true, subtree: true });

window.addEventListener("hashchange", route);
window.addEventListener("cutso:langchange", () => {
  if (location.hash === "#/configure") translateConfigureCaptionSample();
  renderMaintBanner();
});

fetch("/api/config", { credentials: "same-origin", cache: "no-store" })
  .then((r) => r.json())
  .then((c) => {
    state.cfg = c;
    void route();
  })
  .catch(() => {
    state.cfg = { registration_open: true, max_reel_seconds: null, gemini_configured: false };
    void route();
  });
