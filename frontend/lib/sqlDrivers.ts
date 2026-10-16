export type SqlDriverId = "sqlite" | "mysql" | "postgresql" | "oracle";

export const SQL_DRIVER_OPTIONS: { value: SqlDriverId; label: string }[] = [
  { value: "sqlite", label: "sqlite" },
  { value: "mysql", label: "MySQL" },
  { value: "postgresql", label: "PostgreSQL" },
  { value: "oracle", label: "Oracle" },
];

const ALIASES: Record<string, SqlDriverId> = {
  sqlite: "sqlite",
  sqlite3: "sqlite",
  "org.sqlite.jdbc": "sqlite",
  mysql: "mysql",
  pymysql: "mysql",
  "com.mysql.cj.jdbc.driver": "mysql",
  "com.mysql.jdbc.driver": "mysql",
  postgresql: "postgresql",
  postgres: "postgresql",
  psycopg: "postgresql",
  "org.postgresql.driver": "postgresql",
  oracle: "oracle",
  oracledb: "oracle",
  "oracle.jdbc.oracledriver": "oracle",
  "oracle.jdbc.driver.oracledriver": "oracle",
};

const SUBPROTOCOL: Record<string, SqlDriverId> = {
  sqlite: "sqlite",
  mysql: "mysql",
  postgresql: "postgresql",
  postgres: "postgresql",
  oracle: "oracle",
};

const PLACEHOLDER: Record<SqlDriverId, string> = {
  sqlite: "jdbc:sqlite:/path/to.db",
  mysql: "jdbc:mysql://127.0.0.1:3306/orchestrator",
  postgresql: "jdbc:postgresql://127.0.0.1:5432/orchestrator",
  oracle: "jdbc:oracle:thin:@//host:1521/service",
};

const HELP: Record<SqlDriverId, string> = {
  sqlite: "Example: jdbc:sqlite:/path/to.db or jdbc:sqlite::memory:",
  mysql:
    "Local Compose from this machine: jdbc:mysql://127.0.0.1:3306/orchestrator, user orchestrator, password live-sql-secret. When the API and worker run in Compose, use host mysql instead of 127.0.0.1.",
  postgresql:
    "Local Compose from this machine: jdbc:postgresql://127.0.0.1:5432/orchestrator, user orchestrator, password live-sql-secret. When the API and worker run in Compose, use host postgres instead of 127.0.0.1.",
  oracle: "Example: jdbc:oracle:thin:@//host:1521/service or jdbc:oracle:thin:@host:1521:ORCL",
};

export function canonicalSqlDriver(value: string | null | undefined): SqlDriverId | null {
  if (!value) return null;
  const key = value.trim().toLowerCase();
  return ALIASES[key] ?? null;
}

export function classifySqlDriver(value: string | null | undefined): SqlDriverId | "other" {
  return canonicalSqlDriver(value) ?? "other";
}

export function initialDriver(driver: string | null, jdbcUrl: string | null): string {
  const canonical = canonicalSqlDriver(driver);
  if (canonical) return canonical;
  if (driver && driver.trim()) return driver.trim();
  return driverFromJdbcUrl(jdbcUrl) ?? "sqlite";
}

export function driverSelectOptions(current: string): { value: string; label: string }[] {
  const known = SQL_DRIVER_OPTIONS.map((option) => ({ value: option.value, label: option.label }));
  if (known.some((option) => option.value === current)) return known;
  return [...known, { value: current, label: current }];
}

export function driverLabel(driver: string | null): string {
  if (!driver) return "—";
  const canonical = canonicalSqlDriver(driver);
  if (!canonical) return driver;
  return SQL_DRIVER_OPTIONS.find((option) => option.value === canonical)?.label ?? driver;
}

export function jdbcPlaceholder(driver: string): string {
  const canonical = canonicalSqlDriver(driver);
  if (!canonical) return "jdbc:<subprotocol>:<address>";
  return PLACEHOLDER[canonical];
}

export function jdbcHelp(driver: string): string {
  const canonical = canonicalSqlDriver(driver);
  if (!canonical) {
    return "This stored driver is not sqlite, MySQL, PostgreSQL, or Oracle. Choose one of those to open a connection.";
  }
  return HELP[canonical];
}

export function driverUrlProblem(driver: string, jdbcUrl: string): string | null {
  const canonical = canonicalSqlDriver(driver);
  if (!canonical) return null;
  const subprotocol = jdbcSubprotocol(jdbcUrl);
  if (!subprotocol) return null;
  const fromUrl = SUBPROTOCOL[subprotocol.toLowerCase()];
  if (fromUrl === canonical) return null;
  const label = SQL_DRIVER_OPTIONS.find((option) => option.value === canonical)?.label ?? canonical;
  return `JDBC URL subprotocol "${subprotocol}" does not match the ${label} driver.`;
}

function driverFromJdbcUrl(jdbcUrl: string | null): SqlDriverId | null {
  const subprotocol = jdbcSubprotocol(jdbcUrl ?? "");
  if (!subprotocol) return null;
  return SUBPROTOCOL[subprotocol.toLowerCase()] ?? null;
}

function jdbcSubprotocol(jdbcUrl: string): string | null {
  const match = /^jdbc:([A-Za-z][A-Za-z0-9+.-]*):.+$/.exec(jdbcUrl.trim());
  return match ? match[1] : null;
}
