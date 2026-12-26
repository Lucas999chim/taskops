"use client";

import { App } from "@/components/ui/kit";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import { formatExtra, parseExtraText } from "@/lib/connectionExtra";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import { canConfigure } from "@/lib/session";
import { driverUrlProblem, initialDriver } from "@/lib/sqlDrivers";
import { useCallback, useEffect, useState } from "react";
import {
  connectionLabel,
  connectionPath,
  connectionTitle,
  draftTestPath,
  explain,
  matchHost,
  matchHttp,
  matchSmtp,
  matchSource,
  parseHosts,
  parseHttpConnections,
  parseSources,
  parseSmtpConnections,
  probeError,
  readTeamOptions,
  useListPage,
  validSeatLimit,
} from "@/components/connections/connectionHelpers";
import {
  IDLE_PROBE,
  emptyHost,
  emptyHttp,
  emptySmtp,
  emptySource,
  type ConnectionKind,
  type ConnectionTab,
  type DataSourceRow,
  type HostDraft,
  type HostRow,
  type HttpConnectionRow,
  type HttpDraft,
  type ProbeState,
  type SmtpConnectionRow,
  type SmtpDraft,
  type SourceDraft,
  type TeamOption,
  type UnifiedConnectionRow,
} from "@/components/connections/connectionTypes";

