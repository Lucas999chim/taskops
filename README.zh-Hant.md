# task-orchestrator

[English](README.md) | **繁體中文**

JDBC 任務編排平台的骨架。它包含一個 FastAPI 程序、一個獨立的 worker 程序，以及一個 Next.js 外殼。

Worker 會執行 `bash`、`sql_execute`、`ssh`、`python`、`timedelta` 同 `branch`。登入方式係一個本地緊急 admin，加上 LDAP 群組映射。

資料庫係 SQLite。冇用 Celery。

## Layout

- `backend/` — FastAPI、SQLAlchemy models、worker 迴圈
- `frontend/` — Next.js、Ant Design、React Flow 佔位
- `docker-compose.yml` — Docker Desktop 一鍵起棧。冇 nginx 容器
- `docker-compose.live-sql.yml` — 只供測試用嘅 MySQL 8.4 同 PostgreSQL 16。`docker compose up` 唔會啟動佢
- `docs/nginx.example.conf` — 可選嘅反向代理範例，應用程式本身唔會讀
- `docs/attempt-log-standard.md` — attempt log 行格式同算子訊息（唯一權威來源）

## Docker Desktop

安裝 [Docker Desktop](https://www.docker.com/products/docker-desktop/) 之後，喺 repo 根目錄執行下面呢條指令。唔需要事先讀應用程式碼，亦唔需要複製 `.env`。

```bash
docker compose up --build
```

用瀏覽器打開 [http://127.0.0.1:43123](http://127.0.0.1:43123)。API 喺 [http://127.0.0.1:8765/health](http://127.0.0.1:8765/health)，期望正文係 `{"status":"ok"}`。

`api` 同 `worker` 共用同一份 `DATABASE_URL` 同同一個 log 目錄。SQLite 同 `credential.key` 放喺 `sqlite-data` 命名卷；attempt log 放喺 `attempt-logs`。`CREDENTIAL_KEY` 留空時，api 首次啟動會喺資料卷入面生成密鑰，worker 共用它。compose 入面冇 nginx 容器。`docs/nginx.example.conf` 仍然只係可選範例；compose 唔會啟動它。

停止並保留資料庫同 log：

```bash
docker compose down
```

連 SQLite 同 log 卷一齊刪除：

```bash
docker compose down -v
```

要改 port 或密鑰時，將根目錄嘅 `.env.example` 複製成 `.env` 再改。`NEXT_PUBLIC_API_BASE_URL` 會喺建置前端映像時寫入頁面，改完要用 `docker compose up --build` 重新建置。`CORS_ORIGINS` 必須包含你實際打開嘅前端地址（預設同時允許 `http://127.0.0.1:43123` 同 `http://localhost:43123`）。

## Live MySQL and PostgreSQL

應用程式自己嘅資料庫仍然係 SQLite。呢一節嘅 MySQL 同 PostgreSQL 係可選嘅伺服器，用嚟做真實連線測試同 `sql_execute`。Oracle 唔喺呢個 smoke 範圍之內。CI 會由 `docker-compose.live-sql.yml` 起 MySQL 8.4 同 PostgreSQL 16，並用 `LIVE_SQL=1` 跑 pytest。`docker compose up --build` 唔會啟動呢啲伺服器。

喺 repo 根目錄：

```bash
docker compose -f docker-compose.live-sql.yml up -d --wait
```

停止但保留資料：

```bash
docker compose -f docker-compose.live-sql.yml stop
```

預設值喺 `docker-compose.live-sql.yml`。呢啲密碼只供該測試 compose 使用。

| | MySQL | PostgreSQL |
| --- | --- | --- |
| 由 pytest 或主機側 API／worker 連線嘅 host | `127.0.0.1` | `127.0.0.1` |
| 由 api 同 worker 容器連線嘅 host | `mysql` | `postgres` |
| Port | 3306 | 5432 |
| 資料庫 | `orchestrator` | `orchestrator` |
| 使用者 | `orchestrator` | `orchestrator` |
| 密碼 | `live-sql-secret` | `live-sql-secret` |

喺 Connections 頁面揀 MySQL 或 PostgreSQL，然後儲存 URL、使用者名稱同密碼。連線測試喺 API 程序入面跑。`sql_execute` 喺 worker 入面跑。請用一個兩邊程序都開得到嘅 host。

主機側 API 同 worker：

```text
jdbc:mysql://127.0.0.1:3306/orchestrator
jdbc:postgresql://127.0.0.1:5432/orchestrator
```

Compose 內部嘅 API 同 worker：

```text
jdbc:mysql://mysql:3306/orchestrator
jdbc:postgresql://postgres:5432/orchestrator
```

建立 data source、行一次 Test，然後發佈一個只有一個 `sql_execute` node 嘅任務：`data_source` 設為嗰個名，`sql` 設為 `SELECT 1`，再觸發它。該 attempt 會成功。

`LIVE_SQL_MYSQL_HOST`、`LIVE_SQL_MYSQL_PORT`、`LIVE_SQL_MYSQL_DATABASE`、`LIVE_SQL_MYSQL_USER` 同 `LIVE_SQL_MYSQL_PASSWORD` 會覆寫 pytest 嘅 MySQL 目標。`LIVE_SQL_POSTGRES_HOST`、`LIVE_SQL_POSTGRES_PORT`、`LIVE_SQL_POSTGRES_DATABASE`、`LIVE_SQL_POSTGRES_USER` 同 `LIVE_SQL_POSTGRES_PASSWORD` 對 PostgreSQL 做同樣嘅事。Compose 會讀 port、資料庫、使用者同密碼變數。它唔會讀 host 變數：容器永遠用上面嘅服務名。

喺 `backend/` 啟動好 virtualenv 之後：

```bash
pytest
pytest -m live_sql
LIVE_SQL=1 pytest -m live_sql
LIVE_SQL=0 pytest
```

`pytest` 會跑 sqlite 測試同模擬嘅 MySQL、PostgreSQL、Oracle driver 測試，唔需要真實伺服器。標記為 `live_sql` 嘅測試會開真實嘅 PyMySQL 同 psycopg 連線。`LIVE_SQL` 未設時，如果配置嘅 port 冇人接受 TCP 連線，佢哋會 skip。`LIVE_SQL=1` 會令伺服器唔通時 fail 而唔係 skip。CI 起完測試 compose 之後設 `LIVE_SQL=1`，所以起唔到嘅資料庫會令個 job fail。`LIVE_SQL=0` 即使有伺服器聽緊都會 skip。有 port 聽緊就係真跑：呢啲測試唔會 mock `connect`。

## API

喺 `backend/`：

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

相對路徑嘅 `DATABASE_URL`（例如 `sqlite:///./data/task_orchestrator.db`）會對 `backend/` 目錄解析。複製 `.env.example` 係可選嘅；預設值同嗰個檔一致。

## Worker

喺另一個 shell，喺 `backend/` 用同一個 virtualenv：

```bash
python -m app.worker
```

預設 poll 間隔係 2 秒（`WORKER_POLL_INTERVAL_SECONDS`），即係架構鎖定嘅 1–2 秒範圍內嘅具體值。迴圈出錯仍然會等 `WORKER_RETRY_SECONDS`（預設 5）。Heartbeat 刷新維持 5 秒，短過 60 秒嘅 stale timeout。

每次 poll 最多認領一個 `queued` run，將該 run 同它現有嘅 attempts 轉為 `running`。然後按拓撲次序執行 `bash`、`sql_execute`、`ssh`、`python`、`timedelta` 同 `branch` attempts，最後將 run 標為 `success` 或 `failed`。分支 node 只會行佢比較結果對應、標為 `true` 或 `false` 嘅出邊。失敗會寫 log 並重試。用 Ctrl+C 停止。

呢個認領係 worker 嘅 job-claim 鎖，唔係 API 嘅 `concurrency` 鎖：worker 唔會回 409，亦唔會寫 `trigger_rejected`。認領會儲 `worker_id` 同 `heartbeat_at`。run 執行期間，worker 會刷新 `heartbeat_at`。API 啟動時同每次 poll，heartbeat 缺失或者舊過 `WORKER_STALE_TIMEOUT_SECONDS` 嘅 `running` run 會被標為 `failed`，`cause=stale_heartbeat`。冇自動 requeue：已經成功嘅 node 唔會再跑。`WORKER_STALE_REQUEUE` 會被忽略；仍然設定它嘅舊 `.env` 照樣載入。用 Clear 揀要重試嘅 node。隊列留喺 SQLite。冇 Celery 亦冇 Redis。

空圖唔可以發佈；圖冇 node 嘅 run 會 failed，而唔會停留喺 `running`。`"operator": "start"` 嘅 node 會即刻成功，冇上游時最先跑。`pass_output_to_downstream` 預設 false。當 dag flag 或 node flag 為 true，成功嘅 node 會發佈以 `XCOM ` 開頭、內容係 JSON object 嘅 log 行。直接下游 node 可以喺 `command`、`code` 或 `sql` 入面用 `{{ xcom.<node_id>.<key> }}` 讀一個 key。詳見 [XCom](#xcom)。

node 執行期間 cancel 係 best-effort，靠 `CancelWatch`：對 bash、python、ssh、timedelta 嘅 process group 發 SIGTERM，並中斷執行中嘅 `sql_execute`。sqlite 用 `interrupt()`。MySQL、PostgreSQL 同 Oracle 用 driver 嘅 statement timeout，連線支援時再叫 `cancel()`。

認領一次、執行、然後退出：

```bash
python -m app.worker --once
```

## Retention

只有兩類資料會被清理，而且只限已完結嘅 run（`success`、`failed`、`cancelled`）：`attempt_xcom` 行，同 `logs/{dag_id}/{run_id}/{attempt_id}.log` 之下嘅 attempt log 檔。queued 同 running 嘅 run 一律唔碰。每個截止期都係自己一個設定，以日為單位，預設 30，`0` 代表永久保留：

- `ATTEMPT_XCOM_RETENTION_DAYS` 管已儲存嘅 XCom 行
- `ATTEMPT_LOG_RETENTION_DAYS` 管 attempt log 檔

Worker 啟動時掃一次，之後最多每小時一次。手動跑一次 sweep 再退出：

```bash
python -m app.worker --sweep-retention
```

行刪除以每批約 500 行進行，令一次 sweep 唔會長時間鎖住成張表；sweep 係 idempotent 嘅：同一截止期再跑一次乜都搵唔到。只清空資料夾嘅 sweep 唔會寫 audit row；刪過行或者 log 檔嘅 sweep 會寫一條 `retention_sweep` audit，記低兩個截止期同兩個數量。空資料夾只會喺 log root 之下、而且只會喺所屬 run 已完結時先清：queued 或 running run 嘅空資料夾、run id 讀唔到或者 DB 冇對應 run row 嘅資料夾一律保留，dag 層資料夾同 root 本身亦保留。run 同 attempt 歷史、以及 audit 唔會俾呢個 sweep 清理。

XCom 行過期之後，只重跑下游 node 嘅 Clear 會以 `xcom missing: <node>.<key>` 失敗，情況同一個從未儲存過值嘅 run 一樣。log 檔過期之後，run 頁仍然會列出該 attempt，但佢嘅 log 打開會係空。

## Frontend

喺 `frontend/`：

```bash
npm install
cp .env.example .env.local
npm run dev
```

開發伺服器喺 [http://127.0.0.1:43123](http://127.0.0.1:43123) 監聽。`/` 會重定向去 `/tasks`。

`frontend/next.config.ts` 允許 `127.0.0.1` 開發來源。冇咗呢項，Next.js 會封鎖該 host 嘅 hot reload，頁面會停留喺 server-rendered 外殼。其他你用嘅 hostname 要加入 `allowedDevOrigins`。

| 路徑 | 頁面 |
| --- | --- |
| `/login` | 本地 admin 或 LDAP 登入 |
| `/tasks` | 任務列表佔位 |
| `/tasks/[id]/design` | 空白 React Flow 畫布 |
| `/runs` | Run 列表佔位 |
| `/runs/[id]` | Run 詳情佔位 |
| `/connections` | Data source 同 host |
| `/audit` | Append-only audit 佔位 |
| `/admin` | 角色說明同 API 健康探測 |

## Run slice

狀態轉換一律經 `transition_run`。一個 run 同它嘅 attempts 永遠共用同一個狀態。

```text
queued → running → success | failed | cancelled
queued → cancelled
```

success 同 failed 只可以喺 `running` 狀態到達。cancel 只可以喺 `queued` 或 `running` 發起，該請求會將 run 設為 `cancelled`。狀態集合只有 `queued`、`running`、`success`、`failed` 同 `cancelled`。`cancelling`、`cancel_requested`、`try_cancel` 同 `cancel_failed` 唔係狀態。由 `queued` cancel 會釋放一個 worker 未認領嘅 concurrency 名額。由 `running` cancel 係同一個直接轉換。`CancelWatch` 會見到 run 唔再係 `running`，然後以 best-effort 方式停止進行中嘅工作：對 bash、python、ssh、timedelta 嘅算子 process group 發 SIGTERM，對 `sql_execute` 嘅 sqlite 連線叫 `interrupt()`。其他 SQL driver 連線支援時用 `cancel()`。Run 詳情嘅 Cancel 按鈕只會喺狀態係 `queued` 或 `running` 時顯示。佢嘅 loading spinner 跟住嗰個 HTTP 請求。

任務嘅 `concurrency` 係同時正式 run 嘅上限。新任務預設 `1`。`POST /dags/{id}/trigger` 用 SQLite `BEGIN IMMEDIATE` 交易。當 queued 或 running 嘅正式 run 已達到上限，處理器會 commit 一條 append-only 嘅 `trigger_rejected` audit row（`reason` 為 `concurrency`），然後回 `409`：

```json
{
  "detail": {
    "message": "concurrency conflict",
    "holder": {"run_id": 1, "status": "queued", "triggered_by": "admin"}
  }
}
```

debug、try-run 同 dry-run 唔計入 `concurrency`。`PATCH /dags/{id}` 帶 `{"concurrency": N}` 可以改上限（`N >= 1`）。仍然有 `single_run` 嘅資料庫，無論 `true` 定 `false` 都會遷移成 `concurrency = 1`。

角色維持四個值：`viewer`、`operator`、`developer` 同 `admin`。`developer` 取代咗舊名 `editor`。`LOCAL_ADMIN_USERNAME` 係唯一嘅本地緊急 admin，唔係第五個角色。LDAP 群組會映射到呢四個角色。冇映射嘅群組會被拒絕。

業務 audit 寫入維持 insert-only。ORM 事件同 SQLite trigger 會拒絕 `UPDATE` 同 `DELETE`。admin 可以 `DELETE /audits/{id}`，或者用 `{"before": "<iso timestamp>"}` 調 `POST /audits/purge`。該路徑會為該語句設定 `audit_purge_guard.flag`，然後清返。其他角色會收到 403。

## List pages

`GET /runs`、`GET /audits`、`GET /dags/{id}/runs`、`GET /dags/{id}/debug-runs` 同 `GET /dags/{id}/dry-runs` 各回一頁。每條路由嘅查詢參數都一樣：

| 參數 | 意思 |
| --- | --- |
| `limit` | 每頁數量。預設 `50`。最小 `1`。最大 `200`。其他值回 HTTP 422。 |
| `offset` | 跳過幾多條符合嘅 row 先開始呢一頁。預設 `0`。最小 `0`。 |

正文係 `items`、`total`、`limit`、`offset` 同 `has_more`。`items` 保留同之前一樣嘅欄位。`total` 計算所有符合 caller filter 嘅 row，包括其他頁嘅 row。當 `offset + len(items)` 細過 `total`，`has_more` 為 true。`offset` 超出結尾會回 `items: []`，並附上該 `total` 同 `has_more: false`。

Run 以最新排先（`id` 倒序）。Audit 亦以最新排先（`id` 倒序）。非 admin 嘅 audit 頁只包含該使用者自己嘅 row，`total` 都只計嗰啲 row。列表 payload 唔包含 `worker_id`、`heartbeat_at` 或 `requeue_count`。

喺呢啲列表路由，`offset` 係 row 跳過數。`GET /runs/{id}/attempts/{attempt_id}/log` 仍然用 `offset` 作為單一 log 檔嘅 byte index。

`pass_output_to_downstream` 預設 false。Clear 唔會讀它，亦唔會執行算子。成功 node 嘅 XCom 值會寫入該 run 嘅 `attempt_xcom` 表。Clear 會保留佢冇重新規劃嘅 node 嘅 row，所以只重跑下游時仍然讀得到成功咗嘅上游 attempt 嘅 `{{ xcom.<upstream>.<key> }}`。被重新規劃嘅 node 嘅 row 會喺再跑之前刪除，所以新一次發佈會取代舊值，唔再發佈嘅 key 亦唔會殘留。

狀態係 `queued` 或 `running` 時，Clear 會被拒絕。對話框預設級聯下游，而該選擇可以關閉。確認文字必須完全等於 `I understand there is no automatic rollback, and I confirm.`

`POST /runs/{id}/clear` 保留同一個 `run_id`。它會將所有現有 attempt 標為唯讀、追加新的 `queued` attempts，並將 run 重開為 `queued`，令 worker claim 鎖可以接手。`transition_run` 仍然唔可以將終態轉返 `queued`。舊 attempts 保持佢哋原本嘅狀態；ORM 事件同一個 SQLite trigger 會拒絕之後嘅更新。Audit action 係 `clear`。被拒絕嘅 clear 會 commit `clear_rejected`，run 維持不變。

級聯會喺該 run 嘅 dag version 上行走 `nodes[].id` 同邊嘅 `source`／`target`。開關開（預設）時，start node 同所有拓撲後代都會重新嘗試。開關關時只重新嘗試 start。省略 `node_id` 時，start 就係每一個 root。如果圖有 cycle、邊缺端點、或者有 node 但冇 root，整個 clear 會被拒絕。

## Exercise

喺 `backend/` 啟動好 virtualenv：

```bash
pytest
python scripts/exercise_concurrency.py
python scripts/exercise_clear.py
python scripts/exercise_operators.py
```

`exercise_concurrency.py` 會對一個臨時資料庫印出正常路徑同 409 衝突。`exercise_clear.py` 會印出級聯 clear、確認文字被拒、queued 被拒，以及一個令整個 clear 被拒嘅 cycle。`exercise_operators.py` 會印出 bash 接 sql_execute 成功、bash 失敗令下游 node 被取消、python 接 ssh 成功、timedelta 等待令下游 node 可以跑，以及一個喺下游 node 跑之前中斷 timedelta 嘅 cancel。

對住喺 8765 port 嘅實際 API，先登入。第一次啟動之前設好 `LOCAL_ADMIN_PASSWORD`，令 API 可以將一個本地 admin 嘅密碼 hash 落庫。之後再改該變數唔會重設 hash。空白資料庫嘅第一個 dag 同 run 係 id 1：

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

第二次 trigger 會印出 `409`。`/tmp/conflict.json` 會有 holder。用 `{"nodes":[],"edges":[]}` 調 `POST /dags/1/versions` 會回 `400` 同 `empty graph cannot be published`。冇已發佈版本嘅任務，`POST /dags/{id}/trigger` 會回 `400` 同 `This task is unpublished. You can only edit, debug, and dry-run it.`。然後：

```bash
python -m app.worker --once
curl -s http://127.0.0.1:8765/audits \
  -H "authorization: Bearer $TOKEN"
```

Worker 會跑 bash node，並將 run 1 轉為 `success`。之後再 trigger 會被接受。`GET /audits` 會包含衝突時嘅 `trigger_rejected`。Audit 冇 update 或 delete 路由。

`POST /dags/{id}/debug` 帶 definition 會排一個 debug run，但唔會發佈該 definition。Debug run 唔會出現喺 `GET /runs` 同 `GET /dags/{id}/runs`。`GET /dags/{id}/debug-runs` 會列出佢哋。

`POST /dags/{id}/trigger`、`POST /dags/{id}/debug`、`POST /dags/{id}/try-run` 同 `POST /dags/{id}/dry-run` 都接受 `dag_version_id`。省略它時，呼叫會用最新已發佈而且未歸檔嘅版本。已歸檔嘅 id 會被拒，回 `version is archived`。`GET /dags/{id}/versions` 會列出已發佈版本，包括已歸檔嘅 row。已歸檔版本仍然可見，但唔可以被揀嚟跑。`POST /dags/{id}/versions/{version_id}/archive` 會喺已發佈版本上設定該 flag，row 仍然留喺度。歸檔最新已發佈版本會被拒，回 HTTP 400，detail 為 `The latest version cannot be archived.` 對同一個 id 再歸檔會維持 archived。冇 unarchive。該版本已有嘅 run 仍然會出現喺 `GET /runs`、`GET /dags/{id}/runs`、`GET /dags/{id}/debug-runs`、`GET /dags/{id}/dry-runs` 同 `GET /runs/{id}`。帶 `dag_version_id` 嘅 debug 呼叫會跑該版本，唔會插入另一個版本。同時送 `definition` 同 `dag_version_id` 時，以 version id 為準。

`POST /dags/{id}/try-run` 會排一個單一算子 node 嘅 debug run。正文係 `{"node_id":"n"}`，加上 `definition`（畫布）或者 `dag_version_id` 其中一個。start node 會被拒（`start node cannot be try-run`）。該 run 係未發佈嘅，會由 `GET /dags/{id}/debug-runs` 列出，亦唔計入 `concurrency`。run 上嘅 `try_node_id` 就係嗰個 node。

Clear 一個已完結嘅 run，預設級聯下游：

```bash
curl -s -X POST http://127.0.0.1:8765/runs/1/clear \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"confirm_text":"I understand there is no automatic rollback, and I confirm.","cascade":true}'
```

回應會保留 run id 1，並將它轉返 `queued`。有 node 嘅版本會按拓撲次序重新嘗試嗰啲 node；`{"cascade":false}` 只會重新嘗試 roots。邊有 cycle 嘅版本會回 `400` 同 `downstream_traversal_failed`，寫 `clear_rejected`，run 不變。

## Operators

一個 node 睇落係咁：

```json
{
  "id": "load",
  "operator": "sql_execute",
  "pass_output_to_downstream": false,
  "config": {"data_source": "warehouse", "sql": "SELECT 1"}
}
```

`bash` 嘅 config 係 `{"command": "echo hello"}`。可選嘅 `env`、`timeout_seconds` 同 `keep_working_directory` 適用於 bash。超過 `OPERATOR_TIMEOUT_MAX_SECONDS` 嘅 timeout 會用該上限執行。bash 同 python 執行時只有 `PATH`、`HOME`、`LANG`、`LC_ALL`、`TMPDIR`、`TZ`、`USER` 同 node 嘅 `env`，並受 `OPERATOR_RLIMIT_AS_BYTES`、`OPERATOR_RLIMIT_NOFILE`、`OPERATOR_RLIMIT_FSIZE_BYTES` 限制，另加由 node timeout 得出嘅 CPU 限制。超過其中一個限制嘅程序會以 `resource limit exceeded` 失敗。呢個版本冇限制算子可以 fork 幾多個程序；嗰項保護延後。冇 `keep_working_directory` 時，程序會喺 `OPERATOR_WORKDIR_ROOT` 之下嘅臨時資料夾跑，attempt 結束時刪除。有它時，資料夾係 `{root}/{task id}/{node id}` 並保留。已儲存嘅 `cwd` 會被忽略。呢個唔係檔案系統 jail：root 以外嘅絕對路徑一樣行得通。`sql_execute` 亦接受 `timeout_seconds`。Data source 透過 `POST /data-sources` 建立。密碼儲存之前會用 `CREDENTIAL_KEY` 加密。API 永遠唔會回傳它。只有後端會解密，而且只喺開連線嗰陣。算子唔會讀 ciphertext 或者明文密碼。

`sql_execute` 會開 sqlite、MySQL、PostgreSQL 或 Oracle。對住可選 Compose 伺服器嘅真實 MySQL 或 PostgreSQL `SELECT 1` 喺 [Live MySQL and PostgreSQL](#live-mysql-and-postgresql) 有講。CI 會由 `docker-compose.live-sql.yml` 起嗰啲伺服器，並用 `LIVE_SQL=1` 跑 pytest。Oracle 唔喺嗰個 smoke 範圍。Data source 嘅 `driver` 揀客戶端：sqlite（`sqlite3`）、MySQL（PyMySQL）、PostgreSQL（psycopg）、Oracle（python-oracledb，thin mode）。空嘅 driver 會由 JDBC subprotocol 推斷，所以冇 driver 嘅舊 sqlite row 仍然開得到。URL subprotocol 必須同所選 driver 相符。PostgreSQL 接受 `jdbc:postgres:`。例子：`jdbc:sqlite:/path/to.db`、`jdbc:mysql://host:3306/database`、`jdbc:postgresql://host:5432/database`、`jdbc:oracle:thin:@//host:1521/service` 同 `jdbc:oracle:thin:@host:1521:ORCL`。唔支援嘅 driver 或 subprotocol 會令該 attempt 同連線測試以清晰英文錯誤失敗。儲存 driver 時，唔相符會回 HTTP 422。`POST /data-sources` 會拒絕唔係 `jdbc:<subprotocol>:<subname>` 嘅 URL。`POST /data-sources/{id}/test` 同 `POST /hosts/{id}/test` 會為 developer 同 admin 檢查連線。正文係 `{"ok": true}` 或 `{"ok": false, "error": "..."}`，唔包含密碼或私鑰。`DELETE /data-sources/{id}` 同 `DELETE /hosts/{id}` 會喺冇非歸檔任務版本再指名該連線時移除它。版本透過任何算子（包括巢狀欄位）上任何 `data_source` config 欄位指名 data source，透過任何 `host` config 欄位指名 host。未發佈嘅 debug snapshot 唔算歸檔，所以仍然阻止刪除。已歸檔版本唔會。若有版本指名該連線，回應係 HTTP 409，`detail.tasks` 會列出每個引用任務嘅 `id` 同 `name`。該 row 保留。

`python` 嘅 config 係 `{"code": "print(1)"}`。嗰段原始碼就係成個程式。`path`、`file`、`script`、`script_path` 同 `filename` 會被拒。Worker 會開一個獨立隔離嘅解譯器（`python -I`），將原始碼寫入它嘅 stdin。可選嘅 `env`、`timeout_seconds` 同 `keep_working_directory` 同 bash 一樣適用。Cancel 會殺 process group。

`ssh` 嘅 config 係 `{"host": "edge", "command": "echo hi"}`。`host` 係 `POST /hosts` 嘅 host 名或 id。密碼同私鑰儲存之前會用 `CREDENTIAL_KEY` 加密。API 永遠唔會回傳佢哋。只有後端會解密，而且只喺開 ssh 嗰陣。兩樣都儲存時，會用私鑰。ssh 算子唔會讀 host row 或者明文。可選嘅 `timeout_seconds` 適用。Cancel 會殺 ssh process group。

`/data-sources` 同 `/hosts` 嘅 `POST` 同 `PATCH` 接受 `extra`，一個 JSON object。固定欄位維持原狀。`extra` 唔會取代佢哋。省略它，或者喺 PATCH 送 null，連線行為同之前一樣。無效 JSON、非 object、或者 wired key 類型錯誤會回 422。未知 key 會被儲存同回傳。唔好將密碼或私鑰放入 `extra`；API 會回傳該 object。Connections 頁面會一齊編輯常用 key 同原始 JSON。

Wired key 會喺 worker 或連線測試打開連線時讀取。其他 key 只會持久化。

| Key | sqlite | MySQL | PostgreSQL | Oracle | SSH |
| --- | --- | --- | --- | --- | --- |
| `connect_timeout` | Busy timeout，秒，1–3600。預設 30。 | PyMySQL `connect_timeout`。預設 30。 | psycopg `connect_timeout`。預設 30。低過 2 秒嘅值會被 driver 提升到 2。 | python-oracledb `tcp_connect_timeout`。預設 30。 | `ssh -o ConnectTimeout`。冇設定時用 `timeout`。兩者都冇時，測試會等 5 秒，任務執行則唔設 ConnectTimeout。 |
| `timeout` | 冇 `connect_timeout` 時同它一樣。 | 冇 `connect_timeout` 時同它一樣。 | 冇 `connect_timeout` 時同它一樣。 | 冇 `connect_timeout` 時同它一樣。 | 冇 `connect_timeout` 時同它一樣。 |
| `ssl` | 只儲存。SQLite 冇 TLS。 | Boolean。`true` 要求 TLS 但唔驗證證書。`false` 停用 TLS。冇設定時維持 preferred mode。證書路徑只會儲存。 | Boolean。`true` 設 `sslmode=require`。`false` 設 `sslmode=disable`。冇設定時用 driver 預設。 | Boolean。`true` 會傳入預設 TLS context。`false` 同冇設定用純 TCP。Wallet 路徑只會儲存。 | Boolean。預設同 `true` 維持 `StrictHostKeyChecking=accept-new`。`false` 設 `StrictHostKeyChecking=no`。SSH 冇 TLS。 |
| `proxy_jump` | 只儲存。 | 只儲存。 | 只儲存。 | 只儲存。 | OpenSSH jump host（`host`、`user@host` 或 `host:port`），以 `ssh -J` 傳入。冇設定代表直連。 |
| `proxy` | 只儲存。 | 只儲存。 | 只儲存。 | 只儲存。python-oracledb 有 `https_proxy`，而呢個自由格式字串唔會傳入。 | 只有當它係 host 字串而且 `proxy_jump` 冇設定時先會用作 jump host。其他形狀只會儲存，唔會套用。 |

每個 Data Source 同每個 Host 都有 **Max concurrency**（`max_concurrency`），一個最少為 1 嘅整數。留空就用平台預設（`CONNECTION_MAX_CONCURRENCY_DEFAULT`，10）。`sql_execute` node 會喺它嘅 Data Source 佔一個名額。有非空白 command 嘅 `ssh` node 會喺它嘅 Host 佔一個名額。名額跨所有真正開連線嘅 run 種類計算：formal、debug 同 try-run。Dry-run、連線測試同 queued run 唔佔名額。

全部名額都用盡時，該 node 會無限期待，冇 timeout。Run 詳情同設計畫布會喺 node 上顯示 **Waiting for connection**，加上 `Connection "warehouse" is busy (10/10), waiting for a free slot…`。`GET /runs/{id}` 會喺 `attempts[].connection_wait.message` 帶同一句，attempt log 亦會記錄它。run 入面其他上游已完成嘅 node 會繼續跑。等待中嘅 node 以最舊優先處理。如果 debug 請求嘅 node 開始等待，回應會係 run 仍然 `running`，畫布會繼續輪詢。

URL 上嘅 JDBC 查詢參數會作為 URL 一部分儲存，唔會套用為 driver 選項。非 boolean 嘅 `ssl` 值只會儲存，唔會套用。算子嘅 `timeout_seconds` 仍然會用 progress handler 限制 sqlite。MySQL 設 `max_execution_time`，PostgreSQL 設 `statement_timeout`，Oracle 喺 `sql_execute` 跑時設 `call_timeout`。PyMySQL 冇連線 `cancel()`，所以取消進行中嘅 MySQL statement 依賴該 session 限制。

`timedelta` 嘅 config 係 `{"seconds": 1}`。`seconds` 係大過或等於零嘅數字。Worker 會喺自己嘅 process group 睡咁耐，然後將 attempt 標為成功。可選嘅 `timeout_seconds` 適用：長過 timeout 嘅等待會被殺，attempt 失敗。Cancel 會殺 process group，唔會俾剩低嘅等待完成。缺失、負數或者非數字嘅 `seconds` 會令 attempt 失敗。

`branch` 嘅 config 係 `{"left_node": "up", "left_field": "row_count", "op": "==", "right": 0}`。`left_node` 係直接上游 node。`left_field` 係該 node 發佈嘅其中一個 key，例如 `row_count`、`ok` 或 `status`。`op` 係 `==`、`!=`、`>`、`>=`、`<`、`<=` 其中之一。`right` 係 JSON 數字、字串或 boolean。該 node 有兩條出邊，標為 `true` 同 `false`。比較結果會揀邊條行。缺失欄位、null 或者類型唔夾會令 node 失敗，唔會行 false 邊。只有 JSON `true` 同 `false` 係 boolean。`1` 同 `"true"` 都唔係 true。發佈同 debug 會拒絕冇呢兩個 label 嘅 branch。

Worker 會為每個執行過嘅 attempt 寫 `logs/{dag_id}/{run_id}/{attempt_id}.log`。行格式、level 同算子訊息只喺 [docs/attempt-log-standard.md](docs/attempt-log-standard.md) 定義。

`GET /runs/{id}/attempts/{attempt_id}/log?offset=0` 會續讀該檔。`offset` 係 byte index，唔係行 index。JSON 正文係 `content`、`next_offset` 同 `eof`。`content` 係該切片嘅 UTF-8 文字。`next_offset` 係下一個 byte index。`eof` 喺 `next_offset` 到達檔案當前結尾時為 true。唔喺結尾嘅切片會停喺 UTF-8 字元邊界。Run 詳情嘅 log 對話框會輪詢 `next_offset` 並附加，所以唔會重讀前綴。attempt 仍然係 queued 或 running 時，對話框喺 `eof` 之後會繼續輪詢，以防檔案再增長。對話框會解析同一啲行：有前綴嘅行會顯示時間戳、level chip 同訊息；冇前綴嘅行只顯示訊息。

`GET /runs/{id}/attempts/{attempt_id}/log?download=true` 會回傳檔案原本內容（`text/plain`），並忽略 `offset`。下載嘅文字同對話框解析嘅係同一份，唔會另行渲染。

Trigger 仍然會記錄一個 run-level attempt。當圖有 node 而且 run 未有任何 node attempts 時，worker 會為每個 node 追加一個 attempt（Clear 自己都會咁做）。

## Login

`GET /health` 保持公開。其他 API 路由要求 `Authorization: Bearer <token>`。UI 會將該 token 存喺 `session` cookie，並將匿名瀏覽重定向去 `/login`。

本地 admin：設好 `LOCAL_ADMIN_PASSWORD`（同 `SECRET_KEY`）再啟動 API。第一次啟動會 hash 一個 row。用 `LOCAL_ADMIN_USERNAME` 喺 `/login` 登入。密碼錯誤會留喺該頁。`POST /auth/logout` 之後 `GET /dags` 會回 401。冇路由可以建立第二個本地 admin。

LDAP：設 `LDAP_URL`。API 只會喺嗰時 import `ldap3`。Bind 用 `LDAP_USER_DN_TEMPLATE`（`{username}` 同 `{base}`）。來自 `LDAP_GROUP_ATTRIBUTE` 嘅群組值必須等於 `RoleMapping.ldap_group`。admin 喺 admin 頁面或者用 `POST /role-mappings` 加呢啲 row。冇映射嘅群組會被拒絕。使用者名稱亦必須喺登入白名單上面。admin 喺 admin 頁面或者用 `POST /login-whitelist`、正文 `{"username": "alice"}` 加它。匹配係完全一致同區分大小寫，伺服器唔會 trim。空白白名單會封鎖所有 LDAP 使用者。本地 admin（`LOCAL_ADMIN_USERNAME`）永遠唔會對白名單檢查。移除使用者名稱會封鎖該使用者下一次登入。已開啟嘅 session 會有效到 logout 為止。升級會建立空白白名單，所以要用本地 admin 登入，先加 LDAP 使用者，佢哋先可以再次登入。測試用一個目錄替身（`set_directory`）而唔係真實伺服器。

trigger 上嘅 `triggered_by` 係登入咗嘅使用者名稱。客戶端提供嘅 actor 會被忽略。

## XCom

`pass_output_to_downstream` 喺 dag 同每個 node 上都預設 false。當任何一個 flag 為 true 而且算子成功，該 node 就會發佈。

每行印一個 JSON object，前綴係 `XCOM `：

```bash
printf '%s\n' 'XCOM {"token":"secret-token-zz","n":3}'
```

Key 符合 `[A-Za-z_][A-Za-z0-9_]*`。值係字串、boolean 或數字。Template 替換會以字串形式儲存。branch 算子會讀同一個值嘅原始 JSON 類型。Object 同 array 會被拒。最多 32 個 key，每個值最多 4096 個字元。之後嘅行會覆寫同一個 key。Attempt log 行 `xcom pushed token,n` 只會列出 key 名。其他 stdout 會留喺該 attempt log。

直接子 node（由該 node 出發嘅一條邊）可以喺 `command`、`code` 或 `sql` 讀一個 key：

```text
echo {{ xcom.up.token }}
```

`up` 係上游 node id。Worker 會喺算子開始之前替換值，所以 bash、python 或 sql_execute 執行嘅係替換後嘅欄位。值唔會複製入 `env` 或 stdin。缺 key 會令該 attempt 失敗，錯誤係 `xcom missing: <node>.<key>`。唔係直接父 node 會失敗，錯誤係 `xcom upstream is not a direct parent: <id>`。無效 JSON 會失敗，錯誤係 `xcom json is invalid`。flag 為 false 時，`XCOM` 行會留喺 log，乜都唔會發佈。

已發佈嘅值會按 run、node、key 儲存喺 `attempt_xcom`，所以佢哋喺執行之後仍然存在。只重跑下游 node 嘅 Clear 會讀佢冇郁過嘅上游 node 嘅已儲存值。Clear 重新跑嘅 node 會喺新 attempt 開始之前刪除它嘅舊 row；它下一次發佈會取代佢哋，唔再發佈嘅 key 亦唔會由之前嘅 attempt 留低。喺呢張表出現之前建立嘅 run 根本冇 row，所以缺 key 嘅行為同以前一樣。

Run 頁透過 `GET /runs/{id}/xcom` 讀呢啲 row，唔會解析 log 檔。每個 attempt 只會報告它自己發佈嘅 row，每個值保留原始 JSON 類型；冇 row 嘅 attempt（trigger 建立嘅佔位 attempt、舊 run，或者被 retention 清過嘅 run）會回 `{"status": "ok", "values": {}}`。儲存咗但唔係有限 JSON 嘅值會維持 log parser 舊有行為：該 attempt 會回 `{"status": "invalid", "reason": "xcom value is not finite: <key>"}`。呢啲 row 嘅保留策略見 [Retention](#retention)。

## Nginx

`docs/nginx.example.conf` 展示一個喺 8765 port 同 43123 port 前面嘅反向代理。API 同 Next.js 應用程式都唔會讀該檔。
