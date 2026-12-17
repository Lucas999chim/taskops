"use client";

import { Button, Input, Select } from "@/components/ui/kit";
import { HtmlMessageEditor } from "@/components/HtmlMessageEditor";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import type {
  BodySource,
  HeaderPair,
  HttpMethod,
  OperatorConfig,
  SftpDirection,
} from "@/lib/dagDefinition";
import {
  Field,
  ResourceSelect,
} from "@/components/operators/OperatorFieldPrimitives";

export function HttpFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  const headers = config.headers ?? [];
  const source: BodySource = config.body_source === "file" ? "file" : "text";
  return (
    <>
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
      <Field
        label="Method"
        fieldName="method"
        hint="HTTP verb sent to the connection's Base URL plus Path."
      >
        <Select<HttpMethod>
          style={{ width: "100%" }}
          value={config.method ?? "GET"}
          options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((method) => ({
            value: method as HttpMethod,
            label: method,
          }))}
          onChange={(value) => patch({ method: value })}
        />
      </Field>
      <Field
        label="Path"
        fieldName="path"
        hint="Appended to the connection's Base URL, for example /v1/orders."
      >
        <Input value={config.path ?? ""} onChange={(event) => patch({ path: event.target.value })} />
      </Field>
      <Field
        label="Headers"
        fieldName="headers"
        hint="Extra request headers. Values support {{...}} placeholders."
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {headers.map((header, index) => (
            <div key={index} style={{ display: "flex", gap: 8 }}>
              <Input
                value={header.name}
                placeholder="Name"
                onChange={(event) => patch({ headers: replaceHeader(headers, index, { name: event.target.value }) })}
              />
              <Input
                value={header.value}
                placeholder="Value"
                onChange={(event) => patch({ headers: replaceHeader(headers, index, { value: event.target.value }) })}
              />
              <Button onClick={() => patch({ headers: headers.filter((_, item) => item !== index) })}>Remove</Button>
            </div>
          ))}
          <Button onClick={() => patch({ headers: [...headers, { name: "", value: "" }] })}>Add header</Button>
        </div>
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
        <Field label="Body file" fieldName="body_file" required hint="File name inside the task run folder.">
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
          hint="Request body. Supports {{...}} placeholders from upstream output."
        >
          <Input.TextArea
            value={config.body ?? ""}
            autoSize={{ minRows: 3, maxRows: 8 }}
            onChange={(event) => patch({ body: event.target.value })}
          />
        </Field>
      )}
      <Field label="Expected status codes" fieldName="expected_status" hint="For example 2xx or 200,204.">
        <Input
          value={config.expected_status ?? "2xx"}
          placeholder="2xx"
          onChange={(event) => patch({ expected_status: event.target.value })}
        />
      </Field>
    </>
  );
}

export function EmailFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  return (
    <>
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
      <Field label="To" fieldName="to" required hint="Separate addresses with commas or new lines.">
        <Input.TextArea
          value={config.to ?? ""}
          autoSize={{ minRows: 2, maxRows: 6 }}
          onChange={(event) => patch({ to: event.target.value })}
        />
      </Field>
      <Field label="Cc" fieldName="cc" hint="Optional. Separate addresses with commas or new lines.">
        <Input.TextArea
          value={config.cc ?? ""}
          autoSize={{ minRows: 2, maxRows: 4 }}
          onChange={(event) => patch({ cc: event.target.value })}
        />
      </Field>
      <Field label="Bcc" fieldName="bcc" hint="Optional. Separate addresses with commas or new lines.">
        <Input.TextArea
          value={config.bcc ?? ""}
          autoSize={{ minRows: 2, maxRows: 4 }}
          onChange={(event) => patch({ bcc: event.target.value })}
        />
      </Field>
      <Field label="Subject" fieldName="subject" hint="Supports {{...}} placeholders.">
        <Input value={config.subject ?? ""} onChange={(event) => patch({ subject: event.target.value })} />
      </Field>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span className="inspector-label">Body</span>
        <HtmlMessageEditor value={config.body_html ?? ""} onChange={(body_html) => patch({ body_html })} />
        <span className="inspector-hint">
          HTML email body. Supports {"{{...}}"} placeholders from upstream output.
        </span>
      </div>
      <Field
        label="Attachments"
        fieldName="attachments"
        hint="One path per line, from the run working directory or an upstream output. This node does not upload local files."
      >
        <Input.TextArea
          value={config.attachments ?? ""}
          autoSize={{ minRows: 2, maxRows: 6 }}
          onChange={(event) => patch({ attachments: event.target.value })}
        />
      </Field>
    </>
  );
}

export function SftpFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  return (
    <>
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
          value={config.direction === "get" ? "get" : "put"}
          options={[
            { value: "put", label: "Upload (Local → Remote)" },
            { value: "get", label: "Download (Remote → Local)" },
          ]}
          onChange={(value) => patch({ direction: value })}
        />
      </Field>
      <Field label="Local path" fieldName="local_path" required hint="Relative to the run working directory.">
        <Input
          value={config.local_path ?? ""}
          onChange={(event) => patch({ local_path: event.target.value })}
        />
      </Field>
      <Field label="Remote path" fieldName="remote_path" required hint="Full path on the remote server.">
        <Input
          value={config.remote_path ?? ""}
          onChange={(event) => patch({ remote_path: event.target.value })}
        />
      </Field>
    </>
  );
}

export function replaceHeader(headers: HeaderPair[], index: number, partial: Partial<HeaderPair>): HeaderPair[] {
  return headers.map((header, item) => (item === index ? { ...header, ...partial } : header));
}
