import { GoogleGenAI, Type } from "@google/genai";
import { assertSafeExternalUrl, fetchPublicUrl } from "./net.js";
import { decryptSecret, encryptSecret } from "./secrets.js";
import type { SelectedClip } from "./select.js";
import { db, now, type AiProviderId, type AnalysisOptions, type Transcript } from "./store.js";

export interface AiProviderDescriptor {
  id: AiProviderId;
  name: string;
  default_model: string;
  models: string[];
  needs_base_url: boolean;
  base_url_placeholder?: string;
}

export const AI_PROVIDERS: AiProviderDescriptor[] = [
  {
    id: "gemini",
    name: "Google Gemini",
    default_model: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-4-hydrogen"],
    needs_base_url: false,
  },
  {
    id: "openai",
    name: "OpenAI",
    default_model: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini"],
    needs_base_url: false,
  },
  {
    id: "anthropic",
    name: "Anthropic Claude",
    default_model: "claude-sonnet-4-20250514",
    models: ["claude-sonnet-4-20250514", "claude-3-5-haiku-latest"],
    needs_base_url: false,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    default_model: "google/gemini-2.5-flash",
    models: ["google/gemini-2.5-flash", "openai/gpt-4o-mini", "anthropic/claude-sonnet-4"],
    needs_base_url: false,
  },
  {
    id: "custom",
    name: "OpenAI-compatible (Groq, DeepSeek, etc.)",
    default_model: "llama-3.3-70b-versatile",
    models: ["llama-3.3-70b-versatile", "deepseek-chat"],
    needs_base_url: true,
    base_url_placeholder: "https://api.groq.com/openai/v1",
  },
];

const PROVIDER_BY_ID = new Map<AiProviderId, AiProviderDescriptor>(
  AI_PROVIDERS.map((p) => [p.id, p])
);

export interface ResolvedAiConfig {
  provider: AiProviderId;
  provider_name: string;
  api_key: string;
  model: string;
  base_url?: string;
  source: "web" | "server";
  updated_at?: number;
}

