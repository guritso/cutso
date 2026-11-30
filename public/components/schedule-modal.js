import { api, toast } from "../core/api.js";
import { $, esc, fmt, I18N, toLocalDateKey } from "../core/format.js";
import { SHORT_NAMES } from "../core/icons.js";
import { openBackdropModal } from "./modal.js";

function renderChannelPicker(hostEl, accounts, showAll) {
  const channels = accounts.flatMap((account) => {
    const entries = account.channels?.length ? account.channels : showAll
      ? [{ id: "", identifier: account.network || account.provider, name: account.label }]
      : [];
    return entries.map((channel) => ({ ...channel, account }));
  });
  if (!channels.length) {
    hostEl.innerHTML = "";
    hostEl.hidden = true;
    return;
  }
  hostEl.hidden = false;
  hostEl.innerHTML = `
    <div class="row picker-header-row">
      <div class="field-label field-label-flush">${I18N.ui("channel_count", { count: channels.length })}</div>
      <div class="row row-gap-sm">
        <button type="button" class="btn ghost sm btn-xs" data-ch-all>${I18N.ui("all")}</button>
        <button type="button" class="btn ghost sm btn-xs" data-ch-none>${I18N.ui("clear")}</button>
      </div>
    </div>
    <div class="schedule-channel-list">
      ${channels
        .map(
          (ch) => `
        <div data-channel>
        <label class="schedule-channel-option">
          <input type="checkbox" value="${esc(ch.id)}" data-account-id="${esc(ch.account.id)}" checked>
          <span><strong>${esc(SHORT_NAMES[ch.identifier] || ch.identifier)}</strong> <span aria-hidden="true">·</span> <span class="mut">${esc(ch.name)}${showAll ? ` · ${esc(SHORT_NAMES[ch.account.provider] || ch.account.provider)}` : ""}</span></span>
        </label>
        </div>`
        )
        .join("")}
    </div>
  `;
  const rows = [...hostEl.querySelectorAll("[data-channel]")];
  const checkAll = (checked) => {
    for (const row of rows) {
      const checkbox = $('input[type="checkbox"]', row);
      checkbox.checked = checked;
    }
  };
  $("[data-ch-all]", hostEl).onclick = () => checkAll(true);
  $("[data-ch-none]", hostEl).onclick = () => checkAll(false);
}

