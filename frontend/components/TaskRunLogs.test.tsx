// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TaskRunLogs } from "@/components/TaskRunLogs";
import type { RunLogNode, RunLogs } from "@/lib/taskWorkspace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function node(overrides: Partial<RunLogNode> & { node_id: string; log: string }): RunLogNode {
  return {
    label: overrides.node_id,
    operator_type: "bash",
    attempt_id: 11,
    attempt_number: 1,
    retry_index: 0,
    status: "success",
    started_at: "2026-12-20T10:00:01Z",
    finished_at: "2026-12-20T10:00:02Z",
    duration_ms: 1000,
    error: null,
    log_truncated: false,
    log_omitted: false,
    log_bytes: overrides.log.length,
    failure_cause: null,
    ...overrides,
  };
}

function sampleLogs(): RunLogs {
  return {
    run_id: 7,
    dag_id: 3,
    dag_name: "demo",
    status: "failed",
    version: 1,
    created_at: "2026-12-20T10:00:00Z",
    started_at: "2026-12-20T10:00:01Z",
    finished_at: "2026-12-20T10:00:05Z",
    updated_at: "2026-12-20T10:00:05Z",
    can_view_technical_logs: true,
    view: "all",
    nodes: [
      node({
        node_id: "say",
        label: "say-hi",
        log: [
          "[2026-12-20T10:00:01.000Z] INFO - started bash",
          "[2026-12-20T10:00:01.100Z] INFO - Needle one",
          "[2026-12-20T10:00:01.200Z] INFO - nothing in this line",
          "[2026-12-20T10:00:01.300Z] INFO - needle two and NEEDLE three",
        ].join("\n") + "\n",
      }),
      node({
        node_id: "fail",
        label: "fail-step",
        status: "failed",
        error: "exit 1",
        log: [
          "[2026-12-20T10:00:02.000Z] INFO - started bash",
          "[2026-12-20T10:00:02.100Z] INFO - booting",
          "[2026-12-20T10:00:02.200Z] WARN - retrying soon",
          "[2026-12-20T10:00:02.300Z] ERROR - bash exited with code 1",
          "[2026-12-20T10:00:02.400Z] INFO - Traceback (most recent call last):",
          "[2026-12-20T10:00:02.500Z] INFO - child failed with exit code 2",
          "[2026-12-20T10:00:02.600Z] INFO - all good now",
        ].join("\n") + "\n",
      }),
    ],
  };
}

