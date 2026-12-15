"use client";

import { apiFetch } from "@/lib/api";
import timeZones from "@/lib/ianaTimeZones.json";
import { readMacauPreview, type MacauPreview } from "@/lib/macauPreview";
import { SCHEDULE_ZONE_FALLBACK, scheduleFormDirty } from "@/lib/scheduleDirty";
import { DateTimePicker } from "@/components/ui/date-picker";
import { Alert, Button, Input, Select, Switch, Tag, Typography } from "@/components/ui/kit";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

type ScheduleBody = {
  enabled: boolean;
  cron: string | null;
  daily_time: string | null;
  timezone: string | null;
  catch_up: boolean;
  start: string | null;
  end: string | null;
  next_run_at: string | null;
};

const CATCH_UP_REMINDER =
  "Catch-up may queue several runs, and those runs count against this task's concurrency.";

export function ScheduleSettings({
  taskId,
  published,
  allowConfigure,
  onDirtyChange,
}: {
  taskId: string;
  published: boolean;
  allowConfigure: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [schedule, setSchedule] = useState<ScheduleBody | null>(null);
  const [preview, setPreview] = useState<MacauPreview | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [catchUp, setCatchUp] = useState(true);
  const [cron, setCron] = useState("");
  const [dailyTime, setDailyTime] = useState("");
  const [timeZone, setTimeZone] = useState(SCHEDULE_ZONE_FALLBACK);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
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
    setTimeZone(body.timezone?.trim() ? body.timezone : SCHEDULE_ZONE_FALLBACK);
    setStart(body.start ?? "");
    setEnd(body.end ?? "");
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
        setPreview(null);
        setError(explain(body, response.status));
        return;
      }
      const parsed = readSchedule(body);
      const listed = readMacauPreview(body);
      if (!parsed || (parsed.enabled && listed === null)) {
        setSchedule(null);
        setPreview(null);
        setError("Schedule has an unexpected format");
        return;
      }
      apply(parsed);
      setPreview(listed);
    } catch (cause: unknown) {
      setSchedule(null);
      setPreview(null);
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

  const zones = useMemo(() => zoneOptions(timeZone), [timeZone]);

  useEffect(() => {
    if (!published || loading) return;
    if (window.location.hash !== "#schedule") return;
    document.getElementById("schedule")?.scrollIntoView();
  }, [loading, published]);

  function onEnabled(next: boolean) {
    if (!next) {
      setCatchUp(schedule?.catch_up ?? true);
      setCron(schedule?.cron ?? "");
      setDailyTime(schedule?.daily_time ?? "");
      setTimeZone(schedule?.timezone?.trim() ? schedule.timezone : SCHEDULE_ZONE_FALLBACK);
      setStart(schedule?.start ?? "");
      setEnd(schedule?.end ?? "");
    }
    setEnabled(next);
  }

  async function save() {
    if (saving || loading) return;
    setNotice(null);
    setError(null);
    setErrorTitle("Could not save the schedule");
    const startMinute = start.trim().slice(0, 16);
    const endMinute = end.trim().slice(0, 16);
    if (startMinute && endMinute && endMinute < startMinute) {
      setError("End is earlier than Start.");
      return;
    }
    setSaving(true);
    try {
      const response = await apiFetch(`/dags/${taskId}/schedule`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled,
          cron: cron.trim() || null,
          daily_time: dailyTime.trim() || null,
          timezone: timeZone.trim() || SCHEDULE_ZONE_FALLBACK,
          catch_up: catchUp,
          start: start.trim() || null,
          end: end.trim() || null,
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
      const listedResponse = await apiFetch(`/dags/${taskId}/schedule`);
      const listedBody: unknown = await listedResponse.json().catch(() => null);
      if (!listedResponse.ok) {
        setPreview(null);
        setError(explain(listedBody, listedResponse.status));
        return;
      }
      const listed = readMacauPreview(listedBody);
      if (parsed.enabled && listed === null) {
        setPreview(null);
        setError("Schedule has an unexpected format");
        return;
      }
      setPreview(listed);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  const dirty = scheduleFormDirty(schedule, {
    enabled,
    catchUp,
    cron,
    dailyTime,
    timeZone,
    start,
    end,
  });

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    return () => onDirtyChange?.(false);
  }, [onDirtyChange]);

  if (!published) return null;

  return (
    <section id="schedule">
      <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "0 0 8px" }}>
        <Typography.Title level={5} style={{ margin: 0, fontSize: 16 }}>
          Schedule
        </Typography.Title>
        {schedule ? <Tag>{schedule.enabled ? "Enabled" : "Off"}</Tag> : null}
        {dirty ? <Tag color="orange">Unsaved</Tag> : null}
      </div>
      <div
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          padding: 20,
        }}
      >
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
        <SchedulePreview loading={loading} enabled={schedule?.enabled === true} preview={preview} />
        {allowConfigure ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Switch aria-label="Schedule enabled" checked={enabled} onChange={onEnabled} />
              <span>Enabled</span>
            </label>
            <div>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Switch
                  aria-label="Catch-up"
                  checked={catchUp}
                  disabled={!enabled}
                  onChange={setCatchUp}
                />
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
                disabled={!enabled}
                onChange={(event) => setCron(event.target.value)}
              />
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
                disabled={!enabled}
                onChange={(event) => setDailyTime(event.target.value)}
              />
            </div>
            <div>
              <label htmlFor="schedule-timezone" style={{ display: "block", marginBottom: 4 }}>
                Timezone
              </label>
              <Select<string>
                id="schedule-timezone"
                aria-label="Timezone"
                style={{ width: "100%" }}
                value={timeZone}
                disabled={!enabled}
                showSearch
                optionFilterProp="label"
                options={zones}
                onChange={setTimeZone}
              />
            </div>
            <div>
              <span id="schedule-start-label" style={{ display: "block", marginBottom: 4 }}>
                Start
              </span>
              <div className="flex items-center gap-2">
                <DateTimePicker
                  ariaLabel="Start"
                  value={start}
                  disabled={!enabled}
                  onChange={setStart}
                />
                {start ? (
                  <Button
                    type="link"
                    size="small"
                    className="px-0"
                    disabled={!enabled}
                    onClick={() => setStart("")}
                  >
                    Clear
                  </Button>
                ) : null}
              </div>
            </div>
            <div>
              <span id="schedule-end-label" style={{ display: "block", marginBottom: 4 }}>
                End
              </span>
              <div className="flex items-center gap-2">
                <DateTimePicker
                  ariaLabel="End"
                  value={end}
                  disabled={!enabled}
                  onChange={setEnd}
                />
                {end ? (
                  <Button
                    type="link"
                    size="small"
                    className="px-0"
                    disabled={!enabled}
                    onClick={() => setEnd("")}
                  >
                    Clear
                  </Button>
                ) : null}
              </div>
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
              <br />
              {readOnlyLine("Start", schedule?.start ?? null)}
              <br />
              {readOnlyLine("End", schedule?.end ?? null)}
            </Typography.Paragraph>
          </>
        )}
      </div>
    </section>
  );
}

