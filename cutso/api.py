"""API HTTP do Cutso (FastAPI)."""
from __future__ import annotations

import json
import shutil
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import auth, config, db, jobs, services

WEB = Path(__file__).parent / "web"


@asynccontextmanager
async def lifespan(_: FastAPI):
    config.ensure_dirs()
    jobs.start_worker()
    try:
        from . import scheduler

        scheduler.start()
    except ImportError:
        pass
    yield


app = FastAPI(title="Cutso", version="0.1.0", lifespan=lifespan)


def current_user(request: Request) -> int:
    uid = auth.read_token(request.cookies.get(auth.COOKIE))
    if uid is None:
        raise HTTPException(401, "faça login")
    return uid


def own_video(video_id: str, uid: int) -> dict:
    v = services.get_video(video_id)
    if not v or v["user_id"] != uid:
        raise HTTPException(404, "vídeo não encontrado")
    return v


def own_clip(clip_id: str, uid: int) -> dict:
    c = services.get_clip(clip_id)
    if not c:
        raise HTTPException(404, "corte não encontrado")
    own_video(c["video_id"], uid)
    return c


def own_render(render_id: str, uid: int) -> dict:
    r = services.get_render(render_id)
    if not r:
        raise HTTPException(404, "render não encontrado")
    own_clip(r["clip_id"], uid)
    return r


# ---------- auth ----------

class Credentials(BaseModel):
    email: str
    password: str


def _set_cookie(resp: Response, uid: int) -> None:
    resp.set_cookie(auth.COOKIE, auth.make_token(uid), max_age=auth.MAX_AGE, httponly=True, samesite="lax",
                    secure=config.PUBLIC_URL.startswith("https"))


@app.get("/api/config")
def public_config() -> dict:
    return {"registration_open": auth.registration_open(), "max_reel_seconds": config.MAX_REEL_SECONDS}


