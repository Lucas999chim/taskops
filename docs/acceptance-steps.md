# task-orchestrator — 可执行验收步骤（脚手架）

仓：https://cursor.com/codebase/lucas-chim/task-orchestrator · `main` · PRIVATE  
口径（Lucas 已拍板）：角色名 `developer`；Clear **仅**在非 `running`/`queued` 时可清；弹窗**默认级联下游但可选**；确认文案「I understand there is no automatic rollback, and I confirm.」。仓内若仍写「仅 running 拒绝」属待改注释/实现，用例以本拍板为准。  
标记：`✅ 今日可跑`｜`🚧 业务接线后接着跑（步骤已写好）`  
新增行为（concurrency、未发布 / dry-run、归档、连接删除、Cancel）的界面和接口文案默认英文；本脚手架其余中文步骤不改。

---

## A. 起服（所有 UC 共用）

### A1. API ✅

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env    # 可选
uvicorn app.main:app --host 0.0.0.0 --port 8765
```

另开终端：

```bash
curl -s http://127.0.0.1:8765/health
```

| 步骤 | 操作 | 期望 |
|---|---|---|
| A1.1 | 执行上列安装与启动 | 进程不退出 |
| A1.2 | `curl -s http://127.0.0.1:8765/health` | 正文恰好 `{"status":"ok"}` |
| A1.3 | 看 `backend/data/` | 出现或可写 `task_orchestrator.db`（相对 `backend/`） |

### A2. Worker ✅

```bash
cd backend
source .venv/bin/activate
python -m app.worker
```

| 步骤 | 操作 | 期望 |
|---|---|---|
| A2.1 | 启动 worker | 日志含 `worker starting (poll=2.0s, retry=5.0s)`（间隔以 env 为准） |
| A2.2 | 等一轮（队列为空） | 出现 `no queued run to claim` |
| A2.3 | Ctrl+C | `worker stopped`，干净退出 |

### A3. 前端 ✅

```bash
cd frontend
npm install
cp .env.example .env.local
npm run dev
```

| 步骤 | 操作 | 期望 |
|---|---|---|
| A3.1 | 打开 http://127.0.0.1:43123/ | 重定向到 `/tasks` |
| A3.2 | 看 `.env.local` | `NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8765` |

---

## B. 脚手架结构冒烟 ✅

| # | 操作 | 期望 |
|---|---|---|
| B1 | 确认目录 | 根下有 `backend/` `frontend/` `docs/nginx.example.conf` `README.md` |
| B2 | `ls backend/app/models/` | 含 `run.py` `attempt.py` `dag.py` `dag_version.py` `role_mapping.py` `audit.py` `data_source.py` `host.py` |
| B3 | `ls frontend/app/(console)/` | 含 `tasks` `runs` `connections` `audit` `admin` |
| B4 | 常量自检（在 `backend/` + venv） | 见下命令 |

```bash
cd backend && source .venv/bin/activate
python - <<'PY'
from app.models import (
    CLEAR_CONFIRM_TEXT, OPERATORS, DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM,
    LOG_PATH_TEMPLATE, RoleName, RunStatus,
)
from app.config import get_settings
s = get_settings()
assert CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."
assert OPERATORS == ("sql_execute", "ssh", "bash", "timedelta", "python", "branch", "sql_export", "http", "sftp", "sftp_sensor")
assert DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False
assert LOG_PATH_TEMPLATE == "logs/{dag_id}/{run_id}/{attempt_id}.log"
assert {r.value for r in RoleName} == {"admin", "developer", "operator", "viewer"}
assert {r.value for r in RunStatus} == {"queued", "running", "success", "failed", "cancelled"}
assert s.local_admin_username == "admin"
assert s.api_port == 8765
print("OK", CLEAR_CONFIRM_TEXT, OPERATORS, s.local_admin_username)
PY
```

期望：打印 `OK ...`，无 AssertionError。

---

## C. UC-01～13 可执行步骤

### UC-01 三件套起服与健康检查 ✅

前置：无。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 按 A1 起 API | `/health` = `{"status":"ok"}` |
| 2 | 按 A2 起 Worker | 出现 `no queued run to claim` |
| 3 | 按 A3 起前端 | `/` → `/tasks` |
| 4 | 浏览器开 http://127.0.0.1:43123/admin | 页内 API 探活成功（绿/成功 Alert，含 `/health` 响应） |
| 5 | 停掉 API 后刷新 `/admin` | HealthProbe 变为失败提示（可再起 API 恢复） |

