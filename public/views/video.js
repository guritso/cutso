import { api, copyText, toast } from "../core/api.js";
import { clipRenderRequest, readClipFields, readClipOptions, resolveClipOptions } from "../core/clip-options.js";
import { $, esc, fmt, fmtLogTime, I18N } from "../core/format.js";
import { ICONS, iconLabel } from "../core/icons.js";
import { isAdmin, state } from "../core/state.js";
import { cancelQueueButton, queueStatusText, statusText, statusTone, wireQueueCancellation } from "../core/status.js";
import { clipCard, wireClip } from "../components/clip-editor.js";
import { openConfirmDialog } from "../components/modal.js";
import { renderShell } from "../components/shell.js";
import { renderEmptyState, renderLoadingSkeleton } from "../components/states.js";

// Project detail view: processing pipeline status, logs/transcript dialogs, and clip editor grid/full mode.
function getGenericLogSteps() {
  return {
    probe: I18N.ui("analysis"),
    download: I18N.ui("media"),
    transcribe: I18N.ui("transcription"),
    select: I18N.ui("log_step_clips"),
    done: I18N.ui("completed"),
    error: I18N.ui("error"),
  };
}

function renderPipelineSteps(v, tr, engineLabel, compact = false) {
  const segCount = tr.segments?.length || 0;
  const st = v.status;

  let s1State = "pending";
  let s1Sub = I18N.ui("waiting");
  if (st === "queued" && v.queue_stage !== "transcribe" && !v.has_real_media) {
    s1State = "queued";
    s1Sub = queueStatusText({ ...v, queue_stage: v.queue_stage || "download" });
  } else if (st === "downloading") {
    s1State = "active";
    s1Sub = I18N.message(v.message) || I18N.ui("downloading_video");
  } else if (st === "failed" && !v.has_real_media) {
    s1State = "error";
    s1Sub = I18N.ui("download_failed");
  } else if (
    v.has_real_media ||
    ["transcribing", "selecting", "ready", "draft"].includes(st) ||
    (st === "queued" && v.queue_stage === "transcribe")
  ) {
    s1State = "done";
    s1Sub = `${v.resolution || "MP4"}${v.duration ? ` · ${fmt(v.duration)}` : ""}`;
  }

  let s2State = "pending";
  let s2Sub = I18N.ui("waiting");
  if (st === "queued" && (v.queue_stage === "transcribe" || v.has_real_media)) {
    s2State = "queued";
    s2Sub = queueStatusText({ ...v, queue_stage: "transcribe" });
  } else if (st === "transcribing") {
    s2State = "active";
    s2Sub =
      I18N.message(v.message) ||
      (isAdmin() ? I18N.ui("transcribing_audio_whisper") : I18N.ui("transcribing_audio"));
  } else if (st === "failed" && v.has_real_media && segCount === 0) {
    s2State = "error";
    s2Sub = I18N.ui("no_transcript");
  } else if (["selecting", "ready", "draft"].includes(st)) {
    if (segCount > 0) {
      s2State = "done";
      const src =
        tr.source && tr.source !== "none"
          ? isAdmin()
            ? tr.source
            : tr.source === "whisper" || tr.source === "automatic"
              ? I18N.ui("transcript_source_automatic")
              : tr.source
          : null;
      s2Sub = src
        ? I18N.ui("transcript_segment_count_source", { count: segCount, source: src })
        : I18N.ui("transcript_segment_count", { count: segCount });
    } else {
      s2State = "warn";
      s2Sub = I18N.ui("no_transcript");
    }
  }

  let s3State = "pending";
  let s3Sub = I18N.ui("waiting");
  if (st === "selecting") {
    s3State = "active";
    s3Sub = I18N.message(v.message) || I18N.ui("selecting_best_clips");
  } else if (st === "ready") {
    s3State = v.analysis_engine === "heuristic" ? "warn" : "done";
    s3Sub = I18N.ui("clip_count_engine", { count: v.clips?.length || 0, engine: engineLabel });
  } else if (st === "draft") {
    s3State = "done";
    s3Sub = I18N.ui("pipeline_mcp_draft");
  } else if (st === "failed" && v.has_real_media && segCount > 0) {
    s3State = "error";
    s3Sub = I18N.ui("failed");
  }

  if (compact) {
    const badges = [
      [I18N.ui("result_download"), s1State, s1Sub],
      [I18N.ui("transcription"), s2State, s2Sub],
      [I18N.ui("result_selection_count", { count: v.clips.length }), s3State, s3Sub],
    ];
    return `<div class="result-badges">${badges
      .map(([label, badgeState, detail]) => {
        const iconHtml =
          badgeState === "done"
            ? ICONS.check
            : badgeState === "pending"
              ? `<span class="step-dot" aria-hidden="true"></span>`
              : ICONS.alert;
        return `<span class="result-badge ${badgeState}" title="${esc(detail)}">${iconHtml}<span>${label}</span></span>`;
      })
      .join("")}</div>`;
  }

  const steps = [
    { label: I18N.ui("download_media"), state: s1State, sub: s1Sub },
    { label: I18N.ui("pipeline_transcription"), state: s2State, sub: s2Sub },
    { label: I18N.ui("clip_selection"), state: s3State, sub: s3Sub },
  ];

  return `<div class="steps-bar">
    ${steps
      .map(
        (s) => `<div class="step-item ${s.state}">
          <div class="step-head"><span class="step-dot"></span><span>${s.label}</span></div>
          <div class="step-sub">${esc(s.sub)}</div>
        </div>`
      )
      .join("")}
  </div>`;
}

