"use client";

import { useEffect, useState } from "react";

export const BRAND_ICON_CHANGE_EVENT = "taskops:brand-icon-change";
export const DEFAULT_BRAND_FAVICON = "/favicon.ico";

export type BrandIconChangeDetail = { version: string | null };

export function normalizeBrandIconVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 128) return null;
  return trimmed;
}

export function brandIconUrl(version: string | null | undefined): string | null {
  const normalized = normalizeBrandIconVersion(version);
  if (normalized === null) return null;
  return `/api/system/brand-icon?v=${encodeURIComponent(normalized)}`;
}

export function readBrandIconVersion(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  return normalizeBrandIconVersion((body as Record<string, unknown>).version);
}

/** Tell every mounted brand surface that the server-side icon changed. */
export function announceBrandIconVersion(version: string | null): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<BrandIconChangeDetail>(BRAND_ICON_CHANGE_EVENT, {
      detail: { version: normalizeBrandIconVersion(version) },
    }),
  );
}

/**
 * Point every `<link rel="icon">` at the versioned brand endpoint, keeping
 * each link's original href so resetting restores the default favicon.
 */
export function applyBrandFavicon(version: string | null): void {
  if (typeof document === "undefined") return;
  const url = brandIconUrl(version);
  const links = Array.from(
    document.head.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'),
  );
  if (url === null) {
    for (const link of links) {
      if (link.dataset.taskopsBrandIconManaged !== "true") continue;
      link.setAttribute(
        "href",
        link.dataset.taskopsBrandIconDefault || DEFAULT_BRAND_FAVICON,
      );
      delete link.dataset.taskopsBrandIconManaged;
      delete link.dataset.taskopsBrandIconDefault;
    }
    return;
  }
  if (links.length === 0) {
    const link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
    links.push(link);
  }
  for (const link of links) {
    if (!link.dataset.taskopsBrandIconDefault) {
      link.dataset.taskopsBrandIconDefault =
        link.getAttribute("href") || DEFAULT_BRAND_FAVICON;
    }
    link.dataset.taskopsBrandIconManaged = "true";
    link.setAttribute("href", url);
  }
}

/**
 * Track the active brand icon version from `/system/env`, follow admin
 * upload/reset events immediately, and keep the document favicon in sync.
 */
export function useBrandIconVersion(version: string | null): string | null {
  const sourceVersion = normalizeBrandIconVersion(version);
  const [tracked, setTracked] = useState<{
    source: string | null;
    current: string | null;
  }>({ source: sourceVersion, current: sourceVersion });

  // A fresh /system/env value (for example after login or reload) wins; an
  // already-seen prop keeps the immediate upload/reset event value in sync.
  if (tracked.source !== sourceVersion) {
    setTracked({ source: sourceVersion, current: sourceVersion });
  }
  const current =
    tracked.source === sourceVersion ? tracked.current : sourceVersion;

  useEffect(() => {
    function onChange(event: Event) {
      const detail = (event as CustomEvent<BrandIconChangeDetail | undefined>).detail;
      setTracked({
        source: sourceVersion,
        current: normalizeBrandIconVersion(detail?.version),
      });
    }
    window.addEventListener(BRAND_ICON_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(BRAND_ICON_CHANGE_EVENT, onChange);
  }, [sourceVersion]);

  useEffect(() => {
    applyBrandFavicon(current);
  }, [current]);

  return current;
}
