"use client";

import { Input, Select } from "@/components/ui/kit";
import type { Edge } from "@xyflow/react";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import {
  SHORT_CIRCUIT_TEMPLATE_COMPARATORS,
  SHORT_CIRCUIT_XCOM_COMPARATORS,
  type OperatorConfig,
  type ShortCircuitMode,
  type ShortCircuitTemplateComparator,
  type ShortCircuitXcomComparator,
} from "@/lib/dagDefinition";
import { branchValueOptions, type OperatorFlowNode } from "@/lib/dagFlow";
import {
  Field,
  FieldGrid,
  ResourceSelect,
} from "@/components/operators/OperatorFieldPrimitives";

const MODE_OPTIONS: { value: ShortCircuitMode; label: string }[] = [
  { value: "xcom", label: "XCom value (inline)" },
  { value: "template", label: "Template value (inline)" },
  { value: "sql", label: "SQL query (read-only)" },
];

const XCOM_COMPARATOR_LABELS: Record<ShortCircuitXcomComparator, string> = {
  truthy: "Is truthy",
  equals: "Equals",
  not_equals: "Does not equal",
  gt: "Greater than",
  gte: "Greater than or equal",
  lt: "Less than",
  lte: "Less than or equal",
  contains: "Contains",
};

const TEMPLATE_COMPARATOR_LABELS: Record<ShortCircuitTemplateComparator, string> = {
  truthy: "Is truthy",
  equals: "Equals",
  not_equals: "Does not equal",
  non_empty: "Is not empty",
};

