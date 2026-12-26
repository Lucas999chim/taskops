"use client";

import { useState } from "react";

import { brandIconUrl } from "@/lib/brandIcon";
import { cn } from "@/lib/utils";

/**
 * The shared brand mark: a custom raster icon when one is configured, with a
 * graceful fallback to the default "TO" tile if loading fails or is unset.
 */
export function BrandMark({
  version,
  className,
  textClassName,
  testId = "brand-mark",
  alt = "TaskOps",
}: {
  version: string | null;
  className?: string;
  textClassName?: string;
  testId?: string;
  alt?: string;
}) {
  const url = brandIconUrl(version);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (url !== null && failedUrl !== url) {
    return (
      // The icon URL comes from the same-origin API with a content-hash version.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        data-testid={testId}
        data-brand-icon-version={version ?? undefined}
        src={url}
        alt={alt}
        className={cn("size-7 shrink-0 rounded-lg object-contain shadow-sm", className)}
        onError={() => setFailedUrl(url)}
        onLoad={() => setFailedUrl(null)}
      />
    );
  }

  return (
    <span
      data-testid={testId}
      data-brand-icon-fallback="true"
      className={cn(
        "grid size-7 shrink-0 place-items-center rounded-lg bg-primary text-[10px] font-bold tracking-tight text-primary-foreground shadow-sm",
        className,
        textClassName,
      )}
    >
      TO
    </span>
  );
}
