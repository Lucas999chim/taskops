import type { NodeOperator } from "@/lib/dagDefinition";

export function supportsPassOutput(operator: string): boolean {
  switch (operator as NodeOperator) {
    case "bash":
    case "python":
    case "python_branch":
    case "python_sensor":
    case "ssh":
    case "sql_execute":
    case "sql_check":
    case "short_circuit":
    case "timedelta":
    case "sql_export":
    case "file_import":
    case "file_compress":
    case "http":
    case "http_sensor":
    case "sftp":
    case "sftp_sensor":
    case "sql_sensor":
    case "external_task_sensor":
    case "trigger_task":
      return true;
    case "start":
    case "branch":
    case "sql_branch":
    case "empty":
    case "send_email":
      return false;
    default:
      // Custom plugins can push XCom, so keep the hand-off toggle available.
      return true;
  }
}
