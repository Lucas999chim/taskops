# task-orchestrator — 可执行验收步骤（脚手架）

仓：https://cursor.com/codebase/lucas-chim/task-orchestrator · `main` · PRIVATE  
口径（Lucas 已拍板）：角色名 `developer`；Clear **仅**在非 `running`/`queued` 时可清；弹窗**默认级联下游但可选**；确认文案「我知晓无自动回滚，确认」。仓内若仍写「仅 running 拒绝」属待改注释/实现，用例以本拍板为准。  
标记：`✅ 今日可跑`｜`🚧 业务接线后接着跑（步骤已写好）`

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
| A2.1 | 启动 worker | 日志含 `worker empty loop starting (poll=5.0s, retry=5.0s)`（间隔以 env 为准） |
| A2.2 | 等一轮 | 出现 `connected; claim placeholder skipped` |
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
assert CLEAR_CONFIRM_TEXT == "我知晓无自动回滚，确认"
assert OPERATORS == ("sql_execute", "ssh", "bash", "timedelta", "python")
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
| 2 | 按 A2 起 Worker | 出现 `claim placeholder skipped` |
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

### UC-06 触发 Run + concurrency 409 🚧

今日可做的准备：

| # | 操作 | 期望 |
|---|---|---|
| 1 | 读 `backend/app/models/dag.py` 注释 / `Dag.concurrency` 默认 | 默认 `1`；正式 Run 达到 N 时冲突 409 |
| 2 | 读 `run.py` 注释 | 409 带 occupancy：`run_id` / `status` / `triggered_by` |

接线后执行：

| # | 操作 | 期望 |
|---|---|---|
| 3 | 建 `concurrency=1` 的任务，operator+ 触发 Run | 201/200；Run=`queued`；有 Attempt |
| 4 | 在仍为 `queued` 或 `running` 的正式 Run 已达 N 时再触发 | **HTTP 409** + occupancy |
| 5 | `concurrency=2` 时允许两条正式 Run，第三条 409 | debug / try-run / dry-run 不计入 |

命令占位（路径以码仔 API 为准，记下后替换）：

```bash
# 示例，待 OpenAPI 落地后改
# curl -si -X POST http://127.0.0.1:8765/api/.../runs -H 'Authorization: ...'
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
| 5 | 失败 / 取消 | → `failed` / `cancelled` |
| 6 | 非法跳跃（如 `success → running`） | API 拒绝 |

---

### UC-08 Worker 抢单 ✅ 空环 / 🚧 真抢

| # | 操作 | 期望 |
|---|---|---|
| 1 | 只起一个 `python -m app.worker` | 循环正常，见 UC-01 |
| 2 | 再开一个终端起第二个 worker | 两个都连 DB、都打印 placeholder skipped；**都不改行** |
| 3 | 读 `worker.py` 模块头注释 | 写明 concurrency 锁与抢单锁分离 / 状态机 / 日志路径约束 |

🚧 接线后：投放一条 `queued` Attempt；双 worker；仅一条变为 `running`；另一进程不双执行。

---

### UC-09 五算子 + 日志路径 ✅ 常量 / 🚧 执行（本刀先 bash + sql_execute）

详细对照与测例要点见同目录 [`UC09-算子执行-验收对照.md`](./UC09-算子执行-验收对照.md)。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4：`OPERATORS` | 五元组齐全 |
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
| 9 | 节点为 `ssh`/`python`/`timedelta` | 显式失败（本刀不做真执行） |
| 10 | 长跑 `bash`（`sleep 60`）中 cancel | best-effort 杀掉；该请求内 Run/Attempt 直接变为 `cancelled`，没有中间态 |
| 11 | `GET` DataSource/Connection 列表或详情 | **无**密码明文、无解密 secret 字段给前端 |
| 12 | Clear 后重跑 | 旧 Attempt 只读不变；新 Attempt 再执行并写新日志 |

声明外：LDAP；`ssh`/`python`/`timedelta` 真执行。

Cancel is allowed only from `queued` or `running`. That request sets the run and its writable attempts to terminal `cancelled`. `cancelling`, `cancel_requested`, `try_cancel`, and `cancel_failed` are not statuses and are not deferred work. The run-detail Cancel control is shown only for those two statuses; its spinner tracks the in-flight request.

---

### UC-10 pass_output_to_downstream ✅

值只在这一次 run 里。上游成功且开关为 true 时，打印 `XCOM {"键": "值"}`（值为字符串、布尔或数字）。直接下游在 `command`、`code` 或 `sql` 里写 `{{ xcom.<节点id>.<键> }}`。普通 stdout 不进入 env 或 stdin。缺键、非直接上游、非法 JSON、超长或超过 32 个键时，该 attempt 失败，日志写明原因。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 断言 | `DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False` |
| 2 | 设计器节点开关说明 | 写明默认关闭，以及打开后按上面的键值方式传递 |
| 3 | 两节点边；上游打印 `XCOM {"token":"..."}`；下游 `echo {{ xcom.up.token }}`；开关 false | 下游日志没有该值，并有 `xcom missing: up.token` |
| 4 | 同上，上游开关 true | 下游读到该键；上游日志有 `xcom pushed token`（这一行只有键名） |
| 5 | 上游 `echo` 普通文本，开关 true，下游 `cat` 或 `env` | 下游日志没有那段文本 |

---

### UC-11 Clear ✅ 文案壳 / 🚧 行为

**拍板规则**：`running` **或** `queued` → 拒绝 Clear；其余状态可清；弹窗默认勾选「级联下游」但可取消；确认输入必须等于 `CLEAR_CONFIRM_TEXT`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 | `CLEAR_CONFIRM_TEXT == "我知晓无自动回滚，确认"` |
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

## D. 今日最短通过包（约 15 分钟）

1. A1 → A2 → A3  
2. B4 常量自检  
3. UC-01、UC-02 全表、UC-03、UC-05.1–4、UC-04.1–4、UC-11.1–3、UC-12、UC-13.1  
4. 结果记录：日期 / 机器 / 是否全绿 / 失败项编号  
5. 记下脚手架 Clear 文案是否仍只提 running（文案债，不挡今日冒烟）

业务 PR 落地后按各 UC 的 🚧 行接着勾；Clear 实现必须拒 `queued`。

---

## E. 已拍板口径（相对脚手架注释）

| 点 | 用例口径（Lucas 拍板） | 仓现状注意 |
|---|---|---|
| 角色 | `viewer` / `operator` / `developer` / `admin` + 本地应急 admin | 已与仓一致 |
| Clear 可清条件 | **非** `running` **且非** `queued` | 注释/UI 若仍写「仅 running 拒绝」→ 码仔需改成也拒 `queued` |
| Clear 级联 | 弹窗**默认级联下游，可选关闭** | 实现时默认勾选、可取消 |
| Clear 确认文案 | `我知晓无自动回滚，确认` | 常量 `CLEAR_CONFIRM_TEXT` 已对齐 |
| 设计路由 | `/tasks/[id]/design` | 已与仓一致 |
| API | 仅 `/health`；其余 🚧 | — |
| 审计 | 业务写入仍 append-only，普通写入不可 UPDATE/DELETE。仅 admin 可 `DELETE /audits/{id}` 或 `POST /audits/purge` 按截止时间归档/清理 | 非 admin 403。审计页有对应入口。见 UC-12 |

*测仔 · 可执行步骤版 · 对齐 README 与前端壳文案*
