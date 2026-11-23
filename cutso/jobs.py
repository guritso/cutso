"""Fila de tarefas em segundo plano (um worker; transcrever e renderizar são pesados)."""
from __future__ import annotations

import json
import threading
import time
import traceback
from typing import Any, Callable

from . import db

HANDLERS: dict[str, Callable[[str, dict[str, Any]], None]] = {}
_started = False


def handler(kind: str):
    def deco(fn):
        HANDLERS[kind] = fn
        return fn

    return deco


def enqueue(kind: str, payload: dict[str, Any], user_id: int | None = None) -> str:
    jid = db.new_id()
    t = db.now()
    db.run(
        "INSERT INTO jobs(id,kind,payload,user_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
        (jid, kind, json.dumps(payload), user_id, "queued", t, t),
    )
    return jid


def progress(job_id: str, pct: float, msg: str = "") -> None:
    db.run(
        "UPDATE jobs SET progress=?, message=?, updated_at=? WHERE id=?",
        (round(pct, 1), msg, db.now(), job_id),
    )


def get(job_id: str) -> dict[str, Any] | None:
    return db.one("SELECT * FROM jobs WHERE id=?", (job_id,))


def _claim() -> dict[str, Any] | None:
    row = db.one(
        "UPDATE jobs SET status=?, updated_at=? WHERE id=(SELECT id FROM jobs WHERE status=? ORDER BY created_at LIMIT 1) RETURNING *",
        ("running", db.now(), "queued"),
    )
    db.conn().commit()
    return row


def _loop() -> None:
    while True:
        job = _claim()
        if not job:
            time.sleep(1.0)
            continue
        fn = HANDLERS.get(job["kind"])
        try:
            if not fn:
                raise RuntimeError(f"tarefa desconhecida: {job[kind]}")
            fn(job["id"], json.loads(job["payload"]))
            db.run("UPDATE jobs SET status=?, progress=100, updated_at=? WHERE id=?", ("done", db.now(), job["id"]))
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            db.run(
                "UPDATE jobs SET status=?, error=?, updated_at=? WHERE id=?",
                ("failed", str(e)[:800], db.now(), job["id"]),
            )


def start_worker() -> None:
    global _started
    if _started:
        return
    _started = True
    # tarefas que ficaram "running" por causa de uma queda voltam para a fila
    db.run("UPDATE jobs SET status=? WHERE status=?", ("queued", "running"))
    threading.Thread(target=_loop, name="cutso-worker", daemon=True).start()
