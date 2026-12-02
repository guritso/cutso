import { api, copyText, refreshConfig, toast } from "../core/api.js";
import { $, esc, fmtDate, I18N } from "../core/format.js";
import { ICONS, iconLabel, PLATFORM_ICONS, SHORT_NAMES } from "../core/icons.js";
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
  { stage: "download", name: "download_concurrency", shortLabel: "admin_concurrent_downloads_short" },
  { stage: "transcribe", name: "transcribe_concurrency", shortLabel: "concurrent_transcriptions_whisper" },
  { stage: "render", name: "render_concurrency", shortLabel: "admin_concurrent_renders_short" },
];

const OAUTH_MODE_LABELS = {
  disabled: "oauth_registration_disabled",
  allowlist: "oauth_registration_allowlist",
  public_https: "oauth_registration_public_https",
};

const FRAMING_ENGINES = [
  { id: "pyautoflip", label: "PyAutoFlip", i18n: false },
  { id: "builtin", label: "smart_framing_builtin", i18n: true },
];

// Site administration console: health, inline processing controls with floating save bar, integrations, and access.
function adminUsersCount(total) {
  return I18N.ui("signups_users_count", { count: total.toLocaleString(I18N.locale()) });
}

function clampConcurrency(value) {
  return Math.max(1, Math.min(16, Math.round(Number(value) || 1)));
}

function queuePercent(active, limit) {
  if (!active || limit <= 0) return 0;
  return Math.min(100, Math.round((active / limit) * 100));
}

function renderRegBadgeHtml(reg) {
  if (reg.env_locked) {
    return `${ICONS.lock}<span>${I18N.ui("signups_locked_by_cutso_allow_registration_0")}</span>`;
  }
  return `<span class="dot${reg.open ? "" : " wn"}"></span><span>${I18N.ui(reg.open ? "signups_open" : "signups_closed")}</span>`;
}

function renderRegHintText(reg) {
  if (reg.env_locked) return I18N.ui("admin_signups_locked_hint");
  return I18N.ui(reg.open ? "signups_open_default_role" : "signups_closed_existing_users");
}

