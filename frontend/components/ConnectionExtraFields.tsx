"use client";

import {
  applyExtraChange,
  hasCustomSsl,
  hasNonTextProxy,
  parseExtraText,
  readProxy,
  readSsl,
  readTimeout,
  withProxy,
  withSsl,
  withTimeout,
  type ConnectionExtraKind,
  type SslChoice,
} from "@/lib/connectionExtra";
import { classifySqlDriver, type SqlDriverId } from "@/lib/sqlDrivers";
import { Input, InputNumber, Select, Typography } from "antd";
import { useId, useState, type ReactNode } from "react";

const SSL_OPTIONS: { value: SslChoice; label: string }[] = [
  { value: "default", label: "Default" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];

export function ConnectionExtraFields({
  kind,
  driver,
  value,
  onChange,
  revealNonce = 0,
}: {
  kind: ConnectionExtraKind;
  driver?: string;
  value: string;
  onChange: (value: string) => void;
  revealNonce?: number;
}) {
  const errorId = useId();
  const parsed = parseForForm(value);
  const [showError, setShowError] = useState(false);
  const [seenNonce, setSeenNonce] = useState(revealNonce);
  if (revealNonce !== seenNonce) {
    setSeenNonce(revealNonce);
    if (parsed.error) setShowError(true);
  }
  const visibleError = showError ? parsed.error : null;
  const extra = parsed.extra;
  const disabled = extra === null;
  const hints = fieldHints(kind, driver);
  const hideSslProxy = kind === "jdbc" && classifySqlDriver(driver) === "sqlite";

  function commit(change: (current: Record<string, unknown>) => Record<string, unknown>) {
    const next = applyExtraChange(value, change);
    if (next !== null) onChange(next);
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12, lineHeight: "20px" }}>
        {hideSslProxy
          ? "Extra is optional JSON. It adds a connect timeout. SQLite does not use SSL or a proxy. It does not replace the fields above. Do not put a password here. This JSON is returned by the API."
          : "Extra is optional JSON, in the same role as an Airflow connection extra. It adds timeout, SSL, and proxy settings. It does not replace the fields above. Do not put a password or private key here. This JSON is returned by the API."}
      </Typography.Paragraph>
      <Field label="Connect timeout (seconds)">
        <InputNumber
          min={1}
          max={3600}
          precision={0}
          style={{ width: "100%" }}
          disabled={disabled}
          value={extra ? readTimeout(extra) : null}
          placeholder="Default"
          onChange={(next) => commit((current) => withTimeout(current, typeof next === "number" ? next : null))}
        />
        <Hint>{hints.timeout}</Hint>
      </Field>
      {hideSslProxy ? null : (
      <>
      <Field label={securityLabel(kind)}>
        <Select<SslChoice>
          style={{ width: "100%" }}
          disabled={disabled}
          value={extra ? (readSsl(extra) ?? undefined) : undefined}
          placeholder="Custom value in JSON"
          options={SSL_OPTIONS}
          onChange={(choice) => commit((current) => withSsl(current, choice))}
        />
        <Hint>{hints.ssl}</Hint>
        {extra && hasCustomSsl(extra) ? (
          <Hint>SSL in the JSON is not true or false. Choosing Default, On, or Off replaces that value.</Hint>
        ) : null}
      </Field>
      <Field label={kind === "jdbc" ? "Proxy" : "Proxy jump"}>
        <Input
          autoComplete="off"
          maxLength={255}
          disabled={disabled}
          placeholder={kind === "jdbc" ? "Optional, for example socks5://proxy.example:1080" : "bastion.example:22"}
          value={extra ? readProxy(kind, extra) : ""}
          onChange={(event) => commit((current) => withProxy(kind, current, event.target.value))}
        />
        <Hint>{hints.proxy}</Hint>
        {extra && hasNonTextProxy(extra) ? (
          <Hint>
            {kind === "jdbc"
              ? "Proxy in the JSON is not plain text. Typing here replaces it."
              : "A non-text proxy value is stored in the JSON. SSH uses it only when it is a host name and proxy jump is empty."}
          </Hint>
        ) : null}
      </Field>
      </>
      )}
      <Field label="Extra JSON">
        <Input.TextArea
          spellCheck={false}
          autoSize={{ minRows: 6, maxRows: 12 }}
          maxLength={20000}
          value={value}
          aria-invalid={Boolean(visibleError)}
          aria-describedby={visibleError ? errorId : undefined}
          style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" }}
          onChange={(event) => {
            setShowError(false);
            onChange(event.target.value);
          }}
          onBlur={(event) => {
            if (!parseExtraText(event.target.value).ok) setShowError(true);
          }}
        />
        <Hint>{hints.json}</Hint>
        {visibleError ? (
          <Typography.Paragraph id={errorId} type="danger" style={{ margin: 0, fontSize: 12, lineHeight: "20px" }}>
            {visibleError}
          </Typography.Paragraph>
        ) : null}
      </Field>
    </div>
  );
}