export function useConnectionsController() {
  const { message, modal } = App.useApp();
  const { me, ready } = useSession();
  const allowed = Boolean(me && canConfigure(me.role));
  const [sources, setSources] = useState<DataSourceRow[]>(
    () => getQueryCache<DataSourceRow[]>("connections:sources") ?? [],
  );
  const [hosts, setHosts] = useState<HostRow[]>(
    () => getQueryCache<HostRow[]>("connections:hosts") ?? [],
  );
  const [httpConnections, setHttpConnections] = useState<HttpConnectionRow[]>(
    () => getQueryCache<HttpConnectionRow[]>("connections:http") ?? [],
  );
  const [smtpConnections, setSmtpConnections] = useState<SmtpConnectionRow[]>(
    () => getQueryCache<SmtpConnectionRow[]>("connections:smtp") ?? [],
  );
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [hostError, setHostError] = useState<string | null>(null);
  const [httpError, setHttpError] = useState<string | null>(null);
  const [smtpError, setSmtpError] = useState<string | null>(null);
  const [sourceLoading, setSourceLoading] = useState(
    () => getQueryCache<DataSourceRow[]>("connections:sources") === undefined,
  );
  const [hostLoading, setHostLoading] = useState(
    () => getQueryCache<HostRow[]>("connections:hosts") === undefined,
  );
  const [httpLoading, setHttpLoading] = useState(
    () => getQueryCache<HttpConnectionRow[]>("connections:http") === undefined,
  );
  const [smtpLoading, setSmtpLoading] = useState(
    () => getQueryCache<SmtpConnectionRow[]>("connections:smtp") === undefined,
  );
  const [sheetKind, setSheetKind] = useState<ConnectionKind | null>(null);
  const [sourceDraft, setSourceDraft] = useState<SourceDraft>(emptySource);
  const [hostDraft, setHostDraft] = useState<HostDraft>(emptyHost);
  const [httpDraft, setHttpDraft] = useState<HttpDraft>(emptyHttp);
  const [smtpDraft, setSmtpDraft] = useState<SmtpDraft>(emptySmtp);
  const [teams, setTeams] = useState<TeamOption[]>(
    () => getQueryCache<TeamOption[]>("teams:list") ?? [],
  );
  const [teamsError, setTeamsError] = useState<string | null>(null);
  const [savingSource, setSavingSource] = useState(false);
  const [savingHost, setSavingHost] = useState(false);
  const [savingHttp, setSavingHttp] = useState(false);
  const [savingSmtp, setSavingSmtp] = useState(false);
  const [sourceEditingId, setSourceEditingId] = useState<number | null>(null);
  const [hostEditingId, setHostEditingId] = useState<number | null>(null);
  const [httpEditingId, setHttpEditingId] = useState<number | null>(null);
  const [smtpEditingId, setSmtpEditingId] = useState<number | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [probes, setProbes] = useState<Record<string, ProbeState>>({});
  const [draftProbe, setDraftProbe] = useState<ProbeState | null>(null);
  const [sourceExtraRevealNonce, setSourceExtraRevealNonce] = useState(0);
  const [hostExtraRevealNonce, setHostExtraRevealNonce] = useState(0);
  const [sourceQuery, setSourceQuery] = useState("");
  const [hostQuery, setHostQuery] = useState("");
  const [httpQuery, setHttpQuery] = useState("");
  const [smtpQuery, setSmtpQuery] = useState("");
  const sourceList = useListPage(sources, sourceQuery, matchSource);
  const hostList = useListPage(hosts, hostQuery, matchHost);
  const httpList = useListPage(httpConnections, httpQuery, matchHttp);
  const smtpList = useListPage(smtpConnections, smtpQuery, matchSmtp);
  const seatDefault =
    sources.find((row) => row.max_concurrency_default !== null)?.max_concurrency_default ??
    hosts.find((row) => row.max_concurrency_default !== null)?.max_concurrency_default ??
    httpConnections.find((row) => row.max_concurrency_default !== null)?.max_concurrency_default ??
    smtpConnections.find((row) => row.max_concurrency_default !== null)?.max_concurrency_default ??
    null;

  const loadSources = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("connections:sources") === undefined) setSourceLoading(true);
    setSourceError(null);
    try {
      const response = await apiFetch("/data-sources");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        invalidateQueryCacheForStatus("connections:sources", response.status);
        setSources([]);
        setSourceError(explain(body, response.status));
        return;
      }
      const rows = parseSources(body);
      if (!rows) {
        setSources([]);
        setSourceError("Data source list has an unexpected format");
        return;
      }
      setQueryCache("connections:sources", rows, { epoch });
      setSources(rows);
    } catch (cause: unknown) {
      setSources([]);
      setSourceError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSourceLoading(false);
    }
  }, []);

  const loadHosts = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("connections:hosts") === undefined) setHostLoading(true);
    setHostError(null);
    try {
      const response = await apiFetch("/hosts");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        invalidateQueryCacheForStatus("connections:hosts", response.status);
        setHosts([]);
        setHostError(explain(body, response.status));
        return;
      }
      const rows = parseHosts(body);
      if (!rows) {
        setHosts([]);
        setHostError("Host list has an unexpected format");
        return;
      }
      setQueryCache("connections:hosts", rows, { epoch });
      setHosts(rows);
    } catch (cause: unknown) {
      setHosts([]);
      setHostError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setHostLoading(false);
    }
  }, []);

  const loadHttp = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("connections:http") === undefined) setHttpLoading(true);
    setHttpError(null);
    try {
      const response = await apiFetch("/http-connections");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        invalidateQueryCacheForStatus("connections:http", response.status);
        setHttpConnections([]);
        setHttpError(explain(body, response.status));
        return;
      }
      const rows = parseHttpConnections(body);
      if (!rows) {
        setHttpConnections([]);
        setHttpError("HTTP connection list has an unexpected format");
        return;
      }
      setQueryCache("connections:http", rows, { epoch });
      setHttpConnections(rows);
    } catch (cause: unknown) {
      setHttpConnections([]);
      setHttpError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setHttpLoading(false);
    }
  }, []);

  const loadSmtp = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("connections:smtp") === undefined) setSmtpLoading(true);
    setSmtpError(null);
    try {
      const response = await apiFetch("/smtp-connections");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        invalidateQueryCacheForStatus("connections:smtp", response.status);
        setSmtpConnections([]);
        setSmtpError(explain(body, response.status));
        return;
      }
      const rows = parseSmtpConnections(body);
      if (!rows) {
        setSmtpConnections([]);
        setSmtpError("SMTP connection list has an unexpected format");
        return;
      }
      setQueryCache("connections:smtp", rows, { epoch });
      setSmtpConnections(rows);
    } catch (cause: unknown) {
      setSmtpConnections([]);
      setSmtpError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSmtpLoading(false);
    }
  }, []);

  const loadTeams = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    setTeamsError(null);
    try {
      const response = await apiFetch("/teams");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        invalidateQueryCacheForStatus("teams:list", response.status);
        setTeams([]);
        setTeamsError(explain(body, response.status));
        return;
      }
      const next = readTeamOptions(body);
      setQueryCache("teams:list", next, { epoch });
      setTeams(next);
    } catch (cause: unknown) {
      setTeams([]);
      setTeamsError(cause instanceof Error ? cause.message : "Request failed");
    }
  }, []);

  useEffect(() => {
    if (!allowed) return;
    const timer = window.setTimeout(() => {
      void loadSources();
      void loadHosts();
      void loadHttp();
      void loadSmtp();
      void loadTeams();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [allowed, loadHosts, loadHttp, loadSmtp, loadSources, loadTeams]);

  function openSource() {
    setSourceEditingId(null);
    setSourceDraft(emptySource());
    setDraftProbe(null);
    setSheetKind("source");
  }

  function openSourceEdit(row: DataSourceRow) {
    setSourceEditingId(row.id);
    setSourceDraft({
      name: row.name,
      jdbc_url: row.jdbc_url ?? "",
      driver: initialDriver(row.driver, row.jdbc_url),
      username: row.username ?? "",
      password: "",
      extraText: formatExtra(row.extra),
      maxConcurrency: row.max_concurrency,
      teamId: row.team_id,
    });
    setDraftProbe(null);
    setSheetKind("source");
  }

  function openHost() {
    setHostEditingId(null);
    setHostDraft(emptyHost());
    setDraftProbe(null);
    setSheetKind("host");
  }

  function openHostEdit(row: HostRow) {
    setHostEditingId(row.id);
    setHostDraft({
      name: row.name,
      hostname: row.hostname,
      port: row.port,
      username: row.username ?? "",
      password: "",
      private_key: "",
      extraText: formatExtra(row.extra),
      maxConcurrency: row.max_concurrency,
      teamId: row.team_id,
    });
    setDraftProbe(null);
    setSheetKind("host");
  }

  function closeSource() {
    if (savingSource) return;
    setSourceDraft(emptySource());
    setSourceEditingId(null);
    setDraftProbe(null);
    setSheetKind(null);
  }

  function closeHost() {
    if (savingHost) return;
    setHostDraft(emptyHost());
    setHostEditingId(null);
    setDraftProbe(null);
    setSheetKind(null);
  }

  function openHttp() {
    setHttpEditingId(null);
    setHttpDraft(emptyHttp());
    setDraftProbe(null);
    setSheetKind("http");
  }

  function openHttpEdit(row: HttpConnectionRow) {
    setHttpEditingId(row.id);
    setHttpDraft({
      name: row.name,
      base_url: row.base_url,
      username: row.username ?? "",
      password: "",
      maxConcurrency: row.max_concurrency,
      teamId: row.team_id,
    });
    setDraftProbe(null);
    setSheetKind("http");
  }

  function closeHttp() {
    if (savingHttp) return;
    setHttpDraft(emptyHttp());
    setHttpEditingId(null);
    setDraftProbe(null);
    setSheetKind(null);
  }

  function openSmtp() {
    setSmtpEditingId(null);
    setSmtpDraft(emptySmtp());
    setDraftProbe(null);
    setSheetKind("smtp");
  }

  function openSmtpEdit(row: SmtpConnectionRow) {
    setSmtpEditingId(row.id);
    setSmtpDraft({
      name: row.name,
      host: row.host,
      port: row.port,
      security: row.security,
      username: row.username ?? "",
      password: "",
      fromAddress: row.from_address,
      maxConcurrency: row.max_concurrency,
      teamId: row.team_id,
    });
    setDraftProbe(null);
    setSheetKind("smtp");
  }

  function closeSmtp() {
    if (savingSmtp) return;
    setSmtpDraft(emptySmtp());
    setSmtpEditingId(null);
    setDraftProbe(null);
    setSheetKind(null);
  }

  async function saveSource() {
    if (savingSource) return;
    const parsed = parseExtraText(sourceDraft.extraText);
    if (!parsed.ok) setSourceExtraRevealNonce((nonce) => nonce + 1);
    const name = sourceDraft.name.trim();
    const jdbcUrl = sourceDraft.jdbc_url.trim();
    if (!name) {
      message.error("Enter a name");
      return;
    }
    if (!jdbcUrl) {
      message.error("Enter a JDBC URL");
      return;
    }
    if (!/^jdbc:[A-Za-z][A-Za-z0-9+.-]*:.+$/.test(jdbcUrl)) {
      message.error("JDBC URL must look like jdbc:<subprotocol>:<address>");
      return;
    }
    const pairProblem = driverUrlProblem(sourceDraft.driver, jdbcUrl);
    if (pairProblem) {
      message.error(pairProblem);
      return;
    }
    if (!validSeatLimit(sourceDraft.maxConcurrency)) {
      message.error("Max concurrency must be an integer of at least 1");
      return;
    }
    if (!parsed.ok) {
      message.error(parsed.error);
      return;
    }
    const editing = sourceEditingId !== null;
    const driver = sourceDraft.driver.trim();
    const username = sourceDraft.username.trim();
    const payload: Record<string, unknown> = { name, jdbc_url: jdbcUrl };
    if (editing) {
      payload.driver = driver || null;
      payload.username = username || null;
      payload.extra = parsed.value;
      payload.max_concurrency = sourceDraft.maxConcurrency;
    } else {
      if (sourceDraft.maxConcurrency !== null) payload.max_concurrency = sourceDraft.maxConcurrency;
      if (driver) payload.driver = driver;
      if (username) payload.username = username;
      if (parsed.value && Object.keys(parsed.value).length > 0) payload.extra = parsed.value;
    }
    if (sourceDraft.password !== "") payload.password = sourceDraft.password;
    payload.team_id = sourceDraft.teamId;

    setSavingSource(true);
    try {
      const response = await apiFetch(editing ? `/data-sources/${sourceEditingId}` : "/data-sources", {
        method: editing ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      setSourceDraft(emptySource());
      setSourceEditingId(null);
      setSheetKind(null);
      message.success(editing ? "Data source updated" : "Data source created");
      await loadSources();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingSource(false);
    }
  }

  async function saveHost() {
    if (savingHost) return;
    const parsed = parseExtraText(hostDraft.extraText);
    if (!parsed.ok) setHostExtraRevealNonce((nonce) => nonce + 1);
    const name = hostDraft.name.trim();
    const hostname = hostDraft.hostname.trim();
    if (!name) {
      message.error("Enter a name");
      return;
    }
    if (!hostname) {
      message.error("Enter a host");
      return;
    }
    if (hostDraft.port === null || !Number.isInteger(hostDraft.port) || hostDraft.port < 1 || hostDraft.port > 65535) {
      message.error("Port must be an integer from 1 to 65535");
      return;
    }
    if (!validSeatLimit(hostDraft.maxConcurrency)) {
      message.error("Max concurrency must be an integer of at least 1");
      return;
    }
    if (!parsed.ok) {
      message.error(parsed.error);
      return;
    }
    const editing = hostEditingId !== null;
    const username = hostDraft.username.trim();
    const payload: Record<string, unknown> = { name, hostname, port: hostDraft.port };
    if (editing) {
      payload.username = username || null;
      payload.extra = parsed.value;
      payload.max_concurrency = hostDraft.maxConcurrency;
    } else {
      if (hostDraft.maxConcurrency !== null) payload.max_concurrency = hostDraft.maxConcurrency;
      if (username) payload.username = username;
      if (parsed.value && Object.keys(parsed.value).length > 0) payload.extra = parsed.value;
    }
    if (hostDraft.password !== "") payload.password = hostDraft.password;
    if (hostDraft.private_key !== "") payload.private_key = hostDraft.private_key;
    payload.team_id = hostDraft.teamId;

    setSavingHost(true);
    try {
      const response = await apiFetch(editing ? `/hosts/${hostEditingId}` : "/hosts", {
        method: editing ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      setHostDraft(emptyHost());
      setHostEditingId(null);
      setSheetKind(null);
      message.success(editing ? "Host updated" : "Host created");
      await loadHosts();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingHost(false);
    }
  }

  async function saveHttp() {
    if (savingHttp) return;
    const name = httpDraft.name.trim();
    const baseUrl = httpDraft.base_url.trim();
    if (!name) {
      message.error("Enter a name");
      return;
    }
    if (!baseUrl) {
      message.error("Enter a base URL");
      return;
    }
    if (!validSeatLimit(httpDraft.maxConcurrency)) {
      message.error("Max concurrency must be an integer of at least 1");
      return;
    }
    const editing = httpEditingId !== null;
    const username = httpDraft.username.trim();
    const payload: Record<string, unknown> = { name, base_url: baseUrl };
    if (editing) {
      payload.username = username || null;
      payload.max_concurrency = httpDraft.maxConcurrency;
    } else {
      if (httpDraft.maxConcurrency !== null) payload.max_concurrency = httpDraft.maxConcurrency;
      if (username) payload.username = username;
    }
    if (httpDraft.password !== "") payload.password = httpDraft.password;
    payload.team_id = httpDraft.teamId;

    setSavingHttp(true);
    try {
      const response = await apiFetch(editing ? `/http-connections/${httpEditingId}` : "/http-connections", {
        method: editing ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      setHttpDraft(emptyHttp());
      setHttpEditingId(null);
      setSheetKind(null);
      message.success(editing ? "HTTP connection updated" : "HTTP connection created");
      await loadHttp();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingHttp(false);
    }
  }

  async function saveSmtp() {
    if (savingSmtp) return;
    const name = smtpDraft.name.trim();
    const host = smtpDraft.host.trim();
    const fromAddress = smtpDraft.fromAddress.trim();
    if (!name) {
      message.error("Enter a name");
      return;
    }
    if (!host || /\s/.test(host)) {
      message.error("Enter a host");
      return;
    }
    if (smtpDraft.port === null || !Number.isInteger(smtpDraft.port) || smtpDraft.port < 1 || smtpDraft.port > 65535) {
      message.error("Port must be between 1 and 65535");
      return;
    }
    if (!fromAddress || !/^[^@\s]+@[^@\s]+$/.test(fromAddress)) {
      message.error("Enter a from address");
      return;
    }
    if (!validSeatLimit(smtpDraft.maxConcurrency)) {
      message.error("Max concurrency must be an integer of at least 1");
      return;
    }
    const editing = smtpEditingId !== null;
    const username = smtpDraft.username.trim();
    const payload: Record<string, unknown> = {
      name,
      host,
      port: smtpDraft.port,
      security: smtpDraft.security,
      from_address: fromAddress,
    };
    if (editing) {
      payload.username = username || null;
      payload.max_concurrency = smtpDraft.maxConcurrency;
    } else {
      if (smtpDraft.maxConcurrency !== null) payload.max_concurrency = smtpDraft.maxConcurrency;
      if (username) payload.username = username;
    }
    if (smtpDraft.password !== "") payload.password = smtpDraft.password;
    payload.team_id = smtpDraft.teamId;

    setSavingSmtp(true);
    try {
      const response = await apiFetch(editing ? `/smtp-connections/${smtpEditingId}` : "/smtp-connections", {
        method: editing ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      setSmtpDraft(emptySmtp());
      setSmtpEditingId(null);
      setSheetKind(null);
      message.success(editing ? "SMTP connection updated" : "SMTP connection created");
      await loadSmtp();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingSmtp(false);
    }
  }

  function confirmDelete(kind: ConnectionKind, id: number, name: string) {
    const label = connectionLabel(kind);
    modal.confirm({
      title: `Delete ${label} “${name}”?`,
      content: "If tasks still reference it, deletion is refused and those tasks are listed.",
      okText: "Delete",
      cancelText: "Cancel",
      okButtonProps: { danger: true },
      onOk: () => deleteConnection(kind, id),
    });
  }

  async function reloadConnection(kind: ConnectionKind) {
    switch (kind) {
      case "source":
        await loadSources();
        return;
      case "host":
        await loadHosts();
        return;
      case "http":
        await loadHttp();
        return;
      case "smtp":
        await loadSmtp();
        return;
      default: {
        const unexpected: never = kind;
        return unexpected;
      }
    }
  }

  async function deleteConnection(kind: ConnectionKind, id: number) {
    const path = connectionPath(kind, id);
    try {
      const response = await apiFetch(path, { method: "DELETE" });
      if (response.status === 204) {
        message.success(`${connectionTitle(kind)} deleted`);
        await reloadConnection(kind);
        return;
      }
      const body: unknown = await response.json().catch(() => null);
      message.error(explain(body, response.status));
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function runProbe(kind: ConnectionKind, id: number) {
    const key = `${kind}:${id}`;
    setProbes((current) => ({ ...current, [key]: { status: "testing", latency: null, error: null } }));
    const started = performance.now();
    try {
      const response = await apiFetch(`${connectionPath(kind, id)}/test`, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      const latency = Math.max(1, Math.round(performance.now() - started));
      if (response.ok && body && typeof body === "object" && "ok" in body && body.ok === true) {
        setProbes((current) => ({ ...current, [key]: { status: "ok", latency, error: null } }));
        return { ok: true, latency, error: null as string | null };
      }
      const error =
        response.ok && body && typeof body === "object" && "error" in body && typeof body.error === "string"
          ? probeError(body.error)
          : explain(body, response.status);
      setProbes((current) => ({ ...current, [key]: { status: "error", latency, error } }));
      return { ok: false, latency, error };
    } catch (cause: unknown) {
      const error = cause instanceof Error ? cause.message : "Request failed";
      setProbes((current) => ({ ...current, [key]: { status: "error", latency: null, error } }));
      return { ok: false, latency: null, error };
    }
  }

  async function testConnection(kind: ConnectionKind, id: number) {
    const key = `${kind}:${id}`;
    if (testingKey) return;
    setTestingKey(key);
    try {
      const result = await runProbe(kind, id);
      if (result.ok) message.success(`Connection succeeded in ${result.latency} ms`);
      else message.error(result.error ?? "Connection failed");
    } finally {
      setTestingKey(null);
    }
  }

  function refreshAll() {
    void loadSources();
    void loadHosts();
    void loadHttp();
    void loadSmtp();
  }

  function openEdit(row: UnifiedConnectionRow) {
    switch (row.kind) {
      case "source":
        openSourceEdit(row.raw as DataSourceRow);
        return;
      case "host":
        openHostEdit(row.raw as HostRow);
        return;
      case "http":
        openHttpEdit(row.raw as HttpConnectionRow);
        return;
      case "smtp":
        openSmtpEdit(row.raw as SmtpConnectionRow);
        return;
      default: {
        const unexpected: never = row.kind;
        return unexpected;
      }
    }
  }

  function refreshActive(active: ConnectionTab) {
    switch (active) {
      case "sources":
        void loadSources();
        return;
      case "hosts":
        void loadHosts();
        return;
      case "http":
        void loadHttp();
        return;
      case "smtp":
        void loadSmtp();
        return;
      default: {
        const unexpected: never = active;
        return unexpected;
      }
    }
  }

  function openCreate(active: ConnectionTab) {
    switch (active) {
      case "sources":
        openSource();
        return;
      case "hosts":
        openHost();
        return;
      case "http":
        openHttp();
        return;
      case "smtp":
        openSmtp();
        return;
      default: {
        const unexpected: never = active;
        return unexpected;
      }
    }
  }

  const activeEditingId =
    sheetKind === "source"
      ? sourceEditingId
      : sheetKind === "host"
        ? hostEditingId
        : sheetKind === "http"
          ? httpEditingId
          : sheetKind === "smtp"
            ? smtpEditingId
            : null;
  const activeSaving =
    sheetKind === "source"
      ? savingSource
      : sheetKind === "host"
        ? savingHost
        : sheetKind === "http"
          ? savingHttp
          : sheetKind === "smtp"
            ? savingSmtp
            : false;
  const activeProbe =
    draftProbe ??
    (sheetKind !== null && activeEditingId !== null
      ? probes[`${sheetKind}:${activeEditingId}`] ?? IDLE_PROBE
      : IDLE_PROBE);

  function closeSheet() {
    switch (sheetKind) {
      case "source":
        closeSource();
        return;
      case "host":
        closeHost();
        return;
      case "http":
        closeHttp();
        return;
      case "smtp":
        closeSmtp();
        return;
      default:
        setSheetKind(null);
    }
  }

  function saveSheet() {
    switch (sheetKind) {
      case "source":
        void saveSource();
        return;
      case "host":
        void saveHost();
        return;
      case "http":
        void saveHttp();
        return;
      case "smtp":
        void saveSmtp();
        return;
      default:
        return;
    }
  }

  function buildDraftTestPayload(kind: ConnectionKind): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
    switch (kind) {
      case "source": {
        const parsed = parseExtraText(sourceDraft.extraText);
        if (!parsed.ok) {
          setSourceExtraRevealNonce((nonce) => nonce + 1);
          return { ok: false, error: parsed.error };
        }
        const jdbcUrl = sourceDraft.jdbc_url.trim();
        if (!jdbcUrl) return { ok: false, error: "Enter a JDBC URL" };
        if (!/^jdbc:[A-Za-z][A-Za-z0-9+.-]*:.+$/.test(jdbcUrl)) {
          return { ok: false, error: "JDBC URL must look like jdbc:<subprotocol>:<address>" };
        }
        const pairProblem = driverUrlProblem(sourceDraft.driver, jdbcUrl);
        if (pairProblem) return { ok: false, error: pairProblem };
        const driver = sourceDraft.driver.trim();
        const username = sourceDraft.username.trim();
        const payload: Record<string, unknown> = {
          jdbc_url: jdbcUrl,
          driver: driver || null,
          username: username || null,
          extra: parsed.value,
        };
        if (sourceEditingId !== null) payload.connection_id = sourceEditingId;
        if (sourceDraft.password !== "") payload.password = sourceDraft.password;
        return { ok: true, payload };
      }
      case "host": {
        const parsed = parseExtraText(hostDraft.extraText);
        if (!parsed.ok) {
          setHostExtraRevealNonce((nonce) => nonce + 1);
          return { ok: false, error: parsed.error };
        }
        const hostname = hostDraft.hostname.trim();
        if (!hostname) return { ok: false, error: "Enter a host" };
        if (
          hostDraft.port === null ||
          !Number.isInteger(hostDraft.port) ||
          hostDraft.port < 1 ||
          hostDraft.port > 65535
        ) {
          return { ok: false, error: "Port must be an integer from 1 to 65535" };
        }
        const username = hostDraft.username.trim();
        const payload: Record<string, unknown> = {
          hostname,
          port: hostDraft.port,
          username: username || null,
          extra: parsed.value,
        };
        if (hostEditingId !== null) payload.connection_id = hostEditingId;
        if (hostDraft.password !== "") payload.password = hostDraft.password;
        if (hostDraft.private_key !== "") payload.private_key = hostDraft.private_key;
        return { ok: true, payload };
      }
      case "http": {
        const baseUrl = httpDraft.base_url.trim();
        if (!baseUrl) return { ok: false, error: "Enter a base URL" };
        const username = httpDraft.username.trim();
        const payload: Record<string, unknown> = {
          base_url: baseUrl,
          username: username || null,
        };
        if (httpEditingId !== null) payload.connection_id = httpEditingId;
        if (httpDraft.password !== "") payload.password = httpDraft.password;
        return { ok: true, payload };
      }
      case "smtp": {
        const host = smtpDraft.host.trim();
        if (!host || /\s/.test(host)) return { ok: false, error: "Enter a host" };
        if (
          smtpDraft.port === null ||
          !Number.isInteger(smtpDraft.port) ||
          smtpDraft.port < 1 ||
          smtpDraft.port > 65535
        ) {
          return { ok: false, error: "Port must be between 1 and 65535" };
        }
        const fromAddress = smtpDraft.fromAddress.trim();
        if (!fromAddress || !/^[^@\s]+@[^@\s]+$/.test(fromAddress)) {
          return { ok: false, error: "Enter a from address" };
        }
        const username = smtpDraft.username.trim();
        const payload: Record<string, unknown> = {
          host,
          port: smtpDraft.port,
          security: smtpDraft.security,
          username: username || null,
          from_address: fromAddress,
        };
        if (smtpEditingId !== null) payload.connection_id = smtpEditingId;
        if (smtpDraft.password !== "") payload.password = smtpDraft.password;
        return { ok: true, payload };
      }
      default: {
        const unexpected: never = kind;
        return unexpected;
      }
    }
  }

  async function testActive() {
    if (sheetKind === null || activeSaving || draftProbe?.status === "testing") return;
    const built = buildDraftTestPayload(sheetKind);
    if (!built.ok) {
      setDraftProbe({ status: "error", latency: null, error: built.error });
      message.error(built.error);
      return;
    }
    setDraftProbe({ status: "testing", latency: null, error: null });
    const started = performance.now();
    try {
      const response = await apiFetch(draftTestPath(sheetKind), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(built.payload),
      });
      const body: unknown = await response.json().catch(() => null);
      const latency = Math.max(1, Math.round(performance.now() - started));
      if (response.ok && body && typeof body === "object" && "ok" in body && body.ok === true) {
        setDraftProbe({ status: "ok", latency, error: null });
        message.success(`Connection succeeded in ${latency} ms`);
        return;
      }
      const error =
        response.ok && body && typeof body === "object" && "error" in body && typeof body.error === "string"
          ? probeError(body.error)
          : explain(body, response.status);
      setDraftProbe({ status: "error", latency, error });
      message.error(error ?? "Connection failed");
    } catch (cause: unknown) {
      const error = cause instanceof Error ? cause.message : "Request failed";
      setDraftProbe({ status: "error", latency: null, error });
      message.error(error);
    }
  }

  return {
    allowed,
    ready,
    sources,
    hosts,
    httpConnections,
    smtpConnections,
    sourceError,
    hostError,
    httpError,
    smtpError,
    sourceLoading,
    hostLoading,
    httpLoading,
    smtpLoading,
    sheetKind,
    sourceDraft,
    setSourceDraft,
    hostDraft,
    setHostDraft,
    httpDraft,
    setHttpDraft,
    smtpDraft,
    setSmtpDraft,
    teams,
    teamsError,
    savingSource,
    savingHost,
    savingHttp,
    savingSmtp,
    sourceEditingId,
    hostEditingId,
    httpEditingId,
    smtpEditingId,
    testingKey,
    probes,
    sourceExtraRevealNonce,
    hostExtraRevealNonce,
    sourceQuery,
    setSourceQuery,
    hostQuery,
    setHostQuery,
    httpQuery,
    setHttpQuery,
    smtpQuery,
    setSmtpQuery,
    sourceList,
    hostList,
    httpList,
    smtpList,
    seatDefault,
    loadSources,
    loadHosts,
    loadHttp,
    loadSmtp,
    openSourceEdit,
    openHostEdit,
    openHttpEdit,
    openSmtpEdit,
    openEdit,
    confirmDelete,
    testConnection,
    refreshAll,
    refreshActive,
    openCreate,
    activeEditingId,
    activeSaving,
    activeProbe,
    closeSheet,
    saveSheet,
    testActive,
  };
}

export type ConnectionsController = ReturnType<typeof useConnectionsController>;
