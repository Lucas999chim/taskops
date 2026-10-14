"""JDBC 数据源。

密码只以密文放在 password_ciphertext。解密只发生在
app.services.secrets，并且只有 app.services.credentials 会调用它来打开连接。
算子不读取这一列，也不接收明文。password_ref 仍是外部引用，算子不使用它。
连通性测试走 app.services.connection_probe，明文不离开凭据模块。
"""

from __future__ import annotations

from sqlalchemy import String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class DataSource(Base, TimestampMixin):
    __tablename__ = "data_sources"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    jdbc_url: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    driver: Mapped[str | None] = mapped_column(String(255), nullable=True)
    username: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # 外部凭据引用。不要在这一列放密码本身。算子不读这一列。
    password_ref: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Fernet 密文。明文不入库。算子不读这一列。
    password_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
