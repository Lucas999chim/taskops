# 自訂算子外掛

TaskOps 可從應用程式映像之外的 Python 檔案載入自訂算子。API 與 worker 會掃描同一個目錄 `TASKOPS_PLUGINS_DIR`，並將已載入的外掛合併到 `GET /operators/catalog`，與二十三個內建算子並列。新增、修改或刪除檔案後不需要重新啟動；Admin → Plugins 頁面亦提供一鍵重新載入。

## 掛載目錄

此目錄對 API 與 worker 而言是唯讀輸入：

```yaml
# docker-compose.yml
services:
  api:
    environment:
      TASKOPS_PLUGINS_DIR: /plugins
    volumes:
      - ./plugins:/plugins:ro
```

- `TASKOPS_PLUGINS_DIR` 可為絕對路徑，或相對於程序工作目錄的路徑。留空或未設定代表不使用自訂算子；目錄不存在時，管理頁面會回報狀態，但算子目錄仍可正常運作。
- 外掛可為頂層 `*.py` 檔案，或包含 `__init__.py` 的套件目錄。巢狀目錄不會個別掃描為外掛。
- 名稱以 `_` 或 `.` 開頭的項目不會載入為外掛，因此 `_shared/` 可存放共用輔助模組。外掛根目錄會加入 `sys.path`，外掛可使用 `from _shared.helper import value` 匯入。
- 符號連結必須解析至外掛根目錄之內。若連結逃逸至根目錄之外，會回報為載入錯誤。

## MANIFEST

檔案或套件需提供 `MANIFEST` 對應表：

```python
MANIFEST = {
    "id": "load_warehouse",
    "label": "Load Warehouse",
    "category": "Custom",
    "description": "Runs one query and publishes the row count.",
    "icon": "Database",
    "kind": "standard",
    "params": [
        {
            "name": "source",
            "label": "Source",
            "type": "connection",
            "connection_kind": "data_source",
            "required": True,
        },
        {
            "name": "sql",
            "label": "SQL",
            "type": "text",
            "required": True,
            "templateable": True,
        },
    ],
}
```

| 鍵 | 必填 | 說明 |
| --- | --- | --- |
| `id` | 是 | 算子 ID，格式為 `[A-Za-z_][A-Za-z0-9_-]{0,63}`。不得與內建算子或其他已載入外掛相同。 |
| `label` | 是 | 算子面板與檢查器顯示的名稱。 |
| `category` | 否 | 算子面板分組，預設為 `Custom`。內建分組包括 `Code`、`Command`、`Database`、`Network`、`Remote`、`Control`、`Messaging` 與 `Examples`。 |
| `description` | 否 | 單行說明文字。 |
| `icon` | 否 | Lucide 圖示名稱。未知名稱會回退為 `Puzzle`。 |
| `kind` | 否 | `standard`（預設）或 `branch`。 |
| `params` | 否 | 參數物件清單。 |

每個參數支援下列欄位：

| 欄位 | 說明 |
| --- | --- |
| `name` | 設定鍵，格式為 `[A-Za-z_][A-Za-z0-9_]{0,63}`。 |
| `label` | 欄位標籤；預設為名稱加上空格。 |
| `type` | `string`、`text`、`number`、`boolean`、`select` 或 `connection`。 |
| `required` | 值為空時，發佈與除錯會被拒絕。 |
| `default` | 新節點的預設值，亦用於已儲存設定缺少該鍵時。 |
| `options` | `select` 的允許值。 |
| `connection_kind` | `connection` 必填：`data_source`、`host`、`http_connection` 或 `smtp_connection`。 |
| `templateable` | 允許 `{{ xcom.up.key }}` 取代；`string` 與 `text` 預設為 true。 |
| `description` | 檢查器顯示的說明文字。 |

### 參數型別

| 型別 | 儲存值 | 檢查器控制項 |
| --- | --- | --- |
| `string` | 字串 | 單行輸入 |
| `text` | 字串 | 多行編輯器 |
| `number` | 數字 | 數字輸入 |
| `boolean` | 布林值 | 開關 |
| `select` | `options` 其中之一 | 下拉選單 |
| `connection` | 連線名稱或 ID | 依 `connection_kind` 篩選的下拉選單 |

缺少必填值時，外掛執行前即會令該次嘗試失敗。當 `options` 非空時，`select` 值必須為其中一項。連線值由父程序解析，因此憑證不會傳入外掛。

## 進入點

外掛需定義 `run(params, ctx)`；亦可使用 `execute(params, ctx)` 作為別名。`params` 包含已儲存的設定，並補上 manifest 預設值。對於 `connection` 參數，其值為已儲存的連線名稱或 ID，而非憑證。

`ctx` 提供與 `taskops` 模組相同的輔助方法：

```python
def run(params, ctx):
    ctx.push_xcom(rows="2")
    upstream = ctx.get_xcom("seed", "token", default="none")
    me = ctx.get_context()
    connection = ctx.get_connection(params["source"])
    return {"status": "ok"}
```

`standard` 外掛的回傳值會被忽略；請以 `push_xcom` 發佈輸出。`kind: "branch"` 外掛的回傳值用於選擇下游節點：可回傳單一節點 ID 或節點 ID 清單。空清單代表不執行任何分支。每個回傳節點都必須是直接下游節點。

## TaskOps Python SDK

`python`、`python_branch` 與外掛節點均可匯入內建的 SDK：

```python
from taskops import get_connection, get_context, get_xcom, push_xcom, variable
```

### 連線

