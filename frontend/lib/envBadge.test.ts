import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));

import {
  ENV_BADGE_TONE_CLASSES,
  ENV_BADGE_TONES,
  cleanEnvLabel,
  envTitlePrefix,
  readEnvBadge,
  withEnvTitlePrefix,
} from "@/lib/envBadge";

describe("environment badge response parsing", () => {
  it("accepts the environment badge plus an optional brand icon version", () => {
    for (const environment_tone of ENV_BADGE_TONES) {
      expect(readEnvBadge({ environment_label: "UAT", environment_tone })).toEqual({
        environment_label: "UAT",
        environment_tone,
        brand_icon_version: null,
        workspace_name: "TaskOps",
        workspace_tagline: "Task control plane",
      });
    }
    expect(
      readEnvBadge({
        environment_label: " PROD\nEU ",
        environment_tone: "red",
        brand_icon_version: "0123456789ab",
        workspace_name: " Acme\nOps ",
        workspace_tagline: "  Ops\tHub  ",
        secret: "hidden",
        version: "1.2.3",
      }),
    ).toEqual({
      environment_label: "PROD EU",
      environment_tone: "red",
      brand_icon_version: "0123456789ab",
      workspace_name: "Acme Ops",
      workspace_tagline: "Ops Hub",
    });
    expect(
      readEnvBadge({
        environment_label: "UAT",
        environment_tone: "amber",
        brand_icon_version: "  ",
      })?.brand_icon_version,
    ).toBeNull();
  });

  it("rejects malformed payloads, legacy label/tone fields, and unknown tones", () => {
    expect(readEnvBadge(null)).toBeNull();
    expect(readEnvBadge("PROD")).toBeNull();
    expect(readEnvBadge({ label: "PROD", tone: "red" })).toBeNull();
    expect(readEnvBadge({ environment_label: "PROD" })).toBeNull();
    expect(readEnvBadge({ environment_label: "PROD", environment_tone: "purple" })).toBeNull();
    expect(readEnvBadge({ environment_label: "   ", environment_tone: "red" })).toBeNull();
    expect(readEnvBadge({ environment_label: 123, environment_tone: "red" })).toBeNull();
  });

  it("collapses control characters, whitespace, and bounds labels", () => {
    expect(cleanEnvLabel("  UAT\n\tEU\u0000 ")).toBe("UAT EU");
    expect(cleanEnvLabel("X".repeat(80))).toBe("X".repeat(24));
  });
});

describe("environment title prefix", () => {
  it("prefixes a browser title and keeps a single prefix across route changes", () => {
    expect(withEnvTitlePrefix("TaskOps", "PROD")).toBe("[PROD] TaskOps");
    expect(withEnvTitlePrefix("Tasks · TaskOps", "UAT")).toBe("[UAT] Tasks · TaskOps");
    expect(withEnvTitlePrefix("[UAT] Tasks · TaskOps", "UAT")).toBe("[UAT] Tasks · TaskOps");
    expect(withEnvTitlePrefix("[UAT] [UAT] Tasks · TaskOps", "UAT")).toBe(
      "[UAT] Tasks · TaskOps",
    );
    expect(withEnvTitlePrefix("Runs · TaskOps", "STAGING")).toBe("[STAGING] Runs · TaskOps");
  });

  it("normalizes custom labels and omits the prefix when the label is empty", () => {
    expect(envTitlePrefix(" PROD-EU ")).toBe("[PROD-EU] ");
    expect(envTitlePrefix("   ")).toBe("");
    expect(withEnvTitlePrefix("TaskOps", "  ")).toBe("TaskOps");
    expect(withEnvTitlePrefix("TaskOps", "UAT\nEU")).toBe("[UAT EU] TaskOps");
  });

  it("maps every tone to a distinct high-contrast palette", () => {
    expect(new Set(ENV_BADGE_TONES.map((tone) => ENV_BADGE_TONE_CLASSES[tone])).size).toBe(
      ENV_BADGE_TONES.length,
    );
    expect(ENV_BADGE_TONE_CLASSES.red).toContain("bg-rose-600");
    expect(ENV_BADGE_TONE_CLASSES.red).toContain("text-white");
    expect(ENV_BADGE_TONE_CLASSES.amber).toContain("bg-amber-400");
    expect(ENV_BADGE_TONE_CLASSES.amber).toContain("text-amber-950");
    expect(ENV_BADGE_TONE_CLASSES.blue).toContain("bg-blue-600");
    expect(ENV_BADGE_TONE_CLASSES.neutral).toContain("bg-slate-100");
  });
});
