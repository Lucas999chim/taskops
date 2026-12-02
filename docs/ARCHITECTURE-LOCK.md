# JDBC 任务编排平台 — 已锁定架构（2026-10-13）

## 目标
类 Airflow 的 Web 任务编排：LDAP 登录、图配置 DAG、SQL/SSH/Bash/timedelta/Python 算子、Run 持久化、并发锁、审计。用户 vibe coding，不自己读代码。审计的业务写入不可变；仅 admin 可按受控路径清理。

## 栈
- Backend: FastAPI (Python) + SQLAlchemy
- Frontend: Next.js + React + Ant Design + React Flow
- Meta DB: SQLite 先，生产 Postgres
- Worker: DB 轮询多进程抢单（不上 Celery/Redis；队列接口留薄层）
- 反代: 外部 Nginx（TLS），应用内不做反代
- 密文: Fernet 类密钥存 DataSource/Host（仅后端 metadb）

## 角色 (LDAP → 本地 RBAC)
- viewer: 读已发布任务、自己的 Runs/日志/审计
- operator: 触发已发布 + 取消自己的 Runs
- developer: 配 DAG/DataSource/Host + 发布；不管他人 Runs（原称 editor，已统一为 developer）
- admin: 角色映射、取消他人 Runs、系统配置；并可按 id 删除审计，或按截止时间归档/清理。非 admin 无删改
- 恰好 1 个非 LDAP 本地应急 admin（密码哈希在 metadb）
- 未映射默认拒绝（或 viewer，实现时与产品确认默认 deny）

## 核心对象
- Dag / DagVersion（发布不可变 current；旧版保留只读可执行除非 archived。已归档版本仍列在 `GET /dags/{id}/versions` 与设计页版本表，灰显并标 Archived，只读，不可作为正式 trigger、debug、try、dry-run 的目标。历史 Run 仍可查看。归档最新已发布版本返回 400，`The latest version cannot be archived.` 没有 unarchive。未发布的任务或版本不能正式 trigger，文案允许 debug 与 dry-run。dry-run 只检查图、配置和连接，不执行算子，不进正式历史）
- Run: queued → running → success|failed|cancelled（终态不可变）
- Attempt: pending → running → success|failed|skipped|cancelled
- concurrency: 最大同时正式 Run 数，整数 ≥ 1，默认 1。触发时事务检查 queued|running 的正式 Run，达到 N 则 409 + holder（run_id、status、triggered_by）+ trigger_rejected 审计。旧库里的 single_run 无论 true 还是 false 都迁移为 concurrency = 1。debug / try-run / dry-run 不计入
- cancel: only from `queued` or `running`, in one step to terminal `cancelled`. Owner or admin. Status values are only `queued`, `running`, `success`, `failed`, and `cancelled` — `cancelling`, `cancel_requested`, `try_cancel`, and `cancel_failed` are not statuses. `CancelWatch` then best-effort stops in-flight work: SIGTERM the operator process group (bash, python, ssh, timedelta) and `interrupt()` the sqlite connection for `sql_execute`. The run-detail Cancel button is offered only while the run is `queued` or `running`; its spinner tracks that HTTP request.
- 删除 DataSource / Host：非归档版本里任意算子的 `data_source` 或 `host` 配置键（含嵌套）仍引用则 409，`detail.tasks` 列出任务 id 与 name。未发布的 debug 快照未归档，仍阻止删除。已归档版本不阻止
- 审计: 业务写路径仍 append-only，普通写入不可 UPDATE/DELETE。仅 admin 可通过受控 API 按 id 删除（`DELETE /audits/{id}`）或按截止时间归档/清理（`POST /audits/purge`，`before` 为截止时间，删掉更早的行）。非 admin 无删改（403）。审计页提供对应入口。ORM 与 SQLite 触发器仍拒绝普通删改；受控路径只在当前语句把 `audit_purge_guard.flag` 设为 1，然后清回 0