通过标准：1–4 全过；5 可选。

---

### UC-02 路由壳全可达 ✅

前置：前端已起（API 可选）。

| # | 打开 URL | 期望看见 |
|---|---|---|
| 1 | `/login` | 标题「登录」；用户名/密码表单；说明 LDAP+本地 admin 未接入 |
| 2 | `/tasks` | 标题「任务」；Stub「骨架尚未…」；「新建任务」**禁用**；空表「暂无任务」；链接「打开设计画布占位」 |
| 3 | `/tasks/demo/design` | 标题含 `设计 · demo`；算子名单提示；空 React Flow；画布 Panel「画布占位，算子尚未实现」 |
| 4 | `/runs` | 标题「运行」；状态机文案；链接「打开运行详情占位」；空表「暂无运行」 |
| 5 | `/runs/demo` | 标题 `运行 demo`；Clear 警告；**Clear 按钮禁用**；日志路径模板展示 |
| 6 | `/connections` | Tabs「数据源」「主机」；两表皆空 |
| 7 | `/audit` | 见 UC-12。admin 有「删除」和「清理更早记录」；非 admin 无删改入口 |
| 8 | `/admin` | 角色表四行 `admin/developer/operator/viewer`；API HealthProbe |
| 9 | 侧栏依次点 任务/运行/连接/审计/管理 | URL 与高亮一致（`AppShell.tsx`） |

快捷入口：`/tasks` 点「打开设计画布占位」→ `/tasks/demo/design`；`/runs` 点「打开运行详情占位」→ `/runs/demo`。

---

### UC-03 设计器占位与默认传出文案 ✅

| # | 操作 | 期望 |
|---|---|---|
| 1 | 打开 `/tasks/demo/design` | 画布渲染，无节点 |
| 2 | 尝试拖动画布空白处节点 | 无节点可拖（`nodesDraggable=false`） |
| 3 | 读页内 Alert | 写明 `pass_output_to_downstream` **默认 false** |
| 4 | 读 PageHeader description | 列出五算子：`sql_execute` `ssh` `bash` `timedelta` `python` |

🚧 补测（接线后）：调色板拖入五类节点；新建节点该字段默认为 false；可保存到 `DagVersion.definition`。

---

### UC-04 角色枚举与本地 admin 配置 ✅ / 🚧

**今日（模型+UI 文案）**

| # | 操作 | 期望 |
|---|---|---|
| 1 | 跑 B4 常量自检 | `RoleName` 仅四值，含 `developer` 不含 `editor` |
| 2 | 打开 `/admin` 角色表 | 四行与上一致；注明角色名锁定不可增 |
| 3 | 读 `backend/.env.example` | 有 `LOCAL_ADMIN_USERNAME=admin`；**无密码字段** |
| 4 | 读 Stub | 本地 admin 来自 env，不在角色映射表 |

**🚧 接线后**

| # | 操作 | 期望 |
|---|---|---|
| 5 | 分别以 viewer/operator/developer/admin 登录 | 能力符合矩阵（见旧版大纲 §UC-04）；viewer 不可触发 Run；仅 admin 可改 `/admin` |
| 6 | 尝试经 UI 再建本地应急 admin | 失败 |

---

### UC-05 登录壳 ✅ / 🚧

| # | 操作 | 期望 |
|---|---|---|
| 1 | 打开 `/login` | 用户名、密码、主按钮「登录」 |
| 2 | 任意填写后点「登录」 | 顶部 info：登录尚未接入；主体是 LDAP，另有一个本地 admin |
| 3 | 点「返回任务列表」 | 到 `/tasks`（**现无鉴权门禁**） |
| 4 | 从头栏点「登录」 | 到 `/login` |

🚧 接线后：正确凭证进控制台；错误凭证留在登录页；登出后直打业务 API → 401；未登录访问 `/tasks` 等 → 重定向 `/login`。

---

### UC-06 触发 Run + concurrency 409 ✅

`concurrency` 是整数，≥ 1，新建任务默认 `1`。只统计 `queued` 或 `running` 的正式 Run。debug、try-run、dry-run 不占槽。前置：API 已起；`$TOKEN` 见 README Exercise 的登录（下文 UC-14～17 共用）。

