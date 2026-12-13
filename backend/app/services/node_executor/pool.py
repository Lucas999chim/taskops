"""Persistent slot pool for non-blocking node scheduling.

``node_tick()`` historically created a short-lived ``ThreadPoolExecutor`` and
drained every ready/owned node before returning. That keeps ``--once`` and the
tests deterministic, but it also blocks the worker poll lane for as long as the
slowest node runs, so schedules, stale recovery, and new runs wait behind it.

:class:`NodeSlotPool` keeps the executor and its in-flight futures across poll
cycles. One :meth:`fill` pass activates queued node runs and submits as many
ready nodes as free slots allow, then returns immediately. The worker calls
:meth:`reap` on the next poll to collect finished futures, so a long node never
stalls the rest of the poll lane.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait

from app.config import get_settings
from app.services.heartbeat import current_worker_id

from ._lookup import facade

logger = logging.getLogger("task_orchestrator.worker")


class NodeSlotPool:
    """A fixed-size executor that holds node attempts across worker polls."""

    def __init__(
        self,
        worker_id: str | None = None,
        slots: int | None = None,
        should_stop: Callable[[], bool] | None = None,
    ) -> None:
        self.worker_id = current_worker_id() if worker_id is None else worker_id
        if slots is None:
            slots = int(get_settings().worker_node_slots)
        self.slots = max(1, slots)
        # Optional shutdown predicate, checked before every new claim, so a
        # SIGTERM between two fills never starts another node.
        self.should_stop = should_stop
        self._executor = ThreadPoolExecutor(
            max_workers=self.slots,
            thread_name_prefix="node-slot",
        )
        self._pending: dict[Future[str], int] = {}
        self._attempted: set[int] = set()
        self._closed = False
        # Last attempt id submitted by this pool, kept for the caller's log line.
        self.last_claimed: int | None = None
        # Last queued run activated by this pool; a control-only run can be
        # serviced without ever claiming an executable attempt.
        self.last_activated: int | None = None

    @property
    def pending(self) -> set[Future[str]]:
        """A snapshot of the futures still running under this pool."""
        return set(self._pending)

    @property
    def in_flight(self) -> int:
        return len(self._pending)

    @property
    def closed(self) -> bool:
        return self._closed

    def has_capacity(self) -> bool:
        return not self._closed and len(self._pending) < self.slots

    def reap(self) -> int:
        """Collect finished futures, log their failures, and free their slots.

        ``attempted`` is cleared with the future so a long-lived worker does not
        grow the set forever, and so a future is never submitted twice while it
        is in flight.
        """
        reaped = 0
        for future in [item for item in self._pending if item.done()]:
            attempt_id = self._pending.pop(future)
            self._attempted.discard(attempt_id)
            reaped += 1
            try:
                future.result()
            except Exception:
                logger.exception("node slot failed (attempt %s)", attempt_id)
        return reaped

    def fill(self) -> int | None:
        """Activate queued runs and submit ready nodes into free slots.

        The method never waits for a node to finish. It returns the last attempt
        id it submitted in this pass, or ``None`` when no slot could be filled.
        With a ``should_stop`` predicate it stops claiming as soon as that
        returns true, so a shutdown signal never starts new work.
        """
        if self._closed or self._stopping():
            return None
        claimed: int | None = None
        free = self.slots - len(self._pending)
        for _ in range(max(0, free)):
            if self._stopping():
                break
            activated = facade("activate_queued_node_run")(self.worker_id)
            if activated is None:
                break
            self.last_activated = activated
        while len(self._pending) < self.slots:
            if self._stopping():
                break
            attempt_id = facade("_next_owned_running")(
                self._attempted, self.worker_id
            )
            if attempt_id is None:
                attempt_id = facade("claim_next_ready_executable_node")(
                    self.worker_id
                )
            if attempt_id is None:
                break
            self._attempted.add(attempt_id)
            future = self._executor.submit(
                facade("execute_claimed_node"), attempt_id, self.worker_id
            )
            self._pending[future] = attempt_id
            claimed = attempt_id
            self.last_claimed = attempt_id
        return claimed

    def _stopping(self) -> bool:
        return self.should_stop is not None and self.should_stop()

    def wait(self, timeout: float = 1.0) -> None:
        """Wait for the first running future to finish, at most ``timeout``."""
        if not self._pending:
            return
        wait(self._pending, timeout=timeout, return_when=FIRST_COMPLETED)
        self.reap()

    def close(self, grace_seconds: float = 0.0) -> bool:
        """Stop accepting work and wait up to ``grace_seconds`` for running nodes.

        Returns ``True`` when every in-flight future finished inside the grace
        window. A long node that outlives it keeps its lease until expiry; the
        caller decides whether to force the process down.
        """
        self._closed = True
        deadline = time.monotonic() + max(0.0, grace_seconds)
        self.reap()
        while self._pending and grace_seconds > 0:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            wait(self._pending, timeout=remaining, return_when=FIRST_COMPLETED)
            self.reap()
        drained = not self._pending
        self._executor.shutdown(wait=False, cancel_futures=True)
        if not drained:
            logger.warning(
                "node slot pool closing with %s attempt(s) still running; "
                "their leases expire for the next worker to recover",
                len(self._pending),
            )
        return drained

    def shutdown(self) -> None:
        """Drain every submitted future and stop the executor (blocking tick)."""
        self._closed = True
        self._executor.shutdown(wait=True)
        self.reap()
