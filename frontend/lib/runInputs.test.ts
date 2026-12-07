import { describe, expect, it } from "vitest";

import { requiredFieldErrors, type InputField } from "@/lib/runInputs";

const fields: InputField[] = [
  { name: "name", type: "string", required: true, sensitive: false },
  { name: "count", type: "number", required: true, sensitive: false },
  { name: "flag", type: "boolean", required: true, sensitive: false },
  { name: "tags", type: "string[]", required: true, sensitive: false },
  { name: "note", type: "string", required: false, sensitive: false },
];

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
