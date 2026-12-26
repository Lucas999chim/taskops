"use client";

import type { ReactNode } from "react";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import {
  isOperator,
  type NodeOperator,
  type OperatorConfig,
} from "@/lib/dagDefinition";
import type { SourceField } from "@/lib/placeholderCatalog";
import { ResourceSelect } from "@/components/operators/OperatorFieldPrimitives";
import {
  ExportFields,
  FileImportFields,
  SqlBranchFields,
  SqlCheckFields,
  SqlExecuteFields,
} from "@/components/operators/SqlOperatorFields";
import {
  ExternalTaskSensorFields,
  PythonSensorFields,
  SensorFields,
  SqlSensorFields,
  WaitFields,
} from "@/components/operators/SensorOperatorFields";
import { TriggerTaskFields } from "@/components/operators/TriggerTaskFields";
import {
  EmailFields,
  HttpFields,
  HttpSensorFields,
  SftpFields,
} from "@/components/operators/ServiceOperatorFields";
import { FileCompressFields } from "@/components/operators/FilesOperatorFields";

/** Operators whose field components render their own Option A collapsible sub-group Blocks. */
export const SELF_GROUPED_OPERATORS = new Set<string>([
  "sql_execute",
  "sql_check",
  "sql_branch",
  "sql_export",
  "file_import",
  "file_compress",
  "http",
  "http_sensor",
  "sftp",
  "sftp_sensor",
  "sql_sensor",
  "python_sensor",
  "external_task_sensor",
  "timedelta",
  "trigger_task",
  "send_email",
]);

export function editorField(operator: string, config: OperatorConfig): SourceField | null {
  if (!isOperator(operator)) return null;
  if (operator === "sql_export" && config.format === "xlsx") return null;
  if (operator === "short_circuit" && config.mode !== "sql") return null;
  if ((operator === "python" || operator === "python_branch") && config.mode === "file") {
    return null;
  }
  return sourceField(operator);
}

export function sourceField(operator: NodeOperator): SourceField | null {
  switch (operator) {
    case "bash":
    case "ssh":
      return "command";
    case "python":
    case "python_branch":
    case "python_sensor":
      return "code";
    case "sql_execute":
    case "sql_check":
    case "sql_branch":
    case "sql_export":
    case "sql_sensor":
    case "short_circuit":
      return "sql";
    case "start":
    case "branch":
    case "empty":
    case "timedelta":
    case "http":
    case "http_sensor":
    case "sftp":
    case "sftp_sensor":
    case "file_import":
    case "file_compress":
    case "external_task_sensor":
    case "trigger_task":
    case "send_email":
      return null;
    default: {
      const unexpected: never = operator;
      return unexpected;
    }
  }
}

export type OperatorFieldOptions = {
  passOutput?: boolean;
  onEnablePassOutput?: () => void;
  readOnly?: boolean;
  editorNode?: ReactNode;
  sheetEditorsNode?: ReactNode;
};

export function operatorFields(
  operator: string,
  config: OperatorConfig,
  patch: (partial: OperatorConfig, passOutput?: boolean) => void,
  connections: ConnectionLists,
  downstream: { id: string; label: string }[],
  options: OperatorFieldOptions = {},
): ReactNode {
  const readOnly = options.readOnly === true;
  switch (operator as NodeOperator) {
    case "ssh":
      return (
        <ResourceSelect
          label="Host"
          saved={config.host ?? ""}
          rows={connections.hosts}
          failed={connections.hostsFailed}
          loading={connections.hostsLoading}
          canManageConnections={connections.canManageConnections}
          onPick={(id) => patch({ host: id })}
          required
          fieldName="host"
        />
      );
    case "sql_execute":
      return (
        <SqlExecuteFields
          config={config}
          patch={patch}
          connections={connections}
          passOutput={options.passOutput === true}
          onEnablePassOutput={options.onEnablePassOutput}
          readOnly={readOnly}
          editorNode={options.editorNode}
        />
      );
    case "sql_check":
      return (
        <SqlCheckFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
          editorNode={options.editorNode}
        />
      );
    case "sql_branch":
      return (
        <SqlBranchFields
          config={config}
          patch={patch}
          connections={connections}
          downstream={downstream}
          readOnly={readOnly}
          editorNode={options.editorNode}
        />
      );
    case "timedelta":
      return <WaitFields config={config} patch={patch} readOnly={readOnly} />;
    case "sql_export":
      return (
        <ExportFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
          editorNode={options.editorNode}
          sheetEditorsNode={options.sheetEditorsNode}
        />
      );
    case "file_import":
      return (
        <FileImportFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
        />
      );
    case "file_compress":
      return <FileCompressFields config={config} patch={patch} readOnly={readOnly} />;
    case "http":
      return (
        <HttpFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
        />
      );
    case "http_sensor":
      return (
        <HttpSensorFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
        />
      );
    case "sftp":
      return (
        <SftpFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
        />
      );
    case "sftp_sensor":
      return (
        <SensorFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
        />
      );
    case "sql_sensor":
      return (
        <SqlSensorFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
          editorNode={options.editorNode}
        />
      );
    case "python_sensor":
      return (
        <PythonSensorFields
          config={config}
          patch={patch}
          readOnly={readOnly}
          editorNode={options.editorNode}
        />
      );
    case "external_task_sensor":
      return (
        <ExternalTaskSensorFields
          config={config}
          patch={patch}
          readOnly={readOnly}
        />
      );
    case "trigger_task":
      return <TriggerTaskFields config={config} patch={patch} readOnly={readOnly} />;
    case "send_email":
      return (
        <EmailFields
          config={config}
          patch={patch}
          connections={connections}
          readOnly={readOnly}
        />
      );
    case "bash":
    case "python":
    case "python_branch":
    case "start":
    case "branch":
    case "short_circuit":
    default:
      return null;
  }
}
