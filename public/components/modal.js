import { $, esc, I18N } from "../core/format.js";

// Accessible backdrop modal with Escape handling, backdrop dismiss, hashchange cleanup, and focus restoration.
export function openBackdropModal({
  className = "",
  cardClassName = "",
  ariaLabelledBy = "",
  html,
  focusSelector = "input, select, textarea, button",
  onClose = null,
}) {
  const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const backdrop = document.createElement("div");
  backdrop.className = `modal-backdrop ${className}`.trim();
  backdrop.innerHTML = `<div class="modal-card ${cardClassName}".trim() role="dialog" aria-modal="true"${
    ariaLabelledBy ? ` aria-labelledby="${esc(ariaLabelledBy)}"` : ""
  }>${html}</div>`.replace('class="modal-card ".trim()', 'class="modal-card"');
  // Fix clean class formatting safely.
  const card = backdrop.firstElementChild;
  if (card) card.className = `modal-card ${cardClassName}`.trim();

  document.body.appendChild(backdrop);

  const close = (result = false) => {
    document.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("hashchange", onHashChange);
    if (backdrop.isConnected) backdrop.remove();
    if (prevFocused && document.body.contains(prevFocused)) {
      prevFocused.focus();
    }
    onClose?.(result);
  };

  const onKeyDown = (event) => {
    if (!backdrop.isConnected) {
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("hashchange", onHashChange);
      return;
    }
    if (event.key === "Escape") {
      const stack = document.querySelectorAll(".modal-backdrop");
      if (stack[stack.length - 1] !== backdrop) return;
      event.preventDefault();
      close(false);
    }
  };

  const onHashChange = () => close(false);

  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("hashchange", onHashChange);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) close(false);
  });

  const initialFocus = focusSelector ? $(focusSelector, backdrop) : null;
  if (initialFocus && typeof initialFocus.focus === "function") {
    requestAnimationFrame(() => initialFocus.focus());
  }

  return { backdrop, close };
}

// Custom non-blocking confirmation dialog replacing native window.confirm().
export function openConfirmDialog({
  title = I18N.ui("confirm_action"),
  message = "",
  confirmLabel = I18N.ui("confirm_action"),
  cancelLabel = I18N.ui("cancel"),
  danger = true,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      modal.close(accepted);
      resolve(accepted);
    };

    const modal = openBackdropModal({
      className: "confirm-modal-backdrop",
      cardClassName: "confirm-modal-card",
      ariaLabelledBy: "confirmModalTitle",
      focusSelector: "#confirmCancelBtn",
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      },
      html: `
        <h2 id="confirmModalTitle" class="modal-heading">${esc(title)}</h2>
        <p class="mut confirm-modal-message">${esc(message)}</p>
        <div class="row confirm-modal-actions">
          <button type="button" class="btn ghost sm" id="confirmCancelBtn">${esc(cancelLabel)}</button>
          <button type="button" class="btn ${danger ? "danger" : ""} sm" id="confirmAcceptBtn">${esc(confirmLabel)}</button>
        </div>
      `,
    });

    $("#confirmCancelBtn", modal.backdrop).onclick = () => finish(false);
    $("#confirmAcceptBtn", modal.backdrop).onclick = () => finish(true);
  });
}
