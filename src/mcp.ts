import crypto from "node:crypto";
import type { Express, Request, Response } from "express";
import * as auth from "./auth.js";
import { getUserAiPublicInfo, isAiConfigured } from "./ai.js";
import * as services from "./services.js";
import { db, newId, now, saveStore, type AnalysisOptions, type McpSession } from "./store.js";

function sha256(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function createMcpToken(userId: number, label: string): {
  id: string;
  label: string;
  prefix: string;
  token: string;
  created_at: number;
} {
  const raw = `ctm_${crypto.randomBytes(20).toString("hex")}`;
  const id = newId();
  const created_at = now();
  const prefix = `${raw.slice(0, 10)}...${raw.slice(-4)}`;
  db.mcpTokens.set(id, {
    id,
    user_id: userId,
    label: label.trim().slice(0, 60) || "Cliente MCP",
    prefix,
    token_hash: sha256(raw),
    last_used_at: null,
    created_at,
  });
  saveStore();
  return { id, label: db.mcpTokens.get(id)!.label, prefix, token: raw, created_at };
}

export function listMcpTokens(userId: number) {
  return [...db.mcpTokens.values()]
    .filter((t) => t.user_id === userId)
    .sort((a, b) => b.created_at - a.created_at)
    .map(({ id, label, prefix, last_used_at, created_at }) => ({
      id,
      label,
      prefix,
      last_used_at,
      created_at,
    }));
}

export function revokeMcpToken(userId: number, tokenId: string): boolean {
  const tok = db.mcpTokens.get(tokenId);
  if (!tok || tok.user_id !== userId) return false;
  db.mcpTokens.delete(tokenId);
  for (const [sid, sess] of db.mcpSessions.entries()) {
    if (sess.user_id === userId && sess.token_id === tokenId) {
      db.mcpSessions.delete(sid);
    }
  }
  for (const [rid, rt] of db.oauthRefreshTokens.entries()) {
    if (rt.user_id === userId && rt.mcp_token_id === tokenId) {
      db.oauthRefreshTokens.delete(rid);
    }
  }
  saveStore();
  return true;
}

export function listMcpSessions(userId: number): McpSession[] {
  return [...db.mcpSessions.values()]
    .filter((s) => s.user_id === userId)
    .sort((a, b) => b.last_seen - a.last_seen);
}

export function disconnectMcpSession(userId: number, sessionId: string): boolean {
  const sess = db.mcpSessions.get(sessionId);
  if (!sess || sess.user_id !== userId) return false;
  db.mcpSessions.delete(sessionId);
  saveStore();
  return true;
}

interface McpAuthContext {
  userId: number;
  tokenId: string | null;
  tokenLabel: string;
}

function authenticateMcpRequest(req: Request): McpAuthContext | null {
  const authHeader = req.headers.authorization;
  const bearer =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
  const queryTok = typeof req.query.token === "string" ? req.query.token.trim() : "";
  const headerTok = typeof req.headers["x-mcp-token"] === "string" ? req.headers["x-mcp-token"].trim() : "";
  const raw = bearer || headerTok || queryTok;
  if (!raw) return null;

  const hash = sha256(raw);
  for (const tok of db.mcpTokens.values()) {
    if (safeEqual(tok.token_hash, hash)) {
      tok.last_used_at = now();
      saveStore();
      return { userId: tok.user_id, tokenId: tok.id, tokenLabel: tok.label };
    }
  }

  const envTok = process.env.CUTSO_MCP_TOKEN?.trim();
  if (envTok && safeEqual(raw, envTok)) {
    const firstUser = [...db.users.values()].sort((a, b) => a.id - b.id)[0];
    if (firstUser) {
      return { userId: firstUser.id, tokenId: "env", tokenLabel: "CUTSO_MCP_TOKEN (.env)" };
    }
  }

  const sessionUid = auth.readToken(raw);
  if (sessionUid !== null) {
    return { userId: sessionUid, tokenId: null, tokenLabel: "Sessão Web" };
  }

  return null;
}

const MCP_TOOLS = [
  {
    name: "list_drafts",
    description:
      "Lista os vídeos salvos como rascunho (save_as_draft). Inclui os que ainda estão sendo baixados/transcritos (campo status; só use ready_for_clips=true para gerar ou salvar cortes), com configurações de duração, foco e estilo.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_videos",
    description:
      "Lista os vídeos do workspace (opcionalmente filtrando por status: queued, downloading, transcribing, selecting, draft, ready, failed).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          description: "Filtro opcional de status (queued, downloading, transcribing, selecting, draft, ready, failed).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_video_config_and_transcript",
    description:
      "Obtém metadados do vídeo, todas as configurações escolhidas pelo usuário (trim_start, trim_end, focus, custom_prompt, min_len, max_len, mode, caption_style) e a transcrição completa com timestamps. A transcrição vem do áudio (faster-whisper local); transcript.source indica a origem (whisper, youtube, manual ou none) e warning explica falhas.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo ou rascunho." },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "add_video_url",
    description:
      "Importa um link de vídeo (YouTube ou MP4 direto) salvando como rascunho (save_as_draft=true) ou gerando cortes imediatamente.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL http(s) do vídeo." },
        save_as_draft: { type: "boolean", description: "Se true, salva como rascunho para revisão/geração posterior." },
        focus: { type: "string", enum: ["viral", "humor", "podcast", "dicas", "polemicas", "custom"] },
        custom_prompt: { type: "string" },
        min_len: { type: "number" },
        max_len: { type: "number" },
        max_clips: { type: "number", description: "Quantidade máxima de clipes (1 a 20)." },
        mode: { type: "string", enum: ["fill", "blur"] },
        captions: { type: "boolean" },
        caption_style: { type: "string", enum: ["yellow", "white", "violet"] },
        caption_size: { type: "string", enum: ["sm", "md", "lg", "xl"] },
        uppercase: { type: "boolean" },
        show_title: { type: "boolean", description: "Exibir o título do clipe queimado no vídeo." },
        title_position: { type: "string", enum: ["top", "center", "bottom"], description: "Posição do título no vídeo." },
        title_duration: { type: "string", enum: ["always", "start"], description: "Duração do título: always (vídeo todo) ou start (apenas no começo)." },
        title_background: { type: "string", enum: ["none", "dark", "accent"], description: "Faixa de fundo horizontal (ponta a ponta) atrás do título: none, dark ou accent." },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_video",
    description: "Exclui um vídeo/rascunho e todos os seus cortes, renders e arquivos no servidor.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "save_ai_clips",
    description:
      "Salva os cortes escolhidos diretamente pela IA conectada ao MCP em um vídeo/rascunho e altera o status do projeto para 'ready'. ATENÇÃO: por padrão SUBSTITUI todos os cortes existentes do vídeo; use append=true para manter os atuais. Se qualquer corte for inválido nada é alterado.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo/rascunho." },
        append: {
          type: "boolean",
          description: "Se true, adiciona aos cortes existentes em vez de substituí-los (padrão: false).",
        },
        clips: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              start: { type: "number", description: "Início em segundos." },
              end: { type: "number", description: "Fim em segundos." },
              title: { type: "string", description: "Título curto do corte." },
              description: { type: "string", description: "Descrição/legenda do post." },
              hashtags: { type: "array", items: { type: "string" } },
              score: { type: "number", description: "Nota de 1 a 10." },
              reason: { type: "string", description: "Justificativa editorial." },
            },
            required: ["start", "end", "title"],
          },
        },
      },
      required: ["video_id", "clips"],
      additionalProperties: false,
    },
  },
  {
    name: "generate_clips_with_ai",
    description:
      "Dispara a geração automática de cortes para um vídeo/rascunho a partir da transcrição existente, usando a API Gemini (GEMINI_API_KEY) para escolher os trechos ou, se a chave não existir ou falhar, o motor heurístico local. A transcrição em si é feita localmente pelo Whisper, não pelo Gemini. Substitui os cortes atuais.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo ou rascunho." },
        focus: { type: "string", enum: ["viral", "humor", "podcast", "dicas", "polemicas", "custom"] },
        custom_prompt: { type: "string" },
        min_len: { type: "number" },
        max_len: { type: "number" },
        max_clips: { type: "number" },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "transcribe_video",
    description:
      "Refaz a transcrição do áudio de um vídeo já baixado usando faster-whisper (local, com tempo por palavra). Roda em segundo plano: acompanhe por list_videos (status 'transcribing') e depois leia get_video_config_and_transcript. Não altera os cortes existentes.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo ou rascunho." },
        language: {
          type: "string",
          description: "Idioma do áudio: 'auto' (padrão, detecta sozinho) ou um código como pt, en, es.",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_clips",
    description: "Lista todos os cortes gerados/salvos de um vídeo.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "update_clip",
    description: "Edita início, fim, título, descrição ou hashtags de um corte.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string" },
        start: { type: "number" },
        end: { type: "number" },
        title: { type: "string" },
        description: { type: "string" },
        hashtags: { type: "string" },
      },
      required: ["clip_id"],
      additionalProperties: false,
    },
  },
  {
    name: "render_clip",
    description: "Renderiza um corte em MP4 vertical 9:16 (1080x1920) com legendas queimadas via FFmpeg.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string" },
        mode: { type: "string", enum: ["fill", "blur"] },
        crop_x: { type: "number", description: "Posição horizontal 0.0 (esquerda) a 1.0 (direita)." },
        captions: { type: "boolean" },
        caption_style: { type: "string", enum: ["yellow", "white", "violet"] },
        caption_size: { type: "string", enum: ["sm", "md", "lg", "xl"], description: "Tamanho da legenda: sm, md, lg ou xl." },
        uppercase: { type: "boolean" },
        show_title: { type: "boolean", description: "Exibir o título do clipe queimado no vídeo." },
        title_position: { type: "string", enum: ["top", "center", "bottom"], description: "Posição do título: top, center ou bottom." },
        title_duration: { type: "string", enum: ["always", "start"], description: "Duração do título: always (sempre) ou start (só no começo)." },
        title_background: { type: "string", enum: ["none", "dark", "accent"], description: "Faixa horizontal de fundo do título (ponta a ponta): none, dark ou accent." },
      },
      required: ["clip_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_render_status",
    description: "Consulta o status e metadados de um render MP4.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string" },
      },
      required: ["render_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_renders",
    description: "Lista os vídeos renderizados em Exportados (opcionalmente filtrando por video_id ou clip_id).",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        clip_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "delete_render",
    description: "Exclui um vídeo renderizado (MP4 e registro em Exportados).",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string" },
      },
      required: ["render_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_accounts",
    description: "Lista contas de redes sociais e webhooks conectadas pelo usuário.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "schedule_post",
    description: "Publica imediatamente ou agenda um corte renderizado em uma conta conectada.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string" },
        account_id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        scheduled_at: { type: "number", description: "Timestamp Unix em segundos (opcional; omite para publicar agora)." },
        channel_ids: {
          type: "array",
          items: { type: "string" },
          description: "Opcional para contas Postso: IDs dos canais onde publicar (omite para todos).",
        },
      },
      required: ["render_id", "account_id", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "list_posts",
    description: "Lista posts agendados, publicados ou falhos da Agenda (opcionalmente filtrando por status).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["scheduled", "publishing", "published", "failed", "cancelled"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "delete_post",
    description: "Cancela um post agendado ou remove permanentemente um post falho/cancelado da Agenda.",
    inputSchema: {
      type: "object",
      properties: {
        post_id: { type: "string" },
        remove: { type: "boolean", description: "Se true, remove definitivamente mesmo se estava agendado." },
      },
      required: ["post_id"],
      additionalProperties: false,
    },
  },
];

