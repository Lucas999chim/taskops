"use client";

import { apiFetch } from "@/lib/api";
import { Alert, Button, Input, Select, Switch, Tag, Typography } from "antd";
import { useCallback, useEffect, useState } from "react";

type ScheduleBody = {
  enabled: boolean;
  cron: string | null;
  daily_time: string | null;
  timezone: string | null;
  catch_up: boolean;
  next_run_at: string | null;
};

const CATCH_UP_ON_HELP = "Queue a run for each missed schedule time";
const CATCH_UP_OFF_HELP = "Skip missed times and run only the latest due time";
const CATCH_UP_REMINDER =
  "Catch-up may queue several runs, and those runs count against this task's concurrency.";

const TIME_ZONES = timeZoneNames();

export function formatScheduleTime(value: string | null, timeZone: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || "UTC",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    }).format(date);
  } catch {
    return value;
  }
}

export function ScheduleSettings({
  taskId,
  published,
  allowConfigure,
}: {
  taskId: string;
  published: boolean;
  allowConfigure: boolean;
}) {
  const [schedule, setSchedule] = useState<ScheduleBody | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [catchUp, setCatchUp] = useState(true);
  const [cron, setCron] = useState("");
  const [dailyTime, setDailyTime] = useState("");
  const [timeZone, setTimeZone] = useState("UTC");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorTitle, setErrorTitle] = useState("Could not load the schedule");
  const [notice, setNotice] = useState<string | null>(null);

  const apply = useCallback((body: ScheduleBody) => {
    setSchedule(body);
    setEnabled(body.enabled);
    setCatchUp(body.catch_up);
    setCron(body.cron ?? "");
    setDailyTime(body.daily_time ?? "");
    setTimeZone(body.timezone ?? "UTC");
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setErrorTitle("Could not load the schedule");
    try {
      const response = await apiFetch(`/dags/${taskId}/schedule`);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setSchedule(null);
        setError(explain(body, response.status));
        return;
      }
      const parsed = readSchedule(body);
      if (!parsed) {
        setSchedule(null);
        setError("Schedule has an unexpected format");
        return;
      }
      apply(parsed);
    } catch (cause: unknown) {
      setSchedule(null);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, [apply, taskId]);

  useEffect(() => {
    if (!published) return;
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load, published]);

  useEffect(() => {
    if (!published || loading) return;
    if (window.location.hash !== "#schedule") return;
    document.getElementById("schedule")?.scrollIntoView();
  }, [loading, published]);

  async function save() {
    if (saving) return;
    setSaving(true);
    setNotice(null);
    setError(null);
    setErrorTitle("Could not save the schedule");
    try {
      const response = await apiFetch(`/dags/${taskId}/schedule`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled,
          cron: cron.trim() || null,
          daily_time: dailyTime.trim() || null,
          timezone: timeZone.trim() || null,
          catch_up: catchUp,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(explain(body, response.status));
        return;
      }
      const parsed = readSchedule(body);
      if (!parsed) {
        setError("Schedule has an unexpected format");
        return;
      }
      apply(parsed);
      setNotice("Schedule saved");
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  if (!published) return null;

  const nextRun = schedule?.next_run_at
    ? formatScheduleTime(schedule.next_run_at, schedule.timezone)
    : null;

  return (
    <section id="schedule">
      <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "0 0 8px" }}>
        <Typography.Title level={5} style={{ margin: 0, fontSize: 16 }}>
          Schedule
        </Typography.Title>
        {schedule ? <Tag>{schedule.enabled ? "Enabled" : "Off"}</Tag> : null}
      </div>
      <div
        style={{
          background: "#FFFFFF",
          border: "1px solid #E5E7EB",
          borderRadius: 8,
          padding: 20,
        }}
      >
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          Runs the latest published version. Each fire creates one formal run. Use a cron
          expression, a daily time, or both.
        </Typography.Paragraph>
        {error ? (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 12 }}
            title={errorTitle}
            description={error}
          />
        ) : null}
        {notice ? (
          <Alert type="success" showIcon style={{ marginBottom: 12 }} title={notice} />
        ) : null}
        <Typography.Paragraph style={{ marginBottom: 12 }}>
          {loading
            ? "Loading schedule"
            : nextRun
              ? `Next run: ${nextRun}`
              : schedule?.enabled
                ? "No upcoming run."
                : "This schedule is off. Turn it on to run the task automatically."}
        </Typography.Paragraph>
        {allowConfigure ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Switch aria-label="Schedule enabled" checked={enabled} onChange={setEnabled} />
              <span>Enabled</span>
            </label>
            <div>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Switch aria-label="Catch-up" checked={catchUp} onChange={setCatchUp} />
                <span>Catch-up</span>
              </label>
              {catchUpNotes(catchUp)}
            </div>
            <div>
              <label htmlFor="schedule-cron" style={{ display: "block", marginBottom: 4 }}>
                Cron expression
              </label>
              <Input
                id="schedule-cron"
                aria-label="Cron expression"
                value={cron}
                placeholder="0 9 * * 1-5"
                onChange={(event) => setCron(event.target.value)}
              />
              <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4 }}>
                Five fields: minute hour day-of-month month day-of-week.
              </div>
            </div>
            <div>
              <label htmlFor="schedule-daily-time" style={{ display: "block", marginBottom: 4 }}>
                Daily time
              </label>
              <Input
                id="schedule-daily-time"
                aria-label="Daily time"
                value={dailyTime}
                placeholder="09:00"
                maxLength={5}
                onChange={(event) => setDailyTime(event.target.value)}
              />
              <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4 }}>
                24-hour HH:mm in the timezone below.
              </div>
            </div>
            <div>
              <label htmlFor="schedule-timezone" style={{ display: "block", marginBottom: 4 }}>
                Timezone
              </label>
              <Select
                id="schedule-timezone"
                aria-label="Timezone"
                showSearch
                style={{ width: "100%" }}
                value={timeZone}
                options={TIME_ZONES.map((zone) => ({ value: zone, label: zone }))}
                onChange={(value: string) => setTimeZone(value)}
              />
            </div>
            <div>
              <Button type="primary" loading={saving || loading} onClick={() => void save()}>
                Save schedule
              </Button>
            </div>
          </div>
        ) : (
          <>
            {schedule ? (
              <>
                <Typography.Paragraph style={{ marginBottom: 0 }}>
                  {schedule.catch_up ? "Catch-up: On" : "Catch-up: Off"}
                </Typography.Paragraph>
                {catchUpNotes(schedule.catch_up)}
              </>
            ) : null}
            <Typography.Paragraph style={{ marginBottom: 0 }}>
              {readOnlyLine("Cron", schedule?.cron ?? null)}
              <br />
              {readOnlyLine("Daily time", schedule?.daily_time ?? null)}
              <br />
              {readOnlyLine("Timezone", schedule?.timezone ?? null)}
            </Typography.Paragraph>
          </>
        )}
      </div>
    </section>
  );
}

