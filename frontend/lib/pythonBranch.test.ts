import { describe, expect, it } from "vitest";

import {
  defaultConfig,
  definitionError,
  operatorLabel,
  parseDefinition,
  serializeDefinition,
  type DagDefinition,
} from "@/lib/dagDefinition";

function node(
  operator: "python" | "python_branch",
  config: Record<string, unknown>,
  id = "py",
) {
  return {
    id,
    display_name: "py",
    operator,
    config,
    pass_output_to_downstream: false,
    inputs: [],
    position: { x: 0, y: 0 },
  };
}

function definition(operator: "python" | "python_branch", config: Record<string, unknown>) {
  return { nodes: [node(operator, config)], edges: [], variables: [] } as unknown as DagDefinition;
}

describe("Python operators", () => {
  it("defaults both Python operators to inline mode", () => {
    expect(defaultConfig("python")).toEqual({ mode: "inline", code: "" });
    expect(defaultConfig("python_branch")).toEqual({ mode: "inline", code: "" });
    expect(operatorLabel("python_branch")).toBe("Python Branch");
  });

  it("accepts a relative .py script and rejects unsafe paths", () => {
    const good = definition("python", { mode: "file", script: "etl/daily.py" });
    expect(definitionError(good)).toBeNull();

    expect(
      definitionError(definition("python", { mode: "file", script: "/etc/passwd.py" })),
    ).toContain("must be relative");
    expect(
      definitionError(definition("python", { mode: "file", script: "../escape.py" })),
    ).toContain("must not contain ..");
    expect(
      definitionError(definition("python_branch", { mode: "file", script: "notes.txt" })),
    ).toContain("must end in .py");
    expect(definitionError(definition("python_branch", { mode: "file", script: "" }))).toContain(
      "requires a script path",
    );
  });

  it("requires inline code only in inline mode", () => {
    expect(definitionError(definition("python", { mode: "inline", code: "print(1)" }))).toBeNull();
    expect(definitionError(definition("python", { mode: "inline", code: "" }))).toContain(
      "requires code",
    );
  });

  it("round-trips mode, script and args through parse and serialize", () => {
    const source = {
      nodes: [
        node(
          "python_branch",
          {
            mode: "file",
            script: "branch/pick.py",
            args: ["--date", "{{ var.day }}"],
            env: { FOO: "bar" },
            timeout_seconds: 30,
          },
          "py_branch",
        ),
        node("python", { mode: "inline", code: "print('hi')" }, "py_inline"),
      ],
      edges: [],
      variables: [],
    };
    const parsed = parseDefinition(source);
    expect(parsed.nodes[0].config).toMatchObject({
      mode: "file",
      script: "branch/pick.py",
      args: ["--date", "{{ var.day }}"],
    });
    expect(parsed.nodes[1].config).toMatchObject({ mode: "inline", code: "print('hi')" });

    const stored = serializeDefinition(parsed);
    expect(stored.nodes[0].config).toMatchObject({
      mode: "file",
      script: "branch/pick.py",
      args: ["--date", "{{ var.day }}"],
      env: { FOO: "bar" },
      timeout_seconds: 30,
    });
    expect(stored.nodes[1].config).toMatchObject({ mode: "inline", code: "print('hi')" });
  });

  it("treats a legacy inline config without mode as inline", () => {
    const parsed = parseDefinition({
      nodes: [node("python", { code: "print('legacy')" })],
      edges: [],
      variables: [],
    });
    expect(parsed.nodes[0].config.mode).toBe("inline");
    expect(parsed.nodes[0].config.code).toBe("print('legacy')");
  });
});
