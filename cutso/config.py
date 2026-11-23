"""Configuração do Cutso, lida de variáveis de ambiente."""
from __future__ import annotations

import os
from pathlib import Path

DATA_DIR = Path(os.environ.get("CUTSO_DATA", Path.cwd() / "data")).resolve()
DB_PATH = DATA_DIR / "cutso.db"
VIDEOS_DIR = DATA_DIR / "videos"
RENDERS_DIR = DATA_DIR / "renders"

WHISPER_MODEL = os.environ.get("CUTSO_WHISPER_MODEL", "base")
WHISPER_THREADS = int(os.environ.get("CUTSO_WHISPER_THREADS", os.cpu_count() or 2))
COOKIES_FILE = os.environ.get("CUTSO_COOKIES", "")

# Reels do Instagram/Facebook aceitam no máximo 90 s.
MAX_REEL_SECONDS = 89.0

SECRET_KEY = os.environ.get("CUTSO_SECRET_KEY", "")
PUBLIC_URL = os.environ.get("CUTSO_PUBLIC_URL", "http://localhost:8000").rstrip("/")


def ensure_dirs() -> None:
    for d in (DATA_DIR, VIDEOS_DIR, RENDERS_DIR):
        d.mkdir(parents=True, exist_ok=True)
