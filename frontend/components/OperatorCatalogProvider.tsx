"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";

import type { OperatorCatalogEntry } from "@/lib/operatorCatalog";

/**
 * The operator catalog entries the current view knows about, or null while the
 * catalog is still loading. Null means "do not mark anything missing yet" and
 * "do not apply a plugin icon or kind yet".
 */
const OperatorEntriesContext = createContext<
  ReadonlyMap<string, OperatorCatalogEntry> | null
>(null);

export function OperatorCatalogProvider({
  entries,
  children,
}: {
  entries: readonly OperatorCatalogEntry[] | null;
  children: ReactNode;
}) {
  const byId = useMemo(
    () => (entries ? new Map(entries.map((entry) => [entry.id, entry])) : null),
    [entries],
  );
  return (
    <OperatorEntriesContext.Provider value={byId}>
      {children}
    </OperatorEntriesContext.Provider>
  );
}

/** True when the catalog is loaded and this operator id is not in it. */
export function useOperatorMissing(operator: string): boolean {
  const byId = useContext(OperatorEntriesContext);
  if (byId === null) return false;
  if (operator === "start") return false;
  return !byId.has(operator);
}

/** The catalog entry for an operator, or null while loading / when missing. */
export function useOperatorEntry(operator: string): OperatorCatalogEntry | null {
  const byId = useContext(OperatorEntriesContext);
  return byId?.get(operator) ?? null;
}
