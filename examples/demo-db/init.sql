-- Isolated sandbox schema and seed data for TaskOps SQL operator demos.
-- Mounted read-only into the opt-in `demo-db` Compose service.

CREATE TABLE IF NOT EXISTS demo_orders (
    id INTEGER PRIMARY KEY,
    order_date DATE NOT NULL,
    region VARCHAR(16) NOT NULL,
    amount NUMERIC(12, 2) NOT NULL,
    status VARCHAR(24) NOT NULL
);

CREATE TABLE IF NOT EXISTS demo_daily_summary (
    summary_date DATE PRIMARY KEY,
    total_orders INTEGER NOT NULL,
    total_amount NUMERIC(14, 2) NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS demo_import_staging (
    sku VARCHAR(64) NOT NULL,
    qty INTEGER NOT NULL,
    unit_price NUMERIC(12, 2) NOT NULL,
    batch_date DATE NOT NULL
);

INSERT INTO demo_orders (id, order_date, region, amount, status) VALUES
    (1001, DATE '2026-12-01', 'APAC', 120.50, 'paid'),
    (1002, DATE '2026-12-01', 'EMEA', 245.00, 'paid'),
    (1003, DATE '2026-12-01', 'AMER', 89.90, 'pending'),
    (1004, DATE '2026-12-02', 'APAC', 310.25, 'paid'),
    (1005, DATE '2026-12-02', 'EMEA', 54.00, 'refunded'),
    (1006, DATE '2026-12-02', 'AMER', 199.99, 'paid'),
    (1007, DATE '2026-12-03', 'APAC', 420.00, 'paid'),
    (1008, DATE '2026-12-03', 'AMER', 150.75, 'paid')
ON CONFLICT (id) DO NOTHING;
