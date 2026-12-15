"use client";

import {
  Checkbox,
  Input,
  InputNumber,
  Select,
  Switch,
  Typography,
} from "@/components/ui/kit";
import { useEffect, useId, useState } from "react";
import { apiFetch } from "@/lib/api";
import type { ConnectionLists } from "@/lib/connectionCatalog";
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
  Field,
  FieldError,
  ResourceSelect,
} from "@/components/operators/OperatorFieldPrimitives";

export function WaitFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  const mode: WaitMode =
    config.mode === "relative_schedule" || config.mode === "target_time"
      ? config.mode
      : "duration";
  return (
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
      {mode === "duration" ? (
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
      ) : null}
      {mode === "relative_schedule" ? (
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
      ) : null}
      {mode === "target_time" ? (
        <>
          <Field
            label="Target time"
            fieldName="target_time"
            required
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
            hint="IANA zone used when the target time has no offset. Defaults to UTC."
          >
            <Input
              value={config.timezone ?? ""}
              placeholder="UTC"
              onChange={(event) => patch({ timezone: event.target.value })}
            />
          </Field>
        </>
      ) : null}
      <Field
        label="Soft fail on timeout"
        fieldName="soft_fail"
        hint="Mark the attempt cancelled instead of failed when timeout_seconds is reached, so none_failed_min_one_success can continue."
      >
        <Switch
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
        />
      </Field>
    </>
  );
}

export function SensorFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  const pokeInterval = config.poke_interval_seconds ?? 30;
  const requireStable = config.require_stable ?? true;
  const softFail = config.soft_fail === true;
  return (
    <>
      <ResourceSelect
        label="Host"
        saved={config.host ?? ""}
        rows={connections.hosts}
        failed={connections.hostsFailed}
        canManageConnections={connections.canManageConnections}
        onPick={(id) => patch({ host: id })}
        required
        fieldName="host"
      />
      <Field
        label="Remote path"
        fieldName="remote_path"
        required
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
        hint="The node waits until a matching file appears, for example orders-*.csv."
      >
        <Input
          value={config.match_pattern ?? ""}
          placeholder="orders-*.csv"
          onChange={(event) => patch({ match_pattern: event.target.value })}
        />
      </Field>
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
      <Field
        label="Require stable size"
        fieldName="require_stable"
        hint="Wait for two matching listings with the same file sizes, so a half-written file is not accepted."
      >
        <Switch
          checked={requireStable}
          onChange={(checked) => patch({ require_stable: checked })}
        />
      </Field>
      <Field
        label="Soft fail on timeout"
        fieldName="soft_fail"
        hint="Mark the attempt cancelled instead of failed, so none_failed_min_one_success can continue."
      >
        <Switch
          checked={softFail}
          onChange={(checked) => patch({ soft_fail: checked })}
        />
      </Field>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {`Current check interval: ${pokeInterval}s`}
      </Typography.Text>
    </>
  );
}

export function SqlSensorFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  const condition: SqlSensorCondition =
    config.success_condition === "row_exists" ? "row_exists" : "truthy";
  return (
    <>
      <ResourceSelect
        label="Data source"
        saved={config.data_source ?? ""}
        rows={connections.sources}
        failed={connections.sourcesFailed}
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
            { value: "truthy", label: "First column is truthy" },
            { value: "row_exists", label: "At least one row" },
          ]}
          onChange={(value) => patch({ success_condition: value })}
        />
      </Field>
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
      <div className="inspector-checkbox-group" data-field="fail_on_empty">
        <div className="inspector-checkbox">
          <Checkbox
            checked={config.fail_on_empty === true}
            onChange={(event) => patch({ fail_on_empty: event.target.checked })}
          >
            Fail on empty result
          </Checkbox>
          <span className="inspector-hint">
            A zero-row result fails immediately instead of waking again. The same
            query would return the same empty result until the data changes.
          </span>
        </div>
        <FieldError fieldName="fail_on_empty" />
      </div>
      <Field
        label="Soft fail on timeout"
        fieldName="soft_fail"
        hint="Mark the attempt cancelled instead of failed, so none_failed_min_one_success can continue."
      >
        <Switch
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
        />
      </Field>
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
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  return (
    <>
      <div className="inspector-note">
        <p style={{ marginTop: 0 }}>
          Runs the snippet once per wake. A truthy result succeeds; a falsy result or{" "}
          <code>None</code> parks the node until the next check. Define{" "}
          <code>poke(context)</code>, or end the snippet with the value to test.
        </p>
      </div>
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
      <Field
        label="Soft fail on timeout"
        fieldName="soft_fail"
        hint="Mark the attempt cancelled instead of failed, so none_failed_min_one_success can continue."
      >
        <Switch
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
        />
      </Field>
    </>
  );
}

