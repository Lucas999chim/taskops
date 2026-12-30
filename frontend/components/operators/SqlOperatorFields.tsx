"use client";

import { Button, Input, InputNumber, Select, Typography } from "@/components/ui/kit";
import type { ReactNode } from "react";
import { SourceEditor } from "@/components/SourceEditor";
import { copyText } from "@/lib/clipboard";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import type {
  ExportFormat,
  FileImportFormat,
  FileImportWriteMode,
  OperatorConfig,
  SqlBranchMode,
  SqlCheckMode,
  SqlFetchMode,
} from "@/lib/dagDefinition";
import type { PlaceholderCatalog } from "@/lib/placeholderCatalog";
import {
  Block,
  Field,
  FieldError,
  FieldGrid,
  Fields,
  InlineToggleField,
  ResourceSelect,
} from "@/components/operators/OperatorFieldPrimitives";

export type SqlTransactionMode = "single_tx" | "multi_tx" | "autocommit";

export function sqlTransactionMode(config: OperatorConfig): SqlTransactionMode {
  if (config.autocommit === true) return "autocommit";
  if (config.allow_multi_statement === true) return "multi_tx";
  return "single_tx";
}

export function sqlTransactionModePatch(mode: SqlTransactionMode): OperatorConfig {
  switch (mode) {
    case "multi_tx":
      return { allow_multi_statement: true, autocommit: undefined };
    case "autocommit":
      return { allow_multi_statement: undefined, autocommit: true };
    case "single_tx":
      return { allow_multi_statement: undefined, autocommit: undefined };
  }
}

function transactionModeSummary(mode: SqlTransactionMode): string {
  switch (mode) {
    case "autocommit":
      return "Autocommit";
    case "multi_tx":
      return "Multi-statement";
    case "single_tx":
      return "Single txn";
  }
}

function sourceSummary(id: string | undefined, connections: ConnectionLists): string {
  const trimmed = id?.trim() ?? "";
  if (!trimmed) return "No source";
  const match = connections.sources.find((item) => item.id === trimmed || item.name === trimmed);
  return match ? match.name : trimmed;
}

