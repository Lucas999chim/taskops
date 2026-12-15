"use client";

import type { ReactNode } from "react";

import { Button, Input, InputNumber, Select, Switch } from "@/components/ui/kit";
import { copyText } from "@/lib/clipboard";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import { connectionEmptyHint, connectionFailedHint } from "@/lib/editorAccess";
import {
  configValue,
  connectionRowsForKind,
  type OperatorCatalogEntry,
  type OperatorParam,
} from "@/lib/operatorCatalog";
import { MAX_SENSOR_POKE_SECONDS, type OperatorConfig } from "@/lib/dagDefinition";

/**
 * Schema-driven inspector for a custom plugin operator. Built-ins keep their
 * bespoke form; this renderer only needs the manifest's parameter list.
 */
export function PluginConfigForm({
  entry,
  config,
  connections,
  readOnly,
  onChange,
  downstream = [],
}: {
  entry: OperatorCatalogEntry;
  config: OperatorConfig;
  connections: ConnectionLists;
  readOnly: boolean;
  onChange: (next: OperatorConfig) => void;
  downstream?: { id: string; label: string }[];
}) {
  function setValue(name: string, value: unknown) {
    onChange({ ...config, [name]: value });
  }

  const branchNote =
    entry.kind === "branch" ? <BranchPluginNote downstream={downstream} /> : null;
  const sensorNote = entry.kind === "sensor" ? <SensorPluginNote /> : null;

  if (entry.params.length === 0) {
    return (
      <>
        {branchNote}
        {sensorNote}
        {entry.kind === "sensor" ? (
          <SensorPluginFields config={config} readOnly={readOnly} onChange={onChange} />
        ) : null}
        <p className="inspector-note">
          This plugin declares no parameters. It will run with an empty config.
        </p>
      </>
    );
  }

  return (
    <>
      {branchNote}
      {sensorNote}
      {entry.params.map((param) => (
        <Field
          key={param.name}
          label={param.label}
          required={param.required}
          hint={param.description || undefined}
          templateable={param.templateable}
        >
          {renderControl({
            param,
            value: configValue(config, param),
            connections,
            readOnly,
            onChange: (value) => setValue(param.name, value),
          })}
        </Field>
      ))}
      {entry.kind === "sensor" ? (
        <SensorPluginFields config={config} readOnly={readOnly} onChange={onChange} />
      ) : null}
    </>
  );
}