function SchedulePreview({
  loading,
  enabled,
  preview,
}: {
  loading: boolean;
  enabled: boolean;
  preview: MacauPreview | null;
}) {
  const text = previewText(loading, enabled, preview);
  if (text === null) return null;
  if (typeof text === "string") {
    return <Typography.Paragraph style={{ marginBottom: 12 }}>{text}</Typography.Paragraph>;
  }
  return <div style={{ marginBottom: 12 }}>{text}</div>;
}

function previewText(
  loading: boolean,
  enabled: boolean,
  preview: MacauPreview | null,
): ReactNode {
  if (loading) return "Loading schedule";
  if (!enabled) return "This schedule is off. Turn it on to run the task automatically.";
  if (preview === null) return null;
  if (preview.runs.length === 0) return "No upcoming run.";
  if (preview.runs.length === 1 && !preview.more) return `Next run: ${preview.runs[0].text}`;
  return (
    <>
      <div>Next run</div>
      {preview.runs.map((run, index) => (
        <div key={`${index}:${run.text}`}>{run.text}</div>
      ))}
      {preview.more ? <div>More times fall on this day.</div> : null}
    </>
  );
}

function readOnlyLine(label: string, value: string | null): string {
  return `${label}: ${value && value.trim() ? value : "Not set"}`;
}

function catchUpNotes(on: boolean) {
  if (!on) return null;
  return (
    <div style={{ color: "var(--fg-muted)", fontSize: 12, marginTop: 4 }}>{CATCH_UP_REMINDER}</div>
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
    start: typeof row.start === "string" ? row.start : null,
    end: typeof row.end === "string" ? row.end : null,
    next_run_at: typeof row.next_run_at === "string" ? row.next_run_at : null,
  };
}

function zoneOptions(current: string): { value: string; label: string }[] {
  const names = [...timeZones];
  if (current && !names.includes(current)) names.push(current);
  names.sort((left, right) => left.localeCompare(right));
  return names.map((zone) => ({ value: zone, label: zone }));
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
