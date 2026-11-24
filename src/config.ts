import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DATA_DIR = path.resolve(
  process.env.CUTSO_DATA || path.join(os.tmpdir(), "cutso-data")
);
export const VIDEOS_DIR = path.join(DATA_DIR, "videos");
export const RENDERS_DIR = path.join(DATA_DIR, "renders");
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");

// Transcrição local com faster-whisper (CPU). Nenhuma API externa é usada.
export const WHISPER_MODEL = process.env.CUTSO_WHISPER_MODEL || "small";
export const WHISPER_THREADS = Number(
  process.env.CUTSO_WHISPER_THREADS || os.cpus().length || 2
);
// "auto" detecta o idioma do áudio; ou force um código como "pt", "en", "es".
export const WHISPER_LANGUAGE = process.env.CUTSO_WHISPER_LANGUAGE || "auto";
export const WHISPER_BEAM = Math.max(1, Number(process.env.CUTSO_WHISPER_BEAM || 5));
// Pasta dos modelos (no Docker já vem baixado dentro da imagem).
export const WHISPER_DIR =
  process.env.CUTSO_WHISPER_DIR || path.join(DATA_DIR, "models");
// Tempo máximo (s) por transcrição; 0 = automático (proporcional à duração).
export const WHISPER_TIMEOUT = Number(process.env.CUTSO_WHISPER_TIMEOUT || 0);
export const PYTHON_BIN = process.env.CUTSO_PYTHON || "python3";
export const COOKIES_FILE = process.env.CUTSO_COOKIES || "";

// Reels do Instagram/Facebook aceitam no máximo 90 s.
export const MAX_REEL_SECONDS = 89.0;

export const SECRET_KEY = process.env.CUTSO_SECRET_KEY || "";
export const PORT = 3000;
export const PUBLIC_URL = (
  process.env.CUTSO_PUBLIC_URL || `http://localhost:${PORT}`
).replace(/\/+$/, "");

export function ensureDirs(): void {
  for (const dir of [DATA_DIR, VIDEOS_DIR, RENDERS_DIR, UPLOADS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
