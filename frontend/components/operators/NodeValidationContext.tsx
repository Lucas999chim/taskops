"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

import type { ConnectionLists } from "@/lib/connectionCatalog";
import type { NodeValidationIssue } from "@/lib/nodeValidation";

type CanvasValidationValue = {
  issuesByNode: ReadonlyMap<string, readonly NodeValidationIssue[]>;
  validationTriggered: boolean;
  connections: ConnectionLists;
  showIssues: boolean;
};

const EMPTY_CONNECTIONS: ConnectionLists = {
  canManageConnections: false,
  hosts: [],
  hostsFailed: false,
  hostsLoading: false,
  sources: [],
  sourcesFailed: false,
  sourcesLoading: false,
  http: [],
  httpFailed: false,
  httpLoading: false,
  smtp: [],
  smtpFailed: false,
  smtpLoading: false,
};

const CanvasValidationContext = createContext<CanvasValidationValue>({
  issuesByNode: new Map(),
  validationTriggered: false,
  connections: EMPTY_CONNECTIONS,
  showIssues: false,
});

export function CanvasValidationProvider({
  issuesByNode,
  validationTriggered,
  connections,
  showIssues,
  children,
}: {
  issuesByNode: ReadonlyMap<string, readonly NodeValidationIssue[]>;
  validationTriggered: boolean;
  connections: ConnectionLists;
  showIssues: boolean;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ issuesByNode, validationTriggered, connections, showIssues }),
    [issuesByNode, validationTriggered, connections, showIssues],
  );
  return (
    <CanvasValidationContext.Provider value={value}>{children}</CanvasValidationContext.Provider>
  );
}

export function useCanvasValidation(): CanvasValidationValue {
  return useContext(CanvasValidationContext);
}

export function useNodeValidation(nodeId: string): {
  issues: readonly NodeValidationIssue[];
  validationTriggered: boolean;
  connections: ConnectionLists;
  showIssues: boolean;
} {
  const value = useContext(CanvasValidationContext);
  return {
    issues: value.issuesByNode.get(nodeId) ?? EMPTY_ISSUES,
    validationTriggered: value.validationTriggered,
    connections: value.connections,
    showIssues: value.showIssues,
  };
}

const EMPTY_ISSUES: readonly NodeValidationIssue[] = [];

type InspectorFocusTarget = {
  field: string;
  token: number;
};

type InspectorValidationValue = {
  issues: readonly NodeValidationIssue[];
  triggered: boolean;
  readOnly: boolean;
  focusField: InspectorFocusTarget | null;
  markTouched: (field: string) => void;
  issueFor: (field: string) => NodeValidationIssue | undefined;
  errorFor: (field: string) => string | undefined;
};

const InspectorValidationContext = createContext<InspectorValidationValue | null>(null);

/** True once the stored config value for a field has any user input. */
export function fieldHasInput(config: Record<string, unknown>, field: string): boolean {
  if (field === "branches") return true;
  const value = config[field];
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null;
}

export function InspectorValidationProvider({
  issues,
  triggered,
  readOnly,
  config,
  focusField = null,
  children,
}: {
  issues: readonly NodeValidationIssue[];
  triggered: boolean;
  readOnly: boolean;
  config: Record<string, unknown>;
  focusField?: InspectorFocusTarget | null;
  children: ReactNode;
}) {
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());

  const value = useMemo<InspectorValidationValue>(() => {
    const activeIssues = readOnly ? [] : issues;
    const activeTriggered = !readOnly && triggered;
    function issueFor(field: string): NodeValidationIssue | undefined {
      return activeIssues.find((issue) => issue.field === field);
    }
    function errorFor(field: string): string | undefined {
      const issue = issueFor(field);
      if (!issue) return undefined;
      if (activeTriggered || touched.has(field) || fieldHasInput(config, field)) {
        return issue.message;
      }
      return undefined;
    }
    return {
      issues: activeIssues,
      triggered: activeTriggered,
      readOnly,
      focusField,
      markTouched: (field: string) =>
        setTouched((current) => {
          if (current.has(field)) return current;
          const next = new Set(current);
          next.add(field);
          return next;
        }),
      issueFor,
      errorFor,
    };
  }, [config, focusField, issues, readOnly, touched, triggered]);

  return (
    <InspectorValidationContext.Provider value={value}>
      {children}
    </InspectorValidationContext.Provider>
  );
}

export function useInspectorValidation(): InspectorValidationValue | null {
  return useContext(InspectorValidationContext);
}
