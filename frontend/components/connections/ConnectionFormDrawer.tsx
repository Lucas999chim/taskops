"use client";

import { ConnectionExtraFields } from "@/components/ConnectionExtraFields";
import { Button, Drawer, Input, InputNumber, Select } from "@/components/ui/kit";
import {
  driverSelectOptions,
  jdbcHelp,
  jdbcPlaceholder,
} from "@/lib/sqlDrivers";
import type { ReactNode } from "react";
import { ProbeBadge } from "@/components/connections/ConnectionColumns";
import { sheetTitle, teamScopeHint } from "@/components/connections/connectionHelpers";
import type { SmtpSecurity, TeamOption } from "@/components/connections/connectionTypes";
import type { ConnectionsController } from "@/components/connections/useConnectionsController";

export function ConnectionFormDrawer({
  controller,
}: {
  controller: ConnectionsController;
}) {
  const {
    sheetKind,
    activeEditingId,
    activeSaving,
    activeProbe,
    seatDefault,
    sourceDraft,
    setSourceDraft,
    sourceEditingId,
    sourceExtraRevealNonce,
    hostDraft,
    setHostDraft,
    hostEditingId,
    hostExtraRevealNonce,
    httpDraft,
    setHttpDraft,
    httpEditingId,
    smtpDraft,
    setSmtpDraft,
    smtpEditingId,
    teams,
    teamsError,
    closeSheet,
    saveSheet,
    testActive,
  } = controller;
  return (
    <Drawer
      title={sheetTitle(sheetKind, activeEditingId !== null)}
      open={sheetKind !== null}
      onClose={closeSheet}
      width={720}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => void testActive()}
              loading={activeProbe.status === "testing"}
              disabled={activeSaving}
            >
              Test connection
            </Button>
            {activeProbe.status !== "idle" ? (
              <>
                <ProbeBadge probe={activeProbe} />
                {activeProbe.status === "error" && activeProbe.error ? (
                  <span
                    role="status"
                    data-testid="drawer-probe-error"
                    className="max-w-[260px] truncate text-xs text-destructive"
                    title={activeProbe.error}
                  >
                    {activeProbe.error}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="text-xs text-fg-muted">Not tested</span>
            )}
          </div>
          <div className="flex gap-2">
            <Button onClick={closeSheet} disabled={activeSaving}>
              Cancel
            </Button>
            <Button type="primary" loading={activeSaving} onClick={saveSheet}>
              {activeEditingId === null ? "Create" : "Save"}
            </Button>
          </div>
        </div>
      }
    >
      {sheetKind === "source" ? (
        <div className="flex flex-col gap-3">
          <Field label="Name">
            <Input
              autoFocus
              maxLength={255}
              value={sourceDraft.name}
              onChange={(event) => setSourceDraft((current) => ({ ...current, name: event.target.value }))}
            />
          </Field>
          <TeamScopeField
            value={sourceDraft.teamId}
            teams={teams}
            error={teamsError}
            onChange={(teamId) => setSourceDraft((current) => ({ ...current, teamId }))}
          />
          <Field label="Driver">
            <Select<string>
              style={{ width: "100%" }}
              value={sourceDraft.driver}
              options={driverSelectOptions(sourceDraft.driver)}
              onChange={(driver) => setSourceDraft((current) => ({ ...current, driver }))}
            />
            <FieldHint>MySQL, PostgreSQL, and Oracle can be opened. The JDBC URL must use that driver.</FieldHint>
          </Field>
          <Field label="JDBC URL">
            <Input
              maxLength={1024}
              placeholder={jdbcPlaceholder(sourceDraft.driver)}
              value={sourceDraft.jdbc_url}
              onChange={(event) => setSourceDraft((current) => ({ ...current, jdbc_url: event.target.value }))}
            />
            <FieldHint data-testid="jdbc-url-hint">
              {jdbcHelp(sourceDraft.driver)}
            </FieldHint>
          </Field>
          <Field label="Username">
            <Input
              maxLength={255}
              value={sourceDraft.username}
              onChange={(event) => setSourceDraft((current) => ({ ...current, username: event.target.value }))}
            />
          </Field>
          <Field label="Password">
            <Input.Password
              autoComplete="new-password"
              maxLength={1024}
              placeholder={
                sourceEditingId === null
                  ? "Optional. Not shown again after submit"
                  : "Leave blank to keep the stored password"
              }
              value={sourceDraft.password}
              onChange={(event) => setSourceDraft((current) => ({ ...current, password: event.target.value }))}
            />
          </Field>
          <SeatLimitField
            value={sourceDraft.maxConcurrency}
            platformDefault={seatDefault}
            onChange={(maxConcurrency) => setSourceDraft((current) => ({ ...current, maxConcurrency }))}
          />
          <ConnectionExtraFields
            kind="jdbc"
            driver={sourceDraft.driver}
            value={sourceDraft.extraText}
            revealNonce={sourceExtraRevealNonce}
            onChange={(extraText) => setSourceDraft((current) => ({ ...current, extraText }))}
          />
        </div>
      ) : null}
      {sheetKind === "host" ? (
        <div className="flex flex-col gap-3">
          <Field label="Name">
            <Input
              autoFocus
              maxLength={255}
              value={hostDraft.name}
              onChange={(event) => setHostDraft((current) => ({ ...current, name: event.target.value }))}
            />
          </Field>
          <TeamScopeField
            value={hostDraft.teamId}
            teams={teams}
            error={teamsError}
            onChange={(teamId) => setHostDraft((current) => ({ ...current, teamId }))}
          />
          <Field label="Host">
            <Input
              maxLength={255}
              placeholder="Hostname or IP"
              value={hostDraft.hostname}
              onChange={(event) => setHostDraft((current) => ({ ...current, hostname: event.target.value }))}
            />
          </Field>
          <Field label="Port">
            <InputNumber
              min={1}
              max={65535}
              precision={0}
              style={{ width: "100%" }}
              value={hostDraft.port}
              onChange={(value) =>
                setHostDraft((current) => ({ ...current, port: typeof value === "number" ? value : null }))
              }
            />
          </Field>
          <Field label="Username">
            <Input
              maxLength={255}
              value={hostDraft.username}
              onChange={(event) => setHostDraft((current) => ({ ...current, username: event.target.value }))}
            />
          </Field>
          <Field label="Password">
            <Input.Password
              autoComplete="new-password"
              maxLength={8192}
              placeholder={
                hostEditingId === null
                  ? "Optional. Not shown again after submit"
                  : "Leave blank to keep the stored password"
              }
              value={hostDraft.password}
              onChange={(event) => setHostDraft((current) => ({ ...current, password: event.target.value }))}
            />
          </Field>
          <Field label="Private key">
            <Input.TextArea
              autoComplete="off"
              spellCheck={false}
              maxLength={65536}
              autoSize={{ minRows: 4, maxRows: 8 }}
              placeholder={
                hostEditingId === null
                  ? "Optional. Not shown again after submit"
                  : "Leave blank to keep the stored private key"
              }
              value={hostDraft.private_key}
              onChange={(event) => setHostDraft((current) => ({ ...current, private_key: event.target.value }))}
            />
          </Field>
          <SeatLimitField
            value={hostDraft.maxConcurrency}
            platformDefault={seatDefault}
            onChange={(maxConcurrency) => setHostDraft((current) => ({ ...current, maxConcurrency }))}
          />
          <ConnectionExtraFields
            kind="ssh"
            value={hostDraft.extraText}
            revealNonce={hostExtraRevealNonce}
            onChange={(extraText) => setHostDraft((current) => ({ ...current, extraText }))}
          />
        </div>
      ) : null}
      {sheetKind === "http" ? (
        <div className="flex flex-col gap-3">
          <Field label="Name">
            <Input
              autoFocus
              maxLength={255}
              value={httpDraft.name}
              onChange={(event) => setHttpDraft((current) => ({ ...current, name: event.target.value }))}
            />
          </Field>
          <TeamScopeField
            value={httpDraft.teamId}
            teams={teams}
            error={teamsError}
            onChange={(teamId) => setHttpDraft((current) => ({ ...current, teamId }))}
          />
          <Field label="Base URL">
            <Input
              maxLength={1024}
              placeholder="https://example.test"
              value={httpDraft.base_url}
              onChange={(event) => setHttpDraft((current) => ({ ...current, base_url: event.target.value }))}
            />
          </Field>
          <Field label="Username">
            <Input
              maxLength={255}
              value={httpDraft.username}
              onChange={(event) => setHttpDraft((current) => ({ ...current, username: event.target.value }))}
            />
          </Field>
          <Field label="Password">
            <Input.Password
              autoComplete="new-password"
              maxLength={8192}
              placeholder={
                httpEditingId === null
                  ? "Optional. Not shown again after submit"
                  : "Leave blank to keep the stored password"
              }
              value={httpDraft.password}
              onChange={(event) => setHttpDraft((current) => ({ ...current, password: event.target.value }))}
            />
            <FieldHint>
              Username and password send Basic auth. Password alone sends Bearer. Leave both empty for a
              presigned URL.
            </FieldHint>
          </Field>
          <SeatLimitField
            value={httpDraft.maxConcurrency}
            platformDefault={seatDefault}
            onChange={(maxConcurrency) => setHttpDraft((current) => ({ ...current, maxConcurrency }))}
          />
        </div>
      ) : null}
      {sheetKind === "smtp" ? (
        <div className="flex flex-col gap-3">
          <Field label="Name">
            <Input
              autoFocus
              maxLength={255}
              value={smtpDraft.name}
              onChange={(event) => setSmtpDraft((current) => ({ ...current, name: event.target.value }))}
            />
          </Field>
          <TeamScopeField
            value={smtpDraft.teamId}
            teams={teams}
            error={teamsError}
            onChange={(teamId) => setSmtpDraft((current) => ({ ...current, teamId }))}
          />
          <Field label="Host">
            <Input
              maxLength={255}
              placeholder="smtp.example.com"
              value={smtpDraft.host}
              onChange={(event) => setSmtpDraft((current) => ({ ...current, host: event.target.value }))}
            />
          </Field>
          <Field label="Port">
            <InputNumber
              min={1}
              max={65535}
              precision={0}
              style={{ width: "100%" }}
              value={smtpDraft.port}
              onChange={(value) =>
                setSmtpDraft((current) => ({ ...current, port: typeof value === "number" ? value : null }))
              }
            />
          </Field>
          <Field label="Security">
            <Select<SmtpSecurity>
              style={{ width: "100%" }}
              value={smtpDraft.security}
              options={[
                { value: "starttls", label: "STARTTLS" },
                { value: "ssl", label: "SSL/TLS" },
                { value: "none", label: "None" },
              ]}
              onChange={(security) => setSmtpDraft((current) => ({ ...current, security }))}
            />
          </Field>
          <Field label="Username">
            <Input
              maxLength={255}
              value={smtpDraft.username}
              onChange={(event) => setSmtpDraft((current) => ({ ...current, username: event.target.value }))}
            />
          </Field>
          <Field label="Password">
            <Input.Password
              autoComplete="new-password"
              maxLength={8192}
              placeholder={
                smtpEditingId === null
                  ? "Optional. Not shown again after submit"
                  : "Leave blank to keep the stored password"
              }
              value={smtpDraft.password}
              onChange={(event) => setSmtpDraft((current) => ({ ...current, password: event.target.value }))}
            />
          </Field>
          <Field label="From">
            <Input
              maxLength={320}
              placeholder="notices@example.com"
              value={smtpDraft.fromAddress}
              onChange={(event) => setSmtpDraft((current) => ({ ...current, fromAddress: event.target.value }))}
            />
          </Field>
          <SeatLimitField
            value={smtpDraft.maxConcurrency}
            platformDefault={seatDefault}
            onChange={(maxConcurrency) => setSmtpDraft((current) => ({ ...current, maxConcurrency }))}
          />
        </div>
      ) : null}
    </Drawer>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>{label}</span>
      {children}
    </label>
  );
}

