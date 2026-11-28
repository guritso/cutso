import { api, toast } from "../core/api.js";
import { esc, I18N } from "../core/format.js";

// Shared paginated filterable list controller for admin queue and users dialogs.
export function createPaginatedDialog({
  dialog,
  form,
  results,
  pagination,
  messageEl = null,
  triggerBtn = null,
  refreshBtn = null,
  filterSelects = [],
  loadOnOpen = true,
  fetchData,
  getItems = (data) => data.items || [],
  getPagination = (data) => ({ page: data.page, totalPages: data.total_pages }),
  loadingKey = "",
  emptyKey = "",
  renderRow,
  afterRender = null,
}) {
  let filters = new URLSearchParams();
  let page = 1;
  let latestRequest = 0;

  function setMessage(text) {
    if (!messageEl) return;
    messageEl.hidden = !text;
    messageEl.textContent = text;
  }

  async function load(requestedPage, nextFilters = filters) {
    const request = ++latestRequest;
    const query = new URLSearchParams(nextFilters);
    query.set("page", requestedPage);
    results.setAttribute("aria-busy", "true");
    if (loadingKey) setMessage(I18N.ui(loadingKey));
    try {
      const data = await fetchData(query);
      if (request !== latestRequest || !dialog.isConnected) return;
      filters = nextFilters;
      const pg = getPagination(data);
      page = pg.page;
      render(data, pg);
      const items = getItems(data);
      if (emptyKey) setMessage(items.length ? "" : I18N.ui(emptyKey));
    } catch (error) {
      if (request === latestRequest && dialog.isConnected) {
        if (messageEl) setMessage(I18N.error(error));
        else toast(I18N.error(error));
      }
    } finally {
      if (request === latestRequest) results.removeAttribute("aria-busy");
    }
  }

  function render(data, pg = getPagination(data)) {
    const items = getItems(data);
    if (!messageEl && !items.length && emptyKey) {
      results.innerHTML = `<p class="mut" role="status">${I18N.ui(emptyKey)}</p>`;
    } else {
      results.innerHTML = `<div>${items.map((item, idx) => renderRow(item, idx, data)).join("")}</div>`;
    }
    results.scrollTop = 0;

    pagination.hidden = pg.totalPages <= 1;
    pagination.innerHTML = pagination.hidden
      ? ""
      : `
      <button class="btn ghost sm" type="button" data-dlg-page="${page - 1}" ${page === 1 ? "disabled" : ""}>${I18N.ui("previous")}</button>
      <span class="mut">${I18N.ui("admin_users_page", { page, total: pg.totalPages })}</span>
      <button class="btn ghost sm" type="button" data-dlg-page="${page + 1}" ${page === pg.totalPages ? "disabled" : ""}>${I18N.ui("next")}</button>
    `;

    pagination.querySelectorAll("[data-dlg-page]").forEach((button) => {
      button.onclick = () => {
        if (results.getAttribute("aria-busy") !== "true") {
          void load(Number(button.dataset.dlgPage));
        }
      };
    });

    afterRender?.({ data, items, page, reload: () => load(page) });
  }

  if (triggerBtn) {
    triggerBtn.onclick = () => {
      dialog.showModal();
      if (loadOnOpen) void load(page);
    };
  }
  if (refreshBtn) {
    refreshBtn.onclick = () => void load(page);
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    void load(1, new URLSearchParams(new FormData(form)));
  };
  filterSelects.forEach((select) => {
    if (select) select.onchange = () => form.requestSubmit();
  });

  return { load, render, getPage: () => page };
}

export async function cancelQueueJob(item) {
  await api(`/${item.kind}s/${encodeURIComponent(item.id)}/cancel`, {
    method: "POST",
    body: { job_id: item.job_id },
  });
}

export function escAttr(val) {
  return esc(val);
}