| # | 操作 | 期望 |
|---|---|---|
| 1 | `POST /dags`，正文只有 `{"name":"<唯一名>"}`，不传 `concurrency` | 201。`concurrency` 为整数 `1`。`GET /dags` 与 `GET /dags/{id}` 同为 `1` |
| 2 | `PATCH /dags/{id}` `{"concurrency":0}`；再 `{"concurrency":2}` | `0` 为 422。`2` 为 200，之后 GET 为 `2` |
| 3 | 先把 `concurrency` 改回 `1`。`POST /dags/{id}/versions` 发布一版 bash（`command` 为 `true`）。`POST /dags/{id}/trigger` 正文 `{}` | 201。`status` 为 `queued`。有 Attempt |
| 4 | 该正式 Run 仍为 `queued` 或 `running` 时再 `POST /dags/{id}/trigger` | **409**。`detail.message` 为 `concurrency conflict`。`detail.holder` 含 `run_id`、`status`、`triggered_by`。审计有一条 `trigger_rejected`，`detail.reason` 为 `concurrency`，`detail.concurrency` 为 `1` |
| 5 | `PATCH` 成 `concurrency` `2` 后连续正式 trigger 三次 | 前两次 201，第三次 409 |
| 6 | 把 `concurrency` 设回 `1`。多出来的正式 Run 先 cancel，只留一条 `queued`。再 `POST /dags/{id}/debug`（带 definition）、`POST /dags/{id}/try-run` `{"node_id":"n"}`、`POST /dags/{id}/dry-run` `{}` | 三者都 201。再一次正式 trigger 仍 409，`holder.run_id` 是那条正式 Run，不是 debug / try-run / dry-run |
| 7 | `POST /runs/{正式 run}/cancel` 后立刻再正式 trigger | cancel 的响应里状态已是 `cancelled`。新 trigger 为 201 |

```bash
# 名称勿与已有任务重复
DAG=$(curl -s -X POST http://127.0.0.1:8765/dags \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"conc-default"}' | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')
curl -s "http://127.0.0.1:8765/dags/$DAG" -H "authorization: Bearer $TOKEN"
# "concurrency": 1

curl -s -o /dev/null -w '%{http_code}\n' -X PATCH "http://127.0.0.1:8765/dags/$DAG" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"concurrency":0}'
# 422

DEF='{"definition":{"nodes":[{"id":"n","operator":"bash","config":{"command":"true"}}],"edges":[]}}'
curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/versions" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$DEF"
curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
curl -s -o /tmp/conflict.json -w '%{http_code}\n' -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
# 409；/tmp/conflict.json 的 holder 含 run_id、status、triggered_by
```

---

### UC-07 Run / Attempt 状态机 🚧

今日：

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 中 `RunStatus` 五值 | `queued running success failed cancelled` |
| 2 | `/runs` 与 `/runs/demo` 文案 | 生命周期与上一致；说明 Attempt 与 Run 同步 |

接线后：

| # | 操作 | 期望 |
|---|---|---|
| 3 | 触发 → Worker 领取 | `queued → running` |
| 4 | 成功结束 | → `success`；Attempt 同状 |
| 5 | 失败，或按 UC-17 cancel | 失败为 `failed`。cancel 只从 `queued` 或 `running` 直接到 `cancelled` |
| 6 | 非法跳跃（如 `success → running`，或对 `queued` 调 complete success） | API 400，`detail.message` 为 `invalid transition`；Run 与 Attempt 保持原状态 |

---

### UC-08 Worker 抢单 ✅ 空环 / 🚧 真抢

| # | 操作 | 期望 |
|---|---|---|
| 1 | 只起一个 `python -m app.worker` | 循环正常，见 UC-01 |
| 2 | 再开一个终端起第二个 worker | 两个都连 DB、都打印 `no queued run to claim`；**都不改行** |
| 3 | 读 `worker.py` 模块头注释 | 写明抢单锁不是 API `concurrency` 锁：worker 不返回 409，不写 `trigger_rejected` |

🚧 接线后：投放一条 `queued` Attempt；双 worker；仅一条变为 `running`；另一进程不双执行。

---

### UC-09 五算子 + 日志路径 ✅ 常量 / 🚧 执行（本刀先 bash + sql_execute）

Cancel 的可执行步骤在 UC-17。本表只保留算子与日志。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4：`OPERATORS` | 含 `branch` |
| 2 | `/tasks/demo/design` 文案 | 五算子点名 |
| 3 | `/runs/demo` 日志项 | 展示 `logs/{dag_id}/{run_id}/{attempt_id}.log` |
| 4 | `echo $PWD` 在 backend 看 `LOG_DIR` | 默认相对 `backend/logs`（文件脚手架期可不存在） |

🚧 **本刀（bash + sql_execute）接线后**：

