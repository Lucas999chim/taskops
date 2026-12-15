import { describe, expect, it } from "vitest";

import { isDesignLocation, leavesDesignPath } from "@/lib/designLeave";

const ORIGIN = "http://taskops.local";

describe("leavesDesignPath", () => {
  it("stays on either Design route for the same task", () => {
    expect(leavesDesignPath("/tasks/5/design", "5", ORIGIN)).toBe(false);
    expect(leavesDesignPath("/tasks/5/design#schedule", "5", ORIGIN)).toBe(false);
    expect(leavesDesignPath("/tasks/5?tab=design", "5", ORIGIN)).toBe(false);
    expect(leavesDesignPath("/tasks/5?tab=design#schedule", "5", ORIGIN)).toBe(false);
    expect(leavesDesignPath("/tasks/5?tab=design&folder=2", "5", ORIGIN)).toBe(false);
  });

  it("treats other tabs, other tasks, and the task's Run tab as leaving", () => {
    expect(leavesDesignPath("/tasks/5?tab=run", "5", ORIGIN)).toBe(true);
    expect(leavesDesignPath("/tasks/5?tab=history", "5", ORIGIN)).toBe(true);
    expect(leavesDesignPath("/tasks/5", "5", ORIGIN)).toBe(true);
    expect(leavesDesignPath("/tasks/6?tab=design", "5", ORIGIN)).toBe(true);
    expect(leavesDesignPath("/tasks/6/design", "5", ORIGIN)).toBe(true);
    expect(leavesDesignPath("/tasks?folder=3", "5", ORIGIN)).toBe(true);
    expect(leavesDesignPath("/", "5", ORIGIN)).toBe(true);
  });

  it("treats external links and malformed values as leaving", () => {
    expect(leavesDesignPath("https://example.com/tasks/5/design", "5", ORIGIN)).toBe(true);
    expect(leavesDesignPath("http://[broken", "5", ORIGIN)).toBe(true);
  });

  it("recognizes the task query form as a Design location", () => {
    expect(isDesignLocation(new URL("/tasks?task=5&tab=design", ORIGIN), "5")).toBe(true);
    expect(isDesignLocation(new URL("/tasks?task=5&tab=run", ORIGIN), "5")).toBe(false);
  });
});
