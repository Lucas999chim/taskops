"use client";

import { ConnectionExtraFields } from "@/components/ConnectionExtraFields";
import { EmptyHint } from "@/components/EmptyHint";
import { Forbidden } from "@/components/Forbidden";
import { ListPager } from "@/components/ListPager";
import { ListSearch } from "@/components/ListSearch";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import {
  formatExtra,
  parseExtraText,
  readProxy,
  readSsl,
  readTimeout,
  type ConnectionExtraKind,
} from "@/lib/connectionExtra";
import { clampPage, pageSlice } from "@/lib/pagination";
import { canConfigure } from "@/lib/session";
import {
  driverLabel,
  driverSelectOptions,
  driverUrlProblem,
  initialDriver,
  jdbcHelp,
  jdbcPlaceholder,
} from "@/lib/sqlDrivers";
import { Loader2, RefreshCw } from "lucide-react";
import { Alert, App, Button, Drawer, Empty, Input, InputNumber, Select, Space, Table, Tabs, Tag } from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

const LIST_PAGE_SIZE = 15;

function useListPage<T>(
  rows: T[],
  query: string,
  matches: (row: T, needle: string) => boolean,
) {
  const [page, setPage] = useState(1);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return rows;
    return rows.filter((row) => matches(row, needle));
  }, [matches, query, rows]);
  const safePage = clampPage(page, filtered.length, LIST_PAGE_SIZE);
  return {
    filtered,
    visible: pageSlice(filtered, safePage, LIST_PAGE_SIZE),
    page: safePage,
    setPage,
  };
}


type DataSourceRow = {
  id: number;
  name: string;
  jdbc_url: string | null;
  driver: string | null;
  username: string | null;
  has_password: boolean;
  extra: Record<string, unknown>;
  max_concurrency: number | null;
  max_concurrency_default: number | null;
};

type HostRow = {
  id: number;
  name: string;
  hostname: string;
  port: number;
  username: string | null;
  has_password: boolean;
  has_private_key: boolean;
  extra: Record<string, unknown>;
  max_concurrency: number | null;
  max_concurrency_default: number | null;
};

type SourceDraft = {
  name: string;
  jdbc_url: string;
  driver: string;
  username: string;
  password: string;
  extraText: string;
  maxConcurrency: number | null;
};

type HttpConnectionRow = {
  id: number;
  name: string;
  base_url: string;
  username: string | null;
  has_password: boolean;
  max_concurrency: number | null;
  max_concurrency_default: number | null;
};

type HostDraft = {
  name: string;
  hostname: string;
  port: number | null;
  username: string;
  password: string;
  private_key: string;
  extraText: string;
  maxConcurrency: number | null;
};

const emptySource = (): SourceDraft => ({
  name: "",
  jdbc_url: "",
  driver: "postgresql",
  username: "",
  password: "",
  extraText: "{}",
  maxConcurrency: null,
});

type HttpDraft = {
  name: string;
  base_url: string;
  username: string;
  password: string;
  maxConcurrency: number | null;
};

type SmtpSecurity = "starttls" | "ssl" | "none";

type SmtpConnectionRow = {
  id: number;
  name: string;
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string | null;
  has_password: boolean;
  from_address: string;
  max_concurrency: number | null;
  max_concurrency_default: number | null;
};

type SmtpDraft = {
  name: string;
  host: string;
  port: number | null;
  security: SmtpSecurity;
  username: string;
  password: string;
  fromAddress: string;
  maxConcurrency: number | null;
};

type ConnectionKind = "source" | "host" | "http" | "smtp";

type ConnectionTab = "sources" | "hosts" | "http" | "smtp";

type ProbeState = {
  status: "idle" | "testing" | "ok" | "error";
  latency: number | null;
  error: string | null;
};

const IDLE_PROBE: ProbeState = { status: "idle", latency: null, error: null };

const emptyHttp = (): HttpDraft => ({
  name: "",
  base_url: "",
  username: "",
  password: "",
  maxConcurrency: null,
});

