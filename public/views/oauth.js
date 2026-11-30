import { api } from "../core/api.js";
import { $, esc, I18N, isSafeRedirectTarget } from "../core/format.js";
import { ICONS, iconLabel } from "../core/icons.js";
import { state } from "../core/state.js";
import { renderShell, renderThemeToggleHtml, wireThemeToggles } from "../components/shell.js";
import { getOAuthQueryString } from "./login.js";

// MCP OAuth 2.1 consent screen.
export async function viewOAuthConsent() {
  const app = $("#app");
  renderShell("settings", I18N.ui("authorize_mcp_connection"));
  const query = getOAuthQueryString() || "";
  let info;
  try {
    info = await api("/oauth/inspect?" + query);
  } catch (e) {
    app.innerHTML = `
      <div class="auth-wrap">
        <div class="auth-card">
          <div class="auth-card-tools">${renderThemeToggleHtml()}</div>
          <h1 class="heading-flush">${I18N.ui("invalid_oauth_request")}</h1>
          <p class="err oauth-err-block">${esc(I18N.error(e) || I18N.ui("invalid_parameters"))}</p>
          <a class="btn ghost" href="#/">${iconLabel(ICONS.back, I18N.ui("back_to_cutso"))}</a>
        </div>
      </div>
    `;
    wireThemeToggles(app);
    return;
  }

  const scopes = new Set(info.scope.split(" "));
  const rawParams = Object.fromEntries(new URLSearchParams(query).entries());
  app.innerHTML = `
    <div class="auth-wrap">
      <div class="auth-card auth-card-wide">
        <div class="auth-card-tools">${renderThemeToggleHtml()}</div>
        <div class="brand-mark brand-mark-auth">
          <span class="brand-icon">${ICONS.scissors}</span>
          <span>Cutso</span>
        </div>
        <h1 class="oauth-title">${I18N.ui("authorize_mcp_client")}</h1>
        <p class="mut auth-subtitle">
          ${I18N.ui("signed_in_as")} <strong>${esc(state.me.email)}</strong>
        </p>

        <div class="card oauth-meta-card">
          <div class="oauth-meta-row"><strong>${I18N.ui("client")}</strong> ${esc(info.client_name)} <span class="mut mono">(${esc(info.client_id)})</span></div>
          <div class="oauth-meta-row"><strong>${I18N.ui("callback_host")}</strong> <span class="mono">${esc(info.redirect_host)}</span></div>
          <div class="oauth-meta-row"><strong>${I18N.ui("scopes")}</strong> <span class="mono">${esc(info.scope)}</span></div>
          <div>${scopes.has("offline_access") ? I18N.ui("oauth_access_can_be_renewed") : I18N.ui("oauth_access_cannot_be_renewed")}</div>
        </div>

        <ul class="mut oauth-scope-list">
          ${scopes.has("mcp:resources") ? `<li>${I18N.ui("oauth_view_video_and_draft_lists")}</li>` : ""}
          ${scopes.has("mcp:tools") ? `
            <li>${I18N.ui("list_drafts_videos_configurations_and_transcripts")}</li>
            <li>${I18N.ui("save_ai_selected_clips_and_trigger_9_16_renders")}</li>
            <li>${I18N.ui("schedule_or_publish_rendered_clips_to_connected_accounts")}</li>` : ""}
        </ul>

        <div class="row">
          <button class="btn grow" id="oauthApprove" type="button">${I18N.ui("authorize_continue")}</button>
          <button class="btn ghost grow" id="oauthDeny" type="button">${I18N.ui("deny")}</button>
        </div>
        <div class="err" id="oauthErr" role="alert"></div>
      </div>
    </div>
  `;
  wireThemeToggles(app);

  $("#oauthApprove").onclick = async () => {
    const btn = $("#oauthApprove");
    btn.disabled = true;
    btn.textContent = I18N.ui("authorizing");
    try {
      const res = await api("/oauth/approve", { method: "POST", body: rawParams });
      if (!isSafeRedirectTarget(res.redirect_to)) {
        throw new Error(I18N.ui("invalid_oauth_redirect_target"));
      }
      window.location.href = res.redirect_to;
    } catch (e) {
      $("#oauthErr").textContent = I18N.error(e) || I18N.ui("failed_to_authorize");
      btn.disabled = false;
      btn.textContent = I18N.ui("authorize_continue");
    }
  };

  $("#oauthDeny").onclick = async () => {
    try {
      const res = await api("/oauth/deny", { method: "POST", body: rawParams });
      if (isSafeRedirectTarget(res.redirect_to)) {
        window.location.href = res.redirect_to;
        return;
      }
    } catch {}
    location.hash = "#/";
  };
}