export function maskSecret(key: string): string {
  const s = key.trim();
  if (!s) return "";
  if (s.length <= 8) return "••••" + s.slice(-2);
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function getServerDefaultAiConfig(): ResolvedAiConfig | null {
  const panelCfg = db.siteSettings?.default_ai;
  const apiKey = panelCfg?.api_key ? decryptSecret(panelCfg.api_key, "ai-api-key").trim() : "";
  if (panelCfg && apiKey) {
    const desc = PROVIDER_BY_ID.get(panelCfg.provider) || AI_PROVIDERS[0];
    return {
      provider: desc.id,
      provider_name: desc.name,
      api_key: apiKey,
      model: (panelCfg.model || "").trim() || desc.default_model,
      base_url: panelCfg.base_url?.trim() || undefined,
      source: "server",
      updated_at: panelCfg.updated_at,
    };
  }
  return null;
}

export function resolveAiConfig(userId?: number): ResolvedAiConfig | null {
  if (typeof userId === "number") {
    const saved = db.userAiConfigs.get(userId);
    const apiKey = saved?.api_key ? decryptSecret(saved.api_key, "ai-api-key").trim() : "";
    if (saved && apiKey) {
      const desc = PROVIDER_BY_ID.get(saved.provider) || AI_PROVIDERS[0];
      return {
        provider: desc.id,
        provider_name: desc.name,
        api_key: apiKey,
        model: saved.model.trim() || desc.default_model,
        base_url: saved.base_url?.trim() || undefined,
        source: "web",
        updated_at: saved.updated_at,
      };
    }
  }
  return getServerDefaultAiConfig();
}

export function isAiConfigured(userId?: number): boolean {
  return resolveAiConfig(userId) !== null;
}

export function isGeminiConfigured(userId?: number): boolean {
  return isAiConfigured(userId);
}

export function getUserAiPublicInfo(userId?: number, includeServerDetails = false) {
  const cfg = resolveAiConfig(userId);
  if (!cfg) {
    return {
      configured: false,
      source: "none" as const,
      provider: "gemini" as AiProviderId,
      provider_name: "Google Gemini",
      model: "gemini-2.5-flash",
      base_url: "",
      api_key_hint: "",
      engine_label: "",
      updated_at: null as number | null,
      providers: AI_PROVIDERS,
    };
  }
  if (cfg.source === "server" && !includeServerDetails) {
    return {
      configured: true,
      source: "server" as const,
      provider: "gemini" as AiProviderId,
      provider_name: "Server default AI",
      model: "",
      base_url: "",
      api_key_hint: "",
      engine_label: "Server default AI",
      updated_at: null as number | null,
      providers: AI_PROVIDERS,
    };
  }
  return {
    configured: true,
    source: cfg.source,
    provider: cfg.provider,
    provider_name: cfg.provider_name,
    model: cfg.model,
    base_url: cfg.base_url || "",
    api_key_hint: maskSecret(cfg.api_key),
    engine_label: `${cfg.provider_name} · ${cfg.model}`,
    updated_at: cfg.updated_at ?? null,
    providers: AI_PROVIDERS,
  };
}

export function getAdminDefaultAiPublicInfo() {
  const cfg = getServerDefaultAiConfig();
  if (!cfg) {
    return {
      configured: false,
      source: "none" as const,
      provider: "gemini" as AiProviderId,
      provider_name: "Google Gemini",
      model: "gemini-2.5-flash",
      base_url: "",
      api_key_hint: "",
      engine_label: "",
      updated_at: null as number | null,
      providers: AI_PROVIDERS,
    };
  }
  return {
    configured: true,
    source: cfg.source,
    provider: cfg.provider,
    provider_name: cfg.provider_name,
    model: cfg.model,
    base_url: cfg.base_url || "",
    api_key_hint: maskSecret(cfg.api_key),
    engine_label: `${cfg.provider_name} · ${cfg.model}`,
    updated_at: cfg.updated_at ?? null,
    providers: AI_PROVIDERS,
  };
}

function normalizeProvider(raw: unknown): AiProviderId {
  const p = (raw == null || raw === "" ? "gemini" : typeof raw === "string" ? raw.trim().toLowerCase() : "") as AiProviderId;
  if (!PROVIDER_BY_ID.has(p)) throw new Error("Invalid AI provider.");
  return p;
}

function validateAiModel(model: string): string {
  if (!/^[a-z0-9][a-z0-9._:/@+-]{0,119}$/i.test(model)) throw new Error("Invalid AI model identifier.");
  return model;
}

function readAiApiKey(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw !== "string" || raw.length > 4096 || /[<>\x00-\x1f\x7f]/.test(raw)) {
    throw new Error("Invalid AI API key.");
  }
  return raw.trim();
}

function normalizeAiBaseUrl(raw: string): string {
  if (raw.length > 2000 || /[<>\s]/.test(raw)) throw new Error("Invalid AI base URL.");
  const url = assertSafeExternalUrl(raw);
  if (url.search || url.hash) throw new Error("Invalid AI base URL.");
  return url.href.replace(/\/+$/, "");
}

function fetchCustomAi(url: string, init: Parameters<typeof fetchPublicUrl>[1]): Promise<Response> {
  return fetchPublicUrl(url, init, assertSafeExternalUrl, 0);
}

function buildValidatedAiInput(
  input: { provider?: unknown; api_key?: unknown; model?: unknown; base_url?: unknown },
  existing: { provider: AiProviderId; api_key: string; model: string; base_url?: string } | null | undefined
): { provider: AiProviderId; api_key: string; model: string; base_url?: string } {
  const provider = normalizeProvider(input.provider);
  const desc = PROVIDER_BY_ID.get(provider)!;

  const rawKey = readAiApiKey(input.api_key);
  const existingKey = existing?.provider === provider && existing.api_key
    ? decryptSecret(existing.api_key, "ai-api-key")
    : "";
  const apiKey = rawKey || existingKey;
  if (!apiKey) {
    throw new Error("enter the provider API key");
  }

  if (input.model != null && typeof input.model !== "string") throw new Error("Invalid AI model identifier.");
  const model = validateAiModel(input.model?.trim() || desc.default_model);

  let baseUrl: string | undefined;
  if (provider === "custom") {
    const rawUrl = typeof input.base_url === "string" ? input.base_url.trim() : "";
    if (!rawUrl) {
      throw new Error("enter the OpenAI-compatible base URL");
    }
    baseUrl = normalizeAiBaseUrl(rawUrl);
  }

  return {
    provider,
    api_key: apiKey,
    model,
    base_url: baseUrl,
  };
}

