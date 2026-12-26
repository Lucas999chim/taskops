"use client";

import { Button, Input, InputNumber, Select } from "@/components/ui/kit";
import { HtmlMessageEditor } from "@/components/HtmlMessageEditor";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import {
  DEFAULT_HTTP_SENSOR_POKE_SECONDS,
  DEFAULT_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS,
  HTTP_SENSOR_CHECK_MODES,
  HTTP_SENSOR_METHODS,
  MAX_HTTP_SENSOR_PATTERN_LENGTH,
  MAX_HTTP_SENSOR_POKE_SECONDS,
  MAX_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS,
  MIN_HTTP_SENSOR_POKE_SECONDS,
  type BodySource,
  type HeaderPair,
  type HttpMethod,
  type HttpSensorCheckMode,
  type HttpSensorMethod,
  type OperatorConfig,
  type SftpDirection,
} from "@/lib/dagDefinition";
import {
  Block,
  Field,
  FieldGrid,
  Fields,
  InlineToggleField,
  ResourceSelect,
} from "@/components/operators/OperatorFieldPrimitives";

export function HttpFields({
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
  const headers = Array.isArray(config.headers) ? config.headers : [];
  const source: BodySource = config.body_source === "file" ? "file" : "text";
  const method: HttpMethod = config.method === "HEAD" ? "GET" : (config.method ?? "GET");
  const requestSummary = `${method} ${config.path?.trim() || ""}`.trim();

  return (
    <>
      <Block
        key="http-request"
        title="Request"
        summary={requestSummary}
        fieldNames={[
          "http_connection",
          "method",
          "path",
          "headers",
          "body_source",
          "body_file",
          "body",
        ]}
      >
        <Fields readOnly={readOnly}>
          <ResourceSelect
            label="HTTP connection"
            saved={config.http_connection ?? ""}
            rows={connections.http}
            failed={connections.httpFailed}
            loading={connections.httpLoading}
            canManageConnections={connections.canManageConnections}
            onPick={(id) => patch({ http_connection: id })}
            required
            fieldName="http_connection"
          />
          <FieldGrid variant="method">
            <Field
              label="Method"
              fieldName="method"
              hint="HTTP verb sent to the connection's Base URL plus Path."
            >
              <Select<HttpMethod>
                style={{ width: "100%" }}
                value={method}
                options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((item) => ({
                  value: item as HttpMethod,
                  label: item,
                }))}
                onChange={(value) => patch({ method: value })}
              />
            </Field>
            <Field
              label="Path"
              fieldName="path"
              templateable
              hint="Appended to the connection's Base URL, for example /v1/orders."
            >
              <Input
                value={config.path ?? ""}
                placeholder="/v1/orders"
                onChange={(event) => patch({ path: event.target.value })}
              />
            </Field>
          </FieldGrid>
          <Field
            label="Headers"
            fieldName="headers"
            templateable
            hint="Extra request headers. Values support {{...}} placeholders."
            headerActions={
              <Button
                size="small"
                className="h-6 px-2 text-[11px]"
                onClick={() => patch({ headers: [...headers, { name: "", value: "" }] })}
              >
                Add header
              </Button>
            }
          >
            {headers.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {headers.map((header, index) => (
                  <div key={index} style={{ display: "flex", gap: 6 }}>
                    <Input
                      value={header.name}
                      placeholder="Name"
                      onChange={(event) =>
                        patch({
                          headers: replaceHeader(headers, index, { name: event.target.value }),
                        })
                      }
                    />
                    <Input
                      value={header.value}
                      placeholder="Value"
                      onChange={(event) =>
                        patch({
                          headers: replaceHeader(headers, index, { value: event.target.value }),
                        })
                      }
                    />
                    <Button
                      size="small"
                      className="h-8 px-2"
                      onClick={() =>
                        patch({ headers: headers.filter((_, item) => item !== index) })
                      }
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <span className="inspector-note--muted">No custom headers</span>
            )}
          </Field>
          <Field
            label="Body source"
            fieldName="body_source"
            hint="Send inline text, or a file that already exists in the run folder."
          >
            <Select<BodySource>
              style={{ width: "100%" }}
              value={source}
              options={[
                { value: "text", label: "Inline text" },
                { value: "file", label: "Run file" },
              ]}
              onChange={(value) => patch({ body_source: value })}
            />
          </Field>
          {source === "file" ? (
            <Field
              label="Body file"
              fieldName="body_file"
              required
              templateable
              hint="File name inside the task run folder."
            >
              <Input
                value={config.body_file ?? ""}
                placeholder="payload.json"
                onChange={(event) => patch({ body_file: event.target.value })}
              />
            </Field>
          ) : (
            <Field
              label="Body"
              fieldName="body"
              templateable
              hint="Request body. Supports {{...}} placeholders from upstream output."
            >
              <Input.TextArea
                value={config.body ?? ""}
                autoSize={{ minRows: 2, maxRows: 6 }}
                onChange={(event) => patch({ body: event.target.value })}
              />
            </Field>
          )}
        </Fields>
      </Block>
      <Block
        key="http-response"
        title="Response"
        summary={
          [
            config.expected_status?.trim() || "2xx",
            config.allow_download === false ? "Hidden" : null,
          ]
            .filter(Boolean)
            .join(" · ")
        }
        fieldNames={["expected_status", "allow_download"]}
      >
        <Fields readOnly={readOnly}>
          <Field
            label="Expected status codes"
            fieldName="expected_status"
            hint="For example 2xx or 200,204."
          >
            <Input
              value={config.expected_status ?? "2xx"}
              placeholder="2xx"
              onChange={(event) => patch({ expected_status: event.target.value })}
            />
          </Field>
          <InlineToggleField
            label="Allow download"
            fieldName="allow_download"
            checked={config.allow_download !== false}
            onChange={(checked) => patch({ allow_download: checked })}
            hint="When off, downstream nodes can still read this file, but it is hidden from Run Artifacts and downloads."
          />
        </Fields>
      </Block>
    </>
  );
}

const HTTP_SENSOR_MODE_LABELS: Record<HttpSensorCheckMode, string> = {
  status_only: "Status only",
  json_path_equals: "JSON path equals",
  regex: "Regex on body",
};

export function HttpSensorFields({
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
  const method: HttpSensorMethod =
    config.method === "HEAD" || config.method === "POST" ? config.method : "GET";
  const mode: HttpSensorCheckMode =
    config.response_check_mode === "json_path_equals" ||
    config.response_check_mode === "regex"
      ? config.response_check_mode
      : "status_only";
  const headersText =
    typeof config.headers === "string"
      ? config.headers
      : config.headers && !Array.isArray(config.headers)
        ? Object.keys(config.headers).length === 0
          ? ""
          : JSON.stringify(config.headers, null, 2)
        : config.headers
          ? JSON.stringify(config.headers, null, 2)
          : "";
  const expectedValueText =
    typeof config.expected_value === "string"
      ? config.expected_value
      : config.expected_value === undefined
        ? ""
        : JSON.stringify(config.expected_value);
  const poke = config.poke_interval_seconds ?? DEFAULT_HTTP_SENSOR_POKE_SECONDS;
  const requestSummary = `${method} ${config.path?.trim() || ""}`.trim();
  const responseSummary = `${
    mode === "status_only"
      ? config.expected_status?.trim() || "200"
      : HTTP_SENSOR_MODE_LABELS[mode]
  } · ${poke}s`;

  return (
    <>
      <Block
        key="http-sensor-request"
        title="Request"
        summary={requestSummary}
        fieldNames={["http_connection", "method", "path", "headers", "body"]}
      >
        <Fields readOnly={readOnly}>
          <ResourceSelect
            label="HTTP connection"
            saved={config.http_connection ?? ""}
            rows={connections.http}
            failed={connections.httpFailed}
            loading={connections.httpLoading}
            canManageConnections={connections.canManageConnections}
            onPick={(id) => patch({ http_connection: id })}
            required
            fieldName="http_connection"
          />
          <FieldGrid variant="method">
            <Field
              label="Method"
              fieldName="method"
              hint="HTTP verb sent to the connection's Base URL plus Path."
            >
              <Select<HttpSensorMethod>
                style={{ width: "100%" }}
                value={method}
                options={HTTP_SENSOR_METHODS.map((item) => ({ value: item, label: item }))}
                onChange={(value) => patch({ method: value })}
              />
            </Field>
            <Field
              label="Path"
              fieldName="path"
              required
              templateable
              hint="Appended to the connection's Base URL, for example /jobs/42. Supports {{...}} templates."
            >
              <Input
                value={config.path ?? ""}
                placeholder="/jobs/42"
                onChange={(event) => patch({ path: event.target.value })}
              />
            </Field>
          </FieldGrid>
          <Field
            label="Headers (JSON)"
            fieldName="headers"
            templateable
            hint='Optional JSON object, for example {"Accept": "application/json"}. Values support {{...}} templates.'
          >
            <Input.TextArea
              rows={2}
              spellCheck={false}
              value={headersText}
              placeholder={'{"Authorization": "Bearer {{ var.api_token }}"}'}
              onChange={(event) => patch({ headers: event.target.value })}
            />
          </Field>
          <Field
            label="Body"
            fieldName="body"
            templateable
            hint="Optional request body for POST. Text or JSON; supports {{...}} templates."
          >
            <Input.TextArea
              value={config.body ?? ""}
              autoSize={{ minRows: 2, maxRows: 6 }}
              onChange={(event) => patch({ body: event.target.value })}
            />
          </Field>
        </Fields>
      </Block>

      <Block
        key="http-sensor-response"
        title="Response & Polling"
        summary={responseSummary}
        fieldNames={[
          "expected_status",
          "response_check_mode",
          "json_path",
          "expected_value",
          "pattern",
          "poke_interval_seconds",
          "request_timeout_seconds",
        ]}
      >
        <Fields readOnly={readOnly}>
          <FieldGrid>
            <Field
              label="Expected status"
              fieldName="expected_status"
              hint="Default 200. Supports a single code or a comma-separated list such as 200,202."
            >
              <Input
                value={config.expected_status ?? "200"}
                placeholder="200"
                onChange={(event) => patch({ expected_status: event.target.value })}
              />
            </Field>
            <Field
              label="Response check"
              fieldName="response_check_mode"
              hint="Status code only succeeds on expected_status. The other modes also require a JSON field match or regex match in the body."
            >
              <Select<HttpSensorCheckMode>
                style={{ width: "100%" }}
                value={mode}
                options={HTTP_SENSOR_CHECK_MODES.map((item) => ({
                  value: item,
                  label: HTTP_SENSOR_MODE_LABELS[item],
                }))}
                onChange={(value) => patch({ response_check_mode: value })}
              />
            </Field>
          </FieldGrid>
          {mode === "json_path_equals" ? (
            <FieldGrid>
              <Field
                label="JSON path"
                fieldName="json_path"
                required
                hint="Dotted path to the field, for example data.status."
              >
                <Input
                  value={config.json_path ?? ""}
                  placeholder="data.status"
                  onChange={(event) => patch({ json_path: event.target.value })}
                />
              </Field>
              <Field
                label="Expected value"
                fieldName="expected_value"
                required
                templateable
                hint="Value to compare. Use JSON syntax for numbers, booleans, or objects; plain text matches a string. Supports {{...}} templates."
              >
                <Input
                  spellCheck={false}
                  value={expectedValueText}
                  placeholder="completed"
                  onChange={(event) => patch({ expected_value: event.target.value })}
                />
              </Field>
            </FieldGrid>
          ) : null}
          {mode === "regex" ? (
            <Field
              label="Pattern"
              fieldName="pattern"
              required
              hint={`Linear-time RE2 regular expression searched in the first 64 KiB of the body. Up to ${MAX_HTTP_SENSOR_PATTERN_LENGTH} characters; no lookahead, lookbehind, or backreferences.`}
            >
              <Input
                value={config.pattern ?? ""}
                placeholder="READY-\\d+"
                onChange={(event) => patch({ pattern: event.target.value })}
              />
            </Field>
          ) : null}
          <FieldGrid>
            <Field
              label="Check every (s)"
              fieldName="poke_interval_seconds"
              hint={`Each wake sends one HTTP request, then releases the worker slot. ${MIN_HTTP_SENSOR_POKE_SECONDS} to ${MAX_HTTP_SENSOR_POKE_SECONDS}; default ${DEFAULT_HTTP_SENSOR_POKE_SECONDS}.`}
            >
              <InputNumber
                min={MIN_HTTP_SENSOR_POKE_SECONDS}
                max={MAX_HTTP_SENSOR_POKE_SECONDS}
                precision={0}
                style={{ width: "100%" }}
                value={config.poke_interval_seconds ?? DEFAULT_HTTP_SENSOR_POKE_SECONDS}
                onChange={(value) =>
                  patch({
                    poke_interval_seconds:
                      typeof value === "number" ? value : undefined,
                  })
                }
              />
            </Field>
            <Field
              label="Req. timeout (s)"
              fieldName="request_timeout_seconds"
              hint={`Per-poke HTTP request timeout, up to ${MAX_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS}; default ${DEFAULT_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS}. A slow request counts as not matched yet.`}
            >
              <InputNumber
                min={1}
                max={MAX_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS}
                style={{ width: "100%" }}
                value={
                  config.request_timeout_seconds ??
                  DEFAULT_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS
                }
                onChange={(value) =>
                  patch({
                    request_timeout_seconds:
                      typeof value === "number" ? value : undefined,
                  })
                }
              />
            </Field>
          </FieldGrid>
        </Fields>
      </Block>
    </>
  );
}

export function EmailFields({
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
  const toSummary = config.to?.trim()
    ? config.to.split(/[\n,]/)[0]?.trim() || "Configured"
    : "No recipients";
  return (
    <>
      <Block
        key="email-recipients"
        title="Recipients"
        summary={toSummary}
        fieldNames={["smtp_connection", "to", "cc", "bcc"]}
      >
        <Fields readOnly={readOnly}>
          <ResourceSelect
            label="SMTP connection"
            saved={config.smtp_connection ?? ""}
            rows={connections.smtp}
            failed={connections.smtpFailed}
            loading={connections.smtpLoading}
            canManageConnections={connections.canManageConnections}
            onPick={(id) => patch({ smtp_connection: id })}
            required
            fieldName="smtp_connection"
          />
          <Field label="To" fieldName="to" required templateable hint="Separate addresses with commas or new lines.">
            <Input.TextArea
              value={config.to ?? ""}
              autoSize={{ minRows: 1, maxRows: 4 }}
              onChange={(event) => patch({ to: event.target.value })}
            />
          </Field>
          <FieldGrid>
            <Field label="Cc" fieldName="cc" templateable hint="Optional. Separate addresses with commas or new lines.">
              <Input.TextArea
                value={config.cc ?? ""}
                autoSize={{ minRows: 1, maxRows: 3 }}
                onChange={(event) => patch({ cc: event.target.value })}
              />
            </Field>
            <Field label="Bcc" fieldName="bcc" templateable hint="Optional. Separate addresses with commas or new lines.">
              <Input.TextArea
                value={config.bcc ?? ""}
                autoSize={{ minRows: 1, maxRows: 3 }}
                onChange={(event) => patch({ bcc: event.target.value })}
              />
            </Field>
          </FieldGrid>
        </Fields>
      </Block>
      <Block
        key="email-message"
        title="Message"
        summary={config.subject?.trim() || "No subject"}
        fieldNames={["subject", "body_html", "attachments"]}
      >
        <Fields readOnly={readOnly}>
          <Field label="Subject" fieldName="subject" templateable hint="Supports {{...}} placeholders.">
            <Input
              value={config.subject ?? ""}
              onChange={(event) => patch({ subject: event.target.value })}
            />
          </Field>
          <Field
            label="Body"
            fieldName="body_html"
            templateable
            hint="HTML email body. Supports {{...}} placeholders from upstream output."
          >
            <HtmlMessageEditor
              value={config.body_html ?? ""}
              onChange={(body_html) => patch({ body_html })}
            />
          </Field>
          <Field
            label="Attachments"
            fieldName="attachments"
            templateable
            hint="One path per line, from the run working directory or an upstream output. This node does not upload local files."
          >
            <Input.TextArea
              value={config.attachments ?? ""}
              autoSize={{ minRows: 1, maxRows: 4 }}
              onChange={(event) => patch({ attachments: event.target.value })}
            />
          </Field>
        </Fields>
      </Block>
    </>
  );
}

export function SftpFields({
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
  const direction: SftpDirection = config.direction === "get" ? "get" : "put";
  const hostMatch = connections.hosts.find((item) => item.id === config.host);
  const summary = `${direction === "get" ? "Download" : "Upload"}${
    hostMatch ? ` · ${hostMatch.name}` : config.host ? ` · ${config.host}` : ""
  }`;
  return (
    <Block
      key="sftp-connection"
      title="Connection & Paths"
      summary={summary}
      fieldNames={["host", "direction", "local_path", "remote_path", "allow_download"]}
    >
      <Fields readOnly={readOnly}>
        <FieldGrid>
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
            label="Direction"
            fieldName="direction"
            required
            hint="Upload sends a local file to the server. Download fetches a remote file into the run folder."
          >
            <Select<SftpDirection>
              style={{ width: "100%" }}
              value={direction}
              options={[
                { value: "put", label: "Upload" },
                { value: "get", label: "Download" },
              ]}
              onChange={(value) => patch({ direction: value })}
            />
          </Field>
        </FieldGrid>
        <Field
          label="Local path"
          fieldName="local_path"
          required
          templateable
          hint="Relative to the run working directory."
        >
          <Input
            value={config.local_path ?? ""}
            onChange={(event) => patch({ local_path: event.target.value })}
          />
        </Field>
        <Field
          label="Remote path"
          fieldName="remote_path"
          required
          templateable
          hint="Full path on the remote server."
        >
          <Input
            value={config.remote_path ?? ""}
            onChange={(event) => patch({ remote_path: event.target.value })}
          />
        </Field>
        {direction === "get" ? (
          <InlineToggleField
            label="Allow download"
            fieldName="allow_download"
            checked={config.allow_download !== false}
            onChange={(checked) => patch({ allow_download: checked })}
            hint="When off, downstream nodes can still read this file, but it is hidden from Run Artifacts and downloads."
          />
        ) : null}
      </Fields>
    </Block>
  );
}

export function replaceHeader(
  headers: HeaderPair[],
  index: number,
  partial: Partial<HeaderPair>,
): HeaderPair[] {
  return headers.map((header, item) => (item === index ? { ...header, ...partial } : header));
}
