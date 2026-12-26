"use client";

import {
  ENV_BADGE_TONE_CLASSES,
  useEnvDocumentTitle,
  useSystemEnv,
  type EnvBadgeInfo,
} from "@/lib/envBadge";
import { cn } from "@/lib/utils";

/**
 * Compact environment identification pill plus browser title prefix. The
 * label and tone come from the backend's public GET /system/env endpoint so
 * the header, login page, and tab title share one source of truth.
 */
export function EnvBadgeView({
  env,
  className,
}: {
  env: EnvBadgeInfo | null;
  className?: string;
}) {
  useEnvDocumentTitle(env?.environment_label ?? "", env?.workspace_name);

  if (!env || !env.environment_label) return null;

  return (
    <span
      data-testid="environment-badge"
      data-tone={env.environment_tone}
      title={`Environment: ${env.environment_label}`}
      aria-label={`Environment: ${env.environment_label}`}
      className={cn(
        "inline-flex h-5 min-w-0 max-w-[7.5rem] shrink select-none items-center justify-center truncate overflow-hidden whitespace-nowrap rounded-full border px-1.5 text-[10px] font-bold leading-none tracking-wider shadow-sm sm:max-w-[14rem]",
        ENV_BADGE_TONE_CLASSES[env.environment_tone],
        className,
      )}
    >
      <span className="min-w-0 truncate">{env.environment_label}</span>
    </span>
  );
}

/** Standalone pill that owns the public /system/env fetch. */
export function EnvBadge({ className }: { className?: string }) {
  const env = useSystemEnv();
  return <EnvBadgeView env={env} className={className} />;
}
