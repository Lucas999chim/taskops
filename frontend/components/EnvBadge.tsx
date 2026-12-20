"use client";

import {
  ENV_BADGE_TONE_CLASSES,
  useEnvDocumentTitle,
  useSystemEnv,
} from "@/lib/envBadge";
import { cn } from "@/lib/utils";

/**
 * Compact environment identification pill plus browser title prefix. The
 * label and tone come from the backend's public GET /system/env endpoint so
 * the header, login page, and tab title share one source of truth.
 */
export function EnvBadge({ className }: { className?: string }) {
  const env = useSystemEnv();
  useEnvDocumentTitle(env?.environment_label ?? "");

  if (!env) return null;

  return (
    <span
      data-testid="environment-badge"
      data-tone={env.environment_tone}
      title={`Environment: ${env.environment_label}`}
      aria-label={`Environment: ${env.environment_label}`}
      className={cn(
        "inline-flex h-5 shrink-0 select-none items-center justify-center whitespace-nowrap rounded-full border px-1.5 text-[10px] font-bold leading-none tracking-wider shadow-sm",
        ENV_BADGE_TONE_CLASSES[env.environment_tone],
        className,
      )}
    >
      {env.environment_label}
    </span>
  );
}
