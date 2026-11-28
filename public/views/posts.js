import { api } from "../core/api.js";
import { $, esc, fmt, fmtSizeMb, I18N, toLocalDateKey } from "../core/format.js";
import { ICONS, iconLabel, SHORT_NAMES } from "../core/icons.js";
import { state } from "../core/state.js";
import { renderPostItemHtml, wirePostActions } from "../components/post-item.js";
import { openScheduleModal } from "../components/schedule-modal.js";
import { renderShell } from "../components/shell.js";
import { renderEmptyState, renderLoadingSkeleton } from "../components/states.js";

// Publishing schedule view: week/month calendar, ready-to-schedule drafts, and queue list.
export async function viewPosts() {
  const app = $("#app");
  renderShell("posts", I18N.ui("publishing_schedule"));
  if (!app.querySelector(".agenda-top")) {
    app.innerHTML = renderLoadingSkeleton("posts");
  }

  const [ps, renders, videos] = await Promise.all([
    api("/posts"),
    api("/renders").catch(() => []),
    api("/videos").catch(() => []),
  ]);
  if (location.hash !== "#/posts") return;

  const agenda = state.agenda;
  const todayKey = toLocalDateKey(new Date());
  const byDay = new Map();
  for (const p of ps) {
    if (p.status === "cancelled") continue;
    const key = toLocalDateKey(new Date(p.scheduled_at * 1000));
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(p);
  }

  const cursor = new Date(agenda.cursor);
  cursor.setHours(0, 0, 0, 0);

  const cells = [];
  let rangeTitle = "";
  if (agenda.gran === "week") {
    const sun = new Date(cursor);
    sun.setDate(cursor.getDate() - cursor.getDay());
    const sat = new Date(sun);
    sat.setDate(sun.getDate() + 6);
    const fmtShort = (dt) => I18N.date(dt.getTime(), { day: "numeric", month: "short" });
    rangeTitle = `${fmtShort(sun)} – ${fmtShort(sat)}`;
    for (let i = 0; i < 7; i++) {
      const d = new Date(sun);
      d.setDate(sun.getDate() + i);
      cells.push({ date: d, inMonth: true });
    }
  } else {
    const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
    const last = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);
    rangeTitle = I18N.date(first.getTime(), { month: "long", year: "numeric" });
    const startOffset = first.getDay();
    const startGrid = new Date(first);
    startGrid.setDate(1 - startOffset);
    const totalCells = startOffset + last.getDate() > 35 ? 42 : 35;
    for (let i = 0; i < totalCells; i++) {
      const d = new Date(startGrid);
      d.setDate(startGrid.getDate() + i);
      cells.push({ date: d, inMonth: d.getMonth() === cursor.getMonth() });
    }
  }

  const selectedPosts = (byDay.get(agenda.selectedKey) || []).sort((a, b) => a.scheduled_at - b.scheduled_at);
  const scheduledRenderIds = new Set(ps.filter((p) => p.status !== "cancelled").map((p) => p.render_id));
  const readyRenders = renders.filter((r) => r.status === "completed" && !scheduledRenderIds.has(r.id));
  const mcpDrafts = videos.filter((v) => v.status === "draft");
  const failedPosts = ps.filter((x) => x.status === "failed" || x.status === "cancelled");

  const renderCalendarBody = () => `
    <div class="cal-shell">
      <div class="cal-toolbar">
        <div class="cal-nav">
          <button type="button" class="cal-icon-btn" id="calPrev" aria-label="${I18N.ui("previous")}">${ICONS.chevronLeft}</button>
          <span class="cal-range-title" data-no-i18n>${esc(rangeTitle)}</span>
          <button type="button" class="cal-icon-btn" id="calNext" aria-label="${I18N.ui("next")}">${ICONS.chevronRight}</button>
          <button type="button" class="btn ghost sm" id="calToday">${I18N.ui("today")}</button>
        </div>
        <div class="seg-tabs">
          <button type="button" class="seg-tab ${agenda.gran === "month" ? "active" : ""}" data-gran="month">${I18N.ui("month")}</button>
          <button type="button" class="seg-tab ${agenda.gran === "week" ? "active" : ""}" data-gran="week">${I18N.ui("week")}</button>
        </div>
      </div>

      <div class="cal-weekdays">
        ${[I18N.ui("sun"), I18N.ui("mon"), I18N.ui("tue"), I18N.ui("wed"), I18N.ui("thu"), I18N.ui("fri"), I18N.ui("sat")]
          .map((w) => `<div class="cal-wd">${w}</div>`)
          .join("")}
      </div>

      <div class="cal-grid ${agenda.gran}">
        ${cells
          .map((c) => {
            const k = toLocalDateKey(c.date);
            const isToday = k === todayKey;
            const isSel = k === agenda.selectedKey;
            const dayPosts = byDay.get(k) || [];
            const dayAria = I18N.date(c.date.getTime(), { dateStyle: "medium" });
            return `
            <div class="cal-cell ${isToday ? "today" : ""} ${isSel ? "selected" : ""} ${c.inMonth ? "" : "out"}" data-day="${k}" role="button" tabindex="0" aria-pressed="${isSel}" aria-label="${esc(dayAria)}">
              <span class="cal-day-num ${isToday ? "today" : ""}">${c.date.getDate()}</span>
              ${dayPosts
                .slice(0, 3)
                .map((p) => {
                  const tm = I18N.date(p.scheduled_at * 1000, {
                    hour: "2-digit",
                    minute: "2-digit",
                  });
                  return `<div class="cal-event ${esc(p.status)}" data-no-i18n title="${esc(p.title)}">
                    <span class="mono mut">${tm}</span>
                    <span>${esc(p.title || SHORT_NAMES[p.provider] || p.provider)}</span>
                  </div>`;
                })
                .join("")}
              ${dayPosts.length > 3 ? `<div class="mut cal-more-count">+${dayPosts.length - 3}</div>` : ""}
            </div>`;
          })
          .join("")}
      </div>

      <div class="cal-detail">
        ${
          selectedPosts.length
            ? `<div class="cal-detail-list">${selectedPosts
                .map((p) => renderPostItemHtml(p, { layout: "calendar" }))
                .join("")}</div>`
            : `<div class="cal-empty">
                <div class="cal-empty-icon">${ICONS.calendar}</div>
                <div class="cal-empty-title">${I18N.ui("nothing_scheduled_for_this_day")}</div>
                <button type="button" class="btn" id="emptyNewPost">${iconLabel(ICONS.plus, I18N.ui("new_post"))}</button>
              </div>`
        }
      </div>
    </div>
  `;

  const renderDraftsBody = () => `
    <div class="settings-compact">
      <div class="compact-card">
        <div class="section-bar section-bar-compact">
          <h2 class="heading-flush">${I18N.ui("ready_to_schedule_count", { count: readyRenders.length })}</h2>
        </div>
        ${
          readyRenders.length
            ? readyRenders
                .map(
                  (r) => `<div class="list-item">
                    <div>
                      <strong>${esc(r.clip_title || I18N.ui("clip"))}</strong>
                      <div class="mut num">${fmt(r.duration)} · ${fmtSizeMb(r.size)}</div>
                    </div>
                    <button type="button" class="btn sm" data-sched="${r.id}">${iconLabel(ICONS.plus, I18N.ui("new_post"))}</button>
                  </div>`
                )
                .join("")
            : `<div class="mut">${I18N.ui("no_rendered_clips_waiting_to_be_scheduled_render_clips_in")}</div>`
        }
      </div>
      ${
        mcpDrafts.length
          ? `<div class="compact-card">
              <h2 class="heading-spaced">${I18N.ui("mcp_drafts_count", { count: mcpDrafts.length })}</h2>
              ${mcpDrafts
                .map(
                  (v) => `<div class="list-item">
                    <div>
                      <strong>${esc(v.title || I18N.ui("untitled"))}</strong>
                      <div class="mut">${esc(v.author || "")} · <span class="num">${fmt(v.duration)}</span></div>
                    </div>
                    <a class="btn ghost sm" href="#/v/${v.id}">${I18N.ui("open")}</a>
                  </div>`
                )
                .join("")}
            </div>`
          : ""
      }
    </div>
  `;

  const renderListBody = () =>
    ps.length
      ? `${
          failedPosts.length
            ? `<div class="row list-clear-row">
                 <button type="button" class="btn danger sm" id="clearFailedPosts">${I18N.ui("remove_failed")}</button>
               </div>`
            : ""
        }<div class="clips-list">${ps.map((p) => renderPostItemHtml(p, { layout: "list" })).join("")}</div>`
      : renderEmptyState({
          icon: ICONS.calendar,
          title: I18N.ui("no_scheduled_posts"),
          description: I18N.ui("render_a_9_16_clip_and_click_new_post_to"),
        });

  app.innerHTML = `
    <div class="agenda-top">
      <div class="seg-tabs">
        <button type="button" class="seg-tab ${agenda.tab === "calendar" ? "active" : ""}" data-agtab="calendar">${I18N.ui("calendar")}</button>
        <button type="button" class="seg-tab ${agenda.tab === "drafts" ? "active" : ""}" data-agtab="drafts">${I18N.ui("drafts")}</button>
        <button type="button" class="seg-tab ${agenda.tab === "list" ? "active" : ""}" data-agtab="list">${I18N.ui("post_queue_count", { count: ps.filter((x) => x.status === "scheduled").length })}</button>
      </div>
      <button type="button" class="btn" id="newPostBtn">${iconLabel(ICONS.plus, I18N.ui("new_post"))}</button>
    </div>
    ${
      agenda.tab === "calendar"
        ? renderCalendarBody()
        : agenda.tab === "drafts"
          ? renderDraftsBody()
          : renderListBody()
    }
  `;

  const openAgendaComposer = () =>
    openScheduleModal({
      fromAgenda: true,
      defaultDateKey: agenda.selectedKey,
      onScheduled: () => void viewPosts(),
    });

  $("#newPostBtn").onclick = openAgendaComposer;
  if ($("#emptyNewPost")) {
    $("#emptyNewPost").onclick = openAgendaComposer;
  }

  app.querySelectorAll("[data-agtab]").forEach((b) => {
    b.onclick = () => {
      agenda.tab = b.dataset.agtab;
      void viewPosts();
    };
  });

  app.querySelectorAll("[data-gran]").forEach((b) => {
    b.onclick = () => {
      agenda.gran = b.dataset.gran;
      void viewPosts();
    };
  });

  if ($("#calPrev")) {
    $("#calPrev").onclick = () => {
      const d = new Date(agenda.cursor);
      if (agenda.gran === "week") d.setDate(d.getDate() - 7);
      else d.setMonth(d.getMonth() - 1);
      agenda.cursor = d;
      void viewPosts();
    };
    $("#calNext").onclick = () => {
      const d = new Date(agenda.cursor);
      if (agenda.gran === "week") d.setDate(d.getDate() + 7);
      else d.setMonth(d.getMonth() + 1);
      agenda.cursor = d;
      void viewPosts();
    };
    $("#calToday").onclick = () => {
      const nowD = new Date();
      agenda.cursor = nowD;
      agenda.selectedKey = toLocalDateKey(nowD);
      void viewPosts();
    };
  }

  app.querySelectorAll("[data-day]").forEach((cell) => {
    const selectDay = () => {
      agenda.selectedKey = cell.dataset.day;
      void viewPosts();
    };
    cell.onclick = selectDay;
    cell.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectDay();
      }
    };
  });

  app.querySelectorAll("[data-sched]").forEach((b) => {
    b.onclick = async () => {
      const rend = readyRenders.find((r) => r.id === b.dataset.sched);
      await openScheduleModal({
        renderId: b.dataset.sched,
        clip: { title: rend?.clip_title || I18N.ui("clip"), description: "", hashtags: "" },
        onScheduled: () => void viewPosts(),
      });
    };
  });

  wirePostActions(app, { failedPosts, onRefresh: viewPosts });
}