| # | 操作 | 期望 |
|---|---|---|
| 5 | 线性两节点均为 `bash`（如 `echo a` → `echo b`），trigger + worker | 拓扑顺序执行；两 Attempt success；Run success；两份日志落在模板路径 |
| 6 | `sql_execute` 指向测试 DataSource，合法 SQL | Attempt/Run success；日志无明文密码 |
| 7 | `sql_execute` 故意错误 SQL 或坏连接 | Attempt/Run failed；日志与 API 响应无明文 secret |
| 8 | 上游 bash 失败（exit 1）+ 下游 bash | 下游不跑成 success；Run failed |
| 9 | `ssh` / `python` / `timedelta` | 本表不测成功路径。仓内已会执行，不是「显式失败」 |
| 10 | 长跑 `bash` 或 `sql_execute` 中 cancel | 见 UC-17。该请求内已是 `cancelled`；worker 侧 best-effort 停进程组或打断 SQL |
| 11 | `GET` DataSource/Connection 列表或详情 | **无**密码明文、无解密 secret 字段给前端 |
| 12 | Clear 后重跑 | 旧 Attempt 只读不变；新 Attempt 再执行并写新日志 |

声明外：LDAP；本表不把 `ssh`/`python`/`timedelta` 的成功路径当必测。Cancel 的进程组与 SQL 打断见 UC-17。

---

### UC-10 pass_output_to_downstream ✅

上游成功且开关为 true 时，打印 `XCOM {"键": "值"}`（值为字符串、布尔或数字），写入该 run 的 `attempt_xcom`。直接下游在 `command`、`code` 或 `sql` 里写 `{{ xcom.<节点id>.<键> }}`。普通 stdout 不进入 env 或 stdin。缺键、非直接上游、非法 JSON、超长或超过 32 个键时，该 attempt 失败，日志写明原因。清 run 未重跑的节点保留自己的 XCom 行，只重跑下游时仍可读取；被重跑的节点会先删除旧行，新发布覆盖旧值。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 断言 | `DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False` |
| 2 | 设计器节点开关说明 | 写明默认关闭，以及打开后按上面的键值方式传递 |
| 3 | 两节点边；上游打印 `XCOM {"token":"..."}`；下游 `echo {{ xcom.up.token }}`；开关 false | 下游日志没有该值，并有 `xcom missing: up.token` |
| 4 | 同上，上游开关 true | 下游读到该键；上游日志有 `xcom pushed token`（这一行只有键名） |
| 5 | 上游 `echo` 普通文本，开关 true，下游 `cat` 或 `env` | 下游日志没有那段文本 |
| 6 | 两节点 A → B；A 成功并发布 XCom；Clear 只选 B 重跑 | 只新增 B 的 attempt，A 不重跑；B 日志仍读到 A 的 `{{ xcom.A.token }}` |
| 7 | 再 Clear A 并级联下游，A 第二次发布不同的键集合 | A 的新值覆盖旧值，旧键读不到；下游读到新值 |
| 8 | 跑完第 4 步后删除 A 的 attempt log 檔，再开 run 详情的 XCom 面板 | 仍读到 A 的值：面板读 `attempt_xcom`，不解析日志 |
| 9 | 同一节点 Clear 重跑后，面板按 attempt 分开列 | 旧 attempt 值为空 `{}`，新 attempt 读到新值；JSON 类型保持（`true` 是布尔、`120` 是数字） |
| 10 | 打开一个从未跑过、或早于 `attempt_xcom` 表就存在的 run 的 XCom 面板 | `{"status": "ok", "values": {}}`，无报错 |

---

### UC-11 Clear ✅ 文案壳 / 🚧 行为

**拍板规则**：`running` **或** `queued` → 拒绝 Clear；其余状态可清；弹窗默认勾选「级联下游」但可取消；确认输入必须等于 `CLEAR_CONFIRM_TEXT`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 | `CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."` |
| 2 | 打开 `/runs/demo` | 见 Clear 相关提示与禁用按钮（脚手架文案可能仍只写 running——记为文案债，实现须拒 queued） |
| 3 | 看 Clear 按钮 | **disabled**（脚手架） |

🚧 接线后（以拍板为准，不跟旧注释「仅 running」）：

| # | 操作 | 期望 |
|---|---|---|
| 4 | 对 `running` Run 调 Clear | 拒绝 |
| 5 | 对 `queued` Run 调 Clear | **拒绝**（与拍板一致；若仓注释未改，开 issue/PR 改注释与实现） |
| 6 | 对 `success`/`failed`/`cancelled` 调 Clear，确认字**差一字** | 拒绝 |
| 7 | 确认字完全一致、级联保持默认勾选 | 本 Run + 下游清除 |
| 8 | 确认字正确、**取消**级联勾选 | 只清本 Run，下游保留 |
| 9 | 打开弹窗后点取消 | 数据仍在 |