function renderPoTokenStatusText(pot) {
  if (!pot.configured) return I18N.ui("not_set");
  if (pot.available) {
    return pot.latency_ms !== undefined
      ? I18N.ui("po_token_latency_short", { latency: pot.latency_ms })
      : I18N.ui("active");
  }
  return pot.error
    ? I18N.ui("po_token_unavailable_detail", { detail: I18N.message(pot.error) })
    : I18N.ui("unavailable");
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
  const socialApps = Array.isArray(data.social_apps) ? data.social_apps : [];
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

  const baseline = {
    download_concurrency: clampConcurrency(conc.download_concurrency),
    transcribe_concurrency: clampConcurrency(conc.transcribe_concurrency),
    render_concurrency: clampConcurrency(conc.render_concurrency),
    engine: data.smart_framing_engine || "pyautoflip",
  };
  const draft = { ...baseline };
  const queues = conc.queues || {};

  app.innerHTML = `
    <div class="admin-layout">
      <h2 class="section-kicker">${I18N.ui("admin_section_health")}</h2>
      <div class="health">
        <div class="card hc">
          <small>${I18N.ui("transcription")}</small>
          <b><span class="dot${whisper.available ? "" : " wn"}"></span><span>${
            whisper.available
              ? I18N.ui("local_whisper_model", { model: whisper.model || "small" })
              : I18N.ui("faster_whisper_unavailable")
          }</span></b>
        </div>
        <div class="card hc">
          <small>${I18N.ui("po_token_bgutil")}</small>
          <div class="card-row">
            <b><span class="dot${pot.configured && pot.available ? "" : " wn"}" id="poDot"></span><span id="poText">${esc(renderPoTokenStatusText(pot))}</span></b>
            ${pot.configured ? `<button class="btn ghost sm" type="button" id="testPotBtn">${I18N.ui("test")}</button>` : ""}
          </div>
        </div>
        <div class="card hc">
          <small>${I18N.ui("default_server_ai")}</small>
          <b><span class="dot${defaultAi.configured ? "" : " wn"}"></span><span>${
            defaultAi.configured ? esc(defaultAi.provider_name) : I18N.ui("not_configured")
          }</span></b>
        </div>
        <div class="card hc">
          <small>${I18N.ui("admin_cookies")}</small>
          <b><span class="dot${serverCookies.configured ? "" : " wn"}"></span><span>${
            serverCookies.configured ? I18N.ui("admin_cookies_configured") : I18N.ui("not_set")
          }</span></b>
        </div>
      </div>

      <h2 class="section-kicker">${I18N.ui("admin_section_processing")}</h2>
      <div class="cols">
        <div class="stack">
          <div class="card" id="maintCard">
            ${renderMaintCardHtml(state.sysStatus)}
          </div>
          <div class="card">
            <h3>${I18N.ui("smart_framing_engine")}</h3>
            <p class="card-desc">${I18N.ui("admin_smart_framing_hint")}</p>
            <div class="seg" role="group" aria-label="${I18N.ui("smart_framing_engine")}">
              ${FRAMING_ENGINES.map((engine) => {
                const label = engine.i18n ? I18N.ui(engine.label) : engine.label;
                return `<button type="button" data-engine="${engine.id}" aria-pressed="${draft.engine === engine.id}">${label}</button>`;
              }).join("")}
            </div>
          </div>
        </div>
        <div class="card">
          <div class="card-row">
            <div>
              <h3>${I18N.ui("concurrent_processing_queues")}</h3>
              <p class="card-desc">${I18N.ui("admin_queue_limit_hint")}</p>
            </div>
            <button class="btn ghost" id="openAdminQueue" type="button">${I18N.ui("admin_queue_manage")}</button>
          </div>
          <div class="q">
            ${PROCESSING_LIMITS.map(({ stage, name, shortLabel }) => {
              const val = draft[name];
              const q = queues[stage] || { active: 0, waiting: 0 };
              const labelHtml = I18N.ui(shortLabel);
              const labelPlain = I18N.resolve(labelHtml);
              return `
                <div>
                  <label id="concLabel_${stage}">${labelHtml}</label>
                  <div class="step" data-conc-step="${name}" data-stage="${stage}" data-v="${val}">
                    <button type="button" data-step-delta="-1" aria-label="${esc(I18N.ui("admin_decrease_limit", { label: labelPlain }))}" ${val <= 1 ? "disabled" : ""}>−</button>
                    <output aria-labelledby="concLabel_${stage}" class="mono">${val}</output>
                    <button type="button" data-step-delta="1" aria-label="${esc(I18N.ui("admin_increase_limit", { label: labelPlain }))}" ${val >= 16 ? "disabled" : ""}>+</button>
                  </div>
                  <div class="bar"><i data-conc-bar="${name}" style="width:${queuePercent(q.active || 0, val)}%"></i></div>
                  <small class="mono">${I18N.ui("admin_queue_summary", { active: q.active ?? 0, waiting: q.waiting ?? 0 })}</small>
                </div>`;
            }).join("")}
          </div>
        </div>
      </div>

      <h2 class="section-kicker">${I18N.ui("admin_section_integrations")}</h2>
      <div class="cols">
        ${renderAiCardHtml({
          scope: "admin",
          ai: defaultAi,
          idPrefix: "adminAi",
        })}
        <div class="stack">
          ${renderCookiesCardHtml({
            scope: "admin",
            cookies: serverCookies,
            idPrefix: "adminCookie",
          })}
          <div class="card">
            <div class="card-row">
              <div>
                <h3>${I18N.ui("oauth_admin_title")}</h3>
                <p class="card-desc" id="adminOauthMode">${I18N.ui(OAUTH_MODE_LABELS[oauth.mode])}</p>
              </div>
              <button class="btn ghost" id="editAdminOauth" type="button" aria-haspopup="dialog">${I18N.ui("edit")}</button>
            </div>
          </div>
        </div>
      </div>
      <div class="card" id="adminSocialAppsCard">
        <h3>${I18N.ui("social_apps_admin_title")}</h3>
        <p class="card-desc">${I18N.ui("social_apps_admin_desc")}</p>
        <div class="admin-social-apps">
          ${socialApps.map((appItem) => {
            const name = SHORT_NAMES[appItem.provider] || appItem.provider;
            const sourceLabel = appItem.source === "panel"
              ? I18N.ui("social_app_source_panel")
              : appItem.source === "env"
                ? I18N.ui("social_app_source_env")
                : "";
            return `
              <div class="admin-social-app-row" data-social-app="${esc(appItem.provider)}">
                <div class="admin-social-app-meta">
                  ${PLATFORM_ICONS[appItem.provider] || ""}
                  <div class="admin-social-app-info">
                    <div class="admin-social-app-title">
                      <strong>${esc(name)}</strong>
                      <span class="status-badge${appItem.configured ? "" : " wn"}">
                        <span class="dot${appItem.configured ? "" : " wn"}"></span>
                        <span>${I18N.ui(appItem.configured ? "social_app_configured" : "social_app_not_configured")}</span>
                      </span>
                      ${sourceLabel ? `<small class="mut">${sourceLabel}</small>` : ""}
                    </div>
                    <div class="mut card-sub-sm">
                      ${appItem.configured
                        ? `<span class="mono" data-no-i18n>${esc(appItem.client_id)} · ${esc(appItem.client_secret_hint)}</span>`
                        : `<span class="mono" data-no-i18n>${esc(appItem.callback_url)}</span>`}
                    </div>
                  </div>
                </div>
                <div class="admin-social-app-actions">
                  <button type="button" class="btn ghost sm" data-copy-callback="${esc(appItem.provider)}">${I18N.ui("copy_callback_url")}</button>
                  <button type="button" class="btn ghost sm" data-edit-social-app="${esc(appItem.provider)}" aria-haspopup="dialog">${I18N.ui(appItem.configured ? "edit" : "configure")}</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </div>

      <h2 class="section-kicker">${I18N.ui("admin_section_access")}</h2>
      <div class="card">
        <div class="card-row">
          <div>
            <h3 id="adminUsersHeading">${adminUsersCount(data.users_pagination.total)}</h3>
            <span class="status-badge${reg.env_locked || !reg.open ? " wn" : ""}" id="adminRegBadge">${renderRegBadgeHtml(reg)}</span>
          </div>
          <div class="acts">
            ${
              reg.env_locked
                ? ""
                : `<button class="sw" type="button" id="toggleRegBtn" role="switch" aria-checked="${reg.open}" aria-label="${I18N.ui("signups_open")}"></button>`
            }
            <button class="btn ghost" type="button" id="openAdminUsers">${I18N.ui("admin_manage_users")}</button>
          </div>
        </div>
        <p class="lock" id="adminRegHint">${renderRegHintText(reg)}</p>
      </div>
    </div>

    <div class="save" id="adminSaveBar" role="status" aria-live="polite" aria-hidden="true">
      <span>${I18N.ui("unsaved_changes")}</span>
      <div class="acts">
        <button class="btn ghost" type="button" id="adminDiscardBtn">${I18N.ui("discard")}</button>
        <button class="btn" type="button" id="adminSaveBtn">${I18N.ui("save_changes")}</button>
      </div>
    </div>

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
    <dialog class="ai-config-dialog" id="adminSocialAppDialog" aria-labelledby="adminSocialAppTitle">
      <h2 id="adminSocialAppTitle"></h2>
      <div class="mut card-sub-sm">${I18N.ui("social_apps_admin_desc")}</div>
      <form>
        <input type="hidden" name="provider">
        <label class="field-label" for="socialAppCallbackInput">${I18N.ui("social_app_callback_url")}</label>
        <div class="admin-social-callback-row">
          <input class="field mono" id="socialAppCallbackInput" type="text" readonly>
          <button class="btn ghost sm" type="button" id="socialAppCopyCallback">${I18N.ui("copy")}</button>
        </div>
        <label class="field-label" for="socialAppClientId">${I18N.ui("client_id_or_key")}</label>
        <input class="field mono" id="socialAppClientId" name="client_id" type="text" maxlength="512"
          autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" required>
        <label class="field-label" for="socialAppClientSecret">${I18N.ui("client_secret")}</label>
        <input class="field mono" id="socialAppClientSecret" name="client_secret" type="password" maxlength="4096"
          autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true">
        <div class="settings-actions">
          <button class="btn danger sm" type="button" id="socialAppRemoveBtn" hidden>${I18N.ui("remove")}</button>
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

  const saveBar = $("#adminSaveBar", app);
  const saveBtn = $("#adminSaveBtn", app);
  const discardBtn = $("#adminDiscardBtn", app);

  function isConcurrencyDirty() {
    return PROCESSING_LIMITS.some(({ name }) => draft[name] !== baseline[name]);
  }

  function isEngineDirty() {
    return draft.engine !== baseline.engine;
  }

  function syncProcessingControls() {
    for (const { stage, name } of PROCESSING_LIMITS) {
      const val = draft[name];
      const stepEl = app.querySelector(`[data-conc-step="${name}"]`);
      if (stepEl) {
        stepEl.dataset.v = String(val);
        const out = $("output", stepEl);
        if (out) out.textContent = String(val);
        const decBtn = $('[data-step-delta="-1"]', stepEl);
        const incBtn = $('[data-step-delta="1"]', stepEl);
        if (decBtn) decBtn.disabled = val <= 1;
        if (incBtn) incBtn.disabled = val >= 16;
      }
      const barEl = app.querySelector(`[data-conc-bar="${name}"]`);
      if (barEl) {
        const q = queues[stage] || { active: 0 };
        barEl.style.width = `${queuePercent(q.active || 0, val)}%`;
      }
    }

    app.querySelectorAll("[data-engine]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.engine === draft.engine));
    });

    const dirty = isConcurrencyDirty() || isEngineDirty();
    saveBar.classList.toggle("on", dirty);
    saveBar.setAttribute("aria-hidden", String(!dirty));
  }

  app.querySelectorAll("[data-conc-step]").forEach((stepEl) => {
    const name = stepEl.dataset.concStep;
    stepEl.querySelectorAll("[data-step-delta]").forEach((btn) => {
      btn.onclick = () => {
        const delta = Number(btn.dataset.stepDelta) || 0;
        draft[name] = clampConcurrency(draft[name] + delta);
        syncProcessingControls();
      };
    });
  });

  app.querySelectorAll("[data-engine]").forEach((btn) => {
    btn.onclick = () => {
      draft.engine = btn.dataset.engine;
      syncProcessingControls();
    };
  });

  discardBtn.onclick = () => {
    Object.assign(draft, baseline);
    syncProcessingControls();
  };

  saveBtn.onclick = async () => {
    const concChanged = isConcurrencyDirty();
    const engineChanged = isEngineDirty();
    if (!concChanged && !engineChanged) return;

    saveBtn.disabled = true;
    discardBtn.disabled = true;
    saveBtn.textContent = I18N.ui("saving_changes");
    try {
      const requests = [];
      if (concChanged) {
        requests.push(
          api("/admin/concurrency", {
            method: "PUT",
            body: Object.fromEntries(PROCESSING_LIMITS.map(({ name }) => [name, draft[name]])),
          }).then((saved) => {
            for (const { name } of PROCESSING_LIMITS) {
              const nextVal = clampConcurrency(saved?.[name] ?? draft[name]);
              baseline[name] = nextVal;
              draft[name] = nextVal;
            }
            if (saved?.queues) Object.assign(queues, saved.queues);
          })
        );
      }
      if (engineChanged) {
        requests.push(
          api("/admin/smart-framing", {
            method: "PUT",
            body: { engine: draft.engine },
          }).then(() => {
            baseline.engine = draft.engine;
          })
        );
      }
      await Promise.all(requests);
      syncProcessingControls();
      toast(I18N.ui(concChanged ? "processing_limits_updated" : "profile_saved"));
    } catch (error) {
      toast(I18N.error(error));
    } finally {
      saveBtn.disabled = false;
      discardBtn.disabled = false;
      saveBtn.textContent = I18N.ui("save_changes");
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

  const socialAppsMap = new Map(socialApps.map((item) => [item.provider, item]));
  const socialAppDialog = $("#adminSocialAppDialog", app);
  const socialAppForm = $("form", socialAppDialog);
  const socialAppTitle = $("#adminSocialAppTitle", socialAppDialog);
  const socialAppCallbackInput = $("#socialAppCallbackInput", socialAppDialog);
  const socialAppCopyBtn = $("#socialAppCopyCallback", socialAppDialog);
  const socialAppRemoveBtn = $("#socialAppRemoveBtn", socialAppDialog);
  const socialAppCancelBtn = $("[data-cancel]", socialAppForm);
  const socialAppSaveBtn = $('button[type="submit"]', socialAppForm);

  app.querySelectorAll("[data-copy-callback]").forEach((btn) => {
    btn.onclick = () => {
      const item = socialAppsMap.get(btn.dataset.copyCallback);
      if (item?.callback_url) copyText(item.callback_url, I18N.ui("callback_url_copied"));
    };
  });

  socialAppCopyBtn.onclick = () => {
    if (socialAppCallbackInput.value) copyText(socialAppCallbackInput.value, I18N.ui("callback_url_copied"));
  };

  socialAppCancelBtn.onclick = () => socialAppDialog.close();
  socialAppDialog.onclose = () => socialAppForm.reset();
  socialAppDialog.oncancel = (event) => {
    if (socialAppSaveBtn.disabled || socialAppRemoveBtn.disabled) event.preventDefault();
  };

  app.querySelectorAll("[data-edit-social-app]").forEach((btn) => {
    btn.onclick = () => {
      const item = socialAppsMap.get(btn.dataset.editSocialApp);
      if (!item) return;
      const name = SHORT_NAMES[item.provider] || item.provider;
      socialAppTitle.textContent = I18N.resolve(I18N.ui("social_app_configure_title", { name }));
      socialAppForm.elements.provider.value = item.provider;
      socialAppCallbackInput.value = item.callback_url || "";
      socialAppForm.elements.client_id.value = item.source === "panel" ? item.client_id : "";
      socialAppForm.elements.client_secret.value = "";
      socialAppForm.elements.client_secret.required = item.source !== "panel";
      socialAppForm.elements.client_secret.placeholder = item.source === "panel"
        ? I18N.resolve(I18N.ui("leave_blank_to_keep_current_secret"))
        : "";
      socialAppRemoveBtn.hidden = item.source !== "panel";
      socialAppDialog.showModal();
    };
  });

  socialAppRemoveBtn.onclick = async () => {
    const provider = socialAppForm.elements.provider.value;
    if (!provider || socialAppRemoveBtn.disabled) return;
    socialAppSaveBtn.disabled = true;
    socialAppCancelBtn.disabled = true;
    socialAppRemoveBtn.disabled = true;
    try {
      await api(`/admin/social-apps/${encodeURIComponent(provider)}`, { method: "DELETE" });
      socialAppDialog.close();
      toast(I18N.ui("social_app_removed"));
      await refreshAdmin();
    } catch (err) {
      toast(I18N.error(err));
    } finally {
      socialAppSaveBtn.disabled = false;
      socialAppCancelBtn.disabled = false;
      socialAppRemoveBtn.disabled = false;
    }
  };

  socialAppForm.onsubmit = async (event) => {
    event.preventDefault();
    if (socialAppSaveBtn.disabled) return;
    const provider = socialAppForm.elements.provider.value;
    if (!provider) return;
    socialAppSaveBtn.disabled = true;
    socialAppCancelBtn.disabled = true;
    socialAppRemoveBtn.disabled = true;
    try {
      await api(`/admin/social-apps/${encodeURIComponent(provider)}`, {
        method: "PUT",
        body: {
          client_id: socialAppForm.elements.client_id.value.trim(),
          client_secret: socialAppForm.elements.client_secret.value.trim(),
        },
      });
      socialAppDialog.close();
      toast(I18N.ui("social_app_saved"));
      await refreshAdmin();
    } catch (err) {
      toast(I18N.error(err));
    } finally {
      socialAppSaveBtn.disabled = false;
      socialAppCancelBtn.disabled = false;
      socialAppRemoveBtn.disabled = false;
    }
  };

  wireCookiesCard({
    root: app,
    endpoint: "/admin/cookies",
    idPrefix: "adminCookie",
    onUpdated: () => refreshAdmin(),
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

  const testPotBtn = $("#testPotBtn", app);
  if (testPotBtn) {
    testPotBtn.onclick = async () => {
      testPotBtn.disabled = true;
      testPotBtn.textContent = I18N.ui("testing");
      try {
        const res = await api("/admin/pot/test", { method: "POST" });
        const latency = res.latency_ms ?? 0;
        const poDot = $("#poDot", app);
        const poText = $("#poText", app);
        if (poDot) poDot.className = "dot";
        if (poText) poText.textContent = I18N.resolve(I18N.ui("po_token_latency_short", { latency }));
        toast(I18N.ui("po_token_test_success", { latency }));
      } catch (e) {
        const poDot = $("#poDot", app);
        if (poDot) poDot.className = "dot bad";
        toast(I18N.error(e));
      } finally {
        testPotBtn.disabled = false;
        testPotBtn.textContent = I18N.ui("test");
      }
    };
  }

  const toggleRegBtn = $("#toggleRegBtn", app);
  if (toggleRegBtn) {
    toggleRegBtn.onclick = async () => {
      toggleRegBtn.disabled = true;
      const nextOpen = !reg.open;
      try {
        await api("/admin/registration", {
          method: "POST",
          body: { enabled: nextOpen },
        });
        reg.open = nextOpen;
        await refreshConfig();
        toggleRegBtn.setAttribute("aria-checked", String(reg.open));
        const badge = $("#adminRegBadge", app);
        const hint = $("#adminRegHint", app);
        if (badge) {
          badge.className = `status-badge${reg.open ? "" : " wn"}`;
          badge.innerHTML = renderRegBadgeHtml(reg);
        }
        if (hint) {
          hint.innerHTML = renderRegHintText(reg);
        }
        toast(reg.open ? I18N.ui("signups_open") : I18N.ui("signups_closed"));
      } catch (e) {
        toast(I18N.error(e));
      } finally {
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
    afterRender: ({ data: qData, reload }) => {
      queueResults.querySelectorAll("[data-queue-cancel]").forEach((button) => {
        button.onclick = async () => {
          if (queueResults.hasAttribute("aria-busy")) return;
          const item = qData.items[Number(button.dataset.queueCancel)];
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
    afterRender: ({ data: uData, reload }) => {
      usersHeading.textContent = adminUsersCount(uData.total_users ?? uData.users_pagination.total);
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
