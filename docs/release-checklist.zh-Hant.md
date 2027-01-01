# TaskOps — 發佈前檢查清單

[English](release-checklist.md) | **繁體中文**

倉：https://github.com/Lucas999chim/taskops · `main` · public
狀態：現行平台的發佈驗證清單，已按 `main@19cba2bf`（2027-01-01）對齊。以下每一步均可直接對 A 節已啟動的 stack 執行。
口徑（Lucas 已拍板）：角色為四個系統角色 `Viewer`、`Runner`、`Operator`、`Editor` 加本地應急 admin；Clear **僅**在非 `running`/`queued` 時可清；彈窗**默認級聯下游但可選**；確認文案「I understand there is no automatic rollback, and I confirm.」。
API 與介面文案為英文；指令假設 A 節的 stack 已啟動，`$TOKEN` 為 Global Admin 登入取得的 bearer token（見 README Exercise）。

---

## A. 啟動服務（所有 UC 共用）

### A1. API

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env    # 可選
uvicorn app.main:app --host 0.0.0.0 --port 8765
```

另開一個終端機：

```bash
curl -s http://127.0.0.1:8765/health
```

| 步驟 | 操作 | 期望 |
|---|---|---|
| A1.1 | 執行上列安裝與啓動 | 進程不退出 |
| A1.2 | 以 curl 呼叫 `http://127.0.0.1:8765/health` | 正文恰好 `{"status":"ok"}` |
| A1.3 | 檢查 PostgreSQL 連線與 `backend/data/` | 所設定的 PostgreSQL 16 資料庫可回應簡單查詢；`credential.key` 存在，或 `backend/data/` 可寫入 |

### A2. Worker

```bash
cd backend
source .venv/bin/activate
python -m app.worker
```

| 步驟 | 操作 | 期望 |
|---|---|---|
| A2.1 | 啓動 worker | 日誌含 `worker starting (poll=2.0s, retry=5.0s, node slots=4)`（間隔與 slots 以 env 爲準） |
| A2.2 | 等一輪（隊列爲空） | 出現 `no queued run to claim` |
| A2.3 | Ctrl+C | `worker stopped`，乾淨退出 |

### A3. 前端

```bash
cd frontend
npm install
cp .env.example .env.local
npm run dev
```

| 步驟 | 操作 | 期望 |
|---|---|---|
| A3.1 | 打開 http://127.0.0.1:43123/ | 重定向到 `/tasks` |
| A3.2 | 看 `.env.local` | `API_BASE_URL=http://127.0.0.1:8765` 與 `SESSION_ABSOLUTE_TTL_HOURS=12` |

---

## B. 倉庫結構與共用自檢

| # | 操作 | 期望 |
|---|---|---|
| B1 | 確認目錄 | 根下有 `backend/` `frontend/` `docs/` `.github/workflows/ci.yml` `docker-compose.yml` `docker-compose.live-sql.yml` `README.md` |
| B2 | `ls backend/app/models/` | 含 `dag.py` `dag_version.py` `run.py` `attempt.py` `variable.py` `access.py` `audit.py` `data_source.py` `host.py` `http_connection.py` `smtp_connection.py` `user_identity.py` |
| B3 | `ls "frontend/app/(console)/"` 與 `ls frontend/app/` | Console 路由含 `page.tsx` `tasks` `runs` `connections` `variables` `operator-guide` `audit` `admin`；`frontend/app/` 另有 `login` 與 `api-docs` |
| B4 | 常量自檢（在 `backend/` + venv） | 見下命令 |

```bash
cd backend && source .venv/bin/activate
python - <<'PY'
from app.models import (
    CLEAR_CONFIRM_TEXT, OPERATORS, DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM,
    LOG_PATH_TEMPLATE, RunStatus,
)
from app.services.access import ATOMIC_PERMISSIONS, SYSTEM_ROLES
from app.config import get_settings
s = get_settings()
assert CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."
assert OPERATORS == (
    "sql_execute", "sql_check", "sql_branch", "ssh", "bash", "timedelta",
    "python", "python_branch", "python_sensor", "branch", "short_circuit",
    "empty", "sql_export", "file_import", "file_compress", "http",
    "http_sensor", "sftp", "sftp_sensor", "sql_sensor",
    "external_task_sensor", "send_email", "trigger_task",
)
assert len(OPERATORS) == 23
assert DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False
assert LOG_PATH_TEMPLATE == "logs/{dag_id}/{run_id}/{attempt_id}.log"
assert ATOMIC_PERMISSIONS == (
    "task.view", "task.view_dag", "task.view_node_runs", "task.download_artifacts",
    "task.view_xcom", "task.view_logs", "task.trigger", "task.select_version",
    "task.cancel", "task.clear", "task.mark_success", "task.edit", "task.publish",
    "task.delete", "task.manage_access",
)
assert len(ATOMIC_PERMISSIONS) == 15
assert "task.view_dag" in ATOMIC_PERMISSIONS
assert "task.view_node_runs" in ATOMIC_PERMISSIONS
assert SYSTEM_ROLES == {
    "Viewer": frozenset({"task.view", "task.download_artifacts"}),
    "Runner": frozenset({"task.view", "task.download_artifacts", "task.trigger"}),
    "Operator": frozenset({
        "task.view", "task.view_dag", "task.view_node_runs", "task.download_artifacts",
        "task.view_xcom", "task.view_logs", "task.trigger", "task.cancel",
        "task.clear", "task.mark_success",
    }),
    "Editor": frozenset({
        "task.view", "task.view_dag", "task.view_node_runs", "task.download_artifacts",
        "task.view_xcom", "task.view_logs", "task.trigger", "task.select_version",
        "task.cancel", "task.clear", "task.mark_success", "task.edit", "task.publish",
    }),
}
assert len(SYSTEM_ROLES) == 4
assert {r.value for r in RunStatus} == {"queued", "running", "success", "failed", "cancelled"}
assert s.local_admin_username == "admin"
assert s.api_port == 8765
print("OK", CLEAR_CONFIRM_TEXT, len(OPERATORS), len(ATOMIC_PERMISSIONS), len(SYSTEM_ROLES), s.local_admin_username)
PY
```

期望：輸出 `OK I understand there is no automatic rollback, and I confirm. 23 15 4 admin`，無 AssertionError。

---

## C. UC-01～34 可執行步驟

### UC-01 三件套啟動服務與健康檢查

前置：無。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 按 A1 起 API | `/health` = `{"status":"ok"}` |
| 2 | 按 A2 起 Worker | 閒置時日誌出現 `no queued run to claim` |
| 3 | 按 A3 啟動前端 | `/login` 可開啟；登入後進入 `/` Dashboard |
| 4 | 登入後開啟 `/admin`，切換到 `System Health` 分頁 | 頁內 API 健康探測成功並顯示 `/health` 回應 |
| 5 | 停掉 API 後刷新探活（可選） | 探活變為失敗提示；重起 API 可恢復 |

通過標準：1–4 全過；5 可選。

---

### UC-02 路由殼全可達

前置：A1–A3 的 stack 已啟動。

| # | 打開 URL | 期望 |
|---|---|---|
| 1 | 未登入打開 `/login` | 用戶名/密碼登入表單；錯誤憑證留在頁內；本地 admin 可登入 |
| 2 | 登入後 `/`（Dashboard）；未登入開啟任何受保護 URL | 登入後 Dashboard 載入；未登入受保護 URL 重定向 `/login` |
| 3 | `/tasks` 與 `/tasks/{id}` | 任務工作區列出可見任務；可新建及打開任務；`/tasks/{id}/design` 打開獨立設計器 |
| 4 | `/runs` 與 `/runs/{id}` | 運行列表與詳情載入，顯示 attempts、日誌與操作按鈕 |
| 5 | `/connections` | 分頁：Data sources、Hosts、HTTP connections、SMTP connections |
| 6 | `/variables` | 有 variable 讀取權限的用戶可載入頁面；無權限時側欄不顯示入口 |
| 7 | `/operator-guide` | 應用內指南打開，覆蓋全部內建算子加 `start` |
| 8 | `/api-docs`（未登入亦可） | Scalar API Reference 渲染公開 Integration 子集；Global Admin 可切換 Full API |
| 9 | `/audit` | Admin 會被重新導向 Admin → Audit Log，並可見 Delete / Purge earlier records；Audit Log 預設為 Last 7 days，沒有 All 選項，且上限為 90 日；非 admin 看不到刪除或清理入口（見 UC-12） |
| 10 | `/admin` | Global Admin 見單一統一的單層分頁佈局：Users、Teams、Roles、Folders、Appearance、API Clients、API Docs、Plugins、Audit Log、System Health；`+ Add user` 開啟單一對話框並提供 LDAP / Local 切換；非 admin 導覽隱藏 Admin，直接呼叫 admin API 回 403 |
| 11 | 依次點側欄項目 | URL 與高亮一致（`AppShell.tsx`）；頁頭有 Operator Guide 連結、環境徽章，本地密碼帳號有 `Change password` |

---

### UC-03 設計器畫布與默認傳出文案

前置：以有 task edit/publish 權限的帳號登入。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 新建任務並打開 `/tasks/{id}/design` | React Flow 畫布渲染；調色板列出 `GET /operators/catalog` 的內建算子 |
| 2 | 由調色板拖一個算子（例如 `bash`）到畫布 | 節點出現並有配置檢查器；`pass_output_to_downstream` 默認為關/false |
| 3 | 讀頁內傳出說明 | 寫明 `pass_output_to_downstream` **默認 false** |
| 4 | 儲存草稿並發佈版本 | `GET /dags/{id}/versions` 返回含已儲存 `definition` 的版本 |
| 5 | 嘗試發佈非法圖（例如有環） | 儲存/發佈被拒並顯示驗證錯誤 |

---

### UC-04 角色、本地 admin 與權限

