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

const UI_PANEL_URI = "ui://cutso/panel";
const UI_MIME_TYPE = "text/html;profile=mcp-app";
const UI_TOOL_META = { ui: { resourceUri: UI_PANEL_URI } };
const RELATED_TASK_META_KEY = "io.modelcontextprotocol/related-task";

type McpTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

interface McpTaskRecord {
  taskId: string;
  userId: number;
  toolName: string;
  jobId?: string;
  videoId?: string;
  renderId?: string;
  reqOrigin?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number | null;
  pollInterval: number;
  cancelled: boolean;
  directResult?: Record<string, unknown>;
  directError?: string;
}

const mcpTasks = new Map<string, McpTaskRecord>();

function pruneExpiredTasks(): void {
  const ts = Date.now();
  for (const [id, rec] of mcpTasks.entries()) {
    if (rec.ttl !== null && rec.ttl > 0) {
      const createdMs = Date.parse(rec.createdAt);
      if (Number.isFinite(createdMs) && ts - createdMs > rec.ttl + 60_000) {
        mcpTasks.delete(id);
      }
    }
  }
  if (mcpTasks.size > 500) {
    const oldest = [...mcpTasks.keys()].slice(0, mcpTasks.size - 500);
    for (const k of oldest) mcpTasks.delete(k);
  }
}

function resolveUserTaskRecord(uid: number, taskId: string, reqOrigin?: string): McpTaskRecord {
  pruneExpiredTasks();
  const existing = mcpTasks.get(taskId);
  if (existing) {
    if (existing.userId !== uid) throw new Error("tarefa não encontrada");
    if (reqOrigin) existing.reqOrigin = reqOrigin;
    return existing;
  }
  const job = db.jobs.get(taskId);
  if (job && job.user_id === uid) {
    let payload: { video_id?: string; render_id?: string } = {};
    try {
      payload = JSON.parse(job.payload || "{}") as { video_id?: string; render_id?: string };
    } catch {
      // ignore
    }
    return {
      taskId: job.id,
      userId: uid,
      toolName: job.kind === "render" ? "render_clip" : "add_video_url",
      jobId: job.id,
      videoId: payload.video_id,
      renderId: payload.render_id,
      reqOrigin,
      createdAt: new Date(job.created_at * 1000).toISOString(),
      lastUpdatedAt: new Date(job.updated_at * 1000).toISOString(),
      ttl: 3_600_000,
      pollInterval: 3000,
      cancelled: false,
    };
  }
  throw new Error("tarefa MCP não encontrada");
}