`get_connection(name, kind=None)` 會傳回既有已儲存連線的 hook。當名稱在四種連線型別中唯一時，可省略 `kind`。`kind` 接受儲存名稱或友善別名。

| 型別 | 別名 | Hook 方法 |
| --- | --- | --- |
| `data_source` | — | `query(sql, params=None)`、`execute(sql, params=None)`、`connect()`（DB-API 形式的代理） |
| `host` | `ssh`、`sftp` | `run(cmd)`、`get_file(remote, local)`、`put_file(local, remote)`、`listdir(path)`、`exists(path)` |
| `http_connection` | `http` | `request(method, path, headers=None, body=None, json=None)`、`get`、`post`、`put`、`patch`、`delete` |
| `smtp_connection` | `smtp`、`email` | `send_email(to, subject, body_text="", body_html="", cc=None, bcc=None, attachments=None)` |

```python
rows = get_connection("warehouse").query("select 1 as n")
host = get_connection("edge", kind="host")
result = host.run("hostname")
response = get_connection("billing", kind="http").get("/health")
```

未知名稱會引發 `ConnectionNotFoundError`。若名稱存在於多種型別而未指定 `kind`，會引發 `AmbiguousConnectionError`。hook 的 `repr`／`str` 僅輸出中繼資料；實際操作由父程序執行，憑證值會從 attempt log 中遮蔽。

### XCom

- `get_xcom()` 傳回每個直接父節點的 `{node_id: {key: value}}`。
- `get_xcom("up")` 傳回該父節點的所有值。
- `get_xcom("up", "token")` 傳回單一值。
- `get_xcom(key="token")` 會搜尋直接父節點；若多於一個父節點發佈該鍵，會引發 `XcomLookupError`。

`push_xcom(**kwargs)` 透過既有的 `XCOM` stdout 協定發佈字串、數字或布林值。僅可直接父節點可見；非上游節點會傳回預設值。

### 變數

`variable(key, default=...)` 會先讀取 task-local 變數，再讀取執行所屬觸發身分所屬團隊的 team-scoped 集中式 Variable，最後讀取 Global 集中式 Variable；回傳字串值。缺少鍵且未提供 `default` 時會引發 `KeyError`。祕密集中式 Variable 由父程序解密、登記到日誌遮蔽器，並在 attempt log 中遮蔽。遮蔽器只在行內遮蔽至少 4 個字元（`_REDACT_MIN = 4`）的祕密；較短的祕密只有在整行去空白後就是該值時才會遮蔽。

### 內容

`get_context()` 傳回 `run_id`、`dag_id`、`attempt_id`、`node_id`、`mode`、`workdir` 與 `run_dir`。在節點之外，身分欄位為 `None`，`workdir` 為目前目錄。在節點之內，`run_dir`（亦即 `TASKOPS_RUN_DIR`）是每次 attempt 的暫存檢視；節點結束時新增或變更的檔案會 atomic promote 回共享 run 目錄。跨節點交接請傳相對路徑，不要傳該次 attempt 的絕對 `run_dir` 字面路徑。

### 本機測試

`taskops.testing.mock_connections` 以程序內的模擬物件取代 broker：

```python
import taskops
from taskops.testing import mock_connections

with mock_connections({
    "warehouse": {"kind": "data_source", "rows": [{"n": 1}]},
    "edge": {"kind": "ssh", "run": lambda command: {"exit_code": 0, "stdout": "ok"}},
    "api": {"kind": "http", "status_code": 200},
    "mail": {"kind": "smtp", "to": ["ops@example.com"]},
}):
    assert taskops.get_connection("warehouse").query("select 1") == [{"n": 1}]
```

模擬亦接受 `query`、`execute`、`get_file`、`put_file`、`listdir`、`exists`、`http_request`、`smtp_send`、`connect` 與 `rows`。每個規格需有 `kind`；亦可傳入含 `name` 的規格清單。

## Admin → Plugins

管理頁面為全域管理員提供 **Plugins** 分頁。此頁面呼叫 `GET /admin/plugins` 並顯示：

- 已設定的目錄，以及其狀態為就緒、不存在或未設定；
- 已載入外掛數量、載入錯誤數量與最後掃描時間；
- 每個已載入外掛的名稱、算子 ID、分類、型別、檔案路徑與修改時間；
- 每個載入失敗檔案的紅色卡片，包含剖析或 manifest 錯誤；
- 無外掛時的空白狀態，附上 `TASKOPS_PLUGINS_DIR` 與 Compose 掛載範例。

**Reload plugins** 會呼叫 `POST /admin/plugins/reload`，強制重新掃描並傳回相同結構。頁面隨後會清除瀏覽器的算子目錄快取，因此返回 Design 頁面時可立即看到新目錄，不需等待一般的三十秒重新整理期間。兩個端點皆僅限全域管理員使用。

## 失敗處理與限制

每個外掛均在獨立解譯器中編譯、執行與掃描。語法錯誤、無效 manifest、重複 ID、與內建 ID 衝突或符號連結逃逸，皆會成為錯誤清單中的一筆；不會令 API、worker 或其他外掛停止運作。manifest 探查具有實際時間上限（`PLUGIN_MANIFEST_TIMEOUT_SECONDS`，預設五秒）。

執行時使用與 `python` 算子相同的沙箱：`python -I`、父程序的連線 broker、日誌遮蔽、取消監看、逾時、程序群組與資源限制。外掛引發例外或非零結束時，該次嘗試會失敗，並將 traceback 寫入 attempt log。

完整範例請參閱 [`plugins/example_echo.py`](../plugins/example_echo.py)，其涵蓋全部六種參數型別。
