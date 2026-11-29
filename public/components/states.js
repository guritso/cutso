import { $, esc, I18N } from "../core/format.js";
import { ICONS, iconLabel } from "../core/icons.js";

// Layout-matched loading skeletons, empty states, error-with-retry panels, and offline banner.
export function renderLoadingSkeleton(variant = "default") {
  if (variant === "home") {
    return `
      <div class="projects-grid" aria-busy="true" aria-label="${I18N.ui("loading")}">
        ${Array.from({ length: 6 })
          .map(
            () => `
          <div class="skeleton-card">
            <div class="skeleton-block skeleton-thumb"></div>
            <div class="skeleton-body">
              <div class="skeleton-block skeleton-line-lg"></div>
              <div class="skeleton-block skeleton-line-sm"></div>
            </div>
          </div>`
          )
          .join("")}
      </div>
    `;
  }

  if (variant === "exports") {
    return `
      <div class="section-bar clip-toolbar">
        <div class="skeleton-block skeleton-title"></div>
      </div>
      <div class="clips-grid" aria-busy="true" aria-label="${I18N.ui("loading")}">
        ${Array.from({ length: 4 })
          .map(
            () => `
          <div class="skeleton-card skeleton-clip-card">
            <div class="skeleton-block skeleton-vertical"></div>
            <div class="skeleton-block skeleton-line-lg"></div>
            <div class="skeleton-block skeleton-line-sm"></div>
          </div>`
          )
          .join("")}
      </div>
    `;
  }

  if (variant === "video") {
    return `
      <div class="card result-header" aria-busy="true" aria-label="${I18N.ui("loading")}">
        <div class="result-heading">
          <div class="skeleton-block skeleton-heading"></div>
          <div class="skeleton-block skeleton-line-md"></div>
        </div>
        <div class="row result-actions">
          <div class="skeleton-block skeleton-pill-btn"></div>
          <div class="skeleton-block skeleton-pill-btn"></div>
        </div>
      </div>
      <div class="clips-grid">
        ${Array.from({ length: 3 })
          .map(
            () => `
          <div class="skeleton-card skeleton-clip-card">
            <div class="skeleton-block skeleton-vertical"></div>
            <div class="skeleton-block skeleton-line-lg"></div>
          </div>`
          )
          .join("")}
      </div>
    `;
  }

  if (variant === "posts") {
    return `
      <div class="agenda-top" aria-busy="true" aria-label="${I18N.ui("loading")}">
        <div class="skeleton-block skeleton-tabs"></div>
        <div class="skeleton-block skeleton-pill-btn"></div>
      </div>
      <div class="cal-shell skeleton-cal">
        <div class="skeleton-block skeleton-cal-head"></div>
        <div class="skeleton-block skeleton-cal-grid"></div>
      </div>
    `;
  }

  if (variant === "accounts") {
    return `
      <div class="accounts-view" aria-busy="true" aria-label="${I18N.ui("loading")}">
        <div class="accounts-layout">
          <div class="accounts-main">
            <div class="card accounts-panel">
              <div class="account-connection">
                <div class="skeleton-block skeleton-line-md"></div>
              </div>
              <div class="account-connection">
                <div class="skeleton-block skeleton-line-lg"></div>
              </div>
            </div>
            <div class="card accounts-panel">
              ${Array.from({ length: 4 }, () => `
                <div class="account-network account-network-row">
                  <div class="skeleton-block skeleton-line-md"></div>
                </div>`).join("")}
            </div>
          </div>
          <div class="card accounts-panel">
            <div class="account-external-provider">
              <div class="skeleton-block skeleton-line-md"></div>
            </div>
            <div class="account-external-provider">
              <div class="skeleton-block skeleton-line-lg"></div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="settings-columns" aria-busy="true" aria-label="${I18N.ui("loading")}">
      <div class="settings-column">
        <div class="compact-card skeleton-panel">
          <div class="skeleton-block skeleton-line-md"></div>
          <div class="skeleton-block skeleton-line-lg"></div>
          <div class="skeleton-block skeleton-line-sm"></div>
        </div>
        <div class="compact-card skeleton-panel">
          <div class="skeleton-block skeleton-line-md"></div>
          <div class="skeleton-block skeleton-line-lg"></div>
        </div>
      </div>
      <div class="settings-column">
        <div class="compact-card skeleton-panel">
          <div class="skeleton-block skeleton-line-md"></div>
          <div class="skeleton-block skeleton-line-lg"></div>
          <div class="skeleton-block skeleton-line-lg"></div>
        </div>
      </div>
    </div>
  `;
}

export function renderEmptyState({ icon = "", title, description = "", actionHtml = "" }) {
  return `
    <div class="empty-state">
      ${icon ? `<div class="empty-state-icon">${icon}</div>` : ""}
      <p class="empty-state-title">${esc(title)}</p>
      ${description ? `<p class="mut empty-state-desc">${esc(description)}</p>` : ""}
      ${actionHtml ? `<div class="empty-state-actions">${actionHtml}</div>` : ""}
    </div>
  `;
}

export function renderErrorPanel({
  title = I18N.ui("load_failed_title"),
  message = "",
  retryId = "retryLoadBtn",
  backHref = "",
}) {
  return `
    <div class="error-state-panel" role="alert">
      <div class="error-state-icon">${ICONS.alert}</div>
      <h2 class="error-state-title">${esc(title)}</h2>
      ${message ? `<p class="mut error-state-message">${esc(message)}</p>` : ""}
      <div class="row error-state-actions">
        <button type="button" class="btn sm" id="${esc(retryId)}">${iconLabel(ICONS.refresh, I18N.ui("retry"))}</button>
        ${backHref ? `<a class="btn ghost sm" href="${esc(backHref)}">${iconLabel(ICONS.back, I18N.ui("back_to_cut_video"))}</a>` : ""}
      </div>
    </div>
  `;
}

export function renderOfflineBanner() {
  const banner = $("#offlineBanner");
  if (!banner) return;
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  if (!offline) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }
  banner.hidden = false;
  banner.innerHTML = `
    <div class="offline-banner-text">
      ${ICONS.wifiOff}
      <strong>${I18N.ui("offline_title")}</strong>
      <span aria-hidden="true">·</span>
      <span class="mut">${I18N.ui("offline_hint")}</span>
    </div>
  `;
}

export function initOfflineBanner(onOnlineRefresh) {
  renderOfflineBanner();
  window.addEventListener("offline", renderOfflineBanner);
  window.addEventListener("online", () => {
    renderOfflineBanner();
    onOnlineRefresh?.();
  });
  window.addEventListener("cutso:langchange", renderOfflineBanner);
}