---

### UC-12 Audit 清理（仅 admin）

业务写路径仍 append-only：普通写入不可 UPDATE/DELETE。仅 admin 可通过受控 API 按 id 删除，或按截止时间归档/清理。非 admin 无删改。审计页提供对应入口。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 非 admin 打开 `/audit` | 只读列表。无「删除」，无「清理更早记录」 |
| 2 | 非 admin `DELETE /audits/{id}`，或 `POST /audits/purge` | 403 |
| 3 | admin 打开 `/audit` | 每行有「删除」；有截止时间输入和「清理更早记录」 |
| 4 | admin `DELETE /audits/{id}`（行存在） | 204。该行从列表消失。追加一条 `audit_purged` |
| 5 | admin `POST /audits/purge`，正文 `{"before":"<iso 截止时间>"}` | 200，正文 `{"deleted":n}`。`created_at` 早于 `before` 的行被清理；不早于 `before` 的行仍在 |
| 6 | admin 删除不存在的 id | 404 |
| 7 | 未登录调用上述删除或清理 | 401 |
| 8 | 普通 SQL `UPDATE audits` / `DELETE FROM audits`，或 ORM 更新/删除 | 仍拒绝（SQLite 触发器或 `AuditAppendOnlyError`）。`audit_purge_guard.flag` 在语句结束后为 0 |
| 9 | 读 `backend/app/models/audit.py` 注释 | 业务写入禁止 UPDATE/DELETE；管理员清理走 `app.services.audit_purge` |

---

### UC-13 Admin ✅ 壳 / 🚧 鉴权

| # | 操作 | 期望 |
|---|---|---|
| 1 | `/admin` | 四角色表 + 本地 admin 说明 + HealthProbe |
| 2 | 侧栏「管理」可进（现无角色门禁） | 页可打开 |

🚧：非 admin → 前端隐藏入口且 API 403；admin / 本地 `LOCAL_ADMIN_USERNAME` 可进；不可 UI 创建第二个本地应急账号。

---

### UC-14 未发布文案与 dry-run ✅

正式 trigger 不能跑未发布的任务或版本。debug 与 dry-run 可以，并且不发布那份 definition。dry-run 只检查图、配置和连接，不执行算子。前置同 UC-06 的 `$TOKEN`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 新建任务，不发布版本。`POST /dags/{id}/trigger` 正文 `{}` | 400。`detail` 恰好 `This task is unpublished. You can only edit, debug, and dry-run it.` |
| 2 | `POST /dags/{id}/debug`，definition 里 bash 会写一个标记文件 | 201。`debug` 为 true，`dry_run` 为 false。`GET /dags/{id}/versions` 不含该 `dag_version_id`（未发布快照）。`GET /dags/{id}/debug-runs` 含该 run；`GET /runs` 不含 |
| 3 | 另建任务。`POST /dags/{id}/dry-run`，definition 里 bash 会写 `/tmp/dry-marker` | 201。`dry_run` 为 true，`debug` 为 true。`GET /dags/{id}/dry-runs` 含该 id；`GET /runs`、`GET /dags/{id}/runs`、`GET /dags/{id}/debug-runs` 都不含 |
| 4 | 先 cancel 掉其它 `queued` Run（含步骤 2 的 debug）。队列里只留这一条 dry-run，再在 `backend/` 跑 `python -m app.worker --once` | Run 为 `success`。日志含 `dry-run: bash checked; not executed`。`/tmp/dry-marker` 不存在。日志无明文密码 |
| 5 | `POST /dags/{id}/trigger`，`dag_version_id` 用上一步未发布快照 | 400。`detail` 恰好 `This version is not published and cannot be run formally. You can debug or dry-run it.` |
| 6 | `POST /dags/{id}/dry-run`，definition 只有 start、没有算子 | 400。`detail` 为 `empty graph`。`GET /dags/{id}/dry-runs` 不新增行 |
| 7 | 打开 `/tasks`，看未发布任务；再打开该任务设计页 | 行上有英文 Tag `Unpublished`。Run 按钮禁用，悬停为 `Not published yet. You can only edit, debug, and dry-run it.`。设计页副标题为 `No version has been published yet. You can debug or dry-run the current canvas.` 说明里写明 dry-run 只检查图、配置和连接，不执行算子 |