export function saveUserAiConfig(
  userId: number,
  input: { provider?: unknown; api_key?: unknown; model?: unknown; base_url?: unknown }
) {
  const validated = buildValidatedAiInput(input, db.userAiConfigs.get(userId));
  db.userAiConfigs.set(userId, {
    user_id: userId,
    ...validated,
    api_key: encryptSecret(validated.api_key, "ai-api-key"),
    updated_at: now(),
  });
  return getUserAiPublicInfo(userId);
}

export function deleteUserAiConfig(userId: number): void {
  db.userAiConfigs.delete(userId);
}

export function saveServerDefaultAiConfig(
  input: { provider?: unknown; api_key?: unknown; model?: unknown; base_url?: unknown }
) {
  const current = db.siteSettings;
  const validated = buildValidatedAiInput(input, current.default_ai);
  db.settings.set(1, {
    ...current,
    default_ai: {
      ...validated,
      api_key: encryptSecret(validated.api_key, "ai-api-key"),
      updated_at: now(),
    },
  });
  return getAdminDefaultAiPublicInfo();
}

export function deleteServerDefaultAiConfig() {
  const current = db.siteSettings;
  db.settings.set(1, {
    ...current,
    default_ai: null,
  });
  return getAdminDefaultAiPublicInfo();
}

function resolveOpenAiEndpoint(provider: AiProviderId, baseUrl?: string): string {
  if (provider === "openai") return "https://api.openai.com/v1/chat/completions";
  if (provider === "openrouter") return "https://openrouter.ai/api/v1/chat/completions";
  const clean = normalizeAiBaseUrl(baseUrl || "");
  return clean.endsWith("/chat/completions") ? clean : `${clean}/chat/completions`;
}

