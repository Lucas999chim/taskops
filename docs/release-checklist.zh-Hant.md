# TaskOps — 發佈前檢查清單（腳手架）

[English](release-checklist.md) | **繁體中文**

倉：https://github.com/Lucas999chim/taskops · `main` · public
口徑（Lucas 已拍板）：角色名 `developer`；Clear **僅**在非 `running`/`queued` 時可清；彈窗**默認級聯下游但可選**；確認文案「I understand there is no automatic rollback, and I confirm.」。倉內若仍寫「僅 running 拒絕」屬待改註釋/實現，用例以本拍板爲準。  
標記：`✅ 今日可跑`｜`🚧 業務接線後接着跑（步驟已寫好）`  
新增行爲（concurrency、未發佈 / dry-run、歸檔、連接刪除、Cancel）的界面和接口文案默認英文；本腳手架其餘中文步驟不改。

---

## A. 起服（所有 UC 共用）

### A1. API ✅

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env    # 可選
uvicorn app.main:app --host 0.0.0.0 --port 8765
```

另開終端：

```bash
curl -s http://127.0.0.1:8765/health
```

| 步驟 | 操作 | 期望 |
|---|---|---|
| A1.1 | 執行上列安裝與啓動 | 進程不退出 |
| A1.2 | 以 curl 呼叫 `http://127.0.0.1:8765/health` | 正文恰好 `{"status":"ok"}` |
| A1.3 | 檢查 PostgreSQL 連線與 `backend/data/` | 所設定的 PostgreSQL 16 資料庫可回應簡單查詢；`credential.key` 存在，或 `backend/data/` 可寫入 |

### A2. Worker ✅

```bash
cd backend
source .venv/bin/activate
python -m app.worker
```

| 步驟 | 操作 | 期望 |
|---|---|---|
| A2.1 | 啓動 worker | 日誌含 `worker starting (poll=2.0s, retry=5.0s)`（間隔以 env 爲準） |
| A2.2 | 等一輪（隊列爲空） | 出現 `no queued run to claim` |
| A2.3 | Ctrl+C | `worker stopped`，乾淨退出 |

### A3. 前端 ✅

```bash
cd frontend
npm install
cp .env.example .env.local
npm run dev
```

| 步驟 | 操作 | 期望 |
|---|---|---|
| A3.1 | 打開 http://127.0.0.1:43123/ | 重定向到 `/tasks` |
| A3.2 | 看 `.env.local` | `NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8765` |

---

## B. 腳手架結構冒煙 ✅

| # | 操作 | 期望 |
|---|---|---|
| B1 | 確認目錄 | 根下有 `backend/` `frontend/` `docs/nginx.example.conf` `README.md` |
| B2 | `ls backend/app/models/` | 含 `run.py` `attempt.py` `dag.py` `dag_version.py` `role_mapping.py` `audit.py` `data_source.py` `host.py` |
| B3 | `ls frontend/app/(console)/` | 含 `tasks` `runs` `connections` `audit` `admin` |
| B4 | 常量自檢（在 `backend/` + venv） | 見下命令 |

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

期望：打印 `OK ...`，無 AssertionError。

---

## C. UC-01～13 可執行步驟

### UC-01 三件套起服與健康檢查 ✅

前置：無。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 按 A1 起 API | `/health` = `{"status":"ok"}` |
| 2 | 按 A2 起 Worker | 出現 `no queued run to claim` |
| 3 | 按 A3 起前端 | `/` → `/tasks` |
| 4 | 瀏覽器開 http://127.0.0.1:43123/admin | 頁內 API 探活成功（綠/成功 Alert，含 `/health` 響應） |
| 5 | 停掉 API 後刷新 `/admin` | HealthProbe 變爲失敗提示（可再起 API 恢復） |

通過標準：1–4 全過；5 可選。

---

### UC-02 路由殼全可達 ✅

前置：前端已起（API 可選）。

