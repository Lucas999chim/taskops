import { describe, expect, it } from "vitest";

import {
  directoryStatusLabel,
  directoryStatusTone,
  readAdminPlugins,
  readPluginSource,
} from "@/lib/adminPlugins";

const ENVELOPE = {
  plugins_dir: "/plugins",
  directory: "/plugins",
  directory_status: "ready",
  last_scan_at: "2026-12-08T12:00:00+00:00",
  loaded: [
    {
      id: "example_echo",
      label: "Example Echo",
      category: "Examples",
      description: "Echoes its parameters into XCom.",
      icon: "Sparkles",
      kind: "standard",
      file: "example_echo.py",
      path: "/plugins/example_echo.py",
      modified_at: "2026-12-08T11:59:58+00:00",
      params: [],
    },
    {
      id: "pick_route",
      label: "Pick Route",
      category: "Custom",
      description: "",
      icon: "",
      kind: "branch",
      file: "pkg/__init__.py",
      path: "/plugins/pkg/__init__.py",
      modified_at: null,
    },
  ],
  errors: [
    { file: "broken.py", error: "invalid syntax" },
    { file: "", error: "" },
    "not-an-error",
  ],
};

describe("readPluginSource", () => {
  it("reads the read-only source envelope", () => {
    expect(
      readPluginSource({
        id: "example_echo",
        file: "example_echo.py",
        path: "example_echo.py",
        content: "MANIFEST = {}\n",
        bytes: 14,
        modified_at: "2026-12-08T12:00:00+00:00",
      }),
    ).toEqual({
      id: "example_echo",
      file: "example_echo.py",
      path: "example_echo.py",
      content: "MANIFEST = {}\n",
      bytes: 14,
      modifiedAt: "2026-12-08T12:00:00+00:00",
    });
  });

  it("rejects payloads without an id or content", () => {
    expect(readPluginSource(null)).toBeNull();
    expect(readPluginSource({ id: "", content: "x" })).toBeNull();
    expect(readPluginSource({ id: "x", content: 3 })).toBeNull();
  });
});

describe("readAdminPlugins", () => {
  it("parses loaded plugins, file paths, mtimes, and error cards", () => {
    const parsed = readAdminPlugins(ENVELOPE);
    expect(parsed).not.toBeNull();
    expect(parsed?.directoryStatus).toBe("ready");
    expect(parsed?.directory).toBe("/plugins");
    expect(parsed?.lastScanAt).toBe("2026-12-08T12:00:00+00:00");
    expect(parsed?.loaded).toHaveLength(2);
    expect(parsed?.loaded[0]).toMatchObject({
      id: "example_echo",
      label: "Example Echo",
      kind: "standard",
      path: "/plugins/example_echo.py",
      modifiedAt: "2026-12-08T11:59:58+00:00",
    });
    expect(parsed?.loaded[1].kind).toBe("branch");
    expect(parsed?.errors).toEqual([
      { file: "broken.py", error: "invalid syntax" },
    ]);
  });

  it("accepts the legacy plugins key and infers an unset directory", () => {
    const parsed = readAdminPlugins({
      plugins_dir: null,
      plugins: [{ id: "only_id" }],
      errors: [],
    });
    expect(parsed?.directory).toBeNull();
    expect(parsed?.directoryStatus).toBe("unset");
    expect(parsed?.loaded[0]).toMatchObject({
      id: "only_id",
      label: "only_id",
      category: "Custom",
      kind: "standard",
      file: "",
      path: "",
      modifiedAt: null,
    });
  });

  it("infers a ready directory when the backend omits directory_status", () => {
    const parsed = readAdminPlugins({ plugins_dir: "/plugins", loaded: [] });
    expect(parsed?.directoryStatus).toBe("ready");
  });

  it("returns null only when the envelope has no plugin list", () => {
    expect(readAdminPlugins(null)).toBeNull();
    expect(readAdminPlugins("no")).toBeNull();
    expect(readAdminPlugins({ plugins_dir: "/plugins" })).toBeNull();
    expect(readAdminPlugins({ loaded: "nope" })).toBeNull();
  });

  it("skips malformed rows instead of dropping the whole response", () => {
    const parsed = readAdminPlugins({
      plugins_dir: "/plugins",
      loaded: [{ id: "good", label: "Good" }, { label: "no id" }, null],
      errors: [{ file: "bad.py", error: "boom" }],
    });
    expect(parsed?.loaded.map((plugin) => plugin.id)).toEqual(["good"]);
    expect(parsed?.errors).toHaveLength(1);
  });
});

describe("directoryStatus helpers", () => {
  it("labels and tones every status", () => {
    expect(directoryStatusLabel("ready")).toBe("Ready");
    expect(directoryStatusLabel("missing")).toBe("Directory missing");
    expect(directoryStatusLabel("unset")).toBe("Not configured");
    expect(directoryStatusTone("ready")).toBe("green");
    expect(directoryStatusTone("missing")).toBe("red");
    expect(directoryStatusTone("unset")).toBe("orange");
  });
});