const emptySmtp = (): SmtpDraft => ({
  name: "",
  host: "",
  port: 587,
  security: "starttls",
  username: "",
  password: "",
  fromAddress: "",
  maxConcurrency: null,
});

const emptyHost = (): HostDraft => ({
  name: "",
  hostname: "",
  port: 22,
  username: "",
  password: "",
  private_key: "",
  extraText: "{}",
  maxConcurrency: null,
});

function includes(value: string, needle: string): boolean {
  return value.toLowerCase().includes(needle);
}

const matchSource = (row: DataSourceRow, needle: string) =>
  includes(row.name, needle) || includes(row.jdbc_url ?? "", needle);

const matchHost = (row: HostRow, needle: string) =>
  includes(row.name, needle) || includes(row.hostname, needle);

const matchHttp = (row: HttpConnectionRow, needle: string) =>
  includes(row.name, needle) || includes(row.base_url, needle);

const matchSmtp = (row: SmtpConnectionRow, needle: string) =>
  includes(row.name, needle) || includes(row.host, needle);

const CONNECTION_TABS = ["sources", "hosts", "http", "smtp"] as const;

export function ConnectionsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const tab: ConnectionTab = CONNECTION_TABS.includes(
    requestedTab as (typeof CONNECTION_TABS)[number],
  )
    ? (requestedTab as ConnectionTab)
    : "sources";
  const { message, modal } = App.useApp();
  const { me, ready } = useSession();
  const allowed = Boolean(me && canConfigure(me.role));
  const [sources, setSources] = useState<DataSourceRow[]>([]);
  const [hosts, setHosts] = useState<HostRow[]>([]);
  const [httpConnections, setHttpConnections] = useState<HttpConnectionRow[]>([]);
  const [smtpConnections, setSmtpConnections] = useState<SmtpConnectionRow[]>([]);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [hostError, setHostError] = useState<string | null>(null);
  const [httpError, setHttpError] = useState<string | null>(null);
  const [smtpError, setSmtpError] = useState<string | null>(null);
  const [sourceLoading, setSourceLoading] = useState(true);
  const [hostLoading, setHostLoading] = useState(true);
  const [httpLoading, setHttpLoading] = useState(true);
  const [smtpLoading, setSmtpLoading] = useState(true);
  const [sheetKind, setSheetKind] = useState<ConnectionKind | null>(null);
  const [sourceDraft, setSourceDraft] = useState<SourceDraft>(emptySource);
  const [hostDraft, setHostDraft] = useState<HostDraft>(emptyHost);
  const [httpDraft, setHttpDraft] = useState<HttpDraft>(emptyHttp);
  const [smtpDraft, setSmtpDraft] = useState<SmtpDraft>(emptySmtp);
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
    setSourceLoading(true);
    setSourceError(null);
    try {
      const response = await apiFetch("/data-sources");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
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
      setSources(rows);
    } catch (cause: unknown) {
      setSources([]);
      setSourceError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSourceLoading(false);
    }
  }, []);

  const loadHosts = useCallback(async () => {
    setHostLoading(true);
    setHostError(null);
    try {
      const response = await apiFetch("/hosts");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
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
      setHosts(rows);
    } catch (cause: unknown) {
      setHosts([]);
      setHostError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setHostLoading(false);
    }
  }, []);

  const loadHttp = useCallback(async () => {
    setHttpLoading(true);
    setHttpError(null);
    try {
      const response = await apiFetch("/http-connections");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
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
      setHttpConnections(rows);
    } catch (cause: unknown) {
      setHttpConnections([]);
      setHttpError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setHttpLoading(false);
    }
  }, []);

  const loadSmtp = useCallback(async () => {
    setSmtpLoading(true);
    setSmtpError(null);
    try {
      const response = await apiFetch("/smtp-connections");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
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
      setSmtpConnections(rows);
    } catch (cause: unknown) {
      setSmtpConnections([]);
      setSmtpError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSmtpLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!allowed) return;
    const timer = window.setTimeout(() => {
      void loadSources();
      void loadHosts();
      void loadHttp();
      void loadSmtp();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [allowed, loadHosts, loadHttp, loadSmtp, loadSources]);

  function openSource() {
    setSourceEditingId(null);
    setSourceDraft(emptySource());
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
    });
    setSheetKind("source");
  }

  function openHost() {
    setHostEditingId(null);
    setHostDraft(emptyHost());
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
    });
    setSheetKind("host");
  }

  function closeSource() {
    if (savingSource) return;
    setSourceDraft(emptySource());
    setSourceEditingId(null);
    setSheetKind(null);
  }

  function closeHost() {
    if (savingHost) return;
    setHostDraft(emptyHost());
    setHostEditingId(null);
    setSheetKind(null);
  }

  function openHttp() {
    setHttpEditingId(null);
    setHttpDraft(emptyHttp());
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
    });
    setSheetKind("http");
  }

  function closeHttp() {
    if (savingHttp) return;
    setHttpDraft(emptyHttp());
    setHttpEditingId(null);
    setSheetKind(null);
  }

  function openSmtp() {
    setSmtpEditingId(null);
    setSmtpDraft(emptySmtp());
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
    });
    setSheetKind("smtp");
  }

  function closeSmtp() {
    if (savingSmtp) return;
    setSmtpDraft(emptySmtp());
    setSmtpEditingId(null);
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
    sheetKind !== null && activeEditingId !== null
      ? probes[`${sheetKind}:${activeEditingId}`] ?? IDLE_PROBE
      : IDLE_PROBE;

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

  async function testActive() {
    if (sheetKind === null || activeEditingId === null) return;
    const result = await runProbe(sheetKind, activeEditingId);
    if (result.ok) message.success(`Connection succeeded in ${result.latency} ms`);
    else message.error(result.error ?? "Connection failed");
  }

  if (ready && !allowed) return <Forbidden />;

  return (
    <>
      <PageHeader
        title="Connections"
        description="JDBC data sources, SSH hosts, HTTP connections, and SMTP connections. Passwords and private keys are stored when you save a connection and are not shown again. Use Extra for timeout, SSL, and proxy on data sources and hosts."
        extra={
          <Space size={12}>
            <Button icon={<RefreshCw />} onClick={() => refreshActive(tab)}>
              Refresh
            </Button>
          </Space>
        }
      />
      <Tabs
        activeKey={tab}
        onChange={(key) => {
          if (key === "sources" || key === "hosts" || key === "http" || key === "smtp") {
            router.replace(`/connections?tab=${key}`, { scroll: false });
          }
        }}
        items={[
          {
            key: "sources",
            label: "Data sources",
            children: (
              <Panel
                errorTitle="Could not load data sources"
                error={sourceError}
                onRetry={() => void loadSources()}
              >
                <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
                  <ListSearch
                    label="Search data sources"
                    value={sourceQuery}
                    onChange={(value) => { setSourceQuery(value); sourceList.setPage(1); }}
                  />
                  <span className="text-xs tabular-nums text-fg-muted">
                    {sourceList.filtered.length} of {sources.length}
                  </span>
                  <Button
                    type="primary"
                    className="ml-auto"
                    onClick={() => openCreate("sources")}
                  >
                    {`+ ${createLabel("sources")}`}
                  </Button>
                </div>
                <Table<DataSourceRow>
                  size="middle"
                  rowKey="id"
                  columns={withActions(
                    sourceColumns,
                    (row) => openSourceEdit(row),
                    (row) => testConnection("source", row.id),
                    (row) => confirmDelete("source", row.id, row.name),
                    testingKey,
                    "source",
                    probes,
                  )}
                  dataSource={sourceList.visible}
                  loading={sourceLoading}
                  pagination={false}
                  locale={{
                    emptyText: (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          <EmptyHint
                            title={
                              sourceError
                                ? "Data sources could not be loaded"
                                : sourceQuery.trim()
                                  ? "No data sources match this search"
                                  : "No data sources yet"
                            }
                            hint={
                              sourceError
                                ? "Use Retry above to load them again."
                                : sourceQuery.trim()
                                  ? "Clear the search to see every data source."
                                  : "After you create one, reference it by name or id in sql_execute."
                            }
                          />
                        }
                      />
                    ),
                  }}
                />
                <ListPager
                  page={sourceList.page}
                  total={sourceList.filtered.length}
                  pageSize={LIST_PAGE_SIZE}
                  disabled={false}
                  onChange={sourceList.setPage}
                />
              </Panel>
            ),
          },
          {
            key: "hosts",
            label: "Hosts",
            children: (
              <Panel
                errorTitle="Could not load hosts"
                error={hostError}
                onRetry={() => void loadHosts()}
              >
                <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
                  <ListSearch label="Search hosts" value={hostQuery} onChange={(value) => { setHostQuery(value); hostList.setPage(1); }} />
                  <span className="text-xs tabular-nums text-fg-muted">
                    {hostList.filtered.length} of {hosts.length}
                  </span>
                  <Button
                    type="primary"
                    className="ml-auto"
                    onClick={() => openCreate("hosts")}
                  >
                    {`+ ${createLabel("hosts")}`}
                  </Button>
                </div>
                <Table<HostRow>
                  size="middle"
                  rowKey="id"
                  columns={withActions(
                    hostColumns,
                    (row) => openHostEdit(row),
                    (row) => testConnection("host", row.id),
                    (row) => confirmDelete("host", row.id, row.name),
                    testingKey,
                    "host",
                    probes,
                  )}
                  dataSource={hostList.visible}
                  loading={hostLoading}
                  pagination={false}
                  locale={{
                    emptyText: (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          <EmptyHint
                            title={
                              hostError
                                ? "Hosts could not be loaded"
                                : hostQuery.trim()
                                  ? "No hosts match this search"
                                  : "No hosts yet"
                            }
                            hint={
                              hostError
                                ? "Use Retry above to load them again."
                                : hostQuery.trim()
                                  ? "Clear the search to see every host."
                                  : "After you create one, reference it by name or id in ssh."
                            }
                          />
                        }
                      />
                    ),
                  }}
                />
                <ListPager
                  page={hostList.page}
                  total={hostList.filtered.length}
                  pageSize={LIST_PAGE_SIZE}
                  disabled={false}
                  onChange={hostList.setPage}
                />
              </Panel>
            ),
          },
          {
            key: "http",
            label: "HTTP connections",
            children: (
              <Panel
                errorTitle="Could not load HTTP connections"
                error={httpError}
                onRetry={() => void loadHttp()}
              >
                <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
                  <ListSearch
                    label="Search HTTP connections"
                    value={httpQuery}
                    onChange={(value) => { setHttpQuery(value); httpList.setPage(1); }}
                  />
                  <span className="text-xs tabular-nums text-fg-muted">
                    {httpList.filtered.length} of {httpConnections.length}
                  </span>
                  <Button
                    type="primary"
                    className="ml-auto"
                    onClick={() => openCreate("http")}
                  >
                    {`+ ${createLabel("http")}`}
                  </Button>
                </div>
                <Table<HttpConnectionRow>
                  size="middle"
                  rowKey="id"
                  columns={withActions(
                    httpColumns,
                    (row) => openHttpEdit(row),
                    (row) => testConnection("http", row.id),
                    (row) => confirmDelete("http", row.id, row.name),
                    testingKey,
                    "http",
                    probes,
                  )}
                  dataSource={httpList.visible}
                  loading={httpLoading}
                  pagination={false}
                  locale={{
                    emptyText: (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          <EmptyHint
                            title={
                              httpError
                                ? "HTTP connections could not be loaded"
                                : httpQuery.trim()
                                  ? "No HTTP connections match this search"
                                  : "No HTTP connections yet"
                            }
                            hint={
                              httpError
                                ? "Use Retry above to load them again."
                                : httpQuery.trim()
                                  ? "Clear the search to see every HTTP connection."
                                  : "After you create one, reference it by name or id in http."
                            }
                          />
                        }
                      />
                    ),
                  }}
                />
                <ListPager
                  page={httpList.page}
                  total={httpList.filtered.length}
                  pageSize={LIST_PAGE_SIZE}
                  disabled={false}
                  onChange={httpList.setPage}
                />
              </Panel>
            ),
          },
          {
            key: "smtp",
            label: "SMTP",
            children: (
              <Panel
                errorTitle="Could not load SMTP connections"
                error={smtpError}
                onRetry={() => void loadSmtp()}
              >
                <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
                  <ListSearch label="Search SMTP connections" value={smtpQuery} onChange={(value) => { setSmtpQuery(value); smtpList.setPage(1); }} />
                  <span className="text-xs tabular-nums text-fg-muted">
                    {smtpList.filtered.length} of {smtpConnections.length}
                  </span>
                  <Button
                    type="primary"
                    className="ml-auto"
                    onClick={() => openCreate("smtp")}
                  >
                    {`+ ${createLabel("smtp")}`}
                  </Button>
                </div>
                <Table<SmtpConnectionRow>
                  size="middle"
                  rowKey="id"
                  columns={withActions(
                    smtpColumns,
                    (row) => openSmtpEdit(row),
                    (row) => testConnection("smtp", row.id),
                    (row) => confirmDelete("smtp", row.id, row.name),
                    testingKey,
                    "smtp",
                    probes,
                  )}
                  dataSource={smtpList.visible}
                  loading={smtpLoading}
                  pagination={false}
                  locale={{
                    emptyText: (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          <EmptyHint
                            title={
                              smtpError
                                ? "SMTP connections could not be loaded"
                                : smtpQuery.trim()
                                  ? "No SMTP connections match this search"
                                  : "No SMTP connections yet"
                            }
                            hint={
                              smtpError
                                ? "Use Retry above to load them again."
                                : smtpQuery.trim()
                                  ? "Clear the search to see every SMTP connection."
                                  : "After you create one, reference it by name or id in send email."
                            }
                          />
                        }
                      />
                    ),
                  }}
                />
                <ListPager
                  page={smtpList.page}
                  total={smtpList.filtered.length}
                  pageSize={LIST_PAGE_SIZE}
                  disabled={false}
                  onChange={smtpList.setPage}
                />
              </Panel>
            ),
          },
        ]}
      />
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
                disabled={activeEditingId === null || activeSaving}
              >
                Test connection
              </Button>
              {activeEditingId === null ? (
                <span className="text-xs text-fg-muted">Save the connection once to run a probe.</span>
              ) : activeProbe.status !== "idle" ? (
                <ProbeBadge probe={activeProbe} />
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
              <FieldHint>{jdbcHelp(sourceDraft.driver)}</FieldHint>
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
    </>
  );
}