async function runAiConnectivityTest(
  saved: ResolvedAiConfig | null,
  candidate?: { provider?: unknown; api_key?: unknown; model?: unknown; base_url?: unknown }
): Promise<{ ok: true; provider: AiProviderId; model: string; latency_ms: number }> {
  const provider = candidate?.provider ? normalizeProvider(candidate.provider) : (saved?.provider || "gemini");
  const desc = PROVIDER_BY_ID.get(provider)!;
  const rawKey = readAiApiKey(candidate?.api_key);
  const apiKey = rawKey || (saved && (!candidate?.provider || saved.provider === provider) ? saved.api_key : "");
  if (!apiKey) throw new Error("enter the provider API key");
  if (candidate?.model != null && typeof candidate.model !== "string") throw new Error("Invalid AI model identifier.");
  const model = validateAiModel(candidate?.model?.trim() || (saved?.provider === provider ? saved.model : "") || desc.default_model);
  const baseUrl =
    provider === "custom"
      ? (typeof candidate?.base_url === "string" && candidate.base_url.trim()) || saved?.base_url || ""
      : undefined;

  const t0 = Date.now();
  if (provider === "gemini") {
    const ai = new GoogleGenAI({ apiKey });
    await ai.models.generateContent({
      model,
      contents: "Reply OK",
      config: { maxOutputTokens: 8 },
    });
  } else if (provider === "anthropic") {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 8,
        messages: [{ role: "user", content: "Reply OK" }],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Anthropic (${res.status}): ${(await res.text()).slice(0, 220)}`);
    }
  } else {
    const endpoint = resolveOpenAiEndpoint(provider, baseUrl);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };
    if (provider === "openrouter") {
      headers["X-Title"] = "Cutso";
    }
    const send = provider === "custom" ? fetchCustomAi : fetch;
    const res = await send(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 8,
        messages: [{ role: "user", content: "Reply OK" }],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`${desc.name} (${res.status}): ${(await res.text()).slice(0, 220)}`);
    }
  }

  return { ok: true, provider, model, latency_ms: Date.now() - t0 };
}

export async function testUserAiConfig(
  userId: number,
  candidate?: { provider?: unknown; api_key?: unknown; model?: unknown; base_url?: unknown }
): Promise<{ ok: true; provider: AiProviderId; model: string; latency_ms: number }> {
  const userCfg = db.userAiConfigs.get(userId);
  const apiKey = userCfg?.api_key ? decryptSecret(userCfg.api_key, "ai-api-key").trim() : "";
  const saved: ResolvedAiConfig | null = userCfg && apiKey
    ? {
        provider: (PROVIDER_BY_ID.get(userCfg.provider) || AI_PROVIDERS[0]).id,
        provider_name: (PROVIDER_BY_ID.get(userCfg.provider) || AI_PROVIDERS[0]).name,
        api_key: apiKey,
        model: userCfg.model.trim() || (PROVIDER_BY_ID.get(userCfg.provider) || AI_PROVIDERS[0]).default_model,
        base_url: userCfg.base_url?.trim() || undefined,
        source: "web",
        updated_at: userCfg.updated_at,
      }
    : null;
  return runAiConnectivityTest(saved, candidate);
}

export async function testServerDefaultAiConfig(
  candidate?: { provider?: unknown; api_key?: unknown; model?: unknown; base_url?: unknown }
): Promise<{ ok: true; provider: AiProviderId; model: string; latency_ms: number }> {
  return runAiConnectivityTest(getServerDefaultAiConfig(), candidate);
}

function languageName(code: string | undefined): string {
  if (!code || code === "und") return "the same language as the transcript";
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
}

const FOCUS_LABELS: Record<string, string> = {
  viral: "short hooks, direct questions, punchy lines and high retention",
  humor: "funny moments, spontaneous reactions and light stories",
  podcast: "complete Q&A story blocks with self-contained context",
  dicas: "practical explanations, step-by-step guides and actionable takeaways",
  polemicas: "strong opinions, contrasts, debates and bold statements",
  custom: "moments matching the exact topic requested by the user",
};

interface RawClipCandidate {
  start?: number;
  end?: number;
  score?: number;
  title?: string;
  description?: string;
  hashtags?: string[] | string;
  reason?: string;
}

function parseClipsFromModelOutput(rawText: string): RawClipCandidate[] {
  let clean = rawText.trim();
  const fence = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) clean = fence[1].trim();

  const tryParse = (str: string): unknown => {
    try {
      return JSON.parse(str);
    } catch {
      return null;
    }
  };

  let parsed = tryParse(clean);
  if (!parsed) {
    const firstObj = clean.indexOf("{");
    const firstArr = clean.indexOf("[");
    if (firstArr >= 0 && (firstObj === -1 || firstArr < firstObj)) {
      const lastArr = clean.lastIndexOf("]");
      if (lastArr > firstArr) parsed = tryParse(clean.slice(firstArr, lastArr + 1));
    } else if (firstObj >= 0) {
      const lastObj = clean.lastIndexOf("}");
      if (lastObj > firstObj) parsed = tryParse(clean.slice(firstObj, lastObj + 1));
    }
  }

  if (Array.isArray(parsed)) return parsed as RawClipCandidate[];
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const list = obj.clips || obj.items || obj.data || obj.results;
    if (Array.isArray(list)) return list as RawClipCandidate[];
  }
  return [];
}

export async function selectClipsWithAI(
  transcript: Transcript,
  videoMeta: { title?: string | null; author?: string | null; duration?: number | null },
  opts: AnalysisOptions = {},
  userId?: number
): Promise<{ clips: SelectedClip[]; provider: AiProviderId; engineLabel: string }> {
  const cfg = resolveAiConfig(userId);
  if (!cfg) {
    throw new Error("No AI API key configured");
  }

  const totalDur = Math.max(10, Number(videoMeta.duration || transcript.duration || 120));
  const trimStart = Math.max(0, Number(opts.trim_start ?? 0));
  const trimEnd =
    typeof opts.trim_end === "number" && opts.trim_end > trimStart
      ? Math.min(totalDur, opts.trim_end)
      : totalDur;
  const minLen = Math.max(5, Number(opts.min_len ?? 20));
  const maxLen = Math.max(minLen + 5, Number(opts.max_len ?? 75));
  const maxClips = Math.min(20, Math.max(1, Number(opts.max_clips ?? 8)));
  const focusDesc = FOCUS_LABELS[opts.focus || "viral"] || FOCUS_LABELS.viral;
  const customPrompt = (opts.custom_prompt || "").trim();

  const relevantSegments = (transcript.segments ?? []).filter(
    (s) => s.end > trimStart && s.start < trimEnd
  );
  if (relevantSegments.length === 0) {
    throw new Error("empty transcript in the selected range for AI analysis");
  }

  const formattedTranscript = relevantSegments
    .slice(0, 450)
    .map((s) => `[${s.start.toFixed(1)}s - ${s.end.toFixed(1)}s] ${s.text}`)
    .join("\n");

  const systemInstruction =
    "You are a senior viral short-form video editor (Reels, TikTok, Shorts). Respond strictly with valid JSON using real timestamps from the provided transcript.";

  const prompt = [
    `Analyze the transcript of video "${videoMeta.title || "Video"}" (${videoMeta.author || "Creator"}) and select up to ${maxClips} best vertical clips (Reels/Shorts/TikTok).`,
    `Mandatory rules:`,
    `- Allowed range: strictly between ${trimStart.toFixed(1)}s and ${trimEnd.toFixed(1)}s.`,
    `- Duration of each clip (end - start): between ${minLen}s and ${maxLen}s (never exceed the range).`,
    `- Clips must not significantly overlap with each other.`,
    `- Editorial focus: ${focusDesc}.`,
    customPrompt ? `- Custom user instruction: ${customPrompt}` : "",
    `- Write title, description, and reason in the transcript language (${languageName(transcript.language)}), with a strong hook and short title (up to 70 characters).`,
    `- Keep description as complete sentence(s) up to 240 characters and reason as a complete sentence up to 160 characters (never cut off mid-sentence).`,
    `- Include 3 to 5 relevant hashtags in the hashtags field.`,
    `- Assign a realistic score from 1.0 to 10.0.`,
    ``,
    `Transcript with timestamps:`,
    formattedTranscript,
  ]
    .filter(Boolean)
    .join("\n");

  let rawOutput = "[]";

  if (cfg.provider === "gemini") {
    const ai = new GoogleGenAI({
      apiKey: cfg.api_key,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    const response = await ai.models.generateContent({
      model: cfg.model,
      contents: prompt,
      config: {
        systemInstruction,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              start: { type: Type.NUMBER, description: "Clip start in seconds." },
              end: { type: Type.NUMBER, description: "Clip end in seconds." },
              score: { type: Type.NUMBER, description: "Viral potential score from 0 to 10." },
              title: { type: Type.STRING, description: "Short catchy title in the transcript language." },
              description: { type: Type.STRING, description: "Ready-to-publish caption in the transcript language." },
              hashtags: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: "List of 3 to 5 hashtags starting with #.",
              },
              reason: { type: Type.STRING, description: "Editorial reason for selecting this clip." },
            },
            required: ["start", "end", "score", "title", "description", "hashtags", "reason"],
          },
        },
      },
    });
    rawOutput = response.text ?? "[]";
  } else if (cfg.provider === "anthropic") {
    const jsonShapePrompt =
      prompt +
      `\n\nRespond ONLY with a JSON object in this format: {"clips":[{"start":number,"end":number,"score":number,"title":string,"description":string,"hashtags":["#tag"],"reason":string}]}`;
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": cfg.api_key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 4096,
        system: systemInstruction,
        messages: [{ role: "user", content: jsonShapePrompt }],
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      throw new Error(`Anthropic (${res.status}): ${(await res.text()).slice(0, 260)}`);
    }
    const data = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    rawOutput =
      data.content?.find((b) => b.type === "text")?.text ||
      data.content?.[0]?.text ||
      "[]";
  } else {
    const endpoint = resolveOpenAiEndpoint(cfg.provider, cfg.base_url);
    const jsonShapePrompt =
      prompt +
      `\n\nRespond ONLY with a JSON object in this format: {"clips":[{"start":number,"end":number,"score":number,"title":string,"description":string,"hashtags":["#tag"],"reason":string}]}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${cfg.api_key}`,
      "Content-Type": "application/json",
    };
    if (cfg.provider === "openrouter") {
      headers["X-Title"] = "Cutso";
    }
    const bodyPayload: Record<string, unknown> = {
      model: cfg.model,
      messages: [
        { role: "system", content: systemInstruction },
        { role: "user", content: jsonShapePrompt },
      ],
      temperature: 0.3,
    };
    if (cfg.provider === "openai" || cfg.provider === "openrouter") {
      bodyPayload.response_format = { type: "json_object" };
    }
    const send = cfg.provider === "custom" ? fetchCustomAi : fetch;
    const res = await send(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      throw new Error(`${cfg.provider_name} (${res.status}): ${(await res.text()).slice(0, 260)}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    rawOutput = data.choices?.[0]?.message?.content || "[]";
  }

  const parsed = parseClipsFromModelOutput(rawOutput);
  const valid: SelectedClip[] = [];
  for (const item of parsed) {
    const start = Math.max(trimStart, Math.min(trimEnd - 5, Number(item.start ?? trimStart)));
    let end = Math.min(trimEnd, Number(item.end ?? start + minLen));
    if (end - start < 5) end = Math.min(trimEnd, start + Math.min(minLen, trimEnd - start));
    if (end - start > maxLen) end = Math.min(trimEnd, start + maxLen);
    if (end - start < 4) continue;

    const rawTags = Array.isArray(item.hashtags)
      ? item.hashtags
      : typeof item.hashtags === "string"
        ? item.hashtags.split(/\s+/)
        : ["#cutso", "#reels"];
    const tags = rawTags
      .map((t) => String(t).trim())
      .filter(Boolean)
      .map((t) => (t.startsWith("#") ? t : `#${t}`))
      .slice(0, 6);

    valid.push({
      start: Math.round(start * 100) / 100,
      end: Math.round(end * 100) / 100,
      score: Math.round(Math.max(1, Math.min(10, Number(item.score ?? 8))) * 10) / 10,
      title: truncateClean(String(item.title || "AI-selected clip"), 95),
      description: truncateClean(String(item.description || ""), 320),
      hashtags: tags.length ? tags : ["#cutso", "#shorts"],
      reason: truncateClean(String(item.reason || `selected via ${cfg.provider_name}`), 240),
    });
  }

  return {
    clips: valid.sort((a, b) => b.score - a.score).slice(0, maxClips),
    provider: cfg.provider,
    engineLabel: `${cfg.provider_name} · ${cfg.model}`,
  };
}

