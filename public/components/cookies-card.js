import { api, refreshConfig, toast } from "../core/api.js";
import { $, esc, I18N } from "../core/format.js";

export function renderCookiesCardHtml({ scope, cookies, idPrefix }) {
  const admin = scope === "admin";
  const title = admin ? I18N.ui("global_cookies_title") : "Cookies";
  const description = I18N.ui(admin ? "global_cookies_description" : "personal_cookies_description");
  return `<div class="compact-card">
    <div class="cookie-row">
      <div>
        <h2 class="card-heading-sm">${esc(title)}</h2>
        <div class="mut card-sub-sm">${esc(description)}</div>
        ${admin && cookies?.source === "env" ? `<div class="mut card-sub-sm">${I18N.ui("server_cookies")} (.env)</div>` : ""}
      </div>
      <button type="button" class="btn ghost sm" id="${idPrefix}EditBtn" aria-haspopup="dialog">${I18N.ui("edit")}</button>
    </div>
    <dialog class="ai-config-dialog" id="${idPrefix}Dialog" aria-labelledby="${idPrefix}Title">
      <h2 id="${idPrefix}Title">${esc(title)}</h2>
      <div class="cookie-editor-box" data-cookie-list></div>
      <form class="cookie-editor-box" data-cookie-form hidden>
        <label>${I18N.ui("cookie_entry_name")}<input class="field" name="name" required maxlength="100"></label>
        <label>${I18N.ui("paste_or_load_cookies_txt_content")}<textarea class="field mono" name="cookies" required rows="3"></textarea></label>
        <input type="file" name="file" accept=".txt" aria-label="${I18N.ui("upload_txt")}">
        <div class="settings-actions">
          <button class="btn ghost sm" type="button" data-cookie-cancel>${I18N.ui("cancel")}</button>
          <button class="btn sm" type="submit">${I18N.ui("save")}</button>
        </div>
      </form>
      <div class="settings-actions">
        <button class="btn ghost sm" type="button" data-cookie-close>${I18N.ui("close")}</button>
        <button class="btn sm" type="button" data-cookie-add>${I18N.ui("add_cookie_entry")}</button>
      </div>
    </dialog>
  </div>`;
}

export function wireCookiesCard({ root, idPrefix, endpoint, onUpdated }) {
  const dialog = $(`#${idPrefix}Dialog`, root);
  const form = dialog.querySelector("form");
  const list = dialog.querySelector("[data-cookie-list]");
  const add = dialog.querySelector("[data-cookie-add]");
  const url = endpoint + "/entries";
  let busy = false;
  let changed = false;

  function showForm(open) {
    form.reset();
    form.hidden = !open;
    add.hidden = open;
    if (open) form.elements.name.focus();
  }

  function renderEntries(entries) {
    list.innerHTML = entries.length ? entries.map(entry => `
      <div class="cookie-row"><span>${esc(entry.name)}</span>
        <button type="button" class="btn danger sm" data-remove="${esc(entry.id)}" aria-label="${esc(I18N.ui("remove") + " " + entry.name)}">${I18N.ui("remove")}</button>
      </div>`).join("") : `<div class="mut">${I18N.ui("no_cookie_entries")}</div>`;
  }

  async function update(path, request) {
    if (busy) return;
    busy = true;
    dialog.setAttribute("aria-busy", "true");
    try {
      const { entries } = await api(path, request);
      renderEntries(entries);
      showForm(false);
      if (request) {
        changed = true;
        await refreshConfig();
      }
    } catch (error) {
      toast(I18N.error(error));
    } finally {
      busy = false;
      dialog.removeAttribute("aria-busy");
    }
  }

  $(`#${idPrefix}EditBtn`, root).onclick = () => {
    dialog.showModal();
    void update(url);
  };
  add.onclick = () => { if (!busy) showForm(true); };
  dialog.querySelector("[data-cookie-close]").onclick = () => { if (!busy) dialog.close(); };
  dialog.querySelector("[data-cookie-cancel]").onclick = () => { if (!busy) showForm(false); };
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => {
    showForm(false);
    if (changed) onUpdated?.();
    changed = false;
  };
  form.elements.file.onchange = async () => {
    const file = form.elements.file.files[0];
    if (!file) return;
    try {
      const raw = await file.text();
      if (form.elements.file.files[0] === file) form.elements.cookies.value = raw;
    } catch (error) {
      toast(I18N.error(error));
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    void update(url, { method: "POST", body: { name: form.elements.name.value, cookies: form.elements.cookies.value } });
  };
  list.onclick = event => {
    const button = event.target.closest("button[data-remove]");
    if (button) void update(url + "/" + encodeURIComponent(button.dataset.remove), { method: "DELETE" });
  };
}