| # | 操作 | 期望 |
|---|---|---|
| 1 | 執行 B4 常量自檢 | `ATOMIC_PERMISSIONS` 恰好 15 項且包含 `task.view_dag` 與 `task.view_node_runs`；`SYSTEM_ROLES` 恰好四個系統角色（`Viewer`、`Runner`、`Operator`、`Editor`），與角色矩陣一致 |
| 2 | 讀 `backend/.env.example` | 含 `LOCAL_ADMIN_USERNAME=admin` 與 `LOCAL_ADMIN_PASSWORD`；密碼於首次啟動 hash 成唯一本地應急 admin（`user_identities.is_global_admin = true`） |
| 3 | 以 Global Admin 開啟 `/admin` | 所有 Admin 分頁均存在；Roles 內四個系統角色（`Viewer`、`Runner`、`Operator`、`Editor`）受保護；共有 15 項原子權限（Tasks 7 / Runs 8，包含 `task.view_dag` 與 `task.view_node_runs`）；`View node runs` 於 `Operator` 與 `Editor` 預設開啟，於 `Viewer` 與 `Runner` 預設關閉；API Client 各自綁定 Role，預設為 `Runner` |
| 4 | 分別以 Viewer / Runner / Operator / Editor 登入 | 能力符合系統角色矩陣：Viewer 無法觸發 Run；Runner 可觸發但不能取消、清理或標記成功；Operator 另可檢視 DAG、日誌與 XCom；Editor 另可編輯與發佈；非 admin 無法變更 `/admin` 設定（403）；只有 Global Admin 可管理 Global variables |
| 5 | 嘗試經 UI 或 API 再建本地應急 admin | 無此入口；本地應急 admin 維持單一 |

---

### UC-05 登入、登出與 session 閘門

| # | 操作 | 期望 |
|---|---|---|
| 1 | 未登入打開 `/login` | 用戶名/密碼登入表單，主按鈕 `Login` |
| 2 | 提交錯誤憑證 | 留在 `/login` 並顯示錯誤；失敗次數計入 `LOGIN_FAILURE_LIMIT`，超限回 429 與 `Retry-After` |
| 3 | 提交正確憑證 | 登入並進入 `/` Dashboard；BFF 設 HttpOnly、SameSite=Lax 的 `session` cookie |
| 4 | 未登入訪問受保護 URL | 重定向 `/login` |
| 5 | 點登出，再用舊 bearer token 或用無 token 打業務 API | 回到 `/login`；舊 token 回 401 `session revoked`；未驗證業務 API 回 401 |
| 6 | 本地帳號：頁頭選單 → `Change password` | 見 UC-33（自助改密碼） |

---

### UC-06 觸發 Run + concurrency 409

`concurrency` 是整數，≥ 1，新建任務默認 `1`。只統計 `queued` 或 `running` 的正式 Run。debug、try-run、dry-run 不佔槽。前置：API 已起；`$TOKEN` 見 README Exercise 的登錄（下文 UC-14～17 共用）。

| # | 操作 | 期望 |
|---|---|---|
| 1 | `POST /dags`，正文只有 `{"name":"<唯一名>"}`，不傳 `concurrency` | 201。`concurrency` 爲整數 `1`。`GET /dags` 與 `GET /dags/{id}` 均為 `1` |
| 2 | `PATCH /dags/{id}` `{"concurrency":0}`；再 `{"concurrency":2}` | `0` 爲 422。`2` 爲 200，之後 GET 爲 `2` |
| 3 | 先把 `concurrency` 改回 `1`。`POST /dags/{id}/versions` 發佈一版 bash（`command` 爲 `true`）。`POST /dags/{id}/trigger` 正文 `{}` | 201。`status` 爲 `queued`。有 Attempt |
| 4 | 該正式 Run 仍爲 `queued` 或 `running` 時再 `POST /dags/{id}/trigger` | **409**。`detail.message` 爲 `concurrency conflict`。`detail.holder` 含 `run_id`、`status`、`triggered_by`。審計有一條 `trigger_rejected`，`detail.reason` 爲 `concurrency`，`detail.concurrency` 爲 `1` |
| 5 | `PATCH` 成 `concurrency` `2` 後連續正式 trigger 三次 | 前兩次 201，第三次 409 |
| 6 | 把 `concurrency` 設回 `1`。多出來的正式 Run 先 cancel，只留一條 `queued`。再 `POST /dags/{id}/debug`（帶 definition）、`POST /dags/{id}/try-run` `{"node_id":"n"}`、`POST /dags/{id}/dry-run` `{}` | 三者都 201。再一次正式 trigger 仍 409，`holder.run_id` 是那條正式 Run，不是 debug / try-run / dry-run |
| 7 | `POST /runs/{正式 run}/cancel` 後立刻再正式 trigger | cancel 的響應裏狀態已是 `cancelled`。新 trigger 爲 201 |

