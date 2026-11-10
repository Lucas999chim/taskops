# Attempt log standard

This file is the only source of truth for attempt-log lines. Operator messages, the run-detail log, and later changes follow it. The README and `docs/ARCHITECTURE-LOCK.md` point here and do not restate these rules.

`append_log` in `backend/app/services/logs.py` already writes the prefix below. The same pattern is parsed in `frontend/lib/logLines.ts`. This document does not change that writer. It is the contract for the message text those lines carry.

Operator modules write the messages in this file. A log written before these messages were adopted can still contain an older message such as `ok` or `2 rows`. Lines already on disk keep the text they were written with.

## File

Each attempt has one file: `logs/{dag_id}/{run_id}/{attempt_id}.log`, under the configured log directory. There is no task-level log. Download returns that file unchanged.

## Line format

```text
[YYYY-MM-DDTHH:MM:SS.mmmZ] LEVEL - message
```

Example:

```text
[2026-10-16T05:55:01.123Z] INFO - SELECT returned 2 rows
```

- The timestamp is UTC, with a `Z` suffix and millisecond precision (three digits). That is the stamp `log_timestamp` already writes.
- One space follows `]`. One space sits on each side of `-`.
- `LEVEL` is exactly `DEBUG`, `INFO`, `WARN`, or `ERROR`.
- A matching line is one physical line. When a write contains several physical lines, each line gets the same timestamp and the same level.

The normative pattern is:

```text
^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\] (DEBUG|INFO|WARN|ERROR) - (.*)$
```

A line that does not match is legacy plain text. The whole line is the message. It has no timestamp and no level. Readers leave it as written.

## Levels

| Level | When |
| --- | --- |
| `DEBUG` | Detail that is not needed to see that the attempt started, progressed, and finished. The skeleton below does not use `DEBUG`. |
| `INFO` | The normal story: start, progress, and a successful result. That includes `exited with code 0` and a row-count result. |
| `WARN` | The attempt continued in a degraded way, or it stopped for a reason other than an error in the operator's own work. Cancel is `WARN`. A `WARN` line is not the success result and not the failure result. |
| `ERROR` | This step makes the attempt fail. A non-zero exit, a SQL failure, a missing command, and a timeout that kills the work are `ERROR`. |

## Message

An operator-written message is a verb, then the object, then the result.

```text
started bash
SELECT returned 2 rows
bash exited with code 0: echo hello
```

A bare number is not a message. `2`, `0`, `exit 0`, `2 rows`, and `ok` are not operator messages. The count belongs inside the verb phrase.

Captured stdout and stderr stay the child's own text. Each physical line still receives the prefix, at `INFO` unless the writer passes another level. Those lines are progress. They are not rewritten into verb-object-result form, and they are not the result line.

Passwords, private keys, and other credential material are never written. An XCom publish line stays `xcom pushed <key names>` and lists names only, as the README describes. Values stay out of the log.

## Skeleton

Every operator attempt writes, in order:

1. **Start** — `INFO` — `started <operator>`
2. **Progress** — `INFO` — what is running. Bash and SSH include the truncated command. SQL includes the truncated statement, not result cells. Child output, when any, sits in this stretch.
3. **Result or fail** — `INFO` when the attempt succeeds, `ERROR` when it fails.

Cancel is `WARN` and names the operator and the cancel. It does not replace a success result.

A `sql_execute` node, or an `ssh` node with a command, takes a connection seat before it starts. The executor writes these `INFO` lines before `started <operator>`. The wait line appears once, and only when the connection was full.

```text
waiting for connection slot: Connection "<name>" is busy (<in use>/<limit>), waiting for a free slot…
acquired connection slot: <name> (<in use>/<limit>)
```

```text
[2026-10-16T05:55:03.010Z] INFO - started bash
[2026-10-16T05:55:03.030Z] INFO - running bash: echo hello
[2026-10-16T05:55:03.051Z] INFO - bash exited with code 0: echo hello
```

## sql_execute

The progress line names the operator and the truncated statement. The result line is only the count sentence. One result line per statement.

A statement that returns rows:

```text
SELECT returned N rows
```

Use `row` when N is 1 and `rows` otherwise. The line contains the count only. It contains no result cells, column values, or table.

A statement that changes rows, using the statement verb in uppercase:

```text
INSERT affected N rows
UPDATE affected N rows
DELETE affected N rows
```

The same singular and plural rule applies. The line contains no before values and no after values.

When the driver does not report a count, write `<VERB> completed` and do not invent a number. Any other statement uses that same completed form. It still contains no cells.

A SQL failure is one `ERROR` sentence, for example `sql_execute failed: no such table: accounts`. It does not dump rows.

## bash and SSH

The command text in a progress line and in the result line is truncated the same way:

1. Replace each run of whitespace, including newlines, with a single space, then trim the ends.
2. If that text is longer than 120 characters, keep the first 117 characters and append `...`.

The result line carries the truncated command and the exit code:

```text
bash exited with code N: <truncated command>
ssh exited with code N: <truncated command>
```

Code 0 is `INFO`. Any other code is `ERROR`.

A command that never starts has no exit code. The failure is `ERROR` and names the reason, for example `bash failed: command is required`.

## Examples

SELECT:

```text
[2026-10-16T05:55:01.123Z] INFO - started sql_execute
[2026-10-16T05:55:01.140Z] INFO - running sql_execute: SELECT id FROM accounts WHERE active = 1
[2026-10-16T05:55:01.188Z] INFO - SELECT returned 2 rows
```

UPDATE:

```text
[2026-10-16T05:55:02.001Z] INFO - started sql_execute
[2026-10-16T05:55:02.020Z] INFO - running sql_execute: UPDATE accounts SET active = 0 WHERE id = 4
[2026-10-16T05:55:02.044Z] INFO - UPDATE affected 1 row
```

bash success:

```text
[2026-10-16T05:55:03.010Z] INFO - started bash
[2026-10-16T05:55:03.030Z] INFO - running bash: echo hello
[2026-10-16T05:55:03.051Z] INFO - bash exited with code 0: echo hello
```

bash failure:

```text
[2026-10-16T05:55:04.010Z] INFO - started bash
[2026-10-16T05:55:04.028Z] INFO - running bash: false
[2026-10-16T05:55:04.036Z] ERROR - bash exited with code 1: false
```

Legacy plain text, from a file written before the prefix existed. No timestamp and no level:

```text
echo hello
ok
```

## Out of scope

A later change that brings writers onto this standard does not add any of the following:

- Filtering the log
- Searching the log
- ANSI escape handling or color
- Full stack traces on `INFO` by default

An `ERROR` line names the failure in one sentence. A traceback is not an `INFO` result.
