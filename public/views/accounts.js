import { api, toast } from "../core/api.js";
import { $, $$, esc, I18N } from "../core/format.js";
import { getProviderCopy, PLATFORM_ICONS, SHORT_NAMES } from "../core/icons.js";
import { renderShell } from "../components/shell.js";
import { renderLoadingSkeleton } from "../components/states.js";

const NETWORK_ORDER = ["youtube", "tiktok", "instagram", "facebook"];

function renderProviderForm(provider, copy, inline = false) {
  const label = provider.id === "postiz" ? "Postiz" : SHORT_NAMES[provider.id] || provider.name;
  const labelField = `
    <label class="field-label">${I18N.ui("account_name")}
      <input class="field" name="label" value="${esc(label)}">
    </label>`;
  const submitKey = provider.syncChannels ? "connect_sync" : inline ? "connect" : "save";
  return `
    <form class="account-provider-form"${inline ? ` id="connect-${esc(provider.id)}" hidden` : ""}>
      ${inline ? "" : labelField}
      ${provider.fields.map((field) => `
        <label class="field-label">${esc(copy?.fields[field.key]?.label ?? field.label)}
          <input class="field" name="${esc(field.key)}" type="${field.secret ? "password" : "text"}"
            autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true"
            placeholder="${esc(copy?.fields[field.key]?.help ?? field.help ?? "")}">
        </label>
      `).join("")}
      ${provider.id === "webhook" ? `
        <label class="field-label">${I18N.ui("network")}
          <select class="field" name="network">
            ${provider.networks.map((network) => `
              <option value="${esc(network)}">${esc(SHORT_NAMES[network] || (network === "qualquer" ? I18N.ui("provider_network_any") : network))}</option>
            `).join("")}
          </select>
        </label>
      ` : ""}
      ${inline ? labelField : ""}
      <p class="err account-form-error" role="alert"></p>
      <div class="row row-gap-sm">
        <button type="submit" class="btn" data-label-key="${submitKey}">${I18N.ui(submitKey)}</button>
        <button type="button" class="btn ghost" data-cancel>${I18N.ui("cancel")}</button>
      </div>
    </form>
  `;
}

function bindProviderForm(form, provider, close, refreshAccounts) {
  const submit = $("button[type=submit]", form);
  const cancel = $("[data-cancel]", form);
  const error = $("[role=alert]", form);
  const isPostiz = provider.id === "postiz";
  cancel.onclick = () => {
    form.reset();
    error.textContent = "";
    close();
  };
  form.onkeydown = (event) => {
    if (event.key === "Escape" && !cancel.disabled) {
      event.preventDefault();
      event.stopPropagation();
      cancel.click();
    }
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;

    const fields = new FormData(form);
    const credentials = Object.fromEntries(
      provider.fields.map(({ key }) => [key, String(fields.get(key) ?? "").trim()])
    );
    submit.disabled = true;
    cancel.disabled = true;
    if (provider.syncChannels) submit.textContent = I18N.ui("syncing");
    error.textContent = "";

    try {
      const result = await api("/accounts", {
        method: "POST",
        body: {
          provider: provider.id,
          network: fields.get("network") || provider.networks[0],
          label: fields.get("label"),
          credentials,
        },
      });
      form.reset();
      close();
      const connected = isPostiz ? I18N.ui("postiz_connected", { count: result.channels.length }) : I18N.ui("account_connected");
      toast(connected);
      await refreshAccounts();
    } catch (err) {
      error.textContent = I18N.error(err);
    } finally {
      submit.disabled = false;
      cancel.disabled = false;
      submit.textContent = I18N.ui(submit.dataset.labelKey);
    }
  };
}

