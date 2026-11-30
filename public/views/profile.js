import { api, setToken, toast } from "../core/api.js";
import { $, esc, I18N } from "../core/format.js";
import { state } from "../core/state.js";
import { accountRoleBadge } from "../core/status.js";
import { finishSignOut, renderShell, signOut } from "../components/shell.js";
import { renderLoadingSkeleton } from "../components/states.js";

// User profile view: personal info, language switcher, credentials, and account deletion.
export async function viewProfile() {
  const app = $("#app");
  renderShell("profile", I18N.ui("profile"));
  if (!app.querySelector(".profile-layout")) {
    app.innerHTML = renderLoadingSkeleton("profile");
  }

  const profile = await api("/profile");
  if (location.hash !== "#/profile") return;

  app.innerHTML = `
    <div class="profile-layout">
      <h2 class="section-kicker">${I18N.ui("profile_section_overview")}</h2>
      <header class="card profile-summary">
        <div class="profile-identity">
          <div class="profile-avatar" id="profileAvatar" aria-hidden="true" data-no-i18n></div>
          <div class="profile-identity-text">
            <div class="row profile-name-row">
              <h2 id="profileName" data-no-i18n></h2>
              ${accountRoleBadge(profile.role, false)}
            </div>
            <div class="mut" id="profileAddress" data-no-i18n></div>
          </div>
        </div>
        <dl class="profile-facts">
          <div><dt>${I18N.ui("profile_member_since")}</dt><dd class="mono">${I18N.date(profile.created_at * 1000, { dateStyle: "medium" })}</dd></div>
        </dl>
        <div class="acts profile-summary-actions">
          <a class="btn ghost sm" href="#/settings">${I18N.ui("settings")}</a>
          <button type="button" class="btn ghost sm" id="profileSignOut">${I18N.ui("sign_out")}</button>
        </div>
      </header>

      <h2 class="section-kicker">${I18N.ui("profile_section_account")}</h2>
      <div class="cols">
        <section class="card profile-panel">
          <h3>${I18N.ui("profile_personal_details")}</h3>
          <form class="profile-form" id="profileNameForm">
            <div>
              <label class="field-label" for="profileDisplayName">${I18N.ui("profile_display_name")}</label>
              <input class="field" id="profileDisplayName" name="display_name" autocomplete="name" maxlength="80" value="${esc(profile.display_name)}">
            </div>
            <div class="row">
              <button class="btn sm" type="submit">${I18N.ui("save")}</button>
              <span class="profile-feedback" role="status"></span>
            </div>
          </form>
          <div class="profile-preferences">
            <label class="field-label" for="profileLanguage">${I18N.ui("profile_interface_language")}</label>
            <select class="field" id="profileLanguage">
              ${I18N.LIST.map(
                ({ code, name }) => `<option value="${code}" ${code === I18N.lang() ? "selected" : ""}>${esc(name)}</option>`
              ).join("")}
            </select>
          </div>
        </section>

        <section class="card profile-panel">
          <h3>${I18N.ui("profile_security")}</h3>
          <form class="profile-form" id="profileEmailForm">
            <h4>${I18N.ui("profile_change_email")}</h4>
            <div class="profile-fields">
              <div>
                <label class="field-label" for="profileEmail">${I18N.ui("email")}</label>
                <input class="field" id="profileEmail" name="email" type="email" autocomplete="email" maxlength="254" value="${esc(profile.email)}" required>
              </div>
              <div>
                <label class="field-label" for="profileEmailPassword">${I18N.ui("profile_current_password")}</label>
                <input class="field" id="profileEmailPassword" name="current_password" type="password" autocomplete="current-password" required>
              </div>
            </div>
            <div class="row">
              <button class="btn sm" type="submit">${I18N.ui("profile_update_email")}</button>
              <span class="profile-feedback" role="status"></span>
            </div>
          </form>

          <form class="profile-form" id="profilePasswordForm">
            <h4>${I18N.ui("profile_change_password")}</h4>
            <p class="mut">${I18N.ui("profile_credential_sessions_note")}</p>
            <div class="profile-fields">
              <div>
                <label class="field-label" for="profileCurrentPassword">${I18N.ui("profile_current_password")}</label>
                <input class="field" id="profileCurrentPassword" name="current_password" type="password" autocomplete="current-password" required>
              </div>
              <div>
                <label class="field-label" for="profileNewPassword">${I18N.ui("profile_new_password")}</label>
                <input class="field" id="profileNewPassword" name="new_password" type="password" autocomplete="new-password" minlength="8" maxlength="256" required>
              </div>
              <div>
                <label class="field-label" for="profileConfirmPassword">${I18N.ui("profile_confirm_password")}</label>
                <input class="field" id="profileConfirmPassword" name="confirm_password" type="password" autocomplete="new-password" required>
              </div>
            </div>
            <div class="row">
              <button class="btn sm" type="submit">${I18N.ui("profile_update_password")}</button>
              <span class="profile-feedback" role="status"></span>
            </div>
          </form>
        </section>
      </div>

      <h2 class="section-kicker">${I18N.ui("profile_section_danger")}</h2>
      <section class="card profile-danger">
        <div>
          <h3>${I18N.ui("profile_delete_account")}</h3>
          <p class="card-desc">${I18N.ui("profile_delete_description")}</p>
        </div>
        <button type="button" class="btn danger sm" id="profileOpenDelete">${I18N.ui("profile_delete_account")}</button>
      </section>
    </div>
    <dialog class="result-dialog profile-delete-dialog" id="profileDeleteDialog" aria-labelledby="profileDeleteHeading">
      <h2 id="profileDeleteHeading">${I18N.ui("profile_delete_account")}</h2>
      <p class="mut">${I18N.ui("profile_delete_confirmation")}</p>
      <form id="profileDeleteForm">
        <label class="field-label" for="profileDeletePassword">${I18N.ui("profile_current_password")}</label>
        <input class="field" id="profileDeletePassword" name="current_password" type="password" autocomplete="current-password" required>
        <div class="err" id="profileDeleteError" role="alert" hidden></div>
        <div class="row profile-delete-actions">
          <button type="button" class="btn ghost sm" id="profileCancelDelete">${I18N.ui("cancel")}</button>
          <button type="submit" class="btn danger sm" id="profileConfirmDelete">${I18N.ui("profile_delete_account")}</button>
        </div>
      </form>
    </dialog>
  `;

  function syncIdentity() {
    const name = profile.display_name || profile.email.split("@")[0];
    const initials = name
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => Array.from(part)[0])
      .join("");
    $("#profileAvatar").textContent = initials || "?";
    $("#profileName").textContent = name;
    $("#profileAddress").textContent = profile.email;
  }

  syncIdentity();
  $("#profileSignOut").onclick = signOut;

  const deleteDialog = $("#profileDeleteDialog");
  const deleteForm = $("#profileDeleteForm");
  const deleteButton = $("#profileConfirmDelete");
  const cancelDelete = $("#profileCancelDelete");
  const deleteError = $("#profileDeleteError");

  $("#profileOpenDelete").onclick = () => deleteDialog.showModal();
  cancelDelete.onclick = () => deleteDialog.close();
  deleteDialog.oncancel = (event) => {
    if (deleteButton.disabled) event.preventDefault();
  };
  deleteDialog.onclose = () => {
    deleteForm.reset();
    deleteError.hidden = true;
    deleteError.textContent = "";
  };
  deleteForm.onsubmit = async (event) => {
    event.preventDefault();
    if (deleteButton.disabled) return;
    deleteButton.disabled = cancelDelete.disabled = true;
    deleteError.hidden = true;
    try {
      await api("/profile", {
        method: "DELETE",
        body: { current_password: deleteForm.elements.current_password.value },
      });
      deleteDialog.close();
      finishSignOut();
      toast(I18N.ui("profile_deleted"));
    } catch (error) {
      deleteError.textContent = I18N.error(error);
      deleteError.hidden = false;
    } finally {
      deleteButton.disabled = cancelDelete.disabled = false;
    }
  };

  const language = $("#profileLanguage");
  language.onchange = () => I18N.setLang(language.value);
  I18N.onChange(language, () => {
    language.value = I18N.lang();
  });

  const sidebar = $("#sidebar");
  const forms = [...app.querySelectorAll("form.profile-form")];
  for (const form of forms) {
    form.onsubmit = async (event) => {
      event.preventDefault();
      const fields = Object.fromEntries(new FormData(form));
      const { confirm_password, ...body } = fields;
      const feedback = $(".profile-feedback", form);
      feedback.classList.remove("err");
      feedback.textContent = "";
      if (confirm_password !== undefined && body.new_password !== confirm_password) {
        feedback.classList.add("err");
        feedback.textContent = I18N.ui("profile_password_mismatch");
        form.elements.confirm_password.focus();
        return;
      }

      for (const item of forms) $('button[type="submit"]', item).disabled = true;
      try {
        const { token, ...updated } = await api("/profile", { method: "PATCH", body });
        if (state.me?.id !== updated.id) return;
        if (token) setToken(token);
        state.me.email = updated.email;
        state.me.display_name = updated.display_name;
        if (location.hash !== "#/profile" || !form.isConnected) return;
        Object.assign(profile, updated);
        const sidebarName = $(".sidebar-name", sidebar);
        if (sidebarName) {
          sidebarName.title = sidebarName.textContent = profile.display_name || profile.email.split("@")[0];
        }
        syncIdentity();
        if (form.elements.display_name) form.elements.display_name.defaultValue = profile.display_name;
        if (form.elements.email) form.elements.email.defaultValue = profile.email;
        form.reset();
        feedback.textContent = I18N.ui("profile_saved");
      } catch (error) {
        feedback.classList.add("err");
        feedback.textContent = I18N.error(error);
      } finally {
        for (const item of forms) $('button[type="submit"]', item).disabled = false;
      }
    };
  }
}
