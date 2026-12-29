"use client";

import { Download, Paperclip } from "lucide-react";

import { EmptyHint } from "@/components/EmptyHint";
import { Alert, Button, Empty, Typography } from "@/components/ui/kit";
import { apiUrl } from "@/lib/api";
import { formatMacauCompact } from "@/lib/runDisplay";
import { cn } from "@/lib/utils";

export type RunArtifact = {
  path: string;
  name: string;
  size_bytes: number;
  content_type: string;
  modified_at: string;
  producer_node_id: string | null;
  producer_node_name: string | null;
};

export type RunArtifactsData = {
  artifacts: RunArtifact[];
  truncated: boolean;
};

export function artifactDownloadUrl(runId: string | number, path: string): string {
  const encodedPath = path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return apiUrl(`/runs/${encodeURIComponent(String(runId))}/artifacts/${encodedPath}`);
}

export function formatArtifactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(1)} ${units[index]}`;
}

function producerName(artifact: RunArtifact): string | null {
  const name = artifact.producer_node_name?.trim();
  if (name) return name;
  const id = artifact.producer_node_id?.trim();
  return id ? id : null;
}

function producerTitle(artifact: RunArtifact): string | undefined {
  const id = artifact.producer_node_id?.trim();
  return id ? `Produced by node ${id}` : undefined;
}

export function parseRunArtifacts(body: unknown): RunArtifactsData | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.artifacts)) return null;
  const artifacts: RunArtifact[] = [];
  for (const item of record.artifacts) {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    if (
      typeof row.path !== "string" ||
      typeof row.name !== "string" ||
      typeof row.size_bytes !== "number" ||
      !Number.isFinite(row.size_bytes) ||
      typeof row.content_type !== "string" ||
      typeof row.modified_at !== "string"
    ) {
      return null;
    }
    artifacts.push({
      path: row.path,
      name: row.name,
      size_bytes: row.size_bytes,
      content_type: row.content_type,
      modified_at: row.modified_at,
      producer_node_id: typeof row.producer_node_id === "string" ? row.producer_node_id : null,
      producer_node_name: typeof row.producer_node_name === "string" ? row.producer_node_name : null,
    });
  }
  return { artifacts, truncated: record.truncated === true };
}

export function ProducerBadge({
  artifact,
  testId = "artifact-producer",
}: {
  artifact: RunArtifact;
  testId?: string;
}) {
  const name = producerName(artifact);
  if (name === null) {
    return (
      <span
        className="run-artifacts__producer-none"
        data-testid="artifact-producer-empty"
        title="No producer recorded for this file"
      >
        —
      </span>
    );
  }
  return (
    <span
      className="run-artifacts__producer-badge"
      data-testid={testId}
      title={producerTitle(artifact)}
    >
      {name}
    </span>
  );
}

export function RunArtifactsBar({
  runId,
  artifacts,
  truncated = false,
  standalone = false,
}: {
  runId: string | number;
  artifacts: RunArtifact[];
  truncated?: boolean;
  standalone?: boolean;
}) {
  if (artifacts.length === 0) return null;
  return (
    <div
      data-testid="console-artifacts-bar"
      className={cn(
        "flex flex-wrap items-center gap-2 px-3 py-2",
        standalone
          ? "run-detail-artifacts-bar rounded-lg border border-border bg-surface"
          : "border-t border-border bg-surface-2/40",
      )}
    >
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-fg-secondary">
        <Paperclip className="size-3.5" aria-hidden="true" />
        Run Artifacts
      </span>
      <span className="text-[11px] tabular-nums text-fg-muted">
        {artifacts.length}
        {truncated ? "+" : ""}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {artifacts.map((artifact) => {
          const displayName = artifact.path !== artifact.name ? artifact.path : artifact.name;
          const nodeName = producerName(artifact);
          return (
            <a
              key={artifact.path}
              href={artifactDownloadUrl(runId, artifact.path)}
              download={artifact.name}
              data-testid="console-artifact-link"
              aria-label={`Download ${artifact.path}`}
              className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <span className="max-w-[260px] truncate" title={artifact.path}>
                {displayName}
              </span>
              <span className="shrink-0 text-[11px] font-normal tabular-nums text-fg-muted">
                {formatArtifactSize(artifact.size_bytes)}
              </span>
              {nodeName !== null ? (
                <span
                  className="run-artifacts__producer-badge shrink-0"
                  data-testid="artifact-producer-badge"
                  title={producerTitle(artifact)}
                >
                  {nodeName}
                </span>
              ) : null}
              <Download className="size-3 shrink-0 text-fg-secondary" aria-hidden="true" />
            </a>
          );
        })}
      </div>
    </div>
  );
}

export function RunArtifactsPanel({
  runId,
  artifacts,
  loading,
  error,
  truncated,
  onRetry,
  emptyTitle = "No artifacts",
  emptyHint = "Files written to this run's shared folder during execution appear here with a Download button.",
}: {
  runId: string | number;
  artifacts: RunArtifact[];
  loading: boolean;
  error: string | null;
  truncated: boolean;
  onRetry?: () => void;
  emptyTitle?: string;
  emptyHint?: string;
}) {
  return (
    <div className="run-artifacts" data-testid="run-artifacts">
      {error ? (
        <Alert
          type="error"
          showIcon
          title={error}
          style={{ marginBottom: 8 }}
          action={
            onRetry ? (
              <Button size="small" onClick={onRetry}>
                Retry
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {truncated && !error ? (
        <Typography.Paragraph type="secondary" className="run-artifacts__note">
          {`Showing the first ${artifacts.length} artifacts. Download what you need or narrow the files written by the task.`}
        </Typography.Paragraph>
      ) : null}
      {loading && artifacts.length === 0 && !error ? (
        <Typography.Paragraph type="secondary" className="run-artifacts__note">
          Reading artifacts
        </Typography.Paragraph>
      ) : null}
      {!loading && !error && artifacts.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<EmptyHint title={emptyTitle} hint={emptyHint} />}
        />
      ) : null}
      {artifacts.length > 0 ? (
        <div className="run-artifacts__table-wrap">
          <table className="run-artifacts__table">
            <thead>
              <tr>
                <th>Artifact</th>
                <th>Produced by</th>
                <th>Size</th>
                <th>Modified</th>
                <th>Download</th>
              </tr>
            </thead>
            <tbody>
              {artifacts.map((artifact) => (
                <tr key={artifact.path} data-testid="artifact-row">
                  <td>
                    <div className="run-artifacts__file">
                      <span className="run-artifacts__path">{artifact.path}</span>
                      {artifact.path !== artifact.name ? (
                        <span className="run-artifacts__name">{artifact.name}</span>
                      ) : null}
                    </div>
                  </td>
                  <td className="run-artifacts__producer" data-label="Produced by">
                    <ProducerBadge artifact={artifact} />
                  </td>
                  <td className="run-artifacts__size" data-label="Size">
                    {formatArtifactSize(artifact.size_bytes)}
                  </td>
                  <td className="run-artifacts__modified" data-label="Modified">
                    {formatMacauCompact(artifact.modified_at)}
                  </td>
                  <td>
                    <a
                      className="run-artifacts__download"
                      href={artifactDownloadUrl(runId, artifact.path)}
                      download={artifact.name}
                      aria-label={`Download ${artifact.path}`}
                    >
                      <Download aria-hidden="true" />
                      Download
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