| # | 打開 URL | 期望看見 |
|---|---|---|
| 1 | `/login` | 標題「登錄」；用戶名/密碼錶單；說明 LDAP+本地 admin 未接入 |
| 2 | `/tasks` | 標題「任務」；Stub「骨架尚未…」；「新建任務」**禁用**；空表「暫無任務」；鏈接「打開設計畫布佔位」 |
| 3 | `/tasks/demo/design` | 標題含 `設計 · demo`；算子名單提示；空 React Flow；畫布 Panel「畫布佔位，算子尚未實現」 |
| 4 | `/runs` | 標題「運行」；狀態機文案；鏈接「打開運行詳情佔位」；空表「暫無運行」 |
| 5 | `/runs/demo` | 標題 `運行 demo`；Clear 警告；**Clear 按鈕禁用**；日誌路徑模板展示 |
| 6 | `/connections` | Tabs「數據源」「主機」；兩表皆空 |
| 7 | `/audit` | 見 UC-12。admin 有「刪除」和「清理更早記錄」；非 admin 無刪改入口 |
| 8 | `/admin` | 角色表四行 `admin/developer/operator/viewer`；API HealthProbe |
| 9 | 側欄依次點 任務/運行/連接/審計/管理 | URL 與高亮一致（`AppShell.tsx`） |

快捷入口：`/tasks` 點「打開設計畫布佔位」→ `/tasks/demo/design`；`/runs` 點「打開運行詳情佔位」→ `/runs/demo`。

---

### UC-03 設計器佔位與默認傳出文案 ✅

| # | 操作 | 期望 |
|---|---|---|
| 1 | 打開 `/tasks/demo/design` | 畫布渲染，無節點 |
| 2 | 嘗試拖動畫布空白處節點 | 無節點可拖（`nodesDraggable=false`） |
| 3 | 讀頁內 Alert | 寫明 `pass_output_to_downstream` **默認 false** |
| 4 | 讀 PageHeader description | 列出五算子：`sql_execute` `ssh` `bash` `timedelta` `python` |

🚧 補測（接線後）：調色板拖入五類節點；新建節點該字段默認爲 false；可保存到 `DagVersion.definition`。

---

### UC-04 角色枚舉與本地 admin 配置 ✅ / 🚧

**今日（模型+UI 文案）**

| # | 操作 | 期望 |
|---|---|---|
| 1 | 跑 B4 常量自檢 | `RoleName` 僅四值，含 `developer` 不含 `editor` |
| 2 | 打開 `/admin` 角色表 | 四行與上一致；註明角色名鎖定不可增 |
| 3 | 讀 `backend/.env.example` | 有 `LOCAL_ADMIN_USERNAME=admin`；**無密碼字段** |
| 4 | 讀 Stub | 本地 admin 來自 env，不在角色映射表 |

**🚧 接線後**

| # | 操作 | 期望 |
|---|---|---|
| 5 | 分別以 viewer/operator/developer/admin 登錄 | 能力符合矩陣（見舊版大綱 §UC-04）；viewer 不可觸發 Run；僅 admin 可改 `/admin` |
| 6 | 嘗試經 UI 再建本地應急 admin | 失敗 |

---

### UC-05 登錄殼 ✅ / 🚧

| # | 操作 | 期望 |
|---|---|---|
| 1 | 打開 `/login` | 用戶名、密碼、主按鈕「登錄」 |
| 2 | 任意填寫後點「登錄」 | 頂部 info：登錄尚未接入；主體是 LDAP，另有一個本地 admin |
| 3 | 點「返回任務列表」 | 到 `/tasks`（**現無鑑權門禁**） |
| 4 | 從頭欄點「登錄」 | 到 `/login` |

🚧 接線後：正確憑證進控制檯；錯誤憑證留在登錄頁；登出後直打業務 API → 401；未登錄訪問 `/tasks` 等 → 重定向 `/login`。

---

### UC-06 觸發 Run + concurrency 409 ✅

`concurrency` 是整數，≥ 1，新建任務默認 `1`。只統計 `queued` 或 `running` 的正式 Run。debug、try-run、dry-run 不佔槽。前置：API 已起；`$TOKEN` 見 README Exercise 的登錄（下文 UC-14～17 共用）。

| # | 操作 | 期望 |
|---|---|---|
| 1 | `POST /dags`，正文只有 `{"name":"<唯一名>"}`，不傳 `concurrency` | 201。`concurrency` 爲整數 `1`。`GET /dags` 與 `GET /dags/{id}` 同爲 `1` |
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

### UC-07 Run / Attempt 狀態機 🚧

今日：

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 中 `RunStatus` 五值 | `queued running success failed cancelled` |
| 2 | `/runs` 與 `/runs/demo` 文案 | 生命週期與上一致；說明 Attempt 與 Run 同步 |

接線後：

