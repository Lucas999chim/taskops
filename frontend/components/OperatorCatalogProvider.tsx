"use client";

import { createContext, useContext, type ReactNode } from "react";

/**
 * The operator ids the current catalog knows about, or null while it is still
 * loading. Null means "do not mark anything missing yet".
 */
const KnownOperatorsContext = createContext<ReadonlySet<string> | null>(null);

export function OperatorCatalogProvider({
  known,
  children,
}: {
  known: ReadonlySet<string> | null;
  children: ReactNode;
}) {
  return (
    <KnownOperatorsContext.Provider value={known}>
      {children}
    </KnownOperatorsContext.Provider>
  );
}

/** True when the catalog is loaded and this operator id is not in it. */
export function useOperatorMissing(operator: string): boolean {
  const known = useContext(KnownOperatorsContext);
  if (known === null) return false;
  if (operator === "start") return false;
  return !known.has(operator);
}
