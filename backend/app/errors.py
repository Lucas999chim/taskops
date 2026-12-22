"""Errors for the run lifecycle and the concurrency trigger lock."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from app.models.run import RunStatus

GuardedAction = Literal["save", "publish", "archive"]


@dataclass(frozen=True)
class Occupancy:
    """One formal run that occupies a concurrency slot. Returned on HTTP 409."""

    run_id: int
    status: str
    triggered_by: str | None

    def as_dict(self) -> dict[str, int | str | None]:
        return {
            "run_id": self.run_id,
            "status": self.status,
            "triggered_by": self.triggered_by,
        }


class ConcurrencyConflict(Exception):
    """API trigger lock refused a new run. The caller must keep the audit row."""

    def __init__(self, holder: Occupancy) -> None:
        self.holder = holder
        super().__init__(
            f"concurrency conflict: run {holder.run_id} is {holder.status}"
        )


class DesignLocked(Exception):
    def __init__(self, holder: str, action: GuardedAction) -> None:
        self.holder = holder
        self.action = action
        super().__init__(f"{holder} holds the design lease; {action} refused")


class DesignLeaseLost(Exception):
    def __init__(self, action: GuardedAction) -> None:
        self.action = action
        super().__init__(f"design lease lost; {action} refused")


class InvalidLeaseKey(Exception):
    pass


class TaskDisabled(Exception):
    """A formal trigger targeted a task whose master switch is off."""

    def __init__(self, dag_id: int) -> None:
        self.dag_id = dag_id
        super().__init__("Task is disabled.")


class DagNotFound(Exception):
    def __init__(self, dag_id: int) -> None:
        self.dag_id = dag_id
        super().__init__(f"dag {dag_id} not found")


class DagVersionMissing(Exception):
    """No published non-empty, non-archived version. Formal trigger must not run.

    Debug and dry-run of the current canvas do not need a published version.
    """

    def __init__(self, dag_id: int) -> None:
        self.dag_id = dag_id
        super().__init__(f"dag {dag_id} is unpublished")


class DagVersionNotFound(Exception):
    def __init__(self, dag_version_id: int) -> None:
        self.dag_version_id = dag_version_id
        super().__init__(f"version {dag_version_id} not found")


class DagVersionArchived(Exception):
    """Archived versions stay listed and are not selectable to run."""

    def __init__(self, dag_version_id: int) -> None:
        self.dag_version_id = dag_version_id
        super().__init__(f"version {dag_version_id} is archived")


class DagVersionNotPublished(Exception):
    def __init__(self, dag_version_id: int) -> None:
        self.dag_version_id = dag_version_id
        super().__init__(f"version {dag_version_id} is not published")


class DagVersionIsLatest(Exception):
    """Legacy alias kept for import compatibility; archive now guards active."""

    def __init__(self, dag_version_id: int) -> None:
        self.dag_version_id = dag_version_id
        super().__init__(f"version {dag_version_id} is the latest")


class DagVersionActive(Exception):
    """The active version cannot be archived. Switch active first."""

    def __init__(self, dag_version_id: int) -> None:
        self.dag_version_id = dag_version_id
        super().__init__(f"version {dag_version_id} is active")


class ScheduleRejected(Exception):
    """The schedule body is invalid, or the task is not published."""

    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)


class EmptyGraph(Exception):
    """The definition has no operator nodes. Publish and debug both refuse it."""


class BranchGraphError(Exception):
    """A branch node does not have outgoing edges labeled true and false."""

    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)


class DisplayNameRequired(Exception):
    """A node was saved without a display name."""

    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)


class TriggerRuleInvalid(Exception):
    """A node carries an unsupported Airflow-style trigger rule."""

    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)


class StartNodeTryRun(Exception):
    """The start node is not a try-run target."""

    def __init__(self, node_id: str) -> None:
        self.node_id = node_id
        super().__init__(node_id)


class TryNodeMissing(Exception):
    def __init__(self, node_id: str) -> None:
        self.node_id = node_id
        super().__init__(node_id)


class TryNodeNotOperator(Exception):
    def __init__(self, node_id: str) -> None:
        self.node_id = node_id
        super().__init__(node_id)


class ClearRejected(Exception):
    """Clear refused the run. The caller must keep the audit row."""

    def __init__(self, reason: str, *, status_code: int, cause: str | None = None) -> None:
        self.reason = reason
        self.status_code = status_code
        self.cause = cause
        super().__init__(reason)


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


ErrorCode = Literal[
    "not_an_object",
    "unknown",
    "required",
    "type",
    "too_long",
    "too_many_items",
    "too_large",
    "bad_file",
]


@dataclass(frozen=True)
class FieldError:
    field: str | None
    code: ErrorCode
    message: str

    def as_dict(self) -> dict[str, str | None]:
        return {"field": self.field, "code": self.code, "message": self.message}


class InputsRejected(Exception):
    def __init__(self, errors: list[FieldError]) -> None:
        if not errors:
            raise ValueError("inputs rejected needs a field error")
        self.errors = errors
        super().__init__("inputs rejected")


class InputSchemaInvalid(Exception):
    def __init__(self, where: str, reason: str) -> None:
        self.where = where
        self.reason = reason
        super().__init__(f"{where}: {reason}")
