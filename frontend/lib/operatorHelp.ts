import type { NodeOperator } from "@/lib/dagDefinition";

export type OperatorHelpCopy = {
  fields: string;
  usage: string;
};

export const PASS_OUTPUT_HELP =
  "Off by default. When on, print XCOM {json} lines. At most 32 keys, and each value is at most 4096 characters. Over the limit or invalid XCOM fails the node, and the run fails. A direct downstream node reads a value with {{ xcom.<node_id>.<key> }} in command, code, or sql.";

export function workdirHint(root: string): string {
  return `When off, this attempt uses a temporary folder under the allowed root and deletes it when the attempt ends. When on, files are written to ${root}/<task-id>/<node-id> and are kept after the attempt.`;
}

export function passOutputHelp(operator: NodeOperator): string | null {
  switch (operator) {
    case "bash":
    case "python":
    case "ssh":
    case "timedelta":
      return PASS_OUTPUT_HELP;
    case "sql_execute":
    case "start":
    case "branch":
      return null;
    case "sql_export":
    case "http":
    case "sftp":
    case "sftp_sensor":
      return PASS_OUTPUT_HELP;
    default: {
      const unknown: never = operator;
      return unknown;
    }
  }
}

export const OPERATOR_HELP: Record<NodeOperator, OperatorHelpCopy> = {
  start: {
    fields: "",
    usage: "Connect Start to the first operator; it does not run a command and cannot be deleted.",
  },
  bash: {
    fields: "Fill command. env and timeout_seconds are optional.",
    usage: "Runs the command in a shell on the worker.",
  },
  python: {
    fields: "Fill code with the whole program. env and timeout_seconds are optional.",
    usage: "Runs that source in a separate Python interpreter.",
  },
  ssh: {
    fields: "Fill host (a host name or id) and command. timeout_seconds is optional.",
    usage: "Runs the command on that host.",
  },
  sql_execute: {
    fields: "Fill data_source (a data source name or id) and sql. timeout_seconds is optional.",
    usage: "Opens that data source and runs the SQL.",
  },
  timedelta: {
    fields: "Fill seconds with a number greater than or equal to 0. timeout_seconds is optional.",
    usage: "Waits that many seconds, then the node succeeds.",
  },
  branch: {
    fields:
      "Fill Left (a direct upstream node and one pass_output field), Op (==, !=, >, >=, <, or <=), and Right (a number, string, or bool).",
    usage:
      "Connect edges labeled true and false; the node follows the matching edge and fails if the field is missing, null, or a different type.",
  },
  sql_export: {
    fields: "Fill data_source and sql for csv, or sheets for xlsx. filename_prefix and timeout_seconds are optional.",
    usage: "Runs the query and writes a csv or xlsx file on the run.",
  },
  http: {
    fields: "Fill http_connection and path. method, headers, body, expected_status, and timeout_seconds are optional.",
    usage: "Calls that HTTP connection and stores the response body as a run file.",
  },
  sftp: {
    fields: "Fill host, direction, local_path, and remote_path. timeout_seconds is optional.",
    usage: "Copies one file to or from that host over SFTP.",
  },
  sftp_sensor: {
    fields: "Fill host, remote_path, and match_pattern. timeout_seconds is optional.",
    usage: "Waits until the matching names and sizes stay the same for two polls.",
  },
};
