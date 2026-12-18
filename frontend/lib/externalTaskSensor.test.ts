import { describe, expect, it } from "vitest";

import {
  externalNodeOptions,
  externalTaskOptions,
  isNumericTaskId,
} from "@/lib/externalTaskSensor";

describe("isNumericTaskId", () => {
  it("accepts positive whole numbers only", () => {
    expect(isNumericTaskId("42")).toBe(true);
    expect(isNumericTaskId(" 7 ")).toBe(true);
    expect(isNumericTaskId("0")).toBe(false);
    expect(isNumericTaskId("042")).toBe(false);
    expect(isNumericTaskId("-3")).toBe(false);
    expect(isNumericTaskId("4.2")).toBe(false);
    expect(isNumericTaskId("task-42")).toBe(false);
    expect(isNumericTaskId("")).toBe(false);
  });
});

describe("externalTaskOptions", () => {
  const tasks = [
    { id: 1, name: "Daily load" },
    { id: 42, name: "Nightly sync" },
  ];

  it("lists known tasks and offers a typed id that is not in the list", () => {
    expect(externalTaskOptions(tasks, "", "99")).toEqual([
      { value: "99", label: "Use task ID 99" },
      { value: "1", label: "1 Daily load" },
      { value: "42", label: "42 Nightly sync" },
    ]);
  });

  it("does not duplicate a typed id that is already listed", () => {
    expect(externalTaskOptions(tasks, "", "42")).toEqual([
      { value: "1", label: "1 Daily load" },
      { value: "42", label: "42 Nightly sync" },
    ]);
  });

  it("keeps a saved target id that is missing from the loaded list", () => {
    expect(externalTaskOptions([], "77", "")).toEqual([
      { value: "77", label: "Task 77" },
    ]);
  });

  it("ignores non-numeric typed text", () => {
    expect(externalTaskOptions([], "", "abc")).toEqual([]);
    expect(externalTaskOptions([], "", "0")).toEqual([]);
  });

  it("still offers numeric input when the task list failed to load", () => {
    expect(externalTaskOptions([], "5", "31")).toEqual([
      { value: "31", label: "Use task ID 31" },
      { value: "5", label: "Task 5" },
    ]);
  });
});

describe("externalNodeOptions", () => {
  const nodes = [
    { id: "extract", label: "Extract (bash)" },
    { id: "load", label: "Load (sql_execute)" },
  ];

  it("starts with the whole task run option", () => {
    expect(externalNodeOptions(nodes, "")).toEqual([
      { value: "", label: "Whole task run" },
      { value: "extract", label: "Extract (bash)" },
      { value: "load", label: "Load (sql_execute)" },
    ]);
  });

  it("keeps a saved node id that is not in the latest version", () => {
    expect(externalNodeOptions(nodes, "legacy_node")).toEqual([
      { value: "", label: "Whole task run" },
      { value: "extract", label: "Extract (bash)" },
      { value: "load", label: "Load (sql_execute)" },
      { value: "legacy_node", label: "legacy_node (not in latest version)" },
    ]);
  });

  it("does not duplicate a saved node id that is still present", () => {
    expect(externalNodeOptions(nodes, "extract")).toHaveLength(3);
  });
});
