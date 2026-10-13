"""ssh 算子可用的主机。

口令和私钥只以密文放在 password_ciphertext / private_key_ciphertext。
解密只发生在 app.services.secrets，并且只有 app.services.credentials
会调用它来启动 ssh。算子不读取这两列，也不接收明文。
credential_ref 仍是外部引用，算子不使用它。
"""

from __future__ import annotations

from sqlalchemy import Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class Host(Base, TimestampMixin):
    __tablename__ = "hosts"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    hostname: Mapped[str] = mapped_column(String(255), nullable=False)
    port: Mapped[int] = mapped_column(Integer, nullable=False, default=22, server_default="22")
    username: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # 外部凭据引用。不要在这一列放口令或私钥。算子不读这一列。
    credential_ref: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Fernet 密文。明文不入库。算子不读这两列。
    password_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
    private_key_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