function readOnlyLine(label: string, value: string | null): string {
  return `${label}: ${value && value.trim() ? value : "Not set"}`;
}

function catchUpNotes(on: boolean) {
  return (
    <>
      <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4 }}>
        {on ? CATCH_UP_ON_HELP : CATCH_UP_OFF_HELP}
      </div>
      {on ? (
        <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4 }}>{CATCH_UP_REMINDER}</div>
      ) : null}
    </>
  );
}

function readSchedule(body: unknown): ScheduleBody | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  if (typeof row.enabled !== "boolean") return null;
  if (typeof row.catch_up !== "boolean") return null;
  return {
    enabled: row.enabled,
    cron: typeof row.cron === "string" ? row.cron : null,
    daily_time: typeof row.daily_time === "string" ? row.daily_time : null,
    timezone: typeof row.timezone === "string" ? row.timezone : null,
    catch_up: row.catch_up,
    next_run_at: typeof row.next_run_at === "string" ? row.next_run_at : null,
  };
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}

function timeZoneNames(): string[] {
  const found = new Set<string>(["UTC"]);
  try {
    if (typeof Intl.supportedValuesOf === "function") {
      for (const zone of Intl.supportedValuesOf("timeZone")) found.add(zone);
    }
  } catch {
    // UTC stays available. The API rejects an unknown timezone name.
  }
  return Array.from(found);
}