export function ShortCircuitFields({
  node,
  nodes,
  edges,
  config,
  patch,
  onModeChange,
  connections,
}: {
  node: OperatorFlowNode;
  nodes: readonly OperatorFlowNode[];
  edges: ReadonlyArray<Pick<Edge, "source" | "target">>;
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  onModeChange: (mode: ShortCircuitMode) => void;
  connections: ConnectionLists;
}) {
  const mode: ShortCircuitMode =
    config.mode === "template" || config.mode === "sql" ? config.mode : "xcom";
  const options = branchValueOptions(
    node,
    nodes,
    edges,
    config.upstream_node_id?.trim() ?? "",
  );
  const selectedId = config.upstream_node_id?.trim() ?? "";
  const selectedOption = options.find((option) => option.value === selectedId);
  const selectedUpstream = selectedOption?.upstream === true;
  const selectedNode = nodes.find((item) => item.id === selectedId) ?? null;
  const xcomComparator: ShortCircuitXcomComparator =
    config.comparator &&
    (SHORT_CIRCUIT_XCOM_COMPARATORS as readonly string[]).includes(config.comparator)
      ? (config.comparator as ShortCircuitXcomComparator)
      : "truthy";
  const templateComparator: ShortCircuitTemplateComparator =
    config.comparator &&
    (SHORT_CIRCUIT_TEMPLATE_COMPARATORS as readonly string[]).includes(config.comparator)
      ? (config.comparator as ShortCircuitTemplateComparator)
      : "truthy";

  return (
    <>
      <Field
        label="Condition mode"
        fieldName="mode"
        hint="XCom and Template run inline with no child process. SQL runs one read-only query as an executable node."
      >
        <Select<ShortCircuitMode>
          style={{ width: "100%" }}
          value={mode}
          options={MODE_OPTIONS}
          onChange={(value) => onModeChange(value)}
        />
      </Field>

      {mode === "xcom" ? (
        <>
          <Field
            label="Upstream node"
            fieldName="upstream_node_id"
            required
            hint="Pick a direct upstream node to read its shared XCom JSON. Upstream nodes are listed first."
          >
            <Select
              showSearch
              style={{ width: "100%" }}
              placeholder="Upstream node"
              value={selectedId || undefined}
              options={options}
              onChange={(value: string) => patch({ upstream_node_id: value })}
            />
            {selectedId && !selectedUpstream ? (
              <span className="inspector-callout" data-testid="short-circuit-not-upstream-hint">
                Connect this node upstream of the Short Circuit so its output is ready before the
                condition runs.
              </span>
            ) : null}
            {selectedId &&
            selectedNode &&
            selectedNode.data.operator !== "start" &&
            selectedNode.data.passOutput !== true ? (
              <span className="inspector-callout" data-testid="short-circuit-no-xcom-hint">
                This node does not share output yet. Turn on &apos;Share output (XCom)&apos; on that
                node so this condition can read its value.
              </span>
            ) : null}
          </Field>
          <FieldGrid>
            <Field
              label="XCom key"
              fieldName="key"
              required
              hint="Field to read from the upstream node's shared XCom JSON, such as rows or ok."
            >
              <Input
                value={config.key ?? ""}
                placeholder="rows"
                onChange={(event) => patch({ key: event.target.value })}
              />
            </Field>
            <Field
              label="Comparator"
              fieldName="comparator"
              hint="How the typed upstream value is tested. Missing keys, null values, and type mismatches fail the node."
            >
              <Select<ShortCircuitXcomComparator>
                style={{ width: "100%" }}
                value={xcomComparator}
                options={SHORT_CIRCUIT_XCOM_COMPARATORS.map((value) => ({
                  value,
                  label: XCOM_COMPARATOR_LABELS[value],
                }))}
                onChange={(value) => patch({ comparator: value })}
              />
            </Field>
          </FieldGrid>
          {xcomComparator !== "truthy" ? (
            <Field
              label="Compare value"
              fieldName="value"
              templateable
              hint={
                xcomComparator === "contains"
                  ? "Substring to find in the upstream string."
                  : "Matched to the upstream JSON type: true/false for booleans, a number for numbers, or exact text for strings."
              }
            >
              <Input
                value={config.value ?? ""}
                placeholder={xcomComparator === "contains" ? "substring" : "value"}
                onChange={(event) => patch({ value: event.target.value })}
              />
            </Field>
          ) : null}
        </>
      ) : null}

      {mode === "template" ? (
        <>
          <Field
            label="Value template"
            fieldName="template"
            required
            templateable
            hint="Rendered before comparison. Supports {{ var.* }}, {{ input.* }}, {{ xcom.* }}, and date macros such as {{ ds }}."
          >
            <Input
              value={config.template ?? ""}
              placeholder="{{ var.run_enabled }}"
              onChange={(event) => patch({ template: event.target.value })}
            />
          </Field>
          <FieldGrid>
            <Field
              label="Comparator"
              fieldName="comparator"
              hint="Template values are text. truthy treats empty, 0, false, no, off, null, and none as false."
            >
              <Select<ShortCircuitTemplateComparator>
                style={{ width: "100%" }}
                value={templateComparator}
                options={SHORT_CIRCUIT_TEMPLATE_COMPARATORS.map((value) => ({
                  value,
                  label: TEMPLATE_COMPARATOR_LABELS[value],
                }))}
                onChange={(value) => patch({ comparator: value })}
              />
            </Field>
            {templateComparator === "equals" || templateComparator === "not_equals" ? (
              <Field
                label="Compare value"
                fieldName="value"
                templateable
                hint="Exact text compared with the rendered template."
              >
                <Input
                  value={config.value ?? ""}
                  placeholder="true"
                  onChange={(event) => patch({ value: event.target.value })}
                />
              </Field>
            ) : null}
          </FieldGrid>
        </>
      ) : null}

      {mode === "sql" ? (
        <FieldGrid>
          <ResourceSelect
            label="Data source"
            saved={config.data_source ?? ""}
            rows={connections.sources}
            failed={connections.sourcesFailed}
            loading={connections.sourcesLoading}
            canManageConnections={connections.canManageConnections}
            onPick={(id) => patch({ data_source: id })}
            required
            fieldName="data_source"
          />
          <Field
            label="Check mode"
            fieldName="check_mode"
            hint="Truthy continues only when the first row exists and every value is truthy. Row exists continues on any returned row."
          >
            <Select<"truthy" | "row_exists">
              style={{ width: "100%" }}
              value={config.check_mode === "row_exists" ? "row_exists" : "truthy"}
              options={[
                { value: "truthy", label: "Truthy first row" },
                { value: "row_exists", label: "At least one row" },
              ]}
              onChange={(value) => patch({ check_mode: value })}
            />
          </Field>
        </FieldGrid>
      ) : null}

      <p className="inspector-note--muted" data-testid="short-circuit-condition-hint">
        True continues downstream; false succeeds and skips downstream nodes (except all_done).
      </p>
    </>
  );
}
