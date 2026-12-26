"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Lock, Search } from "lucide-react";
import { Input } from "@/components/ui/kit";
import { copyText } from "@/lib/clipboard";
import {
  variableScopeBadgeLabel,
  type ScopedVariableItem,
} from "@/lib/placeholderCatalog";
import { Block } from "@/components/operators/OperatorFieldPrimitives";

const PYTHON_OPERATORS = new Set(["python", "python_branch", "python_sensor"]);
const SQL_OPERATORS = new Set([
  "sql_execute",
  "sql_check",
  "sql_branch",
  "sql_export",
  "sql_sensor",
]);
const SHELL_OPERATORS = new Set(["bash", "ssh"]);

export function isPythonOperator(operator: string): boolean {
  return PYTHON_OPERATORS.has(operator);
}

export function variableUsageTip(operator: string): string {
  if (isPythonOperator(operator)) {
    return 'Use taskops.variable("KEY") in Python (recommended for secrets).';
  }
  if (SQL_OPERATORS.has(operator)) {
    return "Use {{ var.KEY }} in SQL or parameters.";
  }
  if (SHELL_OPERATORS.has(operator)) {
    return "Use {{ var.KEY }} in commands or parameters.";
  }
  return "Use {{ var.KEY }} in templates or parameters.";
}

export function pythonVariableSnippet(name: string): string {
  return `taskops.variable("${name}")`;
}

export function templateVariableSnippet(name: string): string {
  return `{{ var.${name} }}`;
}

export function VariablesReferenceBlock({
  operator,
  variables,
  status = "ready",
}: {
  operator: string;
  variables: readonly ScopedVariableItem[];
  status?: "loading" | "ready" | "error";
}) {
  const [query, setQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const isPython = isPythonOperator(operator);
  const showSearch = variables.length > 5;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return variables;
    return variables.filter((item) => {
      const scopeLabel = variableScopeBadgeLabel(item).toLowerCase();
      return (
        item.name.toLowerCase().includes(needle) ||
        scopeLabel.includes(needle) ||
        item.description.toLowerCase().includes(needle)
      );
    });
  }, [query, variables]);

  const summary =
    variables.length > 0
      ? `${variables.length} available`
      : status === "loading"
        ? "Loading…"
        : status === "error"
          ? "Unavailable"
          : "None";

  function handleCopy(id: string, snippet: string) {
    void copyText(snippet).then((ok) => {
      if (!ok) return;
      setCopiedId(id);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
        timerRef.current = null;
      }, 1500);
    });
  }

  return (
    <Block
      key="available-variables"
      title="Variables"
      summary={summary}
      defaultOpen={false}
      testId="inspector-variables-block"
    >
      <div className="var-ref" data-testid="inspector-variables-panel">
        <p className="var-ref__tip" data-testid="inspector-variables-tip">
          {variableUsageTip(operator)}
        </p>

        {showSearch ? (
          <div className="var-ref__search">
            <Search className="var-ref__search-icon" aria-hidden="true" />
            <Input
              aria-label="Filter variables"
              placeholder="Filter by key or scope…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        ) : null}

        {status === "loading" && variables.length === 0 ? (
          <span className="inspector-hint">Loading available variables…</span>
        ) : status === "error" && variables.length === 0 ? (
          <span className="inspector-hint">
            Could not load centralized variables. Task variables remain available.
          </span>
        ) : filtered.length === 0 ? (
          <span className="inspector-hint">
            {variables.length === 0
              ? "No task, team, or global variables are available."
              : "No variables match your filter."}
          </span>
        ) : (
          <ul className="var-ref__list" aria-label="Available variables">
            {filtered.map((item) => {
              const scopeLabel = variableScopeBadgeLabel(item);
              const tplSnippet = templateVariableSnippet(item.name);
              const pySnippet = pythonVariableSnippet(item.name);
              const tplCopyId = `tpl:${item.name}`;
              const pyCopyId = `py:${item.name}`;
              const tplCopied = copiedId === tplCopyId;
              const pyCopied = copiedId === pyCopyId;

              return (
                <li
                  key={item.name}
                  className="var-ref__item"
                  data-testid={`var-ref-item-${item.name}`}
                >
                  <div className="var-ref__row-top">
                    <span className="var-ref__key" title={item.description || item.name}>
                      {item.name}
                    </span>
                    <div className="var-ref__badges">
                      <span
                        className={`var-ref__badge is-${item.scope}`}
                        data-testid={`var-ref-scope-${item.name}`}
                      >
                        {scopeLabel}
                      </span>
                      {item.isSecret ? (
                        <span
                          className="var-ref__badge is-secret"
                          data-testid={`var-ref-secret-${item.name}`}
                          title="Secret value is masked and never shown in Design"
                        >
                          <Lock aria-hidden="true" />
                          Secret
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {item.description ? (
                    <span className="var-ref__desc" title={item.description}>
                      {item.description}
                    </span>
                  ) : null}
                  <div className="var-ref__actions">
                    {isPython ? (
                      <>
                        <button
                          type="button"
                          className={`var-ref__copy is-primary${pyCopied ? " is-copied" : ""}`}
                          aria-label={`Copy ${pySnippet}`}
                          title={
                            item.isSecret
                              ? "Recommended for secrets in Python"
                              : `Copy ${pySnippet}`
                          }
                          onClick={() => handleCopy(pyCopyId, pySnippet)}
                        >
                          {pyCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                          <code>{pyCopied ? "Copied!" : pySnippet}</code>
                        </button>
                        <button
                          type="button"
                          className={`var-ref__copy${tplCopied ? " is-copied" : ""}`}
                          aria-label={`Copy ${tplSnippet}`}
                          title={
                            item.isSecret
                              ? "Prefer taskops.variable() for secrets in Python"
                              : `Copy ${tplSnippet}`
                          }
                          onClick={() => handleCopy(tplCopyId, tplSnippet)}
                        >
                          {tplCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                          <code>{tplCopied ? "Copied!" : tplSnippet}</code>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={`var-ref__copy is-primary${tplCopied ? " is-copied" : ""}`}
                        aria-label={`Copy ${tplSnippet}`}
                        title={`Copy ${tplSnippet}`}
                        onClick={() => handleCopy(tplCopyId, tplSnippet)}
                      >
                        {tplCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                        <code>{tplCopied ? "Copied!" : tplSnippet}</code>
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {status === "error" && variables.length > 0 ? (
          <span className="inspector-hint">
            Centralized variables could not be refreshed. Showing task variables only.
          </span>
        ) : null}
      </div>
    </Block>
  );
}
