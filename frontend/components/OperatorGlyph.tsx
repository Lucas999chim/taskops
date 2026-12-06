"use client";

import type { ReactNode } from "react";
import {
  Braces,
  Clock,
  Code,
  Database,
  FileText,
  GitBranch,
  GitFork,
  Globe,
  Mail,
  Play,
  Radar,
  Server,
  Terminal,
  Upload,
} from "lucide-react";

const OPERATOR_ICONS: Record<string, ReactNode> = {
  start: <Play aria-hidden="true" />,
  bash: <Terminal aria-hidden="true" />,
  python: <Code aria-hidden="true" />,
  python_branch: <GitFork aria-hidden="true" />,
  ssh: <Server aria-hidden="true" />,
  sql_execute: <Database aria-hidden="true" />,
  sql_export: <FileText aria-hidden="true" />,
  timedelta: <Clock aria-hidden="true" />,
  branch: <GitBranch aria-hidden="true" />,
  http: <Globe aria-hidden="true" />,
  sftp: <Upload aria-hidden="true" />,
  sftp_sensor: <Radar aria-hidden="true" />,
  send_email: <Mail aria-hidden="true" />,
};

/** The icon that identifies an operator in the palette, canvas, and run snapshot. */
export function OperatorGlyph({ operator }: { operator: string }) {
  return <>{OPERATOR_ICONS[operator] ?? <Braces aria-hidden="true" />}</>;
}