```bash
DAG=$(curl -s -X POST http://127.0.0.1:8765/dags \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"unpub-copy"}' | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')
curl -s -o /tmp/unpub.json -w '%{http_code}\n' -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
# 400；detail 为 This task is unpublished. You can only edit, debug, and dry-run it.

DRY=$(curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/dry-run" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"definition":{"nodes":[{"id":"n","operator":"bash","config":{"command":"echo hi > /tmp/dry-marker"}}],"edges":[]}}')
# dry_run true，debug true。然后在 backend/：python -m app.worker --once
# 日志含 dry-run: bash checked; not executed；/tmp/dry-marker 不存在
```

---

### UC-15 归档最新版本 ✅

`POST /dags/{id}/versions/{version_id}/archive` 归档已发布版本，行还在。`GET /dags/{id}/versions` 包含已归档行。最新已发布且未归档的版本返回 400。再归档同一个旧 id 仍是 archived。没有 unarchive。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 只发布 v1。`POST .../versions/{v1}/archive` | 400。`detail` 恰好 `The latest version cannot be archived.`。`GET /dags/{id}/versions` 仍只有 v1，`archived` 为 false |
| 2 | 再发布 v2、v3。归档 v3 | 同样 400。三版都还在列表里 |
| 3 | 归档 v1，再归档 v2 | 都 200，响应 `archived` 为 true。再归档 v3 仍 400。`GET .../versions` 仍含 v1、v2、v3，其中 v1 与 v2 的 `archived` 为 true，v3 为 false |
| 4 | 对已归档的 v1 再 `POST .../archive` | 200，仍是 archived。`POST .../versions/{v1}/unarchive` 为 404。没有 unarchive |
| 5 | `POST /dags/{id}/debug` 写入未发布快照后，再归档当前最新已发布版；然后归档该快照 id | 最新已发布版仍 400，detail 仍是 latest 那句。快照为 400，detail 为 `This version is not published and cannot be run formally. You can debug or dry-run it.` |
| 6 | 打开设计页版本表 | 最新一行是英文 `Latest`，没有 Archive。更旧一行有 Archive。确认文案写明 archive cannot be undone |
| 7 | 归档旧版后看设计页版本表、Debug target，以及任务页 Run 的版本菜单 | 已归档行仍在，灰色并标 `Archived`，没有 Archive，也不能选作 debug、dry-run、try 或正式 Run。该版本已有的 Run 仍能打开 |

```bash
# $DAG 已有唯一任务名。依次发布 v1、v2 后：
curl -s -o /tmp/archive-latest.json -w '%{http_code}\n' \
  -X POST "http://127.0.0.1:8765/dags/$DAG/versions/$LATEST/archive" \
  -H "authorization: Bearer $TOKEN"
# 只有一版，或 $LATEST 是当前最大已发布版本号时：400
# The latest version cannot be archived.
```

---

### UC-16 删除连接的引用扫描 ✅

`DELETE /data-sources/{id}` 与 `DELETE /hosts/{id}`。非归档版本里，任意算子配置上的 `data_source` 或 `host` 键（含嵌套）都算引用。`command`、`code`、`sql`、`cwd`、`env`、`seconds` 里仅仅出现同名字符串不算。纯数字字符串先按 id 解析，对上了就不再按名字。未发布的 debug 快照没有归档，仍阻止删除。已归档版本不阻止。409 的 `detail.tasks` 是任务 `id` 与 `name`。响应里没有密码或私钥。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 建数据源和主机。任务只发布 bash `true`（config 里没有这两个键）。`DELETE` 两者 | 204，正文为空。列表里没有它们。再删为 404 |
| 2 | 发布：`sql_execute` 的 `data_source` 用名字；`python` 的 `data_source` 用名字；`ssh` 的 `data_source` 用 id 字符串。`DELETE` 该数据源 | 409。`detail.message` 为 `connection is referenced by tasks`。`detail.tasks` 含这些任务的 `id` 与 `name`。行还在 |
| 3 | 发布：bash 的 `host`、timedelta 的嵌套 `options.host`、`sql_execute` 的 `host`。`DELETE` 该主机 | 409，`tasks` 列出这些任务 |
| 4 | 另建数据源。唯一引用是 bash 的 `command` / `cwd` / `env` 里出现它的名字，没有 `data_source` 键 | `DELETE` 为 204 |
| 5 | 不发布，只 `POST /dags/{id}/debug`，definition 里 `host` 指向该主机 | `DELETE` 主机仍 409 |
| 6 | 先发布一版 python，`data_source` 指向它；再发布一版 bash，不引用。归档旧版后再 `DELETE` | 归档前 409。归档后 204 |
| 7 | 连接页删除仍被引用的行 | 英文：`Still referenced by tasks, so it cannot be deleted:` 后接 `name (id)` |

