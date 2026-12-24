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
};

export function operatorFields(
  operator: string,
  config: OperatorConfig,
  patch: (partial: OperatorConfig) => void,
  connections: ConnectionLists,
  downstream: { id: string; label: string }[],
  options: OperatorFieldOptions = {},
): ReactNode {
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
          readOnly={options.readOnly === true}
        />
      );
    case "sql_check":
      return <SqlCheckFields config={config} patch={patch} connections={connections} />;
    case "sql_branch":
      return (
        <SqlBranchFields
          config={config}
          patch={patch}
          connections={connections}
          downstream={downstream}
        />
      );
    case "timedelta":
      return <WaitFields config={config} patch={patch} />;
    case "sql_export":
      return <ExportFields config={config} patch={patch} connections={connections} />;
    case "file_import":
      return <FileImportFields config={config} patch={patch} connections={connections} />;
    case "file_compress":
      return <FileCompressFields config={config} patch={patch} />;
    case "http":
      return <HttpFields config={config} patch={patch} connections={connections} />;
    case "http_sensor":
      return (
        <HttpSensorFields config={config} patch={patch} connections={connections} />
      );
    case "sftp":
      return <SftpFields config={config} patch={patch} connections={connections} />;
    case "sftp_sensor":
      return <SensorFields config={config} patch={patch} connections={connections} />;
    case "sql_sensor":
      return <SqlSensorFields config={config} patch={patch} connections={connections} />;
    case "python_sensor":
      return <PythonSensorFields config={config} patch={patch} />;
    case "external_task_sensor":
      return <ExternalTaskSensorFields config={config} patch={patch} />;
    case "trigger_task":
      return <TriggerTaskFields config={config} patch={patch} />;
    case "send_email":
      return <EmailFields config={config} patch={patch} connections={connections} />;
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