function renderConnection(account, index, canSync) {
  const channels = account.channels || [];
  const label = account.label;
  const provider = SHORT_NAMES[account.provider] || account.provider;
  const network = account.network && account.network !== account.provider ? ` · ${account.network}` : "";
  return `
    <div class="account-connection" data-account-id="${esc(account.id)}" data-provider="${esc(account.provider)}">
      <div class="account-connection-row">
        <div class="account-connection-details">
          <div class="account-connection-title">
            <strong data-no-i18n>${esc(label)}</strong>
            ${channels.length
              ? `<span class="account-channel-count">${I18N.ui("synced_channel_count", { count: channels.length })}</span>`
              : `<span class="mut">${esc(provider + network)}</span>`}
          </div>
          ${channels.length ? `
            <div class="mut account-channels" data-no-i18n>${channels
              .map((channel) => `${esc(SHORT_NAMES[channel.identifier] || channel.identifier)} (${esc(channel.name)})`)
              .join(" · ")}</div>` : account.provider === "schedule-n-chill" ? `
            <div class="mut account-channels">${I18N.ui("schedule_n_chill_no_channels")}</div>` : ""}
        </div>
        <div class="row row-gap-sm">
          ${canSync ? `<button type="button" class="btn ghost account-sync" data-sync>${I18N.ui("sync")}</button>` : ""}
          <button type="button" class="btn danger" data-remove aria-expanded="false"
            aria-controls="remove-account-${index}">${I18N.ui("remove")}</button>
        </div>
      </div>
      <form class="account-removal" id="remove-account-${index}" aria-labelledby="remove-label-${index}" hidden>
        <div id="remove-label-${index}">${I18N.ui("remove_account_confirm", { label })}</div>
        <div class="row row-gap-sm">
          <button type="button" class="btn ghost" data-cancel>${I18N.ui("cancel")}</button>
          <button type="submit" class="btn danger">${I18N.ui("confirm_removal")}</button>
        </div>
      </form>
    </div>
  `;
}

function renderNetwork(provider) {
  const name = SHORT_NAMES[provider.id] || provider.name;
  const configured = Boolean(provider.oauth_configured);
  return `
    <li class="account-network${configured ? " configured" : " unconfigured"}" data-network="${esc(provider.id)}">
      <div class="account-network-row">
        <span class="account-network-name">
          ${PLATFORM_ICONS[provider.id] || ""}${esc(name)}
        </span>
        <span class="account-network-status">
          <span class="account-status-dot" aria-hidden="true"></span>
          <span data-network-status></span>
        </span>
        <div class="account-network-actions">
          <button type="button" class="btn${configured ? "" : " ghost"}" data-oauth-connect="${esc(provider.id)}"
            ${configured ? "" : "disabled"}
            aria-label="${esc(I18N.ui("connect_provider", { name }))}">${I18N.ui("connect")}</button>
        </div>
      </div>
    </li>
  `;
}

function renderExternalProvider(provider) {
  const copy = getProviderCopy(provider.id);
  const name = copy?.name ?? provider.name;
  return `
    <div class="account-external-provider" data-external="${esc(provider.id)}">
      <h3>${esc(name)}</h3>
      <p>${esc(copy?.notes ?? provider.notes)}${provider.id === "schedule-n-chill" ? `
        <a href="https://schedulenchill.com/help/developers/authentication" target="_blank" rel="noopener noreferrer">${I18N.ui("schedule_n_chill_api_key_instructions")}</a>` : ""}</p>
      <button type="button" class="btn${provider.syncChannels ? "" : " ghost"}" data-connect
        aria-label="${esc(I18N.ui("connect_provider", { name }))}" aria-expanded="false"
        aria-controls="connect-${esc(provider.id)}">${I18N.ui("connect")}</button>
      ${renderProviderForm(provider, copy, true)}
    </div>
  `;
}

function updateNetworkStatuses(rows, accounts, providers) {
  const providerMap = new Map(providers.map((provider) => [provider.id, provider]));
  for (const row of rows) {
    const network = row.dataset.network;
    const configured = Boolean(providerMap.get(network)?.oauth_configured);
    const direct = accounts.filter((account) => account.provider === network).length;
    const synced = new Map();
    for (const account of accounts) {
      const count = (account.channels || []).filter((channel) => channel.identifier === network).length;
      if (count) synced.set(account.provider, (synced.get(account.provider) || 0) + count);
    }
    const total = direct + [...synced.values()].reduce((sum, count) => sum + count, 0);
    const statuses = [...synced].map(([provider, count]) =>
      I18N.ui("account_count_via_provider", { count, provider: SHORT_NAMES[provider] || provider }));
    if (direct) statuses.unshift(direct === 1 ? I18N.ui("connected_account") : I18N.ui("account_count", { count: direct }));
    const status = statuses.join(" · ") || I18N.ui(configured ? "social_app_configured" : "social_app_not_configured");
    row.classList.toggle("connected", total > 0);
    row.classList.toggle("configured", configured && total === 0);
    row.classList.toggle("unconfigured", !configured);
    $("[data-network-status]", row).textContent = status;
  }
}

