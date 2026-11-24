import { GoogleGenAI, Type } from "@google/genai";
import { MAX_REEL_SECONDS } from "./config.js";
import type { SelectedClip } from "./select.js";
import type { AnalysisOptions, Transcript } from "./store.js";

// A transcrição é feita localmente (faster-whisper, ver transcribe.ts).
// O Gemini é usado SOMENTE para escolher e titular os cortes a partir do texto.
const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-4-hydrogen";

function languageName(code: string | undefined): string {
  if (!code || code === "und") return "o mesmo idioma da transcrição";
  try {
    return new Intl.DisplayNames(["pt-BR"], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
}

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
    `- Escreva título, descrição e motivo no idioma da transcrição (${languageName(transcript.language)}), com gancho forte e título curto (até 70 caracteres).`,
    `- Inclua de 3 a 5 hashtags relevantes no campo hashtags.`,
    `- Atribua uma nota (score) realista de 1.0 a 10.0.`,
    ``,
    `Transcrição com timestamps:`,
    formattedTranscript,
  ]
    .filter(Boolean)
    .join("\n");

  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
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
            title: { type: Type.STRING, description: "Título curto e atrativo no idioma da transcrição." },
            description: { type: Type.STRING, description: "Legenda pronta para publicação no idioma da transcrição." },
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