function flush() {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("TaskRunLogs search", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  async function render(
    logs: RunLogs | null = sampleLogs(),
    runId: number | null = 7,
    artifacts?: Array<{
      path: string;
      name: string;
      size_bytes: number;
      content_type: string;
      modified_at: string;
      producer_node_id: string | null;
      producer_node_name: string | null;
    }>,
    artifactsTruncated?: boolean,
    hideNodeIdentity = false,
  ) {
    act(() => {
      root.render(
        <TaskRunLogs
          runId={runId}
          logs={logs}
          loading={false}
          error={null}
          onRetry={() => undefined}
          artifacts={artifacts}
          artifactsTruncated={artifactsTruncated}
          hideNodeIdentity={hideNodeIdentity}
        />,
      );
    });
    await flush();
  }

  function searchInput(): HTMLInputElement {
    const input = container.querySelector<HTMLInputElement>('[data-testid="log-search-input"]');
    expect(input).not.toBeNull();
    return input!;
  }

  function countText(): string {
    return (
      container.querySelector('[data-testid="log-search-count"]')?.textContent?.trim() ?? ""
    );
  }

  function activeMarks(): Element[] {
    return Array.from(container.querySelectorAll('[data-log-match-active="true"]'));
  }

  it("highlights keyword matches, shows the count, and navigates with buttons and keys", async () => {
    await render();
    // All nodes start expanded by default.
    expect(container.textContent).toContain("Needle one");
    expect(countText()).toBe("0 / 0");

    const input = searchInput();
    act(() => setInputValue(input, "needle"));
    await flush();

    expect(countText()).toBe("1 / 3");
    expect(container.textContent).toContain("Needle one");
    const marks = Array.from(container.querySelectorAll("mark.log-match"));
    expect(marks.map((mark) => mark.textContent)).toEqual(["Needle", "needle", "NEEDLE"]);
    expect(activeMarks().map((mark) => mark.getAttribute("data-log-match"))).toEqual(["0"]);

    const next = container.querySelector<HTMLButtonElement>('[data-testid="log-search-next"]')!;
    const prev = container.querySelector<HTMLButtonElement>('[data-testid="log-search-prev"]')!;
    act(() => next.click());
    expect(countText()).toBe("2 / 3");
    expect(activeMarks().map((mark) => mark.getAttribute("data-log-match"))).toEqual(["1"]);

    act(() => next.click());
    expect(countText()).toBe("3 / 3");
    act(() => next.click());
    expect(countText()).toBe("1 / 3");
    act(() => prev.click());
    expect(countText()).toBe("3 / 3");

    // Enter advances and Shift+Enter goes back.
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(countText()).toBe("1 / 3");
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
    });
    expect(countText()).toBe("3 / 3");

    // A keyword with no occurrence reports 0 / 0 and leaves no marks.
    act(() => setInputValue(input, "absent-token"));
    await flush();
    expect(countText()).toBe("0 / 0");
    expect(container.querySelectorAll("mark.log-match")).toHaveLength(0);
  });

  it("Errors only filters to error lines and Next error cycles through them", async () => {
    await render();
    const errorsOnly = container.querySelector<HTMLButtonElement>(
      '[data-testid="log-errors-only"]',
    )!;
    const nextError = container.querySelector<HTMLButtonElement>(
      '[data-testid="log-next-error"]',
    )!;
    expect(container.querySelector('[data-testid="log-error-count"]')?.textContent).toBe(
      "3 errors",
    );

    act(() => errorsOnly.click());
    await flush();

    expect(errorsOnly.getAttribute("aria-pressed")).toBe("true");
    const rows = Array.from(container.querySelectorAll("[data-log-line]"));
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.getAttribute("data-log-error") === "true")).toBe(true);
    expect(rows[0].getAttribute("data-log-line")).toBe("fail:3");
    expect(rows[0].getAttribute("data-log-error-active")).toBe("true");
    expect(container.textContent).not.toContain("booting");
    expect(container.textContent).not.toContain("all good now");

    act(() => nextError.click());
    expect(
      container.querySelector('[data-log-error-active="true"]')?.getAttribute("data-log-line"),
    ).toBe("fail:4");
    act(() => nextError.click());
    expect(
      container.querySelector('[data-log-error-active="true"]')?.getAttribute("data-log-line"),
    ).toBe("fail:5");
    act(() => nextError.click());
    expect(
      container.querySelector('[data-log-error-active="true"]')?.getAttribute("data-log-line"),
    ).toBe("fail:3");

    // Turning Errors only off restores every line and clears the filter state.
    act(() => errorsOnly.click());
    await flush();
    expect(errorsOnly.getAttribute("aria-pressed")).toBe("false");
    // Both expanded nodes show all their log lines (4 + 7 = 11).
    expect(container.querySelectorAll("[data-log-line]")).toHaveLength(11);
    expect(container.textContent).toContain("booting");
  });

  it("keeps the active error highlight while editing or clearing the query in Errors only mode", async () => {
    await render();
    const input = searchInput();
    const errorsOnly = container.querySelector<HTMLButtonElement>(
      '[data-testid="log-errors-only"]',
    )!;
    const nextError = container.querySelector<HTMLButtonElement>(
      '[data-testid="log-next-error"]',
    )!;

    act(() => errorsOnly.click());
    await flush();
    act(() => nextError.click());
    act(() => nextError.click());
    expect(
      container.querySelector('[data-log-error-active="true"]')?.getAttribute("data-log-line"),
    ).toBe("fail:5");

    // Editing the query to a value with matches keeps the selected error highlighted.
    act(() => setInputValue(input, "exit"));
    await flush();
    expect(countText()).toBe("1 / 2");
    expect(
      container.querySelector('[data-log-error-active="true"]')?.getAttribute("data-log-line"),
    ).toBe("fail:5");

    // Clearing the query also keeps the highlight.
    act(() => setInputValue(input, ""));
    await flush();
    expect(countText()).toBe("0 / 0");
    expect(
      container.querySelector('[data-log-error-active="true"]')?.getAttribute("data-log-line"),
    ).toBe("fail:5");

    // A non-empty query with zero matches clears the error highlight.
    act(() => setInputValue(input, "no-such-token"));
    await flush();
    expect(container.querySelector('[data-log-error-active="true"]')).toBeNull();

    // Selecting an error again and turning Errors only off clears it.
    act(() => nextError.click());
    expect(
      container.querySelector('[data-log-error-active="true"]')?.getAttribute("data-log-line"),
    ).not.toBeNull();
    act(() => errorsOnly.click());
    await flush();
    expect(container.querySelector('[data-log-error-active="true"]')).toBeNull();
  });

  it("keeps the search state and counts accurate across live polling and node filtering", async () => {
    await render();
    const input = searchInput();
    act(() => setInputValue(input, "needle"));
    await flush();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="log-search-next"]')!.click());
    expect(countText()).toBe("2 / 3");

    // Polling appends new log lines: the active match stays put and the total grows.
    const updated = sampleLogs();
    updated.updated_at = "2026-12-20T10:00:06Z";
    updated.nodes[0] = {
      ...updated.nodes[0],
      log:
        updated.nodes[0].log +
        "[2026-12-20T10:00:01.400Z] INFO - more needle and needle\n",
    };
    await render(updated);
    expect(countText()).toBe("2 / 5");
    expect(activeMarks().map((mark) => mark.getAttribute("data-log-match"))).toEqual(["1"]);

    // Node filter still narrows the console and the search follows the visible node.
    const filter = container.querySelector<HTMLButtonElement>('button[aria-label="Node filter"]')!;
    act(() => filter.click());
    await flush();
    const option = Array.from(document.querySelectorAll('[role="option"]')).find((row) =>
      row.textContent?.includes("fail-step"),
    );
    expect(option).toBeTruthy();
    act(() => (option as HTMLElement).click());
    await flush();
    expect(container.textContent).not.toContain("Needle one");
    expect(container.textContent).toContain("booting");
    expect(countText()).toBe("0 / 0");
  });

  it("keeps a manually collapsed node closed across polls and renders Run Artifacts only when present", async () => {
    await render();
    expect(container.querySelector('[data-testid="console-artifacts-bar"]')).toBeNull();

    const sayHeader = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("say-hi"),
    )!;
    expect(sayHeader.getAttribute("aria-expanded")).toBe("true");
    act(() => sayHeader.click());
    await flush();
    expect(sayHeader.getAttribute("aria-expanded")).toBe("false");

    const updated = sampleLogs();
    updated.updated_at = "2026-12-20T10:00:07Z";
    await render(updated, 7, [
      {
        path: "exports/report.csv",
        name: "report.csv",
        size_bytes: 2048,
        content_type: "text/csv",
        modified_at: "2026-12-20T10:00:06Z",
        producer_node_id: "export",
        producer_node_name: "Export Orders",
      },
    ]);
    expect(sayHeader.getAttribute("aria-expanded")).toBe("false");

    const bar = container.querySelector('[data-testid="console-artifacts-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain("Run Artifacts");
    expect(bar?.textContent).toContain("exports/report.csv");
    expect(bar?.textContent).toContain("2.0 KB");
    const link = bar?.querySelector<HTMLAnchorElement>('[data-testid="console-artifact-link"]');
    expect(link?.getAttribute("href")).toBe("/api/runs/7/artifacts/exports/report.csv");
    expect(link?.getAttribute("download")).toBe("report.csv");
    expect(link?.querySelector('[data-testid="artifact-producer-badge"]')?.textContent).toBe(
      "Export Orders",
    );
  });

  it("disables search controls when no run is selected", async () => {
    await render(null, null);
    expect(searchInput().disabled).toBe(true);
    const errorsOnly = container.querySelector<HTMLButtonElement>(
      '[data-testid="log-errors-only"]',
    )!;
    expect(errorsOnly.disabled).toBe(true);
    expect(countText()).toBe("0 / 0");
  });

  it("hides technical logs and toggle for Runners while showing statuses and safe failure notices", async () => {
    const runnerLogs: RunLogs = {
      ...sampleLogs(),
      can_view_technical_logs: false,
      view: "output",
      nodes: [
        node({
          node_id: "py",
          label: "Python step",
          operator_type: "python",
          status: "success",
          duration_ms: 1200,
          log: [
            "[2026-12-20T10:00:01.000Z] INFO - started python",
            "[2026-12-20T10:00:01.100Z] INFO [USER] - Exported 42 rows",
            "[2026-12-20T10:00:01.200Z] INFO - internal secret host",
          ].join("\n") + "\n",
        }),
        node({
          node_id: "sql_ok",
          label: "SQL step",
          operator_type: "sql_execute",
          status: "success",
          duration_ms: 500,
          log: "[2026-12-20T10:00:02.000Z] INFO - SELECT * FROM secret_table\n",
        }),
        node({
          node_id: "sql_fail",
          label: "SQL fail",
          operator_type: "sql_execute",
          status: "failed",
          duration_ms: 800,
          error: "Node failed. Contact the task editor or an administrator for technical details.",
          log: "[2026-12-20T10:00:03.000Z] ERROR - Traceback: leaked SQL\n",
        }),
      ],
    };
    await render(runnerLogs, 7);
    expect(container.querySelector('[data-testid="log-view-all"]')).toBeNull();
    expect(container.querySelector('[data-testid="log-view-output"]')).toBeNull();
    expect(container.textContent).toContain("Exported 42 rows");
    expect(container.textContent).not.toContain("[USER]");
    expect(container.textContent).not.toContain("started python");
    expect(container.textContent).not.toContain("internal secret host");
    expect(container.textContent).not.toContain("SELECT * FROM secret_table");
    expect(container.textContent).not.toContain("Traceback: leaked SQL");
    expect(container.textContent).toContain("SQL step");
    expect(container.textContent).toContain("SQL fail");
    expect(container.textContent).toContain("No printed output");
    expect(
      container.querySelector('[data-testid="log-node-failed-notice-sql_fail"]')?.textContent,
    ).toContain("Node failed. Contact the task editor or an administrator for technical details.");
    expect(
      container.querySelector('[data-testid="log-node-sql_fail"] > button')?.textContent,
    ).not.toContain("technical details.");
    expect(container.textContent).not.toContain("technical logs.");
  });

  it("resets manually collapsed nodes when switching runId", async () => {
    await render(sampleLogs(), 7);
    const sayHeader = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("say-hi"),
    )!;
    expect(sayHeader.getAttribute("aria-expanded")).toBe("true");
    act(() => sayHeader.click());
    await flush();
    expect(sayHeader.getAttribute("aria-expanded")).toBe("false");

    const run8Logs: RunLogs = {
      ...sampleLogs(),
      run_id: 8,
      updated_at: "2026-12-20T10:01:00Z",
    };
    await render(run8Logs, 8);
    const sayHeaderRun8 = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("say-hi"),
    )!;
    expect(sayHeaderRun8.getAttribute("aria-expanded")).toBe("true");
  });

  it("merges output into a neutral stream when node identities are hidden", async () => {
    await render(sampleLogs(), 7, undefined, undefined, true);
    expect(container.textContent).toContain("Run output");
    expect(container.textContent).toContain("Needle one");
    expect(container.textContent).not.toContain("say-hi");
    expect(container.textContent).not.toContain("fail-step");
    expect(container.textContent).not.toContain("exit 1");
    expect(container.querySelector('[aria-label="Node filter"]')).toBeNull();
    expect(container.querySelector('[data-testid="log-node-run-output"]')).not.toBeNull();
  });

  it("allows editors to toggle between All logs and Output only and hides raw header errors in Output only", async () => {
    const editorLogs: RunLogs = {
      ...sampleLogs(),
      can_view_technical_logs: true,
      view: "all",
      nodes: [
        node({
          node_id: "py",
          label: "Python step",
          operator_type: "python",
          status: "success",
          duration_ms: 1200,
          log: [
            "[2026-12-20T10:00:01.000Z] INFO - started python",
            "[2026-12-20T10:00:01.100Z] INFO [USER] - Report ready",
          ].join("\n") + "\n",
        }),
        node({
          node_id: "fail_raw",
          label: "Failing step",
          operator_type: "bash",
          status: "failed",
          duration_ms: 500,
          error: "RAW_SECRET_STDERR_LINE",
          log: "[2026-12-20T10:00:02.000Z] ERROR - RAW_SECRET_STDERR_LINE\n",
        }),
      ],
    };
    await render(editorLogs, 7);
    const allBtn = container.querySelector<HTMLButtonElement>('[data-testid="log-view-all"]');
    const outBtn = container.querySelector<HTMLButtonElement>('[data-testid="log-view-output"]');
    expect(allBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("started python");
    expect(container.textContent).toContain("Report ready");
    expect(container.querySelector('[data-testid="log-node-fail_raw"] > button')?.textContent).toContain(
      "RAW_SECRET_STDERR_LINE",
    );

    act(() => outBtn!.click());
    await flush();
    expect(outBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).not.toContain("started python");
    expect(container.textContent).toContain("Report ready");
    expect(container.querySelector('[data-testid="log-node-fail_raw"] > button')?.textContent).not.toContain(
      "RAW_SECRET_STDERR_LINE",
    );
    expect(container.querySelector('[data-testid="log-node-failed-notice-fail_raw"]')?.textContent).toContain(
      "Node failed. Switch to All logs to view technical details.",
    );
    expect(container.textContent).not.toMatch(/\b\d+\s+bytes\b/i);
  });
});
