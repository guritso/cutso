"""Provedores externos (opcionais): o Cutso entrega o vídeo e outro serviço publica."""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

from .base import Field, Provider


class Postiz(Provider):
    """Postso / Postiz (self-hosted). Usa a API pública com chave de API."""

    def __init__(self) -> None:
        super().__init__(
            "postiz", "Postso / Postiz (externo)", "external",
            ["facebook", "instagram", "youtube", "tiktok", "x", "linkedin", "threads"],
            [Field("base_url", "URL da API", help="ex.: https://app.guritso.qzz.io/api/public/v1"),
             Field("api_key", "Chave de API", True), Field("integration_id", "ID da integração (canal)")],
            "Deixa o Postso cuidar da publicação nas redes que você já conectou lá.",
        )

    def publish(self, video: Path, title: str, description: str, creds: dict[str, Any], network: str,
                public_url: str | None = None) -> dict[str, Any]:
        base, key = creds["base_url"].rstrip("/"), creds["api_key"]
        with video.open("rb") as f:
            up = httpx.post(f"{base}/upload", headers={"Authorization": key},
                            files={"file": (video.name, f, "video/mp4")}, timeout=1800)
        if up.status_code not in (200, 201):
            raise RuntimeError("Postiz (upload): " + up.text[:300])
        media = up.json()
        body = {
            "type": "now", "shortLink": False,
            "date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
            "tags": [],
            "posts": [{
                "integration": {"id": creds["integration_id"]},
                "value": [{"content": (title + "\n\n" + description).strip(),
                           "image": [{"id": media.get("id"), "path": media.get("path")}]}],
                "settings": {"__type": network or "youtube"},
            }],
        }
        r = httpx.post(f"{base}/posts", headers={"Authorization": key}, json=body, timeout=120)
        if r.status_code not in (200, 201):
            raise RuntimeError("Postiz (post): " + r.text[:300])
        return {"id": str(r.json())[:60], "url": ""}


class Webhook(Provider):
    """Envia o vídeo e os textos para qualquer endpoint seu (n8n, Make, Zapier, script próprio)."""

    def __init__(self) -> None:
        super().__init__(
            "webhook", "Webhook (externo)", "external", ["qualquer"],
            [Field("url", "URL do webhook"), Field("secret", "Segredo (opcional, vai no cabeçalho X-Cutso-Secret)", True)],
            "Faz POST multipart com o campo 'video' e os campos de texto title, description e network.",
        )

    def validate_credentials(self, creds: dict[str, Any]) -> None:
        if not str(creds.get("url", "")).startswith(("http://", "https://")):
            raise ValueError("informe a URL do webhook")

    def publish(self, video: Path, title: str, description: str, creds: dict[str, Any], network: str,
                public_url: str | None = None) -> dict[str, Any]:
        headers = {"X-Cutso-Secret": creds["secret"]} if creds.get("secret") else {}
        with video.open("rb") as f:
            r = httpx.post(creds["url"], headers=headers, timeout=1800,
                           data={"title": title, "description": description, "network": network},
                           files={"video": (video.name, f, "video/mp4")})
        if r.status_code >= 300:
            raise RuntimeError(f"Webhook respondeu {r.status_code}: {r.text[:200]}")
        return {"id": "", "url": "", "note": f"webhook {r.status_code}"}
