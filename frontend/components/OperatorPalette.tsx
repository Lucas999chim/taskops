"use client";

import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { useState } from "react";

import { OperatorGlyph } from "@/components/OperatorGlyph";
import { OPERATOR_DRAG_MIME } from "@/lib/operatorDrag";
import { groupOperators, type OperatorCatalogEntry } from "@/lib/operatorCatalog";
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
  // On phones CSS collapses the palette to a slim rail before hydration so
  // the first paint already matches the hydrated state. After hydration the
  // media query drives the accessible state and click target, while the
  // visual class records the collapsed default or an explicit reader choice.
  const narrow = useMediaQuery("(max-width: 639px)");
  const [collapseOverride, setCollapseOverride] = useState<boolean | null>(null);
  const collapsed = collapseOverride ?? narrow;
  const stateClass = collapsed
    ? " is-collapsed"
    : collapseOverride === false
      ? " is-expanded"
      : "";
  const groups = groupOperators(entries);

  return (
    <section
      aria-label="Operator palette"
      data-testid="operator-palette"
      className={`operator-palette${stateClass}`}
    >
      <div className="operator-palette__header">
        <span className="operator-palette__title">Operators</span>
        <button
          type="button"
          className="operator-palette__toggle"
          aria-label={collapsed ? "Expand operator palette" : "Collapse operator palette"}
          aria-expanded={!collapsed}
          onClick={() => setCollapseOverride(!collapsed)}
        >
          <ChevronsRight
            className="operator-palette__toggle-icon operator-palette__toggle-icon--expand"
            aria-hidden="true"
          />
          <ChevronsLeft
            className="operator-palette__toggle-icon operator-palette__toggle-icon--collapse"
            aria-hidden="true"
          />
        </button>
      </div>

      <div className="operator-palette__body">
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
                title={readOnly ? entry.label : `Add ${entry.label}`}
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
                <span className="operator-palette__label">{entry.label}</span>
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
