import { api, toast } from "../core/api.js";
import { $, esc, I18N } from "../core/format.js";
import { getProviderCopy, ICONS, PLATFORM_ICONS, SHORT_NAMES } from "../core/icons.js";
import { openBackdropModal, openConfirmDialog } from "../components/modal.js";
import { renderShell } from "../components/shell.js";
import { renderLoadingSkeleton } from "../components/states.js";

// Social network and publishing provider accounts configuration.
export async function viewAccounts() {
  const app = $("#app");
  renderShell("accounts", I18N.ui("connected_accounts"));
  if (!app.querySelector(".networks-grid")) {
    app.innerHTML = renderLoadingSkeleton("accounts");
  }

  const [provs, accs] = await Promise.all([api("/providers"), api("/accounts")]);
  if (location.hash !== "#/accounts") return;

  const mainOrder = ["youtube", "tiktok", "instagram", "facebook"];
  const mainProvs = mainOrder.map((id) => provs.find((p) => p.id === id)).filter(Boolean);
  const extProvs = provs.filter((p) => p.kind === "external");
  const postsoChannels = accs
    .filter((a) => a.provider === "postiz")
    .flatMap((a) => a.channels || []);

  function openProviderConnect(p) {
    const isPostiz = p.id === "postiz";
    const copy = getProviderCopy(p.id);
    const { backdrop, close } = openBackdropModal({
      ariaLabelledBy: "providerConnectHeading",
      focusSelector: "#lb",
      html: `
        <div class="row modal-header-row">
          ${PLATFORM_ICONS[p.id] ? `<span>${PLATFORM_ICONS[p.id]}</span>` : ""}
          <h2 id="providerConnectHeading" class="heading-flush">${esc(copy?.name ?? p.name)}</h2>
        </div>
        <div class="mut modal-sub-note">${esc(copy?.notes ?? p.notes)}</div>
        <label class="field-label" for="lb">${I18N.ui("account_name")}</label>
        <input class="field" id="lb" value="${esc(isPostiz ? "Postso" : SHORT_NAMES[p.id] || p.name)}">
        ${p.fields
          .map(
            (f) => `<label class="field-label">${esc(copy?.fields[f.key]?.label ?? f.label)}</label>
          <input class="field ${f.secret ? "secret-input" : ""}" data-k="${f.key}" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" placeholder="${esc(copy?.fields[f.key]?.help ?? f.help ?? "")}">`
          )
          .join("")}
        ${
          p.id === "webhook"
            ? `<label class="field-label" for="nw">${I18N.ui("network")}</label>
             <select class="field" id="nw">${p.networks
               .map((n) => `<option value="${esc(n)}">${esc(SHORT_NAMES[n] || (n === "qualquer" ? I18N.ui("provider_network_any") : n))}</option>`)
               .join("")}</select>`
            : ""
        }
        <div class="err" id="er" role="alert"></div>
        <div class="row modal-actions-row">
          <button type="button" class="btn" id="ok">${isPostiz ? I18N.ui("connect_sync") : I18N.ui("save")}</button>
          <button type="button" class="btn ghost" id="x">${I18N.ui("cancel")}</button>
        </div>
      `,
    });

    $("#x", backdrop).onclick = () => close(false);
    $("#ok", backdrop).onclick = async () => {
      const btn = $("#ok", backdrop);
      const credentials = Object.fromEntries(
        [...backdrop.querySelectorAll("[data-k]")].map((i) => [i.dataset.k, i.value.trim()])
      );
      btn.disabled = true;
      if (isPostiz) btn.textContent = I18N.ui("syncing");
      $("#er", backdrop).textContent = "";
      try {
        const res = await api("/accounts", {
          method: "POST",
          body: {
            provider: p.id,
            network: $("#nw", backdrop)?.value || (isPostiz ? "all" : p.networks[0]),
            label: $("#lb", backdrop).value,
            credentials,
          },
        });
        close(true);
        toast(
          isPostiz && res.channels?.length
            ? I18N.ui("postso_connected", { count: res.channels.length })
            : I18N.ui("account_connected")
        );
        void viewAccounts();
      } catch (e) {
        $("#er", backdrop).textContent = I18N.error(e);
        btn.disabled = false;
        btn.textContent = isPostiz ? I18N.ui("connect_sync") : I18N.ui("save");
      }
    };
  }

  function openProviderInfo(p) {
    const copy = getProviderCopy(p.id);
    const { backdrop, close } = openBackdropModal({
      ariaLabelledBy: "providerInfoHeading",
      focusSelector: "#connFromInfo",
      html: `
        <div class="row modal-header-row">
          ${PLATFORM_ICONS[p.id] ? `<span>${PLATFORM_ICONS[p.id]}</span>` : ""}
          <h2 id="providerInfoHeading" class="heading-flush">${esc(copy?.name ?? p.name)}</h2>
        </div>
        <p class="mut modal-sub-note">${esc(copy?.notes ?? p.notes)}</p>
        <div class="mut modal-fields-note">
          ${I18N.ui("provider_required_fields", {
            fields: p.fields.map((f) => copy?.fields[f.key]?.label ?? f.label).join(", "),
          })}
        </div>
        <div class="row">
          <button type="button" class="btn" id="connFromInfo">${I18N.ui("connect")}</button>
          <button type="button" class="btn ghost" id="closeInfo">${I18N.ui("close")}</button>
        </div>
      `,
    });
    $("#closeInfo", backdrop).onclick = () => close(false);
    $("#connFromInfo", backdrop).onclick = () => {
      close(true);
      openProviderConnect(p);
    };
  }

  app.innerHTML = `
    <div class="networks-head">
      <h2>${accs.length ? I18N.ui("connected_accounts_count", { count: accs.length }) : I18N.ui("no_accounts_connected")}</h2>
      <div class="mut">${
        accs.length
          ? I18N.ui("click_a_network_below_to_add_another_account_or_manage")
          : I18N.ui("choose_a_network_below_to_connect_your_first_one")
      }</div>
    </div>

    ${
      accs.length
        ? `<div class="card connected-accounts-card">
            ${accs
              .map((a) => {
                const isPostso = a.provider === "postiz" && Array.isArray(a.channels) && a.channels.length > 0;
                return `
              <div class="list-item list-item-top">
                <div class="grow">
                  <div class="row row-gap-md">
                    <strong>${esc(a.label)}</strong>
                    <span class="mut">${
                      isPostso
                        ? I18N.ui("synced_channel_count", { count: a.channels.length })
                        : `${esc(SHORT_NAMES[a.provider] || a.provider)}${a.network && a.network !== a.provider ? ` · ${esc(a.network)}` : ""}`
                    }</span>
                  </div>
                  ${
                    isPostso
                      ? `<div class="mut postso-channels-summary">${a.channels
                          .map((ch) => `${esc(SHORT_NAMES[ch.identifier] || ch.identifier)} (${esc(ch.name)})`)
                          .join(" · ")}</div>`
                      : ""
                  }
                </div>
                <div class="row row-gap-sm">
                  ${a.provider === "postiz" ? `<button type="button" class="btn ghost sm" data-sync="${a.id}">${I18N.ui("sync")}</button>` : ""}
                  <button type="button" class="btn danger sm" data-del="${a.id}" data-label="${esc(a.label)}">${I18N.ui("remove")}</button>
                </div>
              </div>`;
              })
              .join("")}
          </div>`
        : ""
    }

    <div class="networks-grid">
      ${mainProvs
        .map((p) => {
          const directCount = accs.filter((a) => a.provider === p.id).length;
          const postsoCount = postsoChannels.filter((c) => c.identifier === p.id).length;
          const totalCount = directCount + postsoCount;
          const subText =
            directCount > 0 && postsoCount > 0
              ? I18N.ui("account_count", { count: totalCount })
              : directCount === 1
                ? I18N.ui("connected_account")
                : directCount > 1
                  ? I18N.ui("account_count", { count: directCount })
                  : postsoCount > 0
                    ? I18N.ui("account_count_postso", { count: postsoCount })
                    : I18N.ui("of_1_account");
          return `
          <div class="network-card ${totalCount ? "connected" : ""}" data-add="${p.id}" role="button" tabindex="0">
            <button type="button" class="net-info-btn" data-info="${p.id}" aria-label="${I18N.ui("information")}" title="${I18N.ui("api_requirements")}">${ICONS.info}</button>
            <div class="net-icon">${PLATFORM_ICONS[p.id] || ""}</div>
            <div class="net-name">${esc(SHORT_NAMES[p.id] || p.name)}</div>
            <div class="net-sub ${totalCount ? "ok" : ""}">${esc(subText)}</div>
          </div>`;
        })
        .join("")}
    </div>

    <div class="ext-section">
      <div class="mut ext-section-heading">${I18N.ui("external_publishing_optional")}</div>
      <div class="ext-grid">
        ${extProvs
          .map((p) => {
            const copy = getProviderCopy(p.id);
            return `
          <div class="ext-card">
            <div class="grow">
              <div class="ext-card-title">${esc(copy?.name ?? p.name)}</div>
              <div class="mut ext-card-desc">${esc(copy?.notes ?? p.notes)}</div>
            </div>
            <button type="button" class="btn ghost sm" data-add="${p.id}">${I18N.ui("connect")}</button>
          </div>`;
          })
          .join("")}
      </div>
    </div>
  `;

  app.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const label = b.dataset.label || "";
      const ok = await openConfirmDialog({
        title: I18N.ui("remove"),
        message: I18N.ui("remove_account_confirm", { label }),
        confirmLabel: I18N.ui("remove"),
      });
      if (!ok) return;
      b.disabled = true;
      try {
        await api("/accounts/" + b.dataset.del, { method: "DELETE" });
        toast(I18N.ui("account_removed"));
        void viewAccounts();
      } catch (err) {
        toast(I18N.error(err));
        b.disabled = false;
      }
    };
  });

  app.querySelectorAll("[data-sync]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      b.disabled = true;
      try {
        const res = await api(`/accounts/${b.dataset.sync}/sync`, { method: "POST" });
        toast(I18N.ui("postso_synced", { count: res.channels?.length || 0 }));
        void viewAccounts();
      } catch (err) {
        toast(I18N.error(err));
        b.disabled = false;
      }
    };
  });

  app.querySelectorAll("[data-info]").forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const p = provs.find((x) => x.id === b.dataset.info);
      if (p) openProviderInfo(p);
    };
  });

  app.querySelectorAll("[data-add]").forEach((el) => {
    const trigger = () => {
      const p = provs.find((x) => x.id === el.dataset.add);
      if (p) openProviderConnect(p);
    };
    el.onclick = trigger;
    if (el.getAttribute("role") === "button") {
      el.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          trigger();
        }
      };
    }
  });
}