function inspectMcpTaskState(rec: McpTaskRecord): {
  task: {
    taskId: string;
    status: McpTaskStatus;
    statusMessage: string;
    createdAt: string;
    lastUpdatedAt: string;
    ttl: number | null;
    pollInterval: number;
  };
  progress: number;
  estimated_remaining_seconds: number | null;
  snapshot?: Record<string, unknown>;
} {
  if (rec.cancelled) {
    return {
      task: {
        taskId: rec.taskId,
        status: "cancelled",
        statusMessage: "tarefa cancelada pelo cliente",
        createdAt: rec.createdAt,
        lastUpdatedAt: rec.lastUpdatedAt,
        ttl: rec.ttl,
        pollInterval: rec.pollInterval,
      },
      progress: 0,
      estimated_remaining_seconds: 0,
    };
  }

  if (rec.directError) {
    return {
      task: {
        taskId: rec.taskId,
        status: "failed",
        statusMessage: rec.directError,
        createdAt: rec.createdAt,
        lastUpdatedAt: rec.lastUpdatedAt,
        ttl: rec.ttl,
        pollInterval: rec.pollInterval,
      },
      progress: 0,
      estimated_remaining_seconds: 0,
    };
  }

  if (rec.directResult && !rec.jobId) {
    return {
      task: {
        taskId: rec.taskId,
        status: "completed",
        statusMessage: "concluído (100%)",
        createdAt: rec.createdAt,
        lastUpdatedAt: rec.lastUpdatedAt,
        ttl: rec.ttl,
        pollInterval: rec.pollInterval,
      },
      progress: 100,
      estimated_remaining_seconds: 0,
      snapshot: rec.directResult,
    };
  }

  if (rec.jobId && db.jobs.has(rec.jobId)) {
    const snap = services.getJobSnapshot(rec.jobId, rec.userId, rec.reqOrigin);
    const completed = Boolean(snap.completed);
    const failed = snap.status === "failed" || (snap.video as { status?: string } | undefined)?.status === "failed" || (snap.render as { status?: string } | undefined)?.status === "failed";
    const status: McpTaskStatus = failed ? "failed" : completed ? "completed" : "working";
    const progress = Number(snap.progress ?? (completed ? 100 : 10));
    const eta = typeof snap.estimated_remaining_seconds === "number" ? snap.estimated_remaining_seconds : null;
    const msgBase = String(snap.error || snap.message || (status === "completed" ? "concluído" : "processando"));
    const etaSuffix = !completed && eta && eta > 0 ? ` · ~${eta}s restantes` : "";
    rec.lastUpdatedAt = new Date((Number(snap.updated_at) || now()) * 1000).toISOString();
    return {
      task: {
        taskId: rec.taskId,
        status,
        statusMessage: `${msgBase} (${progress}%)${etaSuffix}`,
        createdAt: rec.createdAt,
        lastUpdatedAt: rec.lastUpdatedAt,
        ttl: rec.ttl,
        pollInterval: rec.pollInterval,
      },
      progress,
      estimated_remaining_seconds: eta,
      snapshot: snap,
    };
  }

  return {
    task: {
      taskId: rec.taskId,
      status: "failed",
      statusMessage: "tarefa expirada ou não encontrada",
      createdAt: rec.createdAt,
      lastUpdatedAt: rec.lastUpdatedAt,
      ttl: rec.ttl,
      pollInterval: rec.pollInterval,
    },
    progress: 0,
    estimated_remaining_seconds: 0,
  };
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
    _meta: UI_TOOL_META,
  },
  {
    name: "list_videos",
    description:
      "Lista os vídeos do workspace. Por padrão oculta vídeos com status 'failed' (passe status='failed' ou include_failed=true para vê-los).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["queued", "downloading", "transcribing", "selecting", "draft", "ready", "failed"],
          description: "Filtro opcional de status (queued, downloading, transcribing, selecting, draft, ready, failed).",
        },
        include_failed: {
          type: "boolean",
          description: "Se true, inclui vídeos com status 'failed' quando 'status' não é informado (padrão: false).",
        },
      },
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "get_video_config_and_transcript",
    description:
      "Obtém metadados do vídeo, analysis_engine real, configurações (trim_start, trim_end, focus, min_len, max_len, mode, caption_style, show_credits, skip_transcription) e a transcrição completa com timestamps.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo ou rascunho." },
        sort: {
          type: "string",
          enum: ["score", "chronological"],
          description: "Ordenação de existing_clips: 'score' (nota, padrão) ou 'chronological' (ordem no vídeo).",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "add_video_url",
    description:
      "Importa um link de vídeo (YouTube ou MP4 direto). Use selection='manual' (padrão seguro — salva como rascunho sem gastar IA, para escolher via MCP com save_ai_clips) ou selection='ai' para gerar cortes automaticamente. Retorna job_id e video_id; opcionalmente passe wait_seconds (1-60) ou use wait_for_video / get_job_status / MCP Tasks.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL http(s) do vídeo." },
        selection: {
          type: "string",
          enum: ["manual", "ai"],
          description: "Modo de escolha dos cortes: 'manual' (padrão seguro: salva rascunho para MCP sem chamar IA) ou 'ai' (dispara seleção automática após transcrever).",
        },
        save_as_draft: {
          type: "boolean",
          description: "Parâmetro legado (prefira 'selection'): true equivale a selection='manual' (padrão) e false a selection='ai'.",
        },
        skip_transcription: { type: "boolean", description: "Se true, pula a transcrição de áudio (ideal para vídeos sem fala)." },
        focus: { type: "string", enum: ["viral", "humor", "podcast", "dicas", "polemicas", "custom"] },
        custom_prompt: { type: "string" },
        min_len: { type: "number", description: "Duração mínima de cada corte em segundos (5 a 600; precisa ser <= max_len)." },
        max_len: { type: "number", description: "Duração máxima de cada corte em segundos (5 a 600; precisa ser >= min_len)." },
        max_clips: { type: "number", description: "Quantidade máxima de clipes (inteiro de 1 a 20)." },
        mode: { type: "string", enum: ["fill", "blur"] },
        captions: { type: "boolean" },
        caption_style: { type: "string", enum: ["yellow", "white", "violet"] },
        caption_size: { type: "string", enum: ["sm", "md", "lg", "xl"] },
        uppercase: { type: "boolean" },
        show_title: { type: "boolean", description: "Exibir o título do clipe queimado no vídeo." },
        title_position: { type: "string", enum: ["top", "center", "bottom"], description: "Posição do título no vídeo." },
        title_duration: { type: "string", enum: ["always", "start"], description: "Duração do título: always (vídeo todo) ou start (apenas no começo)." },
        title_background: { type: "string", enum: ["none", "dark", "accent"], description: "Faixa de fundo horizontal (ponta a ponta) atrás do título: none, dark ou accent." },
        show_credits: { type: "boolean", description: "Exibir créditos discretos no rodapé do vídeo." },
        credits_text: { type: "string", description: "Texto customizado dos créditos (opcional; padrão usa o autor do vídeo)." },
        wait_seconds: { type: "number", description: "Opcional (0 a 60s): se > 0, aguarda na própria chamada até concluir ou atingir esse limite (padrão: 0)." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    execution: { taskSupport: "optional" },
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
      "Salva os cortes escolhidos diretamente pela IA conectada ao MCP em um vídeo/rascunho e altera o status do projeto para 'ready'. Valida os tempos dentro de 0..duração e devolve 'warnings' se algum corte ficar fora de min_len/max_len. ATENÇÃO: por padrão SUBSTITUI todos os cortes existentes do vídeo; use append=true para manter os atuais. Use sort='chronological' para devolver na ordem do vídeo.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo/rascunho." },
        append: {
          type: "boolean",
          description: "Se true, adiciona aos cortes existentes em vez de substituí-los (padrão: false).",
        },
        sort: {
          type: "string",
          enum: ["score", "chronological"],
          description: "Ordem dos clipes retornados: 'score' (nota, padrão) ou 'chronological' (ordem cronológica).",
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
            additionalProperties: false,
          },
        },
      },
      required: ["video_id", "clips"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "generate_clips_with_ai",
    description:
      "Dispara a geração automática de cortes para um vídeo/rascunho a partir da transcrição existente, usando a IA configurada no servidor ou, se não existir/falhar, o motor heurístico local. Substitui os cortes atuais.",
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
    _meta: UI_TOOL_META,
    execution: { taskSupport: "optional" },
  },
  {
    name: "transcribe_video",
    description:
      "Refaz a transcrição do áudio de um vídeo já baixado usando faster-whisper (local, com tempo por palavra). Roda em segundo plano retornando job_id — acompanhe por wait_for_job, wait_for_video ou get_job_status.",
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
    execution: { taskSupport: "optional" },
  },
  {
    name: "skip_transcription",
    description:
      "Pula imediatamente a transcrição de áudio em andamento (Whisper) ou marca o vídeo para não transcrever (vídeos sem fala), liberando o fluxo para concluir ou salvar cortes.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo em processamento ou fila." },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "update_transcript",
    description:
      "Corrige palavras erradas do Whisper (ex.: 'Keek' -> 'Heat') preservando os timestamps exatos por palavra para as legendas queimadas, ou substitui o texto completo da transcrição.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo." },
        replacements: {
          type: "array",
          description: "Lista de substituições (case-insensitive) preservando tempos exatos do Whisper.",
          items: {
            type: "object",
            properties: {
              find: { type: "string", description: "Palavra ou expressão errada (ex.: 'Keek', 'his assist')." },
              replace: { type: "string", description: "Forma correta (ex.: 'Heat', 'physicists')." },
            },
            required: ["find", "replace"],
            additionalProperties: false,
          },
        },
        text: {
          type: "string",
          description: "Texto completo substituto (opcional; usado apenas quando 'replacements' não é enviado).",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_clips",
    description: "Lista os cortes gerados/salvos de um vídeo, ordenados por nota ou em ordem cronológica.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        sort: {
          type: "string",
          enum: ["score", "chronological"],
          description: "Ordenação: 'score' (nota, padrão) ou 'chronological' (início no vídeo).",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "update_clip",
    description: "Edita início, fim, título, descrição, hashtags e configurações individuais de render/legenda/título/créditos de um corte.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string" },
        start: { type: "number" },
        end: { type: "number" },
        title: { type: "string" },
        description: { type: "string" },
        hashtags: { type: "string" },
        mode: { type: "string", enum: ["fill", "blur"] },
        crop_x: { type: "number" },
        captions: { type: "boolean" },
        caption_style: { type: "string", enum: ["yellow", "white", "violet"] },
        caption_size: { type: "string", enum: ["sm", "md", "lg", "xl"] },
        uppercase: { type: "boolean" },
        show_title: { type: "boolean" },
        title_position: { type: "string", enum: ["top", "center", "bottom"] },
        title_duration: { type: "string", enum: ["always", "start"] },
        title_background: { type: "string", enum: ["none", "dark", "accent"] },
        show_credits: { type: "boolean" },
        credits_text: { type: "string" },
      },
      required: ["clip_id"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_clip",
    description: "Exclui um único corte e seus renders associados sem apagar o vídeo nem os demais cortes.",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string", description: "ID do corte a excluir." },
      },
      required: ["clip_id"],
      additionalProperties: false,
    },
  },
  {
    name: "render_clip",
    description:
      "Renderiza um corte em MP4 vertical 9:16 (1080x1920) com legendas/título/créditos queimados via FFmpeg. Passe wait_seconds (ex.: 45) se quiser aguardar na própria chamada e já receber public_url quando concluir, ou acompanhe via wait_for_job / get_job_status / MCP Tasks.",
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
        show_credits: { type: "boolean", description: "Exibir créditos discretos no rodapé do vídeo." },
        credits_text: { type: "string", description: "Texto dos créditos (opcional; padrão usa o autor do vídeo)." },
        wait_seconds: { type: "number", description: "Opcional (0 a 60s): aguarda na própria chamada o render finalizar para devolver o resultado pronto (padrão: 0)." },
      },
      required: ["clip_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
    execution: { taskSupport: "optional" },
  },
  {
    name: "get_job_status",
    description:
      "Consulta o status, progresso (0 a 100) e estimativa de tempo restante (estimated_remaining_seconds) de qualquer job_id (retornado por add_video_url, transcribe_video ou render_clip).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "ID do job retornado por add_video_url, transcribe_video ou render_clip." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "wait_for_video",
    description:
      "Long-poll eficiente (sem sleep): aguarda no servidor até o vídeo mudar de estado ou concluir (ready/draft/failed), ou até timeout_seconds (1 a 60s, padrão 45s). Retorna status, progress (0-100) e estimated_remaining_seconds.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "ID do vídeo em processamento." },
        timeout_seconds: { type: "number", description: "Tempo máximo de espera nesta chamada (1 a 60s, padrão 45s)." },
        wait_until: {
          type: "string",
          enum: ["terminal", "stage_change"],
          description: "'terminal' (padrão: aguarda ficar ready/draft/failed) ou 'stage_change' (retorna assim que avançar de etapa).",
        },
      },
      required: ["video_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "wait_for_job",
    description:
      "Long-poll eficiente (sem sleep) para qualquer job_id (especialmente render_clip ou transcribe_video): aguarda no servidor até concluir (done/failed) ou atingir timeout_seconds (1 a 60s, padrão 45s). Inclui progress (0-100), ETA e public_url quando pronto.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "ID do job." },
        timeout_seconds: { type: "number", description: "Tempo máximo de espera nesta chamada (1 a 60s, padrão 45s)." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
  },
  {
    name: "get_render_status",
    description:
      "Consulta o status, progress (0 a 100), estimativa de tempo restante e metadados de um render MP4. Quando concluído e o servidor está em HTTPS, inclui public_url assinada imediatamente.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string" },
      },
      required: ["render_id"],
      additionalProperties: false,
    },
    _meta: UI_TOOL_META,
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
    _meta: UI_TOOL_META,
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
    description:
      "Publica imediatamente ou agenda um corte renderizado em uma conta conectada. Agendamentos futuros ficam na fila da Agenda do Cutso (status 'scheduled', result null) e são enviados ao provedor/Postso somente no horário programado.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string" },
        account_id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        scheduled_at: {
          type: "number",
          description: "Timestamp Unix em segundos (opcional; omite para publicar agora. Se futuro, o Cutso mantém na Agenda até a hora marcada e só então envia ao Postso/rede).",
        },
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
    _meta: UI_TOOL_META,
  },
  {
    name: "delete_post",
    description:
      "Gerencia remoção na Agenda: em posts com status 'scheduled', omitir remove=true apenas cancela (muda para status 'cancelled' mantendo histórico); passe remove=true (ou chame em post failed/cancelled) para apagar definitivamente.",
    inputSchema: {
      type: "object",
      properties: {
        post_id: { type: "string" },
        remove: {
          type: "boolean",
          description: "Se true, remove definitivamente mesmo se estava 'scheduled' (padrão: false — apenas cancela agendados e remove failed/cancelled).",
        },
      },
      required: ["post_id"],
      additionalProperties: false,
    },
  },
];