function parseForForm(value: string): { extra: Record<string, unknown> | null; error: string | null } {
  const parsed = parseExtraText(value);
  switch (parsed.ok) {
    case true:
      return { extra: parsed.value ?? {}, error: null };
    case false:
      return { extra: null, error: parsed.error };
    default: {
      const unexpected: never = parsed;
      return unexpected;
    }
  }
}

function fieldHints(
  kind: ConnectionExtraKind,
  driver: string | undefined,
): { timeout: string; ssl: string; proxy: string; json: string } {
  switch (kind) {
    case "jdbc":
      return jdbcHints(classifySqlDriver(driver));
    case "ssh":
      return {
        timeout:
          "Used as ssh ConnectTimeout. Empty means connection tests wait 5 seconds, and task runs use the OpenSSH default.",
        ssl: "Default and On both check the host key and accept a new key on first connect. Default does not store the setting. Off skips host key checking. SSH does not use TLS.",
        proxy:
          "Used as ssh ProxyJump. Example: bastion.example:22 or ops@bastion.example:2222. Empty means a direct connection.",
        json: "The whole object is stored. Task runs and connection tests read connect_timeout (or timeout), ssl, and proxy_jump. A text proxy is used as the jump host only when proxy_jump is absent. Other keys are kept and not applied.",
      };
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function jdbcHints(driver: SqlDriverId | "other"): { timeout: string; ssl: string; proxy: string; json: string } {
  switch (driver) {
    case "sqlite":
      return {
        timeout: "SQLite busy timeout in seconds. Empty means 30 seconds.",
        ssl: "Saved on the connection. SQLite does not use TLS, so this value is stored and not applied.",
        proxy: "Saved on the connection. SQLite does not use a proxy.",
        json: "The whole object is stored. SQLite reads connect_timeout, or timeout when connect_timeout is absent. SSL, proxy, proxy_jump, and every other key are kept and not applied.",
      };
    case "mysql":
      return {
        timeout: "Passed to MySQL as the connect timeout in seconds. Empty means 30 seconds.",
        ssl: "On requires TLS. Off disables TLS. Default leaves MySQL preferred mode, which can use TLS or plaintext.",
        proxy: "Saved on the connection. MySQL does not open this proxy.",
        json: "The whole object is stored. MySQL reads connect_timeout (or timeout) and a boolean ssl. Proxy, proxy_jump, and every other key are kept and not applied.",
      };
    case "postgresql":
      return {
        timeout:
          "Passed to PostgreSQL as connect_timeout in seconds. Empty means 30 seconds. Values below 2 seconds are raised to 2 by the driver.",
        ssl: "On sets sslmode to require. Off sets sslmode to disable. Default leaves the driver default.",
        proxy: "Saved on the connection. PostgreSQL does not open this proxy.",
        json: "The whole object is stored. PostgreSQL reads connect_timeout (or timeout) and a boolean ssl. Proxy, proxy_jump, and every other key are kept and not applied.",
      };
    case "oracle":
      return {
        timeout: "Passed to Oracle as the TCP connect timeout in seconds. Empty means 30 seconds.",
        ssl: "On passes a default TLS context. Off and Default use plain TCP. Wallet paths and other TLS files are stored and not applied.",
        proxy: "Saved on the connection. Oracle does not open this proxy.",
        json: "The whole object is stored. Oracle reads connect_timeout (or timeout) and a boolean ssl. Proxy, proxy_jump, and every other key are kept and not applied.",
      };
    case "other":
      return {
        timeout: "Stored until the driver is sqlite, MySQL, PostgreSQL, or Oracle.",
        ssl: "Stored until the driver is sqlite, MySQL, PostgreSQL, or Oracle.",
        proxy: "Saved on the connection. SQL drivers do not open this proxy.",
        json: "The whole object is stored. Choose sqlite, MySQL, PostgreSQL, or Oracle before timeout and SSL are applied.",
      };
    default: {
      const unexpected: never = driver;
      return unexpected;
    }
  }
}

function securityLabel(kind: ConnectionExtraKind): string {
  switch (kind) {
    case "ssh":
      return "Host key check";
    case "jdbc":
      return "SSL";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>{label}</span>
      {children}
    </label>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return (
    <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12, lineHeight: "20px" }}>
      {children}
    </Typography.Paragraph>
  );
}