export function SqlExecuteFields({
  config,
  patch,
  connections,
  passOutput = false,
  onEnablePassOutput,
  readOnly = false,
  editorNode,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig, passOutput?: boolean) => void;
  connections: ConnectionLists;
  passOutput?: boolean;
  onEnablePassOutput?: () => void;
  readOnly?: boolean;
  editorNode?: ReactNode;
}) {
  const fetchMode: SqlFetchMode =
    config.fetch_mode === "scalar" || config.fetch_mode === "first_row"
      ? config.fetch_mode
      : "none";
  const txMode = sqlTransactionMode(config);
  const querySummary = [
    sourceSummary(config.data_source, connections),
    fetchMode === "none" ? null : fetchMode === "scalar" ? "Scalar" : "First row",
  ]
    .filter(Boolean)
    .join(" · ");
  const optionsSummary = transactionModeSummary(txMode);

  return (
    <>
      <Block
        key="sql-query"
        title="Connection & Query"
        summary={querySummary}
        fieldNames={["data_source", "fetch_mode", "sql"]}
      >
        <Fields readOnly={readOnly}>
          <FieldGrid variant="select">
            <ResourceSelect
              label="Data source"
              saved={config.data_source ?? ""}
              rows={connections.sources}
              failed={connections.sourcesFailed}
              loading={connections.sourcesLoading}
              canManageConnections={connections.canManageConnections}
              onPick={(id) => patch({ data_source: id })}
              required
              fieldName="data_source"
            />
            <Field
              label="Publish result"
              fieldName="fetch_mode"
              hint="Off by default. Scalar stores the first column; First row stores a JSON object. Choosing Scalar or First row, or switching between them, automatically turns Share output (XCom) on; Do not publish turns it off."
            >
              <Select<SqlFetchMode>
                style={{ width: "100%" }}
                value={fetchMode}
                options={[
                  { value: "none", label: "Do not publish" },
                  { value: "scalar", label: "Scalar (first row, first column)" },
                  { value: "first_row", label: "First row (JSON object)" },
                ]}
                onChange={(value) => {
                  const nextFetchMode = value === "none" ? undefined : value;
                  if (value === "none") {
                    if (fetchMode !== "none") patch({ fetch_mode: undefined }, false);
                  } else if (fetchMode === "none" || !passOutput) {
                    patch({ fetch_mode: nextFetchMode }, true);
                  } else {
                    patch({ fetch_mode: nextFetchMode });
                  }
                }}
              />
            </Field>
          </FieldGrid>
          {fetchMode !== "none" ? (
            passOutput ? (
              <span className="inspector-hint" data-testid="sql-execute-xcom-confirmed">
                Result will be shared with downstream nodes via XCom.
              </span>
            ) : (
              <div className="inspector-callout" data-testid="sql-execute-xcom-hint">
                <span>
                  {readOnly
                    ? "Share output (XCom) is off for this node. Switch back to Draft to enable it in the Advanced tab so downstream nodes can read this result."
                    : "Enable 'Share output with downstream nodes (XCom)' in the Advanced tab so downstream nodes can read this result"}
                </span>
                {!readOnly && onEnablePassOutput ? (
                  <Button size="small" onClick={onEnablePassOutput}>
                    Enable XCom
                  </Button>
                ) : null}
              </div>
            )
          ) : null}
        </Fields>
        {editorNode}
      </Block>

      <Block
        key="sql-options"
        title="Execution Options"
        summary={optionsSummary}
        fieldNames={["allow_multi_statement", "autocommit"]}
      >
        <Fields readOnly={readOnly}>
          <Field
            label="Transaction mode"
            fieldName="allow_multi_statement"
            hint="Single statement runs inside a transaction and commits automatically when the node succeeds (rolling back on error). Use No transaction / DDL only for commands like VACUUM or CREATE INDEX CONCURRENTLY."
          >
            <Select<SqlTransactionMode>
              style={{ width: "100%" }}
              aria-label="Transaction mode"
              value={txMode}
              options={[
                { value: "single_tx", label: "Single statement (commit on success)" },
                { value: "multi_tx", label: "Multiple statements (one transaction)" },
                { value: "autocommit", label: "No transaction / DDL (autocommit)" },
              ]}
              onChange={(value) => patch(sqlTransactionModePatch(value))}
            />
          </Field>
          <FieldError fieldName="autocommit" />
        </Fields>
      </Block>
    </>
  );
}

export function SqlCheckFields({
  config,
  patch,
  connections,
  readOnly = false,
  editorNode,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
  readOnly?: boolean;
  editorNode?: ReactNode;
}) {
  const mode: SqlCheckMode = config.check_mode === "row_exists" ? "row_exists" : "truthy";
  const summary = `${sourceSummary(config.data_source, connections)} · ${
    mode === "row_exists" ? "Row exists" : "Truthy"
  }`;
  return (
    <Block
      key="sql-check-query"
      title="Connection & Query"
      summary={summary}
      fieldNames={["data_source", "check_mode", "sql"]}
    >
      <Fields readOnly={readOnly}>
        <FieldGrid>
          <ResourceSelect
            label="Data source"
            saved={config.data_source ?? ""}
            rows={connections.sources}
            failed={connections.sourcesFailed}
            loading={connections.sourcesLoading}
            canManageConnections={connections.canManageConnections}
            onPick={(id) => patch({ data_source: id })}
            required
            fieldName="data_source"
          />
          <Field
            label="Check mode"
            fieldName="check_mode"
            hint="Truthy needs a first row whose values are all truthy. Row exists needs at least one row."
          >
            <Select<SqlCheckMode>
              style={{ width: "100%" }}
              value={mode}
              options={[
                { value: "truthy", label: "Truthy first row" },
                { value: "row_exists", label: "At least one row" },
              ]}
              onChange={(value) =>
                patch({ check_mode: value === "truthy" ? undefined : value })
              }
            />
          </Field>
        </FieldGrid>
      </Fields>
      {editorNode}
    </Block>
  );
}

