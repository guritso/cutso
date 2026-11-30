import { api, refreshConfig, toast } from "../core/api.js";
import { $, esc, I18N } from "../core/format.js";
import { getProviderCopy } from "../core/icons.js";

// Shared AI provider configuration card and modal dialog for Settings and Admin views.
function resolveProviderState(ai) {
  const providers = Array.isArray(ai?.providers) ? ai.providers : [];
  const activeProv = providers.find((p) => p.id === ai?.provider) || providers[0] || {
    id: "gemini",
    name: "Google Gemini",
    default_model: "gemini-2.5-flash",
    models: ["gemini-2.5-flash"],
    needs_base_url: false,
  };
  return { providers, activeProv };
}

export function renderAiCardHtml({ scope = "user", ai, idPrefix = "settingsAi" }) {
  const isAdminScope = scope === "admin";
  const headingKey = isAdminScope ? "default_server_ai" : "ai_for_clip_selection";

  let badgeCls = "status-badge";
  let dotCls = "dot";
  let badgeText;
  let summaryHtml;

  if (!ai.configured) {
    badgeCls = "status-badge wn";
    dotCls = "dot wn";
    badgeText = I18N.ui("not_configured");
    summaryHtml = I18N.ui(
      isAdminScope
        ? "set_default_provider_model_and_key_for_all_users"
        : "configure_gemini_openai_claude_openrouter_or_compatible_api"
    );
  } else if (isAdminScope) {
    badgeText = I18N.ui("active_in_panel");
    summaryHtml = `${esc(ai.provider_name)}${
      ai.model ? ` · <span class="mono">${esc(ai.model)}</span>` : ""
    }${ai.api_key_hint ? ` · ${I18N.ui("ai_saved_key_hint")}` : ""}`;
  } else if (ai.source === "server") {
    badgeText = I18N.ui("active");
    summaryHtml = `${I18N.ui("default_server_ai")}${
      ai.model ? ` · ${esc(ai.provider_name)} · <span class="mono">${esc(ai.model)}</span>` : ""
    }`;
  } else {
    badgeText = I18N.ui("active");
    summaryHtml = `${esc(ai.provider_name)}${
      ai.model ? ` · <span class="mono">${esc(ai.model)}</span>` : ""
    }${ai.api_key_hint ? ` · ${I18N.ui("ai_saved_key_hint")}` : ""}`;
  }

  const showQuickTest = isAdminScope ? ai.configured : ai.configured && ai.source !== "server";
  const editLabel = isAdminScope
    ? I18N.ui("change")
    : (ai.source === "web" ? I18N.ui("change") : I18N.ui("use_my_key"));
  const showDelete = isAdminScope ? ai.source === "server" : ai.configured && ai.source === "web";

  return `
    <div class="card">
      <div class="card-row">
        <div>
          <h3>${I18N.ui(headingKey)}</h3>
          <span class="${badgeCls}"><span class="${dotCls}"></span>${esc(badgeText)}</span>
        </div>
      </div>
      <p class="card-desc">${summaryHtml}</p>
      <div class="acts">
        ${showQuickTest ? `<button class="btn ghost" type="button" id="${idPrefix}QuickTestBtn">${I18N.ui("test")}</button>` : ""}
        <button class="btn ghost" type="button" id="${idPrefix}EditBtn">${editLabel}</button>
        ${showDelete ? `<button class="btn danger" type="button" id="${idPrefix}DelBtn">${I18N.ui("remove")}</button>` : ""}
      </div>
      <div class="inline-result" id="${idPrefix}TestResult" hidden></div>
    </div>
  `;
}

