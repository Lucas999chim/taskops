# Python scripts

`python` and `python_branch` can run a mounted script instead of inline code.
Point `PYTHON_SCRIPTS_HOST_DIR` at this folder (the default) and keep every
script below it. The Docker stack mounts the folder read-only at `/scripts`.

A node's **Script file** path is relative to the root:

```text
etl/daily_sync.py
branch/pick_route.py
```

The backend resolves the path with `Path.resolve(strict=True)` and refuses:

- an absolute path;
- any `..` segment;
- a file that does not end in `.py`;
- a missing file;
- a symlink that resolves outside the root.

The process runs in its own process group with the normal rlimit, timeout, and
cancel handling. Direct-parent XCom values are injected as
`TASKOPS_XCOM_JSON`; direct downstream node ids are injected as
`TASKOPS_DOWNSTREAM_IDS`.

`python_branch` prints one marker line to choose its direct children:

```python
print('BRANCH "load_users"')
print('BRANCH ["load_a", "load_b"]')
print('BRANCH []')          # skip every child
```
