"use client";

import { ChevronsLeft, ChevronsRight, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { OperatorGlyph } from "@/components/OperatorGlyph";
import { OPERATOR_DRAG_MIME } from "@/lib/operatorDrag";
import {
  filterOperatorEntries,
  groupOperators,
  type OperatorCatalogEntry,
} from "@/lib/operatorCatalog";
import { operatorAccent } from "@/lib/operatorVisuals";
import { useMediaQuery } from "@/lib/useMediaQuery";

export function OperatorPalette({
  readOnly,
  nodeCount,
  entries,
  onAdd,
}: {
  readOnly: boolean;
  nodeCount: number;
  entries: readonly OperatorCatalogEntry[];
  onAdd: (operator: string) => void;
}) {
  // Phones and narrow desktop workspaces (1024–1279px) default to a slim rail
  // so the canvas toolbar always fits beside the docked inspector. CSS mirrors
  // this query before hydration so the first paint matches the hydrated state.
  // After hydration the media query drives the accessible state and click
  // target, while the visual class records the default or an explicit choice.
  const narrow = useMediaQuery(
    "(max-width: 639px), (min-width: 1024px) and (max-width: 1279px)",
  );
  const [collapseOverride, setCollapseOverride] = useState<boolean | null>(null);
  const collapsed = collapseOverride ?? narrow;
  const stateClass = collapsed
    ? " is-collapsed"
    : collapseOverride === false
      ? " is-expanded"
      : "";
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const collapseRef = useRef<HTMLButtonElement>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  const restoreToggleFocusRef = useRef(false);
  const groups = groupOperators(filterOperatorEntries(entries, query));

  useEffect(() => {
    if (!restoreToggleFocusRef.current) return;
    restoreToggleFocusRef.current = false;
    (collapsed ? expandRef : collapseRef).current?.focus({ preventScroll: true });
  }, [collapsed]);

  function setPaletteCollapsed(nextCollapsed: boolean) {
    restoreToggleFocusRef.current = true;
    setCollapseOverride(nextCollapsed);
  }

  return (
    <section
      aria-label="Operator palette"
      data-testid="operator-palette"
      className={`operator-palette${stateClass}`}
    >
      <div className="operator-palette__header">
        <span className="operator-palette__title">Operators</span>
        <button
          ref={collapseRef}
          type="button"
          className="operator-palette__toggle operator-palette__toggle--collapse"
          aria-label="Collapse operator palette"
          aria-expanded="true"
          onClick={() => setPaletteCollapsed(true)}
        >
          <ChevronsLeft
            className="operator-palette__toggle-icon operator-palette__toggle-icon--collapse"
            aria-hidden="true"
          />
        </button>
        <button
          ref={expandRef}
          type="button"
          className="operator-palette__toggle operator-palette__toggle--expand"
          aria-label="Expand operator palette"
          aria-expanded="false"
          onClick={() => setPaletteCollapsed(false)}
        >
          <ChevronsRight
            className="operator-palette__toggle-icon operator-palette__toggle-icon--expand"
            aria-hidden="true"
          />
        </button>
      </div>

      <div className="operator-palette__search">
        <Search className="operator-palette__search-icon" aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          className="operator-palette__search-input"
          data-testid="operator-palette-search"
          aria-label="Search operators"
          placeholder="Search operators"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query ? (
          <button
            type="button"
            className="operator-palette__search-clear"
            aria-label="Clear operator search"
            onClick={() => {
              setQuery("");
              searchRef.current?.focus();
            }}
          >
            <X aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="operator-palette__body">
        {groups.length === 0 ? (
          <p className="operator-palette__empty" data-testid="operator-palette-empty">
            No matching operators
          </p>
        ) : null}
        {groups.map((group) => (
          <div key={group.title} className="operator-palette__group">
            <p className="operator-palette__group-title">{group.title}</p>
            {group.operators.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className="operator-palette__item"
                data-testid={`operator-palette-item-${entry.id}`}
                aria-label={entry.label}
                title={entry.description || (readOnly ? entry.label : `Add ${entry.label}`)}
                disabled={readOnly}
                draggable={!readOnly}
                onDragStart={(event) => {
                  if (readOnly) {
                    event.preventDefault();
                    return;
                  }
                  event.dataTransfer.setData(OPERATOR_DRAG_MIME, entry.id);
                  event.dataTransfer.setData("text/plain", entry.id);
                  event.dataTransfer.effectAllowed = "copy";
                }}
                onClick={() => onAdd(entry.id)}
              >
                <span
                  className="operator-palette__icon"
                  style={{
                    ["--operator-accent" as string]: operatorAccent(entry.id, entry.kind),
                  }}
                  aria-hidden="true"
                >
                  <OperatorGlyph
                    operator={entry.id}
                    icon={
                      entry.icon ||
                      (!entry.builtin && entry.kind === "branch"
                        ? "GitFork"
                        : !entry.builtin && entry.kind === "sensor"
                          ? "Radar"
                          : "")
                    }
                  />
                </span>
                <span className="operator-palette__item-text">
                  <span className="operator-palette__label">{entry.label}</span>
                  {entry.description ? (
                    <span className="operator-palette__desc">{entry.description}</span>
                  ) : null}
                </span>
                <span
                  className="operator-palette__dot"
                  style={{ background: operatorAccent(entry.id, entry.kind) }}
                  aria-hidden="true"
                />
              </button>
            ))}
          </div>
        ))}
      </div>

      <p className="operator-palette__count">{nodeCountLabel(nodeCount)}</p>
    </section>
  );
}

function nodeCountLabel(count: number): string {
  if (count === 0) return "No nodes";
  if (count === 1) return "1 node";
  return `${count} nodes`;
}