| # | 操作 | 期望 |
|---|---|---|
| 3 | 觸發 → Worker 領取 | `queued → running` |
| 4 | 成功結束 | → `success`；Attempt 同狀 |
| 5 | 失敗，或按 UC-17 cancel | 失敗爲 `failed`。cancel 只從 `queued` 或 `running` 直接到 `cancelled` |
| 6 | 非法跳躍（如 `success → running`，或對 `queued` 調 complete success） | API 400，`detail.message` 爲 `invalid transition`；Run 與 Attempt 保持原狀態 |

---

### UC-08 Worker 搶單 ✅ 空環 / 🚧 真搶

| # | 操作 | 期望 |
|---|---|---|
| 1 | 只起一個 `python -m app.worker` | 循環正常，見 UC-01 |
| 2 | 再開一個終端起第二個 worker | 兩個都連 DB、都打印 `no queued run to claim`；**都不改行** |
| 3 | 讀 `worker.py` 模塊頭註釋 | 寫明搶單鎖不是 API `concurrency` 鎖：worker 不返回 409，不寫 `trigger_rejected` |

🚧 接線後：投放一條 `queued` Attempt；雙 worker；僅一條變爲 `running`；另一進程不雙執行。

---

### UC-09 五算子 + 日誌路徑 ✅ 常量 / 🚧 執行（本刀先 bash + sql_execute）

Cancel 的可執行步驟在 UC-17。本表只保留算子與日誌。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4：`OPERATORS` | 含 `branch` |
| 2 | `/tasks/demo/design` 文案 | 五算子點名 |
| 3 | `/runs/demo` 日誌項 | 展示 `logs/{dag_id}/{run_id}/{attempt_id}.log` |
| 4 | `echo $PWD` 在 backend 看 `LOG_DIR` | 默認相對 `backend/logs`（文件腳手架期可不存在） |

🚧 **本刀（bash + sql_execute）接線後**：

| # | 操作 | 期望 |
|---|---|---|
| 5 | 線性兩節點均爲 `bash`（如 `echo a` → `echo b`），trigger + worker | 拓撲順序執行；兩 Attempt success；Run success；兩份日誌落在模板路徑 |
| 6 | `sql_execute` 指向測試 DataSource，合法 SQL | Attempt/Run success；日誌無明文密碼 |
| 7 | `sql_execute` 故意錯誤 SQL 或壞連接 | Attempt/Run failed；日誌與 API 響應無明文 secret |
| 8 | 上游 bash 失敗（exit 1）+ 下游 bash | 下游不跑成 success；Run failed |
| 9 | `ssh` / `python` / `timedelta` | 本表不測成功路徑。倉內已會執行，不是「顯式失敗」 |
| 10 | 長跑 `bash` 或 `sql_execute` 中 cancel | 見 UC-17。該請求內已是 `cancelled`；worker 側 best-effort 停進程組或打斷 SQL |
| 11 | `GET` DataSource/Connection 列表或詳情 | **無**密碼明文、無解密 secret 字段給前端 |
| 12 | Clear 後重跑 | 舊 Attempt 只讀不變；新 Attempt 再執行並寫新日誌 |

聲明外：LDAP；本表不把 `ssh`/`python`/`timedelta` 的成功路徑當必測。Cancel 的進程組與 SQL 打斷見 UC-17。

---

### UC-10 pass_output_to_downstream ✅

上游成功且開關爲 true 時，打印 `XCOM {"鍵": "值"}`（值爲字符串、布爾或數字），寫入該 run 的 `attempt_xcom`。直接下游在 `command`、`code` 或 `sql` 裏寫 `{{ xcom.<節點id>.<鍵> }}`。普通 stdout 不進入 env 或 stdin。缺鍵、非直接上游、非法 JSON、超長或超過 32 個鍵時，該 attempt 失敗，日誌寫明原因。清 run 未重跑的節點保留自己的 XCom 行，只重跑下游時仍可讀取；被重跑的節點會先刪除舊行，新發布覆蓋舊值。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 斷言 | `DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False` |
| 2 | 設計器節點開關說明 | 寫明默認關閉，以及打開後按上面的鍵值方式傳遞 |
| 3 | 兩節點邊；上游打印 `XCOM {"token":"..."}`；下游 `echo {{ xcom.up.token }}`；開關 false | 下游日誌沒有該值，並有 `xcom missing: up.token` |
| 4 | 同上，上游開關 true | 下游讀到該鍵；上游日誌有 `xcom pushed token`（這一行只有鍵名） |
| 5 | 上游 `echo` 普通文本，開關 true，下游 `cat` 或 `env` | 下游日誌沒有那段文本 |
| 6 | 兩節點 A → B；A 成功併發布 XCom；Clear 只選 B 重跑 | 只新增 B 的 attempt，A 不重跑；B 日誌仍讀到 A 的 `{{ xcom.A.token }}` |
| 7 | 再 Clear A 並級聯下游，A 第二次發佈不同的鍵集合 | A 的新值覆蓋舊值，舊鍵讀不到；下游讀到新值 |
| 8 | 跑完第 4 步後刪除 A 的 attempt log 檔，再開 run 詳情的 XCom 面板 | 仍讀到 A 的值：面板讀 `attempt_xcom`，不解析日誌 |
| 9 | 同一節點 Clear 重跑後，面板按 attempt 分開列 | 舊 attempt 值爲空 `{}`，新 attempt 讀到新值；JSON 類型保持（`true` 是布爾、`120` 是數字） |
| 10 | 打開一個從未跑過、或早於 `attempt_xcom` 表就存在的 run 的 XCom 面板 | `{"status": "ok", "values": {}}`，無報錯 |