@app.post("/api/auth/register")
def register(body: Credentials, resp: Response) -> dict:
    try:
        uid = auth.register(body.email, body.password)
    except PermissionError as e:
        raise HTTPException(403, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    _set_cookie(resp, uid)
    return {"id": uid, "email": body.email.lower()}


@app.post("/api/auth/login")
def login(body: Credentials, resp: Response) -> dict:
    uid = auth.login(body.email, body.password)
    if uid is None:
        raise HTTPException(401, "e-mail ou senha incorretos")
    _set_cookie(resp, uid)
    return {"id": uid, "email": body.email.lower()}


@app.post("/api/auth/logout")
def logout(resp: Response) -> dict:
    resp.delete_cookie(auth.COOKIE)
    return {"ok": True}


@app.get("/api/me")
def me(uid: int = Depends(current_user)) -> dict:
    u = db.one("SELECT id,email FROM users WHERE id=?", (uid,))
    return u or {}


# ---------- vídeos ----------

class NewVideo(BaseModel):
    url: str


@app.post("/api/videos")
def add_video(body: NewVideo, uid: int = Depends(current_user)) -> dict:
    if not body.url.startswith(("http://", "https://")):
        raise HTTPException(400, "informe um link http(s)")
    return services.add_video_url(body.url.strip(), uid)


@app.post("/api/videos/upload")
def upload_video(file: UploadFile = File(...), uid: int = Depends(current_user)) -> dict:
    tmp_dir = config.DATA_DIR / "uploads"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    tmp = tmp_dir / (db.new_id() + Path(file.filename or "video.mp4").suffix.lower())
    with tmp.open("wb") as f:
        shutil.copyfileobj(file.file, f)
    try:
        return services.add_video_file(tmp, Path(file.filename or "video").stem, uid)
    except RuntimeError as e:
        raise HTTPException(400, str(e))
    finally:
        tmp.unlink(missing_ok=True)


@app.get("/api/videos")
def videos(uid: int = Depends(current_user)) -> list[dict]:
    out = services.list_videos(uid)
    for v in out:
        v["clips_count"] = db.one("SELECT COUNT(*) n FROM clips WHERE video_id=?", (v["id"],))["n"]
        j = db.one("SELECT progress,message FROM jobs WHERE kind=? AND payload LIKE ? ORDER BY created_at DESC LIMIT 1",
                   ("analyze", f'%{v["id"]}%'))
        v["progress"] = j["progress"] if j else None
        v["message"] = j["message"] if j else None
    return out


@app.get("/api/videos/{video_id}")
def video(video_id: str, uid: int = Depends(current_user)) -> dict:
    v = own_video(video_id, uid)
    v["clips"] = services.list_clips(video_id)
    return v


@app.get("/api/videos/{video_id}/source")
def video_source(video_id: str, uid: int = Depends(current_user)) -> FileResponse:
    v = own_video(video_id, uid)
    if not v["path"] or not Path(v["path"]).exists():
        raise HTTPException(404, "arquivo indisponível")
    return FileResponse(v["path"])


@app.post("/api/videos/{video_id}/reanalyze")
def reanalyze(video_id: str, min_len: float = 20, max_len: float = 75, max_clips: int = 12,
              uid: int = Depends(current_user)) -> list[dict]:
    own_video(video_id, uid)
    return services.regenerate_clips(video_id, min_len=min_len, max_len=max_len, max_clips=max_clips)


@app.delete("/api/videos/{video_id}")
def delete_video(video_id: str, uid: int = Depends(current_user)) -> dict:
    own_video(video_id, uid)
    for c in services.list_clips(video_id):
        for r in services.list_renders(c["id"]):
            if r["path"]:
                Path(r["path"]).unlink(missing_ok=True)
    db.run("DELETE FROM videos WHERE id=?", (video_id,))
    shutil.rmtree(services.video_dir(video_id), ignore_errors=True)
    return {"ok": True}


# ---------- cortes e renders ----------

class ClipEdit(BaseModel):
    title: str | None = None
    description: str | None = None
    hashtags: str | None = None
    start: float | None = None
    end: float | None = None


class RenderOptions(BaseModel):
    mode: str = "fill"          # fill = recorta ao centro | blur = vídeo inteiro com fundo desfocado
    crop_x: float = 0.5         # 0 (esquerda) a 1 (direita), usado em "fill"
    captions: bool = True
    uppercase: bool = True
    max_seconds: float | None = config.MAX_REEL_SECONDS


@app.patch("/api/clips/{clip_id}")
def edit_clip(clip_id: str, body: ClipEdit, uid: int = Depends(current_user)) -> dict:
    c = own_clip(clip_id, uid)
    data = body.model_dump(exclude_none=True)
    s, e = data.get("start", c["start"]), data.get("end", c["end"])
    if e <= s:
        raise HTTPException(400, "o fim precisa ser maior que o início")
    return services.update_clip(clip_id, **data)


@app.post("/api/clips/{clip_id}/render")
def render_clip(clip_id: str, body: RenderOptions | None = None, uid: int = Depends(current_user)) -> dict:
    own_clip(clip_id, uid)
    return services.start_render(clip_id, uid, **(body or RenderOptions()).model_dump())


@app.get("/api/clips/{clip_id}/renders")
def clip_renders(clip_id: str, uid: int = Depends(current_user)) -> list[dict]:
    own_clip(clip_id, uid)
    return services.list_renders(clip_id)


@app.get("/api/renders/{render_id}/file")
def render_file(render_id: str, download: bool = False, uid: int = Depends(current_user)) -> FileResponse:
    r = own_render(render_id, uid)
    if r["status"] != "completed" or not r["path"] or not Path(r["path"]).exists():
        raise HTTPException(404, "render ainda não está pronto")
    c = services.get_clip(r["clip_id"])
    name = (c["title"] or "corte").replace("/", "-")[:60] + ".mp4"
    return FileResponse(r["path"], media_type="video/mp4", filename=name if download else None)


@app.get("/api/jobs/{job_id}")
def job(job_id: str, uid: int = Depends(current_user)) -> dict:
    j = jobs.get(job_id)
    if not j or j["user_id"] != uid:
        raise HTTPException(404, "tarefa não encontrada")
    return j


# ---------- contas e agendamento ----------

class AccountIn(BaseModel):
    provider: str
    network: str | None = None
    label: str
    credentials: dict[str, Any] = {}


class PostIn(BaseModel):
    render_id: str
    account_id: str
    title: str
    description: str = ""
    scheduled_at: float | None = None   # epoch em segundos; vazio = publicar agora


@app.get("/api/providers")
def providers_list() -> list[dict]:
    from .providers import registry

    return registry.describe()


@app.get("/api/accounts")
def accounts(uid: int = Depends(current_user)) -> list[dict]:
    rows = db.q("SELECT id,provider,network,label,created_at FROM accounts WHERE user_id=?", (uid,))
    return rows


@app.post("/api/accounts")
def add_account(body: AccountIn, uid: int = Depends(current_user)) -> dict:
    from .providers import registry

    p = registry.get(body.provider)
    if not p:
        raise HTTPException(400, "provedor desconhecido")
    try:
        p.validate_credentials(body.credentials)
    except ValueError as e:
        raise HTTPException(400, str(e))
    aid = db.new_id()
    db.run("INSERT INTO accounts(id,user_id,provider,network,label,credentials,created_at) VALUES(?,?,?,?,?,?,?)",
           (aid, uid, body.provider, body.network, body.label, db.dumps(body.credentials), db.now()))
    return {"id": aid}


@app.delete("/api/accounts/{account_id}")
def del_account(account_id: str, uid: int = Depends(current_user)) -> dict:
    db.run("DELETE FROM accounts WHERE id=? AND user_id=?", (account_id, uid))
    return {"ok": True}


@app.post("/api/posts")
def schedule_post(body: PostIn, uid: int = Depends(current_user)) -> dict:
    import time

    r = own_render(body.render_id, uid)
    if r["status"] != "completed":
        raise HTTPException(400, "renderize o corte antes de agendar")
    acc = db.one("SELECT * FROM accounts WHERE id=? AND user_id=?", (body.account_id, uid))
    if not acc:
        raise HTTPException(404, "conta não encontrada")
    when = body.scheduled_at or time.time()
    pid = db.new_id()
    db.run("INSERT INTO posts(id,user_id,render_id,account_id,provider,network,title,description,scheduled_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
           (pid, uid, body.render_id, acc["id"], acc["provider"], acc["network"] or "", body.title, body.description,
            when, "scheduled", db.now()))
    return {"id": pid, "scheduled_at": when}


@app.get("/api/posts")
def posts(uid: int = Depends(current_user)) -> list[dict]:
    return db.q("SELECT * FROM posts WHERE user_id=? ORDER BY scheduled_at DESC", (uid,))


@app.delete("/api/posts/{post_id}")
def cancel_post(post_id: str, uid: int = Depends(current_user)) -> dict:
    db.run("UPDATE posts SET status=? WHERE id=? AND user_id=? AND status=?", ("cancelled", post_id, uid, "scheduled"))
    return {"ok": True}


@app.get("/public/render/{token}.mp4")
def public_render(token: str) -> FileResponse:
    """URL pública assinada, usada pelo Instagram para baixar o Reel."""
    from . import scheduler

    rid = scheduler.read_public_token(token)
    r = services.get_render(rid) if rid else None
    if not r or not r["path"] or not Path(r["path"]).exists():
        raise HTTPException(404)
    return FileResponse(r["path"], media_type="video/mp4")


# ---------- site ----------

if WEB.exists():
    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
