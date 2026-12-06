"""Encrypt secrets before they touch the database.

Decryption stays in this module. Operators do not import here.
"""

from __future__ import annotations

import os
import tempfile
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
    return load_or_create_credential_key(_key_path())


def load_or_create_credential_key(path: Path) -> str:
    """Return the Fernet key stored at ``path``, creating it atomically.

    The key file is published with a hard link, so two containers starting at
    once cannot expose a half-written key: the first writer wins and every
    reader sees one complete file. The file mode is 0600, and an existing key
    from an older install is tightened on read.
    """
    if path.is_file() and path.stat().st_size > 0:
        os.chmod(path, 0o600)
        return path.read_text(encoding="utf-8").strip()

    path.parent.mkdir(parents=True, exist_ok=True)
    generated = Fernet.generate_key().decode("ascii")
    fd, temporary = tempfile.mkstemp(prefix=".credential-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as handle:
            handle.write(generated + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        for _ in range(2):
            try:
                os.link(temporary, path)
                break
            except FileExistsError:
                if path.stat().st_size > 0:
                    # Another process published first; use that key for both.
                    break
                # A crash may have left an empty placeholder; replace it.
                try:
                    path.unlink()
                except FileNotFoundError:
                    pass
        else:
            raise OSError("cannot publish credential.key")
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
    os.chmod(path, 0o600)
    return path.read_text(encoding="utf-8").strip()


def _key_path() -> Path:
    return BACKEND_ROOT / "data" / "credential.key"