---

### UC-11 Clear ✅ 文案殼 / 🚧 行爲

**拍板規則**：`running` **或** `queued` → 拒絕 Clear；其餘狀態可清；彈窗默認勾選「級聯下游」但可取消；確認輸入必須等於 `CLEAR_CONFIRM_TEXT`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | B4 | `CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."` |
| 2 | 打開 `/runs/demo` | 見 Clear 相關提示與禁用按鈕（腳手架文案可能仍只寫 running——記爲文案債，實現須拒 queued） |
| 3 | 看 Clear 按鈕 | **disabled**（腳手架） |

🚧 接線後（以拍板爲準，不跟舊註釋「僅 running」）：

| # | 操作 | 期望 |
|---|---|---|
| 4 | 對 `running` Run 調 Clear | 拒絕 |
| 5 | 對 `queued` Run 調 Clear | **拒絕**（與拍板一致；若倉註釋未改，開 issue/PR 改註釋與實現） |
| 6 | 對 `success`/`failed`/`cancelled` 調 Clear，確認字**差一字** | 拒絕 |
| 7 | 確認字完全一致、級聯保持默認勾選 | 本 Run + 下游清除 |
| 8 | 確認字正確、**取消**級聯勾選 | 只清本 Run，下游保留 |
| 9 | 打開彈窗後點取消 | 數據仍在 |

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
| 9 | 讀 `backend/app/models/audit.py` 註釋 | 業務寫入禁止 UPDATE/DELETE；管理員清理走 `app.services.audit_purge` |

---

### UC-13 Admin ✅ 殼 / 🚧 鑑權

| # | 操作 | 期望 |
|---|---|---|
| 1 | `/admin` | 四角色表 + 本地 admin 說明 + HealthProbe |
| 2 | 側欄「管理」可進（現無角色門禁） | 頁可打開 |

🚧：非 admin → 前端隱藏入口且 API 403；admin / 本地 `LOCAL_ADMIN_USERNAME` 可進；不可 UI 創建第二個本地應急賬號。

---

### UC-14 未發佈文案與 dry-run ✅

正式 trigger 不能跑未發佈的任務或版本。debug 與 dry-run 可以，並且不發佈那份 definition。dry-run 只檢查圖、配置和連接，不執行算子。前置同 UC-06 的 `$TOKEN`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 新建任務，不發佈版本。`POST /dags/{id}/trigger` 正文 `{}` | 400。`detail` 恰好 `This task is unpublished. You can only edit, debug, and dry-run it.` |
| 2 | `POST /dags/{id}/debug`，definition 裏 bash 會寫一個標記文件 | 201。`debug` 爲 true，`dry_run` 爲 false。`GET /dags/{id}/versions` 不含該 `dag_version_id`（未發佈快照）。`GET /dags/{id}/debug-runs` 含該 run；`GET /runs` 不含 |
| 3 | 另建任務。`POST /dags/{id}/dry-run`，definition 裏 bash 會寫 `/tmp/dry-marker` | 201。`dry_run` 爲 true，`debug` 爲 true。`GET /dags/{id}/dry-runs` 含該 id；`GET /runs`、`GET /dags/{id}/runs`、`GET /dags/{id}/debug-runs` 都不含 |
| 4 | 先 cancel 掉其它 `queued` Run（含步驟 2 的 debug）。隊列裏只留這一條 dry-run，再在 `backend/` 跑 `python -m app.worker --once` | Run 爲 `success`。日誌含 `dry-run: bash checked; not executed`。`/tmp/dry-marker` 不存在。日誌無明文密碼 |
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

