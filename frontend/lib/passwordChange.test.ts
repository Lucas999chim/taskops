import { describe, expect, it } from "vitest";

import {
  explainPasswordChangeError,
  PASSWORD_MIN_LENGTH,
  validatePasswordChange,
} from "@/lib/passwordChange";

describe("validatePasswordChange", () => {
  it("accepts a valid change", () => {
    expect(validatePasswordChange("old-secret", "new-secret", "new-secret")).toEqual({});
  });

  it("requires all three fields", () => {
    const errors = validatePasswordChange("", "", "");
    expect(errors.current).toMatch(/current password/i);
    expect(errors.next).toMatch(/new password/i);
    expect(errors.confirm).toMatch(/confirm/i);
  });

  it("enforces the backend minimum and maximum length", () => {
    const short = "x".repeat(PASSWORD_MIN_LENGTH - 1);
    expect(validatePasswordChange("old-secret", short, short).next).toMatch(/at least 6/i);
    const long = "x".repeat(257);
    expect(validatePasswordChange("old-secret", long, long).next).toMatch(/at most 256/i);
  });

  it("rejects the same password as the current one", () => {
    const errors = validatePasswordChange("old-secret", "old-secret", "old-secret");
    expect(errors.next).toMatch(/different from the current password/i);
  });

  it("reports a confirmation mismatch", () => {
    const errors = validatePasswordChange("old-secret", "new-secret", "new-secreT");
    expect(errors.confirm).toBe("New passwords do not match.");
    expect(errors.next).toBeUndefined();
  });
});

describe("explainPasswordChangeError", () => {
  it("returns the API detail for rejected requests", () => {
    expect(
      explainPasswordChangeError({ detail: "Current password is incorrect." }, 400),
    ).toBe("Current password is incorrect.");
  });

  it("extracts the first validation message from a 422 payload", () => {
    expect(
      explainPasswordChangeError(
        {
          detail: [
            {
              type: "string_too_short",
              loc: ["body", "new_password"],
              msg: "String should have at least 6 characters",
            },
          ],
        },
        422,
      ),
    ).toBe("String should have at least 6 characters");
  });

  it("falls back to a readable message for unknown errors", () => {
    expect(explainPasswordChangeError(null, 429)).toMatch(/too many failed attempts/i);
    expect(explainPasswordChangeError(null, 500)).toBe("Password change failed (500).");
  });

  it("maps 429 to friendly copy even when the backend detail mentions login attempts", () => {
    expect(
      explainPasswordChangeError(
        { detail: "too many failed login attempts, try again later" },
        429,
      ),
    ).toBe("Too many failed attempts. Try again later.");
  });
});
