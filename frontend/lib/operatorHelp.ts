import type { NodeOperator } from "@/lib/dagDefinition";

export function supportsPassOutput(operator: NodeOperator): boolean {
  switch (operator) {
    case "bash":
    case "python":
    case "python_branch":
    case "ssh":
    case "timedelta":
    case "sql_export":
    case "http":
    case "sftp":
    case "sftp_sensor":
      return true;
    case "sql_execute":
    case "start":
    case "branch":
    case "send_email":
      return false;
    default: {
      const unknown: never = operator;
      return unknown;
    }
  }
}