const sourceColumns: TableColumnsType<DataSourceRow> = [
  {
    title: "Connection",
    dataIndex: "name",
    render: (value: string, row) =>
      nameCell(value, [row.jdbc_url ?? "No JDBC URL", connectionAccess(row.username, row.has_password)]),
  },
  { title: "Driver", dataIndex: "driver", width: 120, render: (value: string | null) => driverLabel(value) },
  {
    title: "Extra",
    dataIndex: "extra",
    width: 130,
    ellipsis: true,
    render: (value: Record<string, unknown>) => extraSummary(value, "jdbc"),
  },
  { title: "Max concurrent", key: "max_concurrency", width: 110, render: (_value, row) => seatLimitLabel(row) },
];

const hostColumns: TableColumnsType<HostRow> = [
  {
    title: "Connection",
    dataIndex: "name",
    render: (value: string, row) =>
      nameCell(value, [`${row.hostname}:${row.port}`, connectionAccess(row.username, row.has_password)]),
  },
  { title: "Password", dataIndex: "has_password", width: 100, render: secretLabel },
  { title: "Private key", dataIndex: "has_private_key", width: 110, render: secretLabel },
  {
    title: "Extra",
    dataIndex: "extra",
    width: 130,
    ellipsis: true,
    render: (value: Record<string, unknown>) => extraSummary(value, "ssh"),
  },
  { title: "Max concurrent", key: "max_concurrency", width: 110, render: (_value, row) => seatLimitLabel(row) },
];

