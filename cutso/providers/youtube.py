"""YouTube Shorts via YouTube Data API v3 (upload resumível), com o seu app do Google Cloud."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx

from .base import Field, Provider


class YouTube(Provider):
    def __init__(self) -> None:
        super().__init__(
            "youtube", "YouTube (API oficial)", "internal", ["youtube"],
            [Field("client_id", "Client ID"), Field("client_secret", "Client secret", True),
             Field("refresh_token", "Refresh token", True, "OAuth com escopo youtube.upload")],
            "Crie um app no Google Cloud (YouTube Data API v3). Apps não verificados publicam como privado.",
        )

    def _token(self, c: dict[str, Any]) -> str:
        r = httpx.post("https://oauth2.googleapis.com/token", data={
            "client_id": c["client_id"], "client_secret": c["client_secret"],
            "refresh_token": c["refresh_token"], "grant_type": "refresh_token"}, timeout=30)
        if r.status_code != 200:
            raise RuntimeError("YouTube: falha ao renovar token: " + r.text[:200])
        return r.json()["access_token"]

    def publish(self, video: Path, title: str, description: str, creds: dict[str, Any], network: str,
                public_url: str | None = None) -> dict[str, Any]:
        tok = self._token(creds)
        meta = {
            "snippet": {"title": title[:100], "description": description[:4900], "categoryId": "28"},
            "status": {"privacyStatus": creds.get("privacy", "public"), "selfDeclaredMadeForKids": False},
        }
        size = video.stat().st_size
        init = httpx.post(
            "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
            headers={"Authorization": f"Bearer {tok}", "X-Upload-Content-Type": "video/mp4",
                     "X-Upload-Content-Length": str(size)},
            json=meta, timeout=60)
        if init.status_code != 200:
            raise RuntimeError("YouTube: " + init.text[:300])
        with video.open("rb") as f:
            up = httpx.put(init.headers["Location"], content=f, headers={"Content-Type": "video/mp4"}, timeout=1800)
        if up.status_code not in (200, 201):
            raise RuntimeError("YouTube upload: " + up.text[:300])
        vid = up.json()["id"]
        return {"id": vid, "url": f"https://www.youtube.com/shorts/{vid}"}
