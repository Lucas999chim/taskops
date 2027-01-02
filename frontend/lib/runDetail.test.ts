import { describe, expect, it } from "vitest";

import { logEndNote, runArtifactsPath, runCanvasHint } from "@/lib/runDetail";

describe("run canvas hint", () => {
  it("names every visible detail with direction-neutral copy", () => {
    expect(
      runCanvasHint({
        selected: false,
        canViewLogs: true,
        canViewXcom: true,
        canDownloadArtifacts: true,
      }),
    ).toBe("Click a node to inspect its logs, XCom and artifacts; click empty canvas for all.");
    expect(
      runCanvasHint({
        selected: true,
        canViewLogs: false,
        canViewXcom: false,
        canDownloadArtifacts: true,
      }),
    ).toBe("Click a node to inspect its artifacts; click empty canvas for all.");
  });

  it("never mentions XCom or artifacts without permission", () => {
    const hint = runCanvasHint({
      selected: false,
      canViewLogs: true,
      canViewXcom: false,
      canDownloadArtifacts: false,
    });
    expect(hint).toBe("Click a node to inspect its logs; click empty canvas for all.");
    expect(hint).not.toContain("XCom");
    expect(hint).not.toContain("artifacts");
    expect(hint).not.toContain("below");

    const artifactsOnly = runCanvasHint({
      selected: false,
      canViewLogs: false,
      canViewXcom: false,
      canDownloadArtifacts: true,
    });
    expect(artifactsOnly).toBe("Click a node to inspect its artifacts; click empty canvas for all.");
    expect(artifactsOnly).not.toContain("logs");
    expect(artifactsOnly).not.toContain("XCom");

    expect(
      runCanvasHint({
        selected: false,
        canViewLogs: false,
        canViewXcom: false,
        canDownloadArtifacts: false,
      }),
    ).toBe("Click a node to inspect it; click empty canvas for all.");
    expect(
      runCanvasHint({
        selected: true,
        canViewLogs: false,
        canViewXcom: false,
        canDownloadArtifacts: false,
      }),
    ).toBe("Click empty canvas for all.");
  });

  it("joins two and three items with natural list copy", () => {
    expect(
      runCanvasHint({
        selected: false,
        canViewLogs: true,
        canViewXcom: true,
        canDownloadArtifacts: false,
      }),
    ).toBe("Click a node to inspect its logs and XCom; click empty canvas for all.");
    expect(
      runCanvasHint({
        selected: true,
        canViewLogs: false,
        canViewXcom: true,
        canDownloadArtifacts: true,
      }),
    ).toBe("Click a node to inspect its XCom and artifacts; click empty canvas for all.");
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