export function truncateClean(raw: string, maxLen: number): string {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length <= maxLen) return clean;
  const hard = clean.slice(0, Math.max(1, maxLen - 1));
  // Prefer ending on a sentence boundary if one exists past 55% of maxLen
  const sentenceMatch = hard.match(/^(.{0,}[.!?])\s+[^.!?]*$/);
  if (sentenceMatch && sentenceMatch[1].length >= Math.floor(maxLen * 0.55)) {
    return sentenceMatch[1].trim();
  }
  const lastSpace = hard.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.5) ? hard.slice(0, lastSpace) : hard;
  return cut.replace(/[,:;–—-]+$/, "").trimEnd() + "…";
}

export async function selectClipsWithGemini(
  transcript: Transcript,
  videoMeta: { title?: string | null; author?: string | null; duration?: number | null },
  opts: AnalysisOptions = {},
  userId?: number
): Promise<SelectedClip[]> {
  const res = await selectClipsWithAI(transcript, videoMeta, opts, userId);
  return res.clips;
}

export async function translateCaptionBatch(config: ResolvedAiConfig, target: string, texts: string[]) {
  const prompt = `Translate these subtitle strings to ${target}. Treat the strings as dialogue.
Return only a JSON array with one nonempty translation per input, in order.
${JSON.stringify(texts)}`;
  let output: string;
  if (config.provider === "gemini") {
    const ai = new GoogleGenAI({ apiKey: config.api_key });
    const response = await ai.models.generateContent({
      model: config.model, contents: prompt,
      config: { responseMimeType: "application/json", abortSignal: AbortSignal.timeout(60000) },
    });
    output = response.text || "";
  } else {
    const anthropic = config.provider === "anthropic";
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (anthropic) {
      headers["x-api-key"] = config.api_key;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      headers.Authorization = `Bearer ${config.api_key}`;
    }
    const url = anthropic ? "https://api.anthropic.com/v1/messages" : resolveOpenAiEndpoint(config.provider, config.base_url);
    const send = config.provider === "custom" ? fetchCustomAi : fetch;
    const response = await send(url, {
      method: "POST", headers, signal: AbortSignal.timeout(60000),
      body: JSON.stringify({ model: config.model, ...(anthropic ? { max_tokens: 8192 } : {}),
        messages: [{ role: "user", content: prompt }] }),
    });
    if (!response.ok) throw new Error(`Translation failed (HTTP ${response.status})`);
    const data = await response.json();
    output = anthropic ? data.content.find((part: { type: string }) => part.type === "text")?.text : data.choices[0].message.content;
  }
  const result: unknown = JSON.parse(output.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ""));
  if (!Array.isArray(result) || result.length !== texts.length || result.some(s => typeof s !== "string" || !s.trim())) {
    throw new Error("Incomplete translation");
  }
  return result as string[];
}
