import { describe, expect, it } from "vitest";

import {
  BODY_SOURCES,
  BRANCH_OPS,
  CSV_ENCODINGS,
  EXTERNAL_MATCH_MODES,
  EXTERNAL_SENSOR_STATES,
  EXPORT_FORMATS,
  FILE_COMPRESS_ACTIONS,
  FILE_COMPRESS_FORMATS,
  FILE_IMPORT_FORMATS,
  FILE_IMPORT_WRITE_MODES,
  HTTP_METHODS,
  HTTP_SENSOR_CHECK_MODES,
  HTTP_SENSOR_METHODS,
  OPERATORS,
  PYTHON_MODES,
  RIGHT_KINDS,
  SFTP_DIRECTIONS,
  SHORT_CIRCUIT_COMPARATORS,
  SHORT_CIRCUIT_MODES,
  SQL_BRANCH_MODES,
  SQL_CHECK_MODES,
  SQL_FETCH_MODES,
  SQL_SENSOR_CONDITIONS,
  TRIGGER_ON_CONFLICTS,
  WAIT_MODES,
  defaultConfig,
  operatorLabel,
} from "@/lib/dagDefinition";
import {
  CONNECTION_KINDS,
  PARAM_TYPES,
  fallbackOperatorEntries,
} from "@/lib/operatorCatalog";
import contract from "@/lib/operatorCatalogContract.json";

type ContractParam = {
  name: string;
  type: string;
  default: unknown;
  options: unknown[];
  connection_kind: string | null;
};

type ContractOperator = {
  id: string;
  label: string;
  category: string;
  kind: string;
  params: ContractParam[];
};

const operators = contract.operators as ContractOperator[];

const ENUMS: Record<string, readonly unknown[]> = {
  branch_ops: BRANCH_OPS,
  right_kinds: RIGHT_KINDS,
  export_formats: EXPORT_FORMATS,
  csv_encodings: CSV_ENCODINGS,
  file_import_formats: FILE_IMPORT_FORMATS,
  file_import_write_modes: FILE_IMPORT_WRITE_MODES,
  file_compress_actions: FILE_COMPRESS_ACTIONS,
  file_compress_formats: FILE_COMPRESS_FORMATS,
  http_methods: HTTP_METHODS,
  http_sensor_methods: HTTP_SENSOR_METHODS,
  http_sensor_check_modes: HTTP_SENSOR_CHECK_MODES,
  body_sources: BODY_SOURCES,
  sftp_directions: SFTP_DIRECTIONS,
  python_modes: PYTHON_MODES,
  wait_modes: WAIT_MODES,
  sql_branch_modes: SQL_BRANCH_MODES,
  sql_check_modes: SQL_CHECK_MODES,
  sql_fetch_modes: SQL_FETCH_MODES,
  sql_sensor_conditions: SQL_SENSOR_CONDITIONS,
  short_circuit_modes: SHORT_CIRCUIT_MODES,
  short_circuit_comparators: SHORT_CIRCUIT_COMPARATORS,
  external_match_modes: EXTERNAL_MATCH_MODES,
  external_sensor_states: EXTERNAL_SENSOR_STATES,
  trigger_on_conflicts: TRIGGER_ON_CONFLICTS,
};

describe("operator contract", () => {
  it("lists every built-in operator exactly once", () => {
    const ids = operators.map((operator) => operator.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...OPERATORS].sort());
  });

  it("uses the backend label for every built-in operator", () => {
    for (const operator of operators) {
      expect(operatorLabel(operator.id), operator.id).toBe(operator.label);
    }
  });

  it("pins the select enums the backend and the forms accept", () => {
    expect(Object.keys(ENUMS).sort()).toEqual(Object.keys(contract.enums).sort());
    for (const [name, values] of Object.entries(ENUMS)) {
      expect(values, name).toEqual(contract.enums[name as keyof typeof contract.enums]);
    }
  });

  it("keeps every default config value in the contract", () => {
    for (const operator of operators) {
      const defaults = Object.fromEntries(
        operator.params
          .filter((param) => param.default !== null && param.default !== undefined)
          .map((param) => [param.name, param.default]),
      );
      const local = Object.fromEntries(
        Object.entries(defaultConfig(operator.id)).filter(
          ([, value]) => !Array.isArray(value),
        ),
      );
      expect(local, operator.id).toEqual(defaults);
    }
  });

  it("describes params with known types and connection kinds", () => {
    for (const operator of operators) {
      for (const param of operator.params) {
        expect(PARAM_TYPES, `${operator.id}.${param.name}`).toContain(param.type);
        if (param.type === "connection") {
          expect(CONNECTION_KINDS, `${operator.id}.${param.name}`).toContain(
            param.connection_kind,
          );
        } else {
          expect(param.connection_kind, `${operator.id}.${param.name}`).toBeNull();
        }
        if (param.type === "select") {
          expect(param.options.length, `${operator.id}.${param.name}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("builds the offline fallback from the same contract", () => {
    const fallback = fallbackOperatorEntries();
    expect(fallback.map((entry) => entry.id)).toEqual([...OPERATORS]);
    const sourceById = new Map(operators.map((operator) => [operator.id, operator]));
    for (const entry of fallback) {
      const source = sourceById.get(entry.id);
      expect(source, entry.id).toBeDefined();
      if (!source) continue;
      expect(entry.label).toBe(source.label);
      expect(entry.category).toBe(source.category);
      expect(entry.kind).toBe(
        source.kind === "branch" || source.kind === "sensor"
          ? source.kind
          : "standard",
      );
      expect(entry.params.map((param) => param.name)).toEqual(
        source.params.map((param) => param.name),
      );
      expect(entry.params.map((param) => param.default)).toEqual(
        source.params.map((param) => param.default),
      );
      expect(entry.icon).not.toBe("");
    }
  });
});