```bash
# 名稱勿與已有任務重複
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

### UC-07 Run / Attempt 狀態機

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4：`RunStatus` 五值 | `queued running success failed cancelled` |
| 2 | 觸發 bash Run 並由 worker 領取 | Run 與 Attempt 由 `queued → running`；`/runs` 與 `/runs/{id}` 顯示生命週期 |
| 3 | bash 節點成功結束 | Run 與 Attempt → `success` |
| 4 | bash 節點 exit 1，或按 UC-17 cancel | 失敗 → `failed`；cancel 只由 `queued` 或 `running` 直接到 `cancelled` |
| 5 | 執行一個首次 poke 未就緒的 sensor 節點（見 UC-09） | Run 保持 `running` 時 Attempt 變 `rescheduled`；之後被喚醒，Attempt 回到 `queued` 再 `running` |
| 6 | 對 `queued` run 呼叫 `POST /runs/{id}/complete`，正文 `{"status":"success"}` | 400，`detail.message` = `invalid transition`，附 `current` 與 `target`；Run 與 Attempt 維持原狀態 |

---

### UC-08 Worker 搶單：每條 queued run 只被認領一次

| # | 操作 | 期望 |
|---|---|---|
| 1 | 起一個 `python -m app.worker` | 日誌含 `worker starting …`；閒置時有 `no queued run to claim` |
| 2 | 另一終端起第二個 worker | 兩者都連 DB，閒置時都輸出 `no queued run to claim`；都不改 row |
| 3 | 兩個 worker 同時運行時觸發一條正式 run | 只有一個 worker 輸出 `claimed run <id>`；另一個不會認領或執行同一條 run；run 只完成一次 |
| 4 | 讀 `worker.py` 模塊頭註釋 | 寫明搶單鎖不是 API `concurrency` 鎖：worker 不回 409，亦不寫 `trigger_rejected` |
| 5 | Ctrl+C 停兩個 worker | 乾淨退出；日誌有 `worker stopped` |

---

### UC-09 內建算子套件與 attempt 日誌

前置：API、worker、前端運行中；`$TOKEN` 為 Global Admin token。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4：`OPERATORS` | 鎖定 23 個 id 的 tuple：`sql_execute` `sql_check` `sql_branch` `ssh` `bash` `timedelta` `python` `python_branch` `python_sensor` `branch` `short_circuit` `empty` `sql_export` `file_import` `file_compress` `http` `http_sensor` `sftp` `sftp_sensor` `sql_sensor` `external_task_sensor` `send_email` `trigger_task`；`start` 是控制節點，不在 `OPERATORS` 內 |
| 2 | 打開 `/operator-guide`；呼叫 `GET /operators/catalog` | 指南覆蓋全部 23 個內建算子加 `start`，有參數、例子與規則；catalog 返回算子契約 |
| 3 | 查 `LOG_DIR`（預設 `backend/logs`）與已完成 run 的日誌區 | Attempt 日誌位於 `logs/{dag_id}/{run_id}/{attempt_id}.log`（`LOG_PATH_TEMPLATE`） |
| 4 | 發佈線性兩節點 bash 圖（`echo a` → `echo b`），trigger 並由 worker 執行 | 按拓撲順序執行；兩個 Attempt 與 Run 都成功；兩份日誌位於模板路徑 |
| 5 | `sql_execute` 對測試 DataSource 用合法 SQL；再用故意錯誤 SQL 或壞連接 | 合法：成功；錯誤：失敗；日誌與 API 響應都無明文密碼 |
| 6 | 上游 bash exit 1，下游 bash | 下游不會執行成功；Run failed |
| 7 | 執行 `/operator-guide` 中其餘算子的例子（`python`、`python_branch`、`sql_check`、`sql_branch`、`branch`、`timedelta`、`http`、`sftp`、`sftp_sensor`、`send_email`、`empty`） | 每個都符合 `/operator-guide` 記載；調色板與指南不缺任何內建算子 |
| 8 | Reschedule sensors（`sql_sensor`、`external_task_sensor`、`python_sensor`、`http_sensor`）：執行一個首次 poke 未就緒、之後 poke 成功的 sensor | 未就緒的 poke 將 Attempt 泊成 `rescheduled`（釋放 lease 與 slot，Run 保持 `running`）；之後一次 poll 喚醒，下一個 poke 成功；`soft_fail` timeout 終結為 `skipped`，否則 `failed`；由 secret 推導的 wake 時間日誌顯示 `***` |
| 9 | 取消長時間執行的 `bash` 或 `sql_execute` | 見 UC-17；響應已是 `cancelled`，worker best-effort 停進程組或打斷 SQL |
| 10 | `GET` DataSource / Host / HTTP / SMTP 連接列表或詳情 | 不返回明文密碼、私鑰或 token 欄位 |
| 11 | Clear 後重新執行某節點 | 舊 Attempt 只讀不變；新 Attempt 執行並寫新日誌 |
| 12 | `http_sensor`：為測試端點儲存 HTTP connection，執行一個 `response_check_mode: "regex"`、`pattern: "READY-[0-9]+$"` 的任務；再試不支援的 `(?=READY)` pattern | 未匹配狀態、JSON、regex miss 或 request timeout 會將 Attempt 泊成 `rescheduled` 而不佔 worker 插槽；成功匹配會發佈 XCom `status_code`、`body`（最多 4096 字元）、`matched`；lookahead／backreference 會在任何請求前以線性時間 RE2 提示拒絕；RE2 `\d`／`\w` 為 ASCII 簡寫，`$` 不會匹配結尾換行前的位置 |
| 13 | `short_circuit`：發佈分別為 true 與 false 的 `xcom`、`template` 條件，另以測試 Data Source 執行 `sql` 模式 | inline `xcom`／`template` 模式無子進程、插槽、timeout 或重試；false 會成功並以 `selected_nodes = []` 略過下游，令 run 成功而不失敗，`all_done` 下游仍會執行；true 繼續；`sql` 模式註冊 Data Source 引用（刪除仍 409），falsy 首列或零列會 short-circuit；Share output 發佈 `proceed` |
| 14 | `file_import`：用完整任務 Debug 圖，由 bash／SQL Export 寫入共享 run 目錄的 CSV 或 XLSX，再以 `append` 與 `truncate_insert` 兩種 `file_import` 載入既有資料表；之後再正式執行 | Debug／try-run 預覽會在必須回滾的交易內驗證映射與資料庫約束，日誌標 `preview only` 且目標資料表不變；正式 run 以單一交易分批參數化插入，發佈 `rows_imported`、`target_table`、`source_path`；非法識別碼、缺少映射欄、超過 64 MiB 或列數超過 `max_rows` 會失敗；被引用時刪除 Data Source 仍回 409 |
| 15 | `file_compress`：用完整任務 Debug 圖，由 bash 寫檔，再將 `exports/*.csv` 壓成 ZIP／GZIP 並解壓；另加入 symlink glob 命中、Zip Slip 壓縮檔與 `overwrite: false` 衝突 | Debug 預覽在該 run 共享目錄寫入，Artifacts 可列出及下載輸出；正式 run 發佈 `output_path`、`file_count`、`size_bytes`、`files`；glob 命中 symlink 會令 attempt 失敗（不是略過）；traversal／symlink／加密／重複 archive member，以及 `overwrite: false` 下已存在目標都會被拒；單節點 Try-run 由全新空 `run_dir` 開始，上游產生的檔案要用完整任務 Debug |

---

### UC-10 pass_output_to_downstream

上游成功且開關爲 true 時，輸出 `XCOM {"鍵": "值"}`（值爲字符串、布爾或數字），寫入該 run 的 `attempt_xcom`。直接下游在 `command`、`code` 或 `sql` 裏寫 `{{ xcom.<節點id>.<鍵> }}`。普通 stdout 不進入 env 或 stdin。缺鍵、非直接上游、非法 JSON、超長或超過 32 個鍵時，該 attempt 失敗，日誌寫明原因。清 run 未重新執行的節點保留自己的 XCom 行，只重新執行下游時仍可讀取；被重新執行的節點會先刪除舊行，新發布覆蓋舊值。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 斷言 | `DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False` |
| 2 | 設計器節點開關說明 | 寫明默認關閉，以及打開後按上面的鍵值方式傳遞 |
| 3 | 兩節點邊；上游輸出 `XCOM {"token":"..."}`；下游 `echo {{ xcom.up.token }}`；開關 false | 下游日誌沒有該值，並有 `xcom missing: up.token` |
| 4 | 同上，上游開關 true | 下游讀到該鍵；上游日誌有 `xcom pushed token`（這一行只有鍵名） |
| 5 | 上游 `echo` 普通文本，開關 true，下游 `cat` 或 `env` | 下游日誌沒有那段文本 |
| 6 | 兩節點 A → B；A 成功並發布 XCom；Clear 只選 B 重新執行 | 只新增 B 的 attempt，A 不重新執行；B 日誌仍讀到 A 的 `{{ xcom.A.token }}` |
| 7 | 再 Clear A 並級聯下游，A 第二次發佈不同的鍵集合 | A 的新值覆蓋舊值，舊鍵讀不到；下游讀到新值 |
| 8 | 執行完第 4 步後刪除 A 的 attempt log 檔，再開啟 run 詳情的 XCom 面板 | 仍讀到 A 的值：面板讀 `attempt_xcom`，不解析日誌 |
| 9 | 同一節點 Clear 重新執行後，面板按 attempt 分開列 | 舊 attempt 值爲空 `{}`，新 attempt 讀到新值；JSON 類型保持（`true` 是布爾、`120` 是數字） |
| 10 | 打開一個從未執行過、或早於 `attempt_xcom` 表就存在的 run 的 XCom 面板 | `{"status": "ok", "values": {}}`，無報錯 |

---

### UC-11 Clear（級聯與確認文案）

**拍板規則**：`running` **或** `queued` → 拒絕 Clear；其餘狀態可清；彈窗默認勾選「級聯下游」但可取消；確認輸入必須等於 `CLEAR_CONFIRM_TEXT`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 | `CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."` |
| 2 | 對 `running` Run 點 Clear 或呼叫 `POST /runs/{id}/clear` | 拒絕（`clear_refused_while_queued_or_running`） |
| 3 | 對 `queued` Run 點 Clear 或呼叫 `POST /runs/{id}/clear` | **拒絕**（`clear_refused_while_queued_or_running`） |
| 4 | 對 `success`/`failed`/`cancelled` Run 輸入差一字的確認字 | 拒絕（`confirm_text_mismatch`）；確認字必須完全一致 |
| 5 | 確認字完全一致，級聯保持默認勾選 | 本 Run 及下游被清；`run_id` 不變；舊 Attempt 保留為只讀歷史；審計記 `clear` |
| 6 | 確認字完全一致，**取消**級聯勾選 | 只清本 Run，下游保留 |
| 7 | 打開彈窗後點取消 | 數據不變 |

---

### UC-12 Audit 清理（僅 admin）

業務寫路徑仍 append-only：普通寫入不可 UPDATE/DELETE。僅 admin 可通過受控 API 按 id 刪除，或按截止時間歸檔/清理。非 admin 無刪改。審計頁提供對應入口。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 非 admin 打開 `/audit` | 只讀列表。無「刪除」，無「清理更早記錄」 |
| 2 | 非 admin `DELETE /audits/{id}`，或 `POST /audits/purge` | 403 |
| 3 | admin 打開 `/audit` | 每行有「刪除」；有截止時間輸入和「清理更早記錄」 |
| 4 | admin `DELETE /audits/{id}`（行存在） | 204。該行從列表消失。追加一條 `audit_purged` |
| 5 | admin `POST /audits/purge`，正文 `{"before":"<iso 截止時間>"}` | 200，正文 `{"deleted":n}`。`created_at` 早於 `before` 的行被清理；不早於 `before` 的行仍在 |
| 6 | admin 刪除不存在的 id | 404 |
| 7 | 未登錄調用上述刪除或清理 | 401 |
| 8 | 普通 SQL `UPDATE audits` / `DELETE FROM audits`，或 ORM 更新/刪除 | 仍拒絕（PostgreSQL 觸發器或 `AuditAppendOnlyError`）。`audit_purge_guard.flag` 在語句結束後爲 0 |
| 9 | 閱讀 `backend/app/models/audit.py` 註釋 | 業務寫入禁止 UPDATE/DELETE；管理員清理走 `app.services.audit_purge` |
| 10 | 以 Global Admin 開啟 Admin → Audit Log，並在無時間界線下呼叫 `GET /audits`、以超過 90 日範圍呼叫 `GET /audits`，再以非 admin 呼叫 `GET /audits/facets` | Time range 控制項預設為 `Last 7 days`，提供 `Last 24 hours` / `Last 7 days` / `Last 30 days` / `Custom`，沒有 `All`，並阻擋超過 90 日的自訂範圍；無界線的 `GET /audits` 只回傳最近 7 日，超過 90 日或僅提供 `to` 的範圍回傳 422，`/audits/facets` 使用相同有界時間窗，非 admin 回傳 403 |

---

### UC-13 Admin 控制台

| # | 操作 | 期望 |
|---|---|---|
| 1 | Global Admin 開啟 `/admin` | Admin 為單一統一的單層分頁佈局：Users、Teams、Roles、Folders、Appearance、API Clients、API Docs、Plugins、Audit Log、System Health；`+ Add user` 開啟單一對話框並提供 LDAP / Local 切換 |
| 2 | 非 admin 開啟控制台 | 導覽隱藏 Admin 入口；非 admin 直接呼叫 `/admin/settings/*` 回 403 |
| 3 | Global Admin 修改角色／團隊／資料夾／API Docs 設定 | 儲存成功並寫入審計；Team Admin 僅可管理自己團隊的成員；Roles 顯示 `In use` 與 `View usage`，可查看綁定的任務、資料夾與 API Client 明細 |
| 4 | 嘗試再建本地應急 admin | 不可行；本地帳號維持單一 `LOCAL_ADMIN_USERNAME` 身份 |
| 5 | 預設圖示下打開 Admin → Branding；未登入請求 `GET /system/env` 與 `GET`／`HEAD /system/brand-icon` | Branding 分頁顯示 `Brand Icon`、`Default TO mark active`，`Reset to default` 停用；`/system/env` 含 `"brand_icon_version": null`；`/system/brand-icon` 回 404 |
| 6 | 在 Admin → Branding 選有效 PNG／WebP／JPEG／ICO（最多 512 KB）並按 `Upload` | `PUT /admin/settings/brand-icon` 回 200，含 `has_custom_icon: true`、12 位 hex `version`、`content_type`、`updated_at`；UI 顯示 `Custom icon active`；側欄、`/login` 與版本化 favicon 使用自訂圖示；`GET /system/env` 回相同 `brand_icon_version`；公開 `GET`／`HEAD /system/brand-icon?v=<version>` 回傳位元組，附 `X-Content-Type-Options: nosniff` 與 `Cache-Control: public, max-age=300`；審計 `brand_icon_updated` 只記 metadata |
| 7 | 試 SVG／HTML／非 raster 檔案、偽造 raster 標頭混入 markup，及超過 512 KB 檔案；再以非 admin 與未登入試上傳／重置 | 內容無效回 400；過大回 413（瀏覽器亦會阻擋）；非 admin 403、匿名 401；已儲存自訂圖示與 `brand_icon_version` 不變 |
| 8 | 按 `Reset to default`（或 `DELETE /admin/settings/brand-icon`） | 200 `{has_custom_icon: false, version: null}`；UI 回到 `Default TO mark active`；側欄、`/login` 與 favicon 還原預設 `TO` 標記；`/system/env` 回 `brand_icon_version: null`；`/system/brand-icon` GET／HEAD 回 404；追加審計 `brand_icon_reset`；再重置一次仍回 200 與預設狀態，並再追加一筆 `brand_icon_reset` 審計 |

---

### UC-14 未發佈文案與 dry-run

正式 trigger 不能執行未發佈的任務或版本。debug 與 dry-run 可以，並且不發佈那份 definition。dry-run 只檢查圖、配置和連接，不執行算子。前置條件與 UC-06 相同，使用 `$TOKEN`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 新建任務，不發佈版本。`POST /dags/{id}/trigger` 正文 `{}` | 400。`detail` 恰好 `This task is unpublished. You can only edit, debug, and dry-run it.` |
| 2 | `POST /dags/{id}/debug`，definition 裏 bash 會寫一個標記文件 | 201。`debug` 爲 true，`dry_run` 爲 false。`GET /dags/{id}/versions` 不含該 `dag_version_id`（未發佈快照）。`GET /dags/{id}/debug-runs` 含該 run；`GET /runs` 不含 |
| 3 | 另建任務。`POST /dags/{id}/dry-run`，definition 裏 bash 會寫 `/tmp/dry-marker` | 201。`dry_run` 爲 true，`debug` 爲 true。`GET /dags/{id}/dry-runs` 含該 id；`GET /runs`、`GET /dags/{id}/runs`、`GET /dags/{id}/debug-runs` 都不含 |
| 4 | 先 cancel 掉其它 `queued` Run（含步驟 2 的 debug）。隊列裏只留這一條 dry-run，再在 `backend/` 執行 `python -m app.worker --once` | Run 爲 `success`。日誌含 `dry-run: bash checked; not executed`。`/tmp/dry-marker` 不存在。日誌無明文密碼 |
| 5 | `POST /dags/{id}/trigger`，`dag_version_id` 用上一步未發佈快照 | 400。`detail` 恰好 `This version is not published and cannot be run formally. You can debug or dry-run it.` |
| 6 | `POST /dags/{id}/dry-run`，definition 只有 start、沒有算子 | 400。`detail` 爲 `empty graph`。`GET /dags/{id}/dry-runs` 不新增行 |
| 7 | 打開 `/tasks`，看未發佈任務；再打開該任務設計頁 | 行上有英文 Tag `Unpublished`。Run 按鈕禁用，懸停爲 `Not published yet. You can only edit, debug, and dry-run it.`。設計頁副標題爲 `No version has been published yet. You can debug or dry-run the current canvas.` 說明裏寫明 dry-run 只檢查圖、配置和連接，不執行算子 |

```bash
DAG=$(curl -s -X POST http://127.0.0.1:8765/dags \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"unpub-copy"}' | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')
curl -s -o /tmp/unpub.json -w '%{http_code}\n' -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
# 400；detail 爲 This task is unpublished. You can only edit, debug, and dry-run it.

DRY=$(curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/dry-run" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"definition":{"nodes":[{"id":"n","operator":"bash","config":{"command":"echo hi > /tmp/dry-marker"}}],"edges":[]}}')
# dry_run true，debug true。然後在 backend/：python -m app.worker --once
# 日誌含 dry-run: bash checked; not executed；/tmp/dry-marker 不存在
```

---

### UC-15 生效版本與歸檔保護

發佈版本默認 `set_active: true`，會將新版本設為生效版本；第一個發佈版本即使 `set_active: false` 都一定成為生效版本。`POST /dags/{id}/versions/{version_id}/activate` 可將任何已發佈、未歸檔、非空版本設為生效版本。`POST /dags/{id}/versions/{version_id}/archive` 歸檔已發佈版本，row 保留；`GET /dags/{id}/versions` 包含已歸檔 row。歸檔**生效中**版本回 400，`detail` 恰好 `The active version cannot be archived.`——要先切換生效版本。沒有 unarchive。舊資料 `active_version_id = NULL` 或失效指針會回退到最新已發佈、未歸檔、非空版本。非編輯 runner 與 service account 鎖定生效版本。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 只發佈 v1。`POST .../versions/{v1}/archive` | 400。`detail` 恰好 `The active version cannot be archived.`。`GET /dags/{id}/versions` 仍只有 v1，`archived` false |
| 2 | 用默認 `set_active: true` 發佈 v2、v3，然後歸檔 v3 | 同樣 400（v3 生效中）。三版都在列表；v3 生效 |
| 3 | 歸檔 v1，再歸檔 v2 | 都 200，`archived` true。再歸檔 v3 仍 400。`GET .../versions` 仍含 v1、v2、v3，v1 與 v2 `archived` true，v3 false |
| 4 | `POST .../versions/{v1}/activate`（已歸檔 v1），再對 v1 `POST .../archive` | 激活已歸檔 v1 回 400 `version is archived`；再歸檔已歸檔 v1 為 no-op 200，維持 archived。`POST .../versions/{v1}/unarchive` 為 404；無 unarchive |
| 5 | 以 `{"definition": ..., "set_active": false}` 發佈 v4；再 `POST .../versions/{v4}/activate` | 發佈不改生效指針（v3 仍生效）；activate 回 200，v4 生效並寫 `version_activated`；之後 v3 可歸檔 |
| 6 | `POST /dags/{id}/debug` 寫入未發佈快照；歸檔生效版本，再歸檔該快照 id | 生效版本仍 400 並用生效版本訊息；未發佈快照回 400，detail 為 `This version is not published and cannot be run formally. You can debug or dry-run it.` |
| 7 | 以 operator/viewer（無 `task.edit`/`task.publish`）或 service account，帶非生效已發佈版本的 `dag_version_id` trigger | 403 `Only admins and editors can run a non-active version.`；不帶 `dag_version_id` 就用生效版本 |
| 8 | 歸檔舊版後看設計頁版本表 | 生效 row 標示生效中；已歸檔 row 仍列出、變灰並標 `Archived`，無 Archive 操作，亦不可選作 debug、dry-run、try 或正式 Run。該版本已有 Run 仍可打開 |

```bash
# $DAG 已發佈 v1；$ACTIVE 為目前生效版本 id。
curl -s -o /tmp/archive-active.json -w '%{http_code}\n' \
  -X POST "http://127.0.0.1:8765/dags/$DAG/versions/$ACTIVE/archive" \
  -H "authorization: Bearer $TOKEN"
# 400；detail 為 The active version cannot be archived.
# 先切換生效版本：
curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/versions/$OTHER/activate" \
  -H "authorization: Bearer $TOKEN"
```

---

### UC-16 刪除連接的引用掃描

`DELETE /data-sources/{id}` 與 `DELETE /hosts/{id}`。非歸檔版本里，任意算子配置上的 `data_source` 或 `host` 鍵（含嵌套）都算引用。`command`、`code`、`sql`、`cwd`、`env`、`seconds` 裏僅僅出現同名字符串不算。純數字字符串先按 id 解析，對上了就不再按名字。未發佈的 debug 快照沒有歸檔，仍阻止刪除。已歸檔版本不阻止。409 的 `detail.tasks` 是任務 `id` 與 `name`。響應裏沒有密碼或私鑰。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 建數據源和主機。任務只發布 bash `true`（config 裏沒有這兩個鍵）。`DELETE` 兩者 | 204，正文爲空。列表裏沒有它們。再刪爲 404 |
| 2 | 發佈：`sql_execute` 的 `data_source` 用名字；`python` 的 `data_source` 用名字；`ssh` 的 `data_source` 用 id 字符串。`DELETE` 該數據源 | 409。`detail.message` 爲 `connection is referenced by tasks`。`detail.tasks` 含這些任務的 `id` 與 `name`。行還在 |
| 3 | 發佈：bash 的 `host`、timedelta 的嵌套 `options.host`、`sql_execute` 的 `host`。`DELETE` 該主機 | 409，`tasks` 列出這些任務 |
| 4 | 另建數據源。唯一引用是 bash 的 `command` / `cwd` / `env` 裏出現它的名字，沒有 `data_source` 鍵 | `DELETE` 爲 204 |
| 5 | 不發佈，只 `POST /dags/{id}/debug`，definition 裏 `host` 指向該主機 | `DELETE` 主機仍 409 |
| 6 | 先發布一版 python，`data_source` 指向它；再發布一版 bash，不引用。歸檔舊版後再 `DELETE` | 歸檔前 409。歸檔後 204 |
| 7 | 連接頁刪除仍被引用的行 | 英文：`Still referenced by tasks, so it cannot be deleted:` 後接 `name (id)` |

```bash
SRC=$(curl -s -X POST http://127.0.0.1:8765/data-sources \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"warehouse","jdbc_url":"jdbc:postgresql://127.0.0.1:5432/orchestrator","password":"s3cret-db-pass"}' \
  | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')
# 有版本的 config.data_source 爲 "warehouse" 時：
curl -s -o /tmp/ref.json -w '%{http_code}\n' -X DELETE "http://127.0.0.1:8765/data-sources/$SRC" \
  -H "authorization: Bearer $TOKEN"
# 409；detail.tasks 爲 [{"id":...,"name":...}]；正文無 s3cret-db-pass
```

---

### UC-17 Cancel：直接進入 cancelled

只允許從 `queued` 或 `running` cancel。這一次 `POST /runs/{id}/cancel` 把 Run 和可寫 Attempt 寫成終態 `cancelled`。沒有 `cancelling`、`cancel_requested`、`try_cancel`、`cancel_failed`。worker 裏的 `CancelWatch` 看到 run 不再是 `running` 之後 best-effort 停止正在執行的算子：bash / python / ssh / timedelta 對進程組發 SIGTERM；`sql_execute` 在 driver 支援時對 SQL 連接呼叫 `cancel()`。運行詳情只在這兩個狀態顯示 Cancel，按鈕轉圈只表示這次請求還沒返回。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 執行 B4 的 `RunStatus` | 只有 `queued` `running` `success` `failed` `cancelled` |
| 2 | 正式 Run 仍是 `queued` 時 `POST /runs/{id}/cancel` | 200。響應裏 `status` 與 Attempt 已是 `cancelled`。同一任務再 trigger 為 201 |
| 3 | 對 `success` 或 `failed` 再 cancel | 400。`detail.message` 爲 `invalid transition`，`current` 是原狀態，`target` 爲 `cancelled`。GET 狀態不變 |
| 4 | 發佈 bash：`sleep 30; echo ran > /tmp/cancel-marker`。另開終端機執行 `python -m app.worker`。Attempt 變爲 `running` 後立刻 cancel | 該 HTTP 響應已是 `cancelled`。worker 回到空閒。日誌含 `process group killed`。`/tmp/cancel-marker` 不存在 |
| 5 | 建 PostgreSQL 數據源。`sql_execute` 執行一條很長的遞歸查詢，`timeout_seconds` 設 30。`running` 後 cancel | 響應已是 `cancelled`。日誌含 `cancelled sql_execute` |
| 6 | 打開 `/runs/{id}` | 僅 `queued` 或 `running` 有 Cancel。確認文案爲英文：`The run becomes cancelled immediately. Queued work is released. Work already running stops on a best-effort basis.` |

```bash
# $RUN 爲仍 queued 的正式 run
curl -s -X POST "http://127.0.0.1:8765/runs/$RUN/cancel" \
  -H "authorization: Bearer $TOKEN"
# "status": "cancelled"，attempts 裏也是 cancelled
```

---

### UC-18 XCom／attempt log／run 歷史保留清理

三個只由 worker 執行的 sweep 只清理已完結 run（`success` / `failed` / `cancelled`）；`queued` / `running` 一律不碰。每個截止期以日為單位，`0` 代表該類資料永久保留。`ATTEMPT_XCOM_RETENTION_DAYS`（預設 30）以約 500 筆一批刪除過期的 `attempt_xcom` 行；`ATTEMPT_LOG_RETENTION_DAYS`（預設 30）刪除過期的 attempt log 檔；`RUN_HISTORY_RETENTION_DAYS`（預設 `0`，永久保留 run 歷史）以每批 200 個為單位，刪除 `finished_at` 早於截止期的已完結 run 及其 `connection_slots`、`attempt_xcom`、`run_node_deps`、`run_input_files`、`schedule_fires`、`attempts`、`runs` 資料列與 `LOG_DIR` 目錄。沒有 `finished_at` 的 run 一律不會被選中。已沒有 run 引用且沒有 active task 指向的未發佈 debug／try-run snapshot 版本會隨過期 run 一併刪除。worker 啓動時清一次、之後至多每小時一次；`python -m app.worker --sweep-retention` 單執行一次。只有刪除行、log 檔、run 或孤立 snapshot 的 sweep 才會寫一條 `retention_sweep` 審計（記三個 cutoff 與數量，包括 `deleted_runs`、`deleted_dag_versions`、`run_history_cutoff`）；只清空資料夾不寫。空資料夾只在 log root 之下清，且只清已完結 run 所屬者：`queued` / `running` run 的空目錄保留，run id 無法解析或資料庫中沒有記錄的目錄保留，dag 層目錄與 root 本身保留。審計不在清理範圍，仍跟隨自身的清除政策。

已知取捨：XCom 過期後，舊 run 再 Clear 下游會 `xcom missing`；log 過期後，UI 仍列出 attempt 但舊 log 打開為空。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 設 `ATTEMPT_XCOM_RETENTION_DAYS=30`、`ATTEMPT_LOG_RETENTION_DAYS=30` 並保持 `RUN_HISTORY_RETENTION_DAYS=0`。造一個完結 run，將它的 XCom 行與 log 檔改爲 40 天前；再造一個剛完結的 run | sweep 後舊 run 的行與檔被刪、新 run 的保留，舊 run row 仍在；審計寫入一條 `retention_sweep`，detail 記各 cutoff 與數量 |
| 2 | 同樣過期數據，但 run 是 `queued` 或 `running` | 行與檔原樣保留，無審計 |
| 3 | 三項設定都為 `0`，數據再舊 | 完全不清（無資料列、無 log 檔、無 run 被刪），無審計 |
| 4 | 第 1 步之後再執行一次 sweep | 行數 0、檔數 0，審計不新增 |
| 5 | `python -m app.worker --sweep-retention` | 執行一次 sweep 後退出，效果同上 |
| 6 | 完結 run 的 run 目錄清空後 sweep | 該 run 目錄被刪；dag 層目錄與 root 保留 |
| 7 | `queued` / `running` run 手動建一個空 run 目錄，再 sweep | 目錄原樣保留 |
| 8 | log root 下放非 run 目錄（run id 非整數、或 DB 無此 run），root 外也放一個 | DB 無記錄／無法解析的目錄保留，root 外不動，root 保留 |
| 9 | 舊行清除後開啟該 run 的 XCom 面板，或 Clear 只選下游 | 面板值空 `{}`；Clear 報 `xcom missing: <node>.<key>`（預期取捨） |
| 10 | 設 `RUN_HISTORY_RETENTION_DAYS=30`。造一個 `finished_at` 為 40 天前的完結 run，連同其 attempts、connection slots、XCom 行、依賴行、輸入檔案、schedule fires 與 log 目錄；另外保留一個近期完結 run 與一個舊的 `queued`／`running` run | 舊完結 run、所有子資料列與其 log 目錄被刪；近期與 `queued`／`running` run 保留；結果與 `retention_sweep` 審計記下 `deleted_runs` 與 `run_history_cutoff` |
| 11 | 在一個過期 debug／try-run run 之外，另備一個沒有剩餘 run 引用且沒有 active task 指向的孤立未發佈 snapshot，加上一個已發佈／active 版本與一個仍被近期 run 引用的 snapshot | 只有孤立的未發佈 snapshot 被刪（`deleted_dag_versions`）；已發佈／active 版本與仍被引用的 snapshot 保留 |

```bash
cd backend
ATTEMPT_XCOM_RETENTION_DAYS=30 ATTEMPT_LOG_RETENTION_DAYS=30 \
  RUN_HISTORY_RETENTION_DAYS=0 python -m app.worker --sweep-retention
```

---

### UC-19 HTTP operator 憑據範圍

具有 Basic 或 Bearer 認證的連線只會向其自身的 base origin 發送憑據。絕對請求 URL 必須保持與 base 相同的 scheme、host 與 port（明確寫出的預設 port 與省略時視為相同）；跨 origin 的絕對 URL 會在任何請求送出之前失敗。沒有認證的連線仍然可以請求其他 host。不跟隨重新導向。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 建立帶認證的 `http` 連線；發佈一個 `path` 為 base origin 絕對 URL 的 node；觸發 | attempt 成功，請求帶有設定的 `Authorization` header |
| 2 | 同一連線；`path` 為另一 origin（不同 host 或 port）的絕對 URL；觸發 | attempt 失敗，錯誤為 `path must stay on the base origin`；其他 origin 沒有收到任何請求，亦沒有送出 `Authorization` header；log 與錯誤均不含密碼或 token |
| 3 | 沒有認證的 `http` 連線；`path` 為另一 origin 的絕對 URL；觸發 | attempt 成功，且沒有送出 `Authorization` header |
| 4 | 相對路徑（以 `/` 開頭與否皆可）於任何連線 | 與 `base_url` 合併，行為與之前完全相同 |

---

### UC-20 郵件 HTML 淨化

`send_email` node 的 `body_html` 在儲存之前會先淨化：只保留 p、br、b、strong、i、em、u、ul、ol、li、a[href]、blockquote、code、pre，連結只保留 http、https、mailto。版本與草稿 payload 在讀取時會再次淨化，編輯器渲染前亦以 DOMPurify 再淨化一次，所以規則實施之前寫入的 row 亦不會執行 script。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 發佈一個 `send_email` node，其 `body_html` 含 `<script>`、`<img onerror>`、`<svg onload>`、`<style>`、`<iframe>` 及 `javascript:` 連結；然後讀取 `GET /dags/{id}/versions` | 回傳的 `body_html` 保留格式（p、b、i、br、ul），不含 script、img、svg、style、iframe、on* 屬性、javascript:、data: 或相對連結 |
| 2 | 將同一段 HTML 存為畫布草稿再讀回 | 草稿 payload 以同樣方式淨化 |
| 3 | 一條在規則實施之前寫入的 `body_html` row（直接寫入不安全 HTML） | `GET /dags/{id}/versions` 在讀取時淨化；不會有原始 script 到達客戶端 |
| 4 | 打開設計頁並聚焦郵件內文編輯器 | 編輯器渲染淨化後的 HTML；沒有 script 執行，亦沒有事件處理器殘留 |

---

### UC-21 Session 絕對與閒置過期

Bearer session 於登入後 `SESSION_ABSOLUTE_TTL_HOURS`（預設 12 小時）到期，並在 `SESSION_IDLE_TIMEOUT_MINUTES`（預設 60 分鐘）沒有請求後被拒絕。兩個限制都會在每次已驗證請求時檢查；401 會說明原因，且永不包含 token。活動會刷新 `last_used_at`，但每分鐘最多一次；由舊版本升級的資料庫會拒絕其舊 session，而不會讓它們永久有效。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 登入並呼叫 `GET /auth/me` | 200；`auth_sessions.expires_at` 約為 `created_at` 之後 12 小時，且 `last_used_at` 已設定 |
| 2 | 設定 `SESSION_IDLE_TIMEOUT_MINUTES=1`，重啟 API，登入後在沒有任何已驗證請求的情況下等待超過一分鐘，再呼叫 `GET /auth/me` | 401，原因為 `session idle timeout`；回應不含 bearer token |
| 3 | 在上述閒置時限內，每隔約 30 秒發出請求 | session 保持有效，`last_used_at` 每分鐘最多更新一次 |
| 4 | 在 PostgreSQL 將 `expires_at` 回填至過去，然後呼叫 `GET /auth/me` | 401，原因為 `session expired` |
| 5 | 登出後重用同一 token | 401，原因為 `session revoked` |
| 6 | 以一個 `auth_sessions` 表尚未包含新欄位的舊資料庫啟動 API | 啟動時加入 `expires_at` 與 `last_used_at`，不會刪除資料表；所有舊 session 均以 `session expired` 被拒絕，而超過寬限期的舊 row 會在同一次啟動被清除 |
| 7 | 建立一個已於 8 日前過期或撤銷的 session，重啟 API，然後讀取 `auth_sessions` | 該 row 被刪除；1 日前失效的 session 及所有有效 session 均保留 |
| 8 | 在有到期 row 的情況下，24 小時內重啟程序兩次 | 每次 process 啟動各掃描一次；24 小時限制只在同一個運行中的 process 內生效，因此兩次啟動都可能刪除到期 row |

---

### UC-22 PostgreSQL 16 生產資料庫

api 與 worker 以同一個 `DATABASE_URL` 運行於 PostgreSQL 16，既有資料庫在啟動時就地升級。關鍵區段以 transaction-scoped advisory lock 保持單一寫入語義。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 空的 PostgreSQL 16 資料庫；啟動 api 與 worker | schema 建立成功，登入成功，`GET /health` 回傳 ok |
| 2 | 舊 PostgreSQL schema（缺 session lifetime 欄位、`runs.inputs`、較新的 slot kind）；連續啟動兩次 | 兩次都成功；第一次就地加欄與索引，第二次無副作用，既有 row 保留 |
| 3 | 在 PostgreSQL 登入，呼叫 `GET /auth/me`，等待超過閒置時限後再呼叫 | 401 原因為 `session idle timeout`，且不含 token |
| 4 | 令 session 失效超過 `SESSION_PURGE_GRACE_DAYS` 後重啟 | 同一套 purge 分批刪除；有效 session 保留 |
| 5 | 兩個 worker 同時認領同一條 queued run | 只有一個成功；另一個看到佇列為空 |
| 6 | 在 PostgreSQL 直接 UPDATE append-only audit / pinned `runs.inputs` | 由 PostgreSQL trigger 拒絕 |
| 7 | 執行 `docker compose -f docker-compose.live-sql.yml up -d --wait`，再以 `TEST_POSTGRES_URL` 執行 backend pytest | 全量測試在 PostgreSQL 16 上通過；沒有 PostgreSQL-only 測試被跳過 |

---

### UC-23 Login token 即時可用

Login 與 service token exchange 會在送出回應之前 commit session row，因此交回 caller 的 token 即時對任何資料庫連線可見。commit 失敗會回 500，且不會留下 row。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 登入後立即以另一個連線用新 token 呼叫 `GET /auth/me` | 200 |
| 2 | 在 PostgreSQL 重複「登入 → 即時 `GET /auth/me`」20 次 | 20 次全部 200 |
| 3 | 以錯誤密碼登入 | 401 `invalid credentials`；`auth_sessions` 不會新增 row |
| 4 | 以 service account client id／secret 換 token，然後立即呼叫 `GET /auth/permissions` | 200；service token row 已 commit |

---

### UC-24 SQL statement 切分

`sql_execute` 只接受一條 SQL statement。掃描器尊重單引號字串（`''` escape 及 PostgreSQL `E'...'` 反斜線 escape）、雙引號識別碼、`--` 行註解、可嵌套的 `/* */` 區塊註解，以及只在識別碼邊界出現的 PostgreSQL `$tag$...$tag$` dollar quoting（`a$b$c` 會保持為一個識別碼）。結尾單一分號可以接受；第二條頂層 statement、空白或純註解內容、未閉合的引號／註解一律拒絕。`sql_export`（CSV／XLSX）亦以同一 scanner 判斷單一結果 statement；其守衛會先拆解括號、`WITH` CTE 與 `EXPLAIN` 選項（只跳過一個 option group，之後的 parenthesized statement 仍會拆解），再拒絕寫入語句；CTE body 以寫入 keyword 開頭亦會被拒，而單純的 `'INSERT'` 字面值會視為 expression 接受。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 執行 `SELECT 'a;b' AS v` | 成功；字串內的分號不會被當成分隔符 |
| 2 | 執行 `SELECT 1 -- a;b` 與 `SELECT /* a;b */ 1` | 兩者都成功 |
| 3 | 在 PostgreSQL 執行 `SELECT $$a;b$$ AS v` | 成功 |
| 4 | 執行 `SELECT 1; SELECT 2` | 失敗，原因為 `sql_execute accepts a single statement`；第二條 statement 不會執行 |
| 5 | 執行 `SELECT 1;` | 成功；結尾單一分號可以接受 |
| 6 | 執行空白、只有空白或純註解的 SQL | 失敗，原因為 `sql is required` |
| 7 | 執行未閉合的引號、識別碼、區塊註解或 dollar quote | 失敗，原因會指出未閉合的結構 |

---

### UC-25 PostgreSQL 16 上 Alembic 0001 → 0012 升級

Alembic 鏈為 `0001_baseline` → `0002_connection_team_scope` → `0003_dag_active_version` → `0004_dag_failure_alerts` → `0005_variables` → `0006_dag_sla_alerts` → `0007_trigger_task_parent` → `0008_dag_enabled_switch` → `0009_users_admin_drop_mappings` → `0010_service_account_role_id` → `0011_mark_success_metadata` → `0012_simplify_acls`；`init_db` 在 API/worker 啟動時執行 `alembic upgrade head`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 在全新 PostgreSQL 16 資料庫（`DATABASE_URL` 指向它），於 `backend/` 啟用 venv，執行 `alembic upgrade 0001_baseline`，插入一筆 baseline row，再執行 `alembic upgrade head` 與 `alembic current` | 依序套用 `0002`–`0012` 且無錯誤；`alembic current` 輸出 `0012_simplify_acls (head)`；先前插入的 row 仍然存在 |
| 2 | 第 1 步後檢查 schema | `variables` 存在；`data_sources`、`hosts`、`http_connections`、`smtp_connections` 有 `team_id`；`dags` 有 `active_version_id`、失敗告警欄位、`sla_seconds` 及其最低值 check，以及 `is_enabled` boolean not null default true 與索引 `ix_dags_is_enabled`；`service_accounts` 有 `role_id`；`runs` 有 `sla_alerted_at`、`parent_run_id`、`trigger_depth`、`marked_success_by` 與 `marked_success_at`；`attempts` 有 `marked_success_by` 與 `marked_success_at`；`alembic_version.version_num` 為 `0012_simplify_acls`，且 `folder_acls`／`task_acls` 沒有 `effect` 欄位並具備每個主體僅一 Role 的唯一約束 |
| 3 | 對升級後資料庫執行 `alembic check` | 退出碼 0（`No new upgrade operations detected`） |
| 4 | 對全新資料庫不手動執行 `alembic`，直接啟動 API 與 worker | 啟動建立 schema 至 `0012_simplify_acls`；第二次啟動無副作用並保留既有 row |

```bash
cd backend && source .venv/bin/activate
export DATABASE_URL='postgresql+psycopg://orchestrator:<password>@127.0.0.1:5432/<fresh_db>'
alembic upgrade 0001_baseline
alembic upgrade head
alembic current
alembic check
```

---

### UC-26 生產環境 fail-fast 與 HTTPS Secure cookie

在 `development`/`dev`/`test`/`local`/`ci` 以外，API 與 worker 都會拒絕空、少於 32 字元、`dev-secret` 或 `change-me` 的 `SECRET_KEY`。當請求經 HTTPS 抵達（`X-Forwarded-Proto: https`），Next.js BFF 會為 session cookie 加上 `Secure`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 以 `ENVIRONMENT=production SECRET_KEY=dev-secret` 啟動 API（亦試 `< 32` 字元 key 與 `change-me`） | 進程未提供服務即非零退出；錯誤寫明 `Refusing to start with an insecure SECRET_KEY for ENVIRONMENT='production'` 並要求至少 32 字元 |
| 2 | 以 `ENVIRONMENT=production SECRET_KEY=dev-secret` 執行 `python -m app.worker --once`（及正常 worker） | 未接觸資料庫即非零退出，訊息同上 |
| 3 | 以 `ENVIRONMENT=production` 加至少 32 字元隨機 `SECRET_KEY` 啟動 API 與 worker | 兩者啟動；`/health` 為 `{"status":"ok"}`；除非被覆寫，`/system/env` 回 `PROD` / `red` 與 `brand_icon_version` |
| 4 | 在 TLS 代理後，`POST /api/auth/login` 用正確憑證 | 響應設 `session` cookie：`HttpOnly`、`SameSite=Lax`、`Secure`、`Path=/`；直接以純 HTTP 打 Next.js 時 cookie 無 `Secure` |
| 5 | 檢查 `/api/auth/login` 響應，並送跨來源 `Origin` | 響應有 `Cache-Control: private, no-store`；跨來源 `Origin` 被拒 403 `cross-origin request rejected` |

---

### UC-27 Metrics 認證與 Scalar `/api-docs` 公開白名單

`GET /metrics` 永不公開；`/api-docs` 渲染內置 Scalar API Reference，只顯示設定的公開白名單。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 不帶 token 執行 `curl -i http://127.0.0.1:8765/metrics` | 401，附 `WWW-Authenticate: Bearer` |
| 2 | 先用非 admin session token，再用 Global Admin session token 呼叫 `/metrics` | 非 admin 403；Global Admin 200，`text/plain; version=0.0.4; charset=utf-8`，含 `taskops_db_up`、`taskops_workers_online`、`taskops_runs_active`、`taskops_runs_total`、`taskops_attempts_rescheduled` |
| 3 | 設 `METRICS_AUTH_TOKEN` 為隨機值並重啟 API，分別用 `Authorization: Bearer <value>`、錯 token、Global Admin token 呼叫 `/metrics` | 靜態 token 200；錯 token 401；Global Admin 仍 200；`/metrics` 有 `Cache-Control: no-store` |
| 4 | 用 service account client id/secret 經 `POST /auth/token` 換 token，再用該 bearer token 呼叫 `/metrics` | 200（service account fallback 生效） |
| 5 | 未登入打開 `/api-docs` | Scalar 頁渲染；徽章顯示 `Integration API (Public · 8 endpoints)`；無外部字體或 telemetry 請求；Try-it-out 指向同源 BFF |
| 6 | 以匿名或非 admin 打 `/openapi.json?scope=full`（API）或 `/api/openapi.json?scope=full`（BFF） | 403 `full API documentation requires a global admin session` |
| 7 | 以 Global Admin 登入並打開 `/api-docs` | 預設有 Full API 檢視並已選中；切到 Integration API 只顯示公開白名單 |
| 8 | 在 Admin → API Docs → API Docs Public Visibility 勾選 `GET /system/env`，按 Save，再未登入讀 `/api/openapi.json` | 公開 schema 即時（無需重啟）包含 `GET /system/env`；審計有 `api_docs_visibility_changed` |
| 9 | 在白名單啟用內部 admin 操作（例如 `GET /admin/settings/scheduler`），然後匿名呼叫 | 只是文件出現；API 呼叫仍回 401/403 |
| 10 | 按 `Reset to default (8)` | 公開 schema 還原為預設 8 個 Integration 操作；審計有 `api_docs_visibility_reset` |