export function SqlBranchFields({
  config,
  patch,
  connections,
  downstream,
  readOnly = false,
  editorNode,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
  downstream: { id: string; label: string }[];
  readOnly?: boolean;
  editorNode?: ReactNode;
}) {
  const mode: SqlBranchMode = config.mode === "node_id" ? "node_id" : "boolean";
  const summary = `${sourceSummary(config.data_source, connections)} · ${
    mode === "node_id" ? "Node ids" : "Boolean"
  }`;
  return (
    <Block
      key="sql-branch-query"
      title="Connection & Query"
      summary={summary}
      fieldNames={["data_source", "mode", "branches", "sql"]}
    >
      <Fields readOnly={readOnly}>
        <FieldGrid>
          <ResourceSelect
            label="Data source"
            saved={config.data_source ?? ""}
            rows={connections.sources}
            failed={connections.sourcesFailed}
            loading={connections.sourcesLoading}
            canManageConnections={connections.canManageConnections}
            onPick={(id) => patch({ data_source: id })}
            required
            fieldName="data_source"
          />
          <Field
            label="Branch mode"
            fieldName="mode"
            hint="Boolean reads the first column as true/false and follows the matching labeled edge. Node id keeps every returned value that names a direct downstream node."
          >
            <Select<SqlBranchMode>
              style={{ width: "100%" }}
              value={mode}
              options={[
                { value: "boolean", label: "Boolean (true / false)" },
                { value: "node_id", label: "Node ids (downstream)" },
              ]}
              onChange={(value) =>
                patch({ mode: value === "boolean" ? undefined : value })
              }
            />
          </Field>
        </FieldGrid>
        {mode === "node_id" ? (
          <div className="inspector-note">
            <p className="m-0 mb-1">
              Every first-column value must be a direct downstream id. No rows skips every child.
              Duplicate ids keep their first position.
            </p>
            {downstream.length === 0 ? (
              <span className="inspector-hint">
                Connect this node to at least one downstream node first.
              </span>
            ) : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
                {downstream.map((item) => (
                  <Button
                    key={item.id}
                    size="small"
                    onClick={() => void copyText(item.id)}
                    aria-label={`Copy ${item.id}`}
                  >
                    <Typography.Text code>{item.id}</Typography.Text>
                    <span className="inspector-hint">{item.label}</span>
                  </Button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="branch-edges-note" data-field="branches" tabIndex={-1}>
            <FieldError fieldName="branches" />
            <span className="inspector-hint" data-testid="sql-branch-boolean-hint">
              Drag one connection from the green <Typography.Text code>true</Typography.Text> port
              and one from the red <Typography.Text code>false</Typography.Text> port on the node.
              Only the matched branch runs; the other is skipped.
            </span>
          </div>
        )}
      </Fields>
      {editorNode}
    </Block>
  );
}

export function ExportFields({
  config,
  patch,
  connections,
  readOnly = false,
  editorNode,
  sheetEditorsNode,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
  readOnly?: boolean;
  editorNode?: ReactNode;
  sheetEditorsNode?: ReactNode;
}) {
  const format: ExportFormat = config.format === "xlsx" ? "xlsx" : "csv";
  const filenameValue = config.filename ?? config.filename_prefix ?? "";
  const filenameLabel = filenameValue.trim();
  const allowDownload = config.allow_download !== false;
  const summary = [format.toUpperCase(), filenameLabel || null].filter(Boolean).join(" · ");
  return (
    <Block
      key="sql-export-format"
      title="Connection & Format"
      summary={summary}
      fieldNames={["data_source", "format", "encoding", "filename", "filename_prefix", "allow_download", "sheets", "sql"]}
    >
      <Fields readOnly={readOnly}>
        <FieldGrid>
          <ResourceSelect
            label="Data source"
            saved={config.data_source ?? ""}
            rows={connections.sources}
            failed={connections.sourcesFailed}
            loading={connections.sourcesLoading}
            canManageConnections={connections.canManageConnections}
            onPick={(id) => patch({ data_source: id })}
            required
            fieldName="data_source"
          />
          <Field
            label="Format"
            fieldName="format"
            hint="CSV writes one table. Excel writes one worksheet per query."
          >
            <Select<ExportFormat>
              style={{ width: "100%" }}
              value={format}
              options={[
                { value: "csv", label: "CSV" },
                { value: "xlsx", label: "Excel (XLSX)" },
              ]}
              onChange={(value) => {
                if (value === "xlsx" && (config.sheets ?? []).length === 0) {
                  patch({ format: value, sheets: [{ name: "", sql: "" }] });
                  return;
                }
                patch({ format: value });
              }}
            />
          </Field>
        </FieldGrid>
        {format === "csv" ? (
          <FieldGrid>
            <Field
              label="Encoding"
              fieldName="encoding"
              hint="UTF-8 with BOM opens correctly in Excel for non-ASCII text."
            >
              <Select
                style={{ width: "100%" }}
                value={config.encoding === "utf-8" ? "utf-8" : "utf-8-sig"}
                options={[
                  { value: "utf-8-sig", label: "UTF-8 BOM" },
                  { value: "utf-8", label: "UTF-8" },
                ]}
                onChange={(value: "utf-8-sig" | "utf-8") => patch({ encoding: value })}
              />
            </Field>
            <Field
              label="Filename"
              fieldName="filename"
              templateable
              hint="Optional exact filename in the run folder (max 120 chars; no slashes or '..'). Supports templates; extension is added if omitted. Defaults to export.csv."
            >
              <Input
                value={filenameValue}
                placeholder="orders_{{ ds_nodash }}"
                onChange={(event) => patch({ filename: event.target.value, filename_prefix: undefined })}
              />
            </Field>
          </FieldGrid>
        ) : (
          <FieldGrid>
            <Field
              label="Filename"
              fieldName="filename"
              templateable
              hint="Optional exact filename in the run folder (max 120 chars; no slashes or '..'). Supports templates; extension is added if omitted. Defaults to export.xlsx."
            >
              <Input
                value={filenameValue}
                placeholder="orders_{{ ds_nodash }}"
                onChange={(event) => patch({ filename: event.target.value, filename_prefix: undefined })}
              />
            </Field>
            <Field
              label="Sheets"
              fieldName="sheets"
              required
              hint="Each sheet runs its own SQL and becomes one worksheet."
            >
              <Button
                size="small"
                style={{ width: "100%", height: 32 }}
                onClick={() => patch({ sheets: [...(config.sheets ?? []), { name: "", sql: "" }] })}
              >
                Add sheet
              </Button>
            </Field>
          </FieldGrid>
        )}
        <InlineToggleField
          label="Allow download"
          fieldName="allow_download"
          checked={allowDownload}
          onChange={(checked) => patch({ allow_download: checked })}
          hint="When off, downstream nodes can still read this file, but it is hidden from Run Artifacts and downloads."
        />
      </Fields>
      {editorNode}
      {sheetEditorsNode}
    </Block>
  );
}

export function FileImportFields({
  config,
  patch,
  connections,
  readOnly = false,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
  readOnly?: boolean;
}) {
  const format: FileImportFormat =
    config.file_format === "csv" || config.file_format === "xlsx"
      ? config.file_format
      : "auto";
  const writeMode: FileImportWriteMode =
    config.write_mode === "truncate_insert" ? "truncate_insert" : "append";
  const mappingText =
    typeof config.column_mapping === "string"
      ? config.column_mapping
      : config.column_mapping &&
          typeof config.column_mapping === "object" &&
          Object.keys(config.column_mapping).length > 0
        ? JSON.stringify(config.column_mapping, null, 2)
        : "";
  const sourceHeaderSummary = [config.source_path?.trim() || "No file", format]
    .filter(Boolean)
    .join(" · ");
  const targetHeaderSummary = `${config.target_table?.trim() || "No table"} · ${
    writeMode === "truncate_insert" ? "Truncate" : "Append"
  }`;

  return (
    <>
      <Block
        key="import-source"
        title="Connection & Source"
        summary={sourceHeaderSummary}
        fieldNames={[
          "data_source",
          "source_path",
          "file_format",
          "sheet_name",
          "delimiter",
          "encoding",
        ]}
      >
        <Fields readOnly={readOnly}>
          <FieldGrid>
            <ResourceSelect
              label="Data source"
              saved={config.data_source ?? ""}
              rows={connections.sources}
              failed={connections.sourcesFailed}
              loading={connections.sourcesLoading}
              canManageConnections={connections.canManageConnections}
              onPick={(id) => patch({ data_source: id })}
              required
              fieldName="data_source"
            />
            <Field
              label="File format"
              fieldName="file_format"
              hint="Auto detects .csv or .xlsx from the source path."
            >
              <Select<FileImportFormat>
                style={{ width: "100%" }}
                value={format}
                options={[
                  { value: "auto", label: "Auto detect" },
                  { value: "csv", label: "CSV" },
                  { value: "xlsx", label: "Excel (XLSX)" },
                ]}
                onChange={(value) => patch({ file_format: value })}
              />
            </Field>
          </FieldGrid>
          <Field
            label="Source path"
            fieldName="source_path"
            required
            templateable
            hint="Relative path inside the run file folder, such as feed.csv or {{ xcom.export.output_path }}. Run Input file paths from {{ input.<field> }} are also accepted."
          >
            <Input
              value={config.source_path ?? ""}
              placeholder="orders.csv or {{ xcom.export.output_path }}"
              onChange={(event) => patch({ source_path: event.target.value })}
            />
          </Field>
          {format !== "csv" ? (
            <Field
              label="Sheet name"
              fieldName="sheet_name"
              hint="XLSX only. Leave blank to import the first worksheet."
            >
              <Input
                value={config.sheet_name ?? ""}
                placeholder="First sheet"
                onChange={(event) => patch({ sheet_name: event.target.value })}
              />
            </Field>
          ) : null}
          {format !== "xlsx" ? (
            <FieldGrid>
              <Field
                label="Delimiter"
                fieldName="delimiter"
                hint="CSV only. One character, default comma. Use a literal tab for tab-separated files."
              >
                <Input
                  value={config.delimiter ?? ","}
                  maxLength={1}
                  placeholder=","
                  onChange={(event) => patch({ delimiter: event.target.value })}
                />
              </Field>
              <Field
                label="Encoding"
                fieldName="encoding"
                hint="CSV only. Text encoding such as utf-8 or latin-1. UTF-8 BOMs are accepted."
              >
                <Input
                  value={config.encoding ?? "utf-8"}
                  placeholder="utf-8"
                  onChange={(event) => patch({ encoding: event.target.value })}
                />
              </Field>
            </FieldGrid>
          ) : null}
        </Fields>
      </Block>

      <Block
        key="import-target"
        title="Target & Options"
        summary={targetHeaderSummary}
        fieldNames={[
          "target_table",
          "write_mode",
          "column_mapping",
          "batch_size",
          "max_rows",
        ]}
      >
        <Fields readOnly={readOnly}>
          <FieldGrid>
            <Field
              label="Target table"
              fieldName="target_table"
              required
              hint="Existing table only. Letters, digits, and underscores; optional schema.table, for example public.orders."
            >
              <Input
                value={config.target_table ?? ""}
                placeholder="public.orders"
                onChange={(event) => patch({ target_table: event.target.value })}
              />
            </Field>
            <Field
              label="Write mode"
              fieldName="write_mode"
              hint="Append adds rows; Truncate then insert clears the target in the same transaction and rolls the clear back on any error."
            >
              <Select<FileImportWriteMode>
                style={{ width: "100%" }}
                value={writeMode}
                options={[
                  { value: "append", label: "Append rows" },
                  { value: "truncate_insert", label: "Truncate & insert" },
                ]}
                onChange={(value) => patch({ write_mode: value })}
              />
            </Field>
          </FieldGrid>
          <Field
            label="Column mapping (JSON)"
            fieldName="column_mapping"
            hint='Optional JSON object mapping file headers to database columns, for example {"Order ID": "order_id"}. Leave blank to use the header row as identifiers.'
          >
            <Input.TextArea
              rows={2}
              spellCheck={false}
              value={mappingText}
              placeholder={'{"Order ID": "order_id"}'}
              onChange={(event) => patch({ column_mapping: event.target.value })}
            />
          </Field>
          <FieldGrid>
            <Field
              label="Batch size"
              fieldName="batch_size"
              hint="Rows sent per parameterized batch insert. Default 1000; clamped to 1–10000."
            >
              <InputNumber
                min={1}
                max={10000}
                precision={0}
                style={{ width: "100%" }}
                value={config.batch_size ?? 1000}
                onChange={(value) =>
                  patch({ batch_size: typeof value === "number" ? value : 1000 })
                }
              />
            </Field>
            <Field
              label="Max rows"
              fieldName="max_rows"
              hint="Safety ceiling for imported data rows. The whole load rolls back if the file exceeds it; default 100000."
            >
              <InputNumber
                min={0}
                precision={0}
                style={{ width: "100%" }}
                value={config.max_rows ?? 100000}
                onChange={(value) =>
                  patch({ max_rows: typeof value === "number" ? value : 100000 })
                }
              />
            </Field>
          </FieldGrid>
        </Fields>
      </Block>
    </>
  );
}

export function sheetEditors({
  nodeId,
  catalog,
  readOnly,
  sheets,
  patch,
}: {
  nodeId: string;
  catalog: PlaceholderCatalog;
  readOnly: boolean;
  sheets: { name: string; sql: string }[];
  patch: (partial: OperatorConfig) => void;
}): ReactNode {
  return sheets.map((sheet, index) => (
    <div key={`${nodeId}:sheet:${index}`} className="inspector-sheet">
      <Fields readOnly={readOnly}>
        <Field
          label="Sheet name"
          fieldName={`sheet_name_${index}`}
          templateable
          hint="Worksheet name shown in the Excel file."
          headerActions={
            sheets.length > 1 ? (
              <Button
                type="link"
                size="small"
                className="h-5 px-0 text-[11px]"
                onClick={() =>
                  patch({ sheets: sheets.filter((_, itemIndex) => itemIndex !== index) })
                }
              >
                Remove
              </Button>
            ) : undefined
          }
        >
          <Input
            value={sheet.name}
            onChange={(event) =>
              patch({
                sheets: sheets.map((item, itemIndex) =>
                  itemIndex === index ? { ...item, name: event.target.value } : item,
                ),
              })
            }
          />
        </Field>
      </Fields>
      <span className="inspector-label">SQL</span>
      <SourceEditor
        key={`${nodeId}:sheet:${index}`}
        field="sql"
        title={sheet.name.trim() ? `Sheet: ${sheet.name.trim()}` : `Sheet ${index + 1}`}
        initialSource={sheet.sql}
        catalog={catalog}
        readOnly={readOnly}
        required
        onSource={(source) =>
          patch({
            sheets: sheets.map((item, itemIndex) =>
              itemIndex === index ? { ...item, sql: source } : item,
            ),
          })
        }
      />
    </div>
  ));
}
