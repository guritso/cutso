from __future__ import annotations

from .base import Provider
from .external import Postiz, Webhook
from .meta import FacebookReels, InstagramReels
from .tiktok import TikTok
from .youtube import YouTube

_ALL: dict[str, Provider] = {p.id: p for p in (YouTube(), FacebookReels(), InstagramReels(), TikTok(), Postiz(), Webhook())}


def get(provider_id: str) -> Provider | None:
    return _ALL.get(provider_id)


def describe() -> list[dict]:
    return [p.describe() for p in _ALL.values()]
