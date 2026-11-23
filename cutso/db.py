"""Banco SQLite simples (um arquivo, sem servidor)."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from typing import Any

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  user_id INTEGER,
  source_url TEXT,
  title TEXT,
  author TEXT,
  duration REAL,
  path TEXT,
  status TEXT NOT NULL DEFAULT "new",
  error TEXT,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS clips (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  title TEXT,
  description TEXT,
  hashtags TEXT,
  start REAL NOT NULL,
  end REAL NOT NULL,
  score REAL,
  reason TEXT,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS renders (
  id TEXT PRIMARY KEY,
  clip_id TEXT NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  path TEXT,
  options TEXT,
  status TEXT NOT NULL DEFAULT "queued",
  error TEXT,
  size INTEGER,
  duration REAL,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  user_id INTEGER,
  provider TEXT NOT NULL,
  network TEXT,
  label TEXT,
  credentials TEXT,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  user_id INTEGER,
  render_id TEXT NOT NULL REFERENCES renders(id) ON DELETE CASCADE,
  account_id TEXT,
  provider TEXT NOT NULL,
  network TEXT NOT NULL,
  title TEXT,
  description TEXT,
  scheduled_at REAL NOT NULL,
  status TEXT NOT NULL DEFAULT "scheduled",
  result TEXT,
  error TEXT,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  user_id INTEGER,
  status TEXT NOT NULL DEFAULT "queued",
  progress REAL DEFAULT 0,
  message TEXT,
  error TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clips_video ON clips(video_id);
CREATE INDEX IF NOT EXISTS idx_posts_due ON posts(status, scheduled_at);
"""

_local = threading.local()


def conn() -> sqlite3.Connection:
    c = getattr(_local, "c", None)
    if c is None:
        config.ensure_dirs()
        c = sqlite3.connect(config.DB_PATH, timeout=30)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA foreign_keys=ON")
        c.executescript(SCHEMA.replace(chr(34), chr(39)))
        c.commit()
        _local.c = c
    return c


def new_id() -> str:
    return uuid.uuid4().hex[:12]


def now() -> float:
    return time.time()


def q(sql: str, args: tuple = ()) -> list[dict[str, Any]]:
    return [dict(r) for r in conn().execute(sql, args).fetchall()]


def one(sql: str, args: tuple = ()) -> dict[str, Any] | None:
    r = conn().execute(sql, args).fetchone()
    return dict(r) if r else None


def run(sql: str, args: tuple = ()) -> sqlite3.Cursor:
    c = conn()
    cur = c.execute(sql, args)
    c.commit()
    return cur


def dumps(o: Any) -> str:
    return json.dumps(o, ensure_ascii=False)