const httpColumns: TableColumnsType<HttpConnectionRow> = [
  {
    title: "Connection",
    dataIndex: "name",
    render: (value: string, row) =>
      nameCell(value, [row.base_url, connectionAccess(row.username, row.has_password)]),
  },
  { title: "Password", dataIndex: "has_password", width: 100, render: secretLabel },
  { title: "Max concurrent", key: "max_concurrency", width: 110, render: (_value, row) => seatLimitLabel(row) },
];

const smtpColumns: TableColumnsType<SmtpConnectionRow> = [
  {
    title: "Connection",
    dataIndex: "name",
    render: (value: string, row) =>
      nameCell(value, [`${row.host}:${row.port}`, `From ${row.from_address}`]),
  },
  { title: "Security", dataIndex: "security", width: 110, render: securityLabel },
  { title: "Password", dataIndex: "has_password", width: 100, render: secretLabel },
  { title: "Max concurrent", key: "max_concurrency", width: 110, render: (_value, row) => seatLimitLabel(row) },
];

function nameCell(name: string, lines: string[]) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="font-medium text-foreground">{name}</span>
      {lines.filter(Boolean).map((line, index) => (
        <span key={index} className="max-w-[28rem] truncate text-xs text-fg-muted">
          {line}
        </span>
      ))}
    </div>
  );
}