---

### UC-28 Centralized Variables 加密與 LogMasker 遮蔽

前置：以 Global Admin 登入（Team 範圍 row 用 Team Admin）。任務模板解析 `{{ var.<key> }}` 次序為 Task-local → Team-scoped → Global；secret 在靜態儲存以 Fernet 加密並在日誌遮蔽。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 打開 `/variables`；建立 Global 明文 variable `GREETING=global-hello` 與 Global secret variable `API_TOKEN=super-secret-123` | 兩者都列出；secret row 顯示 `Secret`，永不顯示明文 |
| 2 | 讀回 `GET /variables` | 明文 row 回 `value: "global-hello"`、`is_secret: false`；secret row 回 `value: null`、`value_masked: "••••••••"`、`has_value: true` |
| 3 | 在 PostgreSQL 查 `SELECT value FROM variables WHERE key='API_TOKEN'` 及 `variable_created` 審計 detail | 儲存值為密文，不是 `super-secret-123`；審計 detail 只有 key/scope/is_secret，無 value |
| 4 | 建重複 key、建空值 secret、用 Team Admin 帳號改另一團隊 variable | 重複 409 `variable key already exists`；空值 secret 422 `secret variables require a non-empty value`；越權寫 403 |
| 5 | 發佈 bash 任務輸出 `{{ var.GREETING }}` 與 `{{ var.API_TOKEN }}`，並設 task-local variable `GREETING=local-hello`；trigger 並由 worker 執行 | 日誌顯示 `local-hello ***`；`super-secret-123` 不會出現於日誌、API 響應或審計 |
| 6 | 移除 task-local `GREETING`；先以 Global 用戶執行，再以擁有 Team-scoped `GREETING=team-hello` 的團隊成員執行 | Global run 輸出 `global-hello ***`；團隊成員 run 輸出 `team-hello ***`（Team 優先於 Global） |
| 7 | 在 `python` 節點呼叫 `taskops.variable("GREETING")`、`taskops.variable("API_TOKEN")`、`taskops.variable("MISSING", default="fallback")`；再呼叫無 default 的 `taskops.variable("MISSING")` | 輸出解析值，secret 遮蔽為 `***`；有 default 的缺鍵輸出 `fallback`；無 default 拋 `KeyError` 並令 attempt 失敗 |
| 8 | 短 secret 邊界：建 secret `PIN=42`；bash 先 `echo "{{ var.PIN }}"` 單獨一行，再 `echo "pin={{ var.PIN }}"` | 單獨一行遮蔽為 `***`；內嵌 `pin=42` 不會被遮蔽——少於 4 字元（`_REDACT_MIN = 4`）的 secret 只在整條 trimmed line 等於該值時才遮蔽 |