function renderLogsPanel(logs) {
  const admin = isAdmin();
  const stepMap = getGenericLogSteps();
  const rows = (logs || []).length
    ? logs
        .map((l) => {
          const step = admin ? l.step || "info" : stepMap[l.step] || l.step || "info";
          const msg = admin ? l.text : I18N.message(l.text);
          return `<div class="log-row ${esc(l.level || "info")}"${admin ? " data-no-i18n" : ""}>
            <span class="log-ts">${fmtLogTime(l.ts)}</span>
            <span class="log-step">[${esc(step)}]</span>
            <span class="log-msg">${esc(msg)}</span>
          </div>`;
        })
        .join("")
    : `<div class="mut">${I18N.ui("waiting_for_execution_logs")}</div>`;

  return `<div class="log-panel">
    <div class="log-head">
      <span id="resultLogsHeading">${I18N.ui("processing_logs")}</span>
      <div class="row">
        <button class="btn ghost sm" type="button" id="copyLogsBtn">${I18N.ui("copy_logs")}</button>
        <button class="btn ghost sm" type="button" data-close-result-dialog>${I18N.ui("close")}</button>
      </div>
    </div>
    <div class="log-box" id="logBox">${rows}</div>
  </div>`;
}

let videoRefreshId = 0;
const clipListKeys = new WeakMap();

