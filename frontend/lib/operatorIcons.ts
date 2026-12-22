/**
 * Lucide icon names a plugin manifest may use. The set is deliberately small
 * and explicit: an unknown name falls back to `Puzzle` instead of pulling an
 * arbitrary icon (or failing to render) at runtime.
 */
export const LUCIDE_ICON_NAMES = [
  "Bot",
  "Boxes",
  "Braces",
  "Clock",
  "Cloud",
  "Code",
  "Cog",
  "Cpu",
  "Database",
  "Download",
  "FileArchive",
  "FileCode",
  "FileSpreadsheet",
  "FileText",
  "Filter",
  "GitBranch",
  "GitFork",
  "Globe",
  "HardDrive",
  "KeyRound",
  "Layers",
  "Link",
  "List",
  "Lock",
  "Mail",
  "Map",
  "MessageSquare",
  "Network",
  "Package",
  "Play",
  "Plug",
  "Puzzle",
  "Radar",
  "Repeat",
  "Rocket",
  "Rss",
  "Save",
  "Scissors",
  "Search",
  "Send",
  "Server",
  "Settings",
  "Shield",
  "Sliders",
  "Sparkles",
  "Split",
  "Table",
  "Tag",
  "Terminal",
  "Timer",
  "Trash2",
  "Upload",
  "User",
  "Wand2",
  "Webhook",
  "Workflow",
  "Wrench",
  "Zap",
] as const;

const LUCIDE_KEYS = new Set(LUCIDE_ICON_NAMES.map((name) => name.toLowerCase()));

/** Resolve a manifest icon name (case-insensitive), or null when unknown. */
export function lucideIconName(icon: string | undefined | null): string | null {
  if (!icon) return null;
  const key = icon.trim().toLowerCase();
  return LUCIDE_KEYS.has(key) ? key : null;
}
