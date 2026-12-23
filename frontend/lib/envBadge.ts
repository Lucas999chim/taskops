import { useEffect, useState } from "react";

import { apiFetch } from "@/lib/api";
import {
  BRAND_ICON_CHANGE_EVENT,
  normalizeBrandIconVersion,
  type BrandIconChangeDetail,
} from "@/lib/brandIcon";

export const ENV_BADGE_TONES = ["red", "amber", "blue", "neutral"] as const;
export type EnvTone = (typeof ENV_BADGE_TONES)[number];

export type EnvBadgeInfo = {
  environment_label: string;
  environment_tone: EnvTone;
  brand_icon_version: string | null;
};

const MAX_ENV_LABEL_LENGTH = 24;

/**
 * Palette classes for the public environment pill. PROD is red/rose, UAT is
 * amber, custom blue is available for deployments that want a third signal,
 * and DEV is a subtle slate badge. Every tone keeps high contrast in light
 * and dark themes.
 */
export const ENV_BADGE_TONE_CLASSES: Record<EnvTone, string> = {
  red: "border-rose-700 bg-rose-600 text-white dark:border-rose-400 dark:bg-rose-600 dark:text-white",
  amber:
    "border-amber-500 bg-amber-400 text-amber-950 dark:border-amber-300 dark:bg-amber-400 dark:text-amber-950",
  blue: "border-blue-700 bg-blue-600 text-white dark:border-blue-400 dark:bg-blue-600 dark:text-white",
  neutral:
    "border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200",
};

export function isEnvTone(value: string): value is EnvTone {
  return (ENV_BADGE_TONES as readonly string[]).includes(value);
}

/** Collapse whitespace/control characters and bound the badge label length. */
export function cleanEnvLabel(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim()
    .slice(0, MAX_ENV_LABEL_LENGTH)
    .trim();
}

/**
 * Read the narrow `{ environment_label, environment_tone }` contract from
 * GET /api/system/env.
 */
export function readEnvBadge(body: unknown): EnvBadgeInfo | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (
    typeof record.environment_label !== "string" ||
    typeof record.environment_tone !== "string"
  ) {
    return null;
  }
  const label = cleanEnvLabel(record.environment_label);
  if (!label || !isEnvTone(record.environment_tone)) return null;
  return {
    environment_label: label,
    environment_tone: record.environment_tone,
    brand_icon_version: normalizeBrandIconVersion(record.brand_icon_version),
  };
}

export function envTitlePrefix(label: string): string {
  const clean = cleanEnvLabel(label);
  return clean ? `[${clean}] ` : "";
}

/**
 * Prefix a page title with `[LABEL] ` exactly once. Repeated application (for
 * example a route change or a re-render) never stacks duplicate prefixes.
 */
export function withEnvTitlePrefix(title: string, label: string): string {
  const prefix = envTitlePrefix(label);
  if (!prefix) return title;
  let rest = title;
  while (rest.startsWith(prefix)) rest = rest.slice(prefix.length);
  return rest ? `${prefix}${rest}` : prefix.trimEnd();
}

export function applyEnvTitlePrefix(label: string): void {
  if (typeof document === "undefined") return;
  const prefix = envTitlePrefix(label);
  if (!prefix) return;
  const current = document.title;
  const next = withEnvTitlePrefix(current, label);
  if (next !== current) document.title = next;
}

/**
 * Fetch the public environment badge through the same-origin BFF. Failures
 * leave the badge hidden instead of blocking the page.
 */
export function useSystemEnv(): EnvBadgeInfo | null {
  const [env, setEnv] = useState<EnvBadgeInfo | null>(null);

  useEffect(() => {
    let active = true;
    try {
      void apiFetch("/system/env", { cache: "no-store" })
        .then(async (response) => {
          if (!response.ok) return null;
          const body: unknown = await response.json().catch(() => null);
          return readEnvBadge(body);
        })
        .then((next) => {
          if (active && next) setEnv(next);
        })
        .catch(() => undefined);
    } catch {
      // A missing fetch implementation or network failure hides the badge.
    }
    function onBrandChange(event: Event) {
      const detail = (event as CustomEvent<BrandIconChangeDetail | undefined>).detail;
      setEnv((current) =>
        current
          ? {
              ...current,
              brand_icon_version: normalizeBrandIconVersion(detail?.version),
            }
          : current,
      );
    }
    window.addEventListener(BRAND_ICON_CHANGE_EVENT, onBrandChange);
    return () => {
      active = false;
      window.removeEventListener(BRAND_ICON_CHANGE_EVENT, onBrandChange);
    };
  }, []);

  return env;
}

/**
 * Keep document.title prefixed with `[LABEL] ` across Next.js client
 * navigations, which rewrite the <title> element without remounting pages.
 */
export function useEnvDocumentTitle(label: string): void {
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const prefix = envTitlePrefix(label);
    if (!prefix) return;
    const apply = () => applyEnvTitlePrefix(label);
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, [label]);
}
