import { api, toast } from "../core/api.js";
import { $, esc, fmt, I18N, toLocalDateKey } from "../core/format.js";
import { SHORT_NAMES } from "../core/icons.js";
import { openBackdropModal } from "./modal.js";

// Shared Postso channel picker and unified Schedule Post modal for Clips and Schedule views.
export function renderPostsoChannelPicker(hostEl, acc) {
  if (!hostEl) return;
  const channels = acc?.provider === "postiz" && Array.isArray(acc.channels) ? acc.channels : [];
  if (!channels.length) {
    hostEl.innerHTML = "";
    hostEl.hidden = true;
    return;
  }
  hostEl.hidden = false;
  hostEl.innerHTML = `
    <div class="row picker-header-row">
      <label class="field-label field-label-flush">${I18N.ui("postso_channels_count", { count: channels.length })}</label>
      <div class="row row-gap-sm">
        <button type="button" class="btn ghost sm btn-xs" data-ch-all>${I18N.ui("all")}</button>
        <button type="button" class="btn ghost sm btn-xs" data-ch-none>${I18N.ui("clear")}</button>
      </div>
    </div>
    <div class="postso-ch-list">
      ${channels
        .map(
          (ch) => `
        <label class="postso-ch-opt">
          <input type="checkbox" value="${esc(ch.id)}" checked>
          <span><strong>${esc(SHORT_NAMES[ch.identifier] || ch.identifier)}</strong> <span aria-hidden="true">·</span> <span class="mut">${esc(ch.name)}</span></span>
        </label>`
        )
        .join("")}
    </div>
  `;
  const allBoxes = () => [...hostEl.querySelectorAll('input[type="checkbox"]')];
  $("[data-ch-all]", hostEl).onclick = () => allBoxes().forEach((b) => (b.checked = true));
  $("[data-ch-none]", hostEl).onclick = () => allBoxes().forEach((b) => (b.checked = false));
}

export function getSelectedChannelIds(hostEl, acc) {
  if (!hostEl || acc?.provider !== "postiz" || !acc?.channels?.length) return undefined;
  return [...hostEl.querySelectorAll('input[type="checkbox"]:checked')].map((b) => b.value);
}

export async function openScheduleModal({
  renderId = "",
  clip = null,
  defaultDateKey = "",
  fromAgenda = false,
  onScheduled = null,
} = {}) {
  const [accs, renders] = await Promise.all([
    api("/accounts"),
    fromAgenda ? api("/renders") : Promise.resolve(null),
  ]);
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
                a.provider === "postiz" && a.channels?.length
                  ? I18N.ui("channel_count", { count: a.channels.length })
                  : SHORT_NAMES[a.provider] || a.provider
              )})</option>`
          )
          .join("")}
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
    const acc = accs.find((a) => a.id === accSelect.value);
    renderPostsoChannelPicker(channelsHost, acc);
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
      const acc = accs.find((a) => a.id === accSelect.value);
      const channel_ids = getSelectedChannelIds(channelsHost, acc);
      await api("/posts", {
        method: "POST",
        body: {
          render_id: renderSelect ? renderSelect.value : renderId,
          account_id: accSelect.value,
          title: titleInput.value,
          description: descInput.value,
          scheduled_at: when,
          ...(channel_ids ? { channel_ids } : {}),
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
