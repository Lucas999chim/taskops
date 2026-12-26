"use client";

import { Input, InputNumber, Select } from "@/components/ui/kit";
import { useEffect, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import {
  externalNodeOptions,
  externalTaskOptions,
  isNumericTaskId,
} from "@/lib/externalTaskSensor";
import {
  MAX_SENSOR_POKE_SECONDS,
  MAX_WAIT_SECONDS,
  type ExternalMatchMode,
  type ExternalSensorState,
  type OperatorConfig,
  type SqlSensorCondition,
  type WaitMode,
} from "@/lib/dagDefinition";
import {
  Block,
  Field,
  FieldGrid,
  Fields,
  InlineToggleField,
  ResourceSelect,
} from "@/components/operators/OperatorFieldPrimitives";
export { TriggerTaskFields } from "@/components/operators/TriggerTaskFields";

const SOFT_FAIL_HINT =
  'Mark this attempt cancelled instead of failed when the node timeout (in Advanced) is reached, so downstream nodes using "At least one succeeded (none failed)" can continue.';

export function WaitFields({
  config,
  patch,
  readOnly = false,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  readOnly?: boolean;
}) {
  const mode: WaitMode =
    config.mode === "relative_schedule" || config.mode === "target_time"
      ? config.mode
      : "duration";
  const summary =
    mode === "duration"
      ? `${config.seconds ?? "?"}s`
      : mode === "relative_schedule"
        ? `Schedule +${config.offset_seconds ?? 0}s`
        : config.target_time?.trim() || "Target time";
  return (
    <Block
      key="wait-config"
      title="Wait"
      summary={summary}
      fieldNames={["mode", "seconds", "offset_seconds", "target_time", "timezone", "soft_fail"]}
    >
      <Fields readOnly={readOnly}>
        {mode === "duration" ? (
          <FieldGrid>
            <Field
              label="Mode"
              fieldName="mode"
              hint="Duration counts from the node's first start. Schedule-relative counts from the run's scheduled time. Target time waits for one instant."
            >
              <Select<WaitMode>
                style={{ width: "100%" }}
                value={mode}
                aria-label="Wait mode"
                options={[
                  { value: "duration", label: "Duration" },
                  { value: "relative_schedule", label: "After scheduled" },
                  { value: "target_time", label: "Specific time" },
                ]}
                onChange={(value) => patch({ mode: value })}
              />
            </Field>
            <Field
              label="Wait (seconds)"
              fieldName="seconds"
              required
              hint="The first start begins the countdown; a reschedule wake never restarts it."
            >
              <InputNumber
                min={0}
                max={MAX_WAIT_SECONDS}
                style={{ width: "100%" }}
                value={config.seconds}
                onChange={(value) =>
                  patch({ seconds: typeof value === "number" ? value : undefined })
                }
              />
            </Field>
          </FieldGrid>
        ) : mode === "relative_schedule" ? (
          <FieldGrid>
            <Field
              label="Mode"
              fieldName="mode"
              hint="Duration counts from the node's first start. Schedule-relative counts from the run's scheduled time. Target time waits for one instant."
            >
              <Select<WaitMode>
                style={{ width: "100%" }}
                value={mode}
                aria-label="Wait mode"
                options={[
                  { value: "duration", label: "Duration" },
                  { value: "relative_schedule", label: "After scheduled" },
                  { value: "target_time", label: "Specific time" },
                ]}
                onChange={(value) => patch({ mode: value })}
              />
            </Field>
            <Field
              label="Offset (seconds)"
              fieldName="offset_seconds"
              required
              hint="Waits until the scheduled time plus this offset. A manual run uses its created time."
            >
              <InputNumber
                min={0}
                max={MAX_WAIT_SECONDS}
                style={{ width: "100%" }}
                value={config.offset_seconds}
                onChange={(value) =>
                  patch({ offset_seconds: typeof value === "number" ? value : undefined })
                }
              />
            </Field>
          </FieldGrid>
        ) : (
          <>
            <Field
              label="Mode"
              fieldName="mode"
              hint="Duration counts from the node's first start. Schedule-relative counts from the run's scheduled time. Target time waits for one instant."
            >
              <Select<WaitMode>
                style={{ width: "100%" }}
                value={mode}
                aria-label="Wait mode"
                options={[
                  { value: "duration", label: "Duration" },
                  { value: "relative_schedule", label: "After scheduled time" },
                  { value: "target_time", label: "Specific time" },
                ]}
                onChange={(value) => patch({ mode: value })}
              />
            </Field>
            <FieldGrid>
              <Field
                label="Target time"
                fieldName="target_time"
                required
                templateable
                hint="ISO-8601, for example 2026-12-11T09:30:00, or a template such as {{ var.release_at }}."
              >
                <Input
                  value={config.target_time ?? ""}
                  placeholder="2026-12-11T09:30:00"
                  onChange={(event) => patch({ target_time: event.target.value })}
                />
              </Field>
              <Field
                label="Time zone"
                fieldName="timezone"
                templateable
                hint="IANA zone used when the target time has no offset. Defaults to UTC."
              >
                <Input
                  value={config.timezone ?? ""}
                  placeholder="UTC"
                  onChange={(event) => patch({ timezone: event.target.value })}
                />
              </Field>
            </FieldGrid>
          </>
        )}
        <InlineToggleField
          label="Soft fail on timeout"
          fieldName="soft_fail"
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
          hint={SOFT_FAIL_HINT}
        />
      </Fields>
    </Block>
  );
}

export function SensorFields({
  config,
  patch,
  connections,
  readOnly = false,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
  readOnly?: boolean;
}) {
  const pokeInterval = config.poke_interval_seconds ?? 30;
  const requireStable = config.require_stable ?? true;
  const softFail = config.soft_fail === true;
  return (
    <>
      <Block
        key="sftp-sensor-paths"
        title="Connection & Paths"
        summary={config.match_pattern?.trim() || "No pattern"}
        fieldNames={["host", "remote_path", "match_pattern"]}
      >
        <Fields readOnly={readOnly}>
          <ResourceSelect
            label="Host"
            saved={config.host ?? ""}
            rows={connections.hosts}
            failed={connections.hostsFailed}
            loading={connections.hostsLoading}
            canManageConnections={connections.canManageConnections}
            onPick={(id) => patch({ host: id })}
            required
            fieldName="host"
          />
          <Field
            label="Remote path"
            fieldName="remote_path"
            required
            templateable
            hint="Directory on the remote server that the sensor polls for new files."
          >
            <Input
              value={config.remote_path ?? ""}
              onChange={(event) => patch({ remote_path: event.target.value })}
            />
          </Field>
          <Field
            label="Match pattern"
            fieldName="match_pattern"
            required
            templateable
            hint="The node waits until a matching file appears, for example orders-*.csv."
          >
            <Input
              value={config.match_pattern ?? ""}
              placeholder="orders-*.csv"
              onChange={(event) => patch({ match_pattern: event.target.value })}
            />
          </Field>
        </Fields>
      </Block>
      <Block
        key="sftp-sensor-polling"
        title="Polling Options"
        summary={`${pokeInterval}s${softFail ? " · soft fail" : ""}`}
        fieldNames={["poke_interval_seconds", "require_stable", "soft_fail"]}
      >
        <Fields readOnly={readOnly}>
          <Field
            label="Check every (seconds)"
            fieldName="poke_interval_seconds"
            hint="Each wake opens one short SFTP connection, checks once, then closes it. Minimum 5; default 30."
          >
            <InputNumber
              min={5}
              max={MAX_SENSOR_POKE_SECONDS}
              style={{ width: "100%" }}
              value={config.poke_interval_seconds ?? 30}
              onChange={(value) =>
                patch({
                  poke_interval_seconds:
                    typeof value === "number" ? value : undefined,
                })
              }
            />
          </Field>
          <InlineToggleField
            label="Require stable size"
            fieldName="require_stable"
            checked={requireStable}
            onChange={(checked) => patch({ require_stable: checked })}
            hint="Wait for two matching listings with the same file sizes, so a half-written file is not accepted."
          />
          <InlineToggleField
            label="Soft fail on timeout"
            fieldName="soft_fail"
            checked={softFail}
            onChange={(checked) => patch({ soft_fail: checked })}
            hint={SOFT_FAIL_HINT}
          />
        </Fields>
      </Block>
    </>
  );
}

export function SqlSensorFields({
  config,
  patch,
  connections,
  readOnly = false,
  editorNode,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
  readOnly?: boolean;
  editorNode?: ReactNode;
}) {
  const condition: SqlSensorCondition =
    config.success_condition === "row_exists" ? "row_exists" : "truthy";
  const pokeInterval = config.poke_interval_seconds ?? 30;
  const sourceMatch = connections.sources.find((item) => item.id === config.data_source);
  const querySummary = `${sourceMatch?.name ?? (config.data_source || "No source")} · ${
    condition === "row_exists" ? "Row exists" : "Truthy"
  }`;
  return (
    <>
      <Block
        key="sql-sensor-query"
        title="Connection & Query"
        summary={querySummary}
        fieldNames={["data_source", "success_condition", "sql"]}
      >
        <Fields readOnly={readOnly}>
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
              label="Success condition"
              fieldName="success_condition"
              hint="Truthy checks the first column of the first row. Row exists accepts any result with at least one row."
            >
              <Select<SqlSensorCondition>
                style={{ width: "100%" }}
                value={condition}
                options={[
                  { value: "truthy", label: "First col truthy" },
                  { value: "row_exists", label: "At least one row" },
                ]}
                onChange={(value) => patch({ success_condition: value })}
              />
            </Field>
          </FieldGrid>
        </Fields>
        {editorNode}
      </Block>
      <Block
        key="sql-sensor-polling"
        title="Polling Options"
        summary={`${pokeInterval}s${config.soft_fail ? " · soft fail" : ""}`}
        fieldNames={["poke_interval_seconds", "fail_on_empty", "soft_fail"]}
      >
        <Fields readOnly={readOnly}>
          <Field
            label="Check every (seconds)"
            fieldName="poke_interval_seconds"
            hint="Each wake opens one short database connection, runs the query once, then closes it. Minimum 5; default 30."
          >
            <InputNumber
              min={5}
              max={MAX_SENSOR_POKE_SECONDS}
              style={{ width: "100%" }}
              value={config.poke_interval_seconds ?? 30}
              onChange={(value) =>
                patch({
                  poke_interval_seconds:
                    typeof value === "number" ? value : undefined,
                })
              }
            />
          </Field>
          <InlineToggleField
            label="Fail on empty result"
            fieldName="fail_on_empty"
            checked={config.fail_on_empty === true}
            onChange={(checked) => patch({ fail_on_empty: checked })}
            hint="A zero-row result fails immediately instead of waking again. The same query would return the same empty result until the data changes."
          />
          <InlineToggleField
            label="Soft fail on timeout"
            fieldName="soft_fail"
            checked={config.soft_fail === true}
            onChange={(checked) => patch({ soft_fail: checked })}
            hint={SOFT_FAIL_HINT}
          />
        </Fields>
      </Block>
    </>
  );
}

type TaskChoice = { id: number; name: string };
type NodeChoice = { id: string; label: string };

const SENSOR_STATE_OPTIONS: { value: ExternalSensorState; label: string }[] = [
  { value: "queued", label: "Queued" },
  { value: "running", label: "Running" },
  { value: "rescheduled", label: "Rescheduled" },
  { value: "success", label: "Succeeded" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
];

export function PythonSensorFields({
  config,
  patch,
  readOnly = false,
  editorNode,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  readOnly?: boolean;
  editorNode?: ReactNode;
}) {
  const pokeInterval = config.poke_interval_seconds ?? 30;
  return (
    <Block
      key="python-sensor"
      title="Script & Polling"
      summary={`${pokeInterval}s${config.soft_fail ? " · soft fail" : ""}`}
      fieldNames={["code", "poke_interval_seconds", "soft_fail"]}
    >
      <Fields readOnly={readOnly}>
        <p className="inspector-note--muted">
          Define <code>poke(context)</code> or end with the value to test; truthy succeeds, falsy/
          <code>None</code> reschedules.
        </p>
        <Field
          label="Check every (seconds)"
          fieldName="poke_interval_seconds"
          hint="Each wake runs one isolated Python process, checks once, then releases its worker slot. Minimum 5; default 30."
        >
          <InputNumber
            min={5}
            max={MAX_SENSOR_POKE_SECONDS}
            style={{ width: "100%" }}
            value={config.poke_interval_seconds ?? 30}
            onChange={(value) =>
              patch({
                poke_interval_seconds:
                  typeof value === "number" ? value : undefined,
              })
            }
          />
        </Field>
        <InlineToggleField
          label="Soft fail on timeout"
          fieldName="soft_fail"
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
          hint={SOFT_FAIL_HINT}
        />
      </Fields>
      {editorNode}
    </Block>
  );
}

type NodeLookupStatus = "loading" | "ready" | "empty" | "failed";

type NodeLookupState = {
  target: string;
  items: NodeChoice[];
  status: NodeLookupStatus;
};

export function ExternalTaskSensorFields({
  config,
  patch,
  readOnly = false,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  readOnly?: boolean;
}) {
  const [tasks, setTasks] = useState<TaskChoice[]>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [tasksFailed, setTasksFailed] = useState(false);
  const [taskQuery, setTaskQuery] = useState("");
  const [nodeState, setNodeState] = useState<NodeLookupState>({
    target: "",
    items: [],
    status: "ready",
  });
  const mode: ExternalMatchMode =
    config.match_mode === "latest_within_window" || config.match_mode === "exact_run_id"
      ? config.match_mode
      : "aligned_schedule";
  const targetId = config.external_dag_id?.trim() ?? "";
  const targetIsNumeric = isNumericTaskId(targetId);

  useEffect(() => {
    let alive = true;
    apiFetch("/dags")
      .then(async (response) => {
        if (!response.ok) throw new Error("tasks");
        const rows = (await response.json()) as unknown;
        if (!Array.isArray(rows)) throw new Error("tasks");
        const next: TaskChoice[] = [];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const item = row as { id?: unknown; name?: unknown };
          if (typeof item.id === "number" && typeof item.name === "string") {
            next.push({ id: item.id, name: item.name });
          }
        }
        if (alive) {
          setTasks(next);
          setTasksLoaded(true);
        }
      })
      .catch(() => {
        if (alive) setTasksFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!targetIsNumeric) return;
    let alive = true;
    apiFetch(`/dags/${targetId}/versions`)
      .then(async (response) => {
        if (!response.ok) throw new Error("versions");
        const rows = (await response.json()) as unknown;
        if (!Array.isArray(rows) || rows.length === 0) {
          if (alive) setNodeState({ target: targetId, items: [], status: "empty" });
          return;
        }
        const newest = rows[0] as { definition?: unknown };
        const definition =
          newest && typeof newest === "object"
            ? (newest.definition as { nodes?: unknown } | undefined)
            : undefined;
        if (!definition || !Array.isArray(definition.nodes)) {
          if (alive) setNodeState({ target: targetId, items: [], status: "empty" });
          return;
        }
        const next: NodeChoice[] = [];
        for (const node of definition.nodes) {
          if (!node || typeof node !== "object") continue;
          const item = node as { id?: unknown; display_name?: unknown; operator?: unknown };
          if (typeof item.id !== "string" || item.id === "") continue;
          const label =
            typeof item.display_name === "string" && item.display_name.trim() !== ""
              ? item.display_name
              : item.id;
          next.push({
            id: item.id,
            label:
              typeof item.operator === "string" && item.operator !== ""
                ? `${label} (${item.operator})`
                : label,
          });
        }
        if (alive) {
          setNodeState({
            target: targetId,
            items: next,
            status: next.length > 0 ? "ready" : "empty",
          });
        }
      })
      .catch(() => {
        if (alive) setNodeState({ target: targetId, items: [], status: "failed" });
      });
    return () => {
      alive = false;
    };
  }, [targetId, targetIsNumeric]);

  const lookup: NodeLookupState =
    targetIsNumeric && nodeState.target === targetId
      ? nodeState
      : {
          target: targetId,
          items: [],
          status: targetIsNumeric ? "loading" : "ready",
        };
  const nodes = lookup.items;
  const nodesStatus = lookup.status;
  const nodeId = config.external_node_id ?? "";
  const trimmedNodeId = nodeId.trim();
  const allowed = config.allowed_states ?? ["success"];
  const failedStates = config.failed_states ?? ["failed", "cancelled"];
  const taskOptions = externalTaskOptions(tasks, targetId, taskQuery);
  const targetOutsideList =
    targetId !== "" &&
    tasksLoaded &&
    !tasks.some((task) => String(task.id) === targetId);
  const targetHint = tasksFailed
    ? "Tasks could not be loaded. Type a numeric task ID and press Enter to use it."
    : targetOutsideList
      ? `Task ${targetId} is not in the loaded list. Its numeric ID is used as entered.`
      : "Search known tasks, or type a numeric task ID and press Enter to use it.";
  const nodeHint =
    nodesStatus === "failed"
      ? "Target nodes could not be loaded. Enter the node id manually, or leave blank to wait for the whole run."
      : nodesStatus === "empty"
        ? "This task has no published version yet. Enter the node id manually, or leave blank to wait for the whole run."
        : "Blank waits for the whole run. A node id waits for that node's current attempt instead.";
  const nodeOptions = externalNodeOptions(nodes, trimmedNodeId);
  const nodeStale =
    targetIsNumeric &&
    nodesStatus === "ready" &&
    trimmedNodeId !== "" &&
    !nodes.some((node) => node.id === trimmedNodeId);
  const pokeInterval = config.poke_interval_seconds ?? 30;
  const targetSummary = targetId
    ? `Task ${targetId} · ${mode.replace(/_/g, " ")}`
    : "No target";

  return (
    <>
      <Block
        key="ext-sensor-target"
        title="Target & Matching"
        summary={targetSummary}
        fieldNames={[
          "external_dag_id",
          "match_mode",
          "offset_seconds",
          "tolerance_seconds",
          "window_seconds",
          "external_run_id",
          "external_node_id",
        ]}
      >
        <Fields readOnly={readOnly}>
          <Field label="Target task" fieldName="external_dag_id" required hint={targetHint}>
            <Select
              showSearch
              optionFilterProp="label"
              allowClear
              style={{ width: "100%" }}
              value={targetId || undefined}
              options={taskOptions}
              onSearchChange={setTaskQuery}
              onChange={(next) =>
                patch({
                  external_dag_id: typeof next === "string" ? next : "",
                })
              }
            />
          </Field>
          <Field
            label="Match mode"
            fieldName="match_mode"
            hint="Aligned matches a target run near this run's schedule. Window matches the newest run in a time range. Exact matches one run id."
          >
            <Select<ExternalMatchMode>
              style={{ width: "100%" }}
              value={mode}
              options={[
                { value: "aligned_schedule", label: "Aligned with this run's schedule" },
                { value: "latest_within_window", label: "Latest within a window" },
                { value: "exact_run_id", label: "Exact run id" },
              ]}
              onChange={(value) => patch({ match_mode: value })}
            />
          </Field>
          {mode === "aligned_schedule" ? (
            <FieldGrid>
              <Field
                label="Offset (s)"
                fieldName="offset_seconds"
                hint="Added to this run's scheduled time (or creation time for a manual run). Negative values look into the past."
              >
                <InputNumber
                  min={-MAX_WAIT_SECONDS}
                  max={MAX_WAIT_SECONDS}
                  style={{ width: "100%" }}
                  value={config.offset_seconds ?? 0}
                  onChange={(value) =>
                    patch({ offset_seconds: typeof value === "number" ? value : undefined })
                  }
                />
              </Field>
              <Field
                label="Tolerance (s)"
                fieldName="tolerance_seconds"
                hint="How far the target run's time may differ from that point. Default 300."
              >
                <InputNumber
                  min={0}
                  max={MAX_SENSOR_POKE_SECONDS}
                  style={{ width: "100%" }}
                  value={config.tolerance_seconds ?? 300}
                  onChange={(value) =>
                    patch({
                      tolerance_seconds:
                        typeof value === "number" ? value : undefined,
                    })
                  }
                />
              </Field>
            </FieldGrid>
          ) : null}
          {mode === "latest_within_window" ? (
            <Field
              label="Window (seconds)"
              fieldName="window_seconds"
              hint="The sensor accepts the newest formal run created within this many seconds. Range 60 to 31536000; default 86400."
            >
              <InputNumber
                min={60}
                max={MAX_WAIT_SECONDS}
                style={{ width: "100%" }}
                value={config.window_seconds ?? 86400}
                onChange={(value) =>
                  patch({ window_seconds: typeof value === "number" ? value : undefined })
                }
              />
            </Field>
          ) : null}
          {mode === "exact_run_id" ? (
            <Field
              label="Run id"
              fieldName="external_run_id"
              required
              templateable
              hint="A numeric run id or a template such as {{ xcom.upstream.run_id }}."
            >
              <Input
                value={config.external_run_id ?? ""}
                placeholder="{{ xcom.upstream.run_id }}"
                onChange={(event) => patch({ external_run_id: event.target.value })}
              />
            </Field>
          ) : null}
          <Field label="Node id (optional)" fieldName="external_node_id" hint={nodeHint}>
            {nodesStatus === "failed" || nodesStatus === "empty" ? (
              <Input
                data-testid="external-node-id-manual"
                value={nodeId}
                placeholder="Whole task run"
                onChange={(event) => patch({ external_node_id: event.target.value })}
              />
            ) : nodesStatus === "loading" ? (
              <Select
                showSearch
                allowClear
                disabled
                style={{ width: "100%" }}
                placeholder="Loading target nodes…"
                value={trimmedNodeId || undefined}
                options={externalNodeOptions([], "")}
                onChange={() => undefined}
              />
            ) : (
              <>
                <Select
                  showSearch
                  optionFilterProp="label"
                  allowClear
                  style={{ width: "100%" }}
                  value={trimmedNodeId}
                  placeholder="Whole task run"
                  options={nodeOptions}
                  onChange={(next) =>
                    patch({ external_node_id: typeof next === "string" ? next : "" })
                  }
                />
                {nodeStale ? (
                  <span className="inspector-hint" data-testid="external-node-stale-hint">
                    {`Node ${trimmedNodeId} is not in the target task's latest version. The saved id is kept.`}
                  </span>
                ) : null}
              </>
            )}
          </Field>
        </Fields>
      </Block>

      <Block
        key="ext-sensor-states"
        title="States & Polling"
        summary={`${pokeInterval}s${config.soft_fail ? " · soft fail" : ""}`}
        fieldNames={["allowed_states", "failed_states", "poke_interval_seconds", "soft_fail"]}
      >
        <Fields readOnly={readOnly}>
          <Field
            label="Success states"
            fieldName="allowed_states"
            required
            hint="The sensor succeeds when the target is in any of these states."
          >
            <Select<ExternalSensorState>
              mode="multiple"
              style={{ width: "100%" }}
              value={allowed}
              options={SENSOR_STATE_OPTIONS}
              onChange={(next) =>
                patch({
                  allowed_states: Array.isArray(next)
                    ? (next as ExternalSensorState[])
                    : allowed,
                })
              }
            />
          </Field>
          <Field
            label="Fail-fast states"
            fieldName="failed_states"
            required
            hint="A target in any of these states fails this attempt immediately."
          >
            <Select<ExternalSensorState>
              mode="multiple"
              style={{ width: "100%" }}
              value={failedStates}
              options={SENSOR_STATE_OPTIONS}
              onChange={(next) =>
                patch({
                  failed_states: Array.isArray(next)
                    ? (next as ExternalSensorState[])
                    : failedStates,
                })
              }
            />
          </Field>
          <Field
            label="Check every (seconds)"
            fieldName="poke_interval_seconds"
            hint="Each wake reads the TaskOps tables once. Minimum 5; default 30."
          >
            <InputNumber
              min={5}
              max={MAX_SENSOR_POKE_SECONDS}
              style={{ width: "100%" }}
              value={config.poke_interval_seconds ?? 30}
              onChange={(value) =>
                patch({
                  poke_interval_seconds:
                    typeof value === "number" ? value : undefined,
                })
              }
            />
          </Field>
          <InlineToggleField
            label="Soft fail on timeout"
            fieldName="soft_fail"
            checked={config.soft_fail === true}
            onChange={(checked) => patch({ soft_fail: checked })}
            hint={SOFT_FAIL_HINT}
          />
        </Fields>
      </Block>
    </>
  );
}