function renderControl({
  param,
  value,
  connections,
  readOnly,
  onChange,
}: {
  param: OperatorParam;
  value: unknown;
  connections: ConnectionLists;
  readOnly: boolean;
  onChange: (value: unknown) => void;
}): ReactNode {
  switch (param.type) {
    case "string":
      return (
        <Input
          aria-label={param.label}
          aria-required={param.required || undefined}
          value={asString(value)}
          disabled={readOnly}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    case "text":
      return (
        <Input.TextArea
          aria-label={param.label}
          aria-required={param.required || undefined}
          value={asString(value)}
          disabled={readOnly}
          autoSize={{ minRows: 3, maxRows: 8 }}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    case "number":
      return (
        <InputNumber
          aria-label={param.label}
          aria-required={param.required || undefined}
          style={{ width: "100%" }}
          value={asNumber(value)}
          disabled={readOnly}
          onChange={(next) => onChange(typeof next === "number" && Number.isFinite(next) ? next : null)}
        />
      );
    case "boolean":
      return (
        <span className="inspector-switch-row">
          <span className="inspector-hint">Enabled</span>
          <Switch
            aria-label={param.label}
            aria-required={param.required || undefined}
            checked={value === true}
            disabled={readOnly}
            onChange={(checked) => onChange(checked)}
          />
        </span>
      );
    case "select":
      return (
        <Select<string | number>
          aria-label={param.label}
          aria-required={param.required || undefined}
          style={{ width: "100%" }}
          value={asSelectValue(value)}
          disabled={readOnly}
          allowClear={!param.required}
          options={selectOptions(param)}
          onChange={(next) => onChange(next ?? null)}
        />
      );
    case "connection":
      return (
        <ConnectionField
          param={param}
          value={asString(value)}
          connections={connections}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
  }
}

function ConnectionField({
  param,
  value,
  connections,
  readOnly,
  onChange,
}: {
  param: OperatorParam;
  value: string;
  connections: ConnectionLists;
  readOnly: boolean;
  onChange: (value: unknown) => void;
}) {
  const kind = param.connectionKind;
  const source = connectionRowsForKind(connections, kind);
  if (!source) {
    // A connection param without a kind accepts any saved connection. The
    // backend resolves it against every connection table, so a plain reference
    // is the safest control.
    return (
      <Input
        value={value}
        disabled={readOnly}
        placeholder="Connection name or id"
        aria-label={param.label}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }
  const current = value.trim();
  const options = source.rows.map((row) => ({ value: row.id, label: row.name }));
  if (current && !options.some((option) => option.value === current)) {
    options.unshift({ value: current, label: current });
  }
  const failed = source.failed;
  const canManageConnections = connections.canManageConnections === true;
  const hint = failed
    ? connectionFailedHint(canManageConnections)
    : undefined;
  return (
    <>
      <Select<string>
        aria-label={param.label}
        aria-required={param.required || undefined}
        showSearch
        optionFilterProp="label"
        allowClear={!param.required}
        style={{ width: "100%" }}
        value={current || undefined}
        disabled={readOnly}
        options={options}
        onChange={(next) => onChange(typeof next === "string" ? next : "")}
      />
      {hint ? <span className="inspector-hint">{hint}</span> : null}
      {!failed && options.length === 0 ? (
        <span className="inspector-hint">{connectionEmptyHint(canManageConnections)}</span>
      ) : null}
    </>
  );
}

function selectOptions(param: OperatorParam): { value: string | number; label: string }[] {
  const options: { value: string | number; label: string }[] = [];
  for (const raw of param.options) {
    if (typeof raw === "string" || (typeof raw === "number" && Number.isFinite(raw))) {
      options.push({ value: raw, label: String(raw) });
    }
  }
  return options;
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asSelectValue(value: unknown): string | number | undefined {
  if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
    return value;
  }
  return undefined;
}

function SensorPluginNote() {
  return (
    <div className="inspector-note" data-testid="plugin-sensor-note">
      <p style={{ marginTop: 0, marginBottom: 0 }}>
        This is a sensor plugin. <code>poke(context)</code> runs once per wake; a truthy
        return succeeds, a falsy return releases the worker slot and checks again after
        the interval below. An exception follows the normal retry policy.
      </p>
    </div>
  );
}

function SensorPluginFields({
  config,
  readOnly,
  onChange,
}: {
  config: OperatorConfig;
  readOnly: boolean;
  onChange: (next: OperatorConfig) => void;
}) {
  return (
    <>
      <Field label="Check every (seconds)" required={false} templateable={false} hint="Minimum 5; default 30.">
        <InputNumber
          min={5}
          max={MAX_SENSOR_POKE_SECONDS}
          style={{ width: "100%" }}
          value={config.poke_interval_seconds ?? 30}
          disabled={readOnly}
          onChange={(value) =>
            onChange({
              ...config,
              poke_interval_seconds:
                typeof value === "number" ? value : undefined,
            })
          }
        />
      </Field>
      <Field
        label="Soft fail on timeout"
        required={false}
        templateable={false}
        hint="Mark the attempt cancelled instead of failed."
      >
        <span className="inspector-switch-row">
          <span className="inspector-hint">Enabled</span>
          <Switch
            checked={config.soft_fail === true}
            disabled={readOnly}
            onChange={(checked) => onChange({ ...config, soft_fail: checked })}
          />
        </span>
      </Field>
    </>
  );
}

function BranchPluginNote({
  downstream,
}: {
  downstream: { id: string; label: string }[];
}) {
  return (
    <div className="inspector-note" data-testid="plugin-branch-note">
      <p style={{ marginTop: 0 }}>
        This is a branch plugin. Its return value selects direct downstream nodes: one node id, a
        list of ids, or an empty list to skip them all. It connects like{" "}
        <code>python_branch</code>: one output handle, any number of downstream edges.
      </p>
      {downstream.length === 0 ? (
        <span className="inspector-hint">
          Connect this node to at least one downstream node first.
        </span>
      ) : (
        <>
          <p style={{ marginBottom: 4 }}>Direct downstream ids you can return:</p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {downstream.map((item) => (
              <Button key={item.id} size="small" onClick={() => void copyText(item.id)}>
                {item.id}
              </Button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function Field({
  label,
  required,
  hint,
  templateable,
  children,
}: {
  label: string;
  required: boolean;
  hint?: string;
  templateable: boolean;
  children: ReactNode;
}) {
  return (
    <label className="inspector-field">
      <span className="inspector-label">
        {label}
        {required ? (
          <span className="inspector-required" aria-label="required">
            {" "}
            *
          </span>
        ) : null}
      </span>
      {children}
      {hint ? <span className="inspector-hint">{hint}</span> : null}
      {templateable ? (
        <span className="inspector-hint">Supports {"{{ var }}"} templates.</span>
      ) : null}
    </label>
  );
}