export async function viewVideo(id, polling = false) {
  if (location.hash !== "#/v/" + id) return;
  clearTimeout(state.poll);
  const refreshId = ++videoRefreshId;
  const app = $("#app");
  if (!app.querySelector(".result-header")) {
    renderShell("home", I18N.ui("video"), "#/");
    app.innerHTML = renderLoadingSkeleton("video");
  }

  const sortMode = state.clipSort.get(id) || "score";
  const [v, tr] = await Promise.all([
    api(`/videos/${id}?sort=${encodeURIComponent(sortMode)}`),
    api(`/videos/${id}/transcript`).catch(() => ({ segments: [], source: "none" })),
  ]);
  if (refreshId !== videoRefreshId || location.hash !== "#/v/" + id) return;

  const prevTrEl = $("#trEdit");
  const prevTrDialog = $("#trDetails");
  const prevTrDirty = prevTrEl?.dataset.videoId === id && prevTrEl.dataset.dirty === "1" ? prevTrEl.value : null;
  const prevTrOpen = prevTrDialog?.dataset.videoId === id && prevTrDialog.open;

  renderShell("home", v.title || I18N.ui("video"), "#/");

  const isDraft = v.status === "draft";
  const isQueued = v.status === "queued";
  const isProcessing = !["ready", "failed", "draft"].includes(v.status);
  const logs = Array.isArray(v.logs) ? v.logs : [];
  const logsOpen = state.openLogs.has(id);
  const pct = Math.max(8, Math.min(100, Number(v.progress ?? 20)));
  const viewMode = state.clipViewMode.get(id) || "grid";
  const clipList = app.querySelector("#clips");
  const clipListKey = v.clips.length && JSON.stringify([
    id, viewMode, v.clips, v.options, v.author, tr.segments, I18N.locale(),
  ]);
  const keepClips = polling && clipListKey && clipListKeys.get(clipList) === clipListKey;
  const engineLabel = v.ai_label
    ? v.ai_label
    : v.analysis_engine === "gemini"
      ? I18N.ui("gemini_ai")
      : v.analysis_engine === "ai"
        ? I18N.ui("configured_ai")
        : v.analysis_engine === "mcp"
          ? I18N.ui("ai_via_mcp")
          : v.analysis_engine === "heuristic"
            ? I18N.ui("analysis_engine_automatic")
            : I18N.ui("analysis_engine_waiting");

  const transcriptSummary = {
    segments: I18N.ui("transcript_segment_count", { count: tr.segments?.length || 0 }),
    source:
      tr.source && tr.source !== "none"
        ? isAdmin()
          ? tr.source
          : tr.source === "whisper" || tr.source === "automatic"
            ? I18N.ui("transcript_source_automatic")
            : tr.source
        : I18N.ui("transcript_no_source"),
    language: tr.language,
  };

  const pageMarkup = `
    <header class="card result-header">
      <div class="result-heading">
        <h1 data-no-i18n>${esc(v.title || I18N.ui("video"))}</h1>
        <div class="meta-line">
          ${v.author ? `<span data-no-i18n>${esc(v.author)}</span>` : ""}
          ${v.duration ? `<span aria-hidden="true">·</span><span class="num">${fmt(v.duration)}</span>` : ""}
          ${v.resolution ? `<span aria-hidden="true">·</span><span class="num">${esc(v.resolution)}</span>` : ""}
          <span aria-hidden="true">·</span>
          <span class="status-text ${statusTone(v.status)}">${esc(
            isQueued ? queueStatusText(v) : statusText(v.status)
          )}</span>
          ${v.status === "ready" ? `<span aria-hidden="true">·</span><span>${esc(engineLabel)}</span>` : ""}
        </div>
        ${!isProcessing && v.status !== "failed" ? renderPipelineSteps(v, tr, engineLabel, true) : ""}
      </div>
      <div class="row result-actions">
        ${/^https?:\/\//i.test(v.source_url || "") ? `<a class="btn ghost sm" href="${esc(v.source_url)}" target="_blank" rel="noopener noreferrer">${I18N.ui("open_original_video")}</a>` : ""}
        <button class="btn ghost sm" type="button" id="openTranscript">${I18N.ui("result_transcript_count", { count: tr.segments?.length || 0 })}</button>
        <button class="btn ghost sm" type="button" id="toggleLogs">${I18N.ui("result_logs_count", { count: logs.length })}</button>
        <select class="field" id="reMaxClips" aria-label="${I18N.ui("maximum_number_of_clips")}">
          ${[3, 5, 8, 12, 15, 20]
            .map(
              (n) =>
                `<option value="${n}" ${(v.options?.max_clips || 8) === n ? "selected" : ""}>${I18N.ui("configure_max_clips", { max: n })}</option>`
            )
            .join("")}
        </select>
        <button class="btn ghost sm" id="re">${isDraft ? I18N.ui("generate_now_on_web") : I18N.ui("re_analyze")}</button>
        <button class="btn danger sm" id="del">${I18N.ui("delete")}</button>
      </div>
    </header>

    ${
      isProcessing || v.status === "failed" || isDraft || (!v.has_real_media && v.status === "ready")
        ? `<div class="card result-progress">
      ${isProcessing || v.status === "failed" ? renderPipelineSteps(v, tr, engineLabel) : ""}

      ${
        isProcessing
          ? isQueued
            ? `<div class="bar queued bar-mt"><i style="width:100%"></i></div>
               <div class="row progress-status-row">
                 <div class="mut"><span class="status-text queue">${esc(queueStatusText(v))}</span> <span aria-hidden="true">·</span> <span>${I18N.ui("waiting_for_a_free_slot_in_the_queue")}</span></div>
                 ${cancelQueueButton("video", id)}
                 ${v.queue_stage === "transcribe" ? `<button class="btn ghost sm" type="button" id="skipTrBtn">${I18N.ui("skip_transcription")}</button>` : ""}
               </div>`
            : `<div class="bar bar-mt"><i style="width:${pct}%"></i></div>
               <div class="row progress-status-row">
                 <div class="mut"><span>${esc(I18N.message(v.message) || I18N.ui("analyzing_video_and_preparing_transcription"))}</span> <span aria-hidden="true">·</span> <span class="num">${pct}%</span>${
                   v.estimated_remaining_seconds > 0
                     ? ` <span aria-hidden="true">·</span> <span class="num">~${fmt(v.estimated_remaining_seconds)}</span>`
                     : ""
                 }</div>
                 ${v.status === "transcribing" ? `<button class="btn ghost sm" type="button" id="skipTrBtn">${I18N.ui("skip_transcription")}</button>` : ""}
               </div>`
          : ""
      }

      ${
        isDraft
          ? `<div class="result-draft-note">
               <div class="result-draft-title">${I18N.ui("draft_ready_for_your_ai_via_mcp")}</div>
               <div class="mut">
                 ${I18N.ui("video_id")} <code class="mono">${esc(v.id)}</code> ${I18N.ui("focus")} <strong>${esc(v.options?.focus || "viral")}</strong> ${I18N.ui("target_length")} <span class="num">${esc(v.options?.min_len || 30)}–${esc(v.options?.max_len || 90)}s</span>
               </div>
               <div class="mut row-mt-xs">
                 ${I18N.ui("in_your_mcp_client_ask_the_ai_to_call")} <code class="mono">list_drafts</code>${I18N.ui("read")} <code class="mono">get_video_config_and_transcript</code> ${I18N.ui("and_submit_clips_with")} <code class="mono">save_ai_clips</code> ${I18N.ui("or_use")} <code class="mono">generate_clips_with_ai</code>${I18N.ui("label")}
               </div>
             </div>`
          : ""
      }

      ${
        !v.has_real_media && v.status === "ready"
          ? `<div class="mut result-media-missing">
               ${I18N.ui("the_original_video_file_is_not_available_on_the_server")}
             </div>`
          : ""
      }
      ${v.status === "failed" ? `<div class="err">${esc(I18N.message(v.error))}</div>` : ""}
    </div>`
        : ""
    }
    ${
      v.warning
        ? `<section class="warn-box result-warning">
      <div><strong>${I18N.ui("warning")}</strong> <span>${esc(I18N.message(v.warning))}</span></div>
      <button class="btn ghost sm" type="button" id="openWarningLogs">${I18N.ui("result_view_details")}</button>
    </section>`
        : ""
    }

    <dialog class="result-dialog" id="resultLogs" aria-labelledby="resultLogsHeading">
      ${renderLogsPanel(logs)}
    </dialog>

    <dialog class="result-dialog result-transcript" id="trDetails" data-video-id="${esc(id)}" aria-labelledby="resultTranscriptHeading">
      <div class="row result-dialog-head">
        <strong id="resultTranscriptHeading">${
          tr.language && tr.language !== "und"
            ? I18N.ui("transcript_summary_language", transcriptSummary)
            : I18N.ui("transcript_summary", transcriptSummary)
        }</strong>
        <button class="btn ghost sm" type="button" data-close-result-dialog>${I18N.ui("close")}</button>
      </div>
      <div class="row-mt-sm">
        ${
          tr.segments?.length
            ? `<div class="transcript-list">
                ${tr.segments
                  .slice(0, 120)
                  .map(
                    (s) => `<div class="transcript-row">
                      <span class="mono mut">${fmt(s.start)}</span>
                      <span data-no-i18n>${esc(s.text)}</span>
                    </div>`
                  )
                  .join("")}
               </div>`
            : `<div class="mut transcript-empty-note">${I18N.ui("this_video_has_no_transcript_yet_use_transcribe_again_or")} <code class="mono">[mm:ss]</code> ${I18N.ui("at_the_start_and_save")}</div>`
        }
        <label class="field-label" for="trEdit">${I18N.ui("edit_or_paste_transcript")}</label>
        <textarea class="field" id="trEdit" data-video-id="${esc(id)}" rows="3" placeholder="${I18N.ui("transcript_example_placeholder")}">${esc(
          prevTrDirty !== null
            ? prevTrDirty
            : (tr.segments || []).map((s) => `[${fmt(s.start)}] ${s.text}`).join("\n")
        )}</textarea>
        <div class="row row-mt-sm">
          <button class="btn sm" id="saveTr">${I18N.ui("save_transcript")}</button>
          <button class="btn ghost sm" id="reTr" ${v.has_real_media && !isProcessing ? "" : "disabled"}>${I18N.ui("transcribe_again")}</button>
          <button class="btn ghost sm" id="reTrWhisper" ${v.has_real_media && !isProcessing ? "" : "disabled"}>${I18N.ui("transcribe_with_whisper")}</button>
        </div>
      </div>
    </dialog>

    <div class="section-bar clip-toolbar">
      <h2 class="section-title">${I18N.ui("suggested_clips_count", { count: v.clips.length })}</h2>
      ${
        v.clips.length
          ? `<div class="row suggested-clips-controls">
               <div class="seg-tabs" role="group" aria-label="${I18N.ui("clips_display_mode")}">
                 <button type="button" class="seg-tab ${viewMode === "grid" ? "active" : ""}" aria-pressed="${viewMode === "grid"}" id="clipViewGrid">${I18N.ui("clip_grid")}</button>
                 <button type="button" class="seg-tab ${viewMode === "full" ? "active" : ""}" aria-pressed="${viewMode === "full"}" id="clipViewFull">${I18N.ui("full_editor")}</button>
               </div>
               ${
                 v.clips.length > 1
                   ? `<select class="field" id="clipSort">
                 <option value="score" ${sortMode === "score" ? "selected" : ""}>${I18N.ui("order_top_score")}</option>
                 <option value="chronological" ${sortMode === "chronological" ? "selected" : ""}>${I18N.ui("order_chronological")}</option>
               </select>`
                   : ""
               }
               <button type="button" class="btn sm" id="renderAll">${I18N.ui("render_all")}</button>
             </div>`
          : ""
      }
    </div>
    ${keepClips ? "" : `<div id="clips" class="${viewMode === "grid" ? "clips-grid" : "clips-list"}">
      ${
        v.clips.map((c) => clipCard(c, v, viewMode, false)).join("") ||
        renderEmptyState({
          icon: ICONS.scissors,
          title: isProcessing
            ? I18N.ui("waiting_for_analysis_to_finish")
            : isDraft
              ? I18N.ui("waiting_for_generation_via_mcp_or_click_generate_now_on")
              : I18N.ui("no_clips_found_for_these_criteria"),
        })
      }
    </div>`}
  `;
  if (keepClips) {
    const page = document.createElement("template");
    page.innerHTML = pageMarkup;
    while (app.firstChild !== clipList) app.firstChild.remove();
    app.insertBefore(page.content, clipList);
  } else {
    app.innerHTML = pageMarkup;
    clipListKeys.set($("#clips"), clipListKey);
  }

  if ($("#trEdit")) {
    if (prevTrDirty !== null) $("#trEdit").dataset.dirty = "1";
    $("#trEdit").oninput = (e) => {
      e.target.dataset.dirty = "1";
    };
  }

  const transcriptDialog = $("#trDetails");
  const logsDialog = $("#resultLogs");
  const showLogsDialog = () => {
    state.openLogs.add(id);
    logsDialog.showModal();
    const logBox = $("#logBox");
    logBox.scrollTop = logBox.scrollHeight;
  };
  logsDialog.onclose = () => {
    if (logsDialog.isConnected && !logsDialog.open) state.openLogs.delete(id);
  };
  $("#toggleLogs").onclick = showLogsDialog;
  $("#openTranscript").onclick = () => transcriptDialog.showModal();
  const warningDetails = $("#openWarningLogs");
  if (warningDetails) warningDetails.onclick = showLogsDialog;
  app.querySelectorAll("[data-close-result-dialog]").forEach((button) => {
    button.onclick = () => button.closest("dialog").close();
  });
  if (logsOpen) showLogsDialog();
  else if (prevTrOpen) transcriptDialog.showModal();

  if ($("#copyLogsBtn")) {
    $("#copyLogsBtn").onclick = () => {
      const admin = isAdmin();
      const stepMap = getGenericLogSteps();
      const txt = logs
        .map((l) => {
          const step = admin ? l.step || "info" : stepMap[l.step] || l.step || "info";
          const msg = admin ? l.text : I18N.message(l.text);
          return `${fmtLogTime(l.ts)} [${step}] ${msg}`;
        })
        .join("\n");
      copyText(I18N.resolve(txt || I18N.ui("no_logs_yet")), I18N.ui("logs_copied"));
    };
  }

  const cancelVideo = $(".result-progress", app);
  if (cancelVideo) wireQueueCancellation(cancelVideo, () => viewVideo(id));

  if ($("#skipTrBtn")) {
    $("#skipTrBtn").onclick = async () => {
      const btn = $("#skipTrBtn");
      btn.disabled = true;
      btn.textContent = I18N.ui("skipping");
      try {
        await api(`/videos/${id}/skip-transcription`, { method: "POST", body: {} });
        toast(I18N.ui("skipping_transcription"));
        void viewVideo(id);
      } catch (e) {
        toast(I18N.error(e));
        btn.disabled = false;
        btn.textContent = I18N.ui("skip_transcription");
      }
    };
  }

  if ($("#clipViewGrid")) {
    $("#clipViewGrid").onclick = () => {
      state.clipViewMode.set(id, "grid");
      viewVideo(id).catch((err) => toast(I18N.error(err)));
    };
  }
  if ($("#clipViewFull")) {
    $("#clipViewFull").onclick = () => {
      state.clipViewMode.set(id, "full");
      viewVideo(id).catch((err) => toast(I18N.error(err)));
    };
  }

  if ($("#clipSort")) {
    $("#clipSort").onchange = (e) => {
      state.clipSort.set(id, e.target.value === "chronological" ? "chronological" : "score");
      viewVideo(id).catch((err) => toast(I18N.error(err)));
    };
  }

  if (isProcessing) {
    state.poll = setTimeout(() => {
      if (location.hash === "#/v/" + id) {
        viewVideo(id, true).catch((e) => toast(I18N.error(e)));
      }
    }, 1200);
  }

  $("#re").onclick = async () => {
    const btn = $("#re");
    btn.disabled = true;
    btn.textContent = I18N.ui("generating_clips");
    try {
      const maxClips = Number($("#reMaxClips")?.value || v.options?.max_clips || 8);
      const out = await api(`/videos/${id}/reanalyze`, { method: "POST", body: { max_clips: maxClips } });
      if (out?.ai_error) {
        toast(I18N.ui("ai_automatic_fallback", { error: I18N.message(out.ai_error) }));
      } else {
        toast(I18N.ui("clips_generated"));
      }
      void viewVideo(id);
    } catch (e) {
      toast(I18N.error(e));
      btn.disabled = false;
      btn.textContent = isDraft ? I18N.ui("generate_now_on_web") : I18N.ui("re_analyze");
    }
  };

  const reTranscribe = async (forceWhisper) => {
    $("#reTr").disabled = true;
    $("#reTrWhisper").disabled = true;
    try {
      await api(`/videos/${id}/transcribe`, { method: "POST", body: { force_whisper: forceWhisper } });
      toast(I18N.ui("transcription_started"));
      state.openLogs.add(id);
      void viewVideo(id);
    } catch (e) {
      toast(I18N.error(e));
      $("#reTr").disabled = false;
      $("#reTrWhisper").disabled = false;
    }
  };
  $("#reTr").onclick = () => reTranscribe(false);
  $("#reTrWhisper").onclick = () => reTranscribe(true);

  $("#saveTr").onclick = async () => {
    try {
      await api(`/videos/${id}/transcript`, {
        method: "PUT",
        body: { text: $("#trEdit").value },
      });
      $("#trEdit").dataset.dirty = "0";
      toast(I18N.ui("transcript_updated"));
      void viewVideo(id);
    } catch (e) {
      toast(I18N.error(e));
    }
  };

  $("#del").onclick = async () => {
    const ok = await openConfirmDialog({
      title: I18N.ui("delete"),
      message: I18N.ui("delete_video_confirm"),
      confirmLabel: I18N.ui("delete"),
    });
    if (!ok) return;
    $("#del").disabled = true;
    try {
      await api("/videos/" + id, { method: "DELETE" });
      toast(I18N.ui("video_deleted"));
      location.hash = "#/";
    } catch (e) {
      toast(I18N.error(e));
      $("#del").disabled = false;
    }
  };

  if ($("#renderAll")) {
    $("#renderAll").onclick = async () => {
      let started = 0;
      for (const c of v.clips) {
        try {
          const cardEl = $("#c" + c.id);
          const hasEditForm = Boolean(cardEl && $('[data-o="smart_framing"]', cardEl));
          const f = hasEditForm ? readClipFields(cardEl) : null;
          const o = hasEditForm ? readClipOptions(cardEl) : resolveClipOptions(c, v);
          const updated = await api(`/clips/${c.id}`, {
            method: "PATCH",
            body: f ? { ...f, options: o } : { options: o },
          });
          Object.assign(c, updated);
          await api(`/clips/${c.id}/render`, { method: "POST", body: clipRenderRequest(o, v) });
          state.clipPreviewTab.set(c.id, "render");
          started++;
        } catch (err) {
          if (err && /manutenção|maintenance|shutting down/i.test(err.message || "")) {
            toast(I18N.error(err));
            break;
          }
        }
      }
      if (started) {
        toast(I18N.ui("renders_started_count", { count: started }));
      } else {
        toast(I18N.ui("could_not_start_renders"));
      }
      void viewVideo(id);
    };
  }

  if (!keepClips) {
    v.clips.forEach((c) => wireClip(c, v, viewMode, null, tr, () => void viewVideo(id)));
  }
}
