import { api, refreshConfig, toast } from "../core/api.js";
import { $, esc, fmtDate, I18N } from "../core/format.js";
import { ICONS, iconLabel } from "../core/icons.js";
import { isAdmin, state } from "../core/state.js";
import { accountRoleBadge, queueStatusText } from "../core/status.js";
import { renderAiCardHtml, renderAiDialogHtml, wireAiConfig } from "../components/ai-config.js";
import { renderCookiesCardHtml, wireCookiesCard } from "../components/cookies-card.js";
import { openConfirmDialog } from "../components/modal.js";
import { cancelQueueJob, createPaginatedDialog } from "../components/paginated-dialog.js";
import { renderMaintBanner, renderMaintCardHtml, renderShell, wireMaintCard } from "../components/shell.js";
import { renderLoadingSkeleton } from "../components/states.js";
import { viewError } from "./error.js";

const PROCESSING_LIMITS = [
  { stage: "download", name: "download_concurrency", label: "concurrent_downloads" },
  { stage: "transcribe", name: "transcribe_concurrency", label: "concurrent_transcriptions_whisper" },
  { stage: "render", name: "render_concurrency", label: "concurrent_renders" },
];

const OAUTH_MODE_LABELS = {
  disabled: "oauth_registration_disabled",
  allowlist: "oauth_registration_allowlist",
  public_https: "oauth_registration_public_https",
};

// Site administration console: maintenance, concurrency queues, framing engine, AI/cookie defaults, and user management.
function adminUsersCount(total) {
  return I18N.ui("signups_users_count", { count: total.toLocaleString(I18N.locale()) });
}

function renderConcurrencySummary(settings) {
  return PROCESSING_LIMITS.map(({ stage, name, label }) => {
    const queue = settings.queues?.[stage];
    return `
      <div>
        <div class="mut">${I18N.ui(label)}</div>
        <strong class="num">${esc(settings[name])}</strong>
        <div class="mut conc-stat-note">${I18N.ui("admin_queue_active")} <span class="num">${queue?.active ?? 0}</span>
          <span aria-hidden="true">·</span> ${I18N.ui("admin_queue_waiting")} <span class="num">${queue?.waiting ?? 0}</span></div>
      </div>`;
  }).join("");
}

function wireEditorDialog(dialog, trigger, save) {
  const form = $("form", dialog);
  const cancel = $("[data-cancel]", form);
  const submit = $('button[type="submit"]', form);
  trigger.onclick = () => dialog.showModal();
  cancel.onclick = () => dialog.close();
  dialog.onclose = () => form.reset();
  dialog.oncancel = (event) => {
    if (submit.disabled) event.preventDefault();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    cancel.disabled = true;
    try {
      await save(form);
      dialog.close();
    } catch (error) {
      toast(I18N.error(error));
    } finally {
      submit.disabled = false;
      cancel.disabled = false;
    }
  };
}

