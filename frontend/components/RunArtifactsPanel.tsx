"use client";

import { Download } from "lucide-react";

import { EmptyHint } from "@/components/EmptyHint";
import { Alert, Button, Empty, Typography } from "@/components/ui/kit";
import { apiUrl } from "@/lib/api";
import { formatMacauCompact } from "@/lib/runDisplay";

export type RunArtifact = {
  path: string;
  name: string;
  size_bytes: number;
  content_type: string;
  modified_at: string;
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
    });
  }
  return { artifacts, truncated: record.truncated === true };
}

export function RunArtifactsPanel({
  runId,
  artifacts,
  loading,
  error,
  truncated,
  onRetry,
}: {
  runId: string | number;
  artifacts: RunArtifact[];
  loading: boolean;
  error: string | null;
  truncated: boolean;
  onRetry?: () => void;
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
          description={
            <EmptyHint
              title="No artifacts"
              hint="Files written to this run's shared folder during execution appear here with a Download button."
            />
          }
        />
      ) : null}
      {artifacts.length > 0 ? (
        <div className="run-artifacts__table-wrap">
          <table className="run-artifacts__table">
            <thead>
              <tr>
                <th>Artifact</th>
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
