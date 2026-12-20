export type FailureAlertsState = {
  alert_on_failure: boolean;
  email_enabled: boolean;
  email_to: string[];
  email_cc: string[];
  email_bcc: string[];
  smtp_connection_id: number | null;
  webhook_enabled: boolean;
  webhook_path: string;
  http_connection_id: number | null;
  sla_seconds: number | null;
};

export type FailureAlertsForm = {
  alertOnFailure: boolean;
  emailEnabled: boolean;
  emailTo: string;
  emailCc: string;
  emailBcc: string;
  smtpConnectionId: string;
  webhookEnabled: boolean;
  webhookPath: string;
  httpConnectionId: string;
  slaSeconds: string;
};

export type FailureAlertsPayload = {
  alert_on_failure: boolean;
  email_enabled: boolean;
  email_to: string[];
  email_cc: string[];
  email_bcc: string[];
  smtp_connection_id: number | null;
  webhook_enabled: boolean;
  webhook_path: string;
  http_connection_id: number | null;
  sla_seconds: number | null;
};

export const SLA_MIN_SECONDS = 60;
export const SLA_MAX_SECONDS = 604800;

export type ChannelTestResult = {
  ok: boolean;
  error: string | null;
  enabled?: boolean;
};

export type FailureAlertTestResult = {
  email: ChannelTestResult;
  webhook: ChannelTestResult;
};

export const EMPTY_FAILURE_ALERTS: FailureAlertsState = {
  alert_on_failure: false,
  email_enabled: false,
  email_to: [],
  email_cc: [],
  email_bcc: [],
  smtp_connection_id: null,
  webhook_enabled: false,
  webhook_path: "",
  http_connection_id: null,
  sla_seconds: null,
};

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function optionalId(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function optionalSlaSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

export function readFailureAlerts(body: unknown): FailureAlertsState | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  return {
    alert_on_failure: record.alert_on_failure === true,
    email_enabled: record.email_enabled === true,
    email_to: stringList(record.email_to),
    email_cc: stringList(record.email_cc),
    email_bcc: stringList(record.email_bcc),
    smtp_connection_id: optionalId(
      record.smtp_connection_id ?? record.alert_smtp_connection_id,
    ),
    webhook_enabled: record.webhook_enabled === true,
    webhook_path: typeof record.webhook_path === "string" ? record.webhook_path : "",
    http_connection_id: optionalId(
      record.http_connection_id ?? record.alert_http_connection_id,
    ),
    sla_seconds: optionalSlaSeconds(record.sla_seconds),
  };
}

export function readFailureAlertTestResult(body: unknown): FailureAlertTestResult | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const email = readChannelResult(record.email);
  const webhook = readChannelResult(record.webhook);
  if (!email || !webhook) return null;
  return { email, webhook };
}

function readChannelResult(value: unknown): ChannelTestResult | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.ok !== "boolean") return null;
  return {
    ok: record.ok,
    error: typeof record.error === "string" ? record.error : null,
    enabled: typeof record.enabled === "boolean" ? record.enabled : true,
  };
}

export function splitEmailInput(value: string): string[] {
  return value
    .split(/[,;\n]/)
    .map((token) => token.trim())
    .filter((token) => token !== "");
}

export function formFromFailureAlerts(state: FailureAlertsState): FailureAlertsForm {
  return {
    alertOnFailure: state.alert_on_failure,
    emailEnabled: state.email_enabled,
    emailTo: state.email_to.join(", "),
    emailCc: state.email_cc.join(", "),
    emailBcc: state.email_bcc.join(", "),
    smtpConnectionId:
      state.smtp_connection_id === null ? "" : String(state.smtp_connection_id),
    webhookEnabled: state.webhook_enabled,
    webhookPath: state.webhook_path,
    httpConnectionId:
      state.http_connection_id === null ? "" : String(state.http_connection_id),
    slaSeconds: state.sla_seconds === null ? "" : String(state.sla_seconds),
  };
}

