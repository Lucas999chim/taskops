# TaskOps

[English](README.md) | **繁體中文**

JDBC 任務編排平台的骨架。它包含一個 FastAPI 程序、一個獨立的 worker 程序，以及一個 Next.js 外殼。

Worker 會處理 `bash`、`python`、`python_branch`、`python_sensor`、`sql_execute`、`sql_check`、`sql_branch`、`sql_export`、`file_import`、`file_compress`、`http`、`http_sensor`、`sftp`、`sftp_sensor`、`sql_sensor`、`external_task_sensor`、`send_email`、`ssh` 與 `timedelta`；`short_circuit` 的 xcom／template 模式以內聯方式執行（sql 模式為可執行節點），`trigger_task` 於節點模式的 inline control lane 執行，`start`、`branch` 與 `empty` 為內聯控制節點。等候與感測器在 poke 之間 reschedule 並釋放 worker 插槽。登入接受本地緊急 admin、本地使用者帳號，以及位於 LDAP 白名單、已在 Team／ACL 預先授權，或已存在為啟用中 LDAP 身分的使用者；權限由 Teams 與 Folder／Task ACL 授予，全域管理員由 `user_identities.is_global_admin` 決定。

資料庫為 PostgreSQL 16。不使用 Celery。

## Layout

- `backend/` — FastAPI、SQLAlchemy models、worker 迴圈
- `frontend/` — Next.js、Ant Design、React Flow 佔位
- `docker-compose.yml` — Docker Desktop 一鍵啟動棧。沒有 nginx 容器
- `docker-compose.prod.yml` — 僅使用預建映像的生產與無外網離線部署棧（見 [Air-gapped / Offline Ubuntu deployment](docs/deployment.md#air-gapped--offline-ubuntu-deployment)）
- `docker-compose.live-sql.yml` — 僅供測試使用的 MySQL 8.4 與 PostgreSQL 16。`docker compose up` 不會啟動它
- `examples/demo-db/` — 可選的 `--profile demo-db` 沙盒 PostgreSQL 種子 SQL 與可匯入的 SQL 算子範例任務 JSON
- `docs/nginx.example.conf` — 可選的反向代理範例，應用程式本身不會讀取
- `docs/attempt-log-standard.md` — attempt log 行格式與算子訊息（唯一權威來源）
- `docs/custom-operators.zh-Hant.md` — 自訂算子外掛：manifest、SDK、掛載與管理頁重新載入

## Docker Desktop

安裝 [Docker Desktop](https://www.docker.com/products/docker-desktop/) 後，請先複製環境變數範例檔、設定本地 admin 的密碼，再於 repo 根目錄啟動整套服務。不需要事先閱讀應用程式碼。

```bash
cp .env.example .env
# 編輯 .env，將 LOCAL_ADMIN_PASSWORD（以及 SECRET_KEY）改為你自己的值。
docker compose up --build
```

使用瀏覽器開啟 [http://127.0.0.1:43123](http://127.0.0.1:43123)，於 `/login` 以 `LOCAL_ADMIN_USERNAME`（預設為 `admin`）及你設定的密碼登入。當 `LOCAL_ADMIN_PASSWORD` 為空時，compose 會拒絕啟動：全新的資料庫既沒有本地 admin、也沒有啟用 LDAP，將沒有任何可登入的帳號。API 位於 [http://127.0.0.1:8765/health](http://127.0.0.1:8765/health)，期望正文為 `{"status":"ok"}`。

`api` 與 `worker` 共用同一份 `DATABASE_URL`（PostgreSQL 16）與同一個 log 目錄。資料庫存放於 `postgres-data` 命名卷，`credential.key` 存放於 `app-data` 命名卷，attempt log 存放於 `attempt-logs`。當 `CREDENTIAL_KEY` 為空時，api 首次啟動會在資料卷內生成密鑰，worker 共用該密鑰。compose 中沒有 nginx 容器。`docs/nginx.example.conf` 仍然僅為可選範例；compose 不會啟動它。

### 任務算子隔離

`bash`、`python`、`python_branch`、`timedelta` 與 `ssh` 節點會在專用的無特權帳號 `taskrunner`（uid 10001）下執行，而非以 api 或 worker 的身分執行。`OPERATOR_RUN_AS_USER` 指定該帳號，compose 預設為 `taskrunner`。算子子行程取得該帳號的 uid、主要 gid，且不附帶任何補充群組，因此無法讀取由 root 擁有、權限為 `0600` 且以原子方式建立的 `/app/data/credential.key`，也無法讀取 api／worker 的 `/proc/<pid>/environ`（其中包含 `DATABASE_URL`、`SECRET_KEY` 與 `CREDENTIAL_KEY`）。每次執行的工作目錄會先移交給該帳號，子行程才會啟動；掛載的 `PYTHON_SCRIPTS_DIR` 維持唯讀。若在 Docker 以外的本機環境開發，請將 `OPERATOR_RUN_AS_USER` 留空。

## Production PostgreSQL

生產環境及無外網 Ubuntu 離線主機部署（含自動重啟、日誌輪轉、鎖定執行期依賴與離線映像打包步驟），請使用 `docker-compose.prod.yml` 並參閱 [Air-gapped / Offline Ubuntu deployment](docs/deployment.md#air-gapped--offline-ubuntu-deployment)。

應用程式資料庫為 PostgreSQL 16，透過 `DATABASE_URL` 設定，例如 `postgresql+psycopg://orchestrator:change-me@db:5432/orchestrator`。啟動時 `init_db` 會建立 schema，並就地套用可重複執行的欄位與索引遷移，因此既有資料庫會升級而不需要重置。Schema 由 Alembic 管理，版本鏈自 `0001_baseline` 至 `0012_simplify_acls`（`0010_service_account_role_id` 將 API Client 綁定至 RBAC Role，`0011_mark_success_metadata` 記錄手動 Mark Success 的執行者與時間，`0012_simplify_acls` 將 Folder 與 Task ACL 收斂為純 Allow、每個主體僅綁定一個 Role）。所有 API 與 Next.js 回應均帶有基礎 HTTP 安全標頭 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY` 與 `Referrer-Policy: strict-origin-when-cross-origin`（包含未處理的 500 回應）；整數路徑參數與 id 欄位受 PostgreSQL INT4 邊界限制（`1..2147483647`），`0`、負數或超出範圍的值會回傳 422；排程的 session retention 掃描亦會清除過期的 service token 與失效的登入失敗計數。Transaction-scoped advisory lock 會序列化同一批關鍵區段（claim、trigger、heartbeat、clear、design lock、retention、schedule）。連線池使用 `DB_POOL_SIZE`（預設 5）、`DB_MAX_OVERFLOW`（10）、`DB_POOL_TIMEOUT`（30 秒）與 `DB_POOL_RECYCLE_SECONDS`（1800）。

停止並保留資料庫與 log：

```bash
docker compose down
```

連同 PostgreSQL、app-data 與 log 卷一起刪除：

```bash
docker compose down -v
```

如需變更 port 或密鑰，請編輯上述步驟建立的 `.env`。對外發佈的宿主機 port 為選填：可用 `API_HOST_PORT`（預設 `8765`）與 `FRONTEND_HOST_PORT`（預設 `43123`）改寫 `127.0.0.1` 上的 port，避免預設值撞到保留區段（例如 WSL2 下的 Windows Hyper-V／WinNAT 動態保留範圍）。容器內部仍監聽 `8765` 與 `43123`，沒有這兩個變數的既有 `.env` 維持原本預設。在 `docker compose` 下，瀏覽器一律呼叫前端的同源 `/api/*` BFF（`frontend/lib/api.ts`），前端容器再將請求轉發至 `API_BASE_URL=http://api:8765` 的 API，因此只修改 `API_HOST_PORT` 只會改變供非瀏覽器 API 用戶端使用的宿主機 port，瀏覽器經前端操作不需重建前端映像。`NEXT_PUBLIC_API_BASE_URL` 會在建置前端映像時寫入，僅作為 BFF 伺服器端未設定 `API_BASE_URL` 時的 fallback，瀏覽器永遠不會直接呼叫 API；Compose 下由 `API_BASE_URL` 優先，因此修改它只會影響未設定 `API_BASE_URL` 的獨立 BFF，且需以 `docker compose up --build` 重新建置前端映像。`CORS_ORIGINS` 只適用於另外直接呼叫已發佈 API port 的瀏覽器用戶端；UI 的同源 `/api/*` BFF 不需要 CORS。

## Live MySQL and PostgreSQL

應用程式資料庫為 PostgreSQL 16。本節所述的 MySQL 與 PostgreSQL 為可選伺服器，用於真實連線測試與 `sql_execute`。Oracle 不在本次 smoke 的範圍之內。CI 會從 `docker-compose.live-sql.yml` 啟動 MySQL 8.4 與 PostgreSQL 16；`backend-postgres` job 以 `TEST_POSTGRES_URL` 與 `LIVE_SQL=1` 將整套測試跑在 PostgreSQL 上。`docker compose up --build` 不會啟動這些伺服器。

在 repo 根目錄：

```bash
docker compose -f docker-compose.live-sql.yml up -d --wait
```

停止但保留資料：

```bash
docker compose -f docker-compose.live-sql.yml stop
```

預設值位於 `docker-compose.live-sql.yml`。這些密碼僅供該測試 compose 使用。

| | MySQL | PostgreSQL |
| --- | --- | --- |
| 由 pytest 或主機側 API／worker 連線的 host | `127.0.0.1` | `127.0.0.1` |
| 由 api 與 worker 容器連線的 host | `mysql` | `postgres` |
| Port | 3306 | 5432 |
| 資料庫 | `orchestrator` | `orchestrator` |
| 使用者 | `orchestrator` | `orchestrator` |
| 密碼 | `live-sql-secret` | `live-sql-secret` |

在 Connections 頁面選擇 MySQL 或 PostgreSQL，然後儲存 URL、使用者名稱與密碼。連線測試在 API 程序內執行。`sql_execute` 在 worker 內執行。請使用一個兩邊程序都能連線的 host。

主機側 API 與 worker：

```text
jdbc:mysql://127.0.0.1:3306/orchestrator
jdbc:postgresql://127.0.0.1:5432/orchestrator
```

Compose 內部的 API 與 worker：

```text
jdbc:mysql://mysql:3306/orchestrator
jdbc:postgresql://postgres:5432/orchestrator
```

建立 data source、執行一次 Test，然後發佈一個僅含一個 `sql_execute` node 的任務：`data_source` 設為該名稱，`sql` 設為 `SELECT 1`，再觸發它。該 attempt 會成功。

`LIVE_SQL_MYSQL_HOST`、`LIVE_SQL_MYSQL_PORT`、`LIVE_SQL_MYSQL_DATABASE`、`LIVE_SQL_MYSQL_USER` 與 `LIVE_SQL_MYSQL_PASSWORD` 會覆寫 pytest 使用的 MySQL 目標。`LIVE_SQL_POSTGRES_HOST`、`LIVE_SQL_POSTGRES_PORT`、`LIVE_SQL_POSTGRES_DATABASE`、`LIVE_SQL_POSTGRES_USER` 與 `LIVE_SQL_POSTGRES_PASSWORD` 對 PostgreSQL 執行相同功能。Compose 會讀取 port、資料庫、使用者與密碼變數。它不會讀取 host 變數：容器一律使用上述服務名稱。

以 `pip install -r requirements.txt`（或別名 `requirements-dev.txt`）安裝測試相依套件；它包含 `requirements-runtime.txt` 的執行期相依套件，以及 pytest 與其外掛；Docker 映像只安裝 `requirements-runtime.txt`。

在 `backend/` 啟動 virtualenv 之後：

```bash
pytest
pytest -m live_sql
LIVE_SQL=1 pytest -m live_sql
LIVE_SQL=0 pytest
```

`pytest` 需要 `TEST_POSTGRES_URL`，並將整套測試跑在 PostgreSQL 16 上，同時執行模擬的 MySQL、PostgreSQL、Oracle driver 測試。標記為 `live_sql` 的測試會開啟真實的 PyMySQL 與 psycopg 連線。當 `LIVE_SQL` 未設定時，若設定的 port 沒有程序接受 TCP 連線，這些測試會被 skip。`LIVE_SQL=1` 會令伺服器無法連線時 fail 而非 skip。CI 在啟動測試 compose 之後設定 `LIVE_SQL=1`，因此無法啟動的資料庫會令該 job fail。`LIVE_SQL=0` 即使有伺服器正在監聽也會 skip。有 port 正在監聽時便會實際執行：這些測試不會 mock `connect`。

## 可選 Demo DB 沙盒

預設的 `docker compose up` 不會啟動任何沙盒資料庫。若想在不影響 TaskOps 自身 metadata 資料庫的前提下，實測全部 6 個資料庫算子（`sql_execute`、`sql_check`、`sql_branch`、`sql_export`、`file_import`、`sql_sensor`），請啟動可選的 `demo-db` profile：

```bash
docker compose --profile demo-db up -d
```

1. 於 **Connections → Data Sources** 新增名為 **`demo-postgres`** 的 PostgreSQL 連線：
   - Compose 內部 JDBC URL：`jdbc:postgresql://demo-db:5432/taskops_demo`（主機端：`jdbc:postgresql://127.0.0.1:5433/taskops_demo`）
   - 使用者名稱／密碼：`demo_user`／`demo_pass`
   - SQL 連線直接連線，無需設定任何內網放行環境變數（`HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS` 僅適用於 HTTP 算子）。
2. 於 **Tasks → Import JSON** 匯入 `examples/demo-db/sql-operators-demo.taskops.json`，發佈並觸發執行。
3. 資料表說明、覆寫變數與清理方式請見 [`examples/demo-db/README.md`](examples/demo-db/README.md)。

## API

在 `backend/`：

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn app.main:app --host 0.0.0.0 --port 8765
```

健康檢查：

```bash
curl -s http://127.0.0.1:8765/health
```

期望正文：`{"status":"ok"}`。

`DATABASE_URL` 必須是 PostgreSQL URL。複製 `.env.example` 為可選項；預設值與該檔案一致。

## 營運監控指標

`GET /metrics` 以 Prometheus 文字曝光格式 0.0.4（`text/plain; version=0.0.4; charset=utf-8`）提供營運監控指標，永遠需要認證：

- 當 `METRICS_AUTH_TOKEN` 非空時，設定它會新增一組靜態憑證：帶有完全相同值的 `Authorization: Bearer <token>` 會以常數時間比較通過認證。這不會停用下一項的 fallback。
- 其他任何 bearer token（包含未設定 `METRICS_AUTH_TOKEN` 時的所有 token）都會當成一般 session 或 service account token 驗證。Global Admin session 或已授權的 service account 會取得 `200`；缺少或無效 token 會取得 `401`，而已登入的一般非 admin 使用者會取得 `403`。

指標包括：`taskops_db_up`、`taskops_workers_online`（在 `WORKER_STALE_TIMEOUT_SECONDS` 內有新鮮 `worker_heartbeats` 的 worker 數量）、`taskops_runs_active{status="queued|running"}`、`taskops_runs_total{status="success|failed|cancelled"}` 及 `taskops_attempts_rescheduled`。run 指標只計算正式 run，排除 debug、try 與 dry run；`taskops_attempts_rescheduled` 亦會排除唯讀的歷史 attempt。`/metrics` 不在公開 `/api-docs` 的預設白名單中。

Prometheus 抓取設定範例（正式環境建議改用 `credentials_file`，避免把 token 存在 `prometheus.yml`）：

```yaml
scrape_configs:
  - job_name: taskops
    metrics_path: /metrics
    scheme: https
    authorization:
      type: Bearer
      credentials: "<METRICS_AUTH_TOKEN>"
    static_configs:
      - targets: ["orchestrator.example.com"]
```

`docs/nginx.example.conf` 只會把來自允許內部 IP 的 `/metrics` 請求轉發到 API，其餘用戶端一律拒絕；bearer token 仍然必須提供：

```nginx
location = /metrics {
    allow 127.0.0.1;
    allow ::1;
    allow 10.0.0.0/8;
    deny all;
    proxy_pass http://task_orchestrator_api/metrics;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

請把 `10.0.0.0/8` 換成實際的 Prometheus 抓取子網。完整監控設定請見 [docs/deployment.md](docs/deployment.md)。compose 不會內建 Prometheus 或 Grafana。

## Worker

在另一個 shell，於 `backend/` 使用同一個 virtualenv：

```bash
python -m app.worker
```

預設 poll 間隔為 2 秒（`WORKER_POLL_INTERVAL_SECONDS`），即架構鎖定範圍 1–2 秒內的具體值。迴圈出錯時仍會等待 `WORKER_RETRY_SECONDS`（預設 5）。Heartbeat 刷新維持 5 秒，短於 60 秒的 stale timeout。

每次 poll 最多認領一個 `queued` run，並將該 run 及其現有的 attempts 轉為 `running`。然後依拓撲順序處理 `bash`、`python`、`python_branch`、`python_sensor`、`sql_execute`、`sql_check`、`sql_branch`、`sql_export`、`file_import`、`file_compress`、`http`、`http_sensor`、`sftp`、`sftp_sensor`、`sql_sensor`、`external_task_sensor`、`send_email`、`ssh` 與 `timedelta` attempts；`short_circuit`（xcom／template 模式）、`trigger_task`（節點模式 control lane）、`start`、`branch` 與 `empty` 以內聯方式評估（`short_circuit` 的 sql 模式則是可執行節點），最後將 run 標為 `success` 或 `failed`。分支 node 只會執行與其比較結果對應、標記為 `true` 或 `false` 的出邊。失敗時會寫入 log 並重試。使用 Ctrl+C 停止。

此認領機制為 worker 的 job-claim 鎖，不是 API 的 `concurrency` 鎖：worker 不會回傳 409，也不會寫入 `trigger_rejected`。認領會儲存 `worker_id` 與 `heartbeat_at`。run 執行期間，worker 會刷新 `heartbeat_at`。API 啟動時及每次 poll，heartbeat 缺失或早於 `WORKER_STALE_TIMEOUT_SECONDS` 的 `running` run 會被標為 `failed`，`cause=stale_heartbeat`。沒有自動 requeue：已經成功的 node 不會再次執行。`WORKER_STALE_REQUEUE` 會被忽略；仍然設定該變數的舊 `.env` 照樣載入。請使用 Clear 選擇要重試的 node。佇列保留在 PostgreSQL。沒有 Celery，也沒有 Redis。

空圖無法發佈；圖中沒有 node 的 run 會 failed，而不會停留在 `running`。`"operator": "start"` 的 node 會立即成功，沒有上游時最先執行。任何成功執行的節點只要輸出合法的 `XCOM {...}` JSON object 日誌行，系統即會自動將其鍵值存入 `attempt_xcom`。直接下游節點可以在 `command`、`code` 或 `sql` 中使用 `{{ xcom.<node_id>.<key> }}` 讀取一個 key。詳見 [XCom](#xcom)。

node 執行期間的 cancel 為 best-effort，依賴 `CancelWatch`：對 bash、python、ssh、timedelta 的 process group 發送 SIGTERM，並中斷執行中的 `sql_execute`。MySQL、PostgreSQL 與 Oracle 使用 driver 的 statement timeout，連線支援時再呼叫 `cancel()`。

認領一次、執行、然後結束：

```bash
python -m app.worker --once
```

## 節點層級並行與重試

節點層級並行預設開啟（`NODE_LEVEL_CONCURRENCY=1`）：新建立的正規執行與排程執行會採用節點模式，同一張 DAG 中彼此獨立的節點會分別在獨立的行程群組中執行，並受 `NODE_MAX_PARALLEL_PER_RUN`（預設 4）、`WORKER_NODE_SLOTS`（預設 4）與全域上限 `NODE_MAX_PARALLEL_GLOBAL`（預設 16）共同限制。設為 `0` 可讓新執行切回循序執行器；debug、try-run 與 dry-run 一律使用循序路徑。控制節點（`start`、`branch`、`empty`）、`trigger_task` 與 xcom／template 模式的 `short_circuit` 在節點模式下由工作流程內聯評估，不佔用執行插槽；`short_circuit` 的 sql 模式則是可執行節點。取消與逾時會終止整個行程群組；快速失敗機制會將執行標記為失敗，並取消仍在執行的同層節點。

`GET /runs/{id}` 新增 `node_mode`、`node_max_parallel`、`running_nodes`、`ready_nodes` 與 `control_nodes` 等欄位。每個 attempt 新增 `node_class`、`retry_index`、`ready`、`selected_edge`、`failure_cause` 與 `lease_expires_at`；`lease_owner` 僅供內部使用，不會對外揭露。執行詳情頁首會顯示可執行節點的 `Running N / M` 計數；控制節點顯示 `Control` 標籤；已就緒但仍在排隊的節點顯示 `Ready`；取消進行中則顯示 `Stopping N running nodes`。失敗原因會以 `Timed out` 或 `Cancelled` 呈現，不新增任何狀態列舉值。

節點可設定 `config.max_retries`（上限為 5），未設定時採用 `NODE_DEFAULT_MAX_RETRIES`（預設 0）。僅暫時性的可執行節點失敗會重試；逾時、取消、租約過期、樣板或圖形驗證錯誤，以及遭拒絕的算子，均不會重試。每次重試會建立新的 attempt 資料列，沿用相同的 `attempt_number`、`retry_index` 加一，並使用獨立的日誌檔，且與 XCom 及就緒判定相容。`config.retry_delay_seconds`（0–86400，預設 `NODE_DEFAULT_RETRY_DELAY_SECONDS=0`）為 0 時維持立即重試；在節點模式下大於 0 時，下一次 attempt 會以 `rescheduled` 建立，設定 `reschedule_at` 與 `sensor_state` 種類 `retry_backoff`，不佔用 worker 插槽，直到 `wake_due_reschedules()` 將其移回 `queued`。`config.retry_exponential_backoff`（預設 false）會在每次失敗後將等待時間倍增，並由 `NODE_RETRY_MAX_DELAY_SECONDS`（預設 3600，範圍 1–86400）封頂。取消會立即取消等待重試中的 attempt。循序執行器會以可取消的休眠等待相同延遲，但 `NODE_LEVEL_CONCURRENCY=0` 的循序模式不會顯示節點模式的等待重試 reschedule 提示；debug／try-run 預覽會略過延遲。重試次數用盡後，執行會快速失敗。

上線與回滾流程詳見 `docs/deployment.md` 的「Node-level concurrency rollout」一節；`NODE_LEVEL_CONCURRENCY=0` 是切回循序執行器的緊急開關，並行上限可逐步提高。

## Retention

有三類資料會被清理，而且僅限已完結的 run（`success`、`failed`、`cancelled`）：`attempt_xcom` 行、`logs/{dag_id}/{run_id}/{attempt_id}.log` 下的 attempt log 檔案，以及選擇啟用後的整段 run 歷史（連同其 run artifact 資料夾）。queued 與 running 的 run 一律不會被觸及。每個截止期都是獨立設定，以日為單位，`0` 代表該類資料永久保留：

- `ATTEMPT_XCOM_RETENTION_DAYS` 管理已儲存的 XCom 行（預設 30）
- `ATTEMPT_LOG_RETENTION_DAYS` 管理 attempt log 檔案（預設 30）
- `RUN_HISTORY_RETENTION_DAYS` 管理已完結 run 及其 attempts、XCom 行、依賴行、輸入檔案、schedule fires、log 目錄與 run artifact 目錄（預設 `0`，永久保留 run 歷史）

Worker 啟動時執行一次掃描，之後最多每小時一次。手動執行一次 sweep 後結束：

```bash
python -m app.worker --sweep-retention
```

列刪除以短批次進行，使單次 sweep 不會長時間鎖住整張表：每批約 500 筆 XCom 行，以及 200 個 run 連同其子資料列。sweep 為 idempotent：以相同截止期再次執行時不會找到任何資料。僅清除空資料夾的 sweep 不會寫入 audit row；刪除列、log 檔案、run 或孤立 snapshot 的 sweep 會寫入一筆 `retention_sweep` audit，記錄所有截止期與數量。空資料夾只會在 log root 之下、且僅在所屬 run 已完結時清除：queued 或 running run 的空資料夾、run id 無法讀取或資料庫中沒有對應 run row 的資料夾一律保留，dag 層資料夾與 root 本身亦保留。run 與 attempt 歷史預設保留；audit 不會被此 sweep 清理，仍由自身的清除政策管理。

當 `RUN_HISTORY_RETENTION_DAYS=N`（`N > 0`）時，sweep 會以每批 200 個為單位，選出 `finished_at` 早於 `N` 天的已完結 run。對每個選中的 run，先刪除相依的 `connection_slots`、`attempt_xcom`、`run_node_deps`、`run_input_files` 與 `schedule_fires` 資料列，再刪除該 run 的 `attempts` 與 `runs` 資料列，最後移除 `LOG_DIR` 下該 run 的目錄及其中殘留的 attempt log 檔案，以及 `OPERATOR_WORKDIR_ROOT/files/{dag_id}/{run_id}` 下的 run artifact 目錄。queued 或 running、近期、或沒有 `finished_at` 的 run 一律不會被選中。已沒有 run 引用且沒有 active task 指向的未發佈 debug／try-run snapshot 版本會在同一交易中刪除。sweep 回傳值與 `retention_sweep` audit detail 都會包含 `deleted_runs`、`deleted_dag_versions`、`run_dirs_removed` 與 `run_history_cutoff`。保留中 run 的 artifact 資料夾仍可從 run 頁面的 Artifacts 分頁（`GET /runs/{id}/artifacts`，需要 `task.download_artifacts` 權限）取得；worker 的 run 目錄清理只會移除已無 run row 的孤立資料夾與無效符號連結。

XCom 行過期之後，僅重跑下游 node 的 Clear 會以 `xcom missing: <node>.<key>` 失敗，情況與從未儲存過值的 run 相同。log 檔案過期之後，run 頁面仍然會列出該 attempt，但其 log 開啟後為空。

## Frontend

在 `frontend/`：

```bash
npm install
cp .env.example .env.local
npm run dev
```

開發伺服器於 [http://127.0.0.1:43123](http://127.0.0.1:43123) 監聽。`/` 顯示 Dashboard；`/api-docs` 為公開頁面，其他主控台路由均需要 session。

`frontend/next.config.ts` 允許 `127.0.0.1` 開發來源。若缺少此設定，Next.js 會封鎖該 host 的 hot reload，頁面會停留在 server-rendered 外殼。其他你使用的 hostname 需加入 `allowedDevOrigins`。

| 路徑 | 頁面 |
| --- | --- |
| `/login` | 本地 admin、本地使用者或 LDAP 登入 |
| `/` | Dashboard：時間範圍篩選、KPI、圖表與任務摘要 |
| `/tasks` | 任務工作區，含可收合的 Tasks explorer 與任務詳情 |
| `/tasks/[id]` | 單一任務的工作區 |
| `/tasks/[id]/design` | 獨立 React Flow 設計器 |
| `/runs` | Runs 與 Node Runs 列表，附有界時間篩選 |
| `/runs/[id]` | Run 詳情：attempts、DAG 快照、日誌、XCom 與 artifacts |
| `/connections` | Data sources、hosts、HTTP connections 與 SMTP connections |
| `/variables` | 集中式任務、團隊與全域變數 |
| `/operator-guide` | 應用內 Operator Guide，涵蓋全部 23 個內建算子與 `start` |
| `/api-docs` | 公開 Integration API 參考文件與 Global Admin 完整 schema |
| `/audit` | Audit Log 檢視；Global Admin 會被重新導向 Admin → Audit Log |
| `/admin` | Admin 分頁：Users、Teams、Roles、Folders、Appearance、API Clients、API Docs、Plugins、Audit Log、System Health |

## Run slice

狀態轉換一律透過 `transition_run`。除 attempt 專屬的 `rescheduled` 與 `skipped` 外，一個 run 與其 attempts 共用同一個 run 狀態。

```text
queued → running → success | failed | cancelled
queued → cancelled
```

success 與 failed 僅能在 `running` 狀態達成。cancel 僅能從 `queued` 或 `running` 發起，該請求會將 run 設為 `cancelled`。run 狀態集合只有 `queued`、`running`、`success`、`failed` 與 `cancelled`；attempt 另有 `rescheduled` 與節點層 `skipped`。當所有節點皆為 `success` 或 `skipped` 時 run 結算為 `success`，而真正的 Cancel 仍會將節點標為 `cancelled`。`cancelling`、`cancel_requested`、`try_cancel` 與 `cancel_failed` 不是狀態。從 `queued` cancel 會釋放一個 worker 尚未認領的 concurrency 名額。從 `running` cancel 為相同的直接轉換。`CancelWatch` 會察覺 run 不再是 `running`，然後以 best-effort 方式停止進行中的工作：對 bash、python、ssh、timedelta 的算子 process group 發送 SIGTERM，對 `sql_execute` 的 SQL 連線在 driver 支援時呼叫 `cancel()`。Run 詳細資料的 Cancel 按鈕僅在狀態為 `queued` 或 `running` 時顯示。其 loading spinner 會跟隨該 HTTP 請求。

### Mark Success 與 skipped attempt

`POST /runs/{id}/mark-success`（`Mark Run Success`）僅作用於 Run 層級：它只將頂層 run row 標記為 `success`，並記錄 `marked_success_by` 與 `marked_success_at`。所有節點 attempt 均保留真實狀態、時間與標記中繼資料；不會執行任何算子，也不會將下游節點排入佇列。`POST /runs/{id}/nodes/{node_id}/mark-success`（`Mark Node Success`）只標記單一節點 attempt，並僅在全部節點皆為 `success` 或 `skipped` 時重新結算 run，同樣不會派發下游節點。兩個端點均要求 `task.mark_success`，僅接受已完結的正式 run（`queued` 或 `running` 回傳 409；debug、try-run 與 dry-run 會被拒絕），並各自寫入一筆 `mark_success` audit row。手動標記的成功會在全站以琥珀色 `Manual` 徽章顯示（run 詳情、run 列表、任務歷史、Node Runs、DAG 畫布與 Dashboard）。Dashboard 回應提供 `marked_succeeded`；當範圍內有任何成功 run 為手動標記時，Total runs KPI 提示文字為 `X succeeded · Y marked`，任務摘要亦會加上 `· N marked`。

節點層 `skipped` 是僅限 attempt 的狀態（run 不會採用此狀態）：分支排除、trigger rule 略過、`soft_fail` 感測器逾時，以及 `TaskSkipException` 均結算為 `skipped`；略過的節點不視為失敗，也不會觸發告警。Python、Python Branch 與 Python Sensor 腳本可 `from taskops import TaskSkipException` 並 raise 它以略過節點，重試次數為 0；attempt log 會記錄 `skipped: <reason>`，若原因為 `None` 或空白，則記錄預設文案 `skipped: skipped by operator`（絕不會是 `skipped: None`）。

任務的 `concurrency` 為同時正式 run 的上限。新任務預設為 `1`。`POST /dags/{id}/trigger` 使用 transaction-scoped PostgreSQL advisory lock。當 queued 或 running 的正式 run 已達上限時，處理器會 commit 一筆 append-only 的 `trigger_rejected` audit row（`reason` 為 `concurrency`），然後回傳 `409`：

```json
{
  "detail": {
    "message": "concurrency conflict",
    "holder": {"run_id": 1, "status": "queued", "triggered_by": "admin"}
  }
}
```

debug、try-run 與 dry-run 不計入 `concurrency`。`PATCH /dags/{id}` 帶 `{"concurrency": N}` 可以變更上限（`N >= 1`）。仍然具有 `single_run` 的資料庫，無論 `true` 或 `false` 都會遷移為 `concurrency = 1`。

存取遵循統一模型：LDAP 使用者必須獲 LDAP 白名單允許（否則拒絕），全域管理員由 `user_identities.is_global_admin` 識別，所有非管理員資源存取透過 Teams 加上 Folder／Task ACL 授予（未授權時預設拒絕）。`LOCAL_ADMIN_USERNAME` 為唯一的本地緊急管理員。任務權限透過 15 項原子權限與 4 個內建系統 Role（`Viewer`、`Runner`、`Operator`、`Editor`）管理；API Client 可綁定至任一 Role（預設為 `Runner`），且僅能對明確授權的任務操作。不再使用 LDAP 群組角色映射。

業務 audit 寫入維持 insert-only。ORM 事件與 PostgreSQL trigger 會拒絕 `UPDATE` 與 `DELETE`。admin 可以 `DELETE /audits/{id}`，或以 `{"before": "<iso timestamp>"}` 呼叫 `POST /audits/purge`。該路徑會為該語句設定 `audit_purge_guard.flag`，然後清除它。其他角色會收到 403。Audit Log 預設為 `Last 7 days`，僅提供 `Last 24 hours`、`Last 7 days`、`Last 30 days` 與 `Custom`（沒有 `All`），並在前後端一致強制 90 日上限；`GET /audits/facets` 僅限 admin，且與 `GET /audits` 使用相同的有界時間窗。

## List pages

`GET /runs`、`GET /audits`、`GET /dags/{id}/runs`、`GET /dags/{id}/debug-runs` 與 `GET /dags/{id}/dry-runs` 各回傳一頁。每條路由的查詢參數皆相同：

| 參數 | 意義 |
| --- | --- |
| `limit` | 每頁數量。預設 `50`。最小 `1`。最大 `200`。其他值回傳 HTTP 422。 |
| `offset` | 跳過多少筆符合的 row 才開始本頁。預設 `0`。最小 `0`。 |

正文包含 `items`、`total`、`limit`、`offset` 與 `has_more`。`items` 保留與先前相同的欄位。`total` 計算所有符合 caller filter 的 row，包括其他頁面的 row。當 `offset + len(items)` 小於 `total` 時，`has_more` 為 true。`offset` 超出結尾會回傳 `items: []`，並附上該 `total` 與 `has_more: false`。

Run 以最新者優先（`id` 倒序）。Audit 亦以最新者優先（`id` 倒序）。非 admin 的 audit 頁面僅包含該使用者自己的 row，`total` 亦只計算這些 row。列表 payload 不包含 `worker_id`、`heartbeat_at` 或 `requeue_count`。

在這些列表路由中，`offset` 為 row 跳過數。`GET /runs/{id}/attempts/{attempt_id}/log` 仍然使用 `offset` 作為單一 log 檔案的 byte index。

`GET /audits` 與 `GET /audits/facets` 接受 `from` 與 `to` 時間界線。兩者皆省略時預設為最近 7 日，而非掃描整張表；僅提供 `from` 的預設範圍在回顧不超過 90 日時會被接受，明確範圍允許恰好 90 日，而僅提供 `to`、起訖反轉或超過 90 日的範圍會回傳 422。Audit Log 介面會將所選預設或自訂範圍保存在 URL，並阻擋超過 90 日的自訂範圍。

驗證契約：路徑參數與整數 id 查詢參數（`folder_id`、`version_id`、`dag_version_id`）中的正整數資源 id 採用 PostgreSQL INT4 範圍 `1 .. 2,147,483,647`（查詢參數 `offset` 允許 `0 .. 2,147,483,647`）；路徑 id 為 `0`、負數或超過 `2,147,483,647` 時一律回傳 HTTP 422。`GET /runs`、`GET /node-runs`、`POST /node-runs/batch-clear` 的 `started_from`／`started_to` 範圍，以及 `GET /audits`、`GET /audits/facets` 的 `from`／`to` 範圍，於僅提供 `to`、起訖反轉、超過 90 日或極端時區偏移導致 UTC 轉換溢位時，一律回傳 HTTP 422；省略界線時維持各自既有的預設行為。

Clear 不會讀取 `pass_output_to_downstream`，也不會執行算子。成功節點的 XCom 值會自動寫入該 run 的 `attempt_xcom` 表。Clear 會保留其未重新規劃的節點資料列，因此僅重跑下游時仍然可以讀取已成功上游 attempt 的 `{{ xcom.<upstream>.<key> }}`。被重新規劃的節點資料列會在再次執行之前刪除，因此新的輸出會取代舊值，不再輸出的 key 亦不會殘留。

當狀態為 `queued` 或 `running` 時，Clear 會被拒絕。對話框預設為級聯下游，該選項可以關閉。確認文字必須完全等於 `I understand there is no automatic rollback, and I confirm.`

`POST /runs/{id}/clear` 保留相同的 `run_id`。它會將所有現有 attempt 標記為唯讀、追加新的 `queued` attempts，並將 run 重新開啟為 `queued`，使 worker claim 鎖可以接手。`transition_run` 仍然無法將終態轉回 `queued`。舊 attempts 保持其原有狀態；ORM 事件與 PostgreSQL trigger 會拒絕之後的更新。Audit action 為 `clear`。被拒絕的 clear 會 commit `clear_rejected`，run 維持不變。

級聯會在該 run 的 dag version 上走訪 `nodes[].id` 與邊的 `source`／`target`。開關開啟（預設）時，start node 與所有拓撲後代都會重新嘗試。開關關閉時僅重新嘗試 start。省略 `node_id` 時，start 即為每一個 root。若圖具有 cycle、邊缺少端點，或有 node 但沒有 root，整個 clear 會被拒絕。

## Exercise

在 `backend/` 啟動 virtualenv：

```bash
pytest
python scripts/exercise_concurrency.py
python scripts/exercise_clear.py
python scripts/exercise_operators.py
```

`exercise_concurrency.py` 會對一個隔離的 PostgreSQL schema 印出正常路徑與 409 衝突。演練腳本預設使用 `docker-compose.live-sql.yml` 的 PostgreSQL 伺服器；設定 `EXERCISE_DATABASE_URL` 可指向其他位置。`exercise_clear.py` 會印出級聯 clear、確認文字被拒、queued 被拒，以及一個令整個 clear 被拒的 cycle。`exercise_operators.py` 會印出 bash 接 sql_execute 成功、bash 失敗令下游 node 被取消、python 接 ssh 成功、timedelta 等待令下游 node 可以執行，以及一個在下游 node 執行之前中斷 timedelta 的 cancel。

對位於 8765 port 的實際 API，請先登入。第一次啟動之前設定 `LOCAL_ADMIN_PASSWORD`，使 API 可以將一個本地 admin 的密碼 hash 寫入資料庫。之後再修改該變數不會重設 hash。空白資料庫的第一個 dag 與 run 為 id 1：

```bash
curl -s -X POST http://127.0.0.1:8765/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"change-me"}' | tee /tmp/login.json

TOKEN=$(python -c 'import json; print(json.load(open("/tmp/login.json"))["token"])')

curl -s -X POST http://127.0.0.1:8765/dags \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"demo","concurrency":1}'

curl -s -X POST http://127.0.0.1:8765/dags/1/versions \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"definition":{"nodes":[{"id":"n","operator":"bash","config":{"command":"echo hello"}}],"edges":[]}}'

curl -s -X POST http://127.0.0.1:8765/dags/1/trigger \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{}'

curl -s -o /tmp/conflict.json -w '%{http_code}\n' \
  -X POST http://127.0.0.1:8765/dags/1/trigger \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{}'
```

第二次 trigger 會印出 `409`。`/tmp/conflict.json` 會包含 holder。以 `{"nodes":[],"edges":[]}` 呼叫 `POST /dags/1/versions` 會回傳 `400` 與 `empty graph cannot be published`。沒有已發佈版本的任務，`POST /dags/{id}/trigger` 會回傳 `400` 與 `This task is unpublished. You can only edit, debug, and dry-run it.`。然後：

```bash
python -m app.worker --once
curl -s http://127.0.0.1:8765/audits \
  -H "authorization: Bearer $TOKEN"
```

Worker 會執行 bash node，並將 run 1 轉為 `success`。之後再次 trigger 會被接受。`GET /audits` 會包含衝突時的 `trigger_rejected`。Audit 沒有 update 或 delete 路由。

`POST /dags/{id}/debug` 帶 definition 會排入一個 debug run，但不會發佈該 definition。Debug run 不會出現在 `GET /runs` 與 `GET /dags/{id}/runs`。`GET /dags/{id}/debug-runs` 會列出它們。

`POST /dags/{id}/versions` 會發佈新版本（版本號為該 DAG 所有版本 row 含未發佈 debug、dry-run 與 try-run snapshot 的 `MAX(version) + 1`），並接受 `set_active`（預設 `true`）。當 `set_active: true` 或任務尚無 active 版本時，新版本會成為 active；第一個已發佈版本即使 `set_active: false` 仍會成為 active。`set_active: false` 且已有 active 版本時，active 版本維持不變。回應為 `{id, dag_id, version, is_active}`。`GET /dags/{id}` 會包含 `next_version`，即下一次發佈實際會取得的版本號。`POST /dags/{id}/versions/{version_id}/activate` 可將 active 版本切換至任何已發佈、未歸檔且非空的版本（切換與回滾），不需取得 Design lease，要求任務上的 `task.publish` 權限，回應為 `is_active: true` 的版本 payload，並寫入 action 為 `version_activated` 的 audit row（`resource_type: "dag"`，detail 包含 `dag_id`、`dag_version_id`、`version`、`previous_active_version_id`）。已歸檔版本會被拒絕，回傳 HTTP 400 `version is archived`；未發佈 snapshot 回傳 HTTP 400 `This version is not published and cannot be run formally. You can debug or dry-run it.`；空圖回傳 HTTP 400 `empty graph cannot be activated`。Service account 會被拒絕，回傳 HTTP 403 `forbidden`。`POST /dags/{id}/trigger`、`POST /dags/{id}/debug`、`POST /dags/{id}/try-run` 與 `POST /dags/{id}/dry-run` 皆接受 `dag_version_id`。省略它（或未帶 `definition`）時，呼叫使用 active 已發佈版本；僅在沒有可用的 active 版本時（舊資料 `active_version_id` 為空，或指標失效、已歸檔、空圖）才會 fallback 至最新已發佈、未歸檔且非空的版本。明確指定已歸檔的 `dag_version_id` 會回傳 HTTP 400 `version is archived`；未發佈 snapshot 用於正式 trigger 會回傳 HTTP 400 `This version is not published and cannot be run formally. You can debug or dry-run it.`。帶 `definition` 但未帶 `dag_version_id` 的 debug、dry-run 或 try-run 會以當下版本號建立未發佈 snapshot，不會發佈它。`GET /dags/{id}/versions` 會依新至舊列出已發佈版本，包括已歸檔的 row，並以 `is_active` 標示 active 版本（service account 回應不含 `definition`）。已歸檔版本仍然可見，但不能被選取執行或啟用。`POST /dags/{id}/versions/{version_id}/archive` 會將已發佈且非 active 的版本標記為 archived，row 與其 run 仍然保留。歸檔 active 版本會被拒絕，回傳 HTTP 400 與 detail `The active version cannot be archived.` 對同一個 id 再次歸檔會維持 archived；沒有 unarchive；未發佈 snapshot 會回傳 HTTP 400 `This version is not published and cannot be run formally. You can debug or dry-run it.` 該版本已有的 run 仍然會出現在 `GET /runs`、`GET /dags/{id}/runs`、`GET /dags/{id}/debug-runs`、`GET /dags/{id}/dry-runs` 與 `GET /runs/{id}`。帶 `dag_version_id` 的 debug 呼叫會執行該版本，不會插入另一個版本。同時送出 `definition` 與 `dag_version_id` 時，以 version id 為準。Runner、operator、viewer、沒有 `task.select_version` 的自訂角色，以及 service account 都鎖定只能使用 active 版本：`GET /dags/{id}` 會回報 `can_select_version: false`，而 `POST /dags/{id}/trigger` 帶其他 `dag_version_id` 會回傳 HTTP 403 `Only admins and editors can run a non-active version.`。Global admin、舊有 developer 角色，以及在該任務上具有有效 `task.select_version` 的角色（`can_select_version: true`）可以 trigger 任何已發佈且未歸檔的版本。Service account 呼叫 `POST /dags/{id}/trigger` 時必須明確送出 `dag_version_id`（省略會回傳 HTTP 400 `dag_version_id is required`），且只能送 active 版本 id；呼叫 `POST /dags/{id}/versions/{version_id}/activate` 會回傳 HTTP 403 `forbidden`。

`POST /dags/{id}/try-run` 會排入一個單一算子 node 的 debug run。正文為 `{"node_id":"n"}`，加上 `definition`（畫布）或 `dag_version_id` 其中一個。start node 會被拒絕（`start node cannot be try-run`）。該 run 為未發佈，會由 `GET /dags/{id}/debug-runs` 列出，亦不計入 `concurrency`。run 上的 `try_node_id` 即為該 node。

Clear 一個已完結的 run，預設級聯下游：

```bash
curl -s -X POST http://127.0.0.1:8765/runs/1/clear \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"confirm_text":"I understand there is no automatic rollback, and I confirm.","cascade":true}'
```

回應會保留 run id 1，並將其轉回 `queued`。具有 node 的版本會依拓撲順序重新嘗試這些 node；`{"cascade":false}` 僅重新嘗試 roots。邊具有 cycle 的版本會回傳 `400` 與 `downstream_traversal_failed`，寫入 `clear_rejected`，run 維持不變。

## 原子權限與系統角色（RBAC，15 項原子權限）

TaskOps 採用 15 項原子權限進行任務層級存取控制，於 **Admin → Roles** 內分為兩組顯示：

- **Tasks（7）**：`task.view`（View tasks & runs）、`task.trigger`（Run task）、`task.select_version`（Choose run version）、`task.edit`（Edit design & settings）、`task.publish`（Publish & manage versions）、`task.delete`（Delete task）、`task.manage_access`（Manage task access）
- **Runs（8）**：`task.view_dag`（View run DAG）、`task.view_node_runs`（View node runs）、`task.view_logs`（View technical logs）、`task.view_xcom`（View XCom outputs）、`task.download_artifacts`（Download artifacts）、`task.cancel`（Cancel runs）、`task.clear`（Clear & rerun nodes）、`task.mark_success`（Mark runs / nodes success）

`task.view_dag` 控制 run 圖形結構的可見性，`task.view_node_runs` 則獨立控制 Node Runs 的存取。未持有 `task.view_dag` 的人類呼叫者所取得的 run payload 會移除 DAG definition 與節點層 attempts，日誌會合併為中性的 run-output 輸出，artifact 列表亦不顯示節點歸屬。Runs 頁面的 **Node Runs** 分頁與分頁切換列在未持有 `task.view_node_runs` 時完全隱藏（直接存取 `?tab=node-runs` 會回退至 Task Runs），`GET /node-runs` 僅列出呼叫者具備 `task.view_node_runs` 的任務（無任何授權時為空清單），指定未授權的 `dag_id` 時回傳 `403`。兩項權限在 `Viewer` 與 `Runner` 預設關閉，在 `Operator` 與 `Editor` 預設開啟。

4 個內建系統 Role 及其預設權限：

- **Viewer**：`task.view`、`task.download_artifacts`
- **Runner**：`task.view`、`task.download_artifacts`、`task.trigger`
- **Operator**：`task.view`、`task.view_dag`、`task.view_node_runs`、`task.download_artifacts`、`task.view_xcom`、`task.view_logs`、`task.trigger`、`task.cancel`、`task.clear`、`task.mark_success`
- **Editor**：Operator 的全部權限，另加 `task.select_version`、`task.edit`、`task.publish`

API Client（Admin → API Clients）透過 `role_id` 各自綁定一個獨立的 Role row；建立時省略 `role_id` 則預設為 `Runner`。API Client 僅會對明確授權的任務即時套用所綁定 Role 的權限，變更 Role 會在下一次請求立即生效。`GET /roles` 會回傳 `in_use` 與 `usage_counts`（`tasks`、`folders`、`service_accounts`）。於 Admin → Roles 中，`In use` 數量可點擊開啟唯讀的 `Role usage` 對話框，每列的動作選單亦提供 `View usage`；`GET /roles/{id}/usage` 會回傳綁定的任務、資料夾與 API Client，刪除仍在使用中的 Role 會回傳 `409` 並列出綁定的 API Client 名稱。

Global Admin 可透過 `PATCH /roles/{id}` 修改 4 個內建系統 Role 的權限勾選（嘗試改名回傳 `409` `system role name cannot be changed`，刪除維持 `409` `system role is protected`）。當系統 Role 權限異於預設值時，`GET /roles` 會回傳 `default_permissions` 與 `is_customized: true`，介面亦會顯示 **Customized** 徽章與 **Reset** 按鈕（呼叫 `POST /roles/{id}/reset` 並寫入 `role_reset` 稽核紀錄）。`ensure_system_roles` 會透過 `system_settings` 的 `rbac_atomic_permissions_version`（現行值為 `4`）執行一次性冪等升級：v1→v2 為舊有 8 權限系統 Role 與自訂 Role 執行回填，v2→v3 為 `Operator` 與 `Editor` 加入 `task.view_dag` 並回填已持有相關權限的自訂 Role，v3→v4 為 `Operator` 與 `Editor` 加入 `task.view_node_runs`，並為已持有 `task.view_dag`、`task.clear`、`task.mark_success`、`task.edit` 或 `task.view_logs` 的自訂 Role 回填該權限。標記達到 v4 後，重啟服務或呼叫 `GET /roles` 均不會覆寫管理員的自訂權限。Alembic `0010_service_account_role_id` 會遷移舊有 `Service Account` 系統 Role：若原 Role 維持預設權限，其 API Client 改綁定至 `Runner`；若該 Role 已被自訂，則轉為一般自訂 Role；全新資料庫只會建立 4 個人類系統 Role。

Admin 採用統一的單層分頁佈局（Users、Teams、Roles、Folders、Appearance、API Clients、API Docs、Plugins、Audit Log、System Health），`+ Add user` 開啟單一對話框並提供 LDAP 與 Local 切換。任務工作區的 Tasks explorer 提供可搜尋、可收合的資料夾與任務導覽，並包含重新整理與 New 選單。

## Operators

一個 node 的格式如下：

```json
{
  "id": "load",
  "operator": "sql_execute",
  "pass_output_to_downstream": false,
  "config": {"data_source": "warehouse", "sql": "SELECT 1"}
}
```

`bash` 的 config 為 `{"command": "echo hello"}`。可選的 `env`、`timeout_seconds` 與 `keep_working_directory` 適用於 bash。超過 `OPERATOR_TIMEOUT_MAX_SECONDS` 的 timeout 會以上限執行。bash 與 python 執行時僅具有 `PATH`、`HOME`、`LANG`、`LC_ALL`、`TMPDIR`、`TZ`、`USER` 與 node 的 `env`，並受 `OPERATOR_RLIMIT_AS_BYTES`、`OPERATOR_RLIMIT_NOFILE`、`OPERATOR_RLIMIT_FSIZE_BYTES` 限制，另加由 node timeout 得出的 CPU 限制。超過其中一項限制的程序會以 `resource limit exceeded` 失敗。算子亦會取得 `RLIMIT_NPROC`（`OPERATOR_MAX_PROCS`，預設 256，`0` 停用），以限制單一任務內的 fork bomb；預設值只在算子切換至專用的 `OPERATOR_RUN_AS_USER` 帳號時套用，而明確設定的非預設值一律生效。沒有 `keep_working_directory` 時，程序會在 `OPERATOR_WORKDIR_ROOT` 之下的臨時資料夾執行，attempt 結束時刪除。具有該設定時，資料夾為 `{root}/{task id}/{node id}` 並保留。已儲存的 `cwd` 會被忽略。這不是檔案系統 jail：root 以外的絕對路徑仍然可以使用。`sql_execute` 亦接受 `timeout_seconds`。Data source 透過 `POST /data-sources` 建立。密碼在儲存之前會以 `CREDENTIAL_KEY` 加密。API 永遠不會回傳它。只有後端會解密，而且僅在開啟連線時。算子不會讀取 ciphertext 或明文密碼。

`sql_execute` 可以開啟 MySQL、PostgreSQL 或 Oracle。對可選 Compose 伺服器的真實 MySQL 或 PostgreSQL `SELECT 1` 說明於 [Live MySQL and PostgreSQL](#live-mysql-and-postgresql)。CI 會從 `docker-compose.live-sql.yml` 啟動這些伺服器，並以 `LIVE_SQL=1` 執行 pytest。Oracle 不在該 smoke 的範圍。Data source 的 `driver` 選擇客戶端：MySQL（PyMySQL）、PostgreSQL（psycopg）、Oracle（python-oracledb，預設 Thin mode；Oracle 11g 可透過 `ORACLE_CLIENT_LIB_DIR` 啟用 Thick mode）。空的 driver 會由 JDBC subprotocol 推斷。URL subprotocol 必須與所選 driver 相符。PostgreSQL 接受 `jdbc:postgres:`。範例：`jdbc:mysql://host:3306/database`、`jdbc:postgresql://host:5432/database`、`jdbc:oracle:thin:@//host:1521/service` 與 `jdbc:oracle:thin:@host:1521:ORCL`。不支援的 driver 或 subprotocol 會令該 attempt 與連線測試以清晰的英文錯誤失敗。儲存 driver 時，不相符會回傳 HTTP 422。`POST /data-sources` 會拒絕不是 `jdbc:<subprotocol>:<subname>` 的 URL。`POST /data-sources/{id}/test` 與 `POST /hosts/{id}/test` 會為 developer 與 admin 檢查連線。正文為 `{"ok": true}` 或 `{"ok": false, "error": "..."}`，不包含密碼或私鑰。`DELETE /data-sources/{id}` 與 `DELETE /hosts/{id}` 會在沒有非歸檔任務版本再指名該連線時移除它。版本透過任何算子（包括巢狀欄位）上任何 `data_source` config 欄位指名 data source，並透過任何 `host` config 欄位指名 host。未發佈的 debug snapshot 不算歸檔，因此仍然阻止刪除。已歸檔版本不會。若仍有版本指名該連線，回應為 HTTP 409，`detail.tasks` 會列出每個引用任務的 `id` 與 `name`。該 row 保留。

`python` 的 config 預設為 inline：`{"mode": "inline", "code": "print(1)"}`。若要改為執行已掛載的腳本，請設定 `{"mode": "file", "script": "etl/daily_sync.py", "args": ["--date", "{{ var.run_date }}"]}`。腳本路徑必須相對於 `PYTHON_SCRIPTS_DIR`（預設為 `/scripts`）；絕對路徑、`..`、非 `.py` 檔案、不存在的檔案，以及解析後位於根目錄之外的符號連結，都會在直譯器啟動前被拒絕。Docker stack 會將 `PYTHON_SCRIPTS_HOST_DIR`（預設為 `./python-scripts`）以唯讀方式掛載至該處。Inline 原始碼會在獨立隔離的直譯器（`python -I`）中由 stdin 執行；腳本則以獨立程序執行，且其所在目錄會加入匯入路徑。兩者都會接收直接上游的 XCom JSON 作為 `TASKOPS_XCOM_JSON`，以及直接下游 id 作為 `TASKOPS_DOWNSTREAM_IDS`。可選的 `env`、`timeout_seconds` 與 `keep_working_directory` 與 bash 相同。Cancel 會終止 process group。

`python_branch` 是一個可執行的 Python 節點，會選擇直接下游節點，而不是跟隨 `true`／`false` 標籤。它接受與 `python` 相同的 `mode`、`script`、`args`、`env`、`timeout_seconds` 與 `keep_working_directory` 欄位。其程式碼會輸出一個 `BRANCH` 標記：`BRANCH "load_users"` 選擇一個子節點，`BRANCH ["load_a", "load_b"]` 選擇多個子節點並行執行，`BRANCH []` 則略過所有子節點。每個 id 都必須是直接下游節點；未知或非直接的 id、無效 JSON，或缺少標記，都會使該節點失敗。決策會儲存在 attempt 的 `selected_nodes`；未被選取的下游節點會轉為 `skipped`，而正常的 `XCOM` 行仍會將值發佈給被選取的子節點。Python、Python Branch 與 Python Sensor 腳本亦可 `from taskops import TaskSkipException` 並 raise 它以略過節點而不重試（重試次數為 0），原因會記錄為 `skipped: <reason>`；若原因為 `None` 或空白，則記錄預設文案 `skipped: skipped by operator`（絕不會是 `skipped: None`）。

`ssh` 的 config 為 `{"host": "edge", "command": "echo hi"}`。`host` 為 `POST /hosts` 的 host 名稱或 id。密碼與私鑰在儲存之前會以 `CREDENTIAL_KEY` 加密。API 永遠不會回傳它們。只有後端會解密，而且僅在啟動 ssh 時。兩者皆儲存時，會使用私鑰。ssh 算子不會讀取 host row 或明文。可選的 `timeout_seconds` 適用。Cancel 會終止 ssh process group。

`/data-sources` 與 `/hosts` 的 `POST` 與 `PATCH` 接受 `extra`，一個 JSON object。固定欄位維持原狀。`extra` 不會取代它們。省略它，或在 PATCH 時送出 null，連線行為與之前相同。無效 JSON、非 object，或 wired key 類型錯誤會回傳 422。未知 key 會被儲存與回傳。請勿將密碼或私鑰放入 `extra`；API 會回傳該 object。Connections 頁面會同時編輯常用 key 與原始 JSON。

Wired key 會在 worker 或連線測試開啟連線時讀取。其他 key 僅會被持久化。

| Key | MySQL | PostgreSQL | Oracle | SSH |
| --- | --- | --- | --- | --- |
| `connect_timeout` | PyMySQL `connect_timeout`。預設 30。 | psycopg `connect_timeout`。預設 30。低於 2 秒的值會被 driver 提升至 2。 | python-oracledb `tcp_connect_timeout`。預設 30。 | `ssh -o ConnectTimeout`。未設定時使用 `timeout`。兩者皆未設定時，測試會等待 5 秒，任務執行則不設定 ConnectTimeout。 |
| `timeout` | 沒有 `connect_timeout` 時與其相同。 | 沒有 `connect_timeout` 時與其相同。 | 沒有 `connect_timeout` 時與其相同。 | 沒有 `connect_timeout` 時與其相同。 |
| `ssl` | Boolean。`true` 要求 TLS 但不驗證憑證。`false` 停用 TLS。未設定時維持 preferred mode。憑證路徑僅會儲存。 | Boolean。`true` 設定 `sslmode=require`。`false` 設定 `sslmode=disable`。未設定時使用 driver 預設值。 | Boolean。Thin mode 中 `true` 會傳入預設 TLS context；Thick mode 會設定 `protocol="tcps"`（不會傳入 `ssl_context`）。`false` 與未設定使用純 TCP。`extra` 中的 Wallet 路徑僅會儲存（Thick mode 請改設 `ORACLE_CLIENT_CONFIG_DIR`）。 | Boolean。預設與 `true` 維持 `StrictHostKeyChecking=accept-new`。`false` 設定 `StrictHostKeyChecking=no`。SSH 沒有 TLS。 |
| `proxy_jump` | 僅儲存。 | 僅儲存。 | 僅儲存。 | OpenSSH jump host（`host`、`user@host` 或 `host:port`），以 `ssh -J` 傳入。未設定代表直連。 |
| `proxy` | 僅儲存。 | 僅儲存。 | 僅儲存。python-oracledb 具有 `https_proxy`，而此自由格式字串不會傳入。 | 僅當其為 host 字串且 `proxy_jump` 未設定時，才會作為 jump host 使用。其他形式僅會儲存，不會套用。 |

每個 Data Source 與每個 Host 都具有 **Max concurrency**（`max_concurrency`），一個至少為 1 的整數。留空則使用平台預設值（`CONNECTION_MAX_CONCURRENCY_DEFAULT`，10）。`sql_execute` node 會在其 Data Source 上佔用一個名額。具有非空白 command 的 `ssh` node 會在其 Host 上佔用一個名額。名額跨所有真正開啟連線的 run 種類計算：formal、debug 與 try-run。Dry-run、連線測試與 queued run 不佔用名額。

當所有名額皆被佔用時，該 node 會無限等待，沒有 timeout。Run 詳細資料與設計畫布會在 node 上顯示 **Waiting for connection**，加上 `Connection "warehouse" is busy (10/10), waiting for a free slot…`。`GET /runs/{id}` 會於 `attempts[].connection_wait.message` 攜帶相同句子，attempt log 亦會記錄它。run 中其他上游已完成的 node 會繼續執行。等待中的 node 以最舊者優先處理。若 debug 請求的 node 開始等待，回應為 run 仍然 `running`，畫布會繼續輪詢。

URL 上的 JDBC 查詢參數會作為 URL 的一部分儲存，不會套用為 driver 選項。非 boolean 的 `ssl` 值僅會儲存，不會套用。MySQL 設定 `max_execution_time`，PostgreSQL 設定 `statement_timeout`，Oracle 在 `sql_execute` 執行時設定 `call_timeout`。PyMySQL 沒有連線 `cancel()`，因此取消進行中的 MySQL statement 依賴該 session 限制。

`timedelta` 的 config 為 `{"seconds": 1}`。`seconds` 為大於或等於零的數字。Worker 會在自己的 process group 中睡眠該段時間，然後將 attempt 標記為成功。可選的 `timeout_seconds` 適用：長於 timeout 的等待會被終止，attempt 失敗。Cancel 會終止 process group，不會讓剩餘的等待完成。缺失、負數或非數字的 `seconds` 會令 attempt 失敗。

`branch` 的 config 為 `{"left_node": "up", "left_field": "row_count", "op": "==", "right": 0}`。`left_node` 為直接上游 node。`left_field` 為該 node 發佈的其中一個 key，例如 `row_count`、`ok` 或 `status`。`op` 為 `==`、`!=`、`>`、`>=`、`<`、`<=` 其中之一。`right` 為 JSON 數字、字串或 boolean。該 node 具有兩條出邊，標記為 `true` 與 `false`。比較結果會選擇要執行的邊。缺失欄位、null 或類型不符會令 node 失敗，不會執行 false 邊。只有 JSON `true` 與 `false` 是 boolean。`1` 與 `"true"` 皆不是 true。發佈與 debug 會拒絕沒有這兩個 label 的 branch。

Worker 會為每個執行過的 attempt 寫入 `logs/{dag_id}/{run_id}/{attempt_id}.log`。行格式、level 與算子訊息僅在 [docs/attempt-log-standard.md](docs/attempt-log-standard.md) 定義。

寫入每一行之前，`LogMasker` 會把已登錄的祕密（連線密碼、私鑰行、敏感 input 與祕密集中式 Variable）替換成 `***`。少於 4 個字元（`_REDACT_MIN = 4`）的祕密只有在整行去空白後就是該值時才會遮蔽；嵌在較長行內的出現不會被遮蔽。

`GET /runs/{id}/attempts/{attempt_id}/log?offset=0` 會續讀該檔案。`offset` 為 byte index，不是行 index。JSON 正文包含 `content`、`next_offset` 與 `eof`。`content` 為該切片的 UTF-8 文字。`next_offset` 為下一個 byte index。當 `next_offset` 位於檔案目前結尾時，`eof` 為 true。不在結尾的切片會停在 UTF-8 字元邊界。Run 詳細資料的 log 對話框會輪詢 `next_offset` 並附加，因此不會重讀前綴。當 attempt 仍然為 queued 或 running 時，對話框在 `eof` 之後會繼續輪詢，以防檔案繼續增長。對話框會解析相同的行：具有前綴的行會顯示時間戳、level chip 與訊息；沒有前綴的行僅顯示訊息。

`GET /runs/{id}/attempts/{attempt_id}/log?download=true` 會回傳檔案的原始內容（`text/plain`），並忽略 `offset`。下載的內容與對話框解析的內容相同，不會另行渲染。

Trigger 仍然會記錄一個 run-level attempt。當圖具有 node 且 run 尚未有任何 node attempts 時，worker 會為每個 node 追加一個 attempt（Clear 本身亦會如此做）。

### Oracle 11g（Thick Mode）

`python-oracledb` 預設以 **Thin mode** 執行（支援 Oracle Database 12.1+）。舊版 **Oracle 11g** 在 Thin mode 會回傳 `DPY-3010`，需透過 Oracle Instant Client 啟用 **Thick mode**。TaskOps 不會將專有 Oracle 二進位檔案提交至 Git 或打包進 Docker image；`backend/Dockerfile` 僅安裝 Debian 執行期相依套件 `libaio1`。

1. 下載符合容器架構（`x86_64` 或 `arm64`）的 Linux 版 **Oracle Instant Client Basic Light**。
2. 於 `docker-compose.yml` 中，將解壓後的目錄唯讀掛載至 `api` 與 `worker` 兩者的 `/opt/oracle/instantclient`：
   ```yaml
   volumes:
     - ./instantclient:/opt/oracle/instantclient:ro
   ```
3. 於 `.env` 設定 `ORACLE_CLIENT_LIB_DIR=/opt/oracle/instantclient`（如有 `sqlnet.ora`、`tnsnames.ora` 或 wallet，可額外設定 `ORACLE_CLIENT_CONFIG_DIR`），然後重啟 `api` 與 `worker`。

管理員可於 **Admin → System Health** 及 Dashboard **System health** 卡片確認目前生效的模式（`Thin` 或 `Thick`）。

## Login

`GET /health` 維持公開。其他 API 路由要求 `Authorization: Bearer <token>`。UI 不會在 JavaScript 中持有 token：Next.js BFF 於 `/api/*` 轉發請求，登入時伺服器設定 HttpOnly `session` cookie（`SameSite=Lax`、`Path=/`，HTTPS 時加 `Secure`）。Cookie 以 `Max-Age` 與 `Expires` 跟隨後端 12 小時的絕對 session TTL，瀏覽器與後端會在同一時間失效。匿名瀏覽會導向 `/login`；沒有 cookie 時 BFF 回傳 401。BFF 的狀態變更請求在瀏覽器有送出 `Origin` 時要求同源；沒有 `Origin` 標頭的非瀏覽器請求（CLI 等）會放行，並依賴 `SameSite=Lax` 限制 cookie 的傳送範圍。瀏覽器在狀態變更請求一定會送 `Origin`，因此兩項檢查足以覆蓋瀏覽器的 CSRF。BFF 的後端目標取自 `API_BASE_URL`（預設 `http://127.0.0.1:8765`；compose 使用 `http://api:8765`），logout 或後端回傳 401 時會清除 cookie。經認證的 BFF 回應與 login／logout 皆送出 `Cache-Control: private, no-store` 與 `Vary: Cookie`。

本地 admin：設定 `LOCAL_ADMIN_PASSWORD`（與 `SECRET_KEY`），然後啟動 API。第一次啟動會 hash 一筆 row。使用 `LOCAL_ADMIN_USERNAME` 在 `/login` 登入。密碼錯誤會停留在該頁。`POST /auth/logout` 之後 `GET /dags` 會回傳 401。沒有路由可以建立第二個本地 admin。

本地使用者：管理員於 **Admin → Users** 建立的帳號（local user accounts）也可以使用其使用者名稱與密碼在 `/login` 登入。

LDAP：設定 `LDAP_URL`。API 僅在此時 import `ldap3`。Bind 使用 `LDAP_USER_DN_TEMPLATE`（`{username}` 與 `{base}`）。群組映射（`RoleMapping`／`POST /role-mappings`）已移除；任務權限透過 Teams 與 ACL 管理，全域管理員身分則由 `user_identities.is_global_admin`（於 **Admin → Users**）控制。只要使用者名稱位於登入白名單（**Admin → Users** 或以 `POST /login-whitelist` 送出 `{"username": "alice"}`）、已在 Team／ACL 預先授權，或已存在為啟用中的 LDAP `user_identities` 記錄，即可登入。白名單比對完全一致且區分大小寫，伺服器不會 trim。本地 admin（`LOCAL_ADMIN_USERNAME`）永遠不會接受白名單檢查。從白名單移除使用者名稱不會封鎖已啟用的 LDAP 身分；如需阻止登入，請於 **Admin → Users** 停用該帳號。已開啟的 session 會在登入後 `SESSION_ABSOLUTE_TTL_HOURS`（預設 12 小時）到期，或在 `SESSION_IDLE_TIMEOUT_MINUTES`（預設 60 分鐘）沒有請求後失效，以先到者為準；logout 會即時撤銷。被拒絕的 token 會回傳 401，原因為 `session expired`、`session idle timeout` 或 `session revoked`，訊息永不包含 token。`last_used_at` 每分鐘最多更新一次。在新增這些欄位之前儲存的 session 會被拒絕，因此升級後需要重新登入。失效的 session 會在 `SESSION_PURGE_GRACE_DAYS`（預設 7；0 代表下一次掃描即刪）之後被刪除；API 於啟動時掃描一次，之後每個 process 最多每 24 小時一次。測試使用一個目錄替身（`set_directory`）而不是真實伺服器。

trigger 上的 `triggered_by` 為已登入的使用者名稱。用戶端提供的 actor 會被忽略。

## 自訂算子

`TASKOPS_PLUGINS_DIR` 可在不重建映像的情況下加入 Python 算子。Admin → Plugins 頁面列出已載入檔案與隔離的載入錯誤，並提供重新載入按鈕，可即時更新 Design 算子面板。manifest、參數型別、`taskops` SDK、分支外掛與 `_shared/` 輔助模組的說明請參閱 [docs/custom-operators.zh-Hant.md](docs/custom-operators.zh-Hant.md)。

## XCom

任何成功執行的節點只要輸出合法的 `XCOM {...}` 日誌行，系統即會自動將其鍵值存入 `attempt_xcom`，供下游節點讀取並於 Run 詳情頁的 **XCom Output** 分頁顯示。舊版 `.taskops.json` 匯出檔中的 `pass_output_to_downstream` 欄位在匯入時仍保留相容，無需執行資料庫遷移。

每行輸出一個 JSON object，前綴為 `XCOM `：

```bash
echo 'XCOM {"token":"secret-token-zz","n":3}'
```

Key 須符合 `[A-Za-z_][A-Za-z0-9_]*`。值可為字串、布林值或數字。樣板替換會以字串形式儲存；branch 算子會讀取同一個值的原始 JSON 型別。不接受 object 與 array。每個節點最多 32 個 key，每個值最多 4096 個字元。後續行會覆寫相同 key。Attempt log 中的 `xcom pushed token,n` 僅會列出 key 名稱；其他標準輸出會保留於該 attempt log，不會被解析為 XCom。

直接子節點（由該節點連出的邊）可以在 `command`、`code` 或 `sql` 中讀取一個 key：

```text
echo {{ xcom.up.token }}
```

`up` 為上游節點 id。Worker 會在算子啟動之前替換該值，因此 bash、python 或 sql_execute 執行的是替換後的內容。該值不會複製到 `env` 或 stdin。缺少 key 會令該 attempt 失敗，錯誤訊息為 `xcom missing: <node>.<key>`。非直接父節點會失敗，錯誤訊息為 `xcom upstream is not a direct parent: <id>`。無效 JSON 會失敗，錯誤訊息為 `xcom json is invalid: <reason> (col <n>)`。

已發佈的值會依 run、node、key 儲存在 `attempt_xcom`，因此它們在執行之後仍然存在。僅重跑下游 node 的 Clear 會讀取其未更動的上游 node 的已儲存值。Clear 重新執行的 node 會在新增 attempt 開始之前刪除其舊 row；其下一次發佈會取代它們，不再發佈的 key 亦不會由先前的 attempt 留下。在此表出現之前建立的 run 完全沒有 row，因此缺少 key 的行為與之前相同。

Run 頁面透過 `GET /runs/{id}/xcom`（需要 `task.view_xcom` 權限；Global Admin 預設允許）讀取這些 row，不會解析 log 檔案。每個 attempt 僅會報告其自身發佈的 row，每個值保留原始 JSON 類型；沒有 row 的 attempt（trigger 建立的佔位 attempt、舊 run，或被 retention 清理過的 run）會回傳 `{"status": "ok", "values": {}}`。儲存但並非有限 JSON 的值會維持 log parser 的原有行為：該 attempt 會回傳 `{"status": "invalid", "reason": "xcom value is not finite: <key>"}`。這些 row 的保留策略請見 [Retention](#retention)。

## Nginx

`docs/nginx.example.conf` 展示一個位於 43123 port（Next.js 應用與其 BFF）及 8765 port（API）前面的反向代理。瀏覽器面向的 `/api/*` 會導向 Next.js 前端，包括 `/api/auth/login` 與 `/api/auth/logout`；只有 `/health`、來自允許內部 IP 的 `/metrics` 抓取及 BFF 的伺服器端呼叫會到 API。API upstream 應留在內部網路，不應以 `/api/*` 直接對外。

`POST /api/auth/login` 設有兩層限流。範例代理對它套用 `limit_req`（每分鐘 10 次，突發 5 次）作為縱深防禦。API 本身把失敗次數寫入 `login_failures` 表，因此所有 worker 共用同一份計數：同一 username 或同一 client IP 在 `LOGIN_FAILURE_WINDOW_MINUTES` 窗口（預設 15 分鐘）內失敗 `LOGIN_FAILURE_LIMIT` 次（預設 5 次）後，下一次嘗試會回傳 429 與 `Retry-After`；成功登入會清除該 username 的計數。兩個值都必須是大於或等於 1 的整數，否則 API 會拒絕啟動。更改窗口長度會即時套用到現有計數 row，不需要 migration。代理以 `$remote_addr` 設定 `X-Real-IP`，BFF 再把該值轉發給 API，因此每個瀏覽器有獨立的 IP bucket。若沒有代理設定的值，BFF 會退回 peer address；但不要直接暴露 `next start`，因為它無法分辨偽造的 `X-Real-IP` 與代理設定的值。