async function executeMcpTool(
  uid: number,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const requireOwnedVideo = (vid: string) => {
    const v = db.videos.get(vid);
    if (!v || v.user_id !== uid) throw new Error("vídeo não encontrado");
    return v;
  };
  const requireOwnedClip = (cid: string) => {
    const c = db.clips.get(cid);
    if (!c) throw new Error("corte não encontrado");
    requireOwnedVideo(c.video_id);
    return c;
  };

  switch (name) {
    case "list_drafts": {
      // Inclui rascunhos ainda em processamento, para não "sumirem" logo após add_video_url.
      const pending = ["queued", "downloading", "transcribing"];
      const drafts = [...db.videos.values()]
        .filter(
          (v) =>
            v.user_id === uid &&
            (v.status === "draft" || (v.options?.save_as_draft === true && pending.includes(v.status)))
        )
        .sort((a, b) => b.created_at - a.created_at)
        .map((v) => {
          const tr = db.transcripts.get(v.id);
          return {
            video_id: v.id,
            title: v.title,
            author: v.author,
            duration: v.duration,
            status: v.status,
            ready_for_clips: v.status === "draft",
            has_real_media: v.has_real_media,
            has_transcript: (tr?.segments.length ?? 0) > 0,
            transcript_source: tr?.source ?? "none",
            warning: v.warning ?? null,
            options: v.options,
            created_at: v.created_at,
          };
        });
      const aiInfo = getUserAiPublicInfo(uid);
      return {
        count: drafts.length,
        gemini_api_configured: aiInfo.configured,
        ai_configured: aiInfo.configured,
        ai_engine: aiInfo.engine_label || null,
        drafts,
      };
    }

    case "list_videos": {
      const statusFilter = typeof args.status === "string" ? args.status : null;
      const items = [...db.videos.values()]
        .filter((v) => v.user_id === uid && (!statusFilter || v.status === statusFilter))
        .sort((a, b) => b.created_at - a.created_at)
        .map((v) => ({
          video_id: v.id,
          title: v.title,
          author: v.author,
          duration: v.duration,
          status: v.status,
          analysis_engine: v.analysis_engine ?? "pending",
          clips_count: services.listClips(v.id).length,
          options: v.options,
          created_at: v.created_at,
        }));
      return { videos: items };
    }

    case "get_video_config_and_transcript": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const tr = db.transcripts.get(v.id) || {
        language: "und",
        duration: v.duration || 0,
        source: "none",
        segments: [],
      };
      return {
        video_id: v.id,
        title: v.title,
        author: v.author,
        source_url: v.source_url,
        duration: v.duration,
        resolution: v.resolution,
        status: v.status,
        has_real_media: v.has_real_media,
        error: v.error,
        warning: v.warning ?? null,
        options: v.options,
        gemini_api_configured: isAiConfigured(uid),
        ai_configured: isAiConfigured(uid),
        transcript: {
          language: tr.language,
          source: tr.source || "none",
          segments_count: tr.segments.length,
          segments: tr.segments.map((s) => ({
            start: s.start,
            end: s.end,
            text: s.text,
          })),
        },
        existing_clips: services.listClips(v.id),
      };
    }

    case "add_video_url": {
      const url = String(args.url || "").trim();
      services.assertSafeExternalUrl(url);
      const meta = await services.probeUrlMetadata(url, uid);
      const opts: AnalysisOptions = {
        save_as_draft: args.save_as_draft !== false,
        focus: typeof args.focus === "string" ? args.focus : "viral",
        custom_prompt: typeof args.custom_prompt === "string" ? args.custom_prompt : "",
        min_len: typeof args.min_len === "number" ? args.min_len : 30,
        max_len: typeof args.max_len === "number" ? args.max_len : 90,
        max_clips: typeof args.max_clips === "number" ? args.max_clips : 8,
        mode: args.mode === "blur" ? "blur" : "fill",
        captions: typeof args.captions === "boolean" ? args.captions : true,
        caption_style:
          args.caption_style === "white" || args.caption_style === "violet" || args.caption_style === "yellow"
            ? args.caption_style
            : "yellow",
        caption_size:
          args.caption_size === "sm" || args.caption_size === "md" || args.caption_size === "lg" || args.caption_size === "xl"
            ? args.caption_size
            : "md",
        uppercase: typeof args.uppercase === "boolean" ? args.uppercase : true,
        show_title: typeof args.show_title === "boolean" ? args.show_title : false,
        title_position:
          args.title_position === "top" || args.title_position === "center" || args.title_position === "bottom"
            ? args.title_position
            : "top",
        title_duration: args.title_duration === "start" || args.title_duration === "always" ? args.title_duration : "always",
        title_background:
          args.title_background === "dark" || args.title_background === "accent" || args.title_background === "none"
            ? args.title_background
            : "none",
      };
      const added = services.addVideoUrl(url, uid, opts, meta);
      return { ...added, metadata: meta, status: "queued" };
    }

    case "delete_video": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      services.deleteVideoProject(v.id);
      return { ok: true, video_id: v.id };
    }

    case "save_ai_clips": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const clips = Array.isArray(args.clips) ? args.clips : [];
      const saved = services.saveManualClips(
        v.id,
        clips as Array<{
          start: number;
          end: number;
          title: string;
          description?: string;
          hashtags?: string[] | string;
          score?: number;
          reason?: string;
        }>,
        "mcp",
        { append: args.append === true }
      );
      return {
        ok: true,
        video_id: v.id,
        status: "ready",
        analysis_engine: "mcp",
        clips_count: saved.length,
        clips: saved,
      };
    }

    case "generate_clips_with_ai": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const override: AnalysisOptions = {};
      if (typeof args.focus === "string") override.focus = args.focus;
      if (typeof args.custom_prompt === "string") override.custom_prompt = args.custom_prompt;
      if (typeof args.min_len === "number") override.min_len = args.min_len;
      if (typeof args.max_len === "number") override.max_len = args.max_len;
      if (typeof args.max_clips === "number") override.max_clips = args.max_clips;
      const result = await services.generateClipsForVideo(v.id, override);
      return {
        ok: true,
        video_id: v.id,
        engine: result.engine,
        gemini_api_configured: isAiConfigured(uid),
        ai_configured: isAiConfigured(uid),
        clips_count: result.clips.length,
        clips: result.clips,
      };
    }

    case "transcribe_video": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const started = services.startTranscription(v.id, uid, {
        language: typeof args.language === "string" ? args.language : undefined,
      });
      return { ok: true, video_id: v.id, job_id: started.job_id, status: "transcribing" };
    }

    case "list_clips": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      return { video_id: v.id, clips: services.listClips(v.id) };
    }

    case "update_clip": {
      const c = requireOwnedClip(String(args.clip_id || ""));
      const start = args.start !== undefined ? Number(args.start) : c.start;
      const end = args.end !== undefined ? Number(args.end) : c.end;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        throw new Error("fim precisa ser maior que o início");
      }
      const vid = requireOwnedVideo(c.video_id);
      if (start < 0 || (vid.duration && end > vid.duration + 0.5)) {
        throw new Error(`os tempos precisam estar dentro do vídeo (0 a ${Math.round(vid.duration || 0)}s)`);
      }
      if (typeof args.title === "string") c.title = args.title;
      if (typeof args.description === "string") c.description = args.description;
      if (typeof args.hashtags === "string") c.hashtags = args.hashtags;
      c.start = start;
      c.end = end;
      saveStore();
      return c;
    }

    case "render_clip": {
      const c = requireOwnedClip(String(args.clip_id || ""));
      const started = services.startRender(c.id, uid, {
        mode: args.mode,
        crop_x: args.crop_x,
        captions: args.captions,
        caption_style: args.caption_style,
        caption_size: args.caption_size,
        uppercase: args.uppercase,
        show_title: args.show_title,
        title_position: args.title_position,
        title_duration: args.title_duration,
        title_background: args.title_background,
      });
      return started;
    }

    case "get_render_status": {
      const rid = String(args.render_id || "");
      const r = db.renders.get(rid);
      if (!r) throw new Error("render não encontrado");
      requireOwnedClip(r.clip_id);
      return {
        id: r.id,
        clip_id: r.clip_id,
        status: r.status,
        duration: r.duration,
        size: r.size,
        error: r.error,
        file_url: r.status === "completed" ? `/api/renders/${r.id}/file` : null,
        public_url: r.status === "completed" ? auth.publicRenderUrl(r.id) : null,
      };
    }

    case "list_renders": {
      const filterVid = typeof args.video_id === "string" ? args.video_id : null;
      const filterCid = typeof args.clip_id === "string" ? args.clip_id : null;
      const renders = [...db.renders.values()]
        .map((r) => {
          const clip = db.clips.get(r.clip_id);
          const video = clip ? db.videos.get(clip.video_id) : undefined;
          if (!clip || !video || video.user_id !== uid) return null;
          if (filterVid && video.id !== filterVid) return null;
          if (filterCid && clip.id !== filterCid) return null;
          return {
            id: r.id,
            clip_id: r.clip_id,
            clip_title: clip.title,
            video_id: video.id,
            video_title: video.title,
            status: r.status,
            duration: r.duration,
            size: r.size,
            error: r.error,
            public_url: r.status === "completed" ? auth.publicRenderUrl(r.id) : null,
            created_at: r.created_at,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => b.created_at - a.created_at);
      return { renders };
    }

    case "delete_render": {
      const rid = String(args.render_id || "");
      const r = db.renders.get(rid);
      if (!r) throw new Error("render não encontrado");
      requireOwnedClip(r.clip_id);
      services.deleteRender(r.id);
      return { ok: true, render_id: r.id };
    }

    case "list_accounts": {
      return {
        accounts: [...db.accounts.values()]
          .filter((a) => a.user_id === uid)
          .map(({ id, provider, network, label, channels, created_at }) => ({
            id,
            provider,
            network,
            label,
            channels: channels || [],
            created_at,
          })),
      };
    }

    case "schedule_post": {
      const r = db.renders.get(String(args.render_id || ""));
      if (!r) throw new Error("render não encontrado");
      requireOwnedClip(r.clip_id);
      if (r.status !== "completed") throw new Error("renderize o corte antes de agendar");
      const acc = db.accounts.get(String(args.account_id || ""));
      if (!acc || acc.user_id !== uid) throw new Error("conta não encontrada");
      if (args.scheduled_at !== undefined && !Number.isFinite(Number(args.scheduled_at))) {
        throw new Error("scheduled_at precisa ser um timestamp Unix em segundos");
      }
      const when = typeof args.scheduled_at === "number" ? args.scheduled_at : now();
      let selectedChannels: Array<{ id: string; identifier: string; name: string }> | undefined;
      let networkLabel = acc.network || "";
      if (acc.provider === "postiz" && acc.channels?.length) {
        const reqIds = Array.isArray(args.channel_ids)
          ? args.channel_ids.map((x) => String(x))
          : null;
        const matched = reqIds?.length
          ? acc.channels.filter((c) => reqIds.includes(c.id))
          : acc.channels;
        if (matched.length === 0) throw new Error("nenhum canal válido selecionado");
        selectedChannels = matched.map((c) => ({ id: c.id, identifier: c.identifier, name: c.name }));
        networkLabel = matched.map((c) => c.identifier).join(", ");
      }
      const pid = newId();
      db.posts.set(pid, {
        id: pid,
        user_id: uid,
        render_id: r.id,
        account_id: acc.id,
        provider: acc.provider,
        network: networkLabel,
        channels: selectedChannels,
        title: String(args.title || ""),
        description: String(args.description || ""),
        scheduled_at: when,
        status: "scheduled",
        result: null,
        error: null,
        created_at: now(),
      });
      saveStore();
      return { id: pid, scheduled_at: when, status: "scheduled" };
    }

    case "list_posts": {
      const statusFilter = typeof args.status === "string" ? args.status : null;
      const posts = [...db.posts.values()]
        .filter((p) => p.user_id === uid && (!statusFilter || p.status === statusFilter))
        .sort((a, b) => b.scheduled_at - a.scheduled_at);
      return { posts };
    }

    case "delete_post": {
      const pid = String(args.post_id || "");
      const p = db.posts.get(pid);
      if (!p || p.user_id !== uid) throw new Error("post não encontrado");
      if (p.status === "scheduled" && args.remove !== true) {
        p.status = "cancelled";
        saveStore();
        return { ok: true, post_id: p.id, status: "cancelled" };
      }
      db.posts.delete(p.id);
      saveStore();
      return { ok: true, post_id: p.id, removed: true };
    }

    default:
      throw new Error(`Ferramenta desconhecida: ${name}`);
  }
}

