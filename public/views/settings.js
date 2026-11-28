import { api, copyText, toast } from "../core/api.js";
import { $, esc, fmtDate, I18N } from "../core/format.js";
import { ICONS, iconLabel } from "../core/icons.js";
import { state } from "../core/state.js";
import { renderAiCardHtml, renderAiDialogHtml, wireAiConfig } from "../components/ai-config.js";
import { renderCookiesCardHtml, wireCookiesCard } from "../components/cookies-card.js";
import { renderMaintBanner, renderShell } from "../components/shell.js";
import { renderLoadingSkeleton } from "../components/states.js";

// User workspace settings: YouTube cookies, personal AI provider key, and MCP clients/tokens.
export async function viewSettings(freshToken = null) {
  const app = $("#app");
  renderShell("settings", I18N.ui("settings_mcp_cookies"));
  if (!app.querySelector(".settings-columns")) {
    app.innerHTML = renderLoadingSkeleton("settings");
  }

  const [mcp, cookies, ai] = await Promise.all([
    api("/settings/mcp"),
    api("/settings/cookies"),
    api("/settings/ai"),
  ]);
  if (location.hash !== "#/settings") return;

  renderMaintBanner();
  const mcpUrl = `${location.origin}/mcp`;
  const sampleConfig = JSON.stringify(
    {
      mcpServers: {
        cutso: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${freshToken?.token || I18N.ui("mcp_token_example_placeholder")}`,
          },
        },
      },
    },
    null,
    2
  );

  app.innerHTML = `
    <div class="settings-columns">
      <div class="settings-column">
        ${renderCookiesCardHtml({
          scope: "user",
          cookies,
          editorOpen: state.cookieEditorOpen,
          idPrefix: "userCookie",
        })}
        ${renderAiCardHtml({
          scope: "user",
          ai,
          idPrefix: "settingsAi",
        })}
      </div>
      <div class="settings-column">
        <div class="compact-card">
          <div class="section-bar section-bar-compact">
            <div>
              <h2 class="card-heading-sm">${I18N.ui("mcp_server_model_context_protocol")}</h2>
              <div class="mut stage-sub-note">${I18N.ui("use_the_url_below_with_oauth_auto_detect_in_claude")}</div>
            </div>
            <button type="button" class="btn ghost sm" id="refreshMcp">${iconLabel(ICONS.refresh, I18N.ui("refresh"))}</button>
          </div>

          <div class="settings-mcp-stack">
            <div>
              <label class="field-label" for="settingsMcpUrl">${I18N.ui("mcp_endpoint_oauth_2_1")}</label>
              <div class="row settings-mcp-input">
                <input class="field mono" id="settingsMcpUrl" readonly value="${esc(mcpUrl)}">
                <button type="button" class="btn ghost sm" id="copyUrl">${I18N.ui("copy_url")}</button>
              </div>
            </div>
            <div>
              <label class="field-label" for="tokLabel">${I18N.ui("generate_bearer_token")}</label>
              <div class="row settings-mcp-input">
                <input class="field" id="tokLabel" placeholder="${I18N.ui("e_g_claude_desktop_cursor")}">
                <button type="button" class="btn sm" id="newTok">${I18N.ui("generate")}</button>
              </div>
            </div>
          </div>

          ${
            freshToken
              ? `<div class="fresh-token-box">
                   <div class="fresh-token-title">${I18N.ui("mcp_token_created_copy", { label: freshToken.label })}</div>
                   <div class="row settings-mcp-input">
                     <input class="field mono" readonly value="${esc(freshToken.token)}">
                     <button type="button" class="btn sm" id="copyNewTok">${I18N.ui("copy_token")}</button>
                   </div>
                 </div>`
              : ""
          }

          <div class="settings-mcp-stack">
            <div>
              <h3 class="settings-mcp-subtitle">${I18N.ui("active_tokens_count", { count: mcp.tokens.length })}</h3>
              ${
                mcp.tokens.length
                  ? mcp.tokens
                      .map(
                        (t) => `
                    <div class="list-item list-item-dense">
                      <div>
                        <strong>${esc(t.label)}</strong> <span class="mono mut">${esc(t.prefix)}</span>
                        <div class="mut stage-sub-note">${I18N.ui("mcp_token_last_used", { date: fmtDate(t.last_used_at) })}</div>
                      </div>
                      <button type="button" class="btn danger sm" data-rev="${t.id}">${I18N.ui("revoke")}</button>
                    </div>`
                      )
                      .join("")
                  : `<div class="mut mcp-empty-note">${I18N.ui("no_mcp_token_created_yet")}</div>`
              }
            </div>
            <div>
              <h3 class="settings-mcp-subtitle">${I18N.ui("connected_clients_count", { count: mcp.sessions.length })}</h3>
              ${
                mcp.sessions.length
                  ? mcp.sessions
                      .map(
                        (s) => `
                    <div class="list-item list-item-dense">
                      <div>
                        <strong>${esc(s.client_name)}</strong>
                        ${s.token_label && s.token_label !== s.client_name ? `<span class="mut session-token-label" data-no-i18n>${esc(s.token_label)}</span>` : ""}
                        <div class="mut stage-sub-note"><code class="mono">${esc(s.last_tool || "—")}</code> <span aria-hidden="true">·</span> ${fmtDate(s.last_seen)}</div>
                      </div>
                      <button type="button" class="btn danger sm" data-disc="${s.id}">${I18N.ui("disconnect")}</button>
                    </div>`
                      )
                      .join("")
                  : `<div class="mut mcp-empty-note">${I18N.ui("no_active_mcp_session_right_now")}</div>`
              }
            </div>
          </div>

          <details class="mcp-json-details">
            <summary class="mcp-json-summary">${I18N.ui("json_config_and_mcp_tools_24")}</summary>
            <div class="mcp-json-body">
              <div class="row mcp-json-head">
                <span class="mut">${I18N.ui("client_json_mcp_apps_mcp_tasks_long_poll")}</span>
                <button type="button" class="btn ghost sm" id="copyJson">${I18N.ui("copy_json")}</button>
              </div>
              <pre class="code-box" id="mcpJson">${esc(sampleConfig)}</pre>
              <div class="mut mcp-tools-list">
                <code class="mono">list_drafts</code>, <code class="mono">list_videos</code>, <code class="mono">delete_video</code>, <code class="mono">get_video_config_and_transcript</code>, <code class="mono">add_video_url</code>, <code class="mono">save_ai_clips</code>, <code class="mono">generate_clips_with_ai</code>, <code class="mono">transcribe_video</code>, <code class="mono">skip_transcription</code>, <code class="mono">update_transcript</code>, <code class="mono">list_clips</code>, <code class="mono">update_clip</code>, <code class="mono">delete_clip</code>, <code class="mono">render_clip</code>, <code class="mono">get_job_status</code>, <code class="mono">wait_for_video</code>, <code class="mono">wait_for_job</code>, <code class="mono">get_render_status</code>, <code class="mono">list_renders</code>, <code class="mono">delete_render</code>, <code class="mono">list_accounts</code>, <code class="mono">schedule_post</code>, <code class="mono">list_posts</code>, <code class="mono">delete_post</code>.
              </div>
            </div>
          </details>
        </div>
      </div>
    </div>
    ${renderAiDialogHtml({ scope: "user", ai, idPrefix: "settingsAi" })}
  `;

  $("#copyUrl").onclick = () => copyText(mcpUrl, I18N.ui("mcp_url_copied"));
  $("#copyJson").onclick = () => copyText(I18N.resolve(sampleConfig), I18N.ui("json_copied"));
  $("#refreshMcp").onclick = () => void viewSettings(freshToken);
  if ($("#copyNewTok")) {
    $("#copyNewTok").onclick = () => copyText(freshToken.token, I18N.ui("mcp_token_copied"));
  }

  $("#newTok").onclick = async () => {
    try {
      const created = await api("/settings/mcp/tokens", {
        method: "POST",
        body: { label: $("#tokLabel").value || "Cliente MCP" },
      });
      toast(I18N.ui("mcp_token_created"));
      void viewSettings(created);
    } catch (e) {
      toast(I18N.error(e));
    }
  };

  app.querySelectorAll("[data-rev]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api("/settings/mcp/tokens/" + b.dataset.rev, { method: "DELETE" });
        toast(I18N.ui("token_revoked"));
        void viewSettings();
      } catch (e) {
        toast(I18N.error(e));
        b.disabled = false;
      }
    };
  });

  app.querySelectorAll("[data-disc]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api("/settings/mcp/sessions/" + b.dataset.disc, { method: "DELETE" });
        toast(I18N.ui("mcp_session_disconnected"));
        void viewSettings();
      } catch (e) {
        toast(I18N.error(e));
        b.disabled = false;
      }
    };
  });

  wireCookiesCard({
    root: app,
    endpoint: "/settings/cookies",
    idPrefix: "userCookie",
    isOpen: () => state.cookieEditorOpen,
    setOpen: (val) => {
      state.cookieEditorOpen = val;
    },
    saveSuccessKey: "cookies_updated_on_server",
    removeSuccessKey: "cookies_removed",
    onReload: (keepToken) => viewSettings(keepToken ? freshToken : null),
  });

  wireAiConfig({
    root: app,
    endpoint: "/settings/ai",
    testEndpoint: "/settings/ai/test",
    ai,
    idPrefix: "settingsAi",
    saveSuccessKey: "ai_configured_on_server",
    removeSuccessKey: "ai_configuration_removed",
    onReload: (keepToken) => viewSettings(keepToken ? freshToken : null),
  });
}