```bash
curl -s -X POST http://127.0.0.1:8765/variables \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"key":"API_TOKEN","value":"super-secret-123","is_secret":true,"description":"example"}'
# 201: {"value":null,"is_secret":true,"has_value":true,"value_masked":"••••••••",...}
```

---

### UC-29 任務級 Failure Alerts 與 Duration SLA Alerts

先配置一個 actor 可見的 SMTP 連線與一個 HTTP 連線（測試接收端）。告警設定為每任務，經 `PUT /dags/{id}/failure-alerts` 或任務的 Failure Alerts 面板設定。告警只限正式 run；SLA 警告重用相同通道，永不取消 run。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 儲存 `alert_on_failure: true`，啟用 email 與 webhook（有效 `smtp_connection_id`、`email_to`、`http_connection_id`、可選 `webhook_path`）；按 `Send Test Alert`（`POST /dags/{id}/failure-alerts/test`） | 兩個通道測試成功；email 主旨以 `[TaskOps Alert] Test alert for Task` 開頭，webhook payload 有 `event: "test_alert"`；不會建立 run |
| 2 | 儲存 `alert_on_failure: true` 但兩個通道都停用；再在無通道下呼叫測試端點 | 422 `enable email or webhook alerts when failure alerts are enabled`；無通道測試回 422 `enable email or webhook alerts before sending a test` |
| 3 | 觸發會失敗（`exit 1`）的正式 bash run 並讓 worker 執行；另執行一個 debug 失敗 | 正式失敗對每個已啟用通道送一次告警並寫 `alert_sent`；debug 失敗不送告警亦不寫告警審計 |
| 4 | 設 `alert_on_failure: false` 與 `sla_seconds: 120`，保持有通道啟用（靜音失敗告警，SLA 繼續） | 儲存成功；UI tag 顯示 `SLA only`；正式 run 失敗不送 failure alert |
| 5 | 觸發一條正式 run 令其超過 `sla_seconds` 仍 `running`（包括 attempt 泊在 `rescheduled` 的 sensor），等下一個 worker poll | 每個通道恰好一次 SLA 警告；審計 `sla_alert_sent`；`runs.sla_alerted_at` 已設；run 繼續運行（不取消），之後 poll 不再送第二次 |
| 6 | 試 `sla_seconds` 值 59、`604800`、`604801`；再試無通道下設門檻 | 59 → 422；`604800` 接受；`604801` → 422；無通道 → 422 `enable email or webhook alerts when an SLA warning threshold is set` |
| 7 | 在會失敗的正式 run 上，令 webhook/SMTP 目標不可達 | 派送是 best-effort 且有上限；審計寫 `alert_failed`（或 `sla_alert_failed`）；run 狀態不變 |
| 8 | 兩個都關（`alert_on_failure: false`、`sla_seconds: null`）再令正式 run 失敗 | 無 failure alert 亦無 SLA alert；UI tag 顯示 `Off` |

