# Demo DB Sandbox (Optional)

Start an isolated PostgreSQL 16 sandbox database to try TaskOps's six Database operators (`sql_execute`, `sql_check`, `sql_branch`, `sql_export`, `file_import`, and `sql_sensor`) without touching TaskOps's own metadata database.

Default `docker compose up` does **not** start `demo-db`; it is opt-in via `--profile demo-db`.

## 1. Start the sandbox database

```bash
docker compose --profile demo-db up -d
```

Optional overrides (`.env` or shell):

- `DEMO_DB_NAME` (default `taskops_demo`)
- `DEMO_DB_USER` (default `demo_user`)
- `DEMO_DB_PASSWORD` (default `demo_pass`)
- `DEMO_DB_HOST_PORT` (default `5433`, bound to `127.0.0.1` only)

On first startup, `examples/demo-db/init.sql` creates and seeds:

- `demo_orders` (`id`, `order_date`, `region`, `amount`, `status`) — 8 sample orders (6 `paid`)
- `demo_daily_summary` (`summary_date`, `total_orders`, `total_amount`, `updated_at`)
- `demo_import_staging` (`sku`, `qty`, `unit_price`, `batch_date`)

## 2. Create the `demo-postgres` Data Source

In TaskOps, open **Connections → Data Sources** and add a PostgreSQL connection named **`demo-postgres`**:

- **Driver**: `PostgreSQL`
- **JDBC URL** (when TaskOps runs in Docker Compose):
  `jdbc:postgresql://demo-db:5432/taskops_demo`
- **JDBC URL** (when TaskOps API/worker run directly on the host):
  `jdbc:postgresql://127.0.0.1:5433/taskops_demo`
- **Username**: `demo_user`
- **Password**: `demo_pass`

> **Network policy note:** SQL data source connections connect directly and do not require any private-network environment override. (`HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS` only governs `http` / `http_sensor` operators.)

Click **Test** to confirm connectivity.

## 3. Import and run the SQL demo task

1. Open **Tasks → Import JSON** and upload `examples/demo-db/sql-operators-demo.taskops.json`.
   (Make sure the `demo-postgres` Data Source already exists so the import binds it automatically.)
2. **Publish** the imported draft.
3. Click **Trigger** to run the workflow end-to-end:
   - `refresh_summary` (`sql_execute`) upserts daily paid-order totals into `demo_daily_summary`
   - `check_summary` (`sql_check`) verifies `demo_daily_summary` is non-empty
   - `branch_has_volume` (`sql_branch`) routes the `true` edge when total paid volume > 0
   - `export_orders_csv` (`sql_export`) exports paid orders to the run directory as CSV
   - `import_staging` (`file_import`) loads that CSV into `demo_import_staging` (`truncate_insert`)
   - `wait_staging_rows` (`sql_sensor`) confirms imported rows exist in `demo_import_staging`
   - `join_done` (`empty`) completes the branch join

## 4. Clean up

Stop the stack and remove the sandbox volume when finished:

```bash
docker compose --profile demo-db down -v
```
