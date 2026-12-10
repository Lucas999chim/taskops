import type { NodeOperator } from "@/lib/dagDefinition";

export function supportsPassOutput(operator: string): boolean {
  switch (operator as NodeOperator) {
    case "bash":
    case "python":
    case "python_branch":
    case "ssh":
    case "sql_execute":
    case "sql_check":
    case "sql_branch":
    case "timedelta":
    case "sql_export":
    case "http":
    case "sftp":
    case "sftp_sensor":
      return true;
    case "start":
    case "branch":
    case "empty":
    case "send_email":
      return false;
    default:
      // Custom plugins can push XCom, so keep the hand-off toggle available.
      return true;
  }
}
