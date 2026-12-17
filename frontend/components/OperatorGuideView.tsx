"use client";

import { ArrowLeft, BookOpen, ChevronRight, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { GlobalSectionBlock, OperatorGuideBody } from "@/components/GuideContent";
import { isOperator } from "@/lib/dagDefinition";
import { useOperatorCatalog } from "@/lib/operatorCatalog";
import {
  GLOBAL_GUIDE_SECTIONS,
  GUIDE_CATEGORIES,
  guideForOperator,
  operatorsByCategory,
  operatorGuideHref,
  searchOperatorGuide,
  type GuideCategoryId,
  type GuideSectionId,
} from "@/lib/operatorGuide";
import { cn } from "@/lib/utils";

const QUICK_SEARCHES = ["XCOM", "soft_fail", "autocommit", "offset_seconds", "keep_working_directory"];

const LOCATION_EVENT = "taskops:operator-guide-location";

function readOperatorParam(): string | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("operator");
  return value && value.trim() !== "" ? value.trim() : null;
}

function subscribeGuideLocation(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  window.addEventListener(LOCATION_EVENT, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(LOCATION_EVENT, onChange);
  };
}

function navigateGuide(url: string) {
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (current !== url) {
    window.history.pushState(null, "", url);
    window.dispatchEvent(new Event(LOCATION_EVENT));
  }
}

