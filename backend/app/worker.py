"""Worker 空循环：连接数据库、认领占位、休眠；失败则等待后重试。

不使用 Celery。不挑选任务，不改 Run / Attempt 状态。

锁定约束（未实现，真正认领时必须遵守）：
- single_run 要在事务内加锁；冲突由 API 返回 409 及占用信息，worker 不能再领。
- Run 生命周期：queued → running → success | failed | cancelled。Attempt 与之同步。
- 日志路径：logs/{dag_id}/{run_id}/{attempt_id}.log。
"""

from __future__ import annotations

import logging
import time

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_engine, init_db

logger = logging.getLogger("task_orchestrator.worker")


def claim_placeholder(_session: Session) -> None:
    """认领占位。将来在此事务内挑选 queued 任务；现在不修改任何行。"""
    return None


def poll_once() -> None:
    init_db()
    with Session(get_engine()) as session:
        session.execute(text("SELECT 1"))
        claim_placeholder(session)


def run_loop() -> None:
    settings = get_settings()
    logger.info(
        "worker empty loop starting (poll=%ss, retry=%ss)",
        settings.worker_poll_interval_seconds,
        settings.worker_retry_seconds,
    )
    while True:
        try:
            poll_once()
            logger.info("connected; claim placeholder skipped")
            time.sleep(settings.worker_poll_interval_seconds)
        except Exception:
            logger.exception("worker loop failed; retrying")
            time.sleep(settings.worker_retry_seconds)


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    try:
        run_loop()
    except KeyboardInterrupt:
        logger.info("worker stopped")


if __name__ == "__main__":
    main()
