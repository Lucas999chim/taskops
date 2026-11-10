"""Encrypt secrets before they touch the database.

Decryption stays in this module. Callers are ``app.services.credentials``
for connections and ``app.services.run_inputs`` for run inputs. Run-input
decryption happens inside ``open_scope`` on a non-dry execution. Operators
do not import here.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

from app.config import BACKEND_ROOT, get_settings


class CredentialError(Exception):
    """The ciphertext cannot be decrypted. The message has no secret material."""


def encrypt_secret(plaintext: str) -> str:
    return _fernet().encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_secret(ciphertext: str) -> str:
    try:
        return _fernet().decrypt(ciphertext.encode("ascii")).decode("utf-8")
    except (InvalidToken, ValueError) as exc:
        raise CredentialError("credential decrypt failed") from exc


def encrypt_bytes(plaintext: bytes) -> bytes:
    return _fernet().encrypt(plaintext)


def decrypt_bytes(ciphertext: bytes) -> bytes:
    try:
        return _fernet().decrypt(ciphertext)
    except (InvalidToken, ValueError) as exc:
        raise CredentialError("credential decrypt failed") from exc


def _fernet() -> Fernet:
    return Fernet(_key_material().encode("ascii"))


@lru_cache
def _key_material() -> str:
    configured = get_settings().credential_key.strip()
    if configured:
        return configured
    path = _key_path()
    if path.is_file():
        return path.read_text(encoding="utf-8").strip()
    generated = Fernet.generate_key().decode("ascii")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(generated + "\n", encoding="utf-8")
    path.chmod(0o600)
    return generated


def _key_path() -> Path:
    return BACKEND_ROOT / "data" / "credential.key"