---

### UC-30 全域 Scheduler Maintenance（`Pause Scheduler` + `skip_missed_on_resume`）

Global Admin 在 Admin → System Health → Scheduler Maintenance Mode 控制排程觸發（`GET/PUT /admin/settings/scheduler`）。手動 trigger 與進行中 run 永不受暫停影響。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 非 admin 呼叫 `GET` 或 `PUT /admin/settings/scheduler` | 403 |
| 2 | Global Admin 暫停：`{"paused": true, "reason": "DB upgrade"}`（UI `Pause all schedules`） | 200 `paused: true`，含 `reason`、`paused_by`、`paused_at`；審計 `scheduler_paused` 記 reason；`GET /auth/me` 回 `scheduler_paused.paused: true` 含 reason 與 `paused_at` |
| 3 | 暫停期間對到期已啟用 schedule 呼叫 `POST /scheduler/tick`，再手動 trigger 任務 | tick 回 `{"created_run_ids": []}`，不建排程 run；手動 trigger 仍 201；運行中 run 正常完成 |
| 4 | 以 `{"paused": false, "skip_missed_on_resume": true}` 恢復（勾選 `Skip missed schedules on resume`） | 200 paused false；已啟用 schedule 的 cursor 移到恢復時間，恢復前未認領的到期 fire rows 被刪，審計 `scheduler_resumed` 有 `skip_missed_on_resume: true` 與 `updated_dag_count`；下一個 tick 不會補運行暫停期間錯過的窗口 |
| 5 | 再次暫停，讓開啟 catch-up 的 schedule 錯過窗口，再以 `skip_missed_on_resume: false` 恢復（取消勾選） | cursor 不推進；下一個 tick 按該 schedule 的 catch-up 規則補運行錯過的 run |

