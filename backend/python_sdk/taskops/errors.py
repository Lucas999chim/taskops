"""Errors raised by the TaskOps Python SDK."""

from __future__ import annotations


class TaskOpsError(Exception):
    """Base class for every SDK error."""


class TaskSkipException(Exception):
    """Raise inside a Python node to skip it without failing the run.

    The optional message becomes the skip reason in the attempt log. A skipped
    node is never retried; ``trigger_rule`` decides what happens downstream.
    """


class BrokerUnavailable(TaskOpsError):
    """The SDK was imported outside a TaskOps python node."""


class ConnectionNotFoundError(TaskOpsError):
    """No connection with that name and kind exists."""


class AmbiguousConnectionError(TaskOpsError):
    """The name exists in more than one kind; pass ``kind=``."""


class ConnectionKindError(TaskOpsError):
    """The requested kind or alias is not registered."""


class ConnectionOperationError(TaskOpsError):
    """The broker refused or failed the requested operation."""


class LocalPathError(TaskOpsError):
    """A local file is outside the attempt work directory or is missing."""


class XcomLookupError(TaskOpsError):
    """An XCom value is missing or ambiguous."""
