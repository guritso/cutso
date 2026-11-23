"""Contas simples: e-mail + senha (scrypt) e sessão em cookie assinado."""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets

from itsdangerous import BadSignature, URLSafeTimedSerializer

from . import config, db

COOKIE = "cutso_session"
MAX_AGE = 60 * 60 * 24 * 30


def _secret() -> str:
    if config.SECRET_KEY:
        return config.SECRET_KEY
    config.ensure_dirs()
    f = config.DATA_DIR / ".secret"
    if not f.exists():
        f.write_text(secrets.token_hex(32))
        f.chmod(0o600)
    return f.read_text().strip()


def _ser() -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(_secret(), salt="cutso-session")


def hash_password(pw: str) -> str:
    salt = os.urandom(16)
    h = hashlib.scrypt(pw.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return salt.hex() + "$" + h.hex()


def verify_password(pw: str, stored: str) -> bool:
    try:
        salt_hex, h_hex = stored.split("$")
        h = hashlib.scrypt(pw.encode(), salt=bytes.fromhex(salt_hex), n=2**14, r=8, p=1, dklen=32)
        return hmac.compare_digest(h.hex(), h_hex)
    except ValueError:
        return False


def registration_open() -> bool:
    first = db.one("SELECT COUNT(*) n FROM users")["n"] == 0
    return first or os.environ.get("CUTSO_ALLOW_REGISTRATION", "0") == "1"


def register(email: str, password: str) -> int:
    email = email.strip().lower()
    if "@" not in email or len(password) < 8:
        raise ValueError("e-mail inválido ou senha com menos de 8 caracteres")
    if not registration_open():
        raise PermissionError("cadastro fechado neste servidor")
    if db.one("SELECT id FROM users WHERE email=?", (email,)):
        raise ValueError("e-mail já cadastrado")
    return db.run("INSERT INTO users(email,password_hash,created_at) VALUES(?,?,?)",
                  (email, hash_password(password), db.now())).lastrowid


def login(email: str, password: str) -> int | None:
    u = db.one("SELECT * FROM users WHERE email=?", (email.strip().lower(),))
    if u and verify_password(password, u["password_hash"]):
        return u["id"]
    return None


def make_token(user_id: int) -> str:
    return _ser().dumps({"u": user_id})


def read_token(token: str | None) -> int | None:
    if not token:
        return None
    try:
        return _ser().loads(token, max_age=MAX_AGE)["u"]
    except (BadSignature, KeyError):
        return None