---

### UC-31 Task JSON 匯出 / 匯入與 Clone

匯出不含憑證；匯入與 clone 只綁定操作者在 Team Scope 內可見的連線，且永不發佈。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 在 `/tasks` 打開任務選單 → `Export JSON`，或呼叫 `GET /dags/{id}/export`（亦可 `?source=draft` 與 `?source=version&version_id=<id>`） | 下載 `<slug>.taskops.json`，含 `schema_version: 1`、`task` metadata、`definition` 與連線引用；全份文件找不到任何密碼、私鑰、token 或其他憑證值 |
| 2 | 用匯出文件呼叫 `POST /dags/import`，正文加 `{"dry_run": true}` | 200 預覽，含 `published: false`、`schedule_enabled: false`、`nodes_count`/`edges_count`、已配對連線與 `warnings.missing_connections`；不會建立任務 |
| 3 | 以可見 Global + Team A 連線、不可見 Team B 連線的用戶匯入，而匯出文件引用一個 Team B 專屬連線 | 201 建立 Draft 任務；Team B 引用被清除並列入 `warnings.missing_connections`；Global/Team A 引用按 `{kind, name}` 重新綁定；不發佈任何版本且 `schedule_enabled` 為 false |
| 4 | 在 `/tasks` 按 `Import JSON`：貼上文件、預覽、再匯入 | 對話框在建立 Draft 任務前顯示預覽與缺失連線警告；新任務打開時無已發佈版本 |
| 5 | 打開任務選單 → `Clone`（或 `POST /dags/{id}/clone`，正文 `{"name": "...", "source": "active"}`，亦試 `"draft"`） | 201 獨立 Draft；排程設定複製但停用且 `schedule_cursor` 清空；failure-alert/SLA 設定複製；操作者 Team Scope 外的連線清除並警告；來源任務不變；不發佈版本 |
| 6 | 查看匯入與 clone 的審計 | `task_imported` / `task_cloned` 記錄連線數量/警告，以及 `published: false`、`schedule_enabled: false` |

---

### UC-32 Version Diff 與 Run Log Search

| # | 操作 | 期望 |
|---|---|---|
| 1 | 打開任務工作區 → History → `Compare`，選兩個已發佈版本（或草稿改動後按 `Compare with Active`） | `Compare versions` 對話框顯示節點/邊/欄位變更，有只看變更切換、新增/移除/修改節點，以及逐行文字/JSON diff |
| 2 | 比較相同版本或不變草稿 | 對話框顯示 `No differences` |
| 3 | 比較含秘密字樣欄位（例如 password/token 值）的 definition | 秘密字樣 key 的值顯示 `[redacted]`，永不顯示原始 secret |
| 4 | 打開有多個節點日誌的 run；在 `/runs/{id}` 或任務日誌的 `Search logs` 輸入關鍵字 | 對顯示中的節點日誌做大小寫不敏感高亮搜尋，顯示 `current / total`；Enter/Next 與 Shift+Enter/Prev 切換匹配 |
| 5 | 按 `Errors only`，再按 `Next error`；在搜尋框按 Escape | 只保留符合 `ERROR`、Python traceback 或 `failed with exit code` 的行；錯誤數跟隨篩選，`Next error` 在錯誤行之間跳轉；Escape 清空搜尋字 |

---

### UC-33 自助改密碼與環境徽章

| # | 操作 | 期望 |
|---|---|---|
| 1 | 以本地帳號登入（`local` admin 或 `local_user`），頁頭選單 → `Change password` | 對話框要求輸入 current、new、confirm；前端驗證 current 必填、新密碼 6–256 字元、不可與現有密碼相同、confirm 一致 |
| 2 | 連續多次提交錯誤 current 密碼超過 `LOGIN_FAILURE_LIMIT` | 400 `Current password is incorrect.`；超限後 429 附 `Retry-After`，對話框顯示友善重試訊息 |
| 3 | 在另一 session 對同一用戶名活躍時提交有效改密 | 200 `{"status":"ok","revoked_other_sessions":n}`；目前 session 保持登入；其他 session 被撤銷；舊密碼登入失敗、新密碼成功；審計 `password_changed` 記用戶名與撤銷數 |
| 4 | 用 service account token 與 LDAP session 呼叫 `POST /auth/change-password` | Service account 403 `Service accounts cannot change passwords here.`；LDAP 403 `Password changes for LDAP accounts must be performed in your identity provider.`；兩種帳號都不顯示頁頭 Change password |
| 5 | 設 API `ENVIRONMENT=uat`（可選 `ENV_BANNER_LABEL=UAT-2`、`ENV_BANNER_TONE=blue`）並重啟；未登入呼叫 `GET /system/env` 及開 `/login` | 公開響應 `{environment_label: "UAT", environment_tone: "amber", brand_icon_version: <null 或 12 位 hex 自訂圖示版本>}`（label 覆寫清理後最多 24 字元；非法 tone 回退）；徽章出現在 `/login` 與控制台頁頭；瀏覽器標題每次路由只加一次前綴 `[UAT] ` |
| 6 | 分別試 `ENVIRONMENT=production` → `PROD` red；`staging` → `STAGING` amber；`development` → `DEV` neutral；未知 `qa2` → `QA2` neutral | 每個推斷都符合；`GET /system/env` 只返回解析後清理過的 label、tone 與 `brand_icon_version` |

