import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GoogleGenAI, Type } from "@google/genai";
import { MAX_REEL_SECONDS } from "./config.js";
import type { SelectedClip } from "./select.js";
import type { AnalysisOptions, Transcript, TranscriptSegment } from "./store.js";

const execFileAsync = promisify(execFile);

const FOCUS_LABELS: Record<string, string> = {
  viral: "ganchos curtos, perguntas diretas, frases de impacto e alta retenção",
  humor: "momentos engraçados, reações espontâneas e histórias leves",
  podcast: "blocos completos de pergunta e resposta com contexto fechado",
  dicas: "explicações práticas, passo a passo e aprendizados aplicáveis",
  polemicas: "opiniões fortes, contrastes, debates e afirmações ousadas",
  custom: "trechos alinhados exatamente ao tema pedido pelo usuário",
};

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function splitSentences(text: string): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const raw = cleaned.match(/[^.!?…]+[.!?…]?/g) ?? [cleaned];
  const out: string[] = [];
  for (const s of raw) {
    const t = s.trim();
    if (!t) continue;
    if (out.length > 0 && t.split(/\s+/).length < 3) {
      out[out.length - 1] = `${out[out.length - 1]} ${t}`;
    } else {
      out.push(t);
    }
  }
  return out;
}

export async function transcribeAudioWithGemini(
  videoPath: string,
  duration: number,
  speechRanges: Array<{ start: number; end: number }>
): Promise<Transcript | null> {
  const ai = getGeminiClient();
  if (!ai) return null;

  const tmpAudio = path.join(os.tmpdir(), `cutso-tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`);
  try {
    // Cap extracted audio sample at 20 minutes to keep inline payload compact
    const analyzeDur = Math.min(Math.max(duration, 1), 1200);
    await execFileAsync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-t",
      analyzeDur.toFixed(2),
      "-i",
      videoPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-b:a",
      "24k",
      tmpAudio,
    ]);
    if (!fs.existsSync(tmpAudio)) return null;
    const stat = fs.statSync(tmpAudio);
    if (stat.size < 200 || stat.size > 18 * 1024 * 1024) return null;

    const base64Audio = fs.readFileSync(tmpAudio).toString("base64");
    const response = await ai.models.generateContent({
      model: "gemini-3.5-transcribe",
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: "audio/mp3",
              data: base64Audio,
            },
          },
          { text: "Transcribe this audio accurately with punctuation." },
        ],
      },
    });

    const rawText = (response.text ?? "").trim();
    if (!rawText) return null;

    const sentences = splitSentences(rawText);
    if (sentences.length === 0) return null;

    const activeRanges =
      speechRanges.length > 0
        ? speechRanges
        : [{ start: 0, end: Math.max(duration, 5) }];
    const totalSpeechDur = activeRanges.reduce((acc, r) => acc + Math.max(0.2, r.end - r.start), 0);
    const totalChars = sentences.reduce((acc, s) => acc + s.length, 0) || 1;

    // Helper to map [0..totalSpeechDur] offset onto active speech windows
    const mapSpeechTime = (offset: number): number => {
      let rem = Math.max(0, Math.min(offset, totalSpeechDur));
      for (const r of activeRanges) {
        const len = Math.max(0.2, r.end - r.start);
        if (rem <= len) return r.start + rem;
        rem -= len;
      }
      return activeRanges[activeRanges.length - 1].end;
    };

    const segments: TranscriptSegment[] = [];
    let charCursor = 0;
    for (const s of sentences) {
      const startOff = (charCursor / totalChars) * totalSpeechDur;
      charCursor += s.length;
      const endOff = (charCursor / totalChars) * totalSpeechDur;
      const start = Math.round(mapSpeechTime(startOff) * 100) / 100;
      const end = Math.max(start + 0.4, Math.round(mapSpeechTime(endOff) * 100) / 100);
      const wordsArr = s.split(/\s+/).filter(Boolean);
      const wDur = (end - start) / Math.max(wordsArr.length, 1);
      segments.push({
        start,
        end,
        text: s,
        words: wordsArr.map((w, idx) => ({
          w,
          start: start + idx * wDur,
          end: start + (idx + 1) * wDur,
        })),
      });
    }

    return {
      language: "pt",
      duration: Math.max(duration, segments[segments.length - 1]?.end ?? duration),
      source: "gemini",
      segments,
    };
  } catch {
    return null;
  } finally {
    fs.rmSync(tmpAudio, { force: true });
  }
}

