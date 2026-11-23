"""Facebook (Reels de Página) e Instagram (Reels) via Graph API, com o seu app da Meta."""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import httpx

from .base import Field, Provider

G = "https://graph.facebook.com/v21.0"


class FacebookReels(Provider):
    def __init__(self) -> None:
        super().__init__(
            "facebook", "Facebook Reels (API oficial)", "internal", ["facebook"],
            [Field("page_id", "ID da Página"), Field("page_token", "Token de acesso da Página", True,
                                                      "permissões pages_manage_posts, pages_read_engagement")],
            "Publica Reels na Página. Exige app da Meta com as permissões aprovadas (ou conta de teste).",
        )

    def publish(self, video: Path, title: str, description: str, creds: dict[str, Any], network: str,
                public_url: str | None = None) -> dict[str, Any]:
        pid, tok = creds["page_id"], creds["page_token"]
        start = httpx.post(f"{G}/{pid}/video_reels", data={"upload_phase": "start", "access_token": tok}, timeout=60)
        if start.status_code != 200:
            raise RuntimeError("Facebook (start): " + start.text[:300])
        vid, up_url = start.json()["video_id"], start.json()["upload_url"]
        with video.open("rb") as f:
            up = httpx.post(up_url, content=f, timeout=1800, headers={
                "Authorization": f"OAuth {tok}", "offset": "0", "file_size": str(video.stat().st_size)})
        if up.status_code != 200:
            raise RuntimeError("Facebook (upload): " + up.text[:300])
        fin = httpx.post(f"{G}/{pid}/video_reels", data={
            "upload_phase": "finish", "video_id": vid, "video_state": "PUBLISHED",
            "description": (title + "\n\n" + description).strip()[:2000], "access_token": tok}, timeout=60)
        if fin.status_code != 200:
            raise RuntimeError("Facebook (finish): " + fin.text[:300])
        return {"id": vid, "url": f"https://www.facebook.com/reel/{vid}"}


class InstagramReels(Provider):
    def __init__(self) -> None:
        super().__init__(
            "instagram", "Instagram Reels (API oficial)", "internal", ["instagram"],
            [Field("ig_user_id", "ID da conta Instagram (Business/Creator)"),
             Field("access_token", "Token de acesso", True, "permissões instagram_content_publish")],
            "O Instagram baixa o vídeo de uma URL pública, então o Cutso precisa estar acessível por HTTPS.",
        )

    def publish(self, video: Path, title: str, description: str, creds: dict[str, Any], network: str,
                public_url: str | None = None) -> dict[str, Any]:
        if not public_url or not public_url.startswith("https://"):
            raise RuntimeError("Instagram precisa de CUTSO_PUBLIC_URL em HTTPS acessível pela internet")
        uid, tok = creds["ig_user_id"], creds["access_token"]
        c = httpx.post(f"{G}/{uid}/media", data={
            "media_type": "REELS", "video_url": public_url,
            "caption": (title + "\n\n" + description).strip()[:2200], "access_token": tok}, timeout=60)
        if c.status_code != 200:
            raise RuntimeError("Instagram (container): " + c.text[:300])
        cid = c.json()["id"]
        for _ in range(60):
            st = httpx.get(f"{G}/{cid}", params={"fields": "status_code", "access_token": tok}, timeout=30).json()
            if st.get("status_code") == "FINISHED":
                break
            if st.get("status_code") == "ERROR":
                raise RuntimeError("Instagram recusou o vídeo: " + str(st))
            time.sleep(5)
        else:
            raise RuntimeError("Instagram: tempo esgotado processando o vídeo")
        pub = httpx.post(f"{G}/{uid}/media_publish", data={"creation_id": cid, "access_token": tok}, timeout=60)
        if pub.status_code != 200:
            raise RuntimeError("Instagram (publish): " + pub.text[:300])
        mid = pub.json()["id"]
        link = httpx.get(f"{G}/{mid}", params={"fields": "permalink", "access_token": tok}, timeout=30).json()
        return {"id": mid, "url": link.get("permalink", "")}
