import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatMacauCompact, timestampTitle } from "@/lib/runDisplay";
import { cn } from "@/lib/utils";

/** Compact Macau time with the full timestamp and relative time on hover. */
export function TimestampCell({
  value,
  now,
  className,
}: {
  value: string | null | undefined;
  now: number;
  className?: string;
}) {
  if (!value) {
    return <span className="whitespace-nowrap font-mono text-xs tabular-nums text-fg-muted">—</span>;
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "inline-block whitespace-nowrap cursor-default font-mono text-xs tabular-nums text-fg-secondary",
            className,
          )}
        >
          {formatMacauCompact(value)}
        </span>
      </TooltipTrigger>
      <TooltipContent>{timestampTitle(value, now)}</TooltipContent>
    </Tooltip>
  );
}
