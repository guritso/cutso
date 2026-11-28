import { $, esc, I18N } from "../core/format.js";
import { ICONS, iconLabel } from "../core/icons.js";
import { renderShell } from "../components/shell.js";

// Fallback error screen with optional route retry action.
export function viewError(code, title, message, onRetry = null) {
  const app = $("#app");
  renderShell("home", I18N.ui("error"), "#/");
  app.innerHTML = `
    <div class="error-wrap">
      <div class="error-card">
        <div class="error-meta">
          <span class="error-status">${I18N.ui("http_status", { status: String(code || 404) })}</span>
          <span aria-hidden="true">·</span>
          <span class="mono">${esc(location.hash || "#/")}</span>
        </div>
        <h1>${esc(title || I18N.ui("page_not_found"))}</h1>
        <p class="mut error-card-desc">${esc(message || I18N.ui("the_requested_page_does_not_exist_in_cutso"))}</p>
        <div class="row row-gap-sm">
          ${onRetry ? `<button type="button" class="btn" id="errorRetryBtn">${iconLabel(ICONS.refresh, I18N.ui("retry"))}</button>` : ""}
          <a class="btn ${onRetry ? "ghost" : ""}" href="#/">${iconLabel(ICONS.back, I18N.ui("back_to_cut_video"))}</a>
        </div>
      </div>
    </div>
  `;
  const retryBtn = $("#errorRetryBtn", app);
  if (retryBtn && onRetry) {
    retryBtn.onclick = () => onRetry();
  }
}