export function parseSlaSeconds(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

export function slaSecondsError(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const seconds = parseSlaSeconds(trimmed);
  if (seconds === null) {
    return "Enter a whole number of seconds.";
  }
  if (seconds < SLA_MIN_SECONDS) {
    return "Enter at least 60 seconds (1 minute).";
  }
  if (seconds > SLA_MAX_SECONDS) {
    return "Enter at most 604800 seconds (7 days).";
  }
  return null;
}

export function formatSlaSeconds(seconds: number | null): string | null {
  if (seconds === null) return null;
  for (const [unitSeconds, label] of [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ] as const) {
    if (seconds > 0 && seconds % unitSeconds === 0) {
      const count = seconds / unitSeconds;
      return `${count} ${label}${count === 1 ? "" : "s"}`;
    }
  }
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

export function payloadFromFailureAlertsForm(form: FailureAlertsForm): FailureAlertsPayload {
  const smtp = Number.parseInt(form.smtpConnectionId, 10);
  const http = Number.parseInt(form.httpConnectionId, 10);
  return {
    alert_on_failure: form.alertOnFailure,
    email_enabled: form.emailEnabled,
    email_to: splitEmailInput(form.emailTo),
    email_cc: splitEmailInput(form.emailCc),
    email_bcc: splitEmailInput(form.emailBcc),
    smtp_connection_id:
      Number.isInteger(smtp) && smtp > 0 && String(smtp) === form.smtpConnectionId
        ? smtp
        : null,
    webhook_enabled: form.webhookEnabled,
    webhook_path: form.webhookPath.trim(),
    http_connection_id:
      Number.isInteger(http) && http > 0 && String(http) === form.httpConnectionId
        ? http
        : null,
    sla_seconds: parseSlaSeconds(form.slaSeconds),
  };
}

const MAILBOX = /^[^@\s]+@[^@\s]+$/;

function parseMailboxToken(token: string): string | null {
  if (token.includes("<") || token.includes(">")) {
    const match = /^[^<>]*<([^<>]+)>$/.exec(token);
    if (!match) return null;
    return match[1].trim();
  }
  return token;
}

export function emailListError(value: string, options?: { required?: boolean }): string | null {
  const tokens = splitEmailInput(value);
  if (options?.required && tokens.length === 0) {
    return "Enter at least one email address.";
  }
  for (const token of tokens) {
    const mailbox = parseMailboxToken(token);
    if (mailbox === null || !MAILBOX.test(mailbox)) {
      return "Enter valid email addresses separated by commas.";
    }
  }
  return null;
}

export function webhookPathError(value: string): string | null {
  const path = value.trim();
  if (path === "") return null;
  if (/[\s\u0000-\u001f\u007f]/.test(path)) {
    return "Use a relative path without spaces or control characters.";
  }
  if (
    path.startsWith("//") ||
    path.includes("\\") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)
  ) {
    return "Use a relative path such as /webhooks/taskops.";
  }
  const pathPart = path.split(/[?#]/, 1)[0];
  if (pathPart === "") {
    return "Use a relative path such as /webhooks/taskops.";
  }
  return null;
}

export type FailureAlertsValidation = {
  emailTo: string | null;
  emailCc: string | null;
  emailBcc: string | null;
  smtpConnection: string | null;
  webhookPath: string | null;
  httpConnection: string | null;
  master: string | null;
  slaSeconds: string | null;
};

export function validateFailureAlertsForm(
  form: FailureAlertsForm,
): FailureAlertsValidation {
  const result: FailureAlertsValidation = {
    emailTo: null,
    emailCc: null,
    emailBcc: null,
    smtpConnection: null,
    webhookPath: null,
    httpConnection: null,
    master: null,
    slaSeconds: null,
  };
  result.slaSeconds = slaSecondsError(form.slaSeconds);
  const hasChannel = form.emailEnabled || form.webhookEnabled;
  if (form.alertOnFailure && !hasChannel) {
    result.master = "Enable email or webhook alerts.";
  }
  if (result.slaSeconds === null && form.slaSeconds.trim() !== "" && !hasChannel) {
    result.master =
      result.master ??
      "Enable email or webhook alerts to use an SLA warning threshold.";
  }
  if (form.alertOnFailure || form.emailEnabled) {
    result.emailTo = emailListError(form.emailTo, { required: form.emailEnabled });
    result.emailCc = emailListError(form.emailCc);
    result.emailBcc = emailListError(form.emailBcc);
    if (form.emailEnabled && form.smtpConnectionId === "") {
      result.smtpConnection = "Choose an SMTP connection.";
    }
  }
  if (form.alertOnFailure || form.webhookEnabled) {
    result.webhookPath = webhookPathError(form.webhookPath);
    if (form.webhookEnabled && form.httpConnectionId === "") {
      result.httpConnection = "Choose an HTTP connection.";
    }
  }
  return result;
}

export function hasValidationErrors(errors: FailureAlertsValidation): boolean {
  return Object.values(errors).some((item) => item !== null);
}

export function failureAlertsFormDirty(
  baseline: FailureAlertsForm | null,
  current: FailureAlertsForm,
): boolean {
  if (!baseline) return false;
  return (
    baseline.alertOnFailure !== current.alertOnFailure ||
    baseline.emailEnabled !== current.emailEnabled ||
    baseline.emailTo !== current.emailTo ||
    baseline.emailCc !== current.emailCc ||
    baseline.emailBcc !== current.emailBcc ||
    baseline.smtpConnectionId !== current.smtpConnectionId ||
    baseline.webhookEnabled !== current.webhookEnabled ||
    baseline.webhookPath !== current.webhookPath ||
    baseline.httpConnectionId !== current.httpConnectionId ||
    baseline.slaSeconds !== current.slaSeconds
  );
}

export function channelStatusLabel(
  result: ChannelTestResult,
  channel: "Email" | "Webhook",
): string {
  if (result.enabled === false) return `${channel}: Disabled`;
  if (result.ok) return `${channel}: Sent`;
  return `${channel}: Failed${result.error ? ` — ${result.error}` : ""}`;
}