### UC-15 歸檔最新版本 ✅

`POST /dags/{id}/versions/{version_id}/archive` 歸檔已發佈版本，行還在。`GET /dags/{id}/versions` 包含已歸檔行。最新已發佈且未歸檔的版本返回 400。再歸檔同一個舊 id 仍是 archived。沒有 unarchive。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 只發布 v1。`POST .../versions/{v1}/archive` | 400。`detail` 恰好 `The latest version cannot be archived.`。`GET /dags/{id}/versions` 仍只有 v1，`archived` 爲 false |
| 2 | 再發布 v2、v3。歸檔 v3 | 同樣 400。三版都還在列表裏 |
| 3 | 歸檔 v1，再歸檔 v2 | 都 200，響應 `archived` 爲 true。再歸檔 v3 仍 400。`GET .../versions` 仍含 v1、v2、v3，其中 v1 與 v2 的 `archived` 爲 true，v3 爲 false |
| 4 | 對已歸檔的 v1 再 `POST .../archive` | 200，仍是 archived。`POST .../versions/{v1}/unarchive` 爲 404。沒有 unarchive |
| 5 | `POST /dags/{id}/debug` 寫入未發佈快照後，再歸檔當前最新已發佈版；然後歸檔該快照 id | 最新已發佈版仍 400，detail 仍是 latest 那句。快照爲 400，detail 爲 `This version is not published and cannot be run formally. You can debug or dry-run it.` |
| 6 | 打開設計頁版本表 | 最新一行是英文 `Latest`，沒有 Archive。更舊一行有 Archive。確認文案寫明 archive cannot be undone |
| 7 | 歸檔舊版後看設計頁版本表、Debug target，以及任務頁 Run 的版本菜單 | 已歸檔行仍在，灰色並標 `Archived`，沒有 Archive，也不能選作 debug、dry-run、try 或正式 Run。該版本已有的 Run 仍能打開 |

```bash
# $DAG 已有唯一任務名。依次發佈 v1、v2 後：
curl -s -o /tmp/archive-latest.json -w '%{http_code}\n' \
  -X POST "http://127.0.0.1:8765/dags/$DAG/versions/$LATEST/archive" \
  -H "authorization: Bearer $TOKEN"
# 只有一版，或 $LATEST 是當前最大已發佈版本號時：400
# The latest version cannot be archived.
```

---

### UC-16 刪除連接的引用掃描 ✅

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

### UC-17 Cancel：直接進入 cancelled ✅

只允許從 `queued` 或 `running` cancel。這一次 `POST /runs/{id}/cancel` 把 Run 和可寫 Attempt 寫成終態 `cancelled`。沒有 `cancelling`、`cancel_requested`、`try_cancel`、`cancel_failed`。worker 裏的 `CancelWatch` 看到 run 不再是 `running` 之後 best-effort 停掉正在做的算子：bash / python / ssh / timedelta 對進程組發 SIGTERM；`sql_execute` 在 driver 支援時對 SQL 連接呼叫 `cancel()`。運行詳情只在這兩個狀態顯示 Cancel，按鈕轉圈只表示這次請求還沒返回。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 跑 B4 的 `RunStatus` | 只有 `queued` `running` `success` `failed` `cancelled` |
| 2 | 正式 Run 仍是 `queued` 時 `POST /runs/{id}/cancel` | 200。響應裏 `status` 與 Attempt 已是 `cancelled`。同任務再 trigger 爲 201 |
| 3 | 對 `success` 或 `failed` 再 cancel | 400。`detail.message` 爲 `invalid transition`，`current` 是原狀態，`target` 爲 `cancelled`。GET 狀態不變 |
| 4 | 發佈 bash：`sleep 30; echo ran > /tmp/cancel-marker`。另開 `python -m app.worker`。Attempt 變爲 `running` 後立刻 cancel | 該 HTTP 響應已是 `cancelled`。worker 回到空閒。日誌含 `process group killed`。`/tmp/cancel-marker` 不存在 |
| 5 | 建 PostgreSQL 數據源。`sql_execute` 跑一條很長的遞歸查詢，`timeout_seconds` 設 30。`running` 後 cancel | 響應已是 `cancelled`。日誌含 `cancelled sql_execute` |
| 6 | 打開 `/runs/{id}` | 僅 `queued` 或 `running` 有 Cancel。確認文案爲英文：`The run becomes cancelled immediately. Queued work is released. Work already running stops on a best-effort basis.` |

