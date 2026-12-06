"use client";

import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { useState } from "react";

import { OperatorGlyph } from "@/components/OperatorGlyph";
import { operatorLabel, type OperatorName } from "@/lib/dagDefinition";
import { OPERATOR_DRAG_MIME } from "@/lib/operatorDrag";
import { operatorAccent } from "@/lib/operatorVisuals";

type PaletteGroup = {
  title: string;
  operators: readonly OperatorName[];
};

const PALETTE_GROUPS: readonly PaletteGroup[] = [
  { title: "Compute", operators: ["bash", "python", "python_branch", "ssh"] },
  { title: "Data & Files", operators: ["sql_execute", "sql_export", "sftp", "sftp_sensor"] },
  { title: "Flow & Notify", operators: ["http", "branch", "timedelta", "send_email"] },
];

export function OperatorPalette({
  readOnly,
  nodeCount,
  onAdd,
}: {
  readOnly: boolean;
  nodeCount: number;
  onAdd: (operator: OperatorName) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <section
      aria-label="Operator palette"
      data-testid="operator-palette"
      className={`operator-palette${collapsed ? " is-collapsed" : ""}`}
    >
      <div className="operator-palette__header">
        <span className="operator-palette__title">Operators</span>
        <button
          type="button"
          className="operator-palette__toggle"
          aria-label={collapsed ? "Expand operator palette" : "Collapse operator palette"}
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? (
            <ChevronsRight aria-hidden="true" />
          ) : (
            <ChevronsLeft aria-hidden="true" />
          )}
        </button>
      </div>

      <div className="operator-palette__body">
        {PALETTE_GROUPS.map((group) => (
          <div key={group.title} className="operator-palette__group">
            <p className="operator-palette__group-title">{group.title}</p>
            {group.operators.map((operator) => {
              const label = operatorLabel(operator);
              return (
                <button
                  key={operator}
                  type="button"
                  className="operator-palette__item"
                  aria-label={label}
                  title={readOnly ? label : `Add ${label}`}
                  disabled={readOnly}
                  draggable={!readOnly}
                  onDragStart={(event) => {
                    if (readOnly) {
                      event.preventDefault();
                      return;
                    }
                    event.dataTransfer.setData(OPERATOR_DRAG_MIME, operator);
                    event.dataTransfer.setData("text/plain", operator);
                    event.dataTransfer.effectAllowed = "copy";
                  }}
                  onClick={() => onAdd(operator)}
                >
                  <span
                    className="operator-palette__icon"
                    style={{ ["--operator-accent" as string]: operatorAccent(operator) }}
                    aria-hidden="true"
                  >
                    <OperatorGlyph operator={operator} />
                  </span>
                  <span className="operator-palette__label">{label}</span>
                  <span
                    className="operator-palette__dot"
                    style={{ background: operatorAccent(operator) }}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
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
