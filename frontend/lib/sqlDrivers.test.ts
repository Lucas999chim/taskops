import { describe, expect, it } from "vitest";

import { jdbcHelp, jdbcPlaceholder } from "@/lib/sqlDrivers";

describe("sqlDrivers JDBC hints", () => {
  it("switches placeholder and help dynamically for PostgreSQL, Oracle, and MySQL", () => {
    expect(jdbcPlaceholder("postgresql")).toBe("jdbc:postgresql://host:5432/dbname");
    expect(jdbcHelp("postgresql")).toContain("jdbc:postgresql://host:5432/dbname");
    expect(jdbcHelp("postgresql")).not.toContain("live-sql-secret");

    expect(jdbcPlaceholder("mysql")).toBe("jdbc:mysql://host:3306/dbname");
    expect(jdbcHelp("mysql")).toContain("jdbc:mysql://host:3306/dbname");
    expect(jdbcHelp("mysql")).not.toContain("postgresql");

    expect(jdbcPlaceholder("oracle")).toBe("jdbc:oracle:thin:@//host:1521/service");
    expect(jdbcHelp("oracle")).toContain("jdbc:oracle:thin:@//host:1521/service");
    expect(jdbcHelp("oracle")).toContain("jdbc:oracle:thin:@host:1521:sid");
    expect(jdbcHelp("oracle")).not.toContain("postgresql");
  });

  it("handles aliases and unknown drivers", () => {
    expect(jdbcPlaceholder("Oracle")).toBe("jdbc:oracle:thin:@//host:1521/service");
    expect(jdbcPlaceholder("MySQL")).toBe("jdbc:mysql://host:3306/dbname");
    expect(jdbcPlaceholder("custom")).toBe("jdbc:<subprotocol>:<address>");
  });
});