```bash
# $RUN 爲仍 queued 的正式 run
curl -s -X POST "http://127.0.0.1:8765/runs/$RUN/cancel" \
  -H "authorization: Bearer $TOKEN"
# "status": "cancelled"，attempts 裏也是 cancelled
```

---

### UC-18 XCom／attempt log／run 歷史保留清理 ✅

三個只由 worker 執行的 sweep 只清理已完結 run（`success` / `failed` / `cancelled`）；`queued` / `running` 一律不碰。每個截止期以日為單位，`0` 代表該類資料永久保留。`ATTEMPT_XCOM_RETENTION_DAYS`（預設 30）以約 500 筆一批刪除過期的 `attempt_xcom` 行；`ATTEMPT_LOG_RETENTION_DAYS`（預設 30）刪除過期的 attempt log 檔；`RUN_HISTORY_RETENTION_DAYS`（預設 `0`，永久保留 run 歷史）以每批 200 個為單位，刪除 `finished_at` 早於截止期的已完結 run 及其 `connection_slots`、`attempt_xcom`、`run_node_deps`、`run_input_files`、`schedule_fires`、`attempts`、`runs` 資料列與 `LOG_DIR` 目錄。沒有 `finished_at` 的 run 一律不會被選中。已沒有 run 引用且沒有 active task 指向的未發佈 debug／try-run snapshot 版本會隨過期 run 一併刪除。worker 啓動時清一次、之後至多每小時一次；`python -m app.worker --sweep-retention` 單跑一次。只有刪除行、log 檔、run 或孤立 snapshot 的 sweep 才會寫一條 `retention_sweep` 審計（記三個 cutoff 與數量，包括 `deleted_runs`、`deleted_dag_versions`、`run_history_cutoff`）；只清空資料夾不寫。空資料夾只在 log root 之下清，且只清已完結 run 所屬者：`queued` / `running` run 的空目錄保留，run id 無法解析或資料庫中沒有記錄的目錄保留，dag 層目錄與 root 本身保留。審計不在清理範圍，仍跟隨自身的清除政策。

已知取捨：XCom 過期後，舊 run 再 Clear 下游會 `xcom missing`；log 過期後，UI 仍列出 attempt 但舊 log 打開為空。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 設 `ATTEMPT_XCOM_RETENTION_DAYS=30`、`ATTEMPT_LOG_RETENTION_DAYS=30` 並保持 `RUN_HISTORY_RETENTION_DAYS=0`。造一個完結 run，將它的 XCom 行與 log 檔改爲 40 天前；再造一個剛完結的 run | sweep 後舊 run 的行與檔被刪、新 run 的保留，舊 run row 仍在；審計寫入一條 `retention_sweep`，detail 記各 cutoff 與數量 |
| 2 | 同樣過期數據，但 run 是 `queued` 或 `running` | 行與檔原樣保留，無審計 |
| 3 | 三項設定都為 `0`，數據再舊 | 完全不清（無資料列、無 log 檔、無 run 被刪），無審計 |
| 4 | 第 1 步之後再跑一次 sweep | 行數 0、檔數 0，審計不新增 |
| 5 | `python -m app.worker --sweep-retention` | 跑一次 sweep 後退出，效果同上 |
| 6 | 完結 run 的 run 目錄清空後 sweep | 該 run 目錄被刪；dag 層目錄與 root 保留 |
| 7 | `queued` / `running` run 手動建一個空 run 目錄，再 sweep | 目錄原樣保留 |
| 8 | log root 下放非 run 目錄（run id 非整數、或 DB 無此 run），root 外也放一個 | DB 無記錄／無法解析的目錄保留，root 外不動，root 保留 |
| 9 | 舊行清掉後開該 run 的 XCom 面板，或 Clear 只選下游 | 面板值空 `{}`；Clear 報 `xcom missing: <node>.<key>`（預期取捨） |
| 10 | 設 `RUN_HISTORY_RETENTION_DAYS=30`。造一個 `finished_at` 為 40 天前的完結 run，連同其 attempts、connection slots、XCom 行、依賴行、輸入檔案、schedule fires 與 log 目錄；另外保留一個近期完結 run 與一個舊的 `queued`／`running` run | 舊完結 run、所有子資料列與其 log 目錄被刪；近期與 `queued`／`running` run 保留；結果與 `retention_sweep` 審計記下 `deleted_runs` 與 `run_history_cutoff` |
| 11 | 在一個過期 debug／try-run run 之外，另備一個沒有剩餘 run 引用且沒有 active task 指向的孤立未發佈 snapshot，加上一個已發佈／active 版本與一個仍被近期 run 引用的 snapshot | 只有孤立的未發佈 snapshot 被刪（`deleted_dag_versions`）；已發佈／active 版本與仍被引用的 snapshot 保留 |