function setMcpCorsHeaders(req: Request, res: Response): void {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (!origin) return;
  try {
    const u = new URL(origin);
    const reqOrigin = auth.getRequestOrigin(req);
    const allowed =
      origin === reqOrigin ||
      u.hostname === "claude.ai" ||
      u.hostname.endsWith(".claude.ai") ||
      u.hostname === "chatgpt.com" ||
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1";
    if (allowed) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, X-MCP-Token"
      );
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    }
  } catch {
    // ignore invalid origin
  }
}

function sendMcpUnauthorized(req: Request, res: Response, rpcId: string | number | null = null, isJsonRpc = false): void {
  const origin = auth.getRequestOrigin(req);
  res.setHeader(
    "WWW-Authenticate",
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:tools mcp:resources"`
  );
  if (isJsonRpc) {
    res.status(401).json({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32001, message: "Authentication required. Connect via OAuth or MCP Bearer token." },
    });
    return;
  }
  res.status(401).json({
    error: "Token MCP ausente ou inválido. Conecte via OAuth ou gere um token em Configurações > MCP.",
  });
}

export function mountMcpRoutes(app: Express): void {
  app.options("/mcp", (req: Request, res: Response) => {
    setMcpCorsHeaders(req, res);
    res.status(204).end();
  });

  app.get("/mcp", (req: Request, res: Response) => {
    setMcpCorsHeaders(req, res);
    const authCtx = authenticateMcpRequest(req);
    if (!authCtx) {
      sendMcpUnauthorized(req, res, null, false);
      return;
    }
    const accept = String(req.headers.accept || "");
    if (accept.includes("text/event-stream")) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.write(`event: ready\ndata: ${JSON.stringify({ server: "Cutso MCP", tools: MCP_TOOLS.length })}\n\n`);
      const timer = setInterval(() => {
        res.write(": ping\n\n");
      }, 25000);
      req.on("close", () => clearInterval(timer));
      return;
    }
    res.json({
      name: "Cutso MCP",
      version: "0.2.0",
      endpoint: `${auth.getRequestOrigin(req)}/mcp`,
      tools: MCP_TOOLS.map((t) => t.name),
    });
  });

  app.delete("/mcp", (req: Request, res: Response) => {
    setMcpCorsHeaders(req, res);
    const authCtx = authenticateMcpRequest(req);
    if (!authCtx) {
      sendMcpUnauthorized(req, res, null, false);
      return;
    }
    const sid = String(req.headers["mcp-session-id"] || "");
    if (sid) disconnectMcpSession(authCtx.userId, sid);
    res.json({ ok: true });
  });

  app.post("/mcp", async (req: Request, res: Response) => {
    setMcpCorsHeaders(req, res);
    const authCtx = authenticateMcpRequest(req);
    if (!authCtx) {
      sendMcpUnauthorized(req, res, req.body?.id ?? null, true);
      return;
    }

    const incomingSid = String(req.headers["mcp-session-id"] || "").trim();
    const rpc = req.body as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };

    const method = rpc?.method || "";
    const id = rpc?.id ?? null;

    if (incomingSid && method !== "initialize") {
      const existing = db.mcpSessions.get(incomingSid);
      if (!existing || existing.user_id !== authCtx.userId) {
        res.status(404).json({
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: "Sessão MCP desconectada. Reinicie a conexão." },
        });
        return;
      }
      existing.last_seen = now();
      saveStore();
    }

    if (method === "notifications/initialized") {
      res.status(202).end();
      return;
    }

    if (method === "initialize") {
      const params = rpc.params || {};
      const clientInfo = (params.clientInfo || {}) as { name?: string; version?: string };
      const sid = `mcp_${newId()}`;
      const ts = now();
      db.mcpSessions.set(sid, {
        id: sid,
        user_id: authCtx.userId,
        token_id: authCtx.tokenId,
        token_label: authCtx.tokenLabel,
        client_name: String(clientInfo.name || "Cliente MCP").slice(0, 60),
        client_version: String(clientInfo.version || "1.0").slice(0, 30),
        user_agent: String(req.headers["user-agent"] || "").slice(0, 120),
        last_tool: "initialize",
        connected_at: ts,
        last_seen: ts,
      });
      saveStore();
      res.setHeader("Mcp-Session-Id", sid);
      res.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
          },
          serverInfo: {
            name: "Cutso",
            version: "0.2.0",
          },
        },
      });
      return;
    }

    if (method === "ping") {
      res.json({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      if (incomingSid && db.mcpSessions.has(incomingSid)) {
        const s = db.mcpSessions.get(incomingSid)!;
        s.last_tool = "tools/list";
        s.last_seen = now();
        saveStore();
      }
      res.json({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const params = rpc.params || {};
      const toolName = String(params.name || "");
      const toolArgs = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;

      if (incomingSid && db.mcpSessions.has(incomingSid)) {
        const s = db.mcpSessions.get(incomingSid)!;
        s.last_tool = toolName;
        s.last_seen = now();
        saveStore();
      }

      try {
        const out = await executeMcpTool(authCtx.userId, toolName, toolArgs);
        res.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
            isError: false,
          },
        });
      } catch (err) {
        res.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : "erro ao executar ferramenta MCP",
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    if (method === "resources/list") {
      res.json({
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: "cutso://drafts",
              name: "Rascunhos aguardando MCP",
              mimeType: "application/json",
            },
            {
              uri: "cutso://videos",
              name: "Todos os vídeos do workspace",
              mimeType: "application/json",
            },
          ],
        },
      });
      return;
    }

    if (method === "resources/read") {
      const uri = String(rpc.params?.uri || "");
      const payload =
        uri === "cutso://drafts"
          ? await executeMcpTool(authCtx.userId, "list_drafts", {})
          : await executeMcpTool(authCtx.userId, "list_videos", {});
      res.json({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(payload, null, 2) }],
        },
      });
      return;
    }

    res.status(400).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Método não suportado: ${method}` },
    });
  });
}
