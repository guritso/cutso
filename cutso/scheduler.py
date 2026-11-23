"""Agendador próprio: a cada 20 s publica os posts que já chegaram na hora."""
from __future__ import annotations

import json
import threading
import time
import traceback
from pathlib import Path

from itsdangerous import URLSafeSerializer

from . import auth, config, db
from .providers import registry

_started = False
RETRIES = 2


def public_render_url(render_id: str) -> str | None:
    if not config.PUBLIC_URL.startswith("https://"):
        return None
    tok = URLSafeSerializer(auth._secret(), salt="cutso-public").dumps(render_id)
    return f"{config.PUBLIC_URL}/public/render/{tok}.mp4"


def read_public_token(tok: str) -> str | None:
    try:
        return URLSafeSerializer(auth._secret(), salt="cutso-public").loads(tok)
    except Exception:  # noqa: BLE001
        return None


def publish_post(post: dict) -> None:
    pid = post["id"]
    # reserva atômica: se outro processo já pegou este post, não publica de novo
    claimed = db.run("UPDATE posts SET status=? WHERE id=? AND status=?", ("publishing", pid, "scheduled"))
    if claimed.rowcount != 1:
        return
    try:
        r = db.one("SELECT * FROM renders WHERE id=?", (post["render_id"],))
        acc = db.one("SELECT * FROM accounts WHERE id=?", (post["account_id"],))
        prov = registry.get(post["provider"])
        if not (r and r["path"] and Path(r["path"]).exists()):
            raise RuntimeError("arquivo do render não existe mais")
        if not acc or not prov:
            raise RuntimeError("conta ou provedor removido")
        res = prov.publish(Path(r["path"]), post["title"], post["description"] or "",
                           json.loads(acc["credentials"] or "{}"), post["network"],
                           public_render_url(post["render_id"]))
        db.run("UPDATE posts SET status=?, result=?, error=NULL WHERE id=?", ("published", db.dumps(res), pid))
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        db.run("UPDATE posts SET status=?, error=? WHERE id=?", ("failed", str(e)[:500], pid))


def _loop() -> None:
    while True:
        try:
            due = db.q("SELECT * FROM posts WHERE status=? AND scheduled_at<=? ORDER BY scheduled_at LIMIT 5",
                       ("scheduled", time.time()))
            for p in due:
                publish_post(p)
        except Exception:  # noqa: BLE001
            traceback.print_exc()
        time.sleep(20)


def start() -> None:
    global _started
    if _started:
        return
    _started = True
    db.run("UPDATE posts SET status=? WHERE status=?", ("scheduled", "publishing"))
    threading.Thread(target=_loop, name="cutso-scheduler", daemon=True).start()
