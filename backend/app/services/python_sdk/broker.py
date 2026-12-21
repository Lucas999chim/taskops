"""Parent-side connection broker for the ``taskops`` Python SDK.

A ``python`` or ``python_branch`` node runs in a separate, unprivileged
interpreter. That child must not read the TaskOps database URL or the
credential key, and credentials must never be placed in its environment. The
operator therefore creates a private ``socketpair`` before ``Popen``, passes
the child end through ``pass_fds``, and answers newline-delimited JSON requests
from this module.

Every high-level operation happens here, in the parent: SQL, SFTP, SSH, HTTP,
and SMTP. The child receives only public connection metadata and results. Each
time a row is decrypted, the plaintext is registered with the attempt's live
``LogMasker`` before the operation runs, so a driver or transport error cannot
print it.

The socket is local to this process pair. No TCP port is opened and the child
end is not inheritable by anything the script spawns unless it explicitly does
so.
"""

from __future__ import annotations

import base64
import html
import io
import json
import os
import signal
import socket
import subprocess
import threading
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from app.config import BACKEND_ROOT
from app.database import get_session_factory
from app.services import credentials
from app.services.connection_kinds import CONNECTION_KINDS, canonical_kind
from app.services.http_call import HttpCallError
from app.services.http_url import HttpUrlError, join_base
from app.services.logs import LogMasker, append_log, redact, using_masker
from app.services.mail_address import MailboxInvalid, parse_address_list
from app.services.operators.process_group import Budget
from app.services.operators.send_email import OutgoingMail, build_message_bytes
from app.services.safe_local import (
    AtomicWrite,
    UnsafeLocalPath,
    atomic_write,
    open_read,
)
from app.services.sftp_session import SftpError
from app.services.variables import (
    resolve_centralized_variable as _resolve_variable,
)
from app.services.variables import valid_key as _valid_variable_key

MAX_REQUEST_BYTES = 1_048_576
MAX_RESPONSE_BYTES = 16_777_216
MAX_BODY_BYTES = 8_388_608
MAX_COMMAND_OUTPUT_BYTES = 1_048_576


def taskops_sdk_root() -> str:
    """Directory added to the child's ``sys.path`` so ``import taskops`` works."""
    root = BACKEND_ROOT / "python_sdk"
    return str(root)


CONTEXT_MACRO_KEYS = (
    ("ds", "ds"),
    ("ds_nodash", "ds_nodash"),
    ("yesterday_ds", "yesterday_ds"),
    ("yesterday_ds_nodash", "yesterday_ds_nodash"),
    ("tomorrow_ds", "tomorrow_ds"),
    ("tomorrow_ds_nodash", "tomorrow_ds_nodash"),
    ("ts", "ts"),
    ("ts_nodash", "ts_nodash"),
    ("logical_date", "run.logical_date"),
    ("timezone", "run.timezone"),
    ("trigger_type", "run.trigger_type"),
    ("dag_name", "run.dag_name"),
)


def taskops_context(
    *,
    run_id: int,
    dag_id: int,
    attempt_id: int,
    node_id: str,
    mode: str,
    workdir: str,
    attempt: int = 1,
    retry_index: int = 0,
    macros: Mapping[str, str] | None = None,
    run_dir: str | None = None,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "run_id": run_id,
        "dag_id": dag_id,
        "attempt_id": attempt_id,
        "node_id": node_id,
        "mode": mode,
        "workdir": workdir,
        "attempt": attempt,
        "retry_index": retry_index,
    }
    if run_dir is not None:
        payload["run_dir"] = run_dir
    if macros:
        for key, macro in CONTEXT_MACRO_KEYS:
            value = macros.get(macro)
            if value is not None:
                payload[key] = value
    return payload


class BrokerError(Exception):
    """A request the broker refuses. The message is safe to return."""

    code = "BrokerError"


class AmbiguousConnectionError(BrokerError):
    code = "AmbiguousConnectionError"


class ConnectionNotFoundError(BrokerError):
    code = "ConnectionNotFoundError"


class ConnectionScopeError(BrokerError):
    code = "ConnectionScopeError"


class ConnectionKindError(BrokerError):
    code = "ConnectionKindError"

    @classmethod
    def from_value_error(cls, exc: ValueError) -> "ConnectionKindError":
        return cls(str(exc))


class ConnectionOperationError(BrokerError):
    code = "ConnectionOperationError"