## 算子
sql_execute, ssh, bash, timedelta, python, branch（首期 Python 仅内联源码；独立解释器；cancel=进程组 SIGTERM，sql_execute 为 sqlite interrupt；禁直接读 Connection 明文）。branch 比较直接上游 pass_output 的 JSON 类型与字面量（number / string / bool），只走标成 `true` 或 `false` 的一条出边。缺字段、null、类型不一致为该节点 ERROR，不走 false 边。

## 日志
每 Attempt 一份: logs/{dag_id}/{run_id}/{attempt_id}.log；UI offset 续读 + 下载；无任务级总日志。行格式与算子文案以 `docs/attempt-log-standard.md` 为准。

## Clear / 重跑
- 非 running/queued 可 clear；弹窗默认级联下游（可取消）；确认文案：「I understand there is no automatic rollback, and I confirm.」
- 同 run_id；旧 Attempt 只读保留；审计记 clear
- pass_output_to_downstream 每节点默认 false。DAG 级或节点级为 true 且节点成功时，把该 attempt 日志里以 `XCOM ` 开头的 JSON 对象收成 key/value（最多 32 个键，单值不超过 4096 字符；只记录键名），写入该 run 的 `attempt_xcom`（按 run/node/key 唯一）。直接下游仅在 command、code、sql 中用 `{{ xcom.<节点id>.<键> }}` 读取。值随 run 持久化：Clear 未重跑的节点保留原值，下游单独重跑仍可读取；被 Clear 重跑的节点先删除旧行，新发布覆盖旧值，不再出现的键不会残留。false 不发布（XCOM 行仍留在日志）。Run 页的 XCom 面板走 `GET /runs/{id}/xcom` 读 `attempt_xcom`，每个 attempt 只返回自己 attempt_id 的行并保留 JSON 类型，不再解析日志；无行返回 `{"status": "ok", "values": {}}`（旧 run 显示空是预期），存库的非有限值返回 `invalid` 与原因（与旧日志解析口径一致）。


## 页面 IA
/login, /tasks, /tasks/:id/design, /runs, /runs/:id, /connections, /audit, /admin
默认落地 /tasks；中文菜单；无权限不渲染菜单，深链 403

## Worker
api 与 worker 分进程；抢单 UPDATE queued→running + worker_id；heartbeat；超时一律 failed（cause=stale_heartbeat，不自动 requeue，用 Clear 选节点重试）；轮询 1–2s。保留清理只由 worker 做：启动清一次、之后至多每小时一次（`--sweep-retention` 单跑一次），范围只有 `attempt_xcom` 行与 attempt log 档，只清已完结 run（success/failed/cancelled），`ATTEMPT_XCOM_RETENTION_DAYS` / `ATTEMPT_LOG_RETENTION_DAYS` 默认 30、0 = 永久，删过行或 log 檔才写一条 `retention_sweep` 审计（只清空资料夹不写）；空资料夹只在 log root 之下清，且只清已完结 run 所属嘅，queued/running、run id 解析唔到或 DB 冇记录嘅一律保留（dag 层目录亦保留）

## 部署 env
DATABASE_URL, SECRET_KEY, LDAP_*, CREDENTIAL_FERNET_KEY, LOG_ROOT, 本地 admin 引导开关

## 首期脚手架范围（开仓）
1. monorepo 或前后端分目录：backend/ frontend/
2. FastAPI 空壳 + 健康检查 + SQLAlchemy models 骨架（User/RoleMapping, Dag, DagVersion, Run, Attempt, DataSource, Host, Audit）
3. Next.js 空壳 + Ant Design 布局 + 上述路由占位
4. worker 空循环抢单骨架
5. README：如何起 api/worker/front、.env.example
6. 不做完整 LDAP/画布实现（后续 PR）

## 机器人分工
- 角仔: 架构与验收拍板
- 码仔: 写代码 / CloudAgent PR
- 测仔: 按 BRD/本锁写测例与验收，不写生产代码