export function FieldHint({
  children,
  "data-testid": dataTestId,
}: {
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <span
      data-testid={dataTestId}
      style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}
    >
      {children}
    </span>
  );
}

export function TeamScopeField({
  value,
  teams,
  error,
  onChange,
}: {
  value: number | null;
  teams: TeamOption[];
  error: string | null;
  onChange: (value: number | null) => void;
}) {
  const options = [
    { value: 0, label: "Global (all editors)" },
    ...teams.map((team) => ({ value: team.id, label: team.name })),
  ];
  if (value !== null && !teams.some((team) => team.id === value)) {
    options.push({ value, label: `Team #${value}` });
  }
  return (
    <Field label="Team scope">
      <Select<number>
        aria-label="Team scope"
        style={{ width: "100%" }}
        value={value ?? 0}
        options={options}
        onChange={(next) => onChange(typeof next === "number" && next > 0 ? next : null)}
      />
      <FieldHint>{teamScopeHint(value, error)}</FieldHint>
    </Field>
  );
}

export function SeatLimitField({
  value,
  platformDefault,
  onChange,
}: {
  value: number | null;
  platformDefault: number | null;
  onChange: (value: number | null) => void;
}) {
  return (
    <Field label="Max concurrency">
      <InputNumber<number>
        min={1}
        precision={0}
        style={{ width: "100%" }}
        placeholder={platformDefault !== null ? `Default ${platformDefault}` : "Default"}
        value={value}
        onChange={(next) => onChange(typeof next === "number" ? next : null)}
      />
      <FieldHint>
        Nodes that open this connection at the same time, across all runs. Leave blank for the platform
        default. Extra nodes wait for a free seat.
      </FieldHint>
    </Field>
  );
}
