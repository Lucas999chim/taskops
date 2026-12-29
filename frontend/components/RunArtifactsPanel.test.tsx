import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  RunArtifactsBar,
  RunArtifactsPanel,
  artifactDownloadUrl,
  formatArtifactSize,
  parseRunArtifacts,
  type RunArtifact,
} from "@/components/RunArtifactsPanel";

const ARTIFACTS: RunArtifact[] = [
  {
    path: "reports/orders 2026.xlsx",
    name: "orders 2026.xlsx",
    size_bytes: 12698,
    content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    modified_at: "2026-12-20T10:00:00Z",
    producer_node_id: "export",
    producer_node_name: "Export Orders",
  },
  {
    path: "export-1.csv",
    name: "export-1.csv",
    size_bytes: 512,
    content_type: "text/csv",
    modified_at: "2026-12-20T10:01:02Z",
    producer_node_id: null,
    producer_node_name: null,
  },
];

describe("RunArtifactsPanel helpers", () => {
  it("formats byte sizes in human-readable units", () => {
    expect(formatArtifactSize(0)).toBe("0 B");
    expect(formatArtifactSize(512)).toBe("512 B");
    expect(formatArtifactSize(12698)).toBe("12.4 KB");
    expect(formatArtifactSize(1024 * 1024)).toBe("1.0 MB");
    expect(formatArtifactSize(1024 * 1024 * 1024 * 2.5)).toBe("2.5 GB");
    expect(formatArtifactSize(-1)).toBe("—");
  });

  it("builds encoded same-origin BFF download URLs", () => {
    expect(artifactDownloadUrl(7, "reports/orders 2026.xlsx")).toBe(
      "/api/runs/7/artifacts/reports/orders%202026.xlsx",
    );
    expect(artifactDownloadUrl("9", "export-1.csv")).toBe(
      "/api/runs/9/artifacts/export-1.csv",
    );
  });

  it("parses artifact list responses and rejects malformed rows", () => {
    expect(
      parseRunArtifacts({ run_id: 7, artifacts: ARTIFACTS, truncated: true }),
    ).toEqual({ artifacts: ARTIFACTS, truncated: true });
    expect(parseRunArtifacts({ artifacts: "nope" })).toBeNull();
    expect(
      parseRunArtifacts({ artifacts: [{ path: "a.csv", name: "a.csv" }] }),
    ).toBeNull();
    expect(parseRunArtifacts({ artifacts: [] })).toEqual({
      artifacts: [],
      truncated: false,
    });
  });

  it("normalizes legacy rows without producer fields to null", () => {
    const legacy = {
      artifacts: [
        {
          path: "legacy.csv",
          name: "legacy.csv",
          size_bytes: 12,
          content_type: "text/csv",
          modified_at: "2026-12-20T10:01:02Z",
        },
      ],
      truncated: false,
    };
    expect(parseRunArtifacts(legacy)).toEqual({
      artifacts: [
        {
          path: "legacy.csv",
          name: "legacy.csv",
          size_bytes: 12,
          content_type: "text/csv",
          modified_at: "2026-12-20T10:01:02Z",
          producer_node_id: null,
          producer_node_name: null,
        },
      ],
      truncated: false,
    });
  });
});

describe("RunArtifactsPanel rendering", () => {
  it("renders path, name, size, modified time, and a download link", () => {
    const html = renderToStaticMarkup(
      <RunArtifactsPanel
        runId={7}
        artifacts={ARTIFACTS}
        loading={false}
        error={null}
        truncated={false}
      />,
    );
    expect(html).toContain("reports/orders 2026.xlsx");
    expect(html).toContain("orders 2026.xlsx");
    expect(html).toContain("12.4 KB");
    expect(html).toContain("512 B");
    expect(html).toContain("2026-12-20 18:00:00");
    expect(html).toContain("2026-12-20 18:01:02");
    expect(html).toContain(
      'href="/api/runs/7/artifacts/reports/orders%202026.xlsx"',
    );
    expect(html).toContain('download="export-1.csv"');
    expect(html).toContain("Download");
  });

  it("labels size and modified cells for the stacked mobile card layout", () => {
    const html = renderToStaticMarkup(
      <RunArtifactsPanel
        runId={7}
        artifacts={ARTIFACTS}
        loading={false}
        error={null}
        truncated={false}
      />,
    );
    expect(html).toContain('class="run-artifacts__table-wrap"');
    expect(html).toContain('class="run-artifacts__size" data-label="Size"');
    expect(html).toContain('class="run-artifacts__modified" data-label="Modified"');
  });

  it("shows the producer badge and a calm dash for legacy artifacts", () => {
    const html = renderToStaticMarkup(
      <RunArtifactsPanel
        runId={7}
        artifacts={ARTIFACTS}
        loading={false}
        error={null}
        truncated={false}
      />,
    );
    expect(html).toContain("Produced by");
    expect(html).toContain("Export Orders");
    expect(html).toContain('title="Produced by node export"');
    expect(html).toContain('data-testid="artifact-producer-empty"');
    expect(html).not.toContain("Unattributed");
  });

  it("renders the bottom download bar with a producer badge per attributed file", () => {
    const html = renderToStaticMarkup(
      <RunArtifactsBar runId={7} artifacts={ARTIFACTS} standalone />,
    );
    expect(html).toContain('data-testid="console-artifacts-bar"');
    expect(html).toContain('data-testid="console-artifact-link"');
    expect(html).toContain("Export Orders");
    expect(html).toContain('data-testid="artifact-producer-badge"');
    expect((html.match(/data-testid="console-artifact-link"/g) ?? []).length).toBe(2);
    expect((html.match(/data-testid="artifact-producer-badge"/g) ?? []).length).toBe(1);
    expect(html).not.toContain('data-testid="artifact-producer-badge">null');
  });

  it("shows a clean empty state when the run produced no files", () => {
    const html = renderToStaticMarkup(
      <RunArtifactsPanel
        runId={7}
        artifacts={[]}
        loading={false}
        error={null}
        truncated={false}
      />,
    );
    expect(html).toContain("No artifacts");
    expect(html).not.toContain("artifact-row");
  });
});
