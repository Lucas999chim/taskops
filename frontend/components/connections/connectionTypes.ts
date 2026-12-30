export const LIST_PAGE_SIZE = 15;

export type TeamOption = {
  id: number;
  name: string;
};

export type DataSourceRow = {
  id: number;
  name: string;
  jdbc_url: string | null;
  driver: string | null;
  username: string | null;
  has_password: boolean;
  extra: Record<string, unknown>;
  max_concurrency: number | null;
  max_concurrency_default: number | null;
  team_id: number | null;
  team_name: string | null;
};

export type HostRow = {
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
  team_id: number | null;
  team_name: string | null;
};

export type SourceDraft = {
  name: string;
  jdbc_url: string;
  driver: string;
  username: string;
  password: string;
  extraText: string;
  maxConcurrency: number | null;
  teamId: number | null;
};

export type HttpConnectionRow = {
  id: number;
  name: string;
  base_url: string;
  username: string | null;
  has_password: boolean;
  max_concurrency: number | null;
  max_concurrency_default: number | null;
  team_id: number | null;
  team_name: string | null;
};

export type HostDraft = {
  name: string;
  hostname: string;
  port: number | null;
  username: string;
  password: string;
  private_key: string;
  extraText: string;
  maxConcurrency: number | null;
  teamId: number | null;
};

export const emptySource = (): SourceDraft => ({
  name: "",
  jdbc_url: "",
  driver: "postgresql",
  username: "",
  password: "",
  extraText: "{}",
  maxConcurrency: null,
  teamId: null,
});

export type HttpDraft = {
  name: string;
  base_url: string;
  username: string;
  password: string;
  maxConcurrency: number | null;
  teamId: number | null;
};

export type SmtpSecurity = "starttls" | "ssl" | "none";

export type SmtpConnectionRow = {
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
  team_id: number | null;
  team_name: string | null;
};

export type SmtpDraft = {
  name: string;
  host: string;
  port: number | null;
  security: SmtpSecurity;
  username: string;
  password: string;
  fromAddress: string;
  maxConcurrency: number | null;
  teamId: number | null;
};

export type ConnectionKind = "source" | "host" | "http" | "smtp";

export type ConnectionTab = "sources" | "hosts" | "http" | "smtp";

export type ConnectionFilter = "all" | ConnectionTab;

export type UnifiedConnectionRow = {
  key: string;
  kind: ConnectionKind;
  id: number;
  name: string;
  badgeLabel: string;
  badgeColor: "blue" | "gold" | "green" | "orange" | "volcano" | "default";
  target: string;
  secondary: string;
  team_id: number | null;
  team_name: string | null;
  searchText: string;
  raw: DataSourceRow | HostRow | HttpConnectionRow | SmtpConnectionRow;
};

export type ProbeState = {
  status: "idle" | "testing" | "ok" | "error";
  latency: number | null;
  error: string | null;
};

export const IDLE_PROBE: ProbeState = { status: "idle", latency: null, error: null };

export const emptyHttp = (): HttpDraft => ({
  name: "",
  base_url: "",
  username: "",
  password: "",
  maxConcurrency: null,
  teamId: null,
});

export const emptySmtp = (): SmtpDraft => ({
  name: "",
  host: "",
  port: 587,
  security: "starttls",
  username: "",
  password: "",
  fromAddress: "",
  maxConcurrency: null,
  teamId: null,
});

export const emptyHost = (): HostDraft => ({
  name: "",
  hostname: "",
  port: 22,
  username: "",
  password: "",
  private_key: "",
  extraText: "{}",
  maxConcurrency: null,
  teamId: null,
});

export const CONNECTION_TABS = ["sources", "hosts", "http", "smtp"] as const;

export const CONNECTION_FILTERS = ["all", "sources", "hosts", "http", "smtp"] as const;

export const CONNECTION_FILTER_ALIASES = {
  "data-sources": "sources",
} as const satisfies Record<string, ConnectionFilter>;

export type ConnectionType = (typeof CONNECTION_TABS)[number];

export const CONNECTION_TYPE_QUERY_KEY = "type";
export const CONNECTION_LEGACY_TAB_QUERY_KEY = "tab";

function isConnectionType(value: string): value is ConnectionType {
  return (CONNECTION_TABS as readonly string[]).includes(value);
}

/**
 * Read the Type multi-select from `?type=` (repeated or comma-separated).
 * Legacy `?tab=smtp` / `?tab=http` bookmarks and the `data-sources` alias
 * still seed the same filter when no `type` query is present.
 */
export function connectionTypesFromSearch(search: string): ConnectionType[] {
  const params = new URLSearchParams(search);
  if (params.has(CONNECTION_TYPE_QUERY_KEY)) {
    const values = params
      .getAll(CONNECTION_TYPE_QUERY_KEY)
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(isConnectionType);
    return Array.from(new Set(values));
  }
  const tab = params.get(CONNECTION_LEGACY_TAB_QUERY_KEY);
  if (tab === null) return [];
  if (isConnectionType(tab)) return [tab];
  const alias = (CONNECTION_FILTER_ALIASES as Record<string, ConnectionFilter>)[tab];
  return alias && isConnectionType(alias) ? [alias] : [];
}

/** Build the URL for a Type[] selection, dropping legacy `?tab=` and never writing `?tab=all`. */
export function connectionTypesUrl(href: string, types: readonly string[]): string {
  const url = new URL(href);
  url.searchParams.delete(CONNECTION_LEGACY_TAB_QUERY_KEY);
  url.searchParams.delete(CONNECTION_TYPE_QUERY_KEY);
  for (const type of Array.from(new Set(types))) {
    if (isConnectionType(type)) url.searchParams.append(CONNECTION_TYPE_QUERY_KEY, type);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}