export function ExternalTaskSensorFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  const listId = useId();
  const [tasks, setTasks] = useState<TaskChoice[]>([]);
  const [tasksFailed, setTasksFailed] = useState(false);
  const [nodeState, setNodeState] = useState<{
    target: string;
    items: NodeChoice[];
    failed: boolean;
  }>({ target: "", items: [], failed: false });
  const mode: ExternalMatchMode =
    config.match_mode === "latest_within_window" || config.match_mode === "exact_run_id"
      ? config.match_mode
      : "aligned_schedule";
  const targetId = config.external_dag_id?.trim() ?? "";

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
        if (alive) setTasks(next);
      })
      .catch(() => {
        if (alive) setTasksFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!/^[1-9][0-9]*$/.test(targetId)) return;
    let alive = true;
    apiFetch(`/dags/${targetId}/versions`)
      .then(async (response) => {
        if (!response.ok) throw new Error("versions");
        const rows = (await response.json()) as unknown;
        if (!Array.isArray(rows) || rows.length === 0) {
          if (alive) setNodeState({ target: targetId, items: [], failed: false });
          return;
        }
        const newest = rows[0] as { definition?: unknown };
        const definition =
          newest && typeof newest === "object"
            ? (newest.definition as { nodes?: unknown } | undefined)
            : undefined;
        if (!definition || !Array.isArray(definition.nodes)) {
          if (alive) setNodeState({ target: targetId, items: [], failed: false });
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
        if (alive) setNodeState({ target: targetId, items: next, failed: false });
      })
      .catch(() => {
        if (alive) setNodeState({ target: targetId, items: [], failed: true });
      });
    return () => {
      alive = false;
    };
  }, [targetId]);

  const nodes = nodeState.target === targetId ? nodeState.items : [];
  const nodesFailed = nodeState.target === targetId ? nodeState.failed : false;

  const taskOptions = tasks.map((task) => ({
    value: String(task.id),
    label: `#${task.id} ${task.name}`,
  }));
  if (targetId && !taskOptions.some((option) => option.value === targetId)) {
    taskOptions.unshift({ value: targetId, label: `#${targetId}` });
  }
  const nodeId = config.external_node_id?.trim() ?? "";
  const allowed = config.allowed_states ?? ["success"];
  const failedStates = config.failed_states ?? ["failed", "cancelled"];
  return (
    <>
      <Field
        label="Target task"
        required
        hint={
          tasksFailed
            ? "Tasks could not be loaded. Enter the numeric task id in the field below."
            : "Only tasks you can read are listed."
        }
      >
        <Select
          showSearch
          optionFilterProp="label"
          allowClear
          style={{ width: "100%" }}
          value={targetId || undefined}
          options={taskOptions}
          onChange={(next) =>
            patch({
              external_dag_id: typeof next === "string" ? next : "",
            })
          }
        />
      </Field>
      <Field
        label="Or task id"
        fieldName="external_dag_id"
        required
        hint="A numeric id is accepted when the task is not in the list."
      >
        <Input
          value={config.external_dag_id ?? ""}
          placeholder="42"
          onChange={(event) => patch({ external_dag_id: event.target.value })}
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
        <>
          <Field
            label="Offset (seconds)"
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
            label="Tolerance (seconds)"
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
        </>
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
          hint="A numeric run id or a template such as {{ xcom.upstream.run_id }}."
        >
          <Input
            value={config.external_run_id ?? ""}
            placeholder="{{ xcom.upstream.run_id }}"
            onChange={(event) => patch({ external_run_id: event.target.value })}
          />
        </Field>
      ) : null}
      <Field
        label="Node id (optional)"
        fieldName="external_node_id"
        hint="Blank waits for the whole run. A node id waits for that node's current attempt instead."
      >
        <>
          <Input
            list={listId}
            value={config.external_node_id ?? ""}
            placeholder="extract"
            onChange={(event) => patch({ external_node_id: event.target.value })}
          />
          <datalist id={listId}>
            {nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.label}
              </option>
            ))}
          </datalist>
        </>
      </Field>
      {nodesFailed ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          Target nodes could not be loaded; type the node id directly.
        </Typography.Text>
      ) : nodeId && nodes.length > 0 && !nodes.some((node) => node.id === nodeId) ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {`Node ${nodeId} is not in the target task's latest version.`}
        </Typography.Text>
      ) : null}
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
      <Field
        label="Soft fail on timeout"
        fieldName="soft_fail"
        hint="Mark the attempt cancelled instead of failed when timeout_seconds is reached."
      >
        <Switch
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
        />
      </Field>
    </>
  );
}