async function executeMcpTool(
  uid: number,
  name: string,
  args: Record<string, unknown>,
  reqOrigin?: string,
  onProgressTick?: (progress: number, message: string) => void
): Promise<Record<string, unknown>> {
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
          const p = services.getVideoProgressInfo(v);
          return {
            video_id: v.id,
            title: v.title,
            author: v.author,
            duration: v.duration,
            status: v.status,
            ...p,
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
      const includeFailed = args.include_failed === true || statusFilter === "failed";
      const allUserVideos = [...db.videos.values()].filter((v) => v.user_id === uid);
      const hiddenFailedCount =
        !statusFilter && !includeFailed
          ? allUserVideos.filter((v) => v.status === "failed").length
          : 0;
      const items = allUserVideos
        .filter((v) => {
          if (statusFilter) return v.status === statusFilter;
          return includeFailed || v.status !== "failed";
        })
        .sort((a, b) => b.created_at - a.created_at)
        .map((v) => {
          const p = services.getVideoProgressInfo(v);
          return {
            video_id: v.id,
            title: v.title,
            author: v.author,
            duration: v.duration,
            status: v.status,
            ...p,
            analysis_engine: services.resolveAnalysisEngine(v),
            ai_label: v.ai_label ?? null,
            clips_count: services.listClips(v.id).length,
            error: v.error,
            error_detail: v.error_detail ?? null,
            options: v.options,
            created_at: v.created_at,
          };
        });
      return {
        videos: items,
        ...(hiddenFailedCount > 0 ? { hidden_failed_count: hiddenFailedCount } : {}),
      };
    }

    case "get_video_config_and_transcript": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const sort = args.sort === "chronological" ? "chronological" : "score";
      const tr = db.transcripts.get(v.id) || {
        language: "und",
        duration: v.duration || 0,
        source: "none",
        segments: [],
      };
      const p = services.getVideoProgressInfo(v);
      return {
        video_id: v.id,
        title: v.title,
        author: v.author,
        source_url: v.source_url,
        duration: v.duration,
        resolution: v.resolution,
        status: v.status,
        ...p,
        analysis_engine: services.resolveAnalysisEngine(v),
        ai_label: v.ai_label ?? null,
        has_real_media: v.has_real_media,
        error: v.error,
        error_detail: v.error_detail ?? null,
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
        existing_clips: services.listClips(v.id, sort),
      };
    }

    case "add_video_url": {
      const url = String(args.url || "").trim();
      services.assertSafeExternalUrl(url);
      const opts = services.validateAndSanitizeAnalysisOptions(args, {
        save_as_draft: true,
        skip_transcription: false,
        focus: "viral",
        custom_prompt: "",
        min_len: 30,
        max_len: 90,
        max_clips: 8,
        mode: "fill",
        captions: true,
        caption_style: "yellow",
        caption_size: "md",
        uppercase: true,
        show_title: false,
        title_position: "top",
        title_duration: "always",
        title_background: "none",
        show_credits: false,
        credits_text: "",
      });
      const selectionMode = opts.save_as_draft ? "manual" : "ai";
      const meta = await services.probeUrlMetadata(url, uid);
      const added = services.addVideoUrl(url, uid, opts, meta);
      const waitSeconds =
        typeof args.wait_seconds === "number" && args.wait_seconds > 0
          ? Math.min(60, args.wait_seconds)
          : 0;
      if (waitSeconds > 0) {
        const waited = await services.waitForJob(added.job_id, uid, {
          timeout_seconds: waitSeconds,
          reqOrigin,
          onProgressTick: onProgressTick
            ? (snap) => onProgressTick(Number(snap.progress ?? 0), String(snap.message || "processando"))
            : undefined,
        });
        return {
          ...added,
          selection: selectionMode,
          save_as_draft: opts.save_as_draft,
          metadata: meta,
          ...waited,
        };
      }
      const snap = services.getJobSnapshot(added.job_id, uid, reqOrigin);
      return {
        ...added,
        selection: selectionMode,
        save_as_draft: opts.save_as_draft,
        metadata: meta,
        status: "queued",
        progress: snap.progress,
        estimated_remaining_seconds: snap.estimated_remaining_seconds,
      };
    }

    case "delete_video": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      services.deleteVideoProject(v.id);
      return { ok: true, video_id: v.id };
    }

    case "save_ai_clips": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const clips = Array.isArray(args.clips) ? args.clips : [];
      const sort = args.sort === "chronological" ? "chronological" : "score";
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
        { append: args.append === true, sort }
      );
      const warnings = services.getClipDurationWarnings(saved, v);
      return {
        ok: true,
        video_id: v.id,
        status: "ready",
        analysis_engine: "mcp",
        sort,
        clips_count: saved.length,
        warnings,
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
        analysis_engine: result.engine,
        ai_error: result.ai_error,
        warning: result.warning,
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

    case "skip_transcription": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const res = services.skipTranscription(v.id, uid);
      return { ok: true, video_id: v.id, ...res };
    }

    case "update_transcript": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const replacements = Array.isArray(args.replacements)
        ? (args.replacements as Array<{ find: string; replace: string }>)
        : null;
      if (replacements && replacements.length > 0) {
        const existing = db.transcripts.get(v.id);
        if (!existing || existing.segments.length === 0) {
          throw new Error("o vídeo ainda não tem transcrição para corrigir por substituição");
        }
        const patched = services.patchTranscriptSegments(existing, replacements);
        db.transcripts.set(v.id, patched.transcript);
        saveStore();
        return {
          ok: true,
          video_id: v.id,
          source: patched.transcript.source || "manual",
          replacements_applied: patched.replacements_applied,
          segments_count: patched.transcript.segments.length,
        };
      }
      if (typeof args.text === "string") {
        const tr = services.buildTranscriptFromPlainText(args.text, v.duration || 120);
        db.transcripts.set(v.id, tr);
        saveStore();
        return {
          ok: true,
          video_id: v.id,
          source: tr.source || "manual",
          replacements_applied: 0,
          segments_count: tr.segments.length,
        };
      }
      throw new Error("informe 'replacements' ou 'text' para atualizar a transcrição");
    }

    case "list_clips": {
      const v = requireOwnedVideo(String(args.video_id || ""));
      const sort = args.sort === "chronological" ? "chronological" : "score";
      return { video_id: v.id, sort, clips: services.listClips(v.id, sort) };
    }

    case "update_clip": {
      const c = requireOwnedClip(String(args.clip_id || ""));
      const updated = services.updateClip(c, args as Record<string, unknown>);
      const ownerVideo = db.videos.get(updated.video_id);
      const warnings = ownerVideo ? services.getClipDurationWarnings([updated], ownerVideo) : [];
      return { ...updated, warnings };
    }

    case "delete_clip": {
      const c = requireOwnedClip(String(args.clip_id || ""));
      services.deleteClip(c.id);
      return { ok: true, clip_id: c.id, video_id: c.video_id };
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
        show_credits: args.show_credits,
        credits_text: args.credits_text,
      });
      const waitSeconds =
        typeof args.wait_seconds === "number" && args.wait_seconds > 0
          ? Math.min(60, args.wait_seconds)
          : 0;
      if (waitSeconds > 0) {
        const waited = await services.waitForJob(started.job_id, uid, {
          timeout_seconds: waitSeconds,
          reqOrigin,
          onProgressTick: onProgressTick
            ? (snap) => onProgressTick(Number(snap.progress ?? 0), String(snap.message || "renderizando"))
            : undefined,
        });
        const renderObj = (waited.render && typeof waited.render === "object"
          ? waited.render
          : {}) as Record<string, unknown>;
        return {
          ...started,
          ...renderObj,
          id: started.render_id,
          job_status: waited.status,
          completed: waited.completed,
          timed_out: waited.timed_out,
          progress: waited.progress,
          message: waited.message,
          elapsed_seconds: waited.elapsed_seconds,
          estimated_remaining_seconds: waited.estimated_remaining_seconds,
        };
      }
      const snap = services.getJobSnapshot(started.job_id, uid, reqOrigin);
      return {
        ...started,
        progress: snap.progress,
        estimated_remaining_seconds: snap.estimated_remaining_seconds,
      };
    }

    case "get_job_status": {
      const jid = String(args.job_id || "");
      return services.getJobSnapshot(jid, uid, reqOrigin);
    }

    case "wait_for_video": {
      const vid = String(args.video_id || "");
      const timeoutSec = typeof args.timeout_seconds === "number" ? args.timeout_seconds : 45;
      const waitUntil = args.wait_until === "stage_change" ? "stage_change" : "terminal";
      return await services.waitForVideo(vid, uid, {
        timeout_seconds: timeoutSec,
        wait_until: waitUntil,
        onProgressTick: onProgressTick
          ? (snap) => onProgressTick(Number(snap.progress ?? 0), String(snap.message || snap.status || "aguardando"))
          : undefined,
      });
    }

    case "wait_for_job": {
      const jid = String(args.job_id || "");
      const timeoutSec = typeof args.timeout_seconds === "number" ? args.timeout_seconds : 45;
      return await services.waitForJob(jid, uid, {
        timeout_seconds: timeoutSec,
        reqOrigin,
        onProgressTick: onProgressTick
          ? (snap) => onProgressTick(Number(snap.progress ?? 0), String(snap.message || snap.status || "aguardando"))
          : undefined,
      });
    }

    case "get_render_status": {
      const rid = String(args.render_id || "");
      const r = db.renders.get(rid);
      if (!r) throw new Error("render não encontrado");
      const clip = requireOwnedClip(r.clip_id);
      const p = services.getRenderProgressInfo(r);
      return {
        id: r.id,
        clip_id: r.clip_id,
        clip_title: clip.title,
        status: r.status,
        ...p,
        duration: r.duration,
        size: r.size,
        error: r.error,
        file_url: r.status === "completed" ? `/api/renders/${r.id}/file` : null,
        public_url: r.status === "completed" ? auth.publicRenderUrl(r.id, reqOrigin) : null,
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
          const p = services.getRenderProgressInfo(r);
          return {
            id: r.id,
            clip_id: r.clip_id,
            clip_title: clip.title,
            video_id: video.id,
            video_title: video.title,
            status: r.status,
            ...p,
            duration: r.duration,
            size: r.size,
            error: r.error,
            public_url: r.status === "completed" ? auth.publicRenderUrl(r.id, reqOrigin) : null,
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

function buildMcpAppHtml(): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root {
    --bg: #0f0f14;
    --card: #16161e;
    --line: #272736;
    --fg: #f3f3f7;
    --mut: #9494a8;
    --acc: #a195ff;
    --ok: #34d399;
    --warn: #fbbf24;
    --bad: #f87171;
    color-scheme: dark;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 12px;
    font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: var(--bg);
    color: var(--fg);
    font-size: 13px;
    line-height: 1.45;
  }
  .hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--line);
  }
  .brand { font-weight: 700; font-size: 13.5px; color: var(--fg); }
  .sub { font-size: 12px; color: var(--mut); }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 10px;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 11px 12px;
  }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .title { font-weight: 600; font-size: 13.5px; color: var(--fg); margin: 0; }
  .meta { font-size: 12px; color: var(--mut); margin-top: 4px; }
  .badge {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 600;
    background: rgba(161, 149, 255, 0.14);
    color: var(--acc);
    border: 1px solid rgba(161, 149, 255, 0.25);
  }
  .ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.3); background: rgba(52, 211, 153, 0.1); }
  .warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.3); background: rgba(251, 191, 36, 0.1); }
  .bad { color: var(--bad); border-color: rgba(248, 113, 113, 0.3); background: rgba(248, 113, 113, 0.1); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; }
  video {
    width: 100%;
    max-width: 280px;
    aspect-ratio: 9 / 16;
    background: #000;
    border-radius: 8px;
    margin-top: 8px;
    display: block;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 8px;
    padding: 6px 10px;
    border-radius: 7px;
    border: 1px solid var(--line);
    background: #1f1f2b;
    color: var(--fg);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
  }
  .btn:hover { border-color: var(--acc); }
  .segs {
    max-height: 220px;
    overflow-y: auto;
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .seg { display: flex; gap: 8px; font-size: 12px; }
  .seg .ts { color: var(--acc); min-width: 44px; font-family: ui-monospace, monospace; }
  .empty { color: var(--mut); font-size: 12.5px; padding: 12px; text-align: center; }
</style>
</head>
<body>
<div id="root"><div class="empty">Aguardando dados do Cutso MCP...</div></div>
<script>
(function () {
  var root = document.getElementById("root");
  var rpcSeq = 1;

  function send(msg) {
    try { window.parent.postMessage(msg, "*"); } catch (e) {}
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  function fmt(sec) {
    var n = Math.max(0, Math.round(Number(sec) || 0));
    var h = Math.floor(n / 3600);
    var m = Math.floor((n % 3600) / 60);
    var r = n % 60;
    if (h > 0) return h + ":" + String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
    return m + ":" + String(r).padStart(2, "0");
  }

  function badgeCls(st) {
    if (st === "ready" || st === "completed" || st === "published") return "ok";
    if (st === "failed" || st === "cancelled") return "bad";
    return "warn";
  }

  function openExternal(url) {
    if (!url) return;
    send({ jsonrpc: "2.0", id: ++rpcSeq, method: "ui/open-link", params: { url: url } });
  }

  function renderClipCard(c) {
    var tags = c.hashtags ? '<div class="meta">' + esc(c.hashtags) + "</div>" : "";
    var desc = c.description ? '<div class="meta">' + esc(c.description) + "</div>" : "";
    var reason = c.reason ? '<div class="meta">' + esc(c.reason) + "</div>" : "";
    return '<div class="card">' +
      '<div class="row"><div class="title">' + esc(c.title || "Corte") + '</div>' +
      '<span class="badge">' + esc(c.score != null ? c.score + "/10" : "-") + "</span></div>" +
      '<div class="meta mono">' + fmt(c.start) + " – " + fmt(c.end) + " (" + Math.max(1, Math.round((c.end || 0) - (c.start || 0))) + "s) · ID " + esc(c.id || "") + "</div>" +
      desc + tags + reason +
    "</div>";
  }

  function renderRenderCard(r) {
    var st = r.status || "queued";
    var info = [];
    if (r.duration) info.push(fmt(r.duration));
    if (r.size) info.push((r.size / 1e6).toFixed(1) + " MB");
    var player = st === "completed" && r.public_url
      ? '<video controls playsinline preload="metadata" src="' + esc(r.public_url) + '"></video>' +
        '<button type="button" class="btn" data-open="' + esc(r.public_url) + '">Abrir / Baixar MP4 ↗</button>'
      : (st === "completed" ? '<div class="meta">Concluído (defina HTTPS/CUTSO_PUBLIC_URL para prévia direta)</div>' : "");
    var errHtml = r.error ? '<div class="meta" style="color:var(--bad)">' + esc(r.error) + "</div>" : "";
    return '<div class="card">' +
      '<div class="row"><div class="title">' + esc(r.clip_title || ("Render " + (r.id || ""))) + '</div>' +
      '<span class="badge ' + badgeCls(st) + '">' + esc(st) + "</span></div>" +
      '<div class="meta mono">render: ' + esc(r.id || "") + (info.length ? " · " + esc(info.join(" · ")) : "") + "</div>" +
      player + errHtml +
    "</div>";
  }

  function renderPayload(data) {
    if (!data || typeof data !== "object") {
      root.innerHTML = '<div class="empty">Nenhum dado estruturado disponível.</div>';
      return;
    }

    function progressBarHtml(item) {
      if (item.progress == null) return "";
      var pct = Math.max(0, Math.min(100, Number(item.progress) || 0));
      var eta = item.estimated_remaining_seconds > 0 ? " · ~" + item.estimated_remaining_seconds + "s" : "";
      var msg = item.message ? esc(item.message) + " · " : "";
      return '<div style="margin-top:6px;background:#222230;border-radius:999px;height:5px;overflow:hidden"><div style="height:100%;width:' + pct + '%;background:var(--acc)"></div></div>' +
        '<div class="meta">' + msg + pct + "%" + eta + "</div>";
    }

    if (Array.isArray(data.drafts) || Array.isArray(data.videos)) {
      var list = data.drafts || data.videos;
      var label = data.drafts ? "Rascunhos MCP" : "Vídeos do Workspace";
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Cutso · ' + label + '</span><span class="sub">' + list.length + ' itens</span></div>' +
        (list.length
          ? '<div class="grid">' + list.map(function (v) {
              var st = v.status || "pending";
              var inProg = st === "queued" || st === "downloading" || st === "transcribing" || st === "selecting";
              return '<div class="card">' +
                '<div class="row"><div class="title">' + esc(v.title || "Sem título") + '</div>' +
                '<span class="badge ' + badgeCls(st) + '">' + esc(st) + '</span></div>' +
                '<div class="meta">' + esc(v.author || "") + (v.duration ? " · " + fmt(v.duration) : "") +
                (v.analysis_engine ? " · motor: " + esc(v.analysis_engine) : "") + '</div>' +
                '<div class="meta mono">ID: ' + esc(v.video_id) + (v.clips_count != null ? " · " + v.clips_count + " cortes" : "") + '</div>' +
                (inProg ? progressBarHtml(v) : "") +
              "</div>";
            }).join("") + "</div>"
          : '<div class="empty">Nenhum item encontrado.</div>');
    } else if (data.job_id && (data.kind || data.video || data.render)) {
      var jst = data.status || "running";
      var ent = data.render ? renderRenderCard(Object.assign({ id: data.render.render_id }, data.render)) : "";
      var vidMeta = data.video ? '<div class="meta">Vídeo: ' + esc(data.video.title || data.video.video_id) + ' (' + esc(data.video.status) + ')</div>' : "";
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Cutso · Job ' + esc(data.job_id) + '</span><span class="badge ' + badgeCls(data.completed && jst === "done" ? "completed" : jst) + '">' + esc(jst) + '</span></div>' +
        '<div class="card">' + progressBarHtml(data) + vidMeta + '</div>' + ent;
    } else if (data.video_id && !data.transcript && !Array.isArray(data.clips) && data.progress != null) {
      root.innerHTML = '<div class="hdr"><span class="brand">✂ ' + esc(data.title || "Vídeo") + '</span><span class="badge ' + badgeCls(data.status) + '">' + esc(data.status) + '</span></div>' +
        '<div class="card"><div class="meta mono">ID: ' + esc(data.video_id) + (data.clips_count != null ? " · " + data.clips_count + " cortes" : "") + '</div>' + progressBarHtml(data) + '</div>';
    } else if (data.transcript && data.video_id) {
      var segs = (data.transcript.segments || []).slice(0, 60);
      var clips = Array.isArray(data.existing_clips) ? data.existing_clips : [];
      root.innerHTML = '<div class="hdr"><span class="brand">✂ ' + esc(data.title || "Vídeo") + '</span>' +
        '<span class="badge ' + badgeCls(data.status) + '">' + esc(data.status) + (data.analysis_engine ? " · " + esc(data.analysis_engine) : "") + '</span></div>' +
        '<div class="meta">' + esc(data.author || "") + (data.duration ? " · " + fmt(data.duration) : "") +
        " · fonte transcrição: " + esc(data.transcript.source || "none") + " (" + (data.transcript.segments_count || 0) + " trechos)</div>" +
        (segs.length ? '<div class="segs">' + segs.map(function (s) {
          return '<div class="seg"><span class="ts">' + fmt(s.start) + '</span><span>' + esc(s.text) + '</span></div>';
        }).join("") + "</div>" : "") +
        (clips.length ? '<div style="margin-top:10px;font-weight:600">Cortes (' + clips.length + ')</div><div class="grid" style="margin-top:6px">' + clips.map(renderClipCard).join("") + "</div>" : "");
    } else if (Array.isArray(data.clips)) {
      var sortTxt = data.sort ? " · ordem: " + esc(data.sort) : "";
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Cortes (' + data.clips.length + ')</span><span class="sub">' +
        (data.analysis_engine ? "motor: " + esc(data.analysis_engine) : "") + sortTxt + '</span></div>' +
        (data.clips.length ? '<div class="grid">' + data.clips.map(renderClipCard).join("") + '</div>' : '<div class="empty">Nenhum corte encontrado.</div>');
    } else if (Array.isArray(data.renders)) {
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Exportados (' + data.renders.length + ')</span></div>' +
        (data.renders.length ? '<div class="grid">' + data.renders.map(renderRenderCard).join("") + '</div>' : '<div class="empty">Nenhum render encontrado.</div>');
    } else if (data.clip_id && (data.file_url !== undefined || data.public_url !== undefined)) {
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Render MP4</span></div>' + renderRenderCard(data);
    } else if (Array.isArray(data.posts)) {
      root.innerHTML = '<div class="hdr"><span class="brand">✂ Agenda (' + data.posts.length + ')</span></div>' +
        (data.posts.length ? '<div class="grid">' + data.posts.map(function (p) {
          return '<div class="card">' +
            '<div class="row"><div class="title">' + esc(p.title || "Post") + '</div>' +
            '<span class="badge ' + badgeCls(p.status) + '">' + esc(p.status) + '</span></div>' +
            '<div class="meta">' + esc(p.network || p.provider || "") + (p.scheduled_at ? " · " + new Date(p.scheduled_at * 1000).toLocaleString() : "") + '</div>' +
            (p.error ? '<div class="meta" style="color:var(--bad)">' + esc(p.error) + '</div>' : "") +
          "</div>";
        }).join("") + '</div>' : '<div class="empty">Nenhum post agendado.</div>');
    } else {
      root.innerHTML = '<div class="card"><pre class="mono" style="margin:0;white-space:pre-wrap">' + esc(JSON.stringify(data, null, 2)) + "</pre></div>";
    }

    root.querySelectorAll("[data-open]").forEach(function (b) {
      b.onclick = function () { openExternal(b.getAttribute("data-open")); };
    });
    notifySize();
  }

  function notifySize() {
    send({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { height: Math.ceil(document.documentElement.scrollHeight) }
    });
  }

  window.addEventListener("message", function (ev) {
    var msg = ev && ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.id === 1 && msg.result) {
      send({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
      return;
    }
    if (msg.method === "ui/notifications/tool-result" && msg.params) {
      var payload = msg.params.structuredContent;
      if (!payload && Array.isArray(msg.params.content) && msg.params.content[0] && msg.params.content[0].text) {
        try { payload = JSON.parse(msg.params.content[0].text); } catch (e) {}
      }
      if (payload) renderPayload(payload);
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(notifySize).observe(document.body);
  }

  send({
    jsonrpc: "2.0",
    id: 1,
    method: "ui/initialize",
    params: {
      appInfo: { name: "cutso-panel", version: "0.3.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    }
  });
})();
</script>
</body>
</html>`;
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

const MCP_TOOLS_HASH = sha256(JSON.stringify(MCP_TOOLS)).slice(0, 12);
const sseStreams = new Map<string, { userId: number; sessionId: string | null; res: Response }>();
const sessionToolsHash = new Map<string, string>();

export function notifyToolsListChanged(userId?: number): number {
  const payload = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  let sent = 0;
  for (const [streamId, entry] of sseStreams.entries()) {
    if (userId !== undefined && entry.userId !== userId) continue;
    try {
      entry.res.write(`event: message\ndata: ${payload}\n\n`);
      sent++;
    } catch {
      sseStreams.delete(streamId);
    }
  }
  return sent;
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
      const sid = String(req.headers["mcp-session-id"] || "").trim() || null;
      const streamId = newId();
      sseStreams.set(streamId, { userId: authCtx.userId, sessionId: sid, res });
      res.write(
        `event: ready\ndata: ${JSON.stringify({ server: "Cutso MCP", tools: MCP_TOOLS.length, tools_hash: MCP_TOOLS_HASH })}\n\n`
      );
      if (sid) {
        const knownHash = sessionToolsHash.get(sid);
        if (knownHash && knownHash !== MCP_TOOLS_HASH) {
          sessionToolsHash.set(sid, MCP_TOOLS_HASH);
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`);
        }
      }
      const timer = setInterval(() => {
        res.write(": ping\n\n");
      }, 25000);
      req.on("close", () => {
        clearInterval(timer);
        sseStreams.delete(streamId);
      });
      return;
    }
    res.json({
      name: "Cutso MCP",
      version: "0.4.0",
      tools_hash: MCP_TOOLS_HASH,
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
    if (sid) {
      disconnectMcpSession(authCtx.userId, sid);
      sessionToolsHash.delete(sid);
    }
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
      sessionToolsHash.set(sid, MCP_TOOLS_HASH);
      saveStore();
      res.setHeader("Mcp-Session-Id", sid);
      res.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: {
            tools: { listChanged: true },
            resources: { listChanged: false },
            tasks: {
              list: {},
              cancel: {},
              requests: {
                tools: {
                  call: {},
                },
              },
            },
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: [UI_MIME_TYPE],
              },
              "io.modelcontextprotocol/tasks": {},
            },
          },
          serverInfo: {
            name: "Cutso",
            version: "0.4.0",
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
        sessionToolsHash.set(incomingSid, MCP_TOOLS_HASH);
        saveStore();
      }
      res.json({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
      return;
    }

    if (method === "tasks/get") {
      try {
        const taskId = String(rpc.params?.taskId || "");
        if (!taskId) throw new Error("taskId é obrigatório");
        const rec = resolveUserTaskRecord(authCtx.userId, taskId, auth.getRequestOrigin(req));
        const st = inspectMcpTaskState(rec);
        res.json({
          jsonrpc: "2.0",
          id,
          result: {
            ...st.task,
            _meta: {
              progress: st.progress,
              estimated_remaining_seconds: st.estimated_remaining_seconds,
              ...(st.task.status === "completed" && st.snapshot ? { result: st.snapshot } : {}),
            },
          },
        });
      } catch (err) {
        res.json({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: err instanceof Error ? err.message : "tarefa não encontrada",
          },
        });
      }
      return;
    }

    if (method === "tasks/list") {
      pruneExpiredTasks();
      const items = new Map<string, ReturnType<typeof inspectMcpTaskState>["task"]>();
      for (const rec of mcpTasks.values()) {
        if (rec.userId === authCtx.userId) {
          items.set(rec.taskId, inspectMcpTaskState(rec).task);
        }
      }
      for (const job of db.jobs.values()) {
        if (job.user_id === authCtx.userId && !items.has(job.id)) {
          const rec = resolveUserTaskRecord(authCtx.userId, job.id, auth.getRequestOrigin(req));
          items.set(job.id, inspectMcpTaskState(rec).task);
        }
      }
      const sorted = [...items.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 50);
      res.json({ jsonrpc: "2.0", id, result: { tasks: sorted } });
      return;
    }

    if (method === "tasks/cancel") {
      try {
        const taskId = String(rpc.params?.taskId || "");
        if (!taskId) throw new Error("taskId é obrigatório");
        const rec = resolveUserTaskRecord(authCtx.userId, taskId, auth.getRequestOrigin(req));
        rec.cancelled = true;
        rec.lastUpdatedAt = new Date().toISOString();
        if (rec.videoId) {
          try {
            services.skipTranscription(rec.videoId, authCtx.userId);
          } catch {
            // ignore if not transcribing
          }
        }
        mcpTasks.set(rec.taskId, rec);
        const st = inspectMcpTaskState(rec);
        res.json({ jsonrpc: "2.0", id, result: st.task });
      } catch (err) {
        res.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : "tarefa não encontrada" },
        });
      }
      return;
    }

    if (method === "tasks/result") {
      try {
        const taskId = String(rpc.params?.taskId || "");
        if (!taskId) throw new Error("taskId é obrigatório");
        const reqOrigin = auth.getRequestOrigin(req);
        const rec = resolveUserTaskRecord(authCtx.userId, taskId, reqOrigin);
        if (rec.jobId && db.jobs.has(rec.jobId) && !rec.cancelled) {
          await services.waitForJob(rec.jobId, authCtx.userId, { timeout_seconds: 55, reqOrigin });
        }
        const st = inspectMcpTaskState(rec);
        const payload = st.snapshot ?? {
          taskId: rec.taskId,
          status: st.task.status,
          message: st.task.statusMessage,
        };
        const isErr = st.task.status === "failed" || st.task.status === "cancelled";
        res.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: isErr ? st.task.statusMessage : JSON.stringify(payload, null, 2),
              },
            ],
            ...(isErr ? {} : { structuredContent: payload }),
            isError: isErr,
            _meta: { [RELATED_TASK_META_KEY]: { taskId: rec.taskId } },
          },
        });
      } catch (err) {
        res.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: err instanceof Error ? err.message : "tarefa não encontrada" },
        });
      }
      return;
    }

    if (method === "tools/call") {
      const params = rpc.params || {};
      const toolName = String(params.name || "");
      const toolArgs = (params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {}) as Record<string, unknown>;
      const taskParam =
        params.task && typeof params.task === "object"
          ? (params.task as { ttl?: number })
          : null;
      const rpcMeta = (params._meta && typeof params._meta === "object"
        ? params._meta
        : {}) as { progressToken?: string | number };
      const progressToken = rpcMeta.progressToken;
      const wantsSse =
        progressToken !== undefined &&
        String(req.headers.accept || "").toLowerCase().includes("text/event-stream");

      if (incomingSid && db.mcpSessions.has(incomingSid)) {
        const s = db.mcpSessions.get(incomingSid)!;
        s.last_tool = toolName;
        s.last_seen = now();
        saveStore();
      }

      const reqOrigin = auth.getRequestOrigin(req);

      if (taskParam) {
        const createdIso = new Date().toISOString();
        const ttl = typeof taskParam.ttl === "number" && taskParam.ttl > 0 ? taskParam.ttl : 3_600_000;
        const cleanArgs = { ...toolArgs, wait_seconds: 0 };
        try {
          const out = await executeMcpTool(authCtx.userId, toolName, cleanArgs, reqOrigin);
          const jobId = typeof out.job_id === "string" ? out.job_id : undefined;
          const taskId = jobId || `task_${newId()}`;
          const rec: McpTaskRecord = {
            taskId,
            userId: authCtx.userId,
            toolName,
            jobId,
            videoId: typeof out.video_id === "string" ? out.video_id : undefined,
            renderId: typeof out.render_id === "string" ? out.render_id : undefined,
            reqOrigin,
            createdAt: createdIso,
            lastUpdatedAt: createdIso,
            ttl,
            pollInterval: 3000,
            cancelled: false,
            directResult: jobId ? undefined : out,
          };
          mcpTasks.set(taskId, rec);
          const st = inspectMcpTaskState(rec);
          res.json({
            jsonrpc: "2.0",
            id,
            result: {
              task: st.task,
              _meta: { [RELATED_TASK_META_KEY]: { taskId } },
            },
          });
        } catch (err) {
          const taskId = `task_${newId()}`;
          const msg = err instanceof Error ? err.message : "erro ao executar tarefa MCP";
          const rec: McpTaskRecord = {
            taskId,
            userId: authCtx.userId,
            toolName,
            reqOrigin,
            createdAt: createdIso,
            lastUpdatedAt: createdIso,
            ttl,
            pollInterval: 3000,
            cancelled: false,
            directError: msg,
          };
          mcpTasks.set(taskId, rec);
          const st = inspectMcpTaskState(rec);
          res.json({
            jsonrpc: "2.0",
            id,
            result: {
              task: st.task,
              _meta: { [RELATED_TASK_META_KEY]: { taskId } },
            },
          });
        }
        return;
      }

      if (wantsSse) {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
      }

      const emitProgress = wantsSse
        ? (progress: number, message: string) => {
            res.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progressToken, progress, total: 100, message },
              })}\n\n`
            );
          }
        : undefined;

      const sendFinal = (payload: Record<string, unknown>) => {
        if (wantsSse) {
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          res.end();
        } else {
          res.json(payload);
        }
      };

      try {
        const out = await executeMcpTool(authCtx.userId, toolName, toolArgs, reqOrigin, emitProgress);
        sendFinal({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
            structuredContent: out,
            isError: false,
          },
        });
      } catch (err) {
        sendFinal({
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
              uri: UI_PANEL_URI,
              name: "Cutso Studio Inline",
              description: "Visualização interativa de clipes, transcrições, renders MP4 e agenda no chat (MCP Apps).",
              mimeType: UI_MIME_TYPE,
            },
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
      const reqOrigin = auth.getRequestOrigin(req);
      if (uri === UI_PANEL_URI) {
        res.json({
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: UI_PANEL_URI,
                mimeType: UI_MIME_TYPE,
                text: buildMcpAppHtml(),
                _meta: {
                  ui: {
                    prefersBorder: true,
                    csp: {
                      connectDomains: [],
                      resourceDomains: reqOrigin ? [reqOrigin] : [],
                      frameDomains: [],
                    },
                  },
                },
              },
            ],
          },
        });
        return;
      }
      const payload =
        uri === "cutso://drafts"
          ? await executeMcpTool(authCtx.userId, "list_drafts", {}, reqOrigin)
          : await executeMcpTool(authCtx.userId, "list_videos", {}, reqOrigin);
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
