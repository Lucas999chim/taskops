"""Watch a running run and interrupt the in-flight operator.

The API cancel path calls ``transition_run`` and writes ``cancelled`` directly.
This thread notices that the run is no longer running, kills the bash process
group, and interrupts the SQL connection. sqlite uses ``interrupt``. Other
drivers use ``cancel`` when the connection provides it. Both are best effort.
"""

from __future__ import annotations

import os
import signal
import threading

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.database import get_session_factory
from app.models.run import Run, RunStatus
from app.services.lifecycle import as_status

POLL_SECONDS = 0.2


class CancelWatch:
    def __init__(self, run_id: int) -> None:
        self.run_id = run_id
        self._cancelled = threading.Event()
        self._stopped = threading.Event()
        self._lock = threading.Lock()
        self._pid: int | None = None
        self._connections: list[object] = []
        self._thread = threading.Thread(
            target=self._loop,
            name=f"cancel-watch-{run_id}",
            daemon=True,
        )
        self._thread.start()

    @property
    def cancelled(self) -> bool:
        return self._cancelled.is_set()

    def wait(self, timeout: float) -> bool:
        """Sleep up to ``timeout`` seconds. True as soon as the run stops running."""
        return self._cancelled.wait(timeout)

    def bind_process_group(self, pid: int) -> None:
        with self._lock:
            self._pid = pid
        if self.cancelled:
            _kill_group(pid)

    def bind_sql(self, connection: object) -> None:
        with self._lock:
            self._connections.append(connection)
        if self.cancelled:
            _interrupt(connection)

    def close(self) -> None:
        self._stopped.set()
        self._thread.join(timeout=1)

    def _loop(self) -> None:
        while not self._stopped.wait(POLL_SECONDS):
            if _run_is_running(self.run_id):
                continue
            self._cancelled.set()
            with self._lock:
                pid = self._pid
                connections = list(self._connections)
            if pid is not None:
                _kill_group(pid)
            for connection in connections:
                _interrupt(connection)
            return


def kill_process_group(pid: int) -> None:
    _kill_group(pid)


def _run_is_running(run_id: int) -> bool:
    session: Session = get_session_factory()()
    try:
        status = session.scalar(select(Run.status).where(Run.id == run_id))
    finally:
        session.close()
    if status is None:
        return False
    return as_status(status) is RunStatus.RUNNING


def _kill_group(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    # The caller waits on the process. A second signal is sent if it lingers
    # in the operator, not here, so a fast exit is not double-killed blindly.


def _interrupt(connection: object) -> None:
    interrupt = getattr(connection, "interrupt", None)
    if callable(interrupt):
        try:
            interrupt()
        except Exception:
            return
        return
    cancel = getattr(connection, "cancel", None)
    if not callable(cancel):
        return
    try:
        cancel()
    except Exception:
        return
