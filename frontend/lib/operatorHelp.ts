import type { NodeOperator } from "@/lib/dagDefinition";

export type OperatorHelpCopy = {
  fields: string;
  usage: string;
};

export const OPERATOR_HELP: Record<NodeOperator, OperatorHelpCopy> = {
  start: {
    fields: "Nothing to configure.",
    usage: "Connect Start to the first operator; it does not run a command and cannot be deleted.",
  },
  bash: {
    fields: "Fill command. cwd, env, and timeout_seconds are optional.",
    usage: "Runs the command in a shell on the worker.",
  },
  python: {
    fields: "Fill code with the whole program. cwd, env, and timeout_seconds are optional.",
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
};
