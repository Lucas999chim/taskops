"use client";

import type { ComponentType, ReactNode, SVGProps } from "react";
import { lucideIconName } from "@/lib/operatorIcons";
import {
  Bot,
  Boxes,
  Braces,
  Clock,
  Circle,
  Cloud,
  Code,
  Cog,
  Cpu,
  Database,
  Download,
  FileArchive,
  FileCode,
  FileSpreadsheet,
  FileText,
  Filter,
  GitBranch,
  GitFork,
  Globe,
  HardDrive,
  KeyRound,
  Layers,
  Link,
  List,
  Lock,
  Mail,
  Map,
  MessageSquare,
  Network,
  Package,
  Play,
  Plug,
  Puzzle,
  Radar,
  Repeat,
  Rocket,
  Rss,
  Save,
  Scissors,
  Search,
  Send,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  Sliders,
  Sparkles,
  Split,
  Table,
  Tag,
  Terminal,
  Timer,
  Trash2,
  Upload,
  User,
  Wand2,
  Webhook,
  Workflow,
  Wrench,
  Zap,
} from "lucide-react";

type IconComponent = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * A small, explicit whitelist of Lucide icons a plugin manifest may name.
 * Anything else falls back to `Puzzle`, so an unknown icon can never break a
 * render or pull an arbitrary module into the bundle.
 */
const LUCIDE_WHITELIST: Record<string, IconComponent> = {
  bot: Bot,
  boxes: Boxes,
  braces: Braces,
  clock: Clock,
  cloud: Cloud,
  code: Code,
  cog: Cog,
  cpu: Cpu,
  database: Database,
  download: Download,
  filearchive: FileArchive,
  filecode: FileCode,
  filespreadsheet: FileSpreadsheet,
  filetext: FileText,
  filter: Filter,
  gitbranch: GitBranch,
  gitfork: GitFork,
  globe: Globe,
  harddrive: HardDrive,
  keyround: KeyRound,
  layers: Layers,
  link: Link,
  list: List,
  lock: Lock,
  mail: Mail,
  map: Map,
  messagesquare: MessageSquare,
  network: Network,
  package: Package,
  play: Play,
  plug: Plug,
  puzzle: Puzzle,
  radar: Radar,
  repeat: Repeat,
  rocket: Rocket,
  rss: Rss,
  save: Save,
  scissors: Scissors,
  search: Search,
  send: Send,
  server: Server,
  settings: Settings,
  shield: Shield,
  sliders: Sliders,
  sparkles: Sparkles,
  split: Split,
  table: Table,
  tag: Tag,
  terminal: Terminal,
  timer: Timer,
  trash2: Trash2,
  upload: Upload,
  user: User,
  wand2: Wand2,
  webhook: Webhook,
  workflow: Workflow,
  wrench: Wrench,
  zap: Zap,
};

const OPERATOR_ICONS: Record<string, ReactNode> = {
  start: <Play aria-hidden="true" />,
  bash: <Terminal aria-hidden="true" />,
  python: <Code aria-hidden="true" />,
  python_branch: <GitFork aria-hidden="true" />,
  python_sensor: <Radar aria-hidden="true" />,
  ssh: <Server aria-hidden="true" />,
  sql_execute: <Database aria-hidden="true" />,
  sql_check: <ShieldCheck aria-hidden="true" />,
  sql_branch: <Split aria-hidden="true" />,
  sql_export: <FileText aria-hidden="true" />,
  file_import: <FileSpreadsheet aria-hidden="true" />,
  file_compress: <FileArchive aria-hidden="true" />,
  timedelta: <Clock aria-hidden="true" />,
  branch: <GitBranch aria-hidden="true" />,
  short_circuit: <Scissors aria-hidden="true" />,
  empty: <Circle aria-hidden="true" />,
  http: <Globe aria-hidden="true" />,
  http_sensor: <Rss aria-hidden="true" />,
  sftp: <Upload aria-hidden="true" />,
  sftp_sensor: <Radar aria-hidden="true" />,
  sql_sensor: <Radar aria-hidden="true" />,
  external_task_sensor: <Workflow aria-hidden="true" />,
  trigger_task: <Play aria-hidden="true" />,
  send_email: <Mail aria-hidden="true" />,
};

/**
 * The icon that identifies an operator in the palette, canvas, and run
 * snapshot. A plugin's `icon` string wins; unknown names become `Puzzle`.
 */
export function OperatorGlyph({
  operator,
  icon,
}: {
  operator: string;
  icon?: string | null;
}) {
  const name = lucideIconName(icon);
  const Icon = name ? LUCIDE_WHITELIST[name] : undefined;
  if (Icon) {
    return <Icon aria-hidden="true" />;
  }
  return <>{OPERATOR_ICONS[operator] ?? <Puzzle aria-hidden="true" />}</>;
}
