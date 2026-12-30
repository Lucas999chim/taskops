import { describe, expect, it } from "vitest";

import {
  readVariables,
  requiredFieldErrors,
  seedInputValues,
  writeVariables,
  type InputField,
} from "@/lib/runInputs";

const fields: InputField[] = [
  { name: "name", type: "string", required: true, sensitive: false },
  { name: "count", type: "number", required: true, sensitive: false },
  { name: "flag", type: "boolean", required: true, sensitive: false },
  { name: "tags", type: "string[]", required: true, sensitive: false },
  { name: "note", type: "string", required: false, sensitive: false },
];

describe("task variable descriptions", () => {
  it("round-trips optional descriptions through read and write helpers", () => {
    const variables = readVariables([
      { name: "env", value: "prod", description: " Target environment " },
      { name: "legacy", value: "v" },
    ]);
    expect(variables).toEqual([
      { name: "env", value: "prod", description: "Target environment" },
      { name: "legacy", value: "v" },
    ]);
    expect(writeVariables(variables)).toEqual([
      { name: "env", value: "prod", description: "Target environment" },
      { name: "legacy", value: "v" },
    ]);
    expect(writeVariables([{ name: "blank", value: "v", description: "  " }])).toEqual([
      { name: "blank", value: "v" },
    ]);
  });
});

describe("seedInputValues", () => {
  const configured: InputField[] = [
    { name: "greeting", type: "string", required: true, sensitive: false, default: "hello" },
    { name: "retries", type: "number", required: false, sensitive: false, default: 0 },
    { name: "flag", type: "boolean", required: false, sensitive: false, default: false },
    { name: "empty", type: "string", required: false, sensitive: false },
  ];

  it("pre-fills every configured default for a freshly opened Run form", () => {
    expect(seedInputValues(configured, null, "7:3")).toEqual({
      greeting: "hello",
      retries: 0,
      flag: false,
    });
    expect(seedInputValues(configured, { key: "", values: {} }, "7:3")).toEqual({
      greeting: "hello",
      retries: 0,
      flag: false,
    });
  });

  it("keeps edits already made for the same task/version", () => {
    const draft = { key: "7:3", values: { greeting: "changed" } };
    expect(seedInputValues(configured, draft, "7:3")).toBe(draft.values);
  });

  it("re-seeds defaults when the task or version changes", () => {
    const draft = { key: "7:3", values: { greeting: "changed" } };
    expect(seedInputValues(configured, draft, "7:4")).toEqual({
      greeting: "hello",
      retries: 0,
      flag: false,
    });
  });
});

describe("requiredFieldErrors", () => {
  it("reports every empty required field, not the optional one", () => {
    expect(requiredFieldErrors(fields, {})).toEqual({
      name: "Required",
      count: "Required",
      flag: "Required",
      tags: "Required",
    });
  });

  it("treats false and zero as present values", () => {
    expect(
      requiredFieldErrors(fields, {
        name: "nightly",
        count: 0,
        flag: false,
        tags: ["a"],
      }),
    ).toEqual({});
  });

  it("treats an empty string and an empty list as missing", () => {
    expect(
      requiredFieldErrors(fields, {
        name: "",
        count: 1,
        flag: true,
        tags: [],
      }),
    ).toEqual({ name: "Required", tags: "Required" });
  });
});