function connectionAccess(username: string | null, hasPassword: boolean): string {
  const user = username ? `User ${username}` : "No username";
  return `${user} · ${hasPassword ? "password stored" : "no password"}`;
}

function sheetTitle(kind: ConnectionKind | null, editing: boolean): string {
  if (kind === null) return "";
  switch (kind) {
    case "source":
      return editing ? "Edit data source" : "New data source";
    case "host":
      return editing ? "Edit host" : "New host";
    case "http":
      return editing ? "Edit HTTP connection" : "New HTTP connection";
    case "smtp":
      return editing ? "Edit SMTP connection" : "New SMTP connection";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function createLabel(tab: ConnectionTab): string {
  switch (tab) {
    case "sources":
      return "New data source";
    case "hosts":
      return "New host";
    case "http":
      return "New HTTP connection";
    case "smtp":
      return "New SMTP connection";
    default: {
      const unexpected: never = tab;
      return unexpected;
    }
  }
}

function Panel({
  errorTitle,
  error,
  onRetry,
  children,
}: {
  errorTitle: string;
  error: string | null;
  onRetry: () => void;
  children: ReactNode;
}) {
  return (
    <>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title={errorTitle}
          description={error}
          action={
            <Button size="small" onClick={onRetry}>
              Retry
            </Button>
          }
        />
      ) : null}
      <div
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        {children}
      </div>
    </>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>{label}</span>
      {children}
    </label>
  );
}