export function OperatorGuideView() {
  const catalog = useOperatorCatalog(true);
  const [query, setQuery] = useState("");
  const selectedOperator = useSyncExternalStore(
    subscribeGuideLocation,
    readOperatorParam,
    () => null,
  );
  const [navOpen, setNavOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const pluginEntries = useMemo(
    () => catalog.entries.filter((entry) => !entry.builtin),
    [catalog.entries],
  );
  const results = useMemo(
    () => searchOperatorGuide(query, pluginEntries),
    [query, pluginEntries],
  );
  const searching = query.trim() !== "";

  useEffect(() => {
    if (window.location.hash) {
      const target = window.location.hash.slice(1);
      window.requestAnimationFrame(() => {
        document.getElementById(target)?.scrollIntoView({ block: "start" });
      });
    }
  }, []);

  useEffect(() => {
    if (!selectedOperator) return;
    window.requestAnimationFrame(() => {
      contentRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }, [selectedOperator]);

  function selectOperator(id: string) {
    setQuery("");
    setNavOpen(false);
    navigateGuide(operatorGuideHref(id));
  }

  function clearSelection() {
    navigateGuide("/operator-guide");
    window.requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  }

  function selectSection(anchor: GuideSectionId) {
    setQuery("");
    setNavOpen(false);
    navigateGuide(`/operator-guide#${anchor}`);
    window.requestAnimationFrame(() => {
      document.getElementById(anchor)?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }

  const selectedBuiltin = selectedOperator !== null && (selectedOperator === "start" || isOperator(selectedOperator));
  const selectedGuide =
    selectedOperator === null
      ? null
      : guideForOperator(selectedOperator, selectedBuiltin ? null : catalog.byId.get(selectedOperator) ?? null);
  const selectedPluginEntry =
    selectedOperator !== null && !selectedBuiltin ? catalog.byId.get(selectedOperator) ?? null : null;
  const selectedPluginMissing =
    selectedOperator !== null && !selectedBuiltin && selectedPluginEntry === null;

  return (
    <div className="mx-auto flex w-full max-w-[1440px] min-w-0 flex-col gap-5" data-testid="operator-guide-page">
      <header className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-surface text-primary shadow-sm">
              <BookOpen className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">Operator Guide</h1>
              <p className="mt-0.5 max-w-3xl text-xs leading-5 text-fg-muted">
                In-app reference for every built-in operator, custom plugin manifests, shared Advanced
                settings, placeholders, and trigger rules. Copy any example or deep-link to an operator.
              </p>
            </div>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
          <div className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-surface px-3 shadow-sm focus-within:ring-2 focus-within:ring-ring/40">
            <Search className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search operators, parameters, XCOM, soft_fail, autocommit…"
              aria-label="Search operator guide"
              className="h-full min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-fg-muted"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded text-fg-muted hover:bg-surface-2 hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => setNavOpen((open) => !open)}
            aria-expanded={navOpen}
            aria-controls="operator-guide-directory"
            className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-semibold text-fg-secondary shadow-sm lg:hidden"
          >
            {navOpen ? "Hide categories" : "Browse categories"}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
          <span>Try:</span>
          {QUICK_SEARCHES.map((keyword) => (
            <button
              key={keyword}
              type="button"
              onClick={() => setQuery(keyword)}
              className="rounded-full border border-border bg-surface px-2 py-0.5 font-mono text-[10px] text-fg-secondary outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              {keyword}
            </button>
          ))}
        </div>
      </header>

      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <aside
          id="operator-guide-directory"
          className={cn(
            "min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface p-3 lg:sticky lg:top-[68px] lg:flex lg:max-h-[calc(100dvh-88px)] lg:overflow-y-auto",
            navOpen ? "flex" : "hidden lg:flex",
          )}
          aria-label="Guide categories"
        >
          {searching ? (
            <div className="flex flex-col gap-1 rounded-lg border border-border bg-surface-2/60 p-2.5">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted">
                Search matches
              </span>
              <span className="text-xs text-fg-secondary">
                {results.operators.length} operator{results.operators.length === 1 ? "" : "s"} ·{" "}
                {results.sections.length} section{results.sections.length === 1 ? "" : "s"}
              </span>
            </div>
          ) : null}

          <nav aria-label="Global guide sections" className="flex flex-col gap-1">
            <span className="px-1.5 text-[10px] font-semibold uppercase tracking-wide text-fg-muted">
              Guides
            </span>
            {GLOBAL_GUIDE_SECTIONS.map((section) => (
              <button
                key={section.id}
                type="button"
                onClick={() => selectSection(section.id as GuideSectionId)}
                className={cn(
                  "flex min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
                  selectedOperator === null && !searching
                    ? "text-fg-secondary hover:bg-surface-2 hover:text-foreground"
                    : "text-fg-secondary hover:bg-surface-2 hover:text-foreground",
                )}
              >
                <span className="truncate">{section.title}</span>
                <ChevronRight className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
              </button>
            ))}
          </nav>

          <nav aria-label="Operators by category" className="flex min-w-0 flex-col gap-3">
            {GUIDE_CATEGORIES.map((category) => {
              const operators = operatorsByCategory(category.id as GuideCategoryId);
              return (
                <div key={category.id} className="flex min-w-0 flex-col gap-1">
                  <span className="px-1.5 text-[10px] font-semibold uppercase tracking-wide text-fg-muted">
                    {category.label} ({operators.length})
                  </span>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    {operators.map((entry) => {
                      const active = selectedOperator === entry.id;
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          onClick={() => selectOperator(entry.id)}
                          aria-current={active ? "page" : undefined}
                          className={cn(
                            "flex min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
                            active
                              ? "bg-primary/10 font-semibold text-primary"
                              : "text-fg-secondary hover:bg-surface-2 hover:text-foreground",
                          )}
                        >
                          <span className="truncate">{entry.label}</span>
                          <code className="hidden shrink-0 font-mono text-[10px] text-fg-muted xl:inline">
                            {entry.id}
                          </code>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </nav>
        </aside>

        <main ref={contentRef} className="flex min-w-0 w-full flex-col gap-4">
          {searching ? (
            <section
              className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface p-4 md:p-5"
              data-testid="guide-search-results"
            >
              <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
                <h2 className="min-w-0 break-words text-lg font-semibold tracking-tight text-foreground">
                  Search results for “{query.trim()}”
                </h2>
                <span className="text-xs text-fg-muted">
                  {results.operators.length + results.sections.length} match
                  {results.operators.length + results.sections.length === 1 ? "" : "es"}
                </span>
              </div>
              {results.operators.length === 0 && results.sections.length === 0 ? (
                <div className="flex flex-col gap-2 rounded-lg border border-dashed border-border p-4 text-sm text-fg-secondary">
                  <p>No matches for “{query.trim()}”.</p>
                  <p className="text-xs text-fg-muted">
                    Try an operator name, a parameter name, or a keyword such as XCOM, soft_fail,
                    autocommit, offset_seconds, or keep_working_directory.
                  </p>
                </div>
              ) : (
                <div className="flex min-w-0 flex-col gap-2.5">
                  {results.sections.map((hit) => (
                    <button
                      key={hit.section}
                      type="button"
                      onClick={() => selectSection(hit.section)}
                      data-testid={`guide-search-section-${hit.section}`}
                      className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-surface-2/40 p-3 text-left outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring/60"
                    >
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-foreground">{hit.title}</span>
                        <span className="rounded-full border border-border bg-surface px-1.5 py-0.5 text-[10px] font-medium text-fg-muted">
                          Guide section
                        </span>
                      </span>
                      <span className="break-words text-xs leading-5 text-fg-secondary">
                        {hit.snippet}
                      </span>
                    </button>
                  ))}
                  {results.operators.map((hit) => (
                    <button
                      key={hit.id}
                      type="button"
                      onClick={() => selectOperator(hit.id)}
                      data-testid={`guide-search-operator-${hit.id}`}
                      className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-surface-2/40 p-3 text-left outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring/60"
                    >
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-foreground">{hit.label}</span>
                        <code className="max-w-full break-all rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
                          {hit.id}
                        </code>
                        <span className="text-[10px] uppercase tracking-wide text-fg-muted">
                          {GUIDE_CATEGORIES.find((item) => item.id === hit.category)?.label ??
                            hit.category}
                        </span>
                      </span>
                      <span className="break-words text-xs leading-5 text-fg-secondary">
                        {hit.snippet}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          ) : null}

          {!searching && selectedOperator ? (
            <section
              className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface p-4 md:p-5"
              data-testid="guide-operator-detail"
            >
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={clearSelection}
                  className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-fg-muted outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                  All operators
                </button>
                <code className="min-w-0 max-w-full break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg-muted">
                  {selectedOperator}
                </code>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <h2 className="min-w-0 break-words text-lg font-semibold tracking-tight text-foreground">
                  {selectedGuide?.label ?? selectedOperator}
                </h2>
                <span className="text-xs text-fg-muted">
                  {selectedPluginMissing
                    ? "Removed or unloaded custom plugin"
                    : selectedBuiltin
                      ? "Built-in operator"
                      : "Custom plugin"}
                </span>
              </div>
              {selectedPluginMissing ? (
                <div
                  className="min-w-0 break-words rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-800 dark:text-amber-200"
                  data-testid="guide-plugin-fallback"
                >
                  {catalog.status === "loading"
                    ? `The plugin catalog is still loading, so ${selectedOperator} cannot be shown yet. Shared Advanced and placeholder rules remain available.`
                    : `Operator "${selectedOperator}" is not a built-in operator and its plugin is not loaded. It may have been removed, renamed, or the plugin catalog is unavailable. The generic plugin rules below still apply.`}
                </div>
              ) : null}
              {selectedGuide ? (
                <OperatorGuideBody entry={selectedGuide} />
              ) : (
                <p className="text-sm text-fg-secondary">No guide is available for this operator.</p>
              )}
              <div className="mt-1 flex flex-wrap gap-2 border-t border-border pt-3">
                <button
                  type="button"
                  onClick={() => selectSection("advanced")}
                  className="rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-fg-secondary hover:bg-surface-2 hover:text-foreground"
                >
                  Advanced settings
                </button>
                <button
                  type="button"
                  onClick={() => selectSection("placeholders")}
                  className="rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-fg-secondary hover:bg-surface-2 hover:text-foreground"
                >
                  Placeholders &amp; trigger rules
                </button>
              </div>
            </section>
          ) : null}

          {!searching && !selectedOperator ? (
            <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface p-4 md:p-5">
              <h2 className="text-lg font-semibold tracking-tight text-foreground">
                Pick an operator or a guide section
              </h2>
              <p className="text-xs leading-5 text-fg-muted">
                Search by operator, parameter, or keyword above. Choose a category on the left to open
                an operator, or jump straight to the shared <strong className="text-fg-secondary">Advanced settings</strong>,{" "}
                <strong className="text-fg-secondary">Placeholders</strong>, and{" "}
                <strong className="text-fg-secondary">Trigger rules</strong> below.
              </p>
              <div className="grid min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {GUIDE_CATEGORIES.map((category) => {
                  const operators = operatorsByCategory(category.id as GuideCategoryId);
                  return (
                    <div
                      key={category.id}
                      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-surface-2/40 p-3"
                    >
                      <span className="text-xs font-semibold text-foreground">{category.label}</span>
                      <p className="text-[11px] leading-4 text-fg-muted">{category.description}</p>
                      <div className="flex flex-wrap gap-1">
                        {operators.map((entry) => (
                          <button
                            key={entry.id}
                            type="button"
                            onClick={() => selectOperator(entry.id)}
                            className="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[11px] text-fg-secondary outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
                          >
                            {entry.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {!searching ? (
            <>
              <GlobalSectionBlock sectionId="advanced" />
              <GlobalSectionBlock sectionId="placeholders" />
              <GlobalSectionBlock sectionId="trigger-rules" />
            </>
          ) : null}
        </main>
      </div>
    </div>
  );
}
