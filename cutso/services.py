"""Operações de alto nível usadas pela API, pelo MCP e pela linha de comando."""
from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

from . import config, db, jobs
from .pipeline import download as dl
from .pipeline import render as rd
from .pipeline import select as sel
from .pipeline import transcribe as tr


def video_dir(video_id: str) -> Path:
    return config.VIDEOS_DIR / video_id


# ---------- vídeos ----------

def add_video_url(url: str, user_id: int | None = None) -> dict:
    vid = db.new_id()
    db.run(
        "INSERT INTO videos(id,user_id,source_url,status,created_at) VALUES(?,?,?,?,?)",
        (vid, user_id, url, "queued", db.now()),
    )
    jid = jobs.enqueue("analyze", {"video_id": vid}, user_id)
    return {"video_id": vid, "job_id": jid}


def add_video_file(path: Path, title: str | None = None, user_id: int | None = None) -> dict:
    vid = db.new_id()
    d = video_dir(vid)
    d.mkdir(parents=True, exist_ok=True)
    dest = d / ("source" + path.suffix.lower())
    shutil.copy(str(path), dest)
    info = dl.media_info(dest)
    db.run(
        "INSERT INTO videos(id,user_id,title,duration,path,status,created_at) VALUES(?,?,?,?,?,?,?)",
        (vid, user_id, title or path.stem, info["duration"], str(dest), "queued", db.now()),
    )
    jid = jobs.enqueue("analyze", {"video_id": vid}, user_id)
    return {"video_id": vid, "job_id": jid}


def get_video(video_id: str) -> dict | None:
    v = db.one("SELECT * FROM videos WHERE id=?", (video_id,))
    if v:
        v["clips_count"] = db.one("SELECT COUNT(*) n FROM clips WHERE video_id=?", (video_id,))["n"]
    return v


def list_videos(user_id: int | None = None) -> list[dict]:
    if user_id is None:
        return db.q("SELECT * FROM videos ORDER BY created_at DESC")
    return db.q("SELECT * FROM videos WHERE user_id=? ORDER BY created_at DESC", (user_id,))


def load_transcript(video_id: str) -> dict:
    p = video_dir(video_id) / "transcript.json"
    if not p.exists():
        raise FileNotFoundError("vídeo ainda não foi transcrito")
    return json.loads(p.read_text())


@jobs.handler("analyze")
def _analyze(job_id: str, payload: dict[str, Any]) -> None:
    vid = payload["video_id"]
    v = db.one("SELECT * FROM videos WHERE id=?", (vid,))
    if not v:
        raise RuntimeError("vídeo não existe")
    try:
        d = video_dir(vid)
        d.mkdir(parents=True, exist_ok=True)
        if not v["path"]:
            db.run("UPDATE videos SET status=? WHERE id=?", ("downloading", vid))
            jobs.progress(job_id, 2, "baixando vídeo")
            meta = dl.probe_url(v["source_url"])
            db.run("UPDATE videos SET title=?, author=?, duration=? WHERE id=?",
                   (meta["title"], meta["author"], meta["duration"], vid))
            path = dl.download(v["source_url"], d)
            db.run("UPDATE videos SET path=? WHERE id=?", (str(path), vid))
            v["path"] = str(path)
        db.run("UPDATE videos SET status=? WHERE id=?", ("transcribing", vid))
        jobs.progress(job_id, 10, "transcrevendo (local)")
        transcript = tr.transcribe(
            Path(v["path"]), d / "transcript.json",
            on_progress=lambda p: jobs.progress(job_id, 10 + p * 0.8, "transcrevendo (local)"),
        )
        db.run("UPDATE videos SET status=? WHERE id=?", ("selecting", vid))
        jobs.progress(job_id, 92, "escolhendo os melhores trechos")
        regenerate_clips(vid, transcript)
        db.run("UPDATE videos SET status=?, error=NULL WHERE id=?", ("ready", vid))
    except Exception as e:  # noqa: BLE001
        db.run("UPDATE videos SET status=?, error=? WHERE id=?", ("failed", str(e)[:500], vid))
        raise