export function renderAiDialogHtml({ scope = "user", ai, idPrefix = "settingsAi" }) {
  const isAdminScope = scope === "admin";
  const { providers, activeProv } = resolveProviderState(ai);
  const dialogHeading = isAdminScope
    ? I18N.ui("default_server_ai")
    : ai.source === "web"
      ? I18N.ui("ai_for_clip_selection")
      : I18N.ui("use_my_key");
  const keyPlaceholder = isAdminScope
    ? (ai.source === "server" ? I18N.ui("leave_blank_to_keep_the_panel_saved_key") : I18N.ui("paste_the_server_default_api_key"))
    : (ai.source === "web" ? I18N.ui("leave_blank_to_keep_the_current_key") : I18N.ui("paste_your_api_key_here"));

  return `
    <dialog class="ai-config-dialog" id="${idPrefix}Dialog" aria-labelledby="${idPrefix}Heading">
      <h2 id="${idPrefix}Heading">${dialogHeading}</h2>
      <form id="${idPrefix}Form">
        ${
          isAdminScope
            ? `<div class="mut card-note-sm card-note-spaced">${I18N.ui("used_automatically_for_all_users_who_have_not_configured_a")}</div>`
            : ""
        }
        <div class="settings-split settings-split-flush">
          <div>
            <label class="field-label field-label-flush" for="${idPrefix}Provider">${I18N.ui(isAdminScope ? "default_provider" : "provider")}</label>
            <select class="field" id="${idPrefix}Provider">
              ${providers
                .map(
                  (p) => `<option value="${esc(p.id)}" ${p.id === activeProv.id ? "selected" : ""}>${esc(getProviderCopy(p.id)?.name ?? p.name)}</option>`
                )
                .join("")}
            </select>
          </div>
          <div>
            <label class="field-label field-label-flush" for="${idPrefix}Model">${I18N.ui(isAdminScope ? "default_model" : "model")}</label>
            <input class="field mono" id="${idPrefix}Model" list="${idPrefix}ModelList" value="${esc(ai.model || activeProv.default_model)}" placeholder="${esc(activeProv.default_model)}">
            <datalist id="${idPrefix}ModelList">
              ${(activeProv.models || []).map((model) => `<option value="${esc(model)}">`).join("")}
            </datalist>
          </div>
        </div>
        <div id="${idPrefix}BaseWrap" class="ai-field-block" ${activeProv.needs_base_url ? "" : "hidden"}>
          <label class="field-label field-label-flush" for="${idPrefix}BaseUrl">${I18N.ui("api_base_url_openai_compatible")}</label>
          <input class="field mono" id="${idPrefix}BaseUrl" value="${esc(ai.base_url || "")}" placeholder="${esc(activeProv.base_url_placeholder || "https://api.groq.com/openai/v1")}">
        </div>
        <div class="ai-field-block">
          <label class="field-label field-label-flush" for="${idPrefix}Key">${I18N.ui(isAdminScope ? "default_api_key" : "api_key")}</label>
          <input class="field mono secret-input" id="${idPrefix}Key" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" data-form-type="other" placeholder="${keyPlaceholder}">
        </div>
        <div class="settings-actions">
          <button class="btn ghost sm" type="button" id="${idPrefix}TestBtn">${I18N.ui("test")}</button>
          <button class="btn ghost sm" type="button" id="${idPrefix}CancelBtn">${I18N.ui("cancel")}</button>
          <button class="btn sm" type="button" id="${idPrefix}SaveBtn">${I18N.ui("save")}</button>
        </div>
      </form>
    </dialog>
  `;
}