class VariableNotFoundError(BrokerError):
    """The requested centralized Variable key does not exist in this scope."""

    code = "KeyError"


class LocalPathError(BrokerError):
    code = "LocalPathError"


class _Token:
    __slots__ = ("kind", "connection_id", "name")

    def __init__(self, kind: str, connection_id: int, name: str) -> None:
        self.kind = kind
        self.connection_id = connection_id
        self.name = name


class ConnectionBroker:
    """One broker per Python operator child."""

    def __init__(
        self,
        *,
        log_path: Path,
        workdir: str | Path,
        run_dir: str | Path | None = None,
        cancel: object | None = None,
        allowed_connection_team_ids: frozenset[int] | None = None,
        local_variables: Mapping[str, str] | None = None,
    ) -> None:
        self.log_path = Path(log_path)
        self.workdir = Path(workdir).resolve()
        self.run_dir = Path(run_dir).resolve() if run_dir is not None else None
        self._allowed_team_ids = allowed_connection_team_ids
        self._local_variables = dict(local_variables or {})
        self.masker = LogMasker()
        self._cancel = cancel
        self._closing = threading.Event()
        self._parent, self._child = socket.socketpair()
        self._thread: threading.Thread | None = None
        self._closed = False
        self._lock = threading.Lock()
        self._tokens: dict[str, _Token] = {}
        self._audited: set[str] = set()
        self._sql_connections: dict[str, Any] = {}
        self._cursors: dict[int, Any] = {}
        self._next_cursor = 1
        self._active_processes: set[subprocess.Popen[bytes]] = set()
        self._active_smtp: set[Any] = set()
        self._active_sftp: set[Any] = set()
        self._active_http: set[Any] = set()

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(
            target=self._serve,
            name="taskops-broker",
            daemon=True,
        )
        self._thread.start()

    def child_fd(self) -> int:
        return self._child.fileno()

    def child_started(self) -> None:
        """Close the parent's copy of the child end after ``Popen``."""
        try:
            self._child.close()
        except OSError:
            pass

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        # Wake in-flight host commands and SQL calls before the socket closes,
        # so close() is not a five-second join behind a sleep or a lock wait.
        self._closing.set()
        with self._lock:
            processes = list(self._active_processes)
            connections = list(self._sql_connections.values())
            smtps = list(self._active_smtp)
            sftps = list(self._active_sftp)
            calls = list(self._active_http)
        for process in processes:
            _stop_process(process)
        for connection in connections:
            _interrupt_connection(connection)
        for smtp in smtps:
            _quiet(smtp.close)
        for sftp in sftps:
            _quiet(sftp.close)
        # HttpCall.abort() closes the active connection socket, not only the
        # pool, so a request waiting for response headers fails immediately.
        for call in calls:
            _quiet(call.abort)
        try:
            self._parent.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self._parent.close()
        except OSError:
            pass
        if self._thread is not None:
            self._thread.join(timeout=5)
        for cursor in list(self._cursors.values()):
            _quiet(cursor.close)
        self._cursors.clear()
        for connection in list(self._sql_connections.values()):
            _quiet(connection.close)
        self._sql_connections.clear()
        try:
            self._child.close()
        except OSError:
            pass

    def __enter__(self) -> "ConnectionBroker":
        self.start()
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()

    # -- transport ---------------------------------------------------------

    def _serve(self) -> None:
        with using_masker(self.masker):
            reader = self._parent.makefile("rb")
            writer = self._parent.makefile("wb")
            try:
                while True:
                    raw = reader.readline(MAX_REQUEST_BYTES + 1)
                    if not raw:
                        break
                    if len(raw) > MAX_REQUEST_BYTES:
                        self._send(writer, {"ok": False, "error": "BrokerError", "message": "request is too large"})
                        break
                    try:
                        request = json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        self._send(writer, {"ok": False, "error": "BrokerError", "message": "request is not JSON"})
                        continue
                    if not isinstance(request, dict):
                        self._send(writer, {"ok": False, "error": "BrokerError", "message": "request must be an object"})
                        continue
                    self._send(writer, self._answer(request))
            except (OSError, ValueError):
                pass
            finally:
                _quiet(reader.close)
                _quiet(writer.close)

    def _send(self, writer: Any, payload: dict[str, object]) -> None:
        try:
            encoded = json.dumps(
                payload, ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8") + b"\n"
        except (TypeError, ValueError):
            encoded = b'{"ok":false,"error":"BrokerError","message":"response is not JSON"}\n'
        if len(encoded) > MAX_RESPONSE_BYTES:
            encoded = b'{"ok":false,"error":"BrokerError","message":"response is too large"}\n'
        try:
            writer.write(encoded)
            writer.flush()
        except (OSError, ValueError):
            pass

    def _answer(self, request: dict[str, object]) -> dict[str, object]:
        try:
            op = request.get("op")
            if not isinstance(op, str):
                raise BrokerError("op is required")
            handler = getattr(self, f"_op_{op}", None)
            if handler is None:
                raise BrokerError(f"unknown operation {op!r}")
            result = handler(request)
            if result is None:
                return {"ok": True}
            return {"ok": True, **result}
        except BrokerError as exc:
            return {
                "ok": False,
                "error": exc.code,
                "message": redact(str(exc)),
            }
        except Exception as exc:  # never leak a secret from an unexpected driver error
            return {
                "ok": False,
                "error": "ConnectionOperationError",
                "message": redact(_safe_error(exc)),
            }

    # -- operations --------------------------------------------------------

    def _op_variable(self, request: dict[str, object]) -> dict[str, object]:
        """Resolve one Variable for ``taskops.variable(key)``.

        Resolution follows the template precedence exactly: task-local
        ``definition.variables`` first, then the Team-scoped centralized row
        for the run's team scope, then the Global row. A secret centralized
        value is decrypted here and registered with the live ``LogMasker``
        before the child ever receives the string, so stdout/stderr and
        driver errors cannot print it.
        """
        key = request.get("key")
        if not isinstance(key, str) or not _valid_variable_key(key):
            raise BrokerError("variable key is invalid")
        if key in self._local_variables:
            # Task-local variables live in the published definition; they are
            # never secret centralized rows, so no masker entry is needed.
            return {"value": self._local_variables[key], "is_secret": False}
        with get_session_factory()() as session:
            resolved = _resolve_variable(
                session, key, team_ids=self._allowed_team_ids, decrypt=True
            )
        if resolved is None:
            raise VariableNotFoundError(f"variable not found: {key}")
        if resolved.is_secret and resolved.value:
            self.masker.add([resolved.value])
        return {"value": resolved.value, "is_secret": bool(resolved.is_secret)}

    def _stop_requested(self) -> bool:
        if self._closing.is_set():
            return True
        return bool(getattr(self._cancel, "cancelled", False))

    def _cancel_proxy(self) -> "_BrokerCancel":
        return _BrokerCancel(self)

    def _check_stop(self) -> None:
        if self._stop_requested():
            raise ConnectionOperationError("cancelled")

    def _op_resolve(self, request: dict[str, object]) -> dict[str, object]:
        name = request.get("name")
        if isinstance(name, bool) or not isinstance(name, (str, int)) or str(name).strip() == "":
            raise BrokerError("connection name is required")
        raw_kind = request.get("kind")
        kind: str | None = None
        if raw_kind not in (None, ""):
            try:
                kind = canonical_kind(raw_kind)
            except ValueError as exc:
                raise ConnectionKindError.from_value_error(exc) from None
        token, descriptor = self._resolve(name, kind)
        return {"token": token, "connection": descriptor}

    def _resolve(
        self,
        name: str | int,
        kind: str | None,
    ) -> tuple[str, dict[str, object]]:
        with get_session_factory()() as session:
            rows = _lookup(session, name, kind)
            if not rows:
                if kind is None:
                    raise ConnectionNotFoundError(
                        f"connection {name!r} was not found in any connection kind"
                    )
                raise ConnectionNotFoundError(
                    f"connection {name!r} was not found as {kind}"
                )
            if len(rows) > 1:
                found = ", ".join(kind_name for kind_name, _row in rows)
                raise AmbiguousConnectionError(
                    f"connection {name!r} exists in more than one kind ({found}); "
                    "pass kind= to choose one"
                )
            resolved_kind, row = rows[0]
            if (
                self._allowed_team_ids is not None
                and getattr(row, "team_id", None) is not None
                and row.team_id not in self._allowed_team_ids
            ):
                raise ConnectionScopeError("connection is not available to your team")
            descriptor = _public(row, resolved_kind)
            token = f"{resolved_kind}:{row.id}"
            self._tokens[token] = _Token(resolved_kind, int(row.id), str(row.name))
        if token not in self._audited:
            self._audited.add(token)
            # Name and kind only. The broker never writes a credential value.
            append_log(
                self.log_path,
                f"taskops connection {resolved_kind} '{row.name}'",
                level="INFO",
            )
        return token, descriptor

    def _op_sql_query(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        sql = _sql(request.get("sql"))
        params = _params(request.get("params"))
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            connection = self._sql_connection(token, session)
        cursor = connection.cursor()
        try:
            cursor.execute(sql, params)
            rows = cursor.fetchall()
            description = _description(cursor)
        except Exception:
            _quiet(connection.rollback)
            raise
        finally:
            _quiet(cursor.close)
        return {"rows": [_row_dict(description, row) for row in rows]}

    def _op_sql_execute(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        sql = _sql(request.get("sql"))
        params = _params(request.get("params"))
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            connection = self._sql_connection(token, session)
        cursor = connection.cursor()
        try:
            cursor.execute(sql, params)
            count = cursor.rowcount
            connection.commit()
        except Exception:
            _quiet(connection.rollback)
            raise
        finally:
            _quiet(cursor.close)
        return {"rowcount": int(count) if isinstance(count, int) else 0}

    def _op_sql_connect(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            connection = self._sql_connection(token, session)
        # A connect handle is a marker; execute opens a cursor on demand.
        return {"handle": token, "connection": connection is not None}

    def _op_sql_cursor_execute(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        sql = _sql(request.get("sql"))
        params = _params(request.get("params"))
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            connection = self._sql_connection(token, session)
        cursor = connection.cursor()
        try:
            cursor.execute(sql, params)
        except Exception:
            _quiet(connection.rollback)
            _quiet(cursor.close)
            raise
        with self._lock:
            cursor_id = self._next_cursor
            self._next_cursor += 1
            self._cursors[cursor_id] = cursor
        return {
            "cursor": cursor_id,
            "description": _description(cursor),
            "rowcount": int(cursor.rowcount) if isinstance(cursor.rowcount, int) else 0,
        }

    def _op_sql_cursor_fetch(self, request: dict[str, object]) -> dict[str, object]:
        cursor = self._cursor(request)
        size = request.get("size")
        description = _description(cursor)
        if size is None:
            rows = cursor.fetchall()
        else:
            rows = cursor.fetchmany(max(0, int(size)))
        return {"rows": [_row_dict(description, row) for row in rows]}

    def _op_sql_cursor_close(self, request: dict[str, object]) -> dict[str, object]:
        cursor_id = _cursor_id(request)
        with self._lock:
            cursor = self._cursors.pop(cursor_id, None)
        if cursor is not None:
            _quiet(cursor.close)
        return {}

    def _op_sql_commit(self, request: dict[str, object]) -> dict[str, object]:
        token = self._token(request)
        connection = self._sql_connections.get(token)
        if connection is not None:
            connection.commit()
        return {}

    def _op_sql_rollback(self, request: dict[str, object]) -> dict[str, object]:
        token = self._token(request)
        connection = self._sql_connections.get(token)
        if connection is not None:
            connection.rollback()
        return {}

    def _op_sql_close(self, request: dict[str, object]) -> dict[str, object]:
        token = self._token(request)
        connection = self._sql_connections.pop(token, None)
        if connection is not None:
            _quiet(connection.close)
        return {}

    def _op_host_run(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        command = request.get("command")
        if not isinstance(command, str) or command.strip() == "":
            raise ConnectionOperationError("command is required")
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            launch = credentials.open_ssh_launch(session, token.connection_id)
        process: subprocess.Popen[bytes] | None = None
        try:
            with using_masker(self.masker):
                process = launch.start(
                    command,
                    subprocess.PIPE,
                    Budget.start(None),
                )
                with self._lock:
                    self._active_processes.add(process)
                output = b""
                while True:
                    if self._stop_requested():
                        _stop_process(process)
                        _reap_quiet(process)
                        raise ConnectionOperationError("cancelled")
                    try:
                        output, _error = process.communicate(timeout=0.2)
                        if self._stop_requested():
                            raise ConnectionOperationError("cancelled")
                        break
                    except subprocess.TimeoutExpired:
                        continue
        finally:
            if process is not None:
                with self._lock:
                    self._active_processes.discard(process)
            launch.close()
        text = (output or b"").decode("utf-8", errors="replace")
        if len(text) > MAX_COMMAND_OUTPUT_BYTES:
            text = text[:MAX_COMMAND_OUTPUT_BYTES] + "\n… output truncated"
        return {"exit_code": int(process.returncode or 0), "stdout": text, "stderr": ""}

    def _op_host_get_file(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        remote = _remote_path(request.get("remote_path"))
        writer = self._atomic_write(request.get("local_path"))
        sftp: Any = None
        try:
            with get_session_factory()() as session:
                _register_secrets(self.masker, session, token)
                sftp = credentials.open_sftp_session(
                    session,
                    token.connection_id,
                    cancel=self._cancel_proxy(),
                )
            with self._lock:
                self._active_sftp.add(sftp)
            try:
                size = sftp.get_fo(remote, writer.file)
                writer.commit()
            except SftpError as exc:
                raise ConnectionOperationError(_safe_error(exc)) from None
            except OSError as exc:
                raise ConnectionOperationError(_safe_error(exc)) from None
            return {"byte_size": int(size)}
        except BaseException:
            writer.abort()
            raise
        finally:
            if sftp is not None:
                with self._lock:
                    self._active_sftp.discard(sftp)
                sftp.close()

    def _op_host_put_file(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        local = self._open_read(request.get("local_path"))
        remote = _remote_path(request.get("remote_path"))
        sftp: Any = None
        try:
            with get_session_factory()() as session:
                _register_secrets(self.masker, session, token)
                sftp = credentials.open_sftp_session(
                    session,
                    token.connection_id,
                    cancel=self._cancel_proxy(),
                )
            with self._lock:
                self._active_sftp.add(sftp)
            try:
                with local:
                    size = sftp.put_fo(local, remote)
            except SftpError as exc:
                raise ConnectionOperationError(_safe_error(exc)) from None
            except OSError as exc:
                raise ConnectionOperationError(_safe_error(exc)) from None
            return {"byte_size": int(size)}
        finally:
            local.close()
            if sftp is not None:
                with self._lock:
                    self._active_sftp.discard(sftp)
                sftp.close()

    def _op_host_listdir(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        remote = _remote_path(request.get("remote_path"))
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            sftp = credentials.open_sftp_session(
                session,
                token.connection_id,
                cancel=self._cancel_proxy(),
            )
        with self._lock:
            self._active_sftp.add(sftp)
        try:
            entries = sftp.list_dir(remote)
        except SftpError as exc:
            raise ConnectionOperationError(_safe_error(exc)) from None
        finally:
            with self._lock:
                self._active_sftp.discard(sftp)
            sftp.close()
        return {"entries": [entry.name for entry in entries]}

    def _op_host_exists(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        remote = _remote_path(request.get("remote_path"))
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            sftp = credentials.open_sftp_session(
                session,
                token.connection_id,
                cancel=self._cancel_proxy(),
            )
        with self._lock:
            self._active_sftp.add(sftp)
        try:
            exists = sftp.exists(remote)
        except SftpError as exc:
            raise ConnectionOperationError(_safe_error(exc)) from None
        finally:
            with self._lock:
                self._active_sftp.discard(sftp)
            sftp.close()
        return {"exists": bool(exists)}

    def _op_http_request(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        method = request.get("method")
        if not isinstance(method, str) or method.strip() == "":
            raise ConnectionOperationError("method is required")
        path = request.get("path")
        if not isinstance(path, str):
            raise ConnectionOperationError("path is required")
        headers = _headers(request.get("headers"))
        body = _body(request.get("body"))
        encoded_body = request.get("body_base64")
        if encoded_body is not None:
            if not isinstance(encoded_body, str):
                raise ConnectionOperationError("body_base64 must be text")
            try:
                body = base64.b64decode(encoded_body, validate=True)
            except (ValueError, TypeError):
                raise ConnectionOperationError("body_base64 is invalid") from None
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            call = credentials.open_http(session, token.connection_id)
        with self._lock:
            self._active_http.add(call)
        try:
            url = join_base(call.base_url, path, auth=call.auth_kind() != "none")
            sink = io.BytesIO()
            with using_masker(self.masker):
                exchange = call.perform(
                    method=method.upper(),
                    url=url,
                    headers=headers,
                    body=None if body is None else io.BytesIO(body),
                    timeout_seconds=None,
                    sink=sink,
                    cancel=self._cancel_proxy(),
                )
        except HttpUrlError as exc:
            raise ConnectionOperationError(str(exc.reason)) from None
        except HttpCallError as exc:
            if self._stop_requested():
                raise ConnectionOperationError("cancelled") from None
            raise ConnectionOperationError(_safe_error(exc)) from None
        finally:
            with self._lock:
                self._active_http.discard(call)
            call.close()
        content = sink.getvalue()
        truncated = len(content) > MAX_BODY_BYTES
        if truncated:
            content = content[:MAX_BODY_BYTES]
        return {
            "status_code": int(exchange.status_code),
            "headers": dict(exchange.headers),
            "body": base64.b64encode(content).decode("ascii"),
            "truncated": truncated,
        }

    def _op_smtp_send(self, request: dict[str, object]) -> dict[str, object]:
        self._check_stop()
        token = self._token(request)
        to = _addresses(request.get("to"), "to")
        if not to:
            raise ConnectionOperationError("to is required")
        cc = _addresses(request.get("cc"), "cc")
        bcc = _addresses(request.get("bcc"), "bcc")
        subject = _header_text(request.get("subject"), "subject")
        body_html = _body_text(request.get("body_html"))
        body_text = _body_text(request.get("body_text"))
        if body_html == "" and body_text != "":
            body_html = "<pre>" + html.escape(body_text) + "</pre>"
        files = self._attachments(request.get("attachments"))
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            sender = credentials.resolve_smtp_connection(session, token.connection_id)
        mail = OutgoingMail(
            connection=str(token.connection_id),
            to=tuple(to),
            cc=tuple(cc),
            bcc=tuple(bcc),
            subject=subject,
            html=body_html,
            attachments=tuple(name for name, _payload in files),
        )
        payload = build_message_bytes(mail, sender=sender, files=files)
        with get_session_factory()() as session:
            _register_secrets(self.masker, session, token)
            smtp = credentials.open_smtp(session, token.connection_id)
        failure: str | None = None
        with self._lock:
            self._active_smtp.add(smtp)
        try:
            smtp.send(payload, mail.envelope)
        except Exception as exc:
            failure = _safe_error(exc)
        finally:
            with self._lock:
                self._active_smtp.discard(smtp)
        try:
            smtp.close()
        except Exception as exc:
            if failure is None:
                failure = _safe_error(exc)
        if failure is not None:
            raise ConnectionOperationError(failure)
        return {"recipients": len(mail.envelope)}

    # -- helpers -----------------------------------------------------------

    def _token(self, request: dict[str, object]) -> _Token:
        raw = request.get("token")
        if not isinstance(raw, str) or raw not in self._tokens:
            raise BrokerError("connection token is not resolved")
        return self._tokens[raw]

    def _cursor(self, request: dict[str, object]) -> Any:
        cursor_id = _cursor_id(request)
        with self._lock:
            cursor = self._cursors.get(cursor_id)
        if cursor is None:
            raise BrokerError("cursor is closed")
        return cursor

    def _sql_connection(self, token: _Token, session: Any) -> Any:
        if token.kind != "data_source":
            raise ConnectionKindError(f"connection '{token.name}' is not a data source")
        connection = self._sql_connections.get(f"data_source:{token.connection_id}")
        if connection is None:
            connection = credentials.open_sql_connection(session, token.connection_id)
            self._sql_connections[f"data_source:{token.connection_id}"] = connection
        return connection

    def _local_relative(self, value: object) -> tuple[Path, Path]:
        if not isinstance(value, str) or value.strip() == "":
            raise LocalPathError("local path is required")
        candidate = Path(value)
        if not candidate.is_absolute():
            candidate = self.workdir / candidate
        candidate = Path(os.path.normpath(str(candidate)))
        roots = [self.workdir]
        if self.run_dir is not None:
            roots.append(self.run_dir)
        for root in roots:
            try:
                relative = candidate.relative_to(root)
            except ValueError:
                continue
            if not relative.parts or any(part in {"", ".", ".."} for part in relative.parts):
                continue
            return root, relative
        raise LocalPathError("local path is outside the attempt work directory")

    def _local_path(self, value: object, *, must_exist: bool = False) -> Path:
        root, relative = self._local_relative(value)
        if must_exist:
            with self._open_read(value):
                pass
        return root / relative

    def _open_read(self, value: object) -> Any:
        root, relative = self._local_relative(value)
        try:
            return open_read(root, root / relative)
        except UnsafeLocalPath as exc:
            raise LocalPathError(exc.reason) from None

    def _atomic_write(self, value: object) -> AtomicWrite:
        root, relative = self._local_relative(value)
        try:
            return atomic_write(root, root / relative)
        except UnsafeLocalPath as exc:
            raise LocalPathError(exc.reason) from None

    def _attachments(self, value: object) -> tuple[tuple[str, bytes], ...]:
        if value is None:
            return ()
        if not isinstance(value, list):
            raise ConnectionOperationError("attachments must be a list of paths")
        loaded: list[tuple[str, bytes]] = []
        for item in value:
            name = Path(str(item)).name or "attachment"
            try:
                with self._open_read(item) as source:
                    loaded.append((name, source.read()))
            except OSError:
                raise ConnectionOperationError("attachment is missing") from None
        return tuple(loaded)


class _BrokerCancel:
    """Cancel flag shared by SFTP and HTTP calls; true on close or run cancel."""

    def __init__(self, broker: ConnectionBroker) -> None:
        self._broker = broker

    @property
    def cancelled(self) -> bool:
        return self._broker._closing.is_set() or bool(
            getattr(self._broker._cancel, "cancelled", False)
        )


def _stop_process(process: subprocess.Popen[bytes]) -> None:
    """Signal one child without waiting; the handler reaps it."""
    if process.poll() is not None:
        return
    try:
        if os.getpgid(process.pid) == process.pid:
            os.killpg(process.pid, signal.SIGTERM)
            return
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        process.terminate()
    except (ProcessLookupError, PermissionError, OSError):
        return


def _reap_quiet(process: subprocess.Popen[bytes]) -> None:
    try:
        process.communicate(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            process.kill()
        except (ProcessLookupError, PermissionError, OSError):
            return
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            return
    except (OSError, ValueError):
        return


def _interrupt_connection(connection: object) -> None:
    cancel = getattr(connection, "cancel", None)
    if not callable(cancel):
        return
    try:
        cancel()
    except Exception:
        return


def _lookup(session: Any, name: str | int, kind: str | None) -> list[tuple[str, Any]]:
    if kind is not None:
        finder = _FINDERS.get(kind)
        if finder is None:
            raise ConnectionKindError(f"unsupported connection kind {kind!r}")
        row = finder(session, name)
        return [] if row is None else [(kind, row)]
    found: list[tuple[str, Any]] = []
    for candidate in CONNECTION_KINDS:
        row = _FINDERS[candidate](session, name)
        if row is not None:
            found.append((candidate, row))
    return found


def _public(row: Any, kind: str) -> dict[str, object]:
    descriptor: dict[str, object] = {
        "id": int(row.id),
        "name": str(row.name),
        "kind": kind,
        "extra": row.extra if isinstance(getattr(row, "extra", None), dict) else {},
        "raw": _raw(row, kind),
    }
    return descriptor


def _raw(row: Any, kind: str) -> dict[str, object]:
    """Public columns only. Ciphertext and credential references never appear."""
    if kind == "data_source":
        return {
            "id": int(row.id),
            "name": str(row.name),
            "kind": kind,
            "driver": row.driver,
            "username": row.username,
            "has_password": bool(row.password_ciphertext),
        }
    if kind == "host":
        return {
            "id": int(row.id),
            "name": str(row.name),
            "kind": kind,
            "hostname": row.hostname,
            "port": int(row.port),
            "username": row.username,
            "has_password": bool(row.password_ciphertext),
            "has_private_key": bool(row.private_key_ciphertext),
        }
    if kind == "http_connection":
        return {
            "id": int(row.id),
            "name": str(row.name),
            "kind": kind,
            "base_url": row.base_url,
            "username": row.username,
            "has_password": bool(row.password_ciphertext),
        }
    return {
        "id": int(row.id),
        "name": str(row.name),
        "kind": kind,
        "host": row.host,
        "port": int(row.port),
        "security": row.security,
        "username": row.username,
        "from_address": row.from_address,
        "has_password": bool(row.password_ciphertext),
    }


def _register_secrets(masker: LogMasker, session: Any, token: _Token) -> None:
    if token.kind == "data_source":
        masker.add(credentials.data_source_secrets(session, token.connection_id))
    elif token.kind == "host":
        masker.add(credentials.host_secrets(session, token.connection_id))
    elif token.kind == "http_connection":
        masker.add(credentials.http_secrets(session, token.connection_id))
    elif token.kind == "smtp_connection":
        masker.add(credentials.smtp_secrets(session, token.connection_id))


def _sql(value: object) -> str:
    if not isinstance(value, str) or value.strip() == "":
        raise ConnectionOperationError("sql is required")
    return value


def _params(value: object) -> object:
    if value is None:
        return None
    if not isinstance(value, (list, tuple)):
        raise ConnectionOperationError("params must be a list or tuple")
    return value


def _remote_path(value: object) -> str:
    if not isinstance(value, str) or value.strip() == "" or "\x00" in value:
        raise ConnectionOperationError("remote path is required")
    return value


def _headers(value: object) -> tuple[tuple[str, str], ...]:
    if value is None:
        return ()
    if not isinstance(value, dict):
        raise ConnectionOperationError("headers must be an object")
    pairs: list[tuple[str, str]] = []
    for name, header_value in value.items():
        if not isinstance(name, str) or not isinstance(header_value, str):
            raise ConnectionOperationError("headers must be strings")
        if any(char in name + header_value for char in "\r\n\x00"):
            raise ConnectionOperationError("header is invalid")
        pairs.append((name, header_value))
    return tuple(pairs)


def _body(value: object) -> bytes | None:
    if value is None:
        return None
    if isinstance(value, str):
        return value.encode("utf-8")
    if isinstance(value, (bytes, bytearray)):
        return bytes(value)
    if isinstance(value, (dict, list, int, float, bool)):
        try:
            return json.dumps(
                value, separators=(",", ":"), ensure_ascii=False, allow_nan=False
            ).encode("utf-8")
        except (TypeError, ValueError):
            raise ConnectionOperationError("body is not valid JSON") from None
    raise ConnectionOperationError("body must be text, bytes, or JSON")


def _addresses(value: object, field: str) -> list[str]:
    if value is None:
        return []
    raw: list[str]
    if isinstance(value, str):
        raw = [value]
    elif isinstance(value, (list, tuple)) and all(isinstance(item, str) for item in value):
        raw = list(value)
    else:
        raise ConnectionOperationError(f"{field} must be an address or a list")
    parsed: list[str] = []
    for item in raw:
        try:
            parsed.extend(parse_address_list(item))
        except MailboxInvalid as exc:
            raise ConnectionOperationError(exc.reason) from None
    return parsed


def _header_text(value: object, field: str) -> str:
    if value is None:
        return ""
    if not isinstance(value, str) or any(char in value for char in "\r\n"):
        raise ConnectionOperationError(f"{field} is invalid")
    return value


def _body_text(value: object) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ConnectionOperationError("body must be text")
    return value


def _description(cursor: Any) -> list[str]:
    description = cursor.description
    if not description:
        return []
    return [str(column[0]) for column in description]


def _row_dict(description: list[str], row: Any) -> dict[str, object]:
    values = list(row) if not isinstance(row, dict) else list(row.values())
    if not description or len(description) != len(values):
        return {str(index): _jsonable(value) for index, value in enumerate(values)}
    return {name: _jsonable(value) for name, value in zip(description, values)}


def _jsonable(value: object) -> object:
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if value == value and value not in (float("inf"), float("-inf")) else str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(value)).decode("ascii")
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    isoformat = getattr(value, "isoformat", None)
    if callable(isoformat):
        try:
            return isoformat()
        except (TypeError, ValueError):
            pass
    return str(value)


def _cursor_id(request: dict[str, object]) -> int:
    raw = request.get("cursor")
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise BrokerError("cursor is required")
    return raw


def _safe_error(exc: BaseException) -> str:
    text = str(exc).strip()
    if not text:
        return type(exc).__name__
    line = text.splitlines()[0].strip()
    if len(line) > 240 or "PRIVATE KEY" in line or "BEGIN " in line:
        return type(exc).__name__
    return line


def _quiet(call: Any) -> None:
    try:
        call()
    except Exception:
        return


_FINDERS = {
    "data_source": credentials.find_data_source,
    "host": credentials.find_host,
    "http_connection": credentials.find_http_connection,
    "smtp_connection": credentials.find_smtp_connection,
}
