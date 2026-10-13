"""Errors for the run lifecycle and the single_run trigger lock."""

from __future__ import annotations

from dataclasses import dataclass

from app.models.run import RunStatus


@dataclass(frozen=True)
class Occupancy:
    """Who currently holds a single_run dag. Returned on HTTP 409."""

    run_id: int
    status: str
    triggered_by: str | None

    def as_dict(self) -> dict[str, int | str | None]:
        return {
            "run_id": self.run_id,
            "status": self.status,
            "triggered_by": self.triggered_by,
        }


class SingleRunConflict(Exception):
    """API trigger lock refused a new run. The caller must keep the audit row."""

    def __init__(self, holder: Occupancy) -> None:
        self.holder = holder
        super().__init__(
            f"single_run conflict: run {holder.run_id} is {holder.status}"
        )


class DagNotFound(Exception):
    def __init__(self, dag_id: int) -> None:
        self.dag_id = dag_id
        super().__init__(f"dag {dag_id} not found")


class DagVersionMissing(Exception):
    def __init__(self, dag_id: int) -> None:
        self.dag_id = dag_id
        super().__init__(f"dag {dag_id} has no version")


class RunNotFound(Exception):
    def __init__(self, run_id: int) -> None:
        self.run_id = run_id
        super().__init__(f"run {run_id} not found")


class InvalidTransition(Exception):
    def __init__(
        self,
        current: RunStatus,
        target: RunStatus,
        *,
        lost_update: bool = False,
    ) -> None:
        self.current = current
        self.target = target
        self.lost_update = lost_update
        super().__init__(f"cannot transition {current.value} -> {target.value}")