export async function openScheduleModal({
  renderId = "",
  clip = null,
  defaultDateKey = "",
  fromAgenda = false,
  onScheduled = null,
} = {}) {
  const [accounts, renders] = await Promise.all([
    api("/accounts"),
    fromAgenda ? api("/renders") : Promise.resolve(null),
  ]);
  const accs = accounts.filter((account) => account.provider !== "schedule-n-chill" || account.channels?.length);
  if (!accs.length) {
    toast(I18N.ui("connect_an_account_first"));
    location.hash = "#/accounts";
    return;
  }

  let completed = [];
  if (fromAgenda) {
    completed = (renders || []).filter((r) => r.status === "completed");
    if (!completed.length) {
      toast(I18N.ui("render_a_9_16_clip_before_scheduling"));
      location.hash = "#/exports";
      return;
    }
  }

  const defaultDt = fromAgenda
    ? `${defaultDateKey || toLocalDateKey(new Date())}T${String((new Date().getHours() + 1) % 24).padStart(2, "0")}:00`
    : new Date(Date.now() + 3600e3 - new Date().getTimezoneOffset() * 60e3).toISOString().slice(0, 16);

  const initialTitle = fromAgenda ? (completed[0].clip_title || "") : (clip?.title || "");
  const initialDesc = fromAgenda
    ? ""
    : ((clip?.description || "") + (clip?.hashtags ? "\n\n" + clip.hashtags : "")).trim();

  const { backdrop, close } = openBackdropModal({
    ariaLabelledBy: "scheduleModalHeading",
    focusSelector: fromAgenda ? "#schedRenderSelect" : "#schedAccountSelect",
    html: `
      <h2 id="scheduleModalHeading" class="modal-heading">${I18N.ui(fromAgenda ? "new_scheduled_post" : "schedule_post")}</h2>
      ${
        fromAgenda
          ? `<label class="field-label" for="schedRenderSelect">${I18N.ui("rendered_video")}</label>
             <select class="field" id="schedRenderSelect">
               ${completed
                 .map((r) => `<option value="${r.id}">${esc(r.clip_title || I18N.ui("clip"))} (${fmt(r.duration)})</option>`)
                 .join("")}
             </select>`
          : ""
      }
      <label class="field-label" for="schedAccountSelect">${I18N.ui("account")}</label>
      <select class="field" id="schedAccountSelect">
        ${accs
          .map(
            (a) =>
              `<option value="${a.id}">${esc(a.label)} (${esc(
                a.channels?.length
                  ? I18N.ui("channel_count", { count: a.channels.length })
                  : SHORT_NAMES[a.provider] || a.provider
              )})</option>`
          )
          .join("")}
        ${accs.length > 1 ? `<option value="all">${I18N.ui("all_publishing_accounts")}</option>` : ""}
      </select>
      <div id="schedChannels" hidden></div>
      <label class="field-label" for="schedTitleInput">${I18N.ui("title")}</label>
      <input class="field" id="schedTitleInput" value="${esc(initialTitle)}">
      <label class="field-label" for="schedDescInput">${I18N.ui("captions")}</label>
      <textarea class="field" id="schedDescInput" rows="${fromAgenda ? 2 : 3}">${esc(initialDesc)}</textarea>
      <label class="field-label" for="schedWhenInput">${I18N.ui("date_and_time")}</label>
      <input class="field" id="schedWhenInput" type="datetime-local" value="${defaultDt}">
      <div class="err" id="schedErr" role="alert" hidden></div>
      <div class="row modal-actions-row">
        <button type="button" class="btn" id="schedSubmitBtn">${I18N.ui("schedule_post_action")}</button>
        <button type="button" class="btn ghost" id="schedNowBtn">${I18N.ui("publish_now")}</button>
        <button type="button" class="btn ghost" id="schedCancelBtn">${I18N.ui("cancel")}</button>
      </div>
    `,
  });

  const accSelect = $("#schedAccountSelect", backdrop);
  const channelsHost = $("#schedChannels", backdrop);
  const renderSelect = $("#schedRenderSelect", backdrop);
  const titleInput = $("#schedTitleInput", backdrop);
  const descInput = $("#schedDescInput", backdrop);
  const whenInput = $("#schedWhenInput", backdrop);
  const errEl = $("#schedErr", backdrop);
  const submitBtn = $("#schedSubmitBtn", backdrop);
  const nowBtn = $("#schedNowBtn", backdrop);

  const syncPicker = () => {
    const showAll = accSelect.value === "all";
    renderChannelPicker(channelsHost, showAll ? accs : accs.filter((a) => a.id === accSelect.value), showAll);
  };
  accSelect.onchange = syncPicker;
  syncPicker();

  if (renderSelect) {
    renderSelect.onchange = () => {
      const selected = completed.find((r) => r.id === renderSelect.value);
      if (selected) titleInput.value = selected.clip_title || "";
    };
  }

  const send = async (when) => {
    errEl.hidden = true;
    errEl.textContent = "";
    submitBtn.disabled = nowBtn.disabled = true;
    try {
      const selected = new Map();
      for (const checkbox of channelsHost.querySelectorAll('input[type="checkbox"]:checked')) {
        const accountId = checkbox.dataset.accountId;
        if (!selected.has(accountId)) selected.set(accountId, { account_id: accountId, channel_ids: [] });
        const target = selected.get(accountId);
        if (checkbox.value) target.channel_ids.push(checkbox.value);
      }
      if (channelsHost.hidden) selected.set(accSelect.value, { account_id: accSelect.value });
      if (!selected.size) throw new Error("Select at least one connected channel.");
      const targets = [...selected.values()].map(({ account_id, channel_ids }) => ({
        account_id,
        ...(channel_ids?.length ? { channel_ids } : {}),
      }));
      await api("/posts", {
        method: "POST",
        body: {
          render_id: renderSelect ? renderSelect.value : renderId,
          targets,
          title: titleInput.value,
          description: descInput.value,
          scheduled_at: when,
        },
      });
      close(true);
      toast(I18N.ui("post_scheduled"));
      onScheduled?.();
    } catch (e) {
      const msg = I18N.error(e);
      errEl.textContent = msg;
      errEl.hidden = false;
      toast(msg);
      submitBtn.disabled = nowBtn.disabled = false;
    }
  };

  submitBtn.onclick = () => send(new Date(whenInput.value).getTime() / 1000);
  nowBtn.onclick = () => send(null);
  $("#schedCancelBtn", backdrop).onclick = () => close(false);
}
