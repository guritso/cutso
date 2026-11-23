"""Servidor MCP do Cutso: as mesmas operações da API, para o Claude (ou outro cliente MCP) usar.

Rodar local (stdio):   python -m cutso.mcp_server
Rodar remoto (HTTP):   python -m cutso.mcp_server --http 8765   (defina CUTSO_MCP_TOKEN)
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

from . import config, db, jobs, scheduler, services
from .providers import registry

mcp = MCPServer(
    "cutso",
    instructions=(
        "Cutso transforma vídeos longos em cortes verticais. Fluxo: add_video -> get_job até 'done' -> list_clips "
        "-> (opcional update_clip) -> render_clip -> get_render até 'completed' -> schedule_post. "
        "Reels do Instagram/Facebook têm limite de 89 s; o render recusa cortes maiores."
    ),
)

_owner: int | None = None


def _uid() -> int | None:
    """No MCP todas as operações pertencem ao primeiro usuário cadastrado (dono do servidor)."""
    global _owner
    if _owner is None:
        r = db.one("SELECT id FROM users ORDER BY id LIMIT 1")
        _owner = r["id"] if r else None
    return _owner


def _clip_view(c: dict) -> dict:
    return {**c, "duration": round(c["end"] - c["start"], 1)}


@mcp.tool()
def add_video(url: str) -> dict:
    """Envia um link (YouTube etc.) para análise: baixa, transcreve localmente e escolhe os melhores trechos."""
    return services.add_video_url(url, _uid())


@mcp.tool()
def add_video_file(path: str, title: str | None = None) -> dict:
    """Analisa um arquivo de vídeo que já está no servidor do Cutso."""
    p = Path(path)
    if not p.exists():
        raise ValueError("arquivo não existe no servidor")
    return services.add_video_file(p, title, _uid())


@mcp.tool()
def get_job(job_id: str) -> dict:
    """Estado de uma tarefa (queued, running, done, failed) com progresso."""
    j = jobs.get(job_id)
    if not j:
        raise ValueError("tarefa não encontrada")
    return {k: j[k] for k in ("id", "kind", "status", "progress", "message", "error")}


@mcp.tool()
def list_videos() -> list[dict]:
    """Lista os vídeos analisados, com status e número de cortes."""
    out = []
    for v in services.list_videos(_uid()):
        out.append({k: v.get(k) for k in ("id", "title", "author", "duration", "status", "error")}
                   | {"clips": db.one("SELECT COUNT(*) n FROM clips WHERE video_id=?", (v["id"],))["n"]})
    return out


@mcp.tool()
def list_clips(video_id: str) -> list[dict]:
    """Cortes sugeridos de um vídeo, do melhor para o pior (nota 0-10), com início, fim e motivo."""
    return [_clip_view(c) for c in services.list_clips(video_id)]


@mcp.tool()
def update_clip(clip_id: str, title: str | None = None, description: str | None = None,
                hashtags: str | None = None, start: float | None = None, end: float | None = None) -> dict:
    """Ajusta título, legenda, hashtags e os tempos (segundos) de um corte."""
    c = services.get_clip(clip_id)
    if not c:
        raise ValueError("corte não encontrado")
    s, e = start if start is not None else c["start"], end if end is not None else c["end"]
    if e <= s:
        raise ValueError("o fim precisa ser maior que o início")
    return _clip_view(services.update_clip(clip_id, title=title, description=description,
                                           hashtags=hashtags, start=start, end=end))


@mcp.tool()
def reanalyze(video_id: str, min_len: float = 20, max_len: float = 75, max_clips: int = 12) -> list[dict]:
    """Refaz a escolha de trechos de um vídeo já transcrito, com outros limites de duração."""
    return [_clip_view(c) for c in services.regenerate_clips(video_id, min_len=min_len, max_len=max_len,
                                                            max_clips=max_clips)]


@mcp.tool()
def render_clip(clip_id: str, mode: str = "fill", captions: bool = True, crop_x: float = 0.5) -> dict:
    """Renderiza o corte em 9:16 com legendas, sem marca d'água. mode: 'fill' (recorta) ou 'blur' (fundo desfocado)."""
    if mode not in ("fill", "blur"):
        raise ValueError("mode deve ser 'fill' ou 'blur'")
    return services.start_render(clip_id, _uid(), mode=mode, captions=captions, crop_x=crop_x)