def regenerate_clips(video_id: str, transcript: dict | None = None, **opts: Any) -> list[dict]:
    transcript = transcript or load_transcript(video_id)
    db.run("DELETE FROM clips WHERE video_id=?", (video_id,))
    found = sel.select_clips(transcript, **opts)
    for c in found:
        db.run(
            "INSERT INTO clips(id,video_id,title,description,hashtags,start,end,score,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (db.new_id(), video_id, c["title"], c["description"], " ".join(c["hashtags"]),
             c["start"], c["end"], c["score"], c["reason"], db.now()),
        )
    return list_clips(video_id)


# ---------- cortes ----------

def list_clips(video_id: str) -> list[dict]:
    return db.q("SELECT * FROM clips WHERE video_id=? ORDER BY score DESC", (video_id,))


def get_clip(clip_id: str) -> dict | None:
    return db.one("SELECT * FROM clips WHERE id=?", (clip_id,))


def update_clip(clip_id: str, **fields: Any) -> dict:
    allowed = {"title", "description", "hashtags", "start", "end"}
    sets = {k: v for k, v in fields.items() if k in allowed and v is not None}
    if sets:
        db.run(f"UPDATE clips SET {', '.join(k + '=?' for k in sets)} WHERE id=?", (*sets.values(), clip_id))
    return get_clip(clip_id)  # type: ignore[return-value]


# ---------- renders ----------

def start_render(clip_id: str, user_id: int | None = None, **options: Any) -> dict:
    clip = get_clip(clip_id)
    if not clip:
        raise ValueError("corte não existe")
    rid = db.new_id()
    db.run("INSERT INTO renders(id,clip_id,options,status,created_at) VALUES(?,?,?,?,?)",
           (rid, clip_id, db.dumps(options), "queued", db.now()))
    jid = jobs.enqueue("render", {"render_id": rid}, user_id)
    return {"render_id": rid, "job_id": jid}


def get_render(render_id: str) -> dict | None:
    return db.one("SELECT * FROM renders WHERE id=?", (render_id,))


def list_renders(clip_id: str | None = None) -> list[dict]:
    if clip_id:
        return db.q("SELECT * FROM renders WHERE clip_id=? ORDER BY created_at DESC", (clip_id,))
    return db.q("SELECT * FROM renders ORDER BY created_at DESC")


@jobs.handler("render")
def _render(job_id: str, payload: dict[str, Any]) -> None:
    rid = payload["render_id"]
    r = db.one("SELECT * FROM renders WHERE id=?", (rid,))
    clip = get_clip(r["clip_id"])
    video = get_video(clip["video_id"])
    opts = json.loads(r["options"] or "{}")
    db.run("UPDATE renders SET status=? WHERE id=?", ("processing", rid))
    try:
        out = config.RENDERS_DIR / f"{rid}.mp4"
        info = rd.render(
            Path(video["path"]), load_transcript(clip["video_id"]), clip["start"], clip["end"], out,
            mode=opts.get("mode", "fill"), crop_x=float(opts.get("crop_x", 0.5)),
            captions=bool(opts.get("captions", True)), upper=bool(opts.get("uppercase", True)),
            max_seconds=opts.get("max_seconds", config.MAX_REEL_SECONDS),
            on_progress=lambda p: jobs.progress(job_id, p, "renderizando"),
        )
        db.run("UPDATE renders SET status=?, path=?, size=?, duration=?, error=NULL WHERE id=?",
               ("completed", str(out), info["size"], info["duration"], rid))
    except Exception as e:  # noqa: BLE001
        db.run("UPDATE renders SET status=?, error=? WHERE id=?", ("failed", str(e)[:500], rid))
        raise