```bash
cd backend
ATTEMPT_XCOM_RETENTION_DAYS=30 ATTEMPT_LOG_RETENTION_DAYS=30 \
  RUN_HISTORY_RETENTION_DAYS=0 python -m app.worker --sweep-retention
```

---

### UC-19 HTTP operator 憑據範圍 ✅

具有 Basic 或 Bearer 認證的連線只會向其自身的 base origin 發送憑據。絕對請求 URL 必須保持與 base 相同的 scheme、host 與 port（明確寫出的預設 port 與省略時視為相同）；跨 origin 的絕對 URL 會在任何請求送出之前失敗。沒有認證的連線仍然可以請求其他 host。不跟隨重新導向。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 建立帶認證的 `http` 連線；發佈一個 `path` 為 base origin 絕對 URL 的 node；觸發 | attempt 成功，請求帶有設定的 `Authorization` header |
| 2 | 同一連線；`path` 為另一 origin（不同 host 或 port）的絕對 URL；觸發 | attempt 失敗，錯誤為 `path must stay on the base origin`；其他 origin 沒有收到任何請求，亦沒有送出 `Authorization` header；log 與錯誤均不含密碼或 token |
| 3 | 沒有認證的 `http` 連線；`path` 為另一 origin 的絕對 URL；觸發 | attempt 成功，且沒有送出 `Authorization` header |
| 4 | 相對路徑（以 `/` 開頭與否皆可）於任何連線 | 與 `base_url` 合併，行為與之前完全相同 |

---

### UC-20 郵件 HTML 淨化 ✅

`send_email` node 的 `body_html` 在儲存之前會先淨化：只保留 p、br、b、strong、i、em、u、ul、ol、li、a[href]、blockquote、code、pre，連結只保留 http、https、mailto。版本與草稿 payload 在讀取時會再次淨化，編輯器渲染前亦以 DOMPurify 再淨化一次，所以規則實施之前寫入的 row 亦不會執行 script。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 發佈一個 `send_email` node，其 `body_html` 含 `<script>`、`<img onerror>`、`<svg onload>`、`<style>`、`<iframe>` 及 `javascript:` 連結；然後讀取 `GET /dags/{id}/versions` | 回傳的 `body_html` 保留格式（p、b、i、br、ul），不含 script、img、svg、style、iframe、on* 屬性、javascript:、data: 或相對連結 |
| 2 | 將同一段 HTML 存為畫布草稿再讀回 | 草稿 payload 以同樣方式淨化 |
| 3 | 一條在規則實施之前寫入的 `body_html` row（直接寫入不安全 HTML） | `GET /dags/{id}/versions` 在讀取時淨化；不會有原始 script 到達客戶端 |
| 4 | 打開設計頁並聚焦郵件內文編輯器 | 編輯器渲染淨化後的 HTML；沒有 script 執行，亦沒有事件處理器殘留 |

---

### UC-21 Session 絕對與閒置過期 ✅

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

### UC-22 PostgreSQL 16 生產資料庫 ✅

api 與 worker 以同一個 `DATABASE_URL` 運行於 PostgreSQL 16，既有資料庫在啟動時就地升級。關鍵區段以 transaction-scoped advisory lock 保持單一寫入語義。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 空的 PostgreSQL 16 資料庫；啟動 api 與 worker | schema 建立成功，登入成功，`GET /health` 回傳 ok |
| 2 | 舊 PostgreSQL schema（缺 session lifetime 欄位、`runs.inputs`、較新的 slot kind）；連續啟動兩次 | 兩次都成功；第一次就地加欄與索引，第二次無副作用，既有 row 保留 |
| 3 | 在 PostgreSQL 登入，呼叫 `GET /auth/me`，等待超過閒置時限後再呼叫 | 401 原因為 `session idle timeout`，且不含 token |
| 4 | 令 session 失效超過 `SESSION_PURGE_GRACE_DAYS` 後重啟 | 同一套 purge 分批刪除；有效 session 保留 |
| 5 | 兩個 worker 同時認領同一條 queued run | 只有一個成功；另一個看到佇列為空 |
| 6 | 在 PostgreSQL 直接 UPDATE append-only audit / pinned `runs.inputs` | 由 PostgreSQL trigger 拒絕 |
| 7 | 執行 `docker compose -f docker-compose.live-sql.yml up -d --wait`，再以 `TEST_POSTGRES_URL` 跑 backend pytest | 全量測試在 PostgreSQL 16 上通過；沒有 PostgreSQL-only 測試被跳過 |