export async function viewAdmin() {
  const app = $("#app");
  if (!isAdmin()) {
    return viewError(403, I18N.ui("restricted_access"), I18N.ui("this_area_is_restricted_to_site_administrators"));
  }
  renderShell("admin", I18N.ui("administration"));
  if (!app.querySelector(".admin-layout")) {
    app.innerHTML = renderLoadingSkeleton("admin");
  }

  const request = ++state.adminViewRequest;
  const data = await api("/admin/overview");
  if (request !== state.adminViewRequest || location.hash !== "#/admin") return;
  state.renderedAdminView = request;

  const refreshAdmin = () => {
    if (request === state.renderedAdminView && location.hash === "#/admin") return viewAdmin();
  };

  if (data.system) state.sysStatus = data.system;
  renderMaintBanner();

  const oauth = data.oauth_registration;
  const reg = data.registration || { open: true, env_locked: false };
  const whisper = data.whisper || {};
  const pot = data.pot || {};
  const serverCookies = data.server_cookies || {
    configured: false,
    source: "none",
    cookie_count: 0,
    domains: [],
    updated_at: null,
  };
  const conc = data.concurrency || {
    download_concurrency: 2,
    transcribe_concurrency: 1,
    render_concurrency: 2,
    queues: {
      download: { active: 0, waiting: 0 },
      transcribe: { active: 0, waiting: 0 },
      render: { active: 0, waiting: 0 },
    },
  };
  const defaultAi = data.default_ai || {
    configured: false,
    source: "none",
    provider: "gemini",
    provider_name: "Google Gemini",
    model: "gemini-2.5-flash",
    base_url: null,
    api_key_hint: null,
    providers: [],
  };

  app.innerHTML = `
    <div class="admin-layout">
      <div class="admin-status-strip">
        <div class="admin-status-chip ${whisper.available ? "ok" : "warn"}"><span class="mut">${I18N.ui("admin_transcription_label")}</span> <strong>${
          whisper.available ? I18N.ui("local_whisper_model", { model: whisper.model || "small" }) : I18N.ui("faster_whisper_unavailable")
        }</strong></div>
        <div class="admin-status-chip row ${pot.available ? "ok" : "warn"}">
          <span><span class="mut">${I18N.ui("po_token_bgutil")}</span> <strong>${
            !pot.configured
              ? I18N.ui("not_set")
              : pot.available
                ? pot.latency_ms !== undefined
                  ? I18N.ui("po_token_active_latency", { latency: pot.latency_ms })
                  : I18N.ui("active")
                : pot.error
                  ? I18N.ui("po_token_unavailable_detail", { detail: I18N.message(pot.error) })
                  : I18N.ui("unavailable")
          }</strong></span>
          ${pot.configured ? `<button class="btn ghost sm" type="button" id="testPotBtn">${I18N.ui("test")}</button>` : ""}
        </div>
        <div class="admin-status-chip ${defaultAi.configured ? "ok" : "warn"}"><span class="mut">${I18N.ui("default_server_ai")}</span> <strong>${
          defaultAi.configured ? esc(defaultAi.provider_name) : I18N.ui("not_configured")
        }</strong></div>
        <div class="admin-status-chip ${serverCookies.configured ? "ok" : "warn"}"><span class="mut">${I18N.ui("admin_cookies")}</span> <strong>${
          serverCookies.configured ? I18N.ui("admin_cookies_configured") : I18N.ui("not_set")
        }</strong></div>
      </div>
      <div class="settings-columns">
        <div class="settings-column">
          <div class="compact-card" id="maintCard">
            ${renderMaintCardHtml(state.sysStatus)}
          </div>

          <div class="compact-card">
            <header class="heading-spaced">
              <h2 class="card-heading-sm">${I18N.ui("concurrent_processing_queues")}</h2>
              <div class="mut card-sub-sm">${I18N.ui("set_how_many_downloads_transcriptions_whisper_and_renders_run_at")}</div>
            </header>
            <div class="conc-grid" id="adminConcurrencySummary">${renderConcurrencySummary(conc)}</div>
            <div class="settings-actions">
              <button class="btn ghost sm" id="openAdminQueue" type="button">${I18N.ui("admin_queue_manage")}</button>
              <button class="btn ghost sm" id="editAdminConcurrency" type="button" aria-haspopup="dialog">${I18N.ui("edit")}</button>
            </div>
          </div>

          <form class="compact-card" id="smartFramingEngineForm">
            <header class="heading-spaced">
              <h2 class="card-heading-sm">${I18N.ui("smart_framing_engine")}</h2>
              <div class="mut card-sub-sm">${I18N.ui("smart_framing_engine_description")}</div>
            </header>
            <select class="field" name="engine" aria-label="${I18N.ui("smart_framing_engine")}">
              ${Object.entries({
                builtin: I18N.ui("smart_framing_builtin"),
                "autocrop-vertical": "Autocrop-vertical",
                pyautoflip: "PyAutoFlip",
              })
                .map(
                  ([engine, label]) =>
                    `<option value="${engine}" ${(data.smart_framing_engine || "builtin") === engine ? "selected" : ""}>${label}</option>`
                )
                .join("")}
            </select>
            <div class="settings-actions">
              <button class="btn sm" type="submit">${I18N.ui("save")}</button>
            </div>
          </form>

          ${renderAiCardHtml({
            scope: "admin",
            ai: defaultAi,
            idPrefix: "adminAi",
          })}
        </div>
        <div class="settings-column">
          ${renderCookiesCardHtml({
            scope: "admin",
            cookies: serverCookies,
            idPrefix: "adminCookie",
          })}

          <div class="compact-card">
            <div class="cookie-row">
              <div>
                <h2 class="card-heading-sm">${I18N.ui("oauth_admin_title")}</h2>
                <div class="mut card-sub-sm" id="adminOauthMode">${I18N.ui(OAUTH_MODE_LABELS[oauth.mode])}</div>
              </div>
              <button class="btn ghost sm" id="editAdminOauth" type="button" aria-haspopup="dialog">${I18N.ui("edit")}</button>
            </div>
          </div>

          <div class="compact-card">
            <div class="cookie-row cookie-row-spaced">
              <div>
                <div id="adminUsersHeading" class="card-heading-sm">${adminUsersCount(data.users_pagination.total)}</div>
                <div class="mut card-sub-sm">
                  ${
                    reg.env_locked
                      ? `<span class="status-text warn">${I18N.ui("signups_locked_by_cutso_allow_registration_0")}</span>`
                      : reg.open
                        ? `<span class="status-text ok">${I18N.ui("signups_open")}</span> ${I18N.ui("signups_open_default_role")}`
                        : `<span class="status-text warn">${I18N.ui("signups_closed")}</span> ${I18N.ui("signups_closed_existing_users")}`
                  }
                </div>
              </div>
              <div class="row row-gap-sm">
                ${
                  reg.env_locked
                    ? `<button class="btn ghost sm" type="button" disabled>${I18N.ui("locked_by_environment")}</button>`
                    : `<button class="admin-switch" type="button" id="toggleRegBtn" role="switch" aria-checked="${reg.open}" aria-label="${I18N.ui("signups_open")}"></button>`
                }
              </div>
            </div>

            <button class="btn ghost sm" type="button" id="openAdminUsers">${I18N.ui("admin_manage_users")}</button>
          </div>
        </div>
      </div>
    </div>
    <dialog class="ai-config-dialog" id="adminConcurrencyDialog" aria-labelledby="adminConcurrencyTitle">
      <h2 id="adminConcurrencyTitle">${I18N.ui("concurrent_processing_queues")}</h2>
      <form>
        ${PROCESSING_LIMITS.map(({ name, label }) => `
          <label class="field-label">${I18N.ui(label)}
            <input class="field num" name="${name}" type="number" min="1" max="16" required value="${esc(conc[name])}">
          </label>`).join("")}
        <div class="settings-actions">
          <button class="btn ghost sm" type="button" data-cancel>${I18N.ui("cancel")}</button>
          <button class="btn sm" type="submit">${I18N.ui("save")}</button>
        </div>
      </form>
    </dialog>
    <dialog class="ai-config-dialog" id="adminOauthDialog" aria-labelledby="adminOauthTitle">
      <h2 id="adminOauthTitle">${I18N.ui("oauth_admin_title")}</h2>
      <div class="mut card-sub-sm">${I18N.ui("oauth_admin_description")}</div>
      <form>
        <label class="field-label" for="oauthRegistrationMode">${I18N.ui("oauth_registration_mode")}</label>
        <select class="field" name="mode" id="oauthRegistrationMode">
          ${Object.entries(OAUTH_MODE_LABELS).map(([mode, label]) =>
            `<option value="${mode}" ${oauth.mode === mode ? "selected" : ""}>${I18N.ui(label)}</option>`).join("")}
        </select>
        <label class="field-label" for="oauthRedirectUris">${I18N.ui("oauth_callback_urls")}</label>
        <textarea class="field mono" name="redirect_uris" id="oauthRedirectUris" rows="4"
          aria-describedby="oauthCallbackHelp">${esc(oauth.redirect_uris.join("\n"))}</textarea>
        <div class="mut card-sub-sm" id="oauthCallbackHelp">${I18N.ui("oauth_callback_urls_help")}</div>
        <div class="settings-actions">
          <button class="btn ghost sm" type="button" data-cancel>${I18N.ui("cancel")}</button>
          <button class="btn sm" type="submit">${I18N.ui("save")}</button>
        </div>
      </form>
    </dialog>
    <dialog class="ai-config-dialog admin-list-dialog" id="adminQueueDialog" aria-labelledby="adminQueueTitle">
      <div class="cookie-row">
        <h2 id="adminQueueTitle">${I18N.ui("admin_queue_manage")}</h2>
        <form method="dialog"><button class="btn ghost sm" type="submit">${I18N.ui("close")}</button></form>
      </div>
      <form class="admin-list-filters" id="adminQueueFilters">
        <input class="field" type="search" name="search" maxlength="254" placeholder="${I18N.ui("admin_queue_search_hint")}" aria-label="${I18N.ui("admin_queue_search_hint")}" autofocus>
        <select class="field" name="stage" aria-label="${I18N.ui("admin_queue_stage")}">
          <option value="">${I18N.ui("admin_queue_all_stages")}</option>
          <option value="download">${I18N.ui("admin_queue_download")}</option>
          <option value="transcribe">${I18N.ui("transcription")}</option>
          <option value="render">${I18N.ui("admin_queue_render")}</option>
        </select>
        <select class="field" name="status" aria-label="${I18N.ui("admin_queue_status")}">
          <option value="">${I18N.ui("admin_queue_all_statuses")}</option>
          <option value="queued">${I18N.ui("queued")}</option>
          <option value="processing">${I18N.ui("processing")}</option>
        </select>
        <button class="btn sm" type="submit">${I18N.ui("admin_users_search")}</button>
        <button class="btn ghost sm" type="button" id="refreshAdminQueue">${iconLabel(ICONS.refresh, I18N.ui("refresh"))}</button>
      </form>
      <p class="mut admin-queue-message" id="adminQueueMessage" role="status" hidden></p>
      <div id="adminQueueResults"></div>
      <div id="adminQueuePagination" class="row" hidden></div>
    </dialog>
    <dialog class="ai-config-dialog admin-list-dialog" id="adminUsersDialog" aria-labelledby="adminUsersDialogTitle">
      <div class="cookie-row">
        <h2 id="adminUsersDialogTitle">${I18N.ui("admin_manage_users")}</h2>
        <form method="dialog"><button class="btn ghost sm" type="submit">${I18N.ui("close")}</button></form>
      </div>
      <form id="adminUsersFilters" class="admin-list-filters">
        <input class="field" name="search" type="search" maxlength="254" placeholder="${I18N.ui("admin_users_search_email")}" aria-label="${I18N.ui("admin_users_search_email")}" autofocus>
        <select class="field" name="role" aria-label="${I18N.ui("account_role")}">
          <option value="">${I18N.ui("all")}</option>
          ${["user", "paid", "admin"].map((role) => `<option value="${role}">${I18N.ui(role)}</option>`).join("")}
        </select>
        <button class="btn sm" type="submit">${I18N.ui("admin_users_search")}</button>
      </form>
      <div id="adminUsersResults"></div>
      <div id="adminUsersPagination" class="row" hidden></div>
    </dialog>
    ${renderAiDialogHtml({ scope: "admin", ai: defaultAi, idPrefix: "adminAi" })}
  `;

  wireMaintCard();

  const framingForm = $("#smartFramingEngineForm");
  framingForm.onsubmit = async (event) => {
    event.preventDefault();
    const button = $('button[type="submit"]', framingForm);
    button.disabled = true;
    try {
      await api("/admin/smart-framing", {
        method: "PUT",
        body: { engine: framingForm.elements.engine.value },
      });
      toast(I18N.ui("profile_saved"));
    } catch (error) {
      toast(I18N.error(error));
    } finally {
      button.disabled = false;
    }
  };

  const oauthMode = $("#adminOauthMode", app);
  wireEditorDialog($("#adminOauthDialog", app), $("#editAdminOauth", app), async (form) => {
    const mode = form.elements.mode;
    const urls = form.elements.redirect_uris;
    const saved = await api("/admin/oauth", {
      method: "PUT",
      body: {
        mode: mode.value,
        redirect_uris: urls.value.split(/\r?\n/).map((uri) => uri.trim()).filter(Boolean),
      },
    });
    for (const option of mode.options) option.defaultSelected = option.value === saved.mode;
    urls.defaultValue = saved.redirect_uris.join("\n");
    oauthMode.textContent = I18N.ui(OAUTH_MODE_LABELS[saved.mode]);
    toast(I18N.ui("oauth_registration_saved"));
  });

  const concurrencySummary = $("#adminConcurrencySummary", app);
  wireEditorDialog($("#adminConcurrencyDialog", app), $("#editAdminConcurrency", app), async (form) => {
    const limits = PROCESSING_LIMITS.map(({ name }) => form.elements.namedItem(name));
    const saved = await api("/admin/concurrency", {
      method: "PUT",
      body: Object.fromEntries(limits.map((input) => [input.name, Number(input.value)])),
    });
    for (const input of limits) input.defaultValue = saved[input.name];
    concurrencySummary.innerHTML = renderConcurrencySummary(saved);
    toast(I18N.ui("processing_limits_updated"));
  });

  wireCookiesCard({
    root: app,
    endpoint: "/admin/cookies",
    idPrefix: "adminCookie",
    saveSuccessKey: "global_cookies_updated_on_server",
    removeSuccessKey: "global_cookies_removed",
    onReload: () => refreshAdmin(),
  });

  wireAiConfig({
    root: app,
    endpoint: "/admin/ai",
    testEndpoint: "/admin/ai/test",
    ai: defaultAi,
    idPrefix: "adminAi",
    saveSuccessKey: "server_default_ai_saved",
    removeSuccessKey: "panel_default_ai_removed",
    onReload: () => refreshAdmin(),
  });

  if ($("#testPotBtn")) {
    $("#testPotBtn").onclick = async () => {
      const btn = $("#testPotBtn");
      btn.disabled = true;
      btn.textContent = I18N.ui("testing");
      try {
        const res = await api("/admin/pot/test", { method: "POST" });
        toast(I18N.ui("po_token_test_success", { latency: res.latency_ms ?? 0 }));
        refreshAdmin();
      } catch (e) {
        toast(I18N.error(e));
        btn.disabled = false;
        btn.textContent = I18N.ui("test");
      }
    };
  }

  const toggleRegBtn = $("#toggleRegBtn");
  if (toggleRegBtn) {
    toggleRegBtn.onclick = async () => {
      toggleRegBtn.disabled = true;
      try {
        await api("/admin/registration", {
          method: "POST",
          body: { enabled: !reg.open },
        });
        await refreshConfig();
        toast(reg.open ? I18N.ui("signups_closed") : I18N.ui("signups_open"));
        refreshAdmin();
      } catch (e) {
        toast(I18N.error(e));
        toggleRegBtn.disabled = false;
      }
    };
  }

  // Queue management dialog powered by createPaginatedDialog.
  const queueDialog = $("#adminQueueDialog");
  const queueForm = $("#adminQueueFilters");
  const queueResults = $("#adminQueueResults");
  const stageKeys = { download: "admin_queue_download", transcribe: "transcription", render: "admin_queue_render" };

  createPaginatedDialog({
    dialog: queueDialog,
    form: queueForm,
    results: queueResults,
    pagination: $("#adminQueuePagination"),
    messageEl: $("#adminQueueMessage"),
    triggerBtn: $("#openAdminQueue"),
    refreshBtn: $("#refreshAdminQueue"),
    filterSelects: [queueForm.elements.stage, queueForm.elements.status],
    fetchData: (query) => api(`/admin/queue?${query}`),
    loadingKey: "admin_queue_loading",
    emptyKey: "admin_queue_empty",
    renderRow: (item, index) => {
      const title = item.title || I18N.ui(item.kind === "render" ? "clip" : "video");
      const stage = I18N.ui(stageKeys[item.stage]);
      const queued = item.status === "queued";
      const status = I18N.ui(queued ? "queued" : "processing");
      const detail =
        queued && item.queue_position > 0
          ? queueStatusText({ ...item, queue_stage: item.stage })
          : !queued && Number.isFinite(item.progress)
            ? `${Math.round(item.progress)}%`
            : "";
      const eta =
        !queued && item.estimated_remaining_seconds > 0
          ? I18N.ui("admin_queue_eta", { minutes: Math.ceil(item.estimated_remaining_seconds / 60) })
          : "";
      return `<div class="list-item admin-user">
        <div>
          <strong>${esc(title)}</strong>
          <div class="mut" data-no-i18n>${esc(item.email ?? "—")}</div>
          <div class="mut">${[stage, status, detail, eta].filter(Boolean).join(" · ")}</div>
        </div>
        <button class="btn danger sm" type="button" data-queue-cancel="${index}">${I18N.ui("cancel")}</button>
      </div>`;
    },
    afterRender: ({ data, reload }) => {
      queueResults.querySelectorAll("[data-queue-cancel]").forEach((button) => {
        button.onclick = async () => {
          if (queueResults.hasAttribute("aria-busy")) return;
          const item = data.items[Number(button.dataset.queueCancel)];
          const title = item.title || I18N.resolve(I18N.ui(item.kind === "render" ? "clip" : "video"));
          const confirmed = await openConfirmDialog({
            title: I18N.ui("cancel"),
            message: I18N.resolve(I18N.ui("admin_queue_confirm", { title, email: item.email ?? "—" })),
            confirmLabel: I18N.ui("confirm_action"),
          });
          if (!confirmed) return;
          button.disabled = true;
          try {
            await cancelQueueJob(item);
            if (queueDialog.open && queueDialog.isConnected) await reload();
          } catch (error) {
            if (error.status === 409) {
              toast(I18N.ui("admin_queue_changed"));
              if (queueDialog.open && queueDialog.isConnected) await reload();
            } else {
              toast(I18N.error(error));
            }
          } finally {
            button.disabled = false;
          }
        };
      });
    },
  });

  // Users management dialog powered by createPaginatedDialog.
  const usersDialog = $("#adminUsersDialog");
  const usersForm = $("#adminUsersFilters");
  const usersResults = $("#adminUsersResults");
  const usersHeading = $("#adminUsersHeading");

  const usersCtrl = createPaginatedDialog({
    dialog: usersDialog,
    form: usersForm,
    results: usersResults,
    pagination: $("#adminUsersPagination"),
    triggerBtn: $("#openAdminUsers"),
    filterSelects: [usersForm.elements.role],
    loadOnOpen: false,
    fetchData: (query) => api(`/admin/users?${query}`),
    getItems: (d) => d.users || [],
    getPagination: (d) => ({
      page: d.users_pagination.page,
      totalPages: d.users_pagination.total_pages,
    }),
    emptyKey: "admin_users_no_results",
    renderRow: (u) => {
      const isSelf = u.id === state.me.id;
      return `
        <div class="list-item admin-user">
          <div>
            <div class="row row-gap-sm row-center">
              <strong data-no-i18n>${esc(u.email)}</strong>
              ${accountRoleBadge(u.role)}
              ${isSelf ? `<span class="mut stage-sub-note">${I18N.ui("you")}</span>` : ""}
            </div>
            <div class="mut admin-user-meta">
              ${I18N.ui("admin_user_summary", {
                id: String(u.id),
                videos: I18N.ui("video_count", { count: u.videos_count }),
                accounts: I18N.ui("user_account_count", { count: u.accounts_count }),
                date: fmtDate(u.created_at),
              })}
            </div>
          </div>
          <div class="row row-gap-sm">
            ${
              isSelf
                ? ""
                : `<select class="field admin-role-select" data-role-uid="${u.id}" data-current-role="${u.role}" aria-label="${I18N.ui("account_role")}">
                     ${["user", "paid", "admin"].map((role) => `<option value="${role}" ${u.role === role ? "selected" : ""}>${I18N.ui(role)}</option>`).join("")}
                   </select>
                   <button class="btn danger sm" type="button" data-del-uid="${u.id}" data-del-email="${esc(u.email)}">${I18N.ui("remove")}</button>`
            }
          </div>
        </div>
      `;
    },
    afterRender: ({ data, reload }) => {
      usersHeading.textContent = adminUsersCount(data.total_users ?? data.users_pagination.total);
      usersResults.querySelectorAll("[data-role-uid]").forEach((select) => {
        select.onchange = async () => {
          select.disabled = true;
          try {
            await api(`/admin/users/${select.dataset.roleUid}/role`, {
              method: "PATCH",
              body: { role: select.value },
            });
            toast(I18N.ui("role_updated"));
            await reload();
          } catch (e) {
            toast(I18N.error(e));
            select.value = select.dataset.currentRole;
            select.disabled = false;
          }
        };
      });

      usersResults.querySelectorAll("[data-del-uid]").forEach((btn) => {
        btn.onclick = async () => {
          const email = btn.dataset.delEmail || "";
          if (btn.dataset.confirm !== "1") {
            btn.dataset.confirm = "1";
            btn.textContent = I18N.ui("confirm_removal");
            setTimeout(() => {
              if (btn.isConnected && btn.dataset.confirm === "1") {
                btn.dataset.confirm = "";
                btn.textContent = I18N.ui("remove");
              }
            }, 4000);
            return;
          }
          btn.disabled = true;
          try {
            await api(`/admin/users/${btn.dataset.delUid}`, { method: "DELETE" });
            toast(I18N.ui("user_removed", { email }));
            await reload();
          } catch (e) {
            toast(I18N.error(e));
            btn.disabled = false;
          }
        };
      });
    },
  });

  usersCtrl.render(data);
}
