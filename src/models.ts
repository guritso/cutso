export type UserRole = "admin" | "paid" | "user";

export interface User {
  id: number;
  email: string;
  password_hash: string;
  role?: UserRole;
  display_name?: string;
  credentials_updated_at?: number;
  created_at: number;
}

export interface ServerCookieMeta {
  cookie_count: number;
  domains: string[];
  updated_at: number;
}

export interface ConcurrencySettings {
  download_concurrency?: number;
  transcribe_concurrency?: number;
  render_concurrency?: number;
}

export interface ServerDefaultAiConfig {
  provider: AiProviderId;
  api_key: string;
  model: string;
  base_url?: string;
  updated_at: number;
}

export type SmartFramingEngine = "builtin" | "pyautoflip";

export type OAuthRegistrationMode = "disabled" | "allowlist" | "public_https";

export interface OAuthRegistrationPolicy {
  mode: OAuthRegistrationMode;
  redirect_uris: string[];
}

export type SocialOAuthProviderId = "youtube" | "tiktok" | "instagram" | "facebook";

export interface StoredSocialOAuthApp {
  client_id: string;
  client_secret: string;
  updated_at: number;
}

export interface SiteSettings {
  allow_registration: boolean;
  server_cookies?: ServerCookieMeta | null;
  concurrency?: ConcurrencySettings | null;
  default_ai?: ServerDefaultAiConfig | null;
  smart_framing_engine?: SmartFramingEngine | null;
  oauth_registration?: OAuthRegistrationPolicy;
  social_oauth_apps?: Partial<Record<SocialOAuthProviderId, StoredSocialOAuthApp>> | null;
}

export interface SmartFramingOptions {
  smart_framing?: "off" | "auto";
  face_min_height?: number;
  min_segment?: number;
}

export type LayoutSegment =
  | { from: number; to: number; mode: "fill"; crop_x: number }
  | { from: number; to: number; mode: "blur" };

export interface AnalysisOptions extends SmartFramingOptions {
  caption_language?: string;
  caption_translation_mcp?: boolean;
  trim_start?: number;
  trim_end?: number;
  focus?: string;
  custom_prompt?: string;
  min_len?: number;
  max_len?: number;
  max_clips?: number;
  mode?: "fill" | "blur";
  captions?: boolean;
  caption_style?: "yellow" | "white" | "violet";
  caption_position?: "auto" | "bottom" | "center";
  caption_size?: "sm" | "md" | "lg" | "xl";
  uppercase?: boolean;
  show_title?: boolean;
  title_position?: "top" | "center" | "bottom";
  title_duration?: "always" | "start";
  title_background?: "none" | "dark" | "accent";
  show_credits?: boolean;
  credits_text?: string;
  skip_transcription?: boolean;
  force_whisper?: boolean;
  save_as_draft?: boolean;
  auto_render_on_ai?: boolean;
}

export interface JobLogEntry {
  ts: number;
  step: "probe" | "download" | "transcribe" | "select" | "done" | "error";
  level: "info" | "warn" | "error";
  text: string;
}

export interface Video {
  id: string;
  user_id: number;
  source_url: string | null;
  youtube_id?: string;
  title: string | null;
  author: string | null;
  duration: number | null;
  resolution: string | null;
  thumbnail_url: string | null;
  thumbnail_path: string | null;
  path: string | null;
  has_real_media: boolean;
  shareable_source?: boolean;
  audio_language?: string;
  audio_selection?: string;
  options: AnalysisOptions;
  status: string;
  analysis_engine?: "ai" | "gemini" | "mcp" | "heuristic" | "pending";
  ai_label?: string | null;
  error: string | null;
  error_detail?: string | null;
  /** Nonfatal warning, such as a failed transcript after a successful download. */
  warning?: string | null;
  logs?: JobLogEntry[];
  active_job_id?: string | null;
  pending_action?: "analyze_url" | "analyze_file" | "transcribe" | null;
  resume_stage?: "downloading" | "transcribing" | "selecting" | null;
  previous_status?: string | null;
  transcribe_language?: string | null;
  created_at: number;
}