---

### UC-23 Login token 即時可用 ✅

Login 與 service token exchange 會在送出回應之前 commit session row，因此交回 caller 的 token 即時對任何資料庫連線可見。commit 失敗會回 500，且不會留下 row。

| # | 操作 | 預期 |
|---|---|---|
| 1 | 登入後立即以另一個連線用新 token 呼叫 `GET /auth/me` | 200 |
| 2 | 在 PostgreSQL 重複「登入 → 即時 `GET /auth/me`」20 次 | 20 次全部 200 |
| 3 | 以錯誤密碼登入 | 401 `invalid credentials`；`auth_sessions` 不會新增 row |
| 4 | 以 service account client id／secret 換 token，然後立即呼叫 `GET /auth/permissions` | 200；service token row 已 commit |

---

### UC-24 SQL statement 切分 ✅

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

## D. 今日最短通過包（約 15 分鐘）

1. A1 → A2 → A3  
2. B4 常量自檢  
3. UC-01、UC-02 全表、UC-03、UC-05.1–4、UC-04.1–4、UC-11.1–3、UC-12、UC-13.1  
4. 結果記錄：日期 / 機器 / 是否全綠 / 失敗項編號  
5. 記下腳手架 Clear 文案是否仍只提 running（文案債，不擋今日冒煙）
6. 已落地 API：UC-06、UC-14、UC-15、UC-16、UC-17（需 `$TOKEN`）

業務 PR 落地後按各 UC 的 🚧 行接着勾；Clear 實現必須拒 `queued`。

---

## E. 已拍板口徑（相對腳手架註釋）

| 點 | 用例口徑（Lucas 拍板） | 倉現狀注意 |
|---|---|---|
| 角色 | `viewer` / `operator` / `developer` / `admin` + 本地應急 admin | 已與倉一致 |
| Clear 可清條件 | **非** `running` **且非** `queued` | 註釋/UI 若仍寫「僅 running 拒絕」→ 開發人員需改成也拒 `queued` |
| Clear 級聯 | 彈窗**默認級聯下游，可選關閉** | 實現時默認勾選、可取消 |
| Clear 確認文案 | `I understand there is no automatic rollback, and I confirm.` | 常量 `CLEAR_CONFIRM_TEXT` 已對齊 |
| 設計路由 | `/tasks/[id]/design` | 已與倉一致 |
| concurrency | 整數，默認 `1`。正式 Run 佔槽；debug / try-run / dry-run 不佔。滿則 409 + holder | 見 UC-06 |
| 未發佈 / dry-run | 正式 trigger 400，文案允許 edit、debug、dry-run。dry-run 不執行算子，不進正式歷史 | 見 UC-14 |
| 歸檔 | 最新已發佈版本 400，`The latest version cannot be archived.` 沒有 unarchive | 見 UC-15 |
| 刪除連接 | 任意 `data_source` / `host` 鍵（含嵌套、任意算子）。未發佈 debug 快照仍阻止；已歸檔版本不阻止 | 見 UC-16 |
| Cancel | 僅 `queued`\|`running`，該請求直接 `cancelled`。`CancelWatch` best-effort 停進程組或打斷 SQL | 見 UC-17 |
| API | 上列路徑已落地；`/health` 仍公開 | 登錄後帶 Bearer。見 README Exercise |
| 審計 | 業務寫入仍 append-only，普通寫入不可 UPDATE/DELETE。僅 admin 可 `DELETE /audits/{id}` 或 `POST /audits/purge` 按截止時間歸檔/清理 | 非 admin 403。審計頁有對應入口。見 UC-12 |
| List pages | `GET /runs`, `GET /audits`, `GET /dags/{id}/runs`, `GET /dags/{id}/debug-runs`, and `GET /dags/{id}/dry-runs` take `limit` (default 50, max 200) and `offset` (default 0). The body is `items`, `total`, `limit`, `offset`, `has_more`. Runs and audits are newest id first. | Runs, Audit, and task history show next/prev. `GET /dags` stays a full list. |

*品質驗證 · 可執行檢查清單版 · 對齊 README 與前端殼文案*
