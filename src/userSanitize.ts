import type { Render } from "./store.js";

const INTERNAL_TOOL_PATTERN =
  /(yt-dlp|faster-whisper|whisper|bgutil|ffprobe|ffmpeg|opencv|POT provider|ENOENT|EACCES|spawn |\/tmp\/|\/app\/|cookies_u\d+|Traceback \(most recent call last\)|ModuleNotFoundError|API_KEY_INVALID|API key not valid)/i;

export function sanitizeMessageForUser(msg: string | null | undefined): string | null {
  if (!msg) return null;
  let s = String(msg).trim();
  if (!s) return null;
  s = s.replace(/\s*\(Whisper\)/gi, "");
  if (/^selecting clips with .+$/i.test(s)) return "selecting best clips";
  if (/^fetching YouTube captions$/i.test(s)) return "fetching captions";
  if (/^YouTube captions loaded$/i.test(s)) return "captions loaded";
  if (/^resuming download after server restart$/i.test(s)) return "resuming download";
  if (/^resuming transcription after server restart$/i.test(s)) return "resuming transcription";
  if (/^resuming clip selection after server restart$/i.test(s)) return "resuming clip selection";
  if (/^paused for server update; will resume on startup$/i.test(s)) return "queued";
  if (INTERNAL_TOOL_PATTERN.test(s)) return "processing";
  return s;
}

export function sanitizeErrorForUser(err: string | null | undefined): string | null {
  if (!err) return null;
  const s = String(err).trim();
  if (!s) return null;
  if (/^Could not download video:/i.test(s)) return "Could not download video.";
  if (/^local transcription failed:/i.test(s)) return "Audio transcription failed.";
  if (/^ffmpeg failed:/i.test(s)) return "Video processing failed.";
  if (/^failed to extract audio:/i.test(s)) return "Audio extraction failed.";
  if (INTERNAL_TOOL_PATTERN.test(s)) return "Processing failed on server.";
  return s;
}

export function sanitizeWarningForUser(warn: string | null | undefined): string | null {
  if (!warn) return null;
  const parts = String(warn)
    .replace(
      /(^| · )(?:(?! · )[\s\S])+? failed \([\s\S]*?\); generated clips using automatic mode\.(?= · |$)/gi,
      "$1AI could not generate clips. Clips were generated automatically."
    )
    .split(" · ")
    .map((part) => {
      const p = part.trim();
      if (!p) return null;
      if (/^local transcription failed:/i.test(p)) {
        return /using YouTube captions/i.test(p)
          ? "Captions loaded automatically."
          : "Audio transcription failed.";
      }
      if (/video file missing on disk after server restart/i.test(p)) {
        return "Original video is unavailable on the server; import it again.";
      }
      if (INTERNAL_TOOL_PATTERN.test(p)) return "Automatic processing warning.";
      return p;
    })
    .filter((p): p is string => Boolean(p));
  return parts.length ? parts.join(" · ") : null;
}

export function getRenderWarnings(render: Render, includeDetails: boolean): string[] {
  const warnings = render.warnings ?? [];
  if (includeDetails) return warnings;
  return [...new Set(warnings.map((warning) =>
    /^smart_framing (?:indisponível|unavailable):/i.test(warning.trim())
      ? "Smart framing was unavailable. The clip was rendered with standard framing."
      : "Automatic processing warning."
  ))];
}

export function getAiGenerationError(error: string | null, includeDetails: boolean): string | null {
  return error && !includeDetails ? "AI could not generate clips." : error;
}
