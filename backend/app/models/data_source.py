"""JDBC 数据源骨架。不探测连通性，不保存密码明文。"""

from __future__ import annotations

from sqlalchemy import String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class DataSource(Base, TimestampMixin):
    __tablename__ = "data_sources"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    jdbc_url: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    driver: Mapped[str | None] = mapped_column(String(255), nullable=True)
    username: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # 外部凭据引用。不要在这一列放密码本身。
    password_ref: Mapped[str | None] = mapped_column(String(255), nullable=True)
