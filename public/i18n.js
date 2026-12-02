(function () {
  "use strict";

  var KEY = "cutso_lang";
  var LIST = [
    { code: "en", short: "EN", name: "English", locale: "en-US", htmlLang: "en" },
    { code: "pt", short: "PT", name: "Português (Brasil)", locale: "pt-BR", htmlLang: "pt-BR" },
    { code: "es", short: "ES", name: "Español", locale: "es-ES", htmlLang: "es" }
  ];
  var SUPPORTED = LIST.map(function (l) { return l.code; });

  function getLangMeta(code) {
    for (var i = 0; i < LIST.length; i++) {
      if (LIST[i].code === code) return LIST[i];
    }
    return LIST[0];
  }

  function detect() {
    try {
      var saved = localStorage.getItem(KEY);
      if (SUPPORTED.indexOf(saved) >= 0) return saved;
    } catch (e) { /* storage unavailable */ }

    var rawList = [];
    if (typeof navigator !== "undefined") {
      if (Array.isArray(navigator.languages) && navigator.languages.length) {
        rawList = navigator.languages;
      } else if (navigator.language) {
        rawList = [navigator.language];
      }
    }
    for (var i = 0; i < rawList.length; i++) {
      var base = String(rawList[i] || "").trim().toLowerCase().split(/[-_]/)[0];
      if (base === "en") return "en";
      if (base === "pt") return "pt";
      if (base === "es") return "es";
    }
    return "en";
  }

  var lang = detect();

  const CATALOGS = window.CutsoCatalogs;
  const ERROR_CODES = {
    "invalid_oauth_registration_policy": "invalid_oauth_registration_policy",
    "invalid_smart_framing_engine": "invalid_smart_framing_engine",
    "invalid_account_role": "invalid_account_role",
    "profile_invalid_name": "profile_invalid_name",
    "profile_invalid_email": "profile_invalid_email",
    "profile_incorrect_password": "profile_incorrect_password",
    "profile_email_taken": "profile_email_taken",
    "profile_password_length": "profile_password_length",
    "profile_delete_failed": "profile_delete_failed",
    "profile_last_admin": "profile_last_admin",
    "profile_update_failed": "profile_update_failed",
    "not_found": "api_not_found",
    "invalid_redirect_uri": "api_invalid_redirect_uri",
    "method_not_allowed": "api_method_not_allowed",
    "invalid_client": "api_invalid_client",
    "invalid_grant": "api_invalid_grant",
    "invalid_request": "api_invalid_request",
    "unsupported_grant_type": "api_unsupported_grant_type",
    "post_not_editable": "post_not_editable",
    "invalid_scheduled_at": "invalid_scheduled_at",
    "social_app_not_configured": "social_app_not_configured",
    "social_oauth_required": "social_oauth_required",
    "invalid_social_app_config": "invalid_social_app_config"
  };
  // Compatibility with HTTP responses and persisted job messages that predate message codes.
  const LEGACY_MESSAGES = {
    ").": "label",
    "Access denied while downloading video (HTTP 403) — try updating your cookies.txt.": "access_denied_while_downloading_video_http_403_try_updating_your",
    "account not found": "account_not_found",
    "account or provider was removed": "account_or_provider_was_removed",
    "Admin": "admin",
    "admin access required": "admin_access_required",
    "This video source needs fresh cookies. Upload a Netscape cookies.txt file in Settings > Cookies.": "platform_cookies_required",
    "Age-restricted video — configure cookies.txt in Settings > Cookies.": "age_restricted_video_configure_cookies_txt_in_settings_youtube_cookies",
    "AI responded but returned no valid clips within the requested criteria": "ai_responded_but_returned_no_valid_clips_within_the_requested",
    "analysis failed": "analysis_failed",
    "Analysis started": "analysis_started",
    "Audio extraction failed.": "audio_extraction_failed",
    "Audio transcription failed.": "audio_transcription_failed",
    "Auto-render queued after AI selection": "auto_render_queued_after_ai_selection",
    "Auto-render skipped because clip selection fell back to automatic heuristic": "auto_render_skipped_because_clip_selection_fell_back_to_automatic",
    "AI could not generate clips.": "ai_could_not_generate_clips",
    "AI could not generate clips. Clips were generated automatically.": "ai_clips_generated_automatically",
    "Smart framing was unavailable. The clip was rendered with standard framing.": "render_standard_framing_fallback",
    "Automatic processing warning.": "automatic_processing_warning",
    "automatic time split without transcript (edit times or generate via AI/MCP)": "automatic_time_split_without_transcript_edit_times_or_generate_via",
    "automática": "transcript_source_automatic",
    "captions loaded": "captions_loaded",
    "Captions loaded automatically.": "captions_loaded_automatically",
    "clip not found": "clip_not_found",
    "Clip selection completed": "clip_selection_completed",
    "Configurações": "settings",
    "configure cookies.txt": "set_up_cookies_txt",
    "Continuing without transcript": "continuing_without_transcript",
    "Cookies do YouTube não configurados": "youtube_cookies_not_configured",
    "Could not download video: unknown error.": "could_not_download_video_unknown_error",
    "Could not download video.": "could_not_download_video",
    "Could not load thumbnail": "could_not_load_thumbnail",
    "This video host is not supported.": "unapproved_video_host",
    "Video URLs must use HTTPS on port 443.": "video_requires_https",
    "Enter a token label of up to 60 characters without markup.": "invalid_mcp_token_label",
    "Invalid AI provider.": "invalid_ai_provider",
    "Invalid AI model identifier.": "invalid_ai_model",
    "Invalid AI API key.": "invalid_ai_api_key",
    "Invalid AI base URL.": "invalid_ai_base_url",
    "Could not load video from this URL.": "could_not_load_video_from_this_url",
    "could not skip transcription": "could_not_skip_transcription",
    "could not sync Postiz channels": "could_not_sync_postiz_channels",
    "crop_x must be between 0.0 and 1.0": "crop_x_must_be_between_0_0_and_1_0",
    "download_concurrency must be an integer between 1 and 16": "download_concurrency_must_be_an_integer_between_1_and_16",
    "downloading video": "downloading_video_2",
    "Draft saved": "draft_saved",
    "draft saved for MCP": "draft_saved_for_mcp_2",
    "Editor": "editor",
    "Email is already registered": "email_is_already_registered",
    "empty transcript in the selected range for AI analysis": "empty_transcript_in_the_selected_range_for_ai_analysis",
    "enabled must be a boolean": "enabled_must_be_a_boolean",
    "end must be greater than start": "end_must_be_greater_than_start",
    "enter a valid http(s) URL": "enter_a_valid_http_s_url",
    "enter the OpenAI-compatible base URL": "enter_the_openai_compatible_base_url",
    "enter the Postiz API key": "enter_the_postiz_api_key",
    "enter the provider API key": "enter_the_provider_api_key",
    "enter the webhook URL": "enter_the_webhook_url",
    "Erro": "error",
    "error generating clips": "error_generating_clips",
    "error rendering clip": "error_rendering_clip",
    "error saving clip": "error_saving_clip",
    "extracting audio": "extracting_audio",
    "failed": "failed_2",
    "Failed to obtain video media": "failed_to_obtain_video_media",
    "failed to sync Postiz channels": "failed_to_sync_postiz_channels",
    "failed to test AI API": "failed_to_test_ai_api",
    "faster-whisper is not installed on the server": "faster_whisper_is_not_installed_on_the_server",
    "fetching captions": "fetching_captions",
    "fetching YouTube captions": "fetching_youtube_captions",
    "file unavailable": "file_unavailable",
    "Hashtags": "hashtags",
    "IA padrão do servidor": "default_server_ai",
    "Imported from URL": "imported_from_url",
    "incorrect email or password": "incorrect_email_or_password",
    "internal error": "internal_error",
    "Unexpected server error.": "internal_error",
    "Invalid request.": "api_invalid_request",
    "invalid AI configuration": "invalid_ai_configuration",
    "No matching cookies found for this platform": "no_matching_cookies",
    "invalid cookies": "invalid_cookies",
    "invalid cookies path": "invalid_cookies_path",
    "invalid credentials": "invalid_credentials",
    "Select at least one connected channel.": "select_connected_channel",
    "Use a Schedule & Chill API key with read, write, and publish permissions.": "schedule_n_chill_api_key_permissions",
    "Schedule & Chill returned an invalid account list.": "schedule_n_chill_invalid_account_list",
    "Choose who can view each Schedule & Chill TikTok post.": "tiktok_privacy_required",
    "Could not load TikTok posting options.": "tiktok_options_unavailable",
    "This TikTok account cannot publish right now.": "tiktok_cannot_publish",
    "The clip exceeds this TikTok account's maximum video duration.": "tiktok_duration_exceeded",
    "Schedule & Chill did not confirm the post. Check the provider before retrying.": "schedule_n_chill_post_unconfirmed",
    "could not sync channels": "could_not_sync_channels",
    "channel sync is unavailable for this provider": "channel_sync_unavailable",
    "Invalid email or password under 8 characters": "invalid_email_or_password_under_8_characters",
    "invalid OAuth parameters": "invalid_oauth_parameters",
    "Selection must be manual or ai.": "selection_must_be_manual_or_ai",
    "Choose a supported clip focus.": "choose_a_supported_clip_focus",
    "Minimum clip length must be between 5 and 600 seconds.": "clip_min_length_out_of_range",
    "Maximum clip length must be between 5 and 600 seconds.": "clip_max_length_out_of_range",
    "Maximum clip count must be a whole number between 1 and 20.": "clip_max_count_out_of_range",
    "Choose a supported transcription language.": "choose_a_supported_transcription_language",
    "Framing mode must be fill or blur.": "framing_mode_must_be_fill_or_blur",
    "Choose a supported caption style.": "choose_a_supported_caption_style",
    "Choose a supported caption size.": "choose_a_supported_caption_size",
    "Choose a supported title position.": "choose_a_supported_title_position",
    "Choose a supported title duration.": "choose_a_supported_title_duration",
    "Choose a supported title background.": "choose_a_supported_title_background",
    "Invalid request body.": "invalid_request_body",
    "invalid parameters": "invalid_parameters_2",
    "Invalid Postiz API key or missing permission": "invalid_postiz_api_key_or_missing_permission",
    "invalid redirect_uri": "invalid_redirect_uri",
    "Invalid thumbnail link": "invalid_thumbnail_link",
    "invalid URL": "invalid_url",
    "job not found": "job_not_found",
    "Local": "position",
    "Local file": "local_file_2",
    "Members-only video — configure cookies.txt from an account with access.": "members_only_video_configure_cookies_txt_from_an_account_with",
    "missing file": "missing_file",
    "No AI API key configured": "no_ai_api_key_configured",
    "No AI provider is configured. The original subtitles were kept.": "no_ai_provider_is_configured_the_original_subtitles_were_kept",
    "No connected networks found in this Postiz workspace": "no_connected_networks_found_in_this_postiz_workspace",
    "no Postiz channel selected to publish": "no_postiz_channel_selected_to_publish",
    "no transcript available to send to AI": "no_transcript_available_to_send_to_ai",
    "No transcript available to send to AI; clips generated automatically.": "no_transcript_available_to_send_to_ai_clips_generated_automatically",
    "number in hook": "number_in_hook",
    "OAuth authorization failed": "oauth_authorization_failed",
    "Obtaining video media...": "obtaining_video_media",
    "OpenAI-compatible (Groq, DeepSeek, etc.)": "openai_compatible_groq_deepseek_etc",
    "original video is not available on the server; import the video again": "original_video_is_not_available_on_the_server_import_the",
    "Original video is unavailable on the server; import it again.": "original_video_is_unavailable_on_the_server_import_it_again",
    "original video unavailable": "original_video_unavailable",
    "ou": "or",
    "Página não encontrada": "page_not_found",
    "Paste the direct link to a video or livestream, not a channel or playlist.": "paste_the_direct_link_to_a_video_or_livestream_not",
    "Paste the direct link to a video, livestream, or media file.": "paste_the_direct_link_to_a_video_livestream_or_media",
    "paused for server update; will resume on startup": "paused_for_server_update_will_resume_on_startup",
    "Pequena": "caption_size_small",
    "please sign in": "please_sign_in_2",
    "Only scheduled posts can be updated.": "post_not_editable",
    "post not found": "post_not_found",
    "post_id is required": "invalid_parameters_2",
    "scheduled_at must be a Unix timestamp in seconds": "invalid_scheduled_at",
    "title must be a string": "invalid_parameters_2",
    "description must be a string": "invalid_parameters_2",
    "POT provider unreachable": "pot_provider_unreachable",
    "POT provider URL is not configured": "pot_provider_url_is_not_configured",
    "checking video cache": "checking_video_cache",
    "downloading another media stream": "downloading_another_media_stream",
    "finalizing download": "finalizing_download",
    "verifying video file": "verifying_video_file",
    "No reusable video in cache; downloading from source": "downloading_after_cache_miss",
    "preparing download": "preparing_download",
    "preparing transcription": "preparing_transcription",
    "private or local network address not allowed": "private_or_local_network_address_not_allowed",
    "Private video — cannot download without authorized access.": "private_video_cannot_download_without_authorized_access",
    "processing": "processing_2",
    "Processing audio and captions...": "processing_audio_and_captions",
    "Processing failed": "processing_failed",
    "Processing failed on server.": "processing_failed_on_server",
    "provide at least one valid clip": "provide_at_least_one_valid_clip",
    "publish interrupted by server restart — verify before retrying": "publish_interrupted_by_server_restart_verify_before_retrying",
    "Quantidade máxima de clipes escolhidos": "maximum_number_of_clips_2",
    "queued": "queued_2",
    "queued for automatic resume": "queued_for_automatic_resume",
    "Rate limit exceeded on source platform (HTTP 429); try again shortly.": "rate_limit_exceeded_on_source_platform_http_429_try_again",
    "ready": "ready_2",
    "Ready": "ready_4",
    "Registration is disabled on this server": "registration_is_disabled_on_this_server",
    "render is not ready yet": "render_is_not_ready_yet",
    "render not found": "render_not_found",
    "render the clip before scheduling": "render_the_clip_before_scheduling",
    "render_concurrency must be an integer between 1 and 16": "render_concurrency_must_be_an_integer_between_1_and_16",
    "rendered file no longer exists": "rendered_file_no_longer_exists",
    "preparing framing input": "preparing_framing_input",
    "starting smart framing": "starting_smart_framing",
    "analyzing framing": "analyzing_framing",
    "reframing video": "reframing_video",
    "rendering": "rendering_2",
    "Requer IA configurada (não executa em heurística ou rascunho).": "requires_configured_ai_skipped_in_heuristic_or_draft_mode",
    "request blocked by origin check": "request_blocked_by_origin_check",
    "resuming clip selection": "resuming_clip_selection",
    "resuming clip selection after server restart": "resuming_clip_selection_after_server_restart",
    "resuming download": "resuming_download",
    "resuming download after server restart": "resuming_download_after_server_restart",
    "resuming transcription": "resuming_transcription",
    "resuming transcription after server restart": "resuming_transcription_after_server_restart",
    "SEG": "mon",
    "select at least one Postiz channel": "select_at_least_one_postiz_channel",
    "selecting best clips": "selecting_best_clips_2",
    "Selecting best clips...": "selecting_best_clips_3",
    "Sem": "without",
    "Server is in maintenance mode for an upcoming update; active tasks are finishing.": "server_is_in_maintenance_mode_for_an_upcoming_update_active",
    "Server is shutting down for an update; please retry shortly.": "server_is_shutting_down_for_an_update_please_retry_shortly",
    "skipped by user": "skipped_by_user",
    "skipping transcription...": "skipping_transcription_2",
    "Solicitação OAuth inválida": "invalid_oauth_request",
    "source video missing after server restart": "source_video_missing_after_server_restart",
    "strong hook word": "strong_hook_word",
    "sync is only available for Postiz": "sync_is_only_available_for_postiz",
    "TER": "tue",
    "The download exceeded the server time limit.": "the_download_exceeded_the_server_time_limit",
    "The server ran out of space while downloading the video.": "the_server_ran_out_of_space_while_downloading_the_video",
    "The source denied access to the video (HTTP 403).": "the_source_denied_access_to_the_video_http_403",
    "The translation API failed. The original subtitles were kept.": "the_translation_api_failed_the_original_subtitles_were_kept",
    "This channel or livestream is currently offline.": "this_channel_or_livestream_is_currently_offline",
    "transcribe_concurrency must be an integer between 1 and 16": "transcribe_concurrency_must_be_an_integer_between_1_and_16",
    "transcribing audio": "transcribing_audio_2",
    "transcribing audio (Whisper)": "transcribing_audio_whisper_2",
    "Transcrição": "transcription",
    "transcript is empty; no words to replace": "transcript_is_empty_no_words_to_replace",
    "Reused cached source media": "reused_cached_source_media",
    "Reused cached transcript": "reused_cached_transcript",
    "Transcript ready": "transcript_ready",
    "transcription failed": "transcription_failed",
    "Transcription skipped": "transcription_skipped",
    "Transcription skipped by user": "transcription_skipped_by_user",
    "unknown provider": "unknown_provider",
    "Unsupported URL for direct download.": "unsupported_url_for_direct_download",
    "Unsupported or invalid media file.": "unsupported_or_invalid_media_file",
    "Unsupported URL or no video found at this link.": "unsupported_url_or_no_video_found_at_this_link",
    "Unsupported URL or video downloader is unavailable on this server.": "unsupported_url_or_video_downloader_is_unavailable_on_this_server",
    "upload failed": "upload_failed",
    "uploaded video file is no longer on disk after server restart": "uploaded_video_file_is_no_longer_on_disk_after_server",
    "Video exceeds the maximum download file size allowed on the server.": "video_exceeds_the_maximum_download_file_size_allowed_on_the",
    "video file is not available on the server; import the video again": "video_file_is_not_available_on_the_server_import_the",
    "video file missing on disk after server restart": "video_file_missing_on_disk_after_server_restart",
    "video file not found on server": "video_file_not_found_on_server",
    "video has no usable audio track": "video_has_no_usable_audio_track",
    "Video is blocked in the server region.": "video_is_blocked_in_the_server_region",
    "Video is unavailable or unsupported.": "video_is_unavailable_or_unsupported",
    "Video is unavailable or was removed on the source platform.": "video_is_unavailable_or_was_removed_on_the_source_platform",
    "Video media ready": "video_media_ready",
    "video not found": "video_not_found",
    "Video not found (HTTP 404). Check that the URL is valid.": "video_not_found_http_404_check_that_the_url_is",
    "Video not found or unavailable.": "video_not_found_or_unavailable",
    "Video processing failed.": "video_processing_failed",
    "Video unavailable or invalid YouTube link.": "video_unavailable_or_invalid_youtube_link",
    "Voltar ao Cutso": "back_to_cutso",
    "Waiting for the MCP client to translate the subtitles.": "waiting_for_the_mcp_client_to_translate_the_subtitles",
    "Waiting in download queue...": "waiting_in_download_queue",
    "Waiting in transcription queue...": "waiting_in_transcription_queue",
    "YouTube required sign-in/anti-bot verification — configure or update your cookies.txt in Settings.": "youtube_required_sign_in_anti_bot_verification_configure_or_update",
    "yt-dlp is not installed on the server": "yt_dlp_is_not_installed_on_the_server",
    "This social network is not configured on the server yet.": "social_app_not_configured",
    "Connect this social network using OAuth.": "social_oauth_required",
    "Enter the OAuth Client ID.": "enter_oauth_client_id",
    "Enter the OAuth Client Secret.": "enter_oauth_client_secret",
    "Invalid or expired OAuth authorization state.": "oauth_authorization_failed",
    "Missing OAuth authorization code.": "oauth_authorization_failed",
    "Google did not return a refresh token. Revoke previous access and try connecting again.": "youtube_oauth_missing_refresh_token",
    "No Facebook Pages were found for this account.": "facebook_no_pages_found",
    "No Instagram Business or Creator account linked to your Facebook Pages was found.": "instagram_no_business_account"
  };
  const LEGACY_PATTERNS = [
    [/^downloading video \((\d+)%\)$/i, "download_progress", match => ({ percent: Number(match[1]) })],
    [/^transcribing audio \((\d+)%\)$/i, "transcription_progress", match => ({ percent: Number(match[1]) })],
    [/^Could not download video: (.+)$/, "download_error_detail", match => ({ detail: message(match[1]) })],
    [/^missing: (.+)$/, "api_missing_fields", match => ({ fields: match[1] })],
    [/^transcription timed out after (\d+)s$/, "transcription_timeout", match => ({ seconds: Number(match[1]) })],
    [/^video is still being processed \(status: (.+?)\)(?:; wait for it to finish)?$/, "video_processing_status", match => ({ status: message(match[1]) })],
    [/^failed to extract audio: (.+)$/, "audio_extraction_error_detail", match => ({ detail: match[1] })],
    [/^ffmpeg failed: (.+)$/, "ffmpeg_error_detail", match => ({ detail: match[1] })],
    [/^generated via (.+)$/, "clip_generated_via", match => ({ engine: match[1] })],
    [/^selected via (.+)$/, "clip_selected_via", match => ({ engine: match[1] })],
    [/^focus: (.+)$/, "clip_focus_detail", match => ({ focus: match[1] })],
    [/^good pace \(([\d.]+) words\/s\)$/, "clip_pace", match => ({ rate: Number(match[1]) })],
    [/^(.+?) returned no valid clips; generated clips using automatic mode\.$/, "ai_no_valid_clips", match => ({ engine: match[1] })],
    [/^(.+?) failed \((.+)\); generated clips using automatic mode\.$/, "ai_failed_with_detail", match => ({ engine: match[1], detail: message(match[2]) })],
    [/^local transcription failed: (.+) — using YouTube captions$/i, "api_transcript_captions_fallback", match => ({ detail: message(match[1]) })],
    [/^local transcription failed: (.+)$/i, "api_transcript_failed", match => ({ detail: message(match[1]) })],
    [/^(?:times|timestamps) must stay within video duration \((.+)\)$/i, "api_timestamps_outside_video_detail", match => ({ duration: match[1] })],
    [/^timestamps must stay within video duration$/i, "api_timestamps_outside_video", match => ({})],
    [/^selecting clips with (.+)$/i, "api_selecting_clips_engine", match => ({ engine: match[1] })]
  ];

  const locale = () => getLangMeta(lang).locale;
  const has = (object, key) => Object.hasOwn(object, key);
  const formatters = new Map();

  function formatter(Type, options) {
    const id = JSON.stringify([Type.name, lang, options]);
    if (!formatters.has(id)) formatters.set(id, new Type(locale(), options));
    return formatters.get(id);
  }

  function t(key, params = {}) {
    let pattern = CATALOGS[lang][key];
    if (pattern === undefined || !has(CATALOGS[lang], key)) {
      throw new Error(`Unknown translation key: ${key}`);
    }
    if (typeof pattern === "object") {
      const category = formatter(Intl.PluralRules).select(params[pattern.$plural]);
      pattern = pattern[category] ?? pattern.other;
    }
    return pattern.replace(/\{([a-z][a-z0-9_]*)\}/g, (_, name) => {
      const value = params[name];
      return typeof value === "number"
        ? formatter(Intl.NumberFormat).format(value)
        : resolve(String(value ?? ""));
    });
  }

  // Template fragments carry explicit bindings until inserted into the DOM. A
  // per-page prefix keeps user text separate from bindings, including in logs
  // and previews. Parameters are decoded only when assigning DOM text/attributes.
  const prefix = `cutso-i18n-${Math.random().toString(36).slice(2)}[`;
  const bindingPattern = new RegExp(prefix.replace("[", "\\[") + "([^\\]]+)\\]", "g");
  const bindings = new WeakMap();
  const refreshers = new WeakMap();
  const attributes = ["title", "placeholder", "aria-label", "alt"];
  const attributeSelector = attributes.map(name => `[${name}]`).join(",");

  function encode(descriptor) {
    return prefix + encodeURIComponent(JSON.stringify(descriptor)).replaceAll("'", "%27") + "]";
  }

  function ui(key, params) {
    return encode({ key, params });
  }

  function date(timestamp, options = {
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric"
  }) {
    return encode({ timestamp, options });
  }

  function resolve(value) {
    return value.replace(bindingPattern, (binding, payload) => {
      let descriptor;
      try {
        descriptor = JSON.parse(decodeURIComponent(payload));
      } catch {
        return binding;
      }
      if (has(descriptor, "timestamp")) {
        return Number.isFinite(descriptor.timestamp)
          ? formatter(Intl.DateTimeFormat, descriptor.options).format(descriptor.timestamp)
          : "—";
      }
      return t(descriptor.key, descriptor.params);
    });
  }

  function message(value) {
    if (value == null) return "";
    const raw = String(value);
    if (raw.includes(prefix)) return raw;
    const queued = raw.match(/^queued for (download|transcription|render)(?: \(position (\d+) of (\d+)\))?$/i);
    if (queued) {
      const stage = queued[1] === "download"
        ? ui("queued_for_download")
        : queued[1] === "transcription" ? ui("queued_for_transcription") : ui("queued_for_rendering");
      return queued[2]
        ? ui("queue_position_total", { stage, position: Number(queued[2]), total: Number(queued[3]) })
        : stage;
    }
    const normalized = raw.replace(/\s+/g, " ").trim();
    const key = has(LEGACY_MESSAGES, normalized) && LEGACY_MESSAGES[normalized];
    if (key) return ui(key);
    for (const [pattern, name, params] of LEGACY_PATTERNS) {
      const match = normalized.match(pattern);
      if (match) return ui(name, params(match));
    }
    return raw;
  }

  function error(err) {
    if (err == null) return "";
    if (has(ERROR_CODES, err.code)) return ui(ERROR_CODES[err.code]);
    return err.message ? message(err.message) : err.status ? ui("api_http_error", { status: err.status }) : "";
  }

  function applyBinding(node, attr, refresh = false) {
    const value = attr ? node.getAttribute(attr) : node.data;
    let records = bindings.get(node);
    let record = records?.[attr];
    if (value?.includes(prefix)) {
      if (!records) bindings.set(node, records = {});
      records[attr] = record = { source: value };
    } else if (record?.output !== value) {
      if (records) delete records[attr];
      return;
    } else if (!refresh || !record) {
      return;
    }

    const output = resolve(record.source);
    record.output = output;
    if (value !== output) {
      if (attr) node.setAttribute(attr, output);
      else node.data = output;
    }
  }

  function applyTree(root, refresh = false) {
    if (root.nodeType === Node.TEXT_NODE) {
      applyBinding(root, "", refresh);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    const applyAttributes = el => attributes.forEach(attr => applyBinding(el, attr, refresh));
    applyAttributes(root);
    root.querySelectorAll(attributeSelector).forEach(applyAttributes);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) applyBinding(walker.currentNode, "", refresh);
  }

  function onChange(element, callback) {
    element.dataset.i18nRefresh = "";
    refreshers.set(element, callback);
  }

  function applyMeta() {
    document.documentElement.lang = getLangMeta(lang).htmlLang;
    document.querySelectorAll("[data-i18n-content]").forEach(el => {
      el.content = t(el.dataset.i18nContent);
    });
  }

  // ---- Language Dropdown Menu ----
  var GLOBE_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/>' +
    '<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>' +
    "</svg>";
  var CHEVRON_SVG =
    '<svg class="lang-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<polyline points="6 9 12 15 18 9"/></svg>';

  function closeAllMenus(except) {
    document.querySelectorAll(".lang-menu").forEach(function (menu) {
      if (menu === except) return;
      var pop = menu.querySelector(".lang-pop");
      var btn = menu.querySelector(".lang-btn");
      if (pop) pop.hidden = true;
      if (btn) btn.setAttribute("aria-expanded", "false");
    });
  }

  function makeMenu() {
    var meta = getLangMeta(lang);
    var wrap = document.createElement("div");
    wrap.className = "lang-menu";
    wrap.setAttribute("data-no-i18n", "");

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lang-btn";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", t("language_menu"));
    btn.title = meta.name;
    btn.innerHTML = GLOBE_SVG + '<span class="lang-btn-code">' + meta.short + '</span>' + CHEVRON_SVG;

    var pop = document.createElement("div");
    pop.className = "lang-pop";
    pop.setAttribute("role", "listbox");
    pop.hidden = true;

    LIST.forEach(function (item) {
      var opt = document.createElement("button");
      opt.type = "button";
      opt.className = "lang-opt" + (item.code === lang ? " active" : "");
      opt.dataset.lang = item.code;
      opt.setAttribute("role", "option");
      opt.setAttribute("aria-selected", String(item.code === lang));
      opt.innerHTML = '<span>' + item.name + '</span><span class="lang-opt-code">' + item.short + '</span>';
      opt.addEventListener("click", function (e) {
        e.stopPropagation();
        pop.hidden = true;
        btn.setAttribute("aria-expanded", "false");
        setLang(item.code);
      });
      pop.appendChild(opt);
    });

    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var willOpen = pop.hidden;
      closeAllMenus(wrap);
      pop.hidden = !willOpen;
      btn.setAttribute("aria-expanded", String(willOpen));
    });

    wrap.appendChild(btn);
    wrap.appendChild(pop);
    return wrap;
  }

  function ensureMenus() {
    document.querySelectorAll(".topbar-actions,.auth-card-tools").forEach(function (host) {
      if (!host.querySelector(":scope > .lang-menu")) host.appendChild(makeMenu());
    });
  }

  function refreshMenus() {
    var meta = getLangMeta(lang);
    document.querySelectorAll(".lang-menu").forEach(function (menu) {
      var codeEl = menu.querySelector(".lang-btn-code");
      var btn = menu.querySelector(".lang-btn");
      if (codeEl) codeEl.textContent = meta.short;
      if (btn) {
        btn.title = meta.name;
        btn.setAttribute("aria-label", t("language_menu"));
      }
      menu.querySelectorAll(".lang-opt").forEach(function (opt) {
        var on = opt.dataset.lang === lang;
        opt.className = "lang-opt" + (on ? " active" : "");
        opt.setAttribute("aria-selected", String(on));
      });
    });
  }

  function setLang(code) {
    if (!SUPPORTED.includes(code) || code === lang) return;
    lang = code;
    try { localStorage.setItem(KEY, code); } catch { /* storage unavailable */ }
    applyMeta();
    applyTree(document.body, true);
    refreshMenus();
    document.querySelectorAll("[data-i18n-refresh]").forEach(el => refreshers.get(el)?.());
    window.dispatchEvent(new CustomEvent("cutso:langchange", { detail: { lang: code } }));
  }

  function start() {
    document.addEventListener("click", () => closeAllMenus(null));
    document.addEventListener("keydown", e => {
      if (e.key === "Escape") closeAllMenus(null);
    });

    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === "childList") record.addedNodes.forEach(node => applyTree(node));
        else if (record.type === "attributes") applyBinding(record.target, record.attributeName);
        else applyBinding(record.target, "");
      }
      ensureMenus();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: attributes
    });
    applyMeta();
    applyTree(document.body);
    ensureMenus();
  }

  window.CutsoI18n = { t, ui, date, resolve, message, error, onChange, locale, setLang,
    lang: () => lang, set: setLang, LIST: LIST.slice() };

  if (typeof document !== "undefined") {
    if (document.body) start();
    else document.addEventListener("DOMContentLoaded", start);
  }
})();