export async function selectClipsWithGemini(
  transcript: Transcript,
  videoMeta: { title?: string | null; author?: string | null; duration?: number | null },
  opts: AnalysisOptions = {}
): Promise<SelectedClip[]> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error("GEMINI_API_KEY não configurada no servidor");
  }

  const totalDur = Math.max(10, Number(videoMeta.duration || transcript.duration || 120));
  const trimStart = Math.max(0, Number(opts.trim_start ?? 0));
  const trimEnd =
    typeof opts.trim_end === "number" && opts.trim_end > trimStart
      ? Math.min(totalDur, opts.trim_end)
      : totalDur;
  const minLen = Math.max(5, Number(opts.min_len ?? 20));
  const rawMax = Number(opts.max_len ?? 75);
  const maxLen = rawMax <= MAX_REEL_SECONDS ? Math.min(rawMax, MAX_REEL_SECONDS) : rawMax;
  const maxClips = Math.min(15, Math.max(1, Number(opts.max_clips ?? 8)));
  const focusDesc = FOCUS_LABELS[opts.focus || "viral"] || FOCUS_LABELS.viral;
  const customPrompt = (opts.custom_prompt || "").trim();

  const relevantSegments = (transcript.segments ?? []).filter(
    (s) => s.end > trimStart && s.start < trimEnd
  );
  if (relevantSegments.length === 0) {
    throw new Error("transcrição vazia no trecho selecionado para análise por IA");
  }

  const formattedTranscript = relevantSegments
    .slice(0, 450)
    .map((s) => `[${s.start.toFixed(1)}s - ${s.end.toFixed(1)}s] ${s.text}`)
    .join("\n");

  const prompt = [
    `Analise a transcrição do vídeo "${videoMeta.title || "Vídeo"}" (${videoMeta.author || "Criador"}) e selecione até ${maxClips} melhores cortes verticais (Reels/Shorts/TikTok).`,
    `Regras obrigatórias:`,
    `- Intervalo permitido: apenas entre ${trimStart.toFixed(1)}s e ${trimEnd.toFixed(1)}s.`,
    `- Duração de cada corte (end - start): entre ${minLen}s e ${maxLen}s (nunca ultrapassar o intervalo).`,
    `- Os cortes não podem se sobrepor significativamente entre si.`,
    `- Foco editorial: ${focusDesc}.`,
    customPrompt ? `- Instrução personalizada do usuário: ${customPrompt}` : "",
    `- Escreva título, descrição e motivo em português do Brasil (pt-BR), com gancho forte e título curto (até 70 caracteres).`,
    `- Inclua de 3 a 5 hashtags relevantes no campo hashtags.`,
    `- Atribua uma nota (score) realista de 1.0 a 10.0.`,
    ``,
    `Transcrição com timestamps:`,
    formattedTranscript,
  ]
    .filter(Boolean)
    .join("\n");

  const response = await ai.models.generateContent({
    model: "gemini-4-hydrogen",
    contents: prompt,
    config: {
      systemInstruction:
        "Você é um editor sênior de vídeos curtos virais (Reels, TikTok, Shorts). Responda estritamente no esquema JSON solicitado usando timestamps reais da transcrição fornecida.",
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            start: { type: Type.NUMBER, description: "Início do corte em segundos." },
            end: { type: Type.NUMBER, description: "Fim do corte em segundos." },
            score: { type: Type.NUMBER, description: "Nota de potencial viral de 0 a 10." },
            title: { type: Type.STRING, description: "Título curto e atrativo em pt-BR." },
            description: { type: Type.STRING, description: "Legenda pronta para publicação em pt-BR." },
            hashtags: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Lista de 3 a 5 hashtags começando com #.",
            },
            reason: { type: Type.STRING, description: "Motivo editorial da escolha do corte." },
          },
          required: ["start", "end", "score", "title", "description", "hashtags", "reason"],
        },
      },
    },
  });

  const rawJson = (response.text ?? "[]").trim();
  const parsed = JSON.parse(rawJson) as Array<{
    start?: number;
    end?: number;
    score?: number;
    title?: string;
    description?: string;
    hashtags?: string[];
    reason?: string;
  }>;

  const valid: SelectedClip[] = [];
  for (const item of Array.isArray(parsed) ? parsed : []) {
    const start = Math.max(trimStart, Math.min(trimEnd - 5, Number(item.start ?? trimStart)));
    let end = Math.min(trimEnd, Number(item.end ?? start + minLen));
    if (end - start < 5) end = Math.min(trimEnd, start + Math.min(minLen, trimEnd - start));
    if (end - start > maxLen) end = Math.min(trimEnd, start + maxLen);
    if (end - start < 4) continue;

    const tags = (Array.isArray(item.hashtags) ? item.hashtags : ["#cutso", "#reels"])
      .map((t) => String(t).trim())
      .filter(Boolean)
      .map((t) => (t.startsWith("#") ? t : `#${t}`))
      .slice(0, 6);

    valid.push({
      start: Math.round(start * 100) / 100,
      end: Math.round(end * 100) / 100,
      score: Math.round(Math.max(1, Math.min(10, Number(item.score ?? 8))) * 10) / 10,
      title: String(item.title || "Corte selecionado por IA").slice(0, 90),
      description: String(item.description || "").slice(0, 260),
      hashtags: tags.length ? tags : ["#cutso", "#shorts"],
      reason: String(item.reason || "selecionado via Gemini AI").slice(0, 180),
    });
  }

  return valid.sort((a, b) => b.score - a.score).slice(0, maxClips);
}
