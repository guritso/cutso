import { api, IN_IFRAME, refreshConfig, setToken, toast } from "../core/api.js";
import { $, esc, I18N } from "../core/format.js";
import { ICONS } from "../core/icons.js";
import { state } from "../core/state.js";
import { renderShell, renderThemeToggleHtml, wireThemeToggles } from "../components/shell.js";

// Authentication and MCP OAuth sign-in screen.
export function getOAuthQueryString() {
  const hash = location.hash || "";
  if (!hash.startsWith("#/oauth")) return null;
  const idx = hash.indexOf("?");
  return idx >= 0 ? hash.slice(idx + 1) : "";
}

export function viewLogin(onSuccessRoute) {
  const app = $("#app");
  renderShell("login", I18N.ui("sign_in"));
  const reg = state.cfg.registration_open !== false;
  const oauthQuery = getOAuthQueryString();
  const oauthParams = oauthQuery ? new URLSearchParams(oauthQuery) : null;
  const oauthClient = oauthParams?.get("client_id") || "";
  let oauthHost = "";
  try {
    const r = oauthParams?.get("redirect_uri");
    if (r) oauthHost = new URL(r).host;
  } catch {}

  app.innerHTML = `
    <div class="auth-wrap">
      <div class="auth-card">
        <div class="auth-card-tools">${renderThemeToggleHtml()}</div>
        <div class="brand-mark brand-mark-auth">
          <span class="brand-icon">${ICONS.scissors}</span>
          <span>Cutso</span>
        </div>
        ${
          oauthParams
            ? `<div class="oauth-notice">
                 <strong>${I18N.ui("mcp_connection_oauth")}</strong> ${I18N.ui("sign_in_to_cutso_to_authorize")} <strong>${esc(oauthClient || I18N.ui("mcp_client"))}</strong>${oauthHost ? ` (${esc(oauthHost)})` : ""}.
               </div>`
            : ""
        }
        <form id="loginForm" autocomplete="on">
          <h1>${reg ? I18N.ui("create_account_or_sign_in") : I18N.ui("sign_in_to_your_workspace")}</h1>
          <p class="mut auth-subtitle">${
            reg
              ? I18N.ui("sign_in_or_register_hint")
              : I18N.ui("sign_in_with_your_registered_email_and_password")
          }</p>
          <label class="field-label" for="em">${I18N.ui("email")}</label>
          <input class="field" id="em" name="email" type="email" autocomplete="username" placeholder="${I18N.ui("sign_in_email_placeholder")}">
          <label class="field-label" for="pw">${I18N.ui("password")}</label>
          <input class="field" id="pw" name="password" type="password" autocomplete="current-password" placeholder="${I18N.ui("minimum_8_characters")}">
          <div class="row auth-actions">
            <button class="btn grow" id="go" type="submit">${I18N.ui("sign_in")}</button>
            ${reg ? `<button class="btn ghost grow" id="reg" type="button">${I18N.ui("create_account")}</button>` : ""}
          </div>
          <div class="err" id="er" role="alert"></div>
        </form>
      </div>
    </div>
  `;
  wireThemeToggles(app);

  const emailEl = $("#em");
  const pwEl = $("#pw");
  const errEl = $("#er");

  const clearValidation = () => {
    emailEl.removeAttribute("aria-invalid");
    pwEl.removeAttribute("aria-invalid");
    errEl.textContent = "";
  };
  emailEl.addEventListener("input", clearValidation);
  pwEl.addEventListener("input", clearValidation);

  const send = async (endpoint) => {
    const email = emailEl.value.trim();
    const password = pwEl.value;
    clearValidation();
    if (!email || !email.includes("@")) {
      emailEl.setAttribute("aria-invalid", "true");
      errEl.textContent = I18N.ui("enter_a_valid_email_address");
      emailEl.focus();
      return;
    }
    if (password.length < 8) {
      pwEl.setAttribute("aria-invalid", "true");
      errEl.textContent = I18N.ui("password_must_be_at_least_8_characters");
      pwEl.focus();
      return;
    }

    const goBtn = $("#go");
    const regBtn = $("#reg");
    const isReg = endpoint === "/auth/register";
    goBtn.disabled = true;
    if (regBtn) regBtn.disabled = true;
    goBtn.textContent = isReg ? I18N.ui("sign_in") : I18N.ui("signing_in");
    if (regBtn) regBtn.textContent = isReg ? I18N.ui("creating_account") : I18N.ui("create_account");

    try {
      const res = await api(endpoint, {
        method: "POST",
        body: { email, password, in_iframe: IN_IFRAME },
      });
      if (res.token) setToken(res.token);
      state.me = res;
      await refreshConfig();
      toast(isReg ? I18N.ui("account_created_successfully") : I18N.ui("signed_in"));
      if (location.hash === "#/" || location.hash.startsWith("#/oauth")) {
        onSuccessRoute?.();
      } else {
        location.hash = "#/";
      }
    } catch (e) {
      errEl.textContent = I18N.error(e) || I18N.ui("could_not_sign_in");
      toast(I18N.error(e) || I18N.ui("authentication_error"));
      goBtn.disabled = false;
      if (regBtn) regBtn.disabled = false;
      goBtn.textContent = I18N.ui("sign_in");
      if (regBtn) regBtn.textContent = I18N.ui("create_account");
    }
  };

  $("#loginForm").onsubmit = (e) => {
    e.preventDefault();
    void send("/auth/login");
  };
  if (reg) $("#reg").onclick = () => void send("/auth/register");
}
