"""TikTok via Content Posting API (upload direto por partes), com o seu app do TikTok for Developers."""
from __future__ import annotations

import math
import time
from pathlib import Path
from typing import Any

import httpx

from .base import Field, Provider

API = "https://open.tiktokapis.com/v2"


class TikTok(Provider):
    def __init__(self) -> None:
        super().__init__(
            "tiktok", "TikTok (API oficial)", "internal", ["tiktok"],
            [Field("client_key", "Client key"), Field("client_secret", "Client secret", True),
             Field("refresh_token", "Refresh token", True, "escopos video.publish e video.upload")],
            "Enquanto o app não passa na auditoria do TikTok, os posts saem como privados (SELF_ONLY). "
            "Para publicar em público antes disso, use um provedor externo.",
        )

    def _token(self, c: dict[str, Any]) -> str:
        r = httpx.post(f"{API}/oauth/token/", data={
            "client_key": c["client_key"], "client_secret": c["client_secret"],
            "grant_type": "refresh_token", "refresh_token": c["refresh_token"]}, timeout=30)
        d = r.json()
        if "access_token" not in d:
            raise RuntimeError("TikTok: falha ao renovar token: " + r.text[:200])
        return d["access_token"]

    def publish(self, video: Path, title: str, description: str, creds: dict[str, Any], network: str,
                public_url: str | None = None) -> dict[str, Any]:
        tok = self._token(creds)
        size = video.stat().st_size
        chunk = size if size <= 64 * 1024 * 1024 else 32 * 1024 * 1024
        total = max(1, math.ceil(size / chunk))
        body = {
            "post_info": {"title": (title + " " + description).strip()[:2200],
                          "privacy_level": creds.get("privacy", "SELF_ONLY"),
                          "disable_duet": False, "disable_comment": False, "disable_stitch": False},
            "source_info": {"source": "FILE_UPLOAD", "video_size": size, "chunk_size": chunk, "total_chunk_count": total},
        }
        init = httpx.post(f"{API}/post/publish/video/init/", json=body, timeout=60,
                          headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json; charset=UTF-8"})
        d = init.json()
        if d.get("error", {}).get("code") not in ("ok", None):
            raise RuntimeError("TikTok (init): " + init.text[:300])
        pid, up_url = d["data"]["publish_id"], d["data"]["upload_url"]
        with video.open("rb") as f:
            for i in range(total):
                data = f.read(chunk)
                start, end = i * chunk, i * chunk + len(data) - 1
                r = httpx.put(up_url, content=data, timeout=1800, headers={
                    "Content-Type": "video/mp4", "Content-Length": str(len(data)),
                    "Content-Range": f"bytes {start}-{end}/{size}"})
                if r.status_code not in (200, 201, 206):
                    raise RuntimeError("TikTok (upload): " + r.text[:300])
        for _ in range(40):
            st = httpx.post(f"{API}/post/publish/status/fetch/", json={"publish_id": pid}, timeout=30,
                            headers={"Authorization": f"Bearer {tok}"}).json()
            s = st.get("data", {}).get("status")
            if s == "PUBLISH_COMPLETE":
                return {"id": pid, "url": ""}
            if s == "FAILED":
                raise RuntimeError("TikTok recusou: " + str(st.get("data", {}).get("fail_reason")))
            time.sleep(5)
        return {"id": pid, "url": "", "note": "enviado; TikTok ainda processando"}
