// Minimal logger: everything goes to the container stdout/stderr (visible in Dokploy/docker logs).
function stamp(): string {
  return new Date().toISOString();
}

function fmt(scope: string, msg: string, extra?: unknown): string {
  const tail = extra === undefined ? "" : ` ${extra instanceof Error ? extra.message : String(extra)}`;
  return `${stamp()} [cutso:${scope}] ${msg}${tail}`;
}

export const log = {
  info(scope: string, msg: string, extra?: unknown): void {
    console.log(fmt(scope, msg, extra));
  },
  warn(scope: string, msg: string, extra?: unknown): void {
    console.warn(fmt(scope, msg, extra));
  },
  error(scope: string, msg: string, extra?: unknown): void {
    console.error(fmt(scope, msg, extra));
  },
};

/** Last useful line of an error message (stderr from yt-dlp/ffmpeg/python). */
export function lastLine(text: string, max = 300): string {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const line = lines[lines.length - 1] || "";
  return line.length > max ? line.slice(0, max) + "…" : line;
}
