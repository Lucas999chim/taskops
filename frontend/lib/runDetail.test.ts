import { describe, expect, it } from "vitest";

import { logEndNote, runArtifactsPath, runCanvasHint } from "@/lib/runDetail";

describe("run canvas hint", () => {
  it("names every visible detail for a full-access viewer", () => {
    expect(
      runCanvasHint({
        selected: false,
        canViewLogs: true,
        canViewXcom: true,
        canDownloadArtifacts: true,
      }),
    ).toBe("All logs below. Click a node to focus its logs, XCom and artifacts.");
    expect(
      runCanvasHint({
        selected: true,
        canViewLogs: false,
        canViewXcom: false,
        canDownloadArtifacts: true,
      }),
    ).toBe("Click a node to focus its artifacts below.");
  });

  it("never mentions XCom or artifacts without permission", () => {
    const hint = runCanvasHint({
      selected: false,
      canViewLogs: true,
      canViewXcom: false,
      canDownloadArtifacts: false,
    });
    expect(hint).toBe("All logs below. Click a node to focus its logs.");
    expect(hint).not.toContain("XCom");
    expect(hint).not.toContain("artifacts");

    const artifactsOnly = runCanvasHint({
      selected: false,
      canViewLogs: false,
      canViewXcom: false,
      canDownloadArtifacts: true,
    });
    expect(artifactsOnly).toBe("Run output below. Click a node to focus its artifacts.");
    expect(artifactsOnly).not.toContain("logs");
    expect(artifactsOnly).not.toContain("XCom");

    expect(
      runCanvasHint({
        selected: false,
        canViewLogs: false,
        canViewXcom: false,
        canDownloadArtifacts: false,
      }),
    ).toBe("Run output below.");
    expect(
      runCanvasHint({
        selected: true,
        canViewLogs: false,
        canViewXcom: false,
        canDownloadArtifacts: false,
      }),
    ).toBe("");
  });

  it("joins two and three items with natural list copy", () => {
    expect(
      runCanvasHint({
        selected: false,
        canViewLogs: true,
        canViewXcom: true,
        canDownloadArtifacts: false,
      }),
    ).toBe("All logs below. Click a node to focus its logs and XCom.");
    expect(
      runCanvasHint({
        selected: true,
        canViewLogs: false,
        canViewXcom: true,
        canDownloadArtifacts: true,
      }),
    ).toBe("Click a node to focus its XCom and artifacts below.");
  });
});

describe("run artifacts query", () => {
  it("queries all artifacts without a node and one node with an encoded node_id", () => {
    expect(runArtifactsPath(7, null)).toBe("/runs/7/artifacts");
    expect(runArtifactsPath("7", "build report")).toBe(
      "/runs/7/artifacts?node_id=build%20report",
    );
    expect(runArtifactsPath(7, "a/b")).toBe("/runs/7/artifacts?node_id=a%2Fb");
  });
});

describe("log end note", () => {
  it("hides raw technical bytes in output-only mode and counts filtered lines", () => {
    const filtered = "hello\nworld\n";
    expect(logEndNote("output", 836, filtered)).toBe(
      "Read through the current end (2 filtered lines).",
    );
    expect(logEndNote("output", 836, filtered)).not.toContain("836");
    expect(logEndNote("output", 836, "solo\n")).toBe(
      "Read through the current end (1 filtered line).",
    );
    expect(logEndNote("all", 836, filtered)).toBe(
      "Read through the current end (836 bytes).",
    );
  });
});