export async function viewAccounts() {
  const app = $("#app");
  renderShell("accounts", I18N.ui("connected_accounts"));
  if (!app.querySelector(".accounts-view")) app.innerHTML = renderLoadingSkeleton("accounts");

  const [providers, accounts] = await Promise.all([api("/providers"), api("/accounts")]);
  if (location.hash !== "#/accounts") return;

  const mainProviders = NETWORK_ORDER.map((id) => providers.find((provider) => provider.id === id)).filter(Boolean);
  const externalProviders = providers.filter((provider) => provider.kind === "external");
  const syncableProviders = new Set(externalProviders.filter((provider) => provider.syncChannels).map(({ id }) => id));

  app.innerHTML = `
    <div class="accounts-view">
      <div class="accounts-layout">
        <div class="accounts-main">
          <section class="card accounts-panel" aria-labelledby="connections-heading">
            <h2 id="connections-heading" tabindex="-1">${I18N.ui("your_connections")}</h2>
            <div class="account-connections"></div>
          </section>
          <section class="card accounts-panel" aria-labelledby="networks-heading">
            <h2 id="networks-heading">${I18N.ui("publishing_networks")}</h2>
            <ul class="account-networks" role="list">${mainProviders.map(renderNetwork).join("")}</ul>
          </section>
        </div>
        <aside class="card accounts-panel account-external" aria-labelledby="external-heading">
          <h2 id="external-heading">${I18N.ui("external_publishing_optional")}</h2>
          ${externalProviders.map(renderExternalProvider).join("")}
        </aside>
      </div>
    </div>
  `;

  const view = $(".accounts-view", app);
  const connections = $(".account-connections", view);
  const networkRows = $$(".account-network", view);
  let refreshStarted = 0;
  let refreshApplied = 0;

  async function refreshAccounts(focusedControl) {
    const version = ++refreshStarted;
    try {
      const currentAccounts = await api("/accounts");
      if (!view.isConnected || location.hash !== "#/accounts" || version < refreshApplied) return;
      refreshApplied = version;

      const focused = document.activeElement;
      const active = connections.contains(focused) ? focused :
        focused === document.body && focusedControl?.isConnected ? focusedControl : null;
      const accountId = active?.closest("[data-account-id]")?.dataset.accountId;
      renderConnections(currentAccounts);
      if (active) {
        const card = $$("[data-account-id]", connections).find((row) => row.dataset.accountId === accountId);
        const button = card && $(active.hasAttribute("data-sync") ? "[data-sync]" : "[data-remove]", card);
        (button || $("#connections-heading", view)).focus();
      }
    } catch (err) {
      toast(I18N.error(err));
    }
  }

  function renderConnections(currentAccounts) {
    updateNetworkStatuses(networkRows, currentAccounts, mainProviders);
    connections.innerHTML = currentAccounts.length
      ? currentAccounts.map((account, index) => renderConnection(account, index, syncableProviders.has(account.provider))).join("")
      : `<p class="account-connections-empty">${I18N.ui("no_accounts_connected")}</p>`;

    for (const card of $$("[data-account-id]", connections)) {
      const url = `/accounts/${encodeURIComponent(card.dataset.accountId)}`;
      const sync = $("[data-sync]", card);
      const remove = $("[data-remove]", card);
      const form = $(".account-removal", card);
      const cancel = $("[data-cancel]", form);
      const confirm = $("button[type=submit]", form);

      function showConfirmation(open) {
        form.hidden = !open;
        remove.setAttribute("aria-expanded", String(open));
        if (sync) sync.disabled = open;
        (open ? cancel : remove).focus();
      }

      remove.onclick = () => showConfirmation(form.hidden);
      cancel.onclick = () => showConfirmation(false);
      form.onkeydown = (event) => {
        if (event.key === "Escape" && !cancel.disabled) {
          event.preventDefault();
          showConfirmation(false);
        }
      };
      form.onsubmit = async (event) => {
        event.preventDefault();
        if (confirm.disabled) return;
        const focused = form.contains(document.activeElement) ? document.activeElement : null;
        confirm.disabled = true;
        cancel.disabled = true;
        remove.disabled = true;
        try {
          await api(url, { method: "DELETE" });
          toast(I18N.ui("account_removed"));
          await refreshAccounts(focused);
        } catch (err) {
          toast(I18N.error(err));
        } finally {
          confirm.disabled = false;
          cancel.disabled = false;
          remove.disabled = false;
          if (focused?.isConnected && document.activeElement === document.body) focused.focus();
        }
      };
      if (sync) {
        sync.onclick = async () => {
          const restoreFocus = document.activeElement === sync;
          sync.disabled = true;
          remove.disabled = true;
          sync.textContent = I18N.ui("syncing");
          try {
            const result = await api(`${url}/sync`, { method: "POST" });
            const message = card.dataset.provider === "postiz" ? "postiz_synced" : "synced_channel_count";
            toast(I18N.ui(message, { count: result.channels.length }));
            await refreshAccounts(restoreFocus ? sync : null);
          } catch (err) {
            toast(I18N.error(err));
          } finally {
            sync.disabled = false;
            remove.disabled = false;
            sync.textContent = I18N.ui("sync");
            if (restoreFocus && sync.isConnected && document.activeElement === document.body) sync.focus();
          }
        };
      }
    }
  }

  renderConnections(accounts);

  if (window.__cutsoSocialOAuthListener) {
    window.removeEventListener("message", window.__cutsoSocialOAuthListener);
    window.__cutsoSocialOAuthListener = null;
  }
  const onOAuthMessage = (event) => {
    if (!view.isConnected) {
      window.removeEventListener("message", onOAuthMessage);
      if (window.__cutsoSocialOAuthListener === onOAuthMessage) {
        window.__cutsoSocialOAuthListener = null;
      }
      return;
    }
    if (event.origin !== window.location.origin) return;
    const payload = event.data;
    if (!payload || payload.type !== "cutso:social-oauth") return;
    if (payload.ok) {
      toast(I18N.ui("account_connected"));
      void refreshAccounts();
    } else {
      toast(I18N.message(payload.error || "OAuth authorization failed"));
    }
  };
  window.__cutsoSocialOAuthListener = onOAuthMessage;
  window.addEventListener("message", onOAuthMessage);

  for (const [index, row] of networkRows.entries()) {
    const provider = mainProviders[index];
    const connectBtn = $("[data-oauth-connect]", row);
    connectBtn.onclick = async () => {
      if (!provider.oauth_configured) return;
      const popup = window.open("", "cutso_social_oauth", "width=620,height=740");
      if (!popup) {
        toast(I18N.ui("oauth_popup_blocked"));
        return;
      }
      connectBtn.disabled = true;
      try {
        const result = await api(`/accounts/oauth/${encodeURIComponent(provider.id)}/start`, {
          method: "POST",
        });
        if (!popup.closed) {
          popup.location.href = result.url;
          popup.focus();
        }
      } catch (err) {
        if (!popup.closed) popup.close();
        toast(I18N.error(err));
      } finally {
        if (connectBtn.isConnected) connectBtn.disabled = !provider.oauth_configured;
      }
    };
  }

  for (const [index, entry] of $$(".account-external-provider", view).entries()) {
    const connect = $("[data-connect]", entry);
    const form = $("form", entry);
    connect.onclick = () => {
      connect.setAttribute("aria-expanded", "true");
      connect.hidden = true;
      form.hidden = false;
      $("input", form).focus();
    };
    bindProviderForm(form, externalProviders[index], () => {
      form.hidden = true;
      connect.hidden = false;
      connect.setAttribute("aria-expanded", "false");
      connect.focus();
    }, refreshAccounts);
  }
}
