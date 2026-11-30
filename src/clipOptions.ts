import { sanitizeSmartFraming } from "./smartFraming.js";
import type { Clip, ClipRenderOptions, Video } from "./store.js";

export function sanitizeClipOptions(
  raw: Record<string, unknown>,
  base?: ClipRenderOptions
): ClipRenderOptions {
  const out: ClipRenderOptions = { ...(base || {}) };
  sanitizeSmartFraming(raw, out);
  if (raw.mode !== undefined && raw.mode !== null) {
    const mode = String(raw.mode);
    if (!["fill", "blur"].includes(mode)) {
      throw new Error("Framing mode must be fill or blur.");
    }
    out.mode = mode as "fill" | "blur";
  }
  if (raw.caption_style !== undefined && raw.caption_style !== null) {
    const cs = String(raw.caption_style);
    if (!["yellow", "white", "violet"].includes(cs)) {
      throw new Error("Choose a supported caption style.");
    }
    out.caption_style = cs as "yellow" | "white" | "violet";
  }
  if (raw.caption_position != null) {
    const position = raw.caption_position;
    if (position !== "auto" && position !== "bottom" && position !== "center") {
      throw new Error("invalid caption_position");
    }
    out.caption_position = position;
  }
  if (raw.caption_size !== undefined && raw.caption_size !== null) {
    const csz = String(raw.caption_size);
    if (!["sm", "md", "lg", "xl"].includes(csz)) {
      throw new Error("Choose a supported caption size.");
    }
    out.caption_size = csz as "sm" | "md" | "lg" | "xl";
  }
  if (raw.title_position !== undefined && raw.title_position !== null) {
    const tp = String(raw.title_position);
    if (!["top", "center", "bottom"].includes(tp)) {
      throw new Error("Choose a supported title position.");
    }
    out.title_position = tp as "top" | "center" | "bottom";
  }
  if (raw.title_duration !== undefined && raw.title_duration !== null) {
    const td = String(raw.title_duration);
    if (!["always", "start"].includes(td)) {
      throw new Error("Choose a supported title duration.");
    }
    out.title_duration = td as "always" | "start";
  }
  if (raw.title_background !== undefined && raw.title_background !== null) {
    const tb = String(raw.title_background);
    if (!["none", "dark", "accent"].includes(tb)) {
      throw new Error("Choose a supported title background.");
    }
    out.title_background = tb as "none" | "dark" | "accent";
  }
  if (raw.crop_x !== undefined && raw.crop_x !== null) {
    const cx = Number(raw.crop_x);
    if (!Number.isFinite(cx) || cx < 0 || cx > 1) {
      throw new Error("crop_x must be between 0.0 and 1.0");
    }
    out.crop_x = cx;
  }
  if (raw.captions !== undefined && raw.captions !== null) {
    out.captions = Boolean(raw.captions);
  }
  if (raw.uppercase !== undefined && raw.uppercase !== null) {
    out.uppercase = Boolean(raw.uppercase);
  }
  if (raw.show_title !== undefined && raw.show_title !== null) {
    out.show_title = Boolean(raw.show_title);
  }
  if (raw.show_credits !== undefined && raw.show_credits !== null) {
    out.show_credits = Boolean(raw.show_credits);
  }
  if (raw.credits_text !== undefined && raw.credits_text !== null) {
    out.credits_text = String(raw.credits_text).trim().slice(0, 80);
  }
  return out;
}

export function resolveClipCreditsText(video: Video, explicit?: string): string {
  const custom = String(explicit || "").trim().slice(0, 80);
  if (custom) return custom;
  const author = String(video.author || "").trim();
  const generic = ["imported from url", "importado por link", "local file", "arquivo local", "link externo", "external link"];
  if (author && !generic.includes(author.toLowerCase())) {
    return `Credits: ${author}`.slice(0, 80);
  }
  return "";
}

export function clipView(clip: Clip, video?: Video): Clip {
  const { layout_key, ...fields } = clip;
  return {
    ...fields,
    smart_framing: clip.options?.smart_framing ?? video?.options.smart_framing ?? "off",
    layout: clip.layout ?? null,
  };
}
