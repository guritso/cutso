"""Baixar vídeos com yt-dlp e ler metadados com ffprobe."""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

from .. import config


def _ytdlp() -> list[str]:
    exe = shutil.which("yt-dlp")
    if exe:
        return [exe]
    return ["python3", "-m", "yt_dlp"]


def _base_args() -> list[str]:
    args = ["--no-playlist", "--no-warnings"]
    if shutil.which("node"):
        args += ["--js-runtimes", "node"]
    if config.COOKIES_FILE:
        args += ["--cookies", config.COOKIES_FILE]
    return args


def probe_url(url: str) -> dict:
    out = subprocess.run(
        _ytdlp() + _base_args() + ["-J", "--skip-download", url],
        capture_output=True, text=True, timeout=120,
    )
    if out.returncode != 0:
        raise RuntimeError("yt-dlp falhou: " + out.stderr.strip().splitlines()[-1][:300])
    info = json.loads(out.stdout)
    return {
        "title": info.get("title"),
        "author": info.get("uploader") or info.get("channel"),
        "duration": info.get("duration"),
    }


def download(url: str, dest_dir: Path) -> Path:
    dest_dir.mkdir(parents=True, exist_ok=True)
    out = subprocess.run(
        _ytdlp() + _base_args() + [
            "-f", "bv*[height<=1080]+ba/b[height<=1080]/b",
            "--merge-output-format", "mp4",
            "-o", str(dest_dir / "source.%(ext)s"),
            url,
        ],
        capture_output=True, text=True, timeout=3600,
    )
    if out.returncode != 0:
        raise RuntimeError("download falhou: " + out.stderr.strip().splitlines()[-1][:300])
    files = sorted(dest_dir.glob("source.*"))
    if not files:
        raise RuntimeError("download terminou sem arquivo")
    return files[0]


def media_info(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
        capture_output=True, text=True, timeout=60,
    )
    if out.returncode != 0:
        raise RuntimeError("arquivo de mídia inválido")
    data = json.loads(out.stdout)
    v = next((s for s in data["streams"] if s.get("codec_type") == "video"), {})
    return {
        "duration": float(data["format"].get("duration", 0)),
        "width": v.get("width"),
        "height": v.get("height"),
    }