```bash
SRC=$(curl -s -X POST http://127.0.0.1:8765/data-sources \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"warehouse","jdbc_url":"jdbc:sqlite::memory:","password":"s3cret-db-pass"}' \
  | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')
# 有版本的 config.data_source 为 "warehouse" 时：
curl -s -o /tmp/ref.json -w '%{http_code}\n' -X DELETE "http://127.0.0.1:8765/data-sources/$SRC" \
  -H "authorization: Bearer $TOKEN"
# 409；detail.tasks 为 [{"id":...,"name":...}]；正文无 s3cret-db-pass
```

---

### UC-17 Cancel：直接进入 cancelled ✅

只允许从 `queued` 或 `running` cancel。这一次 `POST /runs/{id}/cancel` 把 Run 和可写 Attempt 写成终态 `cancelled`。没有 `cancelling`、`cancel_requested`、`try_cancel`、`cancel_failed`。worker 里的 `CancelWatch` 看到 run 不再是 `running` 之后 best-effort 停掉正在做的算子：bash / python / ssh / timedelta 对进程组发 SIGTERM；`sql_execute` 对 sqlite 连接 `interrupt()`。运行详情只在这两个状态显示 Cancel，按钮转圈只表示这次请求还没返回。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 跑 B4 的 `RunStatus` | 只有 `queued` `running` `success` `failed` `cancelled` |
| 2 | 正式 Run 仍是 `queued` 时 `POST /runs/{id}/cancel` | 200。响应里 `status` 与 Attempt 已是 `cancelled`。同任务再 trigger 为 201 |
| 3 | 对 `success` 或 `failed` 再 cancel | 400。`detail.message` 为 `invalid transition`，`current` 是原状态，`target` 为 `cancelled`。GET 状态不变 |
| 4 | 发布 bash：`sleep 30; echo ran > /tmp/cancel-marker`。另开 `python -m app.worker`。Attempt 变为 `running` 后立刻 cancel | 该 HTTP 响应已是 `cancelled`。worker 回到空闲。日志含 `process group killed`。`/tmp/cancel-marker` 不存在 |
| 5 | 建 `jdbc:sqlite` 数据源。`sql_execute` 跑一条很长的递归查询，`timeout_seconds` 设 30。`running` 后 cancel | 响应已是 `cancelled`。日志含 `cancelled: sql interrupted` |
| 6 | 打开 `/runs/{id}` | 仅 `queued` 或 `running` 有 Cancel。确认文案为英文：`The run becomes cancelled immediately. Queued work is released. Work already running stops on a best-effort basis.` |

```bash
# $RUN 为仍 queued 的正式 run
curl -s -X POST "http://127.0.0.1:8765/runs/$RUN/cancel" \
  -H "authorization: Bearer $TOKEN"
# "status": "cancelled"，attempts 里也是 cancelled
```

---

### UC-18 XCom / attempt log 保留清理 ✅

范围只有 `attempt_xcom` 行与 attempt log 檔，只清已完结 run（`success` / `failed` / `cancelled`）；`queued` / `running` 一律不碰。`ATTEMPT_XCOM_RETENTION_DAYS` 与 `ATTEMPT_LOG_RETENTION_DAYS` 默认 30，`0` = 永久保留。worker 启动清一次、之后至多每小时一次；`python -m app.worker --sweep-retention` 单跑一次。行删除按约 500 一批；删过行或 log 檔才写一条 `retention_sweep`（记两个 cutoff 与数量），只清空资料夹不写。空资料夹只在 log root 之下清，且只清已完结 run 所属嘅：`queued` / `running` run 嘅空目录（run 目录本身与其下）保留，run id 解析唔到或 DB 冇记录嘅目录保留，dag 层目录与 root 本身保留。run / attempt 历史与审计不在清理范围。