@mcp.tool()
def get_render(render_id: str) -> dict:
    """Estado de um render. Quando 'completed', 'path' é o MP4 no servidor."""
    r = services.get_render(render_id)
    if not r:
        raise ValueError("render não encontrado")
    return {k: r[k] for k in ("id", "clip_id", "status", "path", "duration", "size", "error")}


@mcp.tool()
def list_accounts() -> list[dict]:
    """Contas de publicação conectadas (YouTube, Facebook, Instagram, TikTok ou externas)."""
    return db.q("SELECT id,provider,network,label FROM accounts WHERE user_id=?", (_uid(),))


@mcp.tool()
def list_providers() -> list[dict]:
    """Provedores de publicação disponíveis e os campos que cada um pede."""
    return registry.describe()


@mcp.tool()
def schedule_post(render_id: str, account_id: str, title: str, description: str = "",
                  scheduled_at_iso: str | None = None) -> dict:
    """Agenda a publicação de um render numa conta. scheduled_at_iso com fuso (ex.: 2026-11-24T08:00:00-03:00); vazio = agora."""
    from datetime import datetime

    r = services.get_render(render_id)
    if not r or r["status"] != "completed":
        raise ValueError("render inexistente ou ainda não concluído")
    acc = db.one("SELECT * FROM accounts WHERE id=? AND user_id=?", (account_id, _uid()))
    if not acc:
        raise ValueError("conta não encontrada")
    when = datetime.fromisoformat(scheduled_at_iso).timestamp() if scheduled_at_iso else time.time()
    pid = db.new_id()
    db.run("INSERT INTO posts(id,user_id,render_id,account_id,provider,network,title,description,scheduled_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
           (pid, _uid(), render_id, acc["id"], acc["provider"], acc["network"] or "", title, description, when,
            "scheduled", db.now()))
    return {"id": pid, "scheduled_at": when}


@mcp.tool()
def list_posts() -> list[dict]:
    """Posts agendados e já publicados, com status e erro, se houver."""
    return db.q("SELECT id,provider,network,title,scheduled_at,status,error,result FROM posts WHERE user_id=? ORDER BY scheduled_at DESC", (_uid(),))


def main() -> None:
    config.ensure_dirs()
    jobs.start_worker()
    scheduler.start()
    if "--http" in sys.argv:
        port = int(sys.argv[sys.argv.index("--http") + 1])
        if not os.environ.get("CUTSO_MCP_TOKEN"):
            sys.exit("defina CUTSO_MCP_TOKEN antes de expor o MCP por HTTP")
        import hmac

        import uvicorn

        token = os.environ["CUTSO_MCP_TOKEN"]
        from mcp.server.transport_security import TransportSecuritySettings

        hosts = [h.strip() for h in os.environ.get("CUTSO_MCP_ALLOWED_HOSTS", "").split(",") if h.strip()]
        if hosts:
            # só aceita estes domínios no cabeçalho Host (proteção contra DNS rebinding)
            security = TransportSecuritySettings(
                enable_dns_rebinding_protection=True,
                allowed_hosts=[h for d in hosts for h in (d, d + ":*")],
                allowed_origins=[o for d in hosts for o in (f"https://{d}", f"http://{d}")],
            )
        else:
            # sem lista de domínios, a defesa é o token Bearer (obrigatório acima)
            security = TransportSecuritySettings(enable_dns_rebinding_protection=False)
        inner = mcp.streamable_http_app(transport_security=security)

        async def guarded(scope, receive, send):
            """Exige 'Authorization: Bearer <CUTSO_MCP_TOKEN>' em toda requisição HTTP."""
            if scope["type"] == "http":
                hdr = dict(scope["headers"]).get(b"authorization", b"").decode()
                if not hmac.compare_digest(hdr, f"Bearer {token}"):
                    await send({"type": "http.response.start", "status": 401,
                                "headers": [(b"content-type", b"text/plain")]})
                    await send({"type": "http.response.body", "body": b"unauthorized"})
                    return
            await inner(scope, receive, send)

        uvicorn.run(guarded, host=os.environ.get("CUTSO_MCP_HOST", "127.0.0.1"), port=port, lifespan="on")
    else:
        mcp.run()


if __name__ == "__main__":
    main()
