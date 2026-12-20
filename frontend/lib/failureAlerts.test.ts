import { describe, expect, it } from "vitest";

import {
  EMPTY_FAILURE_ALERTS,
  channelStatusLabel,
  emailListError,
  failureAlertsFormDirty,
  formatSlaSeconds,
  formFromFailureAlerts,
  hasValidationErrors,
  parseSlaSeconds,
  payloadFromFailureAlertsForm,
  readFailureAlertTestResult,
  readFailureAlerts,
  slaSecondsError,
  validateFailureAlertsForm,
  webhookPathError,
} from "./failureAlerts";

describe("failure alert form helpers", () => {
  it("reads the API shape and accepts aliases", () => {
    expect(readFailureAlerts(null)).toBeNull();
    expect(readFailureAlerts({})).toEqual(EMPTY_FAILURE_ALERTS);
    const parsed = readFailureAlerts({
      alert_on_failure: true,
      email_enabled: true,
      email_to: ["ops@example.com", 3],
      email_cc: "not-a-list",
      email_bcc: ["audit@example.com"],
      alert_smtp_connection_id: 7,
      webhook_enabled: true,
      webhook_path: "/hooks/taskops",
      http_connection_id: 9,
      sla_seconds: 300,
    });
    expect(parsed).toEqual({
      alert_on_failure: true,
      email_enabled: true,
      email_to: ["ops@example.com"],
      email_cc: [],
      email_bcc: ["audit@example.com"],
      smtp_connection_id: 7,
      webhook_enabled: true,
      webhook_path: "/hooks/taskops",
      http_connection_id: 9,
      sla_seconds: 300,
    });
    expect(readFailureAlerts({ sla_seconds: "300" })?.sla_seconds).toBeNull();
    expect(readFailureAlerts({ sla_seconds: 0 })?.sla_seconds).toBeNull();
  });

  it("converts between api state and comma-separated form fields", () => {
    const form = formFromFailureAlerts({
      alert_on_failure: true,
      email_enabled: true,
      email_to: ["ops@example.com", "dev@example.com"],
      email_cc: ["cc@example.com"],
      email_bcc: ["bcc@example.com"],
      smtp_connection_id: 3,
      webhook_enabled: true,
      webhook_path: "/hook",
      http_connection_id: 4,
      sla_seconds: 600,
    });
    expect(form.emailTo).toBe("ops@example.com, dev@example.com");
    expect(form.slaSeconds).toBe("600");
    expect(payloadFromFailureAlertsForm(form)).toEqual({
      alert_on_failure: true,
      email_enabled: true,
      email_to: ["ops@example.com", "dev@example.com"],
      email_cc: ["cc@example.com"],
      email_bcc: ["bcc@example.com"],
      smtp_connection_id: 3,
      webhook_enabled: true,
      webhook_path: "/hook",
      http_connection_id: 4,
      sla_seconds: 600,
    });
    expect(formFromFailureAlerts(EMPTY_FAILURE_ALERTS).slaSeconds).toBe("");
    expect(payloadFromFailureAlertsForm({ ...form, slaSeconds: " 120 " }).sla_seconds).toBe(120);
    expect(payloadFromFailureAlertsForm({ ...form, slaSeconds: "" }).sla_seconds).toBeNull();
    expect(formFromFailureAlerts(EMPTY_FAILURE_ALERTS).smtpConnectionId).toBe("");
    expect(
      payloadFromFailureAlertsForm({
        ...form,
        smtpConnectionId: "",
        httpConnectionId: "",
      }),
    ).toMatchObject({ smtp_connection_id: null, http_connection_id: null });
  });

  it("validates comma-separated addresses with display names", () => {
    expect(emailListError("Ops <ops@example.com>, dev@example.com", { required: true })).toBeNull();
    expect(emailListError("  ", { required: true })).toContain("at least one");
    expect(emailListError("ops@example.com, bad")).toContain("valid email");
    expect(emailListError("ops@example.com\r\nBcc: evil@example.com")).toContain("valid email");
    expect(emailListError("ops@example.com; cc@example.com\nbcc@example.com")).toBeNull();
  });

  it("rejects absolute or host-override webhook paths", () => {
    expect(webhookPathError("")).toBeNull();
    expect(webhookPathError("/webhooks/taskops?source=alert")).toBeNull();
    expect(webhookPathError("hooks/taskops")).toBeNull();
    expect(webhookPathError("https://evil.example/hook")).not.toBeNull();
    expect(webhookPathError("//evil.example/hook")).not.toBeNull();
    expect(webhookPathError("/hook bad")).not.toBeNull();
    expect(webhookPathError("/hook\r\nX: y")).not.toBeNull();
  });

  it("enforces master and channel requirements in the form", () => {
    const base = formFromFailureAlerts(EMPTY_FAILURE_ALERTS);
    expect(hasValidationErrors(validateFailureAlertsForm(base))).toBe(false);
    const masterOnly = { ...base, alertOnFailure: true };
    expect(validateFailureAlertsForm(masterOnly).master).toContain("Enable email or webhook");
    const emailMissing = {
      ...masterOnly,
      emailEnabled: true,
    };
    const errors = validateFailureAlertsForm(emailMissing);
    expect(errors.smtpConnection).toContain("SMTP");
    expect(errors.emailTo).toContain("at least one");
    const webhookMissing = {
      ...base,
      alertOnFailure: true,
      webhookEnabled: true,
    };
    expect(validateFailureAlertsForm(webhookMissing).httpConnection).toContain("HTTP");
    const valid = {
      ...base,
      alertOnFailure: true,
      emailEnabled: true,
      smtpConnectionId: "3",
      emailTo: "ops@example.com",
      webhookEnabled: true,
      httpConnectionId: "4",
      webhookPath: "/hook",
    };
    expect(hasValidationErrors(validateFailureAlertsForm(valid))).toBe(false);
  });

  it("validates the optional SLA warning threshold and its channel requirement", () => {
    const base = formFromFailureAlerts(EMPTY_FAILURE_ALERTS);
    expect(slaSecondsError("")).toBeNull();
    expect(slaSecondsError("60")).toBeNull();
    expect(slaSecondsError("300")).toBeNull();
    expect(slaSecondsError("604800")).toBeNull();
    expect(slaSecondsError("59")).toContain("at least 60 seconds");
    expect(slaSecondsError("604801")).toContain("at most 604800 seconds");
    expect(slaSecondsError("-5")).toContain("whole number");
    expect(slaSecondsError("1.5")).toContain("whole number");
    expect(slaSecondsError("abc")).toContain("whole number");
    expect(validateFailureAlertsForm({ ...base, slaSeconds: "300" }).master).toContain(
      "Enable email or webhook alerts",
    );
    expect(validateFailureAlertsForm({ ...base, slaSeconds: "30" }).slaSeconds).toContain(
      "at least 60 seconds",
    );
    expect(
      hasValidationErrors(
        validateFailureAlertsForm({
          ...base,
          slaSeconds: "300",
          emailEnabled: true,
          smtpConnectionId: "3",
          emailTo: "ops@example.com",
        }),
      ),
    ).toBe(false);
    // A valid SLA threshold with a webhook channel does not require the failure toggle.
    expect(
      hasValidationErrors(
        validateFailureAlertsForm({
          ...base,
          slaSeconds: "60",
          webhookEnabled: true,
          httpConnectionId: "4",
        }),
      ),
    ).toBe(false);
    expect(formatSlaSeconds(null)).toBeNull();
    expect(formatSlaSeconds(60)).toBe("1 minute");
    expect(formatSlaSeconds(300)).toBe("5 minutes");
    expect(formatSlaSeconds(3600)).toBe("1 hour");
    expect(formatSlaSeconds(86400)).toBe("1 day");
    expect(formatSlaSeconds(604800)).toBe("7 days");
    expect(formatSlaSeconds(90)).toBe("90 seconds");
    expect(parseSlaSeconds(" 300 ")).toBe(300);
    expect(parseSlaSeconds("")).toBeNull();
    expect(parseSlaSeconds("abc")).toBeNull();
  });

  it("tracks dirty state and formats per-channel test results", () => {
    const baseline = formFromFailureAlerts(EMPTY_FAILURE_ALERTS);
    expect(failureAlertsFormDirty(null, baseline)).toBe(false);
    expect(failureAlertsFormDirty(baseline, baseline)).toBe(false);
    expect(failureAlertsFormDirty(baseline, { ...baseline, alertOnFailure: true })).toBe(true);
    expect(failureAlertsFormDirty(baseline, { ...baseline, slaSeconds: "300" })).toBe(true);
    expect(
      readFailureAlertTestResult({
        email: { ok: true, error: null, enabled: true },
        webhook: { ok: false, error: "unexpected status 500", enabled: true },
      }),
    ).toEqual({
      email: { ok: true, error: null, enabled: true },
      webhook: { ok: false, error: "unexpected status 500", enabled: true },
    });
    expect(readFailureAlertTestResult({ email: {} })).toBeNull();
    expect(channelStatusLabel({ ok: true, error: null }, "Email")).toBe("Email: Sent");
    expect(channelStatusLabel({ ok: false, error: "refused" }, "Webhook")).toBe(
      "Webhook: Failed — refused",
    );
    expect(channelStatusLabel({ ok: false, error: "disabled", enabled: false }, "Email")).toBe(
      "Email: Disabled",
    );
  });
});