export interface ClipRenderOptions extends SmartFramingOptions {
  mode?: "fill" | "blur";
  crop_x?: number;
  captions?: boolean;
  caption_style?: "yellow" | "white" | "violet";
  caption_position?: "auto" | "bottom" | "center";
  caption_size?: "sm" | "md" | "lg" | "xl";
  uppercase?: boolean;
  show_title?: boolean;
  title_position?: "top" | "center" | "bottom";
  title_duration?: "always" | "start";
  title_background?: "none" | "dark" | "accent";
  show_credits?: boolean;
  credits_text?: string;
}

export interface Clip {
  id: string;
  video_id: string;
  title: string;
  description: string;
  hashtags: string;
  start: number;
  end: number;
  score: number;
  reason: string;
  options?: ClipRenderOptions;
  smart_framing?: SmartFramingOptions["smart_framing"];
  layout?: LayoutSegment[] | null;
  layout_key?: string;
  created_at: number;
}

export interface Render {
  id: string;
  clip_id: string;
  warnings?: string[];
  job_id?: string | null;
  path: string | null;
  options: string;
  status: string;
  error: string | null;
  size: number | null;
  duration: number | null;
  downloaded_at?: number;
  created_at: number;
}

export interface PublishingChannel {
  id: string;
  name: string;
  identifier: string;
  profile?: string;
  picture?: string;
}

export interface Account {
  id: string;
  user_id: number;
  provider: string;
  network: string | null;
  label: string;
  credentials: string;
  channels?: PublishingChannel[];
  created_at: number;
}

export interface Post {
  id: string;
  user_id: number;
  render_id: string;
  account_id: string;
  provider: string;
  network: string;
  channels?: Array<Pick<PublishingChannel, "id" | "identifier" | "name"> & { privacy_level?: string }>;
  title: string;
  description: string;
  scheduled_at: number;
  status: string;
  result: string | null;
  error: string | null;
  created_at: number;
}

export interface Job {
  id: string;
  kind: string;
  payload: string;
  user_id: number | null;
  status: string;
  progress: number;
  message: string | null;
  error: string | null;
  error_detail?: string | null;
  logs?: JobLogEntry[];
  created_at: number;
  updated_at: number;
}

export interface TranscriptWord {
  w: string;
  start: number;
  end: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  words: TranscriptWord[];
}

export interface Transcript {
  language: string;
  duration: number;
  /** Audio and Gemini are legacy transcript sources. */
  source?: "embedded" | "whisper" | "youtube" | "manual" | "none" | "gemini" | "audio";
  caption_format?: string;
  segments: TranscriptSegment[];
  shareable?: boolean;
}

export interface McpToken {
  id: string;
  user_id: number;
  label: string;
  prefix: string;
  token_hash: string;
  last_used_at: number | null;
  created_at: number;
  expires_at?: number;
  oauth_client_id?: string;
  oauth_scope?: string;
}

export interface McpSession {
  id: string;
  user_id: number;
  token_id: string | null;
  token_label: string;
  client_name: string;
  client_version: string;
  user_agent: string;
  last_tool: string | null;
  connected_at: number;
  last_seen: number;
}

export interface UserCookieMeta {
  user_id: number;
  cookie_count: number;
  domains: string[];
  updated_at: number;
}

export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  client_secret_hash: string | null;
  created_at: number;
  scope?: string;
  automatic_registration?: boolean;
  registration_expires_at?: number;
}

export interface OAuthRefreshToken {
  id: string;
  token_hash: string;
  user_id: number;
  client_id: string;
  client_name: string;
  mcp_token_id: string;
  scope: string;
  created_at: number;
  expires_at: number;
}

export type AiProviderId = "gemini" | "openai" | "anthropic" | "openrouter" | "custom";

export interface UserAiConfig {
  user_id: number;
  provider: AiProviderId;
  api_key: string;
  model: string;
  base_url?: string;
  updated_at: number;
}

export interface SessionRecord {
  token_hash: string;
  user_id: number;
  expires_at: number;
  created_at: number;
}