已知取舍：XCom 过期后，旧 run 再 Clear 下游会 `xcom missing`；log 过期后，UI 仍列出 attempt 但旧 log 打开为空。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 设 `ATTEMPT_XCOM_RETENTION_DAYS=30`。造一个完结 run，XCom 行与 log 檔都改为 40 天前；再造一个刚完结的 run | sweep 后旧 run 的行与檔被删，新 run 的保留；审计一条 `retention_sweep`，detail 记 cutoff 与数量 |
| 2 | 同样过期数据，但 run 是 `queued` 或 `running` | 行与檔原样保留，无审计 |
| 3 | 两项都设 `0`，数据再旧 | 完全不清，无审计 |
| 4 | 第 1 步之后再跑一次 sweep | 行数 0、檔数 0，审计不新增 |
| 5 | `python -m app.worker --sweep-retention` | 跑一次 sweep 后退出，效果同上 |
| 6 | 完结 run 的 run 目录清空后 sweep | 该 run 目录被删；dag 层目录保留，root 保留 |
| 7 | `queued` / `running` run 手动建一个空 run 目录，再 sweep | 目录原样保留 |
| 8 | log root 下放非 run 目录（run id 非整数、或 DB 无此 run），root 外也放一个 | DB 无记录/解析唔到嘅目录保留，root 外不动，root 保留 |
| 9 | 旧行清掉后开该 run 的 XCom 面板，或 Clear 只选下游 | 面板值空 `{}`；Clear 报 `xcom missing: <节点>.<键>`（预期取舍） |

```bash
cd backend
ATTEMPT_XCOM_RETENTION_DAYS=30 ATTEMPT_LOG_RETENTION_DAYS=30 \
  python -m app.worker --sweep-retention
```

---

## D. 今日最短通过包（约 15 分钟）

1. A1 → A2 → A3  
2. B4 常量自检  
3. UC-01、UC-02 全表、UC-03、UC-05.1–4、UC-04.1–4、UC-11.1–3、UC-12、UC-13.1  
4. 结果记录：日期 / 机器 / 是否全绿 / 失败项编号  
5. 记下脚手架 Clear 文案是否仍只提 running（文案债，不挡今日冒烟）
6. 已落地 API：UC-06、UC-14、UC-15、UC-16、UC-17（需 `$TOKEN`）

业务 PR 落地后按各 UC 的 🚧 行接着勾；Clear 实现必须拒 `queued`。

---

## E. 已拍板口径（相对脚手架注释）

| 点 | 用例口径（Lucas 拍板） | 仓现状注意 |
|---|---|---|
| 角色 | `viewer` / `operator` / `developer` / `admin` + 本地应急 admin | 已与仓一致 |
| Clear 可清条件 | **非** `running` **且非** `queued` | 注释/UI 若仍写「仅 running 拒绝」→ 码仔需改成也拒 `queued` |
| Clear 级联 | 弹窗**默认级联下游，可选关闭** | 实现时默认勾选、可取消 |
| Clear 确认文案 | `I understand there is no automatic rollback, and I confirm.` | 常量 `CLEAR_CONFIRM_TEXT` 已对齐 |
| 设计路由 | `/tasks/[id]/design` | 已与仓一致 |
| concurrency | 整数，默认 `1`。正式 Run 占槽；debug / try-run / dry-run 不占。满则 409 + holder | 见 UC-06 |
| 未发布 / dry-run | 正式 trigger 400，文案允许 edit、debug、dry-run。dry-run 不执行算子，不进正式历史 | 见 UC-14 |
| 归档 | 最新已发布版本 400，`The latest version cannot be archived.` 没有 unarchive | 见 UC-15 |
| 删除连接 | 任意 `data_source` / `host` 键（含嵌套、任意算子）。未发布 debug 快照仍阻止；已归档版本不阻止 | 见 UC-16 |
| Cancel | 仅 `queued`\|`running`，该请求直接 `cancelled`。`CancelWatch` best-effort 停进程组或打断 SQL | 见 UC-17 |
| API | 上列路径已落地；`/health` 仍公开 | 登录后带 Bearer。见 README Exercise |
| 审计 | 业务写入仍 append-only，普通写入不可 UPDATE/DELETE。仅 admin 可 `DELETE /audits/{id}` 或 `POST /audits/purge` 按截止时间归档/清理 | 非 admin 403。审计页有对应入口。见 UC-12 |
| List pages | `GET /runs`, `GET /audits`, `GET /dags/{id}/runs`, `GET /dags/{id}/debug-runs`, and `GET /dags/{id}/dry-runs` take `limit` (default 50, max 200) and `offset` (default 0). The body is `items`, `total`, `limit`, `offset`, `has_more`. Runs and audits are newest id first. | Runs, Audit, and task history show next/prev. `GET /dags` stays a full list. |

*测仔 · 可执行步骤版 · 对齐 README 与前端壳文案*