function FieldHint({ children }: { children: ReactNode }) {
  return <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>{children}</span>;
}

function securityLabel(value: SmtpSecurity) {
  switch (value) {
    case "starttls":
      return "STARTTLS";
    case "ssl":
      return "SSL/TLS";
    case "none":
      return "None";
    default: {
      const unexpected: never = value;
      return unexpected;
    }
  }
}

function secretLabel(present: boolean) {
  return present ? "Stored" : "Not set";
}

function parseSources(body: unknown): DataSourceRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: DataSourceRow[] = [];
  for (const item of body) {
    const row = readSource(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function parseHttpConnections(body: unknown): HttpConnectionRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: HttpConnectionRow[] = [];
  for (const item of body) {
    const row = readHttpConnection(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function readHttpConnection(item: unknown): HttpConnectionRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.name !== "string" ||
    typeof row.base_url !== "string" ||
    typeof row.has_password !== "boolean"
  ) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    base_url: row.base_url,
    username: optionalString(row.username),
    has_password: row.has_password,
    max_concurrency: optionalCount(row.max_concurrency),
    max_concurrency_default: optionalCount(row.max_concurrency_default),
  };
}

function connectionPath(kind: ConnectionKind, id: number): string {
  switch (kind) {
    case "source":
      return `/data-sources/${id}`;
    case "host":
      return `/hosts/${id}`;
    case "http":
      return `/http-connections/${id}`;
    case "smtp":
      return `/smtp-connections/${id}`;
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function connectionLabel(kind: ConnectionKind): string {
  switch (kind) {
    case "source":
      return "data source";
    case "host":
      return "host";
    case "http":
      return "HTTP connection";
    case "smtp":
      return "SMTP connection";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function connectionTitle(kind: ConnectionKind): string {
  switch (kind) {
    case "source":
      return "Data source";
    case "host":
      return "Host";
    case "http":
      return "HTTP connection";
    case "smtp":
      return "SMTP connection";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function parseSmtpConnections(body: unknown): SmtpConnectionRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: SmtpConnectionRow[] = [];
  for (const item of body) {
    const row = readSmtpConnection(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function readSmtpConnection(item: unknown): SmtpConnectionRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  const security = smtpSecurity(row.security);
  if (
    typeof row.id !== "number" ||
    typeof row.name !== "string" ||
    typeof row.host !== "string" ||
    typeof row.port !== "number" ||
    security === null ||
    typeof row.has_password !== "boolean" ||
    typeof row.from_address !== "string"
  ) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    security,
    username: optionalString(row.username),
    has_password: row.has_password,
    from_address: row.from_address,
    max_concurrency: optionalCount(row.max_concurrency),
    max_concurrency_default: optionalCount(row.max_concurrency_default),
  };
}

function smtpSecurity(value: unknown): SmtpSecurity | null {
  if (value === "starttls" || value === "ssl" || value === "none") return value;
  return null;
}

function parseHosts(body: unknown): HostRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: HostRow[] = [];
  for (const item of body) {
    const row = readHost(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function readSource(item: unknown): DataSourceRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.name !== "string") return null;
  return {
    id: row.id,
    name: row.name,
    jdbc_url: optionalString(row.jdbc_url),
    driver: optionalString(row.driver),
    username: optionalString(row.username),
    has_password: row.has_password === true,
    extra: readExtra(row.extra),
    max_concurrency: optionalCount(row.max_concurrency),
    max_concurrency_default: optionalCount(row.max_concurrency_default),
  };
}

function readHost(item: unknown): HostRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.name !== "string" ||
    typeof row.hostname !== "string" ||
    typeof row.port !== "number"
  ) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    port: row.port,
    username: optionalString(row.username),
    has_password: row.has_password === true,
    has_private_key: row.has_private_key === true,
    extra: readExtra(row.extra),
    max_concurrency: optionalCount(row.max_concurrency),
    max_concurrency_default: optionalCount(row.max_concurrency_default),
  };
}

function readExtra(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function extraSummary(extra: Record<string, unknown>, kind: ConnectionExtraKind): string {
  const keys = Object.keys(extra);
  if (keys.length === 0) return "Default";
  const parts: string[] = [];
  const timeout = readTimeout(extra);
  if (timeout !== null) parts.push(`${timeout}s timeout`);
  const ssl = readSsl(extra);
  switch (ssl) {
    case "on":
      parts.push("SSL on");
      break;
    case "off":
      parts.push("SSL off");
      break;
    case "default":
      break;
    case null:
      parts.push("SSL set");
      break;
    default: {
      const unexpected: never = ssl;
      return unexpected;
    }
  }
  if (readProxy(kind, extra) || hasStoredProxy(extra)) parts.push("proxy");
  const known = new Set(["connect_timeout", "timeout", "ssl", "proxy", "proxy_jump"]);
  const rest = keys.filter((key) => !known.has(key)).length;
  if (rest > 0) {
    parts.push(parts.length === 0 ? `${rest} ${rest === 1 ? "field" : "fields"}` : `+${rest}`);
  }
  return parts.length > 0 ? parts.join(", ") : "Default";
}

function hasStoredProxy(extra: Record<string, unknown>): boolean {
  return "proxy" in extra || "proxy_jump" in extra;
}

function optionalCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

function validSeatLimit(value: number | null): boolean {
  return value === null || (Number.isInteger(value) && value >= 1);
}

function seatLimitLabel(row: { max_concurrency: number | null; max_concurrency_default: number | null }) {
  if (row.max_concurrency !== null) return String(row.max_concurrency);
  return row.max_concurrency_default !== null ? `Default ${row.max_concurrency_default}` : "Default";
}

function SeatLimitField({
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

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function withActions<Row extends { id: number }>(
  columns: TableColumnsType<Row>,
  onEdit: (row: Row) => void,
  onTest: (row: Row) => void,
  onDelete: (row: Row) => void,
  testingKey: string | null,
  kind: ConnectionKind,
  probes: Record<string, ProbeState>,
): TableColumnsType<Row> {
  return [
    ...columns,
    {
      title: "Health",
      key: "health",
      width: 150,
      render: (_value: unknown, row) => (
        <ProbeBadge probe={probes[`${kind}:${row.id}`] ?? IDLE_PROBE} />
      ),
    },
    {
      title: "Actions",
      key: "actions",
      width: 168,
      render: (_value: unknown, row) => (
        <span style={{ display: "inline-flex", gap: 12 }}>
          <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => onEdit(row)}>
            Edit
          </Button>
          <Button
            type="link"
            size="small"
            style={{ paddingInline: 0 }}
            loading={testingKey === `${kind}:${row.id}`}
            onClick={() => onTest(row)}
          >
            Test
          </Button>
          <Button
            type="link"
            danger
            size="small"
            style={{ paddingInline: 0 }}
            onClick={() => onDelete(row)}
          >
            Delete
          </Button>
        </span>
      ),
    },
  ];
}

function ProbeBadge({ probe }: { probe: ProbeState }) {
  switch (probe.status) {
    case "testing":
      return (
        <Tag color="blue">
          <Loader2 className="size-3 animate-spin" /> Testing
        </Tag>
      );
    case "ok":
      return <Tag color="green">Healthy · {probe.latency} ms</Tag>;
    case "error":
      return (
        <Tag color="red" title={probe.error ?? "Probe failed"}>
          Failed{probe.latency !== null ? ` · ${probe.latency} ms` : ""}
        </Tag>
      );
    default:
      return <Tag>Not tested</Tag>;
  }
}

function referencedTaskMessage(detail: unknown): string | null {
  if (!detail || typeof detail !== "object" || !("tasks" in detail)) return null;
  const tasks = (detail as { tasks: unknown }).tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return null;
  const labels: string[] = [];
  for (const item of tasks) {
    if (!item || typeof item !== "object") return null;
    const row = item as { id?: unknown; name?: unknown };
    if (typeof row.id !== "number" || typeof row.name !== "string" || row.name.length === 0) {
      return null;
    }
    labels.push(`${row.name} (${row.id})`);
  }
  return `Still referenced by tasks, so it cannot be deleted: ${labels.join(", ")}`;
}

function probeError(error: string): string {
  if (error === "host has no password or private key") return "This host has no password or private key";
  if (error === "connection timed out") return "Connection timed out";
  if (error === "ssh is not available") return "ssh is not available on this machine";
  if (error === "ssh connection failed" || error === "connection failed") return "Connection failed";
  return error;
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    const blocked = referencedTaskMessage(detail);
    if (blocked) return blocked;
    if (typeof detail === "string" && detail.length > 0) {
      if (detail.includes("jdbc:<subprotocol>")) return "JDBC URL must look like jdbc:<subprotocol>:<address>";
      return detail;
    }
    if (Array.isArray(detail)) {
      const first = detail[0];
      if (first && typeof first === "object" && "msg" in first && typeof first.msg === "string") {
        const msg = first.msg.replace(/^Value error,\s*/, "");
        if (msg.includes("jdbc:<subprotocol>")) return "JDBC URL must look like jdbc:<subprotocol>:<address>";
        return msg;
      }
    }
  }
  return `Request failed (${status})`;
}