### UC-34 Task Master Enable/Disable Switch（任務總開關）

編輯者與 Global Admin 可在任務工作區頁頭一鍵將任務離線／重新上線，歷史 run、log、版本與已儲存排程設定全部保留。前置：以 Global Admin（或該任務 Editor）登入，已有一個已發佈並儲存排程的任務。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 在 `/tasks/:id` 打開已發佈且有排程的任務 | 頁頭有 Enabled 開關；關閉時彈出確認 `Disable this task? Runners won't see it, external API/triggers will be rejected, and schedules will pause.`；確認後只送 `{"is_enabled": false}` 到 `PATCH /dags/{id}`、保留已儲存排程欄位、在頁頭與 Tasks explorer 顯示灰淡 `Disabled` 徽章、隱藏 `Next`，並寫入 `task_disabled` 審計；重新啟用只送 `{"is_enabled": true}` 並寫 `task_enabled` |
| 2 | 停用後以 Runner、Viewer 或 Service Account 打開 `/tasks`、`/` dashboard 與 `GET /dags` | 所有任務清單與 dashboard 都看不到該任務；直接任務路由例如 `GET /dags/{id}`、`/dags/{id}/versions`、`/dags/{id}/schedule` 回 404 `dag not found`（service account 403）；`/auth/permissions` 不再列出該任務；Editor／Admin 仍可在 `/dags` 與 dashboard 看到它，附 `is_enabled: false` 與 `Disabled` 徽章；持有 `task.view` 者仍可存取歷史 run list 路由 `GET /dags/{id}/runs`、`/dags/{id}/debug-runs`、`/dags/{id}/dry-runs` |
| 3 | 以持有 `task.trigger` 的 Runner、已授權 Service Account 或 Integration API 對停用任務呼叫 `POST /dags/{id}/trigger` | 409，`detail` 必須是 `Task is disabled.`；`trigger_rejected` 審計的 `detail.reason = task_disabled`；`trigger_task` 指向停用任務時清楚失敗並顯示 `Target task is disabled`；不建立任何新 run |
| 4 | Editor 打開停用任務，執行編輯、發佈、debug、dry-run、try-run；Viewer／Runner 從 `/runs` 打開歷史 run | 編輯、發佈、debug、dry-run、try-run 全部照常成功；持有 `task.view` 者仍可在 `/runs`、`/runs/{id}` 與任務 run list 路由 `/dags/{id}/runs`、`/debug-runs`、`/dry-runs` 讀取歷史 run |
| 5 | 停用期間有到期排程時呼叫 `POST /scheduler/tick`；之後重新啟用任務 | 停用時 tick 不建立任何 run 或 `schedule_fires`；重新啟用寫入 `task_enabled`、保留已儲存 cron／daily 規則、將 `schedule_cursor` 推進到現在、刪除未認領的待觸發 fire，重新啟用後下一次 tick 不會補運行停用期間錯過的窗口 |
| 6 | 匯出停用任務，再匯入為新任務及 Clone | 匯出 `task.is_enabled` 為 `false`；Import 與 Clone 都建立 `is_enabled: true`、`published: false`、`schedule_enabled: false` 的任務；Audit 頁將 `task_disabled` 顯示為 `Task disabled`、`task_enabled` 顯示為 `Task enabled` |
| 7 | 在 PostgreSQL 16（全新或已有資料）由 `0007_trigger_task_parent` 執行 `alembic upgrade head`，再 downgrade 到 `0007` 並重新 upgrade | `dags.is_enabled` 為 boolean not null default true 並有 `ix_dags_is_enabled`；既有任務維持啟用；downgrade 只移除欄位／索引並保留資料；重新 upgrade 恢復 |

```bash
curl -s -X PATCH "http://127.0.0.1:8765/dags/$DAG" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"is_enabled": false}'
# 200: is_enabled false，已儲存排程欄位不變
curl -s -o /tmp/disabled-trigger.json -w '%{http_code}\n' \
  -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
# 409; detail is Task is disabled.
```

---

## D. 最短發佈冒煙包（約 20 分鐘）

1. A1 → A2 → A3
2. B4 常量自檢
3. UC-01、UC-02 全表、UC-03、UC-04、UC-05、UC-06、UC-11、UC-12、UC-13、UC-15
4. 記錄結果：日期 / commit SHA / 機器 / 是否全綠 / 失敗項編號
5. 上 Production/UAT 前，執行平台檢查：UC-09（23 個內建算子）、UC-13（Admin Branding 分頁 + 自訂品牌圖示上傳／重置）、UC-25（Alembic 0001 → 0012）、UC-26（生產 fail-fast + Secure cookie）、UC-27（metrics + `/api-docs`）、UC-28（Variables）、UC-29（Failure/SLA alerts）、UC-30（Pause Scheduler）、UC-31（Task JSON transfer）、UC-32（Version Diff + log search）、UC-33（改密碼 + Environment Badge + `brand_icon_version`）、UC-34（Task Master Enable/Disable Switch）

---

## E. 鎖定規則與已拍板口徑

| 點 | 用例口徑（Lucas 拍板） | 倉現狀注意 |
|---|---|---|
| 角色 | 四個系統角色 `Viewer` / `Runner` / `Operator` / `Editor` 加本地應急 admin（15 項原子權限，包含 `task.view_dag` 與 `task.view_node_runs`） | 由統一模型強制執行：`user_identities.is_global_admin` + LDAP Allowlist + Teams / Folder & Task ACLs（`role_mappings` 已於 Alembic `0009` 移除） |
| Clear 可清條件 | **非** `running` **且非** `queued` | 由 `clear_policy.py` 強制執行 |
| Clear 級聯 | 彈窗**默認級聯下游，可選關閉** | 默認勾選，UI 可取消 |
| Clear 確認文案 | `I understand there is no automatic rollback, and I confirm.` | `CLEAR_CONFIRM_TEXT` 一致 |
| 設計路由 | `/tasks/[id]/design` | 與倉一致 |
| concurrency | 整數，默認 `1`。正式 Run 佔槽；debug / try-run / dry-run 不佔。滿則 409 + holder | 見 UC-06 |
| 生效版本 | 發佈默認 `set_active: true`；`POST /dags/{id}/versions/{version_id}/activate` 切換生效；非編輯 runner 與 service account 鎖定生效版本 | 見 UC-15 |
| 歸檔 | **生效中**版本回 400，`The active version cannot be archived.` 要先切換生效版本；無 unarchive | 見 UC-15 |
| 未發佈 / dry-run | 正式 trigger 400，文案允許 edit、debug、dry-run。dry-run 不執行算子，不進正式歷史 | 見 UC-14 |
| 刪除連接 | 任意 `data_source` / `host` 鍵（含嵌套、任意算子）。未發佈 debug 快照仍阻止；已歸檔版本不阻止 | 見 UC-16 |
| Cancel | 僅 `queued`\|`running`，該請求直接 `cancelled`。`CancelWatch` best-effort 停進程組或打斷 SQL | 見 UC-17 |
| API | 登入後帶 session Bearer；`/health`、`/system/env` 與 `/api-docs` 公開子集保持公開；`/metrics` 永不公開 | 見 UC-27；README Exercise |
| 審計 | 業務寫入維持 append-only，普通寫入不可 UPDATE/DELETE。僅 admin 可 `DELETE /audits/{id}` 或 `POST /audits/purge` 按截止時間清理。`GET /audits` 與 `/audits/facets` 預設為最近 7 日並有 90 日上限；介面沒有 `All` 預設選項 | 非 admin 403。審計頁提供對應入口。見 UC-12 |
| List pages | `GET /runs`, `GET /audits`, `GET /dags/{id}/runs`, `GET /dags/{id}/debug-runs`, and `GET /dags/{id}/dry-runs` take `limit` (default 50, max 200) and `offset` (default 0). The body is `items`, `total`, `limit`, `offset`, `has_more`. Runs and audits are newest id first. | Runs, Audit, and task history show next/prev. `GET /dags` stays a full list. |
| Variables | `{{ var.<key> }}` 與 `taskops.variable()` 按 Task-local → Team → Global 解析；secret 用 Fernet 加密並由 `LogMasker` 遮蔽（少於 4 字元：只在整條 trimmed line 吻合時） | 見 UC-28 |
| 算子文件 | 任何算子新增或參數/行為改動，同一 PR 內更新 `frontend/lib/operatorGuide.ts`（`/operator-guide`）及其測試 | 23 個內建算子；見 UC-09 與 ARCHITECTURE-LOCK Operators |
| 告警 | 只限正式 run；靜音 failure alerts + SLA 門檻 = `SLA only`；`Send Test Alert`；SLA 警告永不取消 run | 見 UC-29 |
| Scheduler 維護 | `Pause Scheduler` 只停排程觸發；手動 trigger 與進行中 run 繼續；恢復 `skip_missed_on_resume: true` 跳過錯過窗口 | 見 UC-30 |
| 任務總開關 | `PATCH /dags/{id}` 接受 `is_enabled`；停用任務對非編輯者隱藏，正式 trigger 回 409 `Task is disabled.`；持有 `task.view` 者仍可讀歷史 run | 見 UC-34 |
| 品牌圖示 | Global Admin 在 Admin → Branding 上傳 PNG／WebP／JPEG／ICO（最多 512 KB）或重置；`/system/env` 暴露 12 位 hex `brand_icon_version` | 見 UC-13 |

*品質驗證 · 可執行檢查清單 · 已按 `main@19cba2bf`（2027-01-01）對齊*
