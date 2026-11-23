"""Interface comum dos provedores de publicação."""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class Field:
    key: str
    label: str
    secret: bool = False
    help: str = ""


@dataclass
class Provider:
    id: str
    name: str
    kind: str                      # "internal" (APIs oficiais, app seu) ou "external" (outro serviço)
    networks: list[str]
    fields: list[Field] = field(default_factory=list)
    notes: str = ""

    def describe(self) -> dict[str, Any]:
        return {
            "id": self.id, "name": self.name, "kind": self.kind, "networks": self.networks, "notes": self.notes,
            "fields": [f.__dict__ for f in self.fields],
        }

    def validate_credentials(self, creds: dict[str, Any]) -> None:
        missing = [f.label for f in self.fields if not str(creds.get(f.key, "")).strip()]
        if missing:
            raise ValueError("faltando: " + ", ".join(missing))

    def publish(self, video: Path, title: str, description: str, creds: dict[str, Any], network: str,
                public_url: str | None = None) -> dict[str, Any]:
        raise NotImplementedError