export function wireAiConfig({
  root = document,
  endpoint,
  testEndpoint,
  ai,
  idPrefix = "settingsAi",
  saveSuccessKey,
  removeSuccessKey,
  onReload,
}) {
  const { providers, activeProv } = resolveProviderState(ai);
  const dialog = $(`#${idPrefix}Dialog`, root);
  const form = $(`#${idPrefix}Form`, root);
  if (!dialog || !form) return;

  const providerEl = $(`#${idPrefix}Provider`, form);
  const modelEl = $(`#${idPrefix}Model`, form);
  const modelListEl = $(`#${idPrefix}ModelList`, form);
  const baseWrapEl = $(`#${idPrefix}BaseWrap`, form);
  const baseUrlEl = $(`#${idPrefix}BaseUrl`, form);
  const keyEl = $(`#${idPrefix}Key`, form);

  const editBtn = $(`#${idPrefix}EditBtn`, root);
  const cancelBtn = $(`#${idPrefix}CancelBtn`, root);
  const delBtn = $(`#${idPrefix}DelBtn`, root);
  const quickTestBtn = $(`#${idPrefix}QuickTestBtn`, root);
  const saveBtn = $(`#${idPrefix}SaveBtn`, root);
  const testBtn = $(`#${idPrefix}TestBtn`, root);

  if (editBtn) editBtn.onclick = () => dialog.showModal();
  if (cancelBtn) cancelBtn.onclick = () => dialog.close();
  form.onsubmit = (event) => event.preventDefault();

  dialog.onclose = () => {
    form.reset();
    if (baseWrapEl) baseWrapEl.hidden = !activeProv.needs_base_url;
    if (modelEl) modelEl.placeholder = activeProv.default_model;
    if (modelListEl) {
      modelListEl.innerHTML = (activeProv.models || []).map((model) => `<option value="${esc(model)}">`).join("");
    }
  };

  if (delBtn) {
    delBtn.onclick = async () => {
      delBtn.disabled = true;
      try {
        await api(endpoint, { method: "DELETE" });
        await refreshConfig();
        toast(I18N.ui(removeSuccessKey));
        await onReload(false);
      } catch (e) {
        toast(I18N.error(e));
        delBtn.disabled = false;
      }
    };
  }

  const testResultEl = $(`#${idPrefix}TestResult`, root);
  const runTest = async (btn, body) => {
    btn.disabled = true;
    btn.textContent = I18N.ui("testing");
    try {
      const res = await api(testEndpoint, { method: "POST", body });
      const msg = I18N.ui("api_test_success", { model: res.model, latency: res.latency_ms });
      if (testResultEl) {
        testResultEl.hidden = false;
        testResultEl.className = "inline-result ok";
        testResultEl.textContent = `${I18N.ui("connection_ok")} · ${msg}`;
      }
      toast(msg);
    } catch (e) {
      const errMsg = I18N.error(e);
      if (testResultEl) {
        testResultEl.hidden = false;
        testResultEl.className = "inline-result bad";
        testResultEl.textContent = errMsg;
      }
      toast(errMsg);
    } finally {
      btn.disabled = false;
      btn.textContent = I18N.ui("test");
    }
  };

  if (quickTestBtn) {
    quickTestBtn.onclick = () => runTest(quickTestBtn, {});
  }

  if (providerEl) {
    providerEl.onchange = () => {
      const p = providers.find((x) => x.id === providerEl.value);
      if (!p) return;
      if (modelEl) {
        modelEl.value = p.default_model;
        modelEl.placeholder = p.default_model;
      }
      if (modelListEl) {
        modelListEl.innerHTML = (p.models || []).map((m) => `<option value="${esc(m)}">`).join("");
      }
      if (baseWrapEl) baseWrapEl.hidden = !p.needs_base_url;
    };
  }

  if (saveBtn) {
    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      try {
        await api(endpoint, {
          method: "PUT",
          body: {
            provider: providerEl.value,
            model: modelEl.value,
            base_url: baseUrlEl?.value || "",
            api_key: keyEl.value,
          },
        });
        await refreshConfig();
        toast(I18N.ui(saveSuccessKey));
        await onReload(true);
      } catch (e) {
        toast(I18N.error(e));
        saveBtn.disabled = false;
      }
    };
  }

  if (testBtn) {
    testBtn.onclick = () =>
      runTest(testBtn, {
        provider: providerEl.value,
        model: modelEl.value,
        base_url: baseUrlEl?.value || "",
        api_key: keyEl.value,
      });
  }
}
