import { api, refreshConfig, toast } from "../core/api.js";
import { $, esc, fmtDate, I18N } from "../core/format.js";

// Shared YouTube cookies card and editor handlers for both user Settings and Admin views.
export function renderCookiesCardHtml({
  scope = "user",
  cookies,
  editorOpen,
  idPrefix = "cookie",
}) {
  const isAdminScope = scope === "admin";
  const showBox = !cookies.configured || editorOpen;
  const titleKey = isAdminScope ? "global_youtube_cookies" : "youtube_access";

  let summaryHtml;
  if (!cookies.configured) {
    summaryHtml = `<span class="status-text warn">${I18N.ui("not_configured")}</span> ${I18N.ui(
      isAdminScope
        ? "set_a_global_cookies_txt_for_all_users"
        : "paste_below_or_upload_cookies_txt_fallback_if_the_server"
    )}`;
  } else if (cookies.source === "pot") {
    summaryHtml = `<span class="status-text ok">${I18N.ui("active")}</span> <span aria-hidden="true">·</span> <strong>${I18N.ui("automatic_server_po_token")}</strong> <span class="mut">${I18N.ui("personal_cookies_optional_as_fallback")}</span>`;
  } else if (cookies.source === "pot+web") {
    summaryHtml = `<span class="status-text ok">${I18N.ui("active")}</span> <span aria-hidden="true">·</span> <strong>${I18N.ui("automatic_po_token_personal_fallback")}</strong> <span aria-hidden="true">·</span> ${I18N.ui("youtube_cookie_summary", { count: cookies.cookie_count, domains: (cookies.domains || []).join(", ") })}${cookies.updated_at ? ` <span aria-hidden="true">·</span> ${fmtDate(cookies.updated_at)}` : ""}`;
  } else if (cookies.source === "server") {
    summaryHtml = `<span class="status-text ok">${I18N.ui("active")}</span> <span aria-hidden="true">·</span> <strong>${I18N.ui("default_server_cookies")}</strong> <span class="mut">${I18N.ui("personal_cookies_optional_as_fallback")}</span>`;
  } else if (cookies.source === "env") {
    summaryHtml = `<span class="status-text ok">${I18N.ui("active")}</span> <span aria-hidden="true">·</span> <strong>${I18N.ui("server_cookies")}</strong> <span aria-hidden="true">·</span> <span class="mono">.env</span>`;
  } else {
    summaryHtml = `<span class="status-text ok">${I18N.ui("active")}</span> <span aria-hidden="true">·</span> ${I18N.ui("youtube_cookie_summary", { count: cookies.cookie_count, domains: (cookies.domains || []).join(", ") })}${cookies.updated_at ? ` <span aria-hidden="true">·</span> ${fmtDate(cookies.updated_at)}` : ""}`;
  }

  const canDelete = isAdminScope ? cookies.source === "admin" : Boolean(cookies.user_configured);
  const editLabel = isAdminScope
    ? (cookies.source === "env" ? I18N.ui("override_in_panel") : I18N.ui("change"))
    : (cookies.source === "pot" || cookies.source === "server" || cookies.source === "env"
        ? I18N.ui("use_my_cookies_fallback")
        : I18N.ui("change"));

  const noteHtml = isAdminScope
    ? `<div class="mut card-note-sm">${I18N.ui("used_automatically_by_all_users_as_the_server_default_personal")}</div>`
    : cookies.pot_active
      ? `<div class="mut card-note-sm">${I18N.ui("the_server_already_generates_po_tokens_automatically_only_add_your")}</div>`
      : "";

  return `
    <div class="compact-card">
      <div class="cookie-row">
        <div>
          <div class="card-heading-sm">${I18N.ui(titleKey)}</div>
          <div class="mut card-sub-sm">${summaryHtml}</div>
        </div>
        <div class="row row-gap-sm">
          ${cookies.configured && !editorOpen ? `<button class="btn ghost sm" type="button" id="${idPrefix}EditBtn">${editLabel}</button>` : ""}
          ${canDelete ? `<button class="btn danger sm" type="button" id="${idPrefix}DelBtn">${I18N.ui("remove")}</button>` : ""}
        </div>
      </div>
      ${
        showBox
          ? `<div class="cookie-editor-box">
               ${noteHtml}
               <textarea class="field mono" id="${idPrefix}Text" rows="2" placeholder="${I18N.ui("paste_cookies_txt_or_cookie_header_here_auto_saves_on")}"></textarea>
               <div class="row row-gap-sm row-mt-sm">
                 <button class="btn sm" type="button" id="${idPrefix}SaveBtn">${I18N.ui(isAdminScope ? "save_global_cookies" : "save_cookies")}</button>
                 <label class="btn ghost sm upload-label-btn">
                   ${I18N.ui("upload_txt")}
                   <input type="file" id="${idPrefix}File" accept=".txt" hidden>
                 </label>
                 ${cookies.configured ? `<button class="btn ghost sm" type="button" id="${idPrefix}CancelBtn">${I18N.ui("cancel")}</button>` : ""}
               </div>
             </div>`
          : ""
      }
    </div>
  `;
}

export function wireCookiesCard({
  root = document,
  endpoint,
  idPrefix = "cookie",
  isOpen,
  setOpen,
  saveSuccessKey,
  removeSuccessKey,
  onReload,
}) {
  async function saveCookiesRaw(raw) {
    const clean = String(raw || "").trim();
    if (!clean) {
      toast(I18N.ui("paste_or_load_cookies_txt_content"));
      return;
    }
    try {
      await api(endpoint, { method: "PUT", body: { cookies: clean } });
      setOpen(false);
      await refreshConfig();
      toast(I18N.ui(saveSuccessKey));
      await onReload(false);
    } catch (e) {
      toast(I18N.error(e));
    }
  }

  const editBtn = $(`#${idPrefix}EditBtn`, root);
  if (editBtn) {
    editBtn.onclick = () => {
      setOpen(true);
      onReload(true);
    };
  }

  const cancelBtn = $(`#${idPrefix}CancelBtn`, root);
  if (cancelBtn) {
    cancelBtn.onclick = () => {
      setOpen(false);
      onReload(true);
    };
  }

  const fileInput = $(`#${idPrefix}File`, root);
  if (fileInput) {
    fileInput.onchange = async (event) => {
      const file = event.target.files[0];
      if (!file) return;
      await saveCookiesRaw(await file.text());
    };
  }

  const textInput = $(`#${idPrefix}Text`, root);
  if (textInput) {
    textInput.onpaste = () => {
      setTimeout(() => {
        const val = textInput.value?.trim();
        if (val && val.length >= 12) {
          void saveCookiesRaw(val);
        }
      }, 30);
    };
  }

  const saveBtn = $(`#${idPrefix}SaveBtn`, root);
  if (saveBtn && textInput) {
    saveBtn.onclick = () => saveCookiesRaw(textInput.value);
  }

  const delBtn = $(`#${idPrefix}DelBtn`, root);
  if (delBtn) {
    delBtn.onclick = async () => {
      delBtn.disabled = true;
      try {
        await api(endpoint, { method: "DELETE" });
        setOpen(false);
        await refreshConfig();
        toast(I18N.ui(removeSuccessKey));
        await onReload(false);
      } catch (e) {
        toast(I18N.error(e));
        delBtn.disabled = false;
      }
    };
  }
}